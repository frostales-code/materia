"""Versioned, read-only product research catalog; no automatic study migration.

Product configurations, appearance options, quoted prices and evidence have
separate identities. Only an explicit study selection freezes a catalog record.
"""
import csv
import hashlib
import io
import json
from copy import deepcopy
from datetime import date
from decimal import Decimal, InvalidOperation
from pathlib import Path

from fastapi import APIRouter, HTTPException, Query
from .ingestion import csv_cell

CATALOG_PATH = Path(__file__).resolve().parents[1] / 'resources/poc-catalog-v1.json'
TOKEN_PREFIX = 'catalog~'
CATEGORIES = [
 ('tile','瓷砖 / 岩板'),('stone','天然 / 人造石'),('wood_floor','木地板'),
 ('resilient','弹性地材 / 地毯'),('wood_panel','木质板 / 饰面'),('coating','涂料 / 基层'),
 ('board','石膏 / 水泥板'),('metal','金属饰面'),('glass','建筑玻璃'),
 ('insulation','保温 / 声学'),('waterproof','防水 / 密封 / 粘结'),('covering','墙纸 / 装饰膜')]


_CATALOG_CACHE: tuple[tuple[str, int, int], dict] | None = None


def load_catalog():
    global _CATALOG_CACHE
    st = CATALOG_PATH.stat()
    cache_key = (str(CATALOG_PATH), st.st_mtime_ns, st.st_size)
    if _CATALOG_CACHE is not None and _CATALOG_CACHE[0] == cache_key:
        return deepcopy(_CATALOG_CACHE[1])
    data = json.loads(CATALOG_PATH.read_text(encoding='utf-8'))
    if data.get('schemaVersion') != 1:
        raise ValueError('材料目录版本不支持。')
    for kind in ('families','configurations','sources','quotes','standards'):
        entries = data.get(kind, [])
        if len({x['id'] for x in entries}) != len(entries):
            raise ValueError(f'目录 {kind} 存在重复身份。')
    data['contentHash'] = hashlib.sha256(json.dumps(data, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()
    data['categories'] = [{'id': key, 'name': name} for key,name in CATEGORIES]
    _CATALOG_CACHE = (cache_key, data)
    return deepcopy(data)


def dec(value, field='价格'):
    try:
        if isinstance(value, bool): raise ValueError()
        parsed = Decimal(str(value))
        if not parsed.is_finite() or parsed < 0: raise ValueError()
        return parsed
    except (InvalidOperation, ValueError, TypeError):
        raise ValueError(f'{field}须为非负有限数字。') from None


def iso(value, field='日期'):
    try: return date.fromisoformat(value)
    except (ValueError, TypeError): raise ValueError(f'{field}须为 YYYY-MM-DD。') from None


def standard_at(standards, standard_id, as_of):
    day = iso(as_of)
    return next((s for s in standards if s.get('standardId') == standard_id and iso(s['effectiveFrom']) <= day and (not s.get('effectiveTo') or day < iso(s['effectiveTo']))), None)


def assess_requirement(configuration, requirement, context, standards):
    """Assess one explicitly supplied requirement, never infer code compliance.

    A manufacturer page alone cannot certify a building scenario. A report must
    match the metric, method, unit and effective standard edition. Requirements
    also retain a clause and official source, rather than a timeless badge.
    """
    unknown = lambda reason: {'status':'unknown','reason':reason}
    if not requirement or not requirement.get('clause') or not requirement.get('officialUrl'):
        return unknown('未设置带条款依据的项目要求。')
    for key in requirement.get('requiredContext', ['use','region','asOf']):
        if not context.get(key): return unknown(f'缺少项目条件：{key}。')
    if context.get('use') not in configuration.get('uses', []):
        return unknown('项目部位不在此配置的声明用途内。')
    active = standard_at(standards, requirement['standardId'], context['asOf'])
    if not active or active['edition'] != requirement.get('standardEdition'):
        return unknown('要求的标准版本与项目日期不匹配，须复核适用版。')
    facts = [f for f in configuration.get('facts',[]) if f.get('metric') == requirement.get('metric')]
    if any(f.get('reviewState') == 'conflict' for f in facts): return unknown('指标证据冲突。')
    matches = [f for f in facts if f.get('evidenceType') == 'test_report' and f.get('reportId') and f.get('reportUrl') and f.get('reviewState') == 'verified' and f.get('standardId') == active['standardId'] and f.get('standardEdition') == active['edition'] and f.get('configurationId') == configuration.get('id') and f.get('issuedOn') and iso(f['issuedOn']) <= iso(context['asOf']) and f.get('unit','') == requirement.get('unit','') and f.get('method','') == requirement.get('method','') and f.get('value') is not None]
    if not matches: return unknown('缺少适用版本、方法与配置匹配的检测报告。')
    if len({json.dumps(f['value'],sort_keys=True) for f in matches}) > 1: return unknown('匹配检测报告的指标值不一致，需核对冲突。')
    fact = matches[0]
    operator = requirement.get('operator')
    try:
        if operator == 'in': passes = str(fact['value']) in requirement.get('values',[])
        elif operator == 'gte': passes = Decimal(str(fact['value'])) >= Decimal(str(requirement['value']))
        elif operator == 'lte': passes = Decimal(str(fact['value'])) <= Decimal(str(requirement['value']))
        else: return unknown('该要求尚无可比较的判定方式。')
    except (InvalidOperation, ValueError, KeyError): return unknown('指标值或要求不可直接比较。')
    if not passes: return {'status':'not_met','reason':'匹配的有效证据不满足此项要求。'}
    unmet = [f'{key}={value}' for key,value in fact.get('conditions',{}).items() if context.get(key) != value]
    if unmet: return {'status':'conditional','reason':'尚待满足构造 / 安装条件：' + '；'.join(unmet)}
    return {'status':'met','reason':'已证实满足此项已设要求；不代表整个建筑场景合规。'}


def quote_eligible(quote, *, unit='m2', currency='CNY', scope='material', region=None, as_of=None):
    if quote.get('unitPrice') is None or quote.get('status') not in ('published','reviewed'):
        return False
    dec(quote['unitPrice'])
    if quote.get('priceUnit') != unit or quote.get('currency') != currency or quote.get('scope') != scope:
        return False
    if quote.get('taxMode') != 'included' or quote.get('freightMode') != 'excluded' or quote.get('laborMode') != 'excluded':
        return False
    if not quote.get('quotedOn') or not quote.get('validUntil') or not quote.get('region') or not quote.get('sourceId'):
        return False
    if region and quote['region'] != region: return False
    day = iso(as_of or date.today().isoformat())
    return iso(quote['quotedOn']) <= day <= iso(quote['validUntil'])


def evidence_level(configuration):
    facts = configuration.get('facts',[])
    if any(f.get('evidenceType') == 'test_report' and f.get('reportUrl') for f in facts): return 'report'
    if any(f.get('evidenceType') == 'technical_document' for f in facts): return 'technical'
    return 'product_page'


def catalog_rows(data):
    families = {f['id']:f for f in data['families']}
    sources = {s['id']:s for s in data['sources']}
    for config in data['configurations']:
        family = families[config['familyId']]
        related = [sources[sid] for sid in config.get('sourceIds',family.get('sourceIds',[])) if sid in sources]
        quotes = [q for q in data.get('quotes',[]) if q['configurationId'] == config['id']]
        yield {**deepcopy(config),'family':family,'sources':related,'quotes':quotes,
               'evidenceLevel':evidence_level(config),'quoteStatus':'priced' if any(q.get('unitPrice') is not None for q in quotes) else 'unmapped_range' if config.get('sourcePrice') else 'inquiry',
               'scenario':{'status':'unknown','reason':'未设置项目用途、防火等适用条件，且未完成检测报告核验。'}}


def filter_catalog(data, **filters):
    minimum = dec(filters['priceMin']) if filters.get('priceMin') not in (None,'') else None
    maximum = dec(filters['priceMax']) if filters.get('priceMax') not in (None,'') else None
    if minimum is not None and maximum is not None and minimum > maximum: raise ValueError('最低价格不能高于最高价格。')
    updated = iso(filters['updatedAfter']) if filters.get('updatedAfter') else None
    checked = iso(filters['checkedAfter']) if filters.get('checkedAfter') else None
    performance_min = dec(filters['performanceMin'],'性能阈值') if filters.get('performanceMin') not in (None,'') else None
    if performance_min is not None and not filters.get('performance'): raise ValueError('请先选择指标再设置阈值。')
    def choice(value): return set(str(value).split(',')) if value else set()
    result=[]
    for row in catalog_rows(data):
        family=row['family']
        if filters.get('q') and filters['q'].casefold() not in ' '.join([family['manufacturer'],family['name'],row['name'],row['material'],row.get('spec','')]).casefold(): continue
        if choice(filters.get('category')) and family['category'] not in choice(filters['category']): continue
        if choice(filters.get('use')) and not choice(filters['use']).intersection(row['uses']): continue
        if choice(filters.get('material')) and row['material'] not in choice(filters['material']): continue
        if choice(filters.get('performance')) and not choice(filters['performance']).intersection(f['metric'] for f in row.get('facts',[])): continue
        if choice(filters.get('evidence')) and row['evidenceLevel'] not in choice(filters['evidence']): continue
        if choice(filters.get('sourceKind')) and not choice(filters['sourceKind']).intersection(s.get('kind','') for s in row['sources']): continue
        if updated and not any(s.get('updatedOn') and iso(s['updatedOn']) >= updated for s in row['sources']): continue
        if checked and not any(s.get('checkedAt') and iso(s['checkedAt']) >= checked for s in row['sources']): continue
        if performance_min is not None:
            verified = [f for f in row.get('facts',[]) if f.get('metric') in choice(filters['performance']) and f.get('reviewState') == 'verified' and f.get('evidenceType') == 'test_report' and f.get('reportId') and f.get('reportUrl') and f.get('unit','') == filters.get('performanceUnit','')]
            if not any(Decimal(str(f['value'])).is_finite() and Decimal(str(f['value'])) >= performance_min for f in verified if str(f.get('value','')).replace('.','',1).isdigit()): continue
        if filters.get('quoteStatus') and row['quoteStatus'] != filters['quoteStatus']: continue
        if minimum is not None or maximum is not None or filters.get('quoteStatus') == 'priced':
            matches=[q for q in row['quotes'] if quote_eligible(q,unit=filters.get('priceUnit') or 'm2',currency=filters.get('currency') or 'CNY',scope=filters.get('scope') or 'material',region=filters.get('region'),as_of=filters.get('asOf')) and (minimum is None or dec(q['unitPrice'])>=minimum) and (maximum is None or dec(q['unitPrice'])<=maximum)]
            if not matches: continue
            row['matchingQuoteIds']=[q['id'] for q in matches]
        result.append(row)
    return result


def selection_token(version, config_id, appearance_id, quote_id=None):
    if any('~' in value for value in [version,config_id,appearance_id,quote_id or '-']): raise ValueError('目录身份无效。')
    return '~'.join(['catalog',version,config_id,appearance_id,quote_id or '-'])


def freeze_selection(token, zone, base_material, base_quote, as_of, data=None, region=None):
    data = data or load_catalog()
    parts=token.split('~')
    if len(parts)!=5 or parts[0]!='catalog' or parts[1]!=data['catalogVersion']: raise ValueError('目录版本已变化，请重新选择材料配置。')
    _,version,config_id,appearance_id,quote_id=parts
    config=next((c for c in data['configurations'] if c['id']==config_id),None)
    if not config: raise ValueError('材料配置不存在。')
    family=next(f for f in data['families'] if f['id']==config['familyId'])
    appearance=next((v for v in config['appearances'] if v['id']==appearance_id),None)
    if not appearance: raise ValueError('外观不属于此材料配置。')
    if zone['surface_type'] not in config['uses']: raise ValueError('该材料用途不适用于当前地面区域；可保留为查阅资料。')
    if config['unit'] != zone['unit'] or config['unit']!='m2': raise ValueError('该材料计量单位不能直接用于当前面积。')
    quote=None
    if quote_id!='-':
        quote=next((q for q in data['quotes'] if q['id']==quote_id),None)
        if not quote or quote['configurationId']!=config_id or appearance_id not in quote.get('appearanceIds',[]): raise ValueError('此报价不覆盖所选配置和外观。')
        if not region or region.startswith('示例') or not quote_eligible(quote,as_of=as_of,region=region): raise ValueError('该报价单位、币种、日期或费用口径不可用于当前试算。')
        if not config.get('packSize') or not config.get('packEvidenceSourceId'): raise ValueError('缺少采购包装依据，暂不能按此报价试算。')
    material_id=f'catalog-{version}-{config_id}'
    material={**deepcopy(base_material),'id':material_id,'revision':config.get('revision',1),'name':f"{family['manufacturer']} {config['name']}",'sku':config_id,'category':config.get('engineCategory','other'),'spec':config.get('spec','待核对'),'unit':'m2','pack_size':config.get('packSize'),'pack_unit':config.get('packUnit'),'synthetic':False,'notes':'官方产品资料；项目符合性未知','color':'#788da8','image_url':'','image_kind':'none','image_source':'','tags':[]}
    engine_quote=None
    if quote:
        is_formal = quote.get('priceKind') == 'project_quote' or quote.get('status') == 'reviewed'
        engine_quote={**deepcopy(base_quote),'id':f"catalog-{version}-{quote['id']}",'revision':quote['revision'],'material_id':material_id,'material_revision':material['revision'],'supplier_id':None,'region':quote['region'],'unit_price':quote['unitPrice'],'currency':quote['currency'],'price_unit':'m2','tax_mode':'included','scope':'material','freight':'0','moq':str(quote.get('moq','0')),'tiers':deepcopy(quote.get('tiers',[])),'quoted_on':quote['quotedOn'],'valid_until':quote['validUntil'],'status':'approved','price_kind':'project_quote' if is_formal else 'public_reference','synthetic':False,'source_kind':'formal' if is_formal else ('public_reference' if quote['status'] == 'published' else 'trial'),'source_id':None,'document_id':None,'locator':f"{quote['sourceId']} · 地区 {quote['region']}；所选报价快照"}
    ids=set(config.get('sourceIds',[])+family.get('sourceIds',[]))
    if quote: ids.add(quote['sourceId'])
    return {'catalogVersion':version,'contentHash':data['contentHash'],'configuration':deepcopy(config),'family':deepcopy(family),'appearance':deepcopy(appearance),'quote':deepcopy(quote),'sources':[deepcopy(s) for s in data['sources'] if s['id'] in ids],'standards':deepcopy(data['standards']),'material':material,'engineQuote':engine_quote,'scenario':{'status':'unknown','reason':'未核验完整项目条件及匹配检测报告。'}}


def apply_catalog_selections(study, zones=None):
    source=study['source']; snapshots=study.setdefault('catalog_snapshots',{})
    zones = {z['id']: z for z in (source['zones'] if zones is None else zones)}
    for zid,token in study['changes']['assignments'].items():
        if not token.startswith(TOKEN_PREFIX): continue
        if token not in snapshots:
            zone=zones[zid]
            snapshots[token]=freeze_selection(token,zone,source['materials'][0],source['quotes'][0],source['as_of'],region=source.get('region'))
        snap=snapshots[token]
        zone=zones[zid]
        if zone['surface_type'] not in snap['configuration']['uses']: raise ValueError('已保存配置不适用于当前部位。')
        if not any(m['id']==snap['material']['id'] for m in source['materials']): source['materials'].append(deepcopy(snap['material']))
        if snap['engineQuote'] and not any(q['id']==snap['engineQuote']['id'] for q in source['quotes']): source['quotes'].append(deepcopy(snap['engineQuote']))
    study['export_schema_version']=2
    return study


def export_catalog_csv(data):
    study=data['study']; out=io.StringIO(); writer=csv.writer(out)
    headers=['试算版本','目录版本','方案','行类型','区域或采购组','净面积_m2','配置ID','配置版本','外观ID','外观名称','材料','报价ID','报价版本','原报价单价','单位','币种','地区','报价日期','税费口径','运输','人工','采购量','金额_CNY','状态','项目符合性','证据来源','计量说明']
    writer.writerow(headers)
    def write(values): writer.writerow([v if isinstance(v,Decimal) else csv_cell('待核对' if v is None else v) for v in values])
    for key in ['baseline','replacement']:
        board=data[key]['board']; computed=data[key]['computed']
        for z in board['zones']:
            finish=next(f for f in board['finishes'] if f['id']==z['finish_id']); material=next(m for m in board['materials'] if m['id']==finish['material_id'])
            quote=next((q for q in board['quotes'] if q['id']==finish['quote_id']),{})
            token=study['changes']['assignments'][z['id']] if key=='replacement' else ''
            snap=study.get('catalog_snapshots',{}).get(token); cfg=snap['configuration'] if snap else {}; appearance=snap['appearance'] if snap else {}; original=snap.get('quote') or {} if snap else {}
            pooled = study.get('pool_materials', {}).get(token)
            evidence = ' | '.join(s['url'] for s in snap['sources']) if snap else '模拟材料与报价；性能未核验'
            if pooled:
                evidence = ' | '.join(s['url'] for s in pooled['sources'] if s.get('url')) or pooled.get('imageUrl') or pooled['priceBasis']
            line=next(l for l in computed['estimate']['lines'] if l['line_id']==z['id'])
            write([study['revision'],snap['catalogVersion'] if snap else study['catalog_version'],board['name'],'区域分摊（不重复计费）',z['name'],z['quantity'],cfg.get('id',material['id']),cfg.get('revision',material['revision']),appearance.get('id',''),appearance.get('name',''),material['name'],original.get('id',quote.get('id')),original.get('revision',quote.get('revision')),original.get('unitPrice',quote.get('unit_price')),original.get('priceUnit','m2'),original.get('currency','CNY'),original.get('region','模拟' if not snap else '待核对'),original.get('quotedOn',quote.get('quoted_on')),original.get('taxMode','included' if not snap else 'unknown'),original.get('freightMode','excluded' if not snap else 'unknown'),original.get('laborMode','excluded' if not snap else 'unknown'),None,line['amount'],line['status'],'unknown', evidence,study['changes']['measurements'][z['id']]['note']])
        for kind,amount,status,group in [('采购组',g['amount'],g['status'],g) for g in computed['estimate']['groups']]+[('方案总额',computed['estimate']['total'],computed['estimate']['status'],{})]:
            row=['']*len(headers); row[0:5]=[study['revision'],'mixed-v1',board['name'],kind,' / '.join(group.get('line_ids',[]))];row[5]=group.get('net_quantity',computed['area']);row[21]=group.get('purchase_quantity');row[22]=amount;row[23]=status;row[24]='unknown';write(row)
    for kind,value in [('方案差额（替换减基准）',data['difference']),('预算',study['changes']['budget'])]:
        row=['']*len(headers);row[0:4]=[study['revision'],'mixed-v1','双方案比较',kind];row[22]=Decimal(value) if value is not None else None;row[23]='complete' if value is not None else 'incomplete';write(row)
    return '\ufeff'+out.getvalue()


def catalog_router():
    router=APIRouter(prefix='/catalog')
    @router.get('')
    def browse(q:str='',category:str='',use:str='',material:str='',priceMin:str='',priceMax:str='',priceUnit:str='m2',currency:str='CNY',scope:str='material',region:str='',asOf:str='',quoteStatus:str='',performance:str='',performanceMin:str='',performanceUnit:str='',sourceKind:str='',updatedAfter:str='',checkedAfter:str='',evidence:str='',page:int=Query(1,ge=1),pageSize:int=Query(6,ge=1,le=60)):
        data=load_catalog()
        try: rows=filter_catalog(data,**{k:v for k,v in locals().copy().items() if k not in ('data','page','pageSize')})
        except ValueError as error: raise HTTPException(422,str(error)) from error
        facets={'materials':sorted({c['material'] for c in data['configurations']}),'uses':sorted({u for c in data['configurations'] for u in c['uses']}),'performance':sorted({f['metric'] for c in data['configurations'] for f in c.get('facts',[])})}
        return {'schemaVersion':1,'catalogVersion':data['catalogVersion'],'contentHash':data['contentHash'],'familyCount':len(data['families']),'configurationCount':len(data['configurations']),'categories':data['categories'],'facets':facets,'standards':data['standards'],'total':len(rows),'page':page,'pageSize':pageSize,'items':rows[(page-1)*pageSize:page*pageSize]}
    @router.post('/assess')
    def assess(payload: dict):
        data=load_catalog()
        configuration=next((c for c in data['configurations'] if c['id']==payload.get('configurationId')),None)
        if not configuration: raise HTTPException(404,'材料配置不存在。')
        try: return assess_requirement(configuration,payload.get('requirement'),payload.get('context') or {},data['standards'])
        except (ValueError,KeyError,TypeError): raise HTTPException(422,'要求或项目条件格式无效。') from None
    return router
