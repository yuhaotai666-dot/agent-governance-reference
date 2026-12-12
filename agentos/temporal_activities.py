"""Temporal Activities 调用与本地 CLI 相同的业务逻辑。"""
import os
from temporalio import activity
from temporalio.exceptions import ApplicationError
from .system import AgentOSSystem
from .domain import ExpenseRequest
from .runtime import Options,approve,work
from .store import query

def system(): return AgentOSSystem(os.environ.get('AGENTOS_DB','data/temporal.sqlite3'))

@activity.defn
def prepare_expense(payload:dict)->dict:
    s=system()
    try:
        return s.run('expense',request=ExpenseRequest.model_validate(payload['request']),options=Options(**payload.get('options',{}))).task.model_dump(mode='json')
    except (ValueError,PermissionError) as e: raise ApplicationError('invalid submission',non_retryable=True) from e

@activity.defn
def approve_expense(payload:dict)->dict:
    s=system()
    try:
        a=payload['approval']
        return approve(s.path,payload['task_id'],a['approved'],s.registry,a['approver']).model_dump(mode='json')
    except (ValueError,PermissionError) as e: raise ApplicationError('invalid approval',non_retryable=True) from e

@activity.defn
def write_expense_activity(payload:dict)->dict:
    s=system()
    try:
        work(s.path,payload['task_id'],s.registry,lose_response=payload.get('lose_response',False))
        return query(s.path,payload['task_id']).model_dump(mode='json')
    except (ValueError,PermissionError) as e: raise ApplicationError('invalid write',non_retryable=True) from e
    # TimeoutError remains retryable; previous successful local commit will be found via idem key.
