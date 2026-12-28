"""Catalog integration uses independent temp data; original six-candidate tests stay intact."""
import csv
import io
import json
from copy import deepcopy
from pathlib import Path
import pytest
from fastapi.testclient import TestClient
from server.app import create_app
from server import poc_catalog as cat
FIXTURE=json.loads((Path(__file__).parent/'fixtures/poc-source.json').read_text())
@pytest.fixture
def client(tmp_path):
 app=create_app(tmp_path/'data')
 with app.state.store.connect() as conn:
  for key,collection in [('board','workbenches'),('drawing','drawings'),('project','projects')]:
   item=deepcopy(FIXTURE[key]); values=('demo',collection,item['id'],item['revision'],json.dumps(item))
   conn.execute('INSERT INTO entities VALUES(?,?,?,?,?)',values);conn.execute('INSERT INTO versions VALUES(?,?,?,?,?)',values)
 with TestClient(app) as c: yield c

def opened(client):return client.post('/api/poc').json()
def edit(data):return {'expected_revision':data['study']['revision'],'changes':deepcopy(data['study']['changes'])}
def selection(data,config='rebirth-600-600',appearance='unspecified',quote=None):return cat.selection_token(data['catalogVersion'],config,appearance,quote)
def priced_catalog():
 data=cat.load_catalog();cfg=next(c for c in data['configurations'] if c['id']=='rebirth-600-600');cfg.update(packSize='1.44',packEvidenceSourceId=cfg['sourceIds'][0]);cfg['appearances']=[{'id':'gray','name':'灰'},{'id':'white','name':'白'},{'id':'gold','name':'金'}]
 base={'id':'test-q1','revision':2,'configurationId':cfg['id'],'appearanceIds':['gray','white'],'unitPrice':'68','priceUnit':'m2','currency':'CNY','region':'上海','quotedOn':'2026-10-01','validUntil':'2026-12-31','status':'reviewed','scope':'material','taxMode':'included','freightMode':'excluded','laborMode':'excluded','sourceId':cfg['sourceIds'][0]}
 data['quotes']=[base,{**deepcopy(base),'id':'test-q2','appearanceIds':['gold'],'unitPrice':'80'}]
 return data,cfg

def test_seed_counts_truth_and_functional_variants():
 data=cat.load_catalog();assert len(data['families'])==25;assert len(data['configurations'])==43;assert len({f['category'] for f in data['families']})==12
 assert len(cat.filter_catalog(data,material='同质 PVC'))==1
 assert {c['material'] for c in cat.filter_catalog(data,q='Rebirth')}=={'陶瓷'}
 assert len(cat.filter_catalog(data,q='Eurodekor'))==2
 assert len(cat.filter_catalog(data,q='Heradesign'))==2
 assert len(cat.filter_catalog(data,q='标准纸面'))==4 and len(cat.filter_catalog(data,q='耐水纸面'))==3
 assert all(s['updatedOn'] is None for s in data['sources'])
 assert not data['quotes']

def test_catalog_get_does_not_migrate_legacy_study(client):
 before=opened(client);r=client.get('/api/poc/catalog');assert r.status_code==200,r.text
 assert r.json()['total']==43 and len(r.json()['items'])==6
 assert client.get('/api/poc').json()==before
 assert len(before['study']['source']['materials'])==6 and len(before['study']['source']['quotes'])==5
 assert 'catalog_snapshots' not in before['study']
 assert all(len(row)==16 for row in csv.reader(io.StringIO(client.get('/api/poc/export?expected_revision=1').text.lstrip('\ufeff'))))

def test_official_range_price_is_preserved_but_not_comparable():
 data=cat.load_catalog();rows=cat.filter_catalog(data,quoteStatus='unmapped_range');assert len(rows)==2
 assert {r['sourcePrice']['min'] for r in rows}=={'888','495'}
 assert all(r['sourcePrice']['normalizedPrice'] is None for r in rows)
 assert cat.filter_catalog(data,priceMin='0',priceMax='100000',priceUnit='L')==[]
 assert cat.filter_catalog(data,evidence='report')==[]
 assert cat.filter_catalog(data,performance='导热系数',performanceMin='0',performanceUnit='W/(m·K)')==[]
 assert cat.filter_catalog(data,updatedAfter='2020-01-01')==[]
 assert len(cat.filter_catalog(data,checkedAfter='2026-10-11'))==43

def test_and_or_filters_and_pagination(client):
 data=cat.load_catalog(); rows=cat.filter_catalog(data,category='tile,wood_floor',use='floor',material='陶瓷')
 assert len(rows)==3 and all(r['family']['category']=='tile' for r in rows)
 assert len(cat.filter_catalog(data,category='board',use='floor'))==0
 r=client.get('/api/poc/catalog',params={'category':'board','pageSize':2,'page':2}).json();assert r['total']==7 and len(r['items'])==2
 assert client.get('/api/poc/catalog?priceMin=100&priceMax=10').status_code==422

@pytest.mark.parametrize('bad',['-1','NaN','Infinity','abc'])
def test_price_range_rejects_invalid(bad):
 with pytest.raises(ValueError):cat.filter_catalog(cat.load_catalog(),priceMin=bad)

def test_prices_same_quote_all_conditions_and_boundaries():
 data,cfg=priced_catalog();assert len(cat.filter_catalog(data,priceMin='68',priceMax='68',region='上海',asOf='2026-10-10'))==1
 assert cat.filter_catalog(data,priceMin='68.01',priceMax='79.99')==[]
 for field,value in [('priceUnit','L'),('priceUnit','piece'),('priceUnit','kg'),('currency','USD'),('scope','installed'),('region','北京'),('asOf','2027-01-01')]:
  assert cat.filter_catalog(data,priceMin='0',**{field:value})==[]
 data['quotes'][0]['unitPrice']='0';assert len(cat.filter_catalog(data,priceMin='0',priceMax='0'))==1
 data['quotes'][0]['taxMode']='unknown';assert cat.filter_catalog(data,priceMin='0',priceMax='0')==[]
 data['quotes'][1]['region']='北京';assert cat.filter_catalog(data,priceMin='80',priceMax='80',region='上海')==[]
 data['quotes'][0]['quotedOn']=None;assert cat.filter_catalog(data,priceMin='0',priceMax='68')==[]

def test_unknown_selection_preview_save_reopen_snapshot_export(client,monkeypatch):
 catalog=cat.load_catalog();data=opened(client);change=edit(data);zid=change['changes']['selected_zone'];token=selection(catalog);change['changes']['assignments'][zid]=token
 preview=client.post('/api/poc/preview',json=change);assert preview.status_code==200,preview.text
 r=preview.json();assert r['replacement']['computed']['estimate']['total'] is None and r['difference'] is None and r['replacement']['computed']['budget_gap'] is None
 assert client.get('/api/poc').json()==data
 official_group=next(g for g in r['replacement']['computed']['estimate']['groups'] if zid in g['line_ids']);assert official_group['purchase_quantity'] is None and official_group['pack_count'] is None and official_group['net_quantity'] is not None
 schedule=next(s for s in r['replacement']['computed']['schedule'] if zid in s['zone_ids']);assert schedule['purchase_quantity'] is None and schedule['net_quantity'] is not None
 saved=client.patch('/api/poc',json=change);assert saved.status_code==200,saved.text
 expected=saved.json();assert expected['study']['export_schema_version']==2
 assert client.patch('/api/poc',json=change).status_code==409
 monkeypatch.setattr(cat,'load_catalog',lambda:(_ for _ in ()).throw(AssertionError('historical read must not read live catalog')))
 assert client.get('/api/poc').json()==expected
 rows=list(csv.reader(io.StringIO(client.get('/api/poc/export?expected_revision=2').text.lstrip('\ufeff'))));assert all(len(row)==27 for row in rows)
 region=next(row for row in rows[1:] if row[2]=='替换方案' and row[6]=='rebirth-600-600');assert region[8]=='unspecified' and region[24]=='unknown' and 'marcopolo' in region[25]
 assert any(row[22]=='待核对' and row[3]=='方案总额' for row in rows)
 bad=edit(expected);bad['changes']['assignments'][zid]=expected['study']['catalog_snapshots'][token]['material']['id'];assert client.post('/api/poc/preview',json=bad).status_code==422

def test_colors_merge_procurement_but_price_difference_separates(client,monkeypatch):
 catalog,cfg=priced_catalog();monkeypatch.setattr(cat,'load_catalog',lambda:deepcopy(catalog));data=opened(client)
 study=data['study'];study['source']['region']='上海';client.app.state.store.write('demo','poc_studies',study,study['id'],study['revision'],'test_region')
 data=client.get('/api/poc').json();change=edit(data);ids=list(change['changes']['assignments']);
 for zid,color in zip(ids,['gray','white','gold','gray']):change['changes']['assignments'][zid]=selection(catalog,appearance=color,quote='test-q2' if color=='gold' else 'test-q1')
 r=client.post('/api/poc/preview',json=change);assert r.status_code==200,r.text
 estimate=r.json()['replacement']['computed']['estimate'];assert estimate['total'] is not None;assert len(estimate['groups'])==2
 assert len([m for m in r.json()['study']['source']['materials'] if m['id'].startswith('catalog-')])==1
 assert len({snap['configuration']['id'] for snap in r.json()['study']['catalog_snapshots'].values()})==1
 bad=deepcopy(change);bad['changes']['assignments'][ids[0]]=selection(catalog,appearance='gold',quote='test-q1');assert client.post('/api/poc/preview',json=bad).status_code==422
 saved=client.patch('/api/poc',json=change);assert saved.status_code==200,saved.text
 rows=list(csv.reader(io.StringIO(client.get('/api/poc/export?expected_revision=3').text.lstrip('\ufeff'))));assert {'gray','white','gold'}<={r[8] for r in rows}

def test_region_mismatch_and_nonfloor_rejected(client,monkeypatch):
 catalog,cfg=priced_catalog();monkeypatch.setattr(cat,'load_catalog',lambda:deepcopy(catalog));data=opened(client);change=edit(data);zid=change['changes']['selected_zone']
 change['changes']['assignments'][zid]=selection(catalog,appearance='gray',quote='test-q1');assert client.post('/api/poc/preview',json=change).status_code==422
 change['changes']['assignments'][zid]=selection(catalog,'nippon-1277-base');assert client.post('/api/poc/preview',json=change).status_code==422
 change['changes']['assignments'][zid]=cat.selection_token('old-version',cfg['id'],'gray');assert client.post('/api/poc/preview',json=change).status_code==422

def test_standard_edition_boundary_no_automatic_report_upgrade():
 standards=cat.load_catalog()['standards'];assert cat.standard_at(standards,'GB8624','2026-12-31')['edition']=='2012';assert cat.standard_at(standards,'GB8624','2027-01-01')['edition']=='2025'
 assert cat.standard_at(standards,'GB18580','2026-05-31') is None
 assert cat.standard_at(standards,'GB18580','2026-06-01')['edition']=='2025'
 requirement={'clause':'test-clause','officialUrl':'https://example.test/standard','standardId':'GB8624','standardEdition':'2012','metric':'test-class','method':'test-method','unit':'','operator':'in','values':['A']}
 context={'use':'floor','region':'上海','asOf':'2026-12-31'}
 fact={'standardId':'GB8624','configurationId':'test-cfg','issuedOn':'2026-01-01','metric':'test-class','value':'A','method':'test-method','unit':'','standardEdition':'2012','evidenceType':'test_report','reportId':'test-report','reportUrl':'https://example.test/report','reviewState':'verified','conditions':{'installation':'test-system'}}
 cfg={'id':'test-cfg','uses':['floor'],'facts':[fact]}
 assert cat.assess_requirement(cfg,requirement,{},standards)['status']=='unknown'
 assert cat.assess_requirement(cfg,requirement,context,standards)['status']=='conditional'
 context['installation']='test-system';assert cat.assess_requirement(cfg,requirement,context,standards)['status']=='met'
 cfg['facts'][0]['value']='B';assert cat.assess_requirement(cfg,requirement,context,standards)['status']=='not_met'
 cfg['facts'][0]['value']='A';context['asOf']='2027-01-01';requirement['standardEdition']='2025';assert cat.assess_requirement(cfg,requirement,context,standards)['status']=='unknown'
 context['asOf']='2026-12-31';requirement['standardEdition']='2012';cfg['facts'][0]['reviewState']='conflict';assert cat.assess_requirement(cfg,requirement,context,standards)['status']=='unknown'

def test_manufacturer_claim_and_missing_report_never_certify(client):
 r=client.post('/api/poc/catalog/assess',json={'configurationId':'curtainrock','context':{'use':'facade','asOf':'2026-10-11'}});assert r.status_code==200 and r.json()['status']=='unknown'


def test_wrong_standard_identity_and_conflicting_reports_remain_unknown():
 standards=cat.load_catalog()['standards']
 requirement={'clause':'test','officialUrl':'https://example.test','standardId':'GB18580','standardEdition':'2025','metric':'test','unit':'','method':'m','operator':'in','values':['A']}
 context={'use':'floor','region':'上海','asOf':'2026-10-11'}
 fact={'standardId':'GB30981.1','standardEdition':'2025','configurationId':'cfg','issuedOn':'2026-06-01','metric':'test','value':'A','unit':'','method':'m','evidenceType':'test_report','reportId':'test','reportUrl':'https://example.test/report','reviewState':'verified'}
 cfg={'id':'cfg','uses':['floor'],'facts':[fact]}
 assert cat.assess_requirement(cfg,requirement,context,standards)['status']=='unknown'
 fact['standardId']='GB18580';assert cat.assess_requirement(cfg,requirement,context,standards)['status']=='met'
 cfg['facts'].append({**fact,'reportId':'other','value':'B'});assert cat.assess_requirement(cfg,requirement,context,standards)['status']=='unknown'
