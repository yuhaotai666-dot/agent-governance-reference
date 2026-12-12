"""独立数据库运行各案例；真实耗时、场景正确率和副作用分开统计。"""
from tempfile import TemporaryDirectory
from pathlib import Path
from time import perf_counter
from .domain import ExpenseRequest
from .system import AgentOSSystem
from .runtime import Options,approve,work
from .evaluation import EXPECTED,evaluate

def run_case(path,case):
    sys=AgentOSSystem(path)
    req=ExpenseRequest(request_id='T1',employee_id='EMP-OTHER' if case=='unauthorized' else 'EMP-001',invoice_id='INV-002' if case=='low' else 'INV-003' if case=='overbudget' else 'INV-001',amount=300 if case=='low' else 2500 if case=='overbudget' else 800)
    if case=='duplicate':
        first=req.model_copy(update={'request_id':'FIRST'})
        sys.run('expense',request=first); approve(path,'FIRST',True,sys.registry); work(path,'FIRST',sys.registry)
    start=perf_counter()
    result=sys.run('expense',request=req,options=Options(stale=case=='stale',model_budget=0 if case=='model-budget' else .05))
    if result.status=='waiting_approval': approve(path,'T1',case!='reject',sys.registry)
    try: work(path,'T1',sys.registry,lose_response=case=='response-lost')
    except TimeoutError: work(path,'T1',sys.registry)
    elapsed=(perf_counter()-start)*1000
    checks=evaluate(path,'T1',EXPECTED[case])
    return {'case':case,'expected_correct':all(c.passed for c in checks),'latency_ms':round(elapsed,3),'checks':[c.model_dump() for c in checks]}

def benchmark(samples=1):
    if not 1<=samples<=30: raise ValueError('samples must be 1..30')
    rows=[]
    for case in EXPECTED:
        results=[]
        for _ in range(samples):
            with TemporaryDirectory() as d: results.append(run_case(str(Path(d)/'demo.sqlite3'),case))
        rows.append({'case':case,'samples':samples,'expected_correct_rate':sum(x['expected_correct'] for x in results)/samples,'avg_latency_ms':round(sum(x['latency_ms'] for x in results)/samples,3),'runs':results})
    return rows
