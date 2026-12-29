"""Explicit, workspace-scoped studies over confirmed frozen workbench snapshots.

The legacy /api/poc demo remains separate. No model creates quantities, quotes,
performance evidence, or a baseline here; each selection is explicit.
"""
import csv
import hashlib
import io
import json
from copy import deepcopy
from datetime import date
from decimal import Decimal
from typing import Literal

from fastapi import APIRouter, Body, HTTPException, Query
from fastapi.responses import Response
from pydantic import Field, StrictInt, StrictStr

from .db import Conflict
from . import poc_canvas, poc_spatial, poc_materials, poc_snapshots
from .ingestion import csv_cell
from .workbench import Input, compute, decimal, effective_board, fmt, money, parse, validate

COLLECTION = 'poc_studies'
KIND = 'confirmed_workbench_study'
Workspace = Literal['local', 'demo']


class Selection(Input):
    material_id: StrictStr = Field(min_length=1, max_length=200)
    material_revision: StrictInt = Field(ge=1)
    quote_id: StrictStr | None
    quote_revision: StrictInt | None = Field(ge=1)


class QuickStudy(Input):
    name: StrictStr = Field(min_length=1, max_length=200)
    region: StrictStr = Field(default="", max_length=120)
    as_of: date = Field(default_factory=date.today)


class CreateStudy(Input):
    name: StrictStr = Field(min_length=1, max_length=200)
    workbench_id: StrictStr = Field(min_length=1, max_length=200)
    expected_workbench_revision: StrictInt = Field(ge=1)
    zone_ids: list[StrictStr] = Field(min_length=1, max_length=4)
    baseline: dict[StrictStr, Selection]
    alternatives: list[Selection] = Field(default_factory=list, max_length=20)


def content_hash(value):
    return hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True,
                                    separators=(',', ':')).encode()).hexdigest()


def freeze_selection(board, selection):
    value = selection.model_dump()
    material = next((m for m in board['materials'] if m['id'] == value['material_id']), None)
    if not material or material['revision'] != value['material_revision']:
        raise ValueError('所选材料及版本不在工作台冻结快照中。')
    uses = material.get('uses')
    if material.get('unit') != 'm2' or not isinstance(uses, list) or 'floor' not in uses:
        raise ValueError('此阶段只支持明确的地面面积材料。')
    if (value['quote_id'] is None) != (value['quote_revision'] is None):
        raise ValueError('报价身份和版本必须同时提供或同时为 null。')
    quote = None
    if value['quote_id'] is not None:
        quote = next((q for q in board['quotes'] if q['id'] == value['quote_id']), None)
        if not quote or quote['revision'] != value['quote_revision']:
            raise ValueError('所选报价及版本不在工作台冻结快照中。')
        if quote['material_id'] != material['id'] or quote.get('material_revision') != material['revision']:
            raise ValueError('报价不属于所选材料规格版本。')
    key = 'selection-' + content_hash(value)[:24]
    return key, {'identity': value, 'material': deepcopy(material), 'quote': deepcopy(quote)}


def freeze_provenance(store, workspace, selections, documents):
    """Retain selected material references even when no quote is available.

    A reference to a missing source remains explicitly unresolved. Inline source
    URLs/hashes/locators are preserved; a live source record is frozen at creation
    and never looked up again during replay/export.
    """
    references, sources = [], {}
    for selection in selections.values():
        for kind in ('material', 'quote'):
            entity = selection[kind]
            if entity is None:
                continue
            refs = deepcopy(entity.get('source_refs', []))
            if entity.get('source_id'):
                refs.append({k: deepcopy(entity[k]) for k in
                             ('source_id', 'source_revision', 'url', 'sha256', 'locator') if k in entity})
            for ref in refs:
                if not isinstance(ref, dict):
                    raise ValueError('材料或报价的来源引用必须是结构化记录。')
                sid = ref.get('source_id')
                source = store.get(workspace, 'sources', sid, ref.get('source_revision')) if sid else None
                references.append({'entity_kind': kind, 'entity_id': entity['id'],
                    'entity_revision': entity['revision'], 'reference': ref,
                    'resolution': 'frozen_source' if source else 'inline_only' if ref.get('url') else 'unresolved',
                    'resolved_source_revision': source['revision'] if source else None})
                if source:
                    sources[(source['id'], source['revision'])] = deepcopy(source)
    for document in documents:
        if document.get('source_id'):
            source = store.get(workspace, 'sources', document['source_id'])
            if source:
                sources[(source['id'], source['revision'])] = deepcopy(source)
    return references, list(sources.values())


def create_study(store, workspace, payload):
    incoming = parse(CreateStudy, payload)
    source = store.get(workspace, 'workbenches', incoming.workbench_id)
    if source is None:
        raise HTTPException(404, '当前工作区中找不到工作台。')
    if source['revision'] != incoming.expected_workbench_revision:
        raise Conflict('工作台版本已变化，请重开后明确选择快照。')
    if len(set(incoming.zone_ids)) != len(incoming.zone_ids):
        raise ValueError('同一区域不能重复选择。')
    if set(incoming.baseline) != set(incoming.zone_ids):
        raise ValueError('必须为每个所选区域明确指定基准材料和报价（未知报价用 null）。')
    validate(source)
    zones = {z['id']: z for z in source['zones']}
    if any(zid not in zones for zid in incoming.zone_ids):
        raise ValueError('所选区域不属于该工作台。')
    frozen = deepcopy(source)
    frozen['zones'] = [deepcopy(zones[zid]) for zid in incoming.zone_ids]
    for zone in frozen['zones']:
        if zone['surface_type'] != 'floor' or zone['unit'] != 'm2':
            raise ValueError('此阶段仅支持 1 至 4 个地面面积区域。')
        if not zone.get('drawing_id') or not zone.get('region_id'):
            raise ValueError('区域必须来自已确认尺度和边界的图纸。')
    effective, _ = effective_board(store, workspace, frozen)
    if any(z['quantity'] is None or decimal(z['quantity'], 'quantity') <= 0 for z in effective['zones']):
        raise Conflict('源图纸、尺度或区域未确认或已失效，请先复核工作台。')
    selections, baseline = {}, {}
    for zid, value in incoming.baseline.items():
        key, snapshot = freeze_selection(frozen, value)
        selections[key] = snapshot
        baseline[zid] = key
    for value in incoming.alternatives:
        key, snapshot = freeze_selection(frozen, value)
        selections[key] = snapshot
    drawing_ids = sorted({z['drawing_id'] for z in frozen['zones']})
    drawings = [deepcopy(store.get(workspace, 'drawings', did)) for did in drawing_ids]
    documents = []
    for drawing in drawings:
        document = store.get(workspace, 'documents', drawing.get('document_id'))
        if document is not None and not any(d['id'] == document['id'] for d in documents):
            # Keep identity/hash/provenance, not a second copy of full source text.
            documents.append({k: deepcopy(document[k]) for k in
                              ('id','revision','filename','sha256','source_id','url','locator','source_kind')
                              if k in document})
    references, sources = freeze_provenance(store, workspace, selections, documents)
    provenance = {'workbench_id': source['id'], 'workbench_revision': source['revision'],
                  'workbench_sha256': content_hash(source), 'drawings': drawings, 'documents': documents,
                  'sources': sources, 'selection_references': references,
                  'research_context': deepcopy(source.get('research_context'))}
    measurements = {z['id']: {'quantity': z['quantity'], 'confirmed': True,
        'note': source.get('research_context', {}).get('measurement_basis',
            '沿用工作台已确认图纸区域；保留原几何与尺度来源。')} for z in frozen['zones']}
    return {'kind': KIND, 'schema_version': 1, 'name': incoming.name,
            'source_workspace': workspace, 'source_revision': source['revision'], 'source': frozen,
            'source_sha256': content_hash(frozen), 'provenance': provenance, 'selections': selections,
            'spatial_catalog': poc_spatial.catalog(),
            'baseline_assignments': baseline, 'changes': {'measurements': measurements,
                'assignments': deepcopy(baseline), 'budget': source['budget'], 'selected_zone': incoming.zone_ids[0]}}


def edit_study(store, study, payload):
    # Share the established strict change contract without changing legacy behavior.
    from .poc import Edit
    incoming = parse(Edit, payload)
    if incoming.expected_revision != study['revision']:
        raise Conflict('试算版本已变化，请重开最新版本。')
    changes = incoming.changes.model_dump(mode="json", exclude_unset=True)
    if changes.get("canvas") is not None:
        original = {z["id"]: z for z in study["source"]["zones"]}
        for zid, selected in changes["assignments"].items():
            if selected not in study["selections"]:
                raise ValueError("候选不在该试算冻结的材料/报价选择中。")
            if not study.get("floorplan") and original.get(zid, {}).get("locked") and selected != study["baseline_assignments"][zid]:
                raise ValueError("锁定区域不能替换材料或报价。")
        updated = poc_canvas.edit_canvas(store, study["source_workspace"], study, changes)
        projected = poc_canvas.active(updated)
        zones = poc_canvas.project_board(deepcopy(study["source"]), projected)["zones"]
        normalized = poc_spatial.normalize_edit(poc_canvas.active(study), projected["changes"], zones, study["selections"])
        return {**updated, "canvas_changes": normalized, "spatial_catalog": study.get("spatial_catalog") or poc_spatial.catalog()}
    changes.pop("canvas", None)
    zones = {z['id']: z for z in study['source']['zones']}
    if set(changes['assignments']) != set(zones) or set(changes['measurements']) != set(zones):
        raise ValueError('不能增删或遗漏冻结的所选区域。')
    if changes['selected_zone'] not in zones:
        raise ValueError('所选区域不存在。')
    decimal(changes['budget'], '预算', nullable=True, maximum=Decimal('1000000000'))
    for zid, zone in zones.items():
        selected = changes['assignments'][zid]
        if selected not in study['selections']:
            raise ValueError('候选不在该试算冻结的材料/报价选择中。')
        if zone.get('locked') and selected != study['baseline_assignments'][zid]:
            raise ValueError('锁定区域不能替换材料或报价。')
        measure = changes['measurements'][zid]
        quantity = decimal(measure['quantity'], '面积', nullable=True, maximum=Decimal('1000000'))
        if quantity is not None and quantity <= 0:
            raise ValueError('面积必须大于 0；未知面积请用 null 并取消确认。')
        if measure['confirmed'] and quantity is None:
            raise ValueError('确认面积前须输入有效数量。')
        if quantity != Decimal(zone['quantity']) and not measure['note'].strip():
            raise ValueError('修订数量必须注明计量依据，不能修改原图几何。')
    changes = poc_spatial.normalize_edit(study, changes, zones.values(), study["selections"])
    return {**deepcopy(study), 'changes': changes, "spatial_catalog": study.get("spatial_catalog") or poc_spatial.catalog()}


def result(store, study):
    poc_materials.isolate_study_references(study)
    frozen = study['source']
    if content_hash(frozen) != study['source_sha256']:
        raise ValueError('冻结来源快照内容校验失败。')
    effective, warnings = effective_board(store, study['source_workspace'], frozen)
    current = store.get(study['source_workspace'], 'workbenches', frozen['id'])
    if not current or current['revision'] != study['source_revision']:
        warnings.append('源工作台已变化；本试算继续使用明确冻结的旧版本。')
    scenarios = {}
    for scheme in ('baseline', 'replacement'):
        board = poc_canvas.project_board(deepcopy(effective), study)
        board.update(name='基准方案' if scheme == 'baseline' else '替换方案',
                     revision=study['revision'], budget=study['changes']['budget'])
        board['finishes'] = []
        materials, quotes, unknown_pack = {}, {}, set()
        assignments = poc_canvas.confirmed_baseline(study) if scheme == 'baseline' else study['changes']['assignments']
        for index, zone in enumerate(board['zones'], 1):
            snap = study['selections'][assignments[zone['id']]]
            material, quote = deepcopy(snap['material']), deepcopy(snap['quote'])
            materials[material['id']] = material
            if material.get('pack_size') is None:
                unknown_pack.add(material['id'])
                # Missing packaging cannot silently use the legacy unwrapped fallback
                # to claim a full cost. Keep the quote in the immutable selection.
                quote = None
            if quote is not None:
                quotes[quote['id']] = quote
            measure = study['changes']['measurements'][zone['id']]
            if zone['quantity'] is not None:
                zone['quantity'] = measure['quantity'] if measure['confirmed'] else None
            fid = 'study-finish-' + zone['id']
            zone['finish_id'] = fid
            board['finishes'].append({'id': fid, 'code': f'FL-{index:03d}', 'name': zone['name'],
                'material_id': material['id'], 'material_revision': material['revision'],
                'quote_id': quote['id'] if quote else None, 'quote_revision': quote['revision'] if quote else None})
        board['materials'], board['quotes'] = list(materials.values()), list(quotes.values())
        board['attributes'] = [a for a in board['attributes'] if a['material_id'] in materials]
        validate(board)
        computed = compute(board, warnings)
        for group in computed['estimate']['groups']:
            if group['material_id'] in unknown_pack:
                group['purchase_quantity'] = group['pack_count'] = None
                group['issues'].append('包装依据未知；净面积不能冒充已确认采购量。')
                computed['estimate']['missing'].append({'group_key': group['key'],
                    'line_ids': group['line_ids'], 'reason': group['issues'][-1]})
        for row in computed['schedule']:
            finish = next(f for f in board['finishes'] if f['id'] == row['finish_id'])
            if finish['material_id'] in unknown_pack:
                row['purchase_quantity'] = None
                row['purchase_note'] = '包装依据未知；采购量待核。'
        scenarios[scheme] = {'board': board, 'computed': computed}
    a, b = (scenarios[s]['computed']['estimate']['total'] for s in ('baseline', 'replacement'))
    difference = fmt(money(Decimal(b) - Decimal(a))) if a is not None and b is not None else None
    return poc_spatial.attach(store, study, {'study': study, **scenarios, 'difference': difference}, study["source_workspace"])


def export_csv(data):
    study = data['study']; output = io.StringIO(); writer = csv.writer(output)
    headers = ['study_id','study_revision','source_workspace','workbench_id','workbench_revision',
        'source_sha256','scheme','row_kind','zone_or_group','net_area_m2','purchase_quantity_m2',
        'material_id','material_revision','quote_id','quote_revision','amount_CNY','status',
        'cost_boundary','estimate_mode','measurement_basis','evidence_provenance']
    writer.writerow(headers)
    provenance = json.dumps(study['provenance'], ensure_ascii=False, separators=(',', ':'))
    base = [study['id'],study['revision'],study['source_workspace'],study['source']['id'],
            study['source_revision'],study['source_sha256']]
    def write(scheme, values, note=''):
        tail = [study['source']['cost_boundary'],study['source']['estimate_mode'],note,provenance]
        writer.writerow([csv_cell('待核对' if v is None else v) for v in base+[scheme]+values+tail])
    for scheme in ('baseline','replacement'):
        board, computed = data[scheme]['board'], data[scheme]['computed']
        assignment = poc_canvas.confirmed_baseline(study) if scheme == 'baseline' else study['changes']['assignments']
        for zone in board['zones']:
            snap = study['selections'][assignment[zone['id']]]; identity = snap['identity']
            line = next(x for x in computed['estimate']['lines'] if x['line_id'] == zone['id'])
            write(scheme, ['zone_allocation',zone['id'],zone['quantity'],None,identity['material_id'],
                identity['material_revision'],identity['quote_id'],identity['quote_revision'],line['amount'],line['status']],
                study['changes']['measurements'][zone['id']]['note'])
        for group in computed['estimate']['groups']:
            write(scheme, ['procurement_group',','.join(group['line_ids']),group['net_quantity'],
                group['purchase_quantity'],group['material_id'],'',group['quote_id'],group['quote_revision'],
                group['amount'],group['status']], 'Only procurement groups contribute to the total; zone rows are allocations.')
        write(scheme, ['total','',computed['area'],'','','','','',computed['estimate']['total'],computed['estimate']['status']])
    write('comparison', ['difference_replacement_minus_baseline','','','','','','','',data['difference'],
                        'complete' if data['difference'] is not None else 'incomplete'])
    return '\ufeff' + output.getvalue()


def create_router(store):
    router = APIRouter(prefix='/studies')
    def get(workspace, study_id):
        value = store.get(workspace, COLLECTION, study_id)
        if not value or value.get('kind') != KIND or value.get('source_workspace') != workspace:
            raise HTTPException(404, '当前工作区中找不到此类试算。')
        return value

    poc_materials.add_routes(router, '/{study_id}', store, get, edit_study, result, 'local')
    from . import render_snapshots, report_snapshots
    report_snapshots.add_routes(router, '/{study_id}', store, get, result, Workspace, 'local')
    render_snapshots.add_routes(router, '/{study_id}', store, get, result, Workspace, 'local')
    poc_snapshots.add_routes(router, '/{study_id}', store, get, result, Workspace, 'local')
    poc_canvas.add_drawing_routes(router, '/{study_id}', lambda ws, sid: (store, get(ws, sid)), result, Workspace, 'local')

    @router.get('')
    def listing(workspace: Workspace = 'local'):
        return [{'id': s['id'], 'name': s['name'], 'revision': s['revision'],
                 'workbench_id': s['source']['id'], 'source_revision': s['source_revision'],
                 'research_context': deepcopy(s['provenance'].get('research_context'))}
                for s in store.list(workspace, COLLECTION) if s.get('kind') == KIND]

    @router.post('')
    def create(payload: dict = Body(...), workspace: Workspace = 'local'):
        study = create_study(store, workspace, payload)
        # Compute before writing so invalid numeric/cost records cannot persist.
        result(store, {**study, 'revision': 1})
        saved = store.write(workspace, COLLECTION, study)
        return result(store, saved)

    @router.post('/quick')
    def quick(payload: QuickStudy, workspace: Literal['local'] = 'local'):
        name = payload.name.strip()
        if not name:
            raise HTTPException(422, '请输入项目名称。')
        board = dict(name=name, synthetic=False, project_id=None, project_revision=None,
                     as_of=payload.as_of.isoformat(), region=payload.region.strip(), budget=None,
                     estimate_mode='reference', cost_boundary='landed', materials=[], quotes=[], suppliers=[],
                     zones=[], finishes=[], requirements=[], attributes=[])
        validate(board)
        # The unknown floor selection lets a designer draw before choosing any product.
        key = 'unassigned-floor'
        material = dict(id=key, revision=1, name='待选地面材料', unit='m2', uses=['floor'], sku='',
                        category='other', spec='', pack_size=None, pack_unit='', notes='', source_refs=[])
        changes = dict(selected_zone='', assignments={}, measurements={}, budget=None,
                       canvas=dict(zones=[], calibration=None))
        with store.connect() as conn:
            conn.execute('BEGIN IMMEDIATE')
            frozen = store._write(conn, workspace, 'workbenches', board)
            digest = content_hash(frozen)
            provenance = dict(workbench_id=frozen['id'], workbench_revision=1, workbench_sha256=digest,
                              drawings=[], documents=[], sources=[], selection_references=[], research_context=None)
            study = dict(kind=KIND, schema_version=1, name=name, source_workspace=workspace, source_revision=1,
                         source=frozen, source_sha256=digest, provenance=provenance, baseline_assignments={},
                         default_selection=key, changes=changes, spatial_catalog=poc_spatial.catalog(),
                         selections={key: dict(material=material, quote=None, identity=dict(
                             material_id=key, material_revision=1, quote_id=None, quote_revision=None))})
            saved = store._write(conn, workspace, COLLECTION, study)
        return result(store, saved)

    @router.get('/{study_id}')
    def read(study_id: str, workspace: Workspace = 'local', canvas: bool = False):
        study = get(workspace, study_id)
        return result(store, poc_canvas.active(study) if canvas else study)

    @router.post('/{study_id}/preview')
    def preview(study_id: str, payload: dict = Body(...), workspace: Workspace = 'local'):
        study = edit_study(store, get(workspace, study_id), payload)
        return result(store, poc_canvas.active(study) if payload.get('changes', {}).get('canvas') is not None else study)

    @router.patch('/{study_id}')
    def save(study_id: str, payload: dict = Body(...), workspace: Workspace = 'local'):
        previous = get(workspace, study_id); study = edit_study(store, previous, payload)
        canvas = payload.get('changes', {}).get('canvas') is not None
        result(store, poc_canvas.active(study) if canvas else study)
        saved = store.write(workspace, COLLECTION, study, study_id, previous['revision'], 'study_save')
        return result(store, poc_canvas.active(saved) if canvas else saved)

    @router.get('/{study_id}/export')
    def export(study_id: str, expected_revision: int = Query(ge=1), workspace: Workspace = 'local',
               canvas: bool = False, spatial: bool = False):
        study = get(workspace, study_id)
        if study['revision'] != expected_revision:
            raise Conflict('保存版本已变化，请重开后导出。')
        data = result(store, poc_canvas.active(study) if canvas else study)
        return Response((poc_spatial.export_csv if spatial else export_csv)(data), media_type='text/csv; charset=utf-8',
            headers={'Content-Disposition': f'attachment; filename="material-study-{study_id}-v{study["revision"]}.csv"'})
    return router
