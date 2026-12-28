"""POC acceptance: independent arithmetic, immutable source, persistence, failure."""
import csv
import io
import json
from copy import deepcopy
from decimal import Decimal, ROUND_CEILING
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from server.app import create_app

FIXTURE = json.loads((Path(__file__).parent / 'fixtures/poc-source.json').read_text())


def seed(store):
    with store.connect() as conn:
        for key, collection in [('board', 'workbenches'), ('drawing', 'drawings'), ('project', 'projects')]:
            item = FIXTURE[key]
            values = ('demo', collection, item['id'], item['revision'], json.dumps(item))
            conn.execute('INSERT INTO entities VALUES(?,?,?,?,?)', values)
            conn.execute('INSERT INTO versions VALUES(?,?,?,?,?)', values)


@pytest.fixture
def client(tmp_path):
    app = create_app(tmp_path / 'data'); seed(app.state.store)
    with TestClient(app) as c:
        yield c


def open_study(client):
    response = client.post('/api/poc')
    assert response.status_code == 200, response.text
    return response.json()


def payload(data):
    return {'expected_revision': data['study']['revision'], 'changes': deepcopy(data['study']['changes'])}


def hand_total(areas, prices):
    """Independent hand expression: sum ceil(group area / 1.44) * 1.44 * price."""
    grouped = {}
    for area, price in zip(areas, prices):
        grouped[price] = grouped.get(price, Decimal(0)) + Decimal(area)
    return sum((q / Decimal('1.44')).to_integral_value(rounding=ROUND_CEILING) * Decimal('1.44') * Decimal(p) for p, q in grouped.items()).quantize(Decimal('.01'))


def test_empty_create_and_repeat(client):
    assert client.get('/api/poc').json() == {'study': None, 'source_available': True}
    first = open_study(client); second = open_study(client)
    assert first['study']['id'] == second['study']['id'] and second['study']['revision'] == 1
    assert len(first['study']['source']['materials']) == 6
    assert {m['category'] for m in first['study']['source']['materials']} == {'tile'}
    assert first['baseline']['computed']['estimate']['total'] == '13824.00'
    assert first['replacement']['computed']['estimate']['total'] == '9230.40'
    assert first['difference'] == '-4593.60'


def test_live_area_replacement_independent_arithmetic_and_original_unchanged(client):
    data = open_study(client); change = payload(data)
    ids = list(change['changes']['measurements']); hall = ids[-1]
    change['changes']['measurements'][hall] = {'quantity': '90', 'confirmed': True, 'note': '现场复尺；流程测试'}
    change['changes']['assignments'][hall] = 'poc-tile-03'
    preview = client.post('/api/poc/preview', json=change)
    assert preview.status_code == 200, preview.text
    result = preview.json()
    areas = [v['quantity'] for v in change['changes']['measurements'].values()]
    assert Decimal(result['baseline']['computed']['estimate']['total']) == hand_total(areas, ['80'] * 4) == Decimal('14400.00')
    assert Decimal(result['replacement']['computed']['estimate']['total']) == hand_total(areas, ['80','80','80','68']) == Decimal('13311.36')
    assert result['difference'] == '-1088.64'
    assert result['replacement']['computed']['budget_gap'] == '-1311.36'
    assert client.get('/api/poc').json()['replacement']['computed']['estimate']['total'] == '9230.40'
    assert client.app.state.store.get('demo','workbenches',FIXTURE['board']['id']) == FIXTURE['board']
    assert client.app.state.store.get('demo','drawings',FIXTURE['drawing']['id']) == FIXTURE['drawing']


def test_save_restart_versions_and_conflict(client):
    initial = open_study(client); change = payload(initial)
    ids = list(change['changes']['measurements']); selected = ids[0]
    change['changes']['selected_zone'] = selected
    change['changes']['measurements'][selected] = {'quantity':'35','confirmed':True,'note':'手工复核面积'}
    change['changes']['assignments'][selected] = 'poc-tile-04'
    saved = client.patch('/api/poc', json=change)
    assert saved.status_code == 200, saved.text
    current = saved.json(); assert current['study']['revision'] == 2
    assert client.patch('/api/poc', json=change).status_code == 409
    with TestClient(create_app(client.app.state.store.root)) as restarted:
        reloaded = restarted.get('/api/poc').json()
        assert reloaded['study']['changes'] == change['changes']
        assert reloaded['study']['catalog_version'] == 'MOCK-CNY-20261010-v1'
        assert reloaded['replacement']['board']['quotes'] == current['replacement']['board']['quotes']
    old = client.app.state.store.get('demo','poc_studies',current['study']['id'],1)
    assert old['changes']['measurements'][selected]['quantity'] != '35'


def test_unknown_price_and_unknown_performance_are_not_zero_or_pass(client):
    data = open_study(client); change = payload(data)
    hall = list(change['changes']['assignments'])[-1]
    change['changes']['assignments'][hall] = 'poc-tile-06'
    response = client.post('/api/poc/preview', json=change).json()
    assert response['replacement']['computed']['estimate']['total'] is None
    assert response['replacement']['computed']['estimate']['known_subtotal'] == '7142.40'
    assert response['difference'] is None and response['replacement']['computed']['budget_gap'] is None
    assert all(c['status'] == 'not_configured' for c in response['replacement']['computed']['compliance'].values())


@pytest.mark.parametrize('area', ['0','-2','NaN','Infinity','1000001','foo'])
def test_invalid_areas_rejected(client, area):
    change = payload(open_study(client)); zid = change['changes']['selected_zone']
    change['changes']['measurements'][zid]['quantity'] = area
    assert client.post('/api/poc/preview', json=change).status_code == 422


def test_fixed_scope_and_measurement_note_and_confirmation(client):
    data = open_study(client); change = payload(data); zid = change['changes']['selected_zone']
    change['changes']['measurements'][zid].update(quantity='90',note='')
    assert client.post('/api/poc/preview', json=change).status_code == 422
    change['changes']['measurements'][zid].update(note='复测', confirmed=False)
    response = client.post('/api/poc/preview', json=change).json()
    assert response['baseline']['computed']['estimate']['total'] is None
    change['changes']['assignments'][zid] = 'unfrozen-material'
    assert client.patch('/api/poc', json=change).status_code == 422
    change = payload(data); del change['changes']['measurements'][zid]
    assert client.patch('/api/poc', json=change).status_code == 422


def test_stale_drawing_cannot_be_revived_by_manual_area(client):
    data = open_study(client); drawing = FIXTURE['drawing']
    client.app.state.store.write('demo','drawings',{**drawing,'scale_confirmed':False},drawing['id'],drawing['revision'])
    change = payload(data)
    for measure in change['changes']['measurements'].values():measure.update(quantity='100',note='不能复活失效图纸')
    response = client.post('/api/poc/preview', json=change).json()
    assert response['replacement']['computed']['estimate']['total'] is None
    assert all(z['quantity'] is None for z in response['replacement']['board']['zones'])


def test_csv_pinned_revision_unknowns_and_formula_escaping(client):
    data = open_study(client); change = payload(data); zid = change['changes']['selected_zone']
    change['changes']['assignments'][zid] = 'poc-tile-06'
    change['changes']['measurements'][zid]['note'] = '=1+1'
    saved = client.patch('/api/poc', json=change).json()
    assert client.get('/api/poc/export?expected_revision=1').status_code == 409
    response = client.get('/api/poc/export?expected_revision=2')
    assert response.status_code == 200 and 'text/csv' in response.headers['content-type']
    rows = list(csv.reader(io.StringIO(response.text.lstrip('\ufeff'))))
    assert all(len(row) == len(rows[0]) == 16 for row in rows)
    assert any("'=1+1" in row for row in rows)
    totals = [row for row in rows if len(row)>3 and row[3] == '方案总额']
    assert len(totals)==2 and totals[1][13] == '待确认'
    assert all(row[0]=='2' for row in totals)
    records = list(csv.DictReader(io.StringIO(response.text.lstrip('\ufeff'))))
    difference = next(row for row in records if row['行类型'] == '方案差额（替换减基准）')
    budget = next(row for row in records if row['行类型'] == '预算')
    assert difference['金额_CNY'] == '待确认' and difference['状态'] == 'incomplete'
    assert budget['金额_CNY'] == '12000' and budget['状态'] == 'complete'
    assert all(row['试算版本'] == '2' and row['模拟报价版本'] == saved['study']['catalog_version'] for row in records)
    assert saved['study']['changes']['selected_zone'] == zid


def test_missing_source_clear_error(tmp_path):
    with TestClient(create_app(tmp_path/'empty')) as client:
        assert client.get('/api/poc').json()['source_available'] is False
        assert client.post('/api/poc').status_code == 409


@pytest.mark.parametrize('budget', ['12000', None, '0'])
def test_csv_comparison_records_can_be_imported_as_numeric_rows(client, budget):
    data = open_study(client); change = payload(data)
    hall = list(change['changes']['measurements'])[-1]
    change['changes']['measurements'][hall] = {'quantity': '90', 'confirmed': True, 'note': '导出回归'}
    change['changes']['assignments'][hall] = 'poc-tile-03'
    change['changes']['budget'] = budget
    assert client.patch('/api/poc', json=change).status_code == 200
    response = client.get('/api/poc/export?expected_revision=2')
    rows = list(csv.DictReader(io.StringIO(response.text.lstrip('\ufeff'))))
    assert all(None not in row and None not in row.values() for row in rows)
    totals = {row['方案']: Decimal(row['金额_CNY']) for row in rows if row['行类型'] == '方案总额'}
    difference = next(row for row in rows if row['行类型'] == '方案差额（替换减基准）')
    assert Decimal(difference['金额_CNY']) == totals['替换方案'] - totals['基准方案'] == Decimal('-1088.64')
    budget_row = next(row for row in rows if row['行类型'] == '预算')
    assert budget_row['金额_CNY'] == (budget or '未设预算')
    assert budget_row['状态'] == ('complete' if budget else 'not_configured')
