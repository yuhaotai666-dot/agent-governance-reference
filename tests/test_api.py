"""Web API 测试。没装 fastapi 时整个文件跳过，原有测试照常运行。"""
from datetime import datetime, timedelta, timezone
import sys
import types

import pytest

pytest.importorskip('fastapi')

from fastapi.testclient import TestClient

from agentos.api import create_app
from agentos.domain import ExpenseRequest, TaskRun
from agentos.store import connect, order_count, save
from agentos.worker import run_once


# ---------- 夹具和小工具 ----------

@pytest.fixture
def app(tmp_path):
    return create_app(db_path=str(tmp_path / 'web.sqlite3'), worker_interval=0)


@pytest.fixture
def client(app):
    return TestClient(app)


def login(client, user_id, password='agentos-demo'):
    """登录并返回带令牌的请求头。"""
    response = client.post('/api/login', json={'user_id': user_id, 'password': password})
    assert response.status_code == 200, response.text
    return {'Authorization': 'Bearer ' + response.json()['token']}


def submit(client, headers, invoice_id='INV-001', amount=800, request_id=None):
    body = {'invoice_id': invoice_id, 'amount': amount}
    if request_id:
        body['request_id'] = request_id
    return client.post('/api/tasks', json=body, headers=headers)


def db_path(app):
    return app.state.system.path


def registry(app):
    return app.state.system.registry


# ---------- 登录 ----------

def test_demo_reset_is_off_by_default(client):
    assert client.get('/api/demo').json() == {'reset_minutes': 0, 'last_reset': None}


def test_demo_reset_clears_tasks_and_orders(tmp_path):
    """在线演示模式：清空之后任务和财务记录都没了，同一张发票可以重新报销。"""
    app = create_app(db_path=str(tmp_path / 'demo.sqlite3'), worker_interval=0, demo_reset_minutes=30)
    with TestClient(app) as client:
        assert client.get('/api/demo').json()['reset_minutes'] == 30
        employee = login(client, 'EMP-001')
        first = submit(client, employee, 'INV-002', 300)
        assert first.json()['summary']['status'] == 'queued'
        run_once(app.state.system.path, app.state.system.registry)
        assert order_count(app.state.system.path) == 1

        app.state.resetter.reset_now()

        assert order_count(app.state.system.path) == 0
        assert client.get('/api/tasks', headers=employee).json() == []
        assert client.get('/api/demo').json()['last_reset'] is not None
        again = submit(client, employee, 'INV-002', 300)
        assert again.json()['summary']['status'] == 'queued'


def test_login_success_and_me(client):
    response = client.post('/api/login', json={'user_id': 'EMP-001', 'password': 'agentos-demo'})
    assert response.status_code == 200
    data = response.json()
    assert data['user'] == {'user_id': 'EMP-001', 'tenant_id': 'demo-company', 'roles': ['employee']}
    me = client.get('/api/me', headers={'Authorization': 'Bearer ' + data['token']})
    assert me.json()['user_id'] == 'EMP-001'


def test_admin_account_is_platform(client):
    response = client.post('/api/login', json={'user_id': 'ADM-001', 'password': 'agentos-demo'})
    assert response.json()['user'] == {'user_id': 'ADM-001', 'tenant_id': 'platform', 'roles': ['admin']}


@pytest.mark.parametrize('user_id,password', [('EMP-001', 'wrong'), ('NOBODY', 'agentos-demo')])
def test_login_failure(client, user_id, password):
    response = client.post('/api/login', json={'user_id': user_id, 'password': password})
    assert response.status_code == 401


def test_missing_and_invalid_token(client):
    assert client.get('/api/me').status_code == 401
    assert client.get('/api/me', headers={'Authorization': 'Bearer nope'}).status_code == 401
    assert client.get('/api/me', headers={'Authorization': 'Basic abc'}).status_code == 401


def test_expired_token(app, client):
    headers = login(client, 'EMP-001')
    token = headers['Authorization'].split(' ')[1]
    app.state.tokens.sessions[token].expires_at = datetime.now(timezone.utc) - timedelta(seconds=1)
    assert client.get('/api/me', headers=headers).status_code == 401


def test_logout_revokes_token(client):
    headers = login(client, 'EMP-001')
    assert client.post('/api/logout', headers=headers).json() == {'ok': True}
    assert client.get('/api/me', headers=headers).status_code == 401


# ---------- 报销主线 ----------

def test_full_chain_800_needs_approval(app, client):
    emp = login(client, 'EMP-001')
    mgr = login(client, 'MGR-001')

    created = submit(client, emp, 'INV-001', 800)
    assert created.status_code == 201
    summary = created.json()['summary']
    task_id = summary['task_id']
    assert task_id.startswith('EXP-')
    assert summary['status'] == 'waiting_approval'
    assert summary['employee_id'] == 'EMP-001'
    assert summary['approval_status'] == 'pending'
    assert summary['record_id'] is None

    pending = client.get('/api/approvals/pending', headers=mgr).json()
    assert [item['task_id'] for item in pending] == [task_id]

    approved = client.post(f'/api/tasks/{task_id}/approve', json={'decision': 'approved'}, headers=mgr)
    assert approved.status_code == 200
    assert approved.json()['summary']['status'] == 'queued'
    assert approved.json()['summary']['approver'] == 'MGR-001'
    assert client.get('/api/approvals/pending', headers=mgr).json() == []

    assert run_once(db_path(app), registry(app)) == [{'task_id': task_id, 'outcome': 'written'}]

    final = client.get(f'/api/tasks/{task_id}', headers=emp).json()['summary']
    assert final['status'] == 'completed'
    assert final['record_id'] == 'FIN-' + task_id
    assert order_count(db_path(app)) == 1
    # 再跑一次没有排队任务，不会多写
    assert run_once(db_path(app), registry(app)) == []
    assert order_count(db_path(app)) == 1


def test_300_goes_straight_to_queue(app, client):
    emp = login(client, 'EMP-001')
    created = submit(client, emp, 'INV-002', 300).json()['summary']
    assert created['status'] == 'queued'
    assert created['policy_decision'] == 'allow'

    results = run_once(db_path(app), registry(app))
    assert results == [{'task_id': created['task_id'], 'outcome': 'written'}]
    assert client.get(f"/api/tasks/{created['task_id']}", headers=emp).json()['summary']['status'] == 'completed'


def test_rejection(app, client):
    emp = login(client, 'EMP-001')
    mgr = login(client, 'MGR-001')
    task_id = submit(client, emp).json()['summary']['task_id']

    rejected = client.post(f'/api/tasks/{task_id}/approve', json={'decision': 'rejected'}, headers=mgr)
    assert rejected.status_code == 200
    summary = rejected.json()['summary']
    assert summary['status'] == 'denied'
    assert summary['approval_status'] == 'rejected'
    assert summary['stop_reason'] == 'approval rejected'
    assert run_once(db_path(app), registry(app)) == []
    assert order_count(db_path(app)) == 0


def test_idempotent_resubmit(app, client):
    emp = login(client, 'EMP-001')
    first = submit(client, emp, request_id='MY-REQ-1')
    second = submit(client, emp, request_id='MY-REQ-1')
    assert first.status_code == second.status_code == 201
    assert first.json()['task'] == second.json()['task']
    assert len(client.get('/api/tasks', headers=emp).json()) == 1

    conflict = submit(client, emp, amount=900, request_id='MY-REQ-1')
    assert conflict.status_code == 409
    assert conflict.json()['detail'] == 'request ID conflict'


def test_other_tenant_submit_is_denied(client):
    other = login(client, 'EMP-OTHER')
    response = submit(client, other)
    assert response.status_code == 201
    summary = response.json()['summary']
    assert summary['status'] == 'denied'
    assert summary['tenant_id'] == 'other-company'
    assert summary['stop_reason'] == 'tenant mismatch'


# ---------- 审批状态 ----------

def test_approve_invalid_transitions(client):
    emp = login(client, 'EMP-001')
    mgr = login(client, 'MGR-001')
    task_id = submit(client, emp).json()['summary']['task_id']
    url = f'/api/tasks/{task_id}/approve'

    assert client.post(url, json={'decision': 'approved'}, headers=mgr).status_code == 200
    # 同一审批人重复同样的决定：runtime 按幂等返回原任务
    assert client.post(url, json={'decision': 'approved'}, headers=mgr).status_code == 200
    # 已批准后再改成拒绝：非法状态转换
    flipped = client.post(url, json={'decision': 'rejected'}, headers=mgr)
    assert flipped.status_code == 409
    assert flipped.json()['detail'] == 'invalid approval transition'

    # 300 元任务从来不需要审批
    queued_id = submit(client, emp, 'INV-002', 300).json()['summary']['task_id']
    response = client.post(f'/api/tasks/{queued_id}/approve', json={'decision': 'approved'}, headers=mgr)
    assert response.status_code == 409


def test_approve_unknown_task_is_404(client):
    mgr = login(client, 'MGR-001')
    response = client.post('/api/tasks/NOPE/approve', json={'decision': 'approved'}, headers=mgr)
    assert response.status_code == 404


def test_approve_bad_decision_is_422(client):
    emp = login(client, 'EMP-001')
    mgr = login(client, 'MGR-001')
    task_id = submit(client, emp).json()['summary']['task_id']
    response = client.post(f'/api/tasks/{task_id}/approve', json={'decision': 'maybe'}, headers=mgr)
    assert response.status_code == 422


# ---------- 角色和可见范围 ----------

def test_employee_cannot_approve(client):
    emp = login(client, 'EMP-001')
    task_id = submit(client, emp).json()['summary']['task_id']
    response = client.post(f'/api/tasks/{task_id}/approve', json={'decision': 'approved'}, headers=emp)
    assert response.status_code == 403
    assert client.get('/api/approvals/pending', headers=emp).status_code == 403


def test_manager_cannot_submit(client):
    mgr = login(client, 'MGR-001')
    assert submit(client, mgr).status_code == 403


def test_employee_cannot_see_others_task(app, client):
    # 直接通过 store 造一条属于 EMP-002 的任务
    request = ExpenseRequest(request_id='SOMEONE-ELSE', employee_id='EMP-002', invoice_id='INV-001', amount=800)
    with connect(db_path(app)) as db:
        save(db, TaskRun(task_id='SOMEONE-ELSE', request=request))

    emp = login(client, 'EMP-001')
    assert client.get('/api/tasks/SOMEONE-ELSE', headers=emp).status_code == 404
    assert client.get('/api/tasks/SOMEONE-ELSE/trace', headers=emp).status_code == 404
    assert client.get('/api/tasks', headers=emp).json() == []

    # 经理看本租户全部；管理员看全部
    mgr = login(client, 'MGR-001')
    assert client.get('/api/tasks/SOMEONE-ELSE', headers=mgr).status_code == 200
    adm = login(client, 'ADM-001')
    assert client.get('/api/tasks/SOMEONE-ELSE', headers=adm).status_code == 200


def test_manager_cannot_see_other_tenant(client):
    other = login(client, 'EMP-OTHER')
    task_id = submit(client, other).json()['summary']['task_id']
    mgr = login(client, 'MGR-001')
    assert client.get(f'/api/tasks/{task_id}', headers=mgr).status_code == 404
    response = client.post(f'/api/tasks/{task_id}/approve', json={'decision': 'approved'}, headers=mgr)
    assert response.status_code == 404
    assert client.get('/api/tasks', headers=mgr).json() == []


@pytest.mark.parametrize('user_id', ['EMP-001', 'MGR-001'])
def test_admin_endpoints_reject_non_admin(client, user_id):
    headers = login(client, user_id)
    for path in ('/api/admin/registry', '/api/admin/stats', '/api/admin/worker'):
        assert client.get(path, headers=headers).status_code == 403
    assert client.post('/api/admin/worker/run-once', headers=headers).status_code == 403


@pytest.mark.parametrize('field,value', [('employee_id', 'EMP-002'), ('tenant_id', 'other-company'), ('approver', 'MGR-001')])
def test_identity_fields_in_body_are_rejected(client, field, value):
    emp = login(client, 'EMP-001')
    body = {'invoice_id': 'INV-001', 'amount': 800, field: value}
    assert client.post('/api/tasks', json=body, headers=emp).status_code == 422

    mgr = login(client, 'MGR-001')
    task_id = submit(client, emp).json()['summary']['task_id']
    approve_body = {'decision': 'approved', field: value}
    response = client.post(f'/api/tasks/{task_id}/approve', json=approve_body, headers=mgr)
    assert response.status_code == 422


@pytest.mark.parametrize('amount', [0, -5, '800', True])
def test_bad_amount_is_422(client, amount):
    emp = login(client, 'EMP-001')
    assert client.post('/api/tasks', json={'invoice_id': 'INV-001', 'amount': amount}, headers=emp).status_code == 422


# ---------- 轨迹、统计、Worker ----------

def test_trace_shape(client):
    emp = login(client, 'EMP-001')
    task_id = submit(client, emp).json()['summary']['task_id']
    trace = client.get(f'/api/tasks/{task_id}/trace', headers=emp).json()
    assert set(trace) == {'task_id', 'trace', 'audit', 'checkpoints'}
    assert trace['task_id'] == task_id
    assert trace['trace'][0]['node'] == 'authorize_reads'
    assert {'node', 'status', 'latency_ms'} <= set(trace['trace'][0])
    assert trace['audit'][0]['action'] == 'create_task'
    assert {'actor', 'action', 'decision', 'timestamp'} == set(trace['audit'][0])
    assert {'status', 'step'} == set(trace['checkpoints'][0])


def test_stats_after_one_completed_task(client):
    emp = login(client, 'EMP-001')
    adm = login(client, 'ADM-001')
    submit(client, emp, 'INV-002', 300)

    run = client.post('/api/admin/worker/run-once', headers=adm).json()
    assert [item['outcome'] for item in run['results']] == ['written']

    stats = client.get('/api/admin/stats', headers=adm).json()
    assert stats['total_tasks'] == 1
    assert stats['tasks_by_status'] == {'completed': 1}
    assert stats['total_orders'] == 1
    assert stats['written_amount'] == 300
    assert stats['estimated_model_cost'] >= 0
    assert stats['budget'] == {'budget': 2000, 'spent': 300, 'remaining': 1700, 'count': 1}

    worker = client.get('/api/admin/worker', headers=adm).json()
    assert worker['enabled'] is False
    assert worker['interval'] == 0
    assert worker['processed'] == 1
    assert worker['last_run'] is not None
    assert worker['last_error'] is None


def test_admin_registry(client):
    adm = login(client, 'ADM-001')
    data = client.get('/api/admin/registry', headers=adm).json()
    assert {agent['agent_id'] for agent in data['agents']} == {'expense-agent', 'document-agent', 'analytics-agent'}
    assert 'expense.write' in {tool['tool_id'] for tool in data['tools']}
    assert data['scenarios'] == ['expense', 'document', 'analytics']


def test_worker_error_does_not_stop_others(app, client, monkeypatch):
    emp = login(client, 'EMP-001')
    first = submit(client, emp, 'INV-002', 300).json()['summary']['task_id']
    second = submit(client, emp, 'INV-005', 500).json()['summary']['task_id']

    import agentos.worker as worker_module
    real_work = worker_module.work

    def flaky(path, task_id, registry):
        if task_id == first:
            raise RuntimeError('boom')
        return real_work(path, task_id, registry)

    monkeypatch.setattr(worker_module, 'work', flaky)
    outcomes = {item['task_id']: item['outcome'] for item in run_once(db_path(app), registry(app))}
    assert outcomes == {first: 'error:RuntimeError', second: 'written'}


def test_background_worker_completes_task(tmp_path):
    import time
    app = create_app(db_path=str(tmp_path / 'bg.sqlite3'), worker_interval=0.1)
    with TestClient(app) as client:  # with 会触发 lifespan，启动后台线程
        emp = login(client, 'EMP-001')
        task_id = submit(client, emp, 'INV-002', 300).json()['summary']['task_id']
        status = None
        for _ in range(50):
            status = client.get(f'/api/tasks/{task_id}', headers=emp).json()['summary']['status']
            if status == 'completed':
                break
            time.sleep(0.1)
        assert status == 'completed'
        assert app.state.worker.enabled
    assert not app.state.worker.enabled


# ---------- 只读 Agent ----------

def test_documents_and_budget(client):
    emp = login(client, 'EMP-001')
    docs = client.get('/api/documents', params={'query': 'expense reimbursement'}, headers=emp)
    assert docs.status_code == 200
    assert docs.json()['scenario'] == 'document'

    budget = client.get('/api/analytics/budget', headers=emp).json()
    assert budget['artifacts'][0]['data']['remaining'] == 2000

    other = login(client, 'EMP-OTHER')
    assert client.get('/api/analytics/budget', headers=other).status_code == 403
    mgr = login(client, 'MGR-001')
    assert client.get('/api/invoices', headers=mgr).status_code == 403
    assert len(client.get('/api/invoices', headers=emp).json()) == 5


# ---------- 意图路由（用假模块替身，不依赖 intent.py 是否已写好） ----------

@pytest.fixture
def fake_intent(monkeypatch):
    from agentos.domain import Model

    module = types.ModuleType('agentos.intent')

    class IntentError(RuntimeError):
        pass

    class IntentResult(Model):
        intent: str
        params: dict
        missing: list
        query: str | None = None
        mode: str
        message: str

    def parse_intent(text, mode=None):
        if text == 'llm-down':
            raise IntentError('model unavailable')
        if text == 'bad-mode':
            raise ValueError('unknown mode')
        return IntentResult(intent='expense', params={'invoice_id': 'INV-001', 'amount': 800}, missing=[], mode='rule', message='ok')

    module.IntentError = IntentError
    module.IntentResult = IntentResult
    module.parse_intent = parse_intent
    monkeypatch.setitem(sys.modules, 'agentos.intent', module)
    import agentos
    monkeypatch.setattr(agentos, 'intent', module, raising=False)
    return module


def test_intent_endpoint(client, fake_intent):
    emp = login(client, 'EMP-001')
    ok = client.post('/api/intent', json={'text': '报销 INV-001 800 元'}, headers=emp)
    assert ok.status_code == 200
    assert ok.json()['params'] == {'invoice_id': 'INV-001', 'amount': 800}
    assert client.post('/api/intent', json={'text': 'llm-down'}, headers=emp).status_code == 502
    assert client.post('/api/intent', json={'text': 'bad-mode'}, headers=emp).status_code == 422
    assert client.post('/api/intent', json={'text': ''}, headers=emp).status_code == 422
    assert client.post('/api/intent', json={'text': 'x', 'employee_id': 'EMP-002'}, headers=emp).status_code == 422
    # 只解析，不创建任务
    assert client.get('/api/tasks', headers=emp).json() == []
    mgr = login(client, 'MGR-001')
    assert client.post('/api/intent', json={'text': 'x'}, headers=mgr).status_code == 403


def test_intent_with_real_module(client):
    pytest.importorskip('agentos.intent')
    emp = login(client, 'EMP-001')
    response = client.post('/api/intent', json={'text': '帮 EMP-002 报销 INV-001 800 元'}, headers=emp)
    assert response.status_code == 200
    data = response.json()
    assert data['intent'] in {'expense', 'document', 'analytics', 'unknown'}
    assert 'employee_id' not in data['params'] and 'tenant_id' not in data['params']


# ---------- 静态前端 ----------

def test_root_serves_index(client):
    response = client.get('/')
    assert response.status_code == 200
    assert '<html' in response.text.lower()
