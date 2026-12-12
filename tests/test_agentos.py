from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch
import json
import pytest
from pydantic import ValidationError
from agentos.domain import ExpenseRequest
from agentos.system import AgentOSSystem
from agentos.runtime import Options,approve,work
from agentos.store import connect,query,save,order_count
from agentos.evaluation import EXPECTED,evaluate
from agentos.benchmark import run_case
from agentos.catalog import export_catalog,validate_catalog
from agentos.control_plane import identity
from agentos.knowledge import retrieve
from agentos.policy import decide

@pytest.fixture
def s(tmp_path): return AgentOSSystem(str(tmp_path/'test.sqlite3'))

def req(task='T1',invoice='INV-001',amount=800,employee='EMP-001'):
    return ExpenseRequest(request_id=task,employee_id=employee,invoice_id=invoice,amount=amount)

def submit(s,r=None,options=Options()): return s.run('expense',request=r or req(),options=options).task

@pytest.mark.parametrize('case',list(EXPECTED))
def test_cases(tmp_path,case): assert run_case(str(tmp_path/'case.sqlite3'),case)['expected_correct']

def test_pydantic():
    for value in ('800',-1,True):
        with pytest.raises(ValidationError): req(amount=value)

def test_resume(s):
    t=submit(s); before=t.patch.model_dump_json()
    assert t.status=='waiting_approval' and work(s.path,'T1',s.registry) is None
    other=AgentOSSystem(s.path); approve(s.path,'T1',True,other.registry)
    assert work(s.path,'T1',other.registry).created
    assert not work(s.path,'T1',other.registry).created
    assert query(s.path,'T1').patch.model_dump_json()==before
    assert order_count(s.path)==1

def test_approval_permissions(s):
    submit(s)
    with pytest.raises(PermissionError): approve(s.path,'T1',True,s.registry,'EMP-001')
    approve(s.path,'T1',False,s.registry)
    with pytest.raises(ValueError): approve(s.path,'T1',True,s.registry)
    assert order_count(s.path)==0

def test_conflicting_request(s):
    submit(s); assert submit(s).task_id=='T1'
    with pytest.raises(ValueError): submit(s,req(amount=900))

def test_tamper(s):
    submit(s); approve(s.path,'T1',True,s.registry)
    with connect(s.path) as db:
        t=query_without_lock(db,'T1'); t.patch.request.amount=999; save(db,t)
    assert work(s.path,'T1',s.registry) is None
    assert order_count(s.path)==0 and query(s.path,'T1').status=='denied'

def query_without_lock(db,tid):
    from agentos.store import load
    return load(db,tid)

def test_rollback(s):
    submit(s); approve(s.path,'T1',True,s.registry)
    with pytest.raises(RuntimeError): work(s.path,'T1',s.registry,fail_before_commit=True)
    assert order_count(s.path)==0 and query(s.path,'T1').status=='queued'
    assert work(s.path,'T1',s.registry).created

def test_concurrent_workers(s):
    submit(s); approve(s.path,'T1',True,s.registry)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results=list(pool.map(lambda _:work(s.path,'T1',s.registry),range(2)))
    assert sum(r.created for r in results)==1 and order_count(s.path)==1

def test_budget_changed(s):
    submit(s); submit(s,req('T2','INV-004',1200)); submit(s,req('T3','INV-002',300))
    approve(s.path,'T2',True,s.registry); work(s.path,'T2',s.registry); work(s.path,'T3',s.registry)
    approve(s.path,'T1',True,s.registry); assert work(s.path,'T1',s.registry) is None
    assert query(s.path,'T1').status=='denied' and order_count(s.path)==2

def test_registry_enforced(s):
    s.registry.agents['expense-agent'].allowed_tools.remove('invoice.read')
    t=submit(s); assert t.status=='denied' and t.patch is None
    assert 'collect_evidence' not in {x.node for x in t.traces}

def test_registry_revoked_after_approval(s):
    submit(s); approve(s.path,'T1',True,s.registry)
    s.registry.agents['expense-agent'].allowed_tools.remove('expense.write')
    assert work(s.path,'T1',s.registry) is None and order_count(s.path)==0

def test_readonly_scenarios(s):
    doc=s.run('document'); assert doc.status=='completed' and doc.artifacts[0].evidence_refs[0].version=='v2'
    assert s.run('analytics').artifacts[0].data['remaining']==2000
    assert not retrieve(identity('EMP-001'),'obsolete')
    assert not retrieve(identity('EMP-001'),'restricted')
    with pytest.raises(PermissionError): s.run('document',employee='EMP-OTHER')

def test_catalog(s,tmp_path):
    path=tmp_path/'catalog.yaml'; assert export_catalog(path,s.registry)['agent_count']==3
    assert validate_catalog(path,s.registry)['status']=='valid'

def test_opa_fail_closed():
    facts={'amount':800,'remaining':2000,'invoice_ok':True,'duplicate':False,'evidence_ok':True}
    with patch('agentos.policy.urlopen',side_effect=OSError('offline')): assert decide(facts,'opa').decision=='deny'

def test_opa_mock_response():
    from io import BytesIO
    facts={'amount':800,'remaining':2000,'invoice_ok':True,'duplicate':False,'evidence_ok':True}
    response={'result':{'decision':'allow','reason':'incorrect','version':'expense-v1'}}
    with patch('agentos.policy.urlopen',return_value=BytesIO(json.dumps(response).encode())): assert decide(facts,'opa').decision=='deny'

def test_real_otel(s):
    pytest.importorskip('opentelemetry.sdk')
    from agentos.observability import setup_otel
    provider,s.tracer=setup_otel('console')
    try:
        t=submit(s); assert len(t.traces)==5 and all(x.trace_id and x.span_id for x in t.traces)
    finally: provider.shutdown()

def test_real_langgraph_if_installed(s):
    pytest.importorskip('langgraph')
    assert submit(s,options=Options(graph='langgraph')).status=='waiting_approval'

def test_real_mcp_if_installed():
    pytest.importorskip('mcp')
    from agentos.mcp_client import call_invoice
    assert call_invoice('INV-001').amount==800

def test_real_llamaindex_if_installed():
    pytest.importorskip('llama_index.core')
    refs=retrieve(identity('EMP-001'),'expense reimbursement','llamaindex')
    assert len(refs)==1 and refs[0].version=='v2'

def test_temporal_import_if_installed():
    pytest.importorskip('temporalio')
    from agentos.temporal_workflow import ExpenseWorkflow
    from agentos.temporal_activities import prepare_expense
    assert ExpenseWorkflow and prepare_expense
