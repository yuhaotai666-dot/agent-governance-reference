"""真实 Temporal Workflow：确定性控制流，外部工作全部放入 Activity。"""
from datetime import timedelta
from temporalio import workflow
from temporalio.common import RetryPolicy

@workflow.defn
class ExpenseWorkflow:
    def __init__(self):
        self.approval=None
        self.status='created'

    @workflow.signal
    def submit_approval(self, decision: dict):
        # First decision wins in this teaching example. Actual auth in external service is required.
        if self.approval is None and type(decision.get('approved')) is bool:
            self.approval=decision

    @workflow.query
    def current_status(self)->str:
        return self.status

    @workflow.run
    async def run(self,payload:dict)->dict:
        retry=RetryPolicy(initial_interval=timedelta(seconds=1),backoff_coefficient=2,maximum_attempts=3)
        async def execute(name,arg):
            return await workflow.execute_activity(name,arg,result_type=dict,start_to_close_timeout=timedelta(seconds=90),schedule_to_close_timeout=timedelta(minutes=6),retry_policy=retry)
        task=await execute('prepare_expense',payload)
        self.status=task['status']
        if self.status=='waiting_approval':
            await workflow.wait_condition(lambda:self.approval is not None)
            task=await execute('approve_expense',{'task_id':task['task_id'],'approval':self.approval})
            self.status=task['status']
        if self.status=='queued':
            task=await execute('write_expense_activity',{'task_id':task['task_id'],'lose_response':payload.get('lose_response',False)})
            self.status=task['status']
        return task
