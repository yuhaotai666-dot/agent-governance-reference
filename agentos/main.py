"""命令行入口。所有数据均为模拟数据；不要用于真实财务操作。"""
import argparse,json
from .domain import ExpenseRequest
from .runtime import Options,approve,work
from .store import query,order_count
from .system import AgentOSSystem
from .observability import setup_otel
from .evaluation import EXPECTED,evaluate
from .benchmark import benchmark
from .catalog import export_catalog

def main():
    p=argparse.ArgumentParser(description='Governed Agent: a reference implementation of agent governance')
    p.add_argument('command',choices=['submit','approve','work','query','document','analytics','evaluate','benchmark','catalog','trace','registry','release-check'])
    p.add_argument('--db',default='data/agentos.sqlite3'); p.add_argument('--task',default='EXP-001')
    p.add_argument('--employee',default='EMP-001'); p.add_argument('--tenant',default='demo-company'); p.add_argument('--invoice',default='INV-001'); p.add_argument('--amount',type=int,default=800)
    p.add_argument('--approver',default='MGR-001'); p.add_argument('--decision',choices=['approved','rejected'],default='approved')
    p.add_argument('--graph',choices=['python','langgraph'],default='python'); p.add_argument('--tools',choices=['local','mcp'],default='local'); p.add_argument('--knowledge',choices=['local','llamaindex'],default='local'); p.add_argument('--model',choices=['offline','litellm'],default='offline'); p.add_argument('--policy',choices=['local','opa'],default='local')
    p.add_argument('--model-budget',type=float,default=.05); p.add_argument('--sensitivity',choices=['internal','confidential'],default='internal'); p.add_argument('--stale',action='store_true'); p.add_argument('--otel',choices=['off','console','otlp'],default='off'); p.add_argument('--lose-response',action='store_true'); p.add_argument('--search',default='expense reimbursement'); p.add_argument('--case',choices=list(EXPECTED),default='normal'); p.add_argument('--samples',type=int,default=1); p.add_argument('--output',default='catalog/catalog-info.yaml')
    a=p.parse_args(); provider,tracer=setup_otel(a.otel); sys=AgentOSSystem(a.db,tracer=tracer)
    try:
        if a.command=='submit':
            result=sys.run('expense',request=ExpenseRequest(request_id=a.task,employee_id=a.employee,tenant_id=a.tenant,invoice_id=a.invoice,amount=a.amount),options=Options(a.graph,a.tools,a.knowledge,a.model,a.policy,a.model_budget,a.sensitivity,a.stale)).model_dump(mode='json')
        elif a.command=='approve': result=approve(a.db,a.task,a.decision=='approved',sys.registry,a.approver,tracer).model_dump(mode='json')
        elif a.command=='work':
            r=work(a.db,a.task,sys.registry,tracer=tracer,lose_response=a.lose_response)
            result={'writeback':r.model_dump() if r else None,'task':query(a.db,a.task).model_dump(mode='json'),'total_orders':order_count(a.db)}
        elif a.command=='query': result=query(a.db,a.task).model_dump(mode='json')
        elif a.command=='trace':
            t=query(a.db,a.task); result={'task_id':t.task_id,'trace':[x.model_dump() for x in t.traces],'audit':[x.model_dump() for x in t.audit],'checkpoints':[x.model_dump() for x in t.checkpoints]}
        elif a.command=='document': result=sys.run('document',employee=a.employee,tenant=a.tenant,query=a.search,mode=a.knowledge).model_dump(mode='json')
        elif a.command=='analytics': result=sys.run('analytics',employee=a.employee,tenant=a.tenant).model_dump(mode='json')
        elif a.command=='evaluate': result=[x.model_dump() for x in evaluate(a.db,a.task,EXPECTED[a.case])]
        elif a.command=='benchmark': result=benchmark(a.samples)
        elif a.command=='catalog': result=export_catalog(a.output,sys.registry)
        elif a.command=='registry': result={'agents':[x.model_dump() for x in sys.registry.agents.values()],'tools':[x.model_dump() for x in sys.registry.tools.values()],'scenarios':list(sys.registry.runners)}
        else:
            rows=benchmark(a.samples); catalog=export_catalog(a.output,sys.registry)
            passed=all(r['expected_correct_rate']==1 for r in rows)
            result={'local_gate':'pass' if passed else 'fail','catalog':catalog,'cases':len(rows),'production_release':'not evaluated'}
        print(json.dumps(result,ensure_ascii=False,indent=2))
        if a.command=='evaluate' and not all(x['passed'] for x in result): return 1
        if a.command=='release-check' and result['local_gate']!='pass': return 1
        return 0
    except (ValueError,PermissionError,TimeoutError) as e:
        print(json.dumps({'error':str(e)},ensure_ascii=False)); return 2
    finally:
        if provider: provider.shutdown()
if __name__=='__main__': raise SystemExit(main())
