"""真实 Temporal 开发服务入口。使用合成数据，勿向公网开放。"""
import argparse,asyncio,json
from concurrent.futures import ThreadPoolExecutor
from temporalio.client import Client
from temporalio.worker import Worker
from .temporal_workflow import ExpenseWorkflow
from .temporal_activities import prepare_expense,approve_expense,write_expense_activity
from .domain import ExpenseRequest

async def run(a):
    client=await Client.connect('127.0.0.1:7233')
    queue='agentos-expense-final'
    if a.command=='worker':
        with ThreadPoolExecutor(max_workers=4) as pool:
            worker=Worker(client,task_queue=queue,workflows=[ExpenseWorkflow],activities=[prepare_expense,approve_expense,write_expense_activity],activity_executor=pool)
            await worker.run()
        return
    if a.command=='start':
        req=ExpenseRequest(request_id=a.task,employee_id='EMP-001',invoice_id=a.invoice,amount=a.amount)
        h=await client.start_workflow(ExpenseWorkflow.run,{'request':req.model_dump(),'options':{'graph':a.graph},'lose_response':a.lose_response},id='expense-'+a.task,task_queue=queue)
        print(h.id); return
    h=client.get_workflow_handle('expense-'+a.task)
    if a.command=='approve':
        await h.signal(ExpenseWorkflow.submit_approval,{'approved':a.decision=='approved','approver':'MGR-001'})
        print('signal submitted; query status to verify processing')
    elif a.command=='status': print(await h.query(ExpenseWorkflow.current_status))
    else: print(json.dumps(await h.result(),ensure_ascii=False,indent=2))

def main():
    p=argparse.ArgumentParser(); p.add_argument('command',choices=['worker','start','approve','status','result']); p.add_argument('--task',default='TEMP-001'); p.add_argument('--invoice',default='INV-001'); p.add_argument('--amount',type=int,default=800); p.add_argument('--graph',choices=['python','langgraph'],default='python'); p.add_argument('--decision',choices=['approved','rejected'],default='approved'); p.add_argument('--lose-response',action='store_true'); asyncio.run(run(p.parse_args()))
if __name__=='__main__': main()
