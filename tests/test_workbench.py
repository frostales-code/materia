"""Rules and persistence acceptance for the fixed-region P1 workbench."""
import csv
import io
from copy import deepcopy
from decimal import Decimal
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from server.app import create_app


@pytest.fixture
def client(tmp_path):
    with TestClient(create_app(tmp_path / 'data')) as c:
        yield c


def demo(client):
    r = client.post('/api/workbenches?workspace=demo', json={'demo': True})
    assert r.status_code == 200, r.text
    return r.json()


def edit(client, board, patch, method='patch', expected=None):
    path = f"/api/workbenches/{board['id']}?workspace=demo"
    if method == 'preview':
        path = f"/api/workbenches/{board['id']}/preview?workspace=demo"
    return (client.post if method == 'preview' else client.patch)(path, json={'expected_revision': expected or board['revision'], 'patch': patch})


def imported(client, quantities=('5', '7'), unknown=False):
    store = client.app.state.store
    supplier = store.write('local', 'suppliers', {'name': 'Recorded supplier'})
    material = store.write('local', 'materials', {'name': '=Recorded material', 'revision': 1, 'category': 'tile', 'spec': '<script>x</script>', 'unit': 'm2', 'pack_size': '2', 'pack_unit': 'box', 'coverage_rate': None, 'coat_count': None})
    quote = store.write('local', 'quotes', {'material_id': material['id'], 'material_revision': 1, 'supplier_id': supplier['id'], 'unit_price': '10', 'price_unit': 'm2', 'price_kind': 'project_quote', 'quoted_on': '2026-10-01', 'valid_until': '2026-12-31', 'region': 'Shanghai', 'currency': 'CNY', 'moq': '0', 'tiers': [], 'tax_mode': 'included', 'freight': '13.25', 'scope': 'material', 'status': 'approved'})
    project = store.write('local', 'projects', {'name': '<img src=x onerror=alert(1)>', 'synthetic': False, 'as_of': '2026-10-07', 'region': 'Shanghai', 'budget': '1000', 'estimate_mode': 'project_quote', 'cost_boundary': 'landed', 'lines': [{'id': f'line-{i}', 'room': f'room-{i}', 'name': 'Floor', 'surface_type': 'floor', 'quantity': None if unknown and i else q, 'unit': 'm2', 'waste_rate': '0', 'material_id': material['id'], 'material_revision': 1, 'quote_id': quote['id'], 'quote_revision': 1} for i,q in enumerate(quantities)]})
    response = client.post('/api/workbenches', json={'project_id': project['id']})
    assert response.status_code == 200, response.text
    return response.json(), project, material, quote


def test_demo_isolation_and_synthetic_independent_snapshot(client):
    assert client.get('/api/workbenches').json() == []
    assert client.post('/api/workbenches', json={'demo': True}).status_code == 422
    assert client.post('/api/workbenches', json={}).status_code == 422
    first, second = demo(client), demo(client)
    assert first['board']['synthetic'] is True
    assert first['board']['project_id'] is None
    assert first['board']['id'] != second['board']['id']
    assert client.get(f"/api/workbenches/{first['board']['id']}").status_code == 404
    assert client.get('/api/workbenches?workspace=unknown').status_code == 422
    assert len(client.get('/api/state?workspace=demo').json()['materials']) == 5
    assert first['computed']['area'] == '68'
    assert first['computed']['estimate']['total'] == '4881.60'
    tiles = [m for m in first['board']['materials'] if m['category']=='tile']
    assert [first['computed']['candidates_by_surface']['floor'][m['id']]['status'] for m in tiles] == ['meets', 'fails', 'insufficient']


def test_preview_persistence_revision_and_restart(tmp_path):
    path = tmp_path / 'saved'
    with TestClient(create_app(path)) as client:
        b = demo(client)['board']
        assert edit(client,b,{'budget':'5000'}, 'preview').json()['computed']['budget_gap'] == '118.40'
        assert client.get(f"/api/workbenches/{b['id']}?workspace=demo").json()['board']['budget'] == '8000'
        changed = edit(client,b,{'budget':'5000'})
        assert changed.status_code == 200 and changed.json()['board']['revision'] == 2
        assert edit(client,b,{'budget':'1'}).status_code == 409
        assert edit(client,b,{'budget':'1'},'preview').status_code == 409
        assert client.app.state.store.get('demo','workbenches',b['id'],1)['budget'] == '8000'
    with TestClient(create_app(path)) as client:
        current = client.get(f"/api/workbenches/{b['id']}?workspace=demo").json()
        assert current['board']['budget'] == '5000' and current['board']['revision'] == 2


def test_fixed_zones_lock_finish_replacement_and_explicit_unlock(client):
    b = demo(client)['board']
    zones = deepcopy(b['zones']); zones[0]['locked'] = True
    saved = edit(client,b,{'zones':zones}).json()['board']
    zones = deepcopy(saved['zones']); zones[0]['finish_id'] = zones[1]['finish_id']
    assert edit(client,saved,{'zones':zones}).status_code == 422
    zones[0]['locked'] = False
    assert edit(client,saved,{'zones':zones}).status_code == 422
    finishes = deepcopy(saved['finishes']); finishes[0]['material_id'] = None; finishes[0]['material_revision'] = None; finishes[0]['quote_id'] = None; finishes[0]['quote_revision'] = None
    assert edit(client,saved,{'finishes':finishes}).status_code == 422
    zones = deepcopy(saved['zones']); zones[0]['locked'] = False
    unlocked = edit(client,saved,{'zones':zones}).json()['board']
    zones[0]['finish_id'] = zones[1]['finish_id']
    assert edit(client,unlocked,{'zones':zones}).status_code == 200
    zones[0]['quantity'] = '900'
    assert edit(client,unlocked,{'zones':zones}).status_code == 409


def test_numbering_stable_and_new_uuid_finish(client):
    b = demo(client)['board']
    codes = {f['id']:f['code'] for f in b['finishes']}
    finishes = list(reversed(deepcopy(b['finishes'])))
    finishes.append({**finishes[0], 'id': uuid4().hex, 'code':'', 'name':'New finish'})
    result = edit(client,b,{'finishes':finishes}).json()['board']
    assert {f['id']:f['code'] for f in result['finishes'] if f['id'] in codes} == codes
    assert result['finishes'][-1]['code'] == 'OT-001'
    assert edit(client,result,{'finishes':result['finishes'][:-1]}).status_code == 422
    changed = deepcopy(result['finishes']); changed[0]['code']='FL-999'
    assert edit(client,result,{'finishes':changed}).status_code == 422


@pytest.mark.parametrize('budget',[True,'NaN','Infinity','-1','1e999','1000000000000001',''])
def test_rejects_bad_numbers(client,budget):
    b=demo(client)['board']
    assert edit(client,b,{'budget':budget}).status_code == 422


@pytest.mark.parametrize('field,value',[('material_revision',999),('quote_revision',999),('material_id','missing'),('quote_id','missing')])
def test_link_and_version_validation(client,field,value):
    b=demo(client)['board']; finishes=deepcopy(b['finishes']); finishes[0][field]=value
    assert edit(client,b,{'finishes':finishes}).status_code == 422


def test_unknown_fields_duplicate_ids_and_fixed_quantity_integrity(client):
    b=demo(client)['board']
    assert edit(client,b,{'materials':[]}).status_code == 422
    assert edit(client,b,{'finishes':b['finishes']+[b['finishes'][0]]}).status_code == 422
    assert edit(client,b,{'requirements':b['requirements']*2}).status_code == 422
    assert edit(client,b,{'attributes':b['attributes']*2}).status_code == 422
    zones=deepcopy(b['zones']); zones[0]['quantity']='900'
    assert edit(client,b,{'zones':zones}).status_code == 422
    zones=deepcopy(b['zones']); zones[0]['points'][1][0]=999
    assert edit(client,b,{'zones':zones}).status_code == 422
    assert edit(client,b,{'zones':None}).status_code == 422
    # An empty project-check list is explicitly unconfigured, never green.
    result=edit(client,b,{'requirements':[]},'preview').json()
    assert all(c['status']=='not_configured' for c in result['computed']['compliance'].values())
    assert all(r['compliance_status']=='not_configured' for r in result['computed']['schedule'])


@pytest.mark.parametrize('field,value',[('reviewed',False),('method','other'),('standard','other'),('unit','other'),('source',''),('locator','')])
def test_unreviewed_or_inapplicable_evidence_never_passes(client,field,value):
    b=demo(client)['board']; facts=deepcopy(b['attributes']); facts[0][field]=value
    result=edit(client,b,{'attributes':facts},'preview').json()
    assert result['computed']['compliance'][b['zones'][0]['id']]['status']=='insufficient'


def test_conflicting_evidence_and_numeric_requirements(client):
    b=demo(client)['board']; facts=deepcopy(b['attributes']); facts.append({**facts[0],'value':'C','locator':'Other report'})
    result=edit(client,b,{'attributes':facts},'preview').json()
    assert result['computed']['compliance'][b['zones'][0]['id']]['status']=='conflict'
    facts=deepcopy(b['attributes']); facts[0]['value']='0.6'; requirements=deepcopy(b['requirements']); requirements[0].update(operator='gte',value='0.5')
    result=edit(client,b,{'attributes':facts,'requirements':requirements},'preview').json()
    assert result['computed']['compliance'][b['zones'][0]['id']]['status']=='meets'
    requirements[0]['value']='0.7'
    assert edit(client,b,{'attributes':facts,'requirements':requirements},'preview').json()['computed']['compliance'][b['zones'][0]['id']]['status']=='fails'
    requirements[0]['value']='NaN'
    assert edit(client,b,{'requirements':requirements}).status_code == 422
    facts[0]['state']='unknown'
    assert edit(client,b,{'attributes':facts}).status_code == 422


def test_surface_scope_does_not_claim_other_requirements_pass(client):
    b=demo(client)['board']; requirements=deepcopy(b['requirements']); requirements[0]['surface_type']='wall'
    result=edit(client,b,{'requirements':requirements},'preview').json()
    assert result['computed']['candidates_by_surface']['floor'][b['materials'][0]['id']]['status']=='not_configured'
    assert result['computed']['candidates'][b['materials'][0]['id']]['status']=='meets'


def test_shared_purchase_cost_conservation_including_freight(client):
    response,project,material,quote=imported(client)
    b=response['board']; x=response['computed']; estimate=x['estimate']
    assert len(b['finishes'])==1 and len(estimate['groups'])==1
    assert estimate['total']=='133.25'
    assert sum(Decimal(r['amount']) for r in estimate['lines'])==Decimal('133.25')
    assert sum(Decimal(r['amount']) for r in x['schedule'])==Decimal('133.25')
    # Different finish definitions using the same product still share one purchase charge.
    finishes=deepcopy(b['finishes']); finishes.append({**finishes[0],'id':uuid4().hex,'code':'','name':'Second definition'})
    zones=deepcopy(b['zones']); zones[1]['finish_id']=finishes[1]['id']
    result=client.post(f"/api/workbenches/{b['id']}/preview",json={'expected_revision':1,'patch':{'finishes':finishes,'zones':zones}}).json()['computed']
    assert len(result['estimate']['groups'])==1 and len(result['schedule'])==2
    assert sum(Decimal(r['amount']) for r in result['schedule'])==Decimal('133.25')
    assert sum(Decimal(r['purchase_quantity']) for r in result['schedule'])==Decimal('12')
    # Upstream quote changes are not silently adopted by the frozen board.
    client.app.state.store.write('local','quotes',{'unit_price':'100'},quote['id'],1)
    assert client.get(f"/api/workbenches/{b['id']}").json()['computed']['estimate']['total']=='133.25'


def test_unknown_quantity_or_missing_quote_remains_unknown(client):
    response,*_=imported(client,unknown=True)
    assert response['computed']['area'] is None and response['computed']['budget_gap'] is None
    assert response['computed']['estimate']['total'] is None
    assert response['computed']['schedule'][0]['net_quantity'] is None
    b=demo(client)['board']; finishes=deepcopy(b['finishes']); finishes[0]['quote_id']=None; finishes[0]['quote_revision']=None
    result=edit(client,b,{'finishes':finishes},'preview').json()['computed']
    assert result['estimate']['total'] is None and result['budget_gap'] is None
    assert result['schedule'][0]['amount'] is None
    assert Decimal(result['estimate']['known_subtotal'])>0


def drawing_source(client,quantity='1',confirmed=True,scale=True):
    response,project,*_=imported(client,quantities=('1',))
    store=client.app.state.store
    drawing=store.write('local','drawings',{'project_id':project['id'],'scale_confirmed':scale,'scale_factor':'0.1','regions':[{'id':'region-1','points':[[0,0],[10,0],[10,10],[0,10],[0,0]],'page':1,'area':'1.00','confirmed':confirmed}]})
    lines=project['lines']; lines[0].update(drawing_id=drawing['id'],drawing_revision=1,region_id='region-1',quantity=quantity)
    project=store.write('local','projects',{'lines':lines},project['id'],1)
    result=client.post('/api/workbenches',json={'project_id':project['id']})
    assert result.status_code==200,result.text
    return result.json(),drawing


@pytest.mark.parametrize('quantity,confirmed,scale',[('99',True,True),('1',False,True),('1',True,False)])
def test_import_cannot_trust_unconfirmed_or_forged_drawing_quantity(client,quantity,confirmed,scale):
    response,_=drawing_source(client,quantity,confirmed,scale)
    assert response['board']['zones'][0]['quantity'] is None
    assert response['computed']['estimate']['total'] is None
    assert any('净量须重新确认' in w for w in response['computed']['warnings'])


def test_drawing_revision_changes_invalidate_quantity_without_rewriting_history(client):
    response,drawing=drawing_source(client)
    b=response['board']; assert b['zones'][0]['quantity']=='1'
    assert response['computed']['estimate']['total'] is not None
    store=client.app.state.store
    store.write('local','drawings',{'scale_factor':'0.2'},drawing['id'],1)
    current=client.get(f"/api/workbenches/{b['id']}").json()
    assert current['board']['zones'][0]['quantity'] is None
    assert current['board']['zones'][0]['points'] is None
    assert current['computed']['estimate']['total'] is None
    assert store.get('local','workbenches',b['id'],1)['zones'][0]['quantity']=='1'
    # A caller cannot revive the old value or detach the source through a zone patch.
    assert client.patch(f"/api/workbenches/{b['id']}",json={'expected_revision':1,'patch':{'zones':b['zones']}}).status_code==422


def test_exports_use_saved_version_escape_html_and_prevent_csv_formula(client):
    response,*_=imported(client)
    b=response['board']
    html=client.get(f"/api/workbenches/{b['id']}/export?format=html")
    assert html.status_code==200 and 'inline' in html.headers['content-disposition']
    assert '<script>x</script>' not in html.text and '&lt;script&gt;x&lt;/script&gt;' in html.text
    assert '<img src=x' not in html.text and '&lt;img src=x' in html.text
    assert 'table-header-group' in html.text
    csv_result=client.get(f"/api/workbenches/{b['id']}/export?format=csv")
    rows=list(csv.DictReader(io.StringIO(csv_result.content.decode('utf-8-sig'))))
    assert rows[0]['material_name']=="'=Recorded material"
    assert rows[0]['revision']=='1'
    preview=client.post(f"/api/workbenches/{b['id']}/preview",json={'expected_revision':1,'patch':{'budget':'1'}})
    assert preview.status_code==200
    assert '预算 1000' in client.get(f"/api/workbenches/{b['id']}/export?format=html").text
    d=demo(client)['board']
    assert 'SYNTHETIC' in client.get(f"/api/workbenches/{d['id']}/export?format=html&workspace=demo").text
    assert client.get(f"/api/workbenches/{d['id']}/export?format=pdf&workspace=demo").status_code==422


def test_stale_drawing_allows_effective_zone_echo_but_preserves_frozen_source(client):
    response,drawing=drawing_source(client)
    original=response['board']; store=client.app.state.store
    store.write('local','drawings',{'scale_factor':'0.2'},drawing['id'],1)
    effective=client.get(f"/api/workbenches/{original['id']}").json()['board']
    changed=client.patch(f"/api/workbenches/{original['id']}",json={'expected_revision':1,'patch':{'budget':'900','zones':effective['zones']}})
    assert changed.status_code==200,changed.text
    assert changed.json()['board']['zones'][0]['quantity'] is None
    assert changed.json()['computed']['budget_gap'] is None
    assert store.get('local','workbenches',original['id'])['zones'][0]['quantity']=='1'
    assert store.get('local','workbenches',original['id'],1)['zones'][0]['quantity']=='1'


def test_demo_fixture_does_not_depend_on_mutable_legacy_catalog(client):
    store=client.app.state.store
    for project in store.list('demo','projects'):
        store.write('demo','projects',{'lines':[]},project['id'],project['revision'])
    for material in store.list('demo','materials'):
        store.write('demo','materials',{'category':'paint','pack_size':'999'},material['id'],material['revision'])
    result=demo(client)
    assert len(result['board']['materials'])==3
    assert all(m['category']=='tile' for m in result['board']['materials'])
    assert result['computed']['estimate']['total']=='4881.60'
    html=client.get(f"/api/workbenches/{result['board']['id']}/export?workspace=demo&format=html").text
    assert '客区' in html and '参考估算' in html and '本范围要求满足' in html
    assert result['board']['zones'][0]['id'] not in html
