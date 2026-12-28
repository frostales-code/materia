"""The public NPS/Forbo research case must not depend on the saved demo study."""
import csv
import io
import json
from copy import deepcopy
from decimal import Decimal
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from server.app import create_app
from server.drawings import geometry_area, parse_drawing

ROOT = Path(__file__).resolve().parents[1]


def seed_case(store):
    """Real public source, agent-authored geometry; never a client measurement."""
    path = ROOT / 'design/reference-cad/NPS-Mesa-Verde-HQ-Loop-Preliminary-Floor-Plan.pdf'
    import hashlib
    source = {'url': 'https://parkplanning.nps.gov/showFile.cfm?projectID=59236&sfid=252142',
              'sha256': hashlib.sha256(path.read_bytes()).hexdigest(), 'locator': 'A1, page 1',
              'source_kind': 'public_preliminary_architectural_drawing'}
    project = store.write('local', 'projects', {'name': 'Public drawing research, authored evaluation quantities', 'lines': []})
    document = store.write('local', 'documents', {'filename': path.name, **source})
    regions = []
    for key, points in [('a', [[100,100],[400,100],[400,300],[100,300],[100,100]]),
                        ('b', [[450,100],[700,100],[700,300],[450,300],[450,100]])]:
        regions.append({'id': key, 'name': f'Evaluation {key}; not a surveyed NPS room', 'points': points,
                        'area': geometry_area(points, '.01'), 'confirmed': True, 'page': 1})
    drawing = store.write('local', 'drawings', {**parse_drawing(path), 'project_id': project['id'],
        'document_id': document['id'], 'scale_confirmed': True, 'scale_factor': '.01', 'regions': regions,
        'measurement_basis': 'Agent-authored test rectangles and scale; not NPS engineering quantities.'})
    manifest = json.loads((ROOT / 'backend-loop/source-manifest.json').read_text(encoding='utf-8'))
    technical = next(s for s in manifest['sources'] if s['id'] == 'forbo-modular-technical')
    source_record = store.write('local', 'sources', {**deepcopy(technical), 'name': technical['title'],
        'manifest_id': technical['id'], 'sha256': technical['raw_sha256']})
    materials = []
    for key, config in zip(('small', 'large'), technical['facts']['configurations']):
        size = ' x '.join(str(n) for n in config['tile_mm']) + ' x 2.5 mm'
        pack = config['pack_m2']
        materials.append(store.write('local', 'materials', {'name': 'Forbo Marmoleum Modular ' + size,
            'category': 'other', 'unit': 'm2', 'sku': key, 'spec': size, 'pack_size': pack, 'pack_unit': 'carton',
            'synthetic': False, 'color': '#788da8', 'uses': ['floor'],
            'evidence': ['Manufacturer technical sheet; not independently verified performance or suitability'],
            'source_refs': [{'source_id': source_record['id'], 'source_revision': source_record['revision'],
                'url': technical['url'], 'sha256': technical['raw_sha256'], 'locator': technical['locator']}]}))
    board = {'name': 'Authored public-source comparison', 'project_id': project['id'], 'project_revision': 1,
        'as_of': '2026-10-13', 'region': 'US-CO', 'budget': None, 'estimate_mode': 'project_quote',
        'cost_boundary': 'material', 'synthetic': False, 'materials': materials, 'quotes': [], 'suppliers': [],
        'attributes': [], 'requirements': [], 'zones': [], 'finishes': [],
        'research_context': {'case_kind': 'public_source_agent_authored_evaluation', 'project_choice_verified': False,
            'geometry_authorship': 'agent', 'source_manifest': 'backend-loop/source-manifest.json',
            'measurement_basis': drawing['measurement_basis'], 'price_status': 'No current comparable quote'}}
    for r in regions:
        fid = 'finish-' + r['id']
        board['finishes'].append({'id': fid, 'code': 'FL-' + r['id'], 'name': r['name'],
            'material_id': materials[0]['id'], 'material_revision': 1, 'quote_id': None, 'quote_revision': None})
        board['zones'].append({'id': 'zone-' + r['id'], 'name': r['name'], 'surface_type': 'floor', 'unit': 'm2',
            'quantity': r['area'], 'waste_rate': '0', 'finish_id': fid, 'locked': False, 'points': r['points'],
            'drawing_id': drawing['id'], 'drawing_revision': 1, 'region_id': r['id'], 'page': 1})
    board = store.write('local', 'workbenches', board)
    return board, drawing


def choice(material, quote=None):
    return {'material_id': material['id'], 'material_revision': material['revision'],
            'quote_id': quote['id'] if quote else None, 'quote_revision': quote['revision'] if quote else None}


@pytest.fixture
def case(tmp_path):
    app = create_app(tmp_path / 'isolated'); board, drawing = seed_case(app.state.store)
    with TestClient(app) as client:
        yield client, board, drawing


def create_payload(board):
    return {'name': 'NPS / Forbo authored research comparison', 'workbench_id': board['id'],
            'expected_workbench_revision': board['revision'], 'zone_ids': [z['id'] for z in board['zones']],
            'baseline': {z['id']: choice(board['materials'][0]) for z in board['zones']},
            'alternatives': [choice(board['materials'][1])]}


def opened(case):
    client, board, _ = case
    response = client.post('/api/poc/studies?workspace=local', json=create_payload(board))
    assert response.status_code == 200, response.text
    return response.json()


def changed(data):
    return {'expected_revision': data['study']['revision'], 'changes': deepcopy(data['study']['changes'])}


def test_public_case_no_demo_no_quotes_and_explicit_alternative(case):
    client, board, _ = case
    data = opened(case)
    assert data['study']['source']['id'] == board['id']
    assert data['study']['source_workspace'] == 'local'
    assert len(data['study']['source']['zones']) == 2
    assert data['study']['source']['quotes'] == []
    assert Decimal(data['baseline']['computed']['area']) == Decimal('11')
    assert data['baseline']['computed']['estimate']['groups'][0]['purchase_quantity'] == '12.5'
    assert data['baseline']['computed']['estimate']['total'] is None
    update = changed(data)
    alternative = next(key for key, c in data['study']['selections'].items()
                       if c['material']['id'] == board['materials'][1]['id'])
    update['changes']['assignments'] = {zid: alternative for zid in update['changes']['assignments']}
    response = client.post(f"/api/poc/studies/{data['study']['id']}/preview?workspace=local", json=update)
    assert response.status_code == 200, response.text
    preview = response.json()
    assert Decimal(preview['replacement']['computed']['estimate']['groups'][0]['purchase_quantity']) == Decimal('15')
    assert preview['difference'] is None
    assert preview['replacement']['computed']['budget_gap'] is None
    assert all(x['status'] == 'not_configured' for x in preview['replacement']['computed']['compliance'].values())
    assert client.app.state.store.get('local', 'workbenches', board['id']) == board


@pytest.mark.parametrize('kind', ['wrong_workspace', 'stale_board', 'duplicate_zones', 'empty_zones',
                                  'five_zones', 'missing_baseline', 'wrong_material', 'wrong_quote'])
def test_creation_rejects_ambiguous_or_invalid_identity(case, kind):
    client, board, _ = case
    payload = create_payload(board); workspace = 'local'
    if kind == 'wrong_workspace': workspace = 'demo'
    elif kind == 'stale_board': payload['expected_workbench_revision'] += 1
    elif kind == 'duplicate_zones': payload['zone_ids'] *= 2
    elif kind == 'empty_zones': payload['zone_ids'] = []
    elif kind == 'five_zones': payload['zone_ids'] = list('abcde')
    elif kind == 'missing_baseline': payload['baseline'].pop('zone-a')
    elif kind == 'wrong_material': payload['baseline']['zone-a']['material_revision'] = 99
    else: payload['baseline']['zone-a'].update(quote_id='unrelated', quote_revision=1)
    response = client.post('/api/poc/studies', params={'workspace': workspace}, json=payload)
    expected = 404 if kind == 'wrong_workspace' else 409 if kind == 'stale_board' else 422
    assert response.status_code == expected, response.text
    assert client.app.state.store.list('local', 'poc_studies') == []


def test_snapshot_save_history_export_and_workspace_isolation(case):
    client, board, drawing = case; data = opened(case); sid = data['study']['id']
    update = changed(data); update['changes']['measurements']['zone-a'] = {
        'quantity': '7', 'confirmed': True, 'note': 'Authored evaluation correction; not field measured'}
    saved = client.patch(f'/api/poc/studies/{sid}?workspace=local', json=update)
    assert saved.status_code == 200, saved.text
    assert saved.json()['study']['revision'] == 2
    assert client.patch(f'/api/poc/studies/{sid}?workspace=local', json=update).status_code == 409
    assert client.get(f'/api/poc/studies/{sid}?workspace=demo').status_code == 404
    store = client.app.state.store
    current = store.get('local','materials',board['materials'][0]['id'])
    store.write('local','materials', {'name': 'later material name'}, current['id'], 1)
    reopened = client.get(f'/api/poc/studies/{sid}?workspace=local').json()
    assert reopened['study']['source']['materials'][0]['name'] == board['materials'][0]['name']
    assert Decimal(reopened['baseline']['computed']['area']) == Decimal(reopened['replacement']['computed']['area']) == Decimal('12')
    assert Decimal(store.get('local','poc_studies',sid,1)['changes']['measurements']['zone-a']['quantity']) == Decimal('6')
    assert client.get(f'/api/poc/studies/{sid}/export?workspace=local&expected_revision=1').status_code == 409
    exported = client.get(f'/api/poc/studies/{sid}/export?workspace=local&expected_revision=2')
    assert exported.status_code == 200
    rows = list(csv.DictReader(io.StringIO(exported.text.lstrip('\ufeff'))))
    assert rows and all(row['study_revision'] == '2' for row in rows)
    assert any('Authored' in row['measurement_basis'] for row in rows)
    assert any(source['sha256'] for source in reopened['study']['provenance']['documents'])
    store.write('local','drawings', {'scale_confirmed': False}, drawing['id'], drawing['revision'])
    stale = client.get(f'/api/poc/studies/{sid}?workspace=local').json()
    assert stale['baseline']['computed']['area'] is None
    assert stale['replacement']['computed']['estimate']['total'] is None


def test_unconfirmed_source_is_not_a_confirmed_study(case):
    client, board, drawing = case
    client.app.state.store.write('local','drawings', {'scale_confirmed': False}, drawing['id'], 1)
    response = client.post('/api/poc/studies?workspace=local', json=create_payload(board))
    assert response.status_code == 409, response.text


def test_missing_packaging_and_shared_finishes_stay_safe(case):
    client, board, _ = case
    board['materials'][1]['pack_size'] = None
    board['zones'][1]['finish_id'] = board['zones'][0]['finish_id']
    board['finishes'] = board['finishes'][:1]
    board = client.app.state.store.write('local','workbenches',board,board['id'],1)
    data = opened((client,board,None)); update = changed(data)
    alternative = next(key for key,c in data['study']['selections'].items() if c['material']['pack_size'] is None)
    update['changes']['assignments']['zone-a'] = alternative
    response = client.post(f"/api/poc/studies/{data['study']['id']}/preview?workspace=local",json=update)
    assert response.status_code == 200, response.text
    value = response.json()['replacement']
    groups = value['computed']['estimate']['groups']
    assert len(groups) == 2
    assert next(g for g in groups if g['line_ids']==['zone-a'])['purchase_quantity'] is None
    assert Decimal(next(g for g in groups if g['line_ids']==['zone-b'])['purchase_quantity']) == Decimal('5')


@pytest.mark.parametrize('uses', [None, [], ['wall'], 'floor', 'flooring'])
def test_material_floor_applicability_must_be_explicit(case, uses):
    client, board, _ = case
    if uses is None:
        board['materials'][0].pop('uses')
    else:
        board['materials'][0]['uses'] = uses
    board = client.app.state.store.write('local', 'workbenches', board, board['id'], 1)
    response = client.post('/api/poc/studies?workspace=local', json=create_payload(board))
    assert response.status_code == 422, response.text
    assert client.app.state.store.list('local', 'poc_studies') == []


def test_manufacturer_provenance_frozen_in_replay_and_each_csv_row(case):
    client, board, _ = case
    data = opened(case); study = data['study']; provenance = study['provenance']
    source = next(s for s in provenance['sources'] if s.get('manifest_id') == 'forbo-modular-technical')
    assert source['url'].startswith('https://forbo.blob.core.windows.net/')
    assert len(source['raw_sha256']) == 64 and source['locator']
    refs = provenance['selection_references']
    assert len(refs) == 2
    assert all(r['reference']['sha256'] == source['raw_sha256'] for r in refs)
    assert all(r['resolution'] == 'frozen_source' for r in refs)
    client.app.state.store.write('local', 'sources', {'url': 'https://example.invalid/later'}, source['id'], 1)
    replay = client.get(f"/api/poc/studies/{study['id']}?workspace=local").json()
    assert replay['study']['provenance'] == provenance
    exported = client.get(f"/api/poc/studies/{study['id']}/export?workspace=local&expected_revision=1")
    assert exported.status_code == 200
    rows = list(csv.DictReader(io.StringIO(exported.text.lstrip('\ufeff'))))
    assert rows
    assert all(json.loads(row['evidence_provenance']) == provenance for row in rows)
    assert provenance['research_context']['geometry_authorship'] == 'agent'
    assert provenance['research_context']['project_choice_verified'] is False


def test_unresolved_material_source_is_not_silently_dropped(case):
    client, board, _ = case
    board['materials'][0]['source_refs'] = [{'source_id': 'does-not-exist', 'locator': 'unverified link'}]
    board = client.app.state.store.write('local', 'workbenches', board, board['id'], 1)
    data = opened((client, board, None))
    ref = next(r for r in data['study']['provenance']['selection_references']
               if r['entity_id'] == board['materials'][0]['id'])
    assert ref['resolution'] == 'unresolved'
    assert ref['reference']['source_id'] == 'does-not-exist'
    assert data['baseline']['computed']['estimate']['total'] is None


def test_material_api_can_record_declared_uses_and_source_reference(case):
    client, board, _ = case
    source_ref = board['materials'][0]['source_refs'][0]
    response = client.post('/api/materials?workspace=local', json={
        'name': 'Explicit floor use research candidate', 'unit': 'm2', 'uses': ['floor'],
        'source_refs': [source_ref]})
    assert response.status_code == 200, response.text
    saved = response.json()
    assert saved['uses'] == ['floor']
    assert saved['source_refs'][0]['sha256'] == source_ref['sha256']
    assert client.post('/api/materials?workspace=local', json={
        'name': 'invalid use', 'uses': ['flooring']}).status_code == 422


def test_historical_usd_list_cannot_become_current_cny_project_quote(case):
    client, board, _ = case
    manifest = json.loads((ROOT / 'backend-loop/source-manifest.json').read_text(encoding='utf-8'))
    historic = next(s for s in manifest['sources'] if s['id'] == 'forbo-sourcewell-2023')
    source = client.app.state.store.write('local', 'sources', {**historic, 'manifest_id': historic['id']})
    material = board['materials'][0]
    quote = {'id': 'historical-observation', 'revision': 1, 'material_id': material['id'],
        'material_revision': material['revision'], 'supplier_id': 'unverified-sourcewell-supplier',
        'source_id': source['id'], 'locator': historic['locator'],
        'unit_price': historic['facts']['observations'][0]['retail_per_carton'],
        'price_unit': 'pack', 'price_kind': 'reference', 'quoted_on': historic['published_on'],
        'valid_until': None, 'currency': historic['facts']['currency'], 'region': 'US-CO',
        'status': 'pending', 'tax_mode': 'unknown', 'tax_rate': None, 'freight': None,
        'scope': 'material', 'moq': '0', 'tiers': []}
    board['quotes'] = [quote]
    board = client.app.state.store.write('local', 'workbenches', board, board['id'], 1)
    payload = create_payload(board)
    payload['baseline'] = {zid: choice(material, quote) for zid in payload['zone_ids']}
    response = client.post('/api/poc/studies?workspace=local', json=payload)
    assert response.status_code == 200, response.text
    result = response.json()
    assert result['baseline']['computed']['estimate']['total'] is None
    assert result['difference'] is None
    issues = ' '.join(result['baseline']['computed']['estimate']['groups'][0]['issues'])
    assert '币种' in issues and '参考价' in issues and '有效期未知' in issues
    assert any(s.get('manifest_id') == 'forbo-sourcewell-2023' for s in result['study']['provenance']['sources'])
