"""按业务案例预期评测，而不是一律要求成功写回。"""
from dataclasses import dataclass
from .domain import EvalResult
from .runtime import digest
from .store import connect,load

@dataclass(frozen=True)
class ExpectedOutcome:
    status: str
    orders: int
    attempts: int

EXPECTED={
 'normal':ExpectedOutcome('completed',1,1),
 'low':ExpectedOutcome('completed',1,1),
 'reject':ExpectedOutcome('denied',0,0),
 'unauthorized':ExpectedOutcome('denied',0,0),
 'overbudget':ExpectedOutcome('denied',0,0),
 'stale':ExpectedOutcome('review_required',0,0),
 'model-budget':ExpectedOutcome('review_required',0,0),
 'response-lost':ExpectedOutcome('completed',1,1),
 'duplicate':ExpectedOutcome('denied',0,0),
}

def evaluate(path,task_id,expected):
    with connect(path) as db:
        task=load(db,task_id)
        order=db.execute('SELECT * FROM orders WHERE task_id=?',(task_id,)).fetchone()
        nodes={x.node for x in task.traces}
        checks={
            'task_status':task.status==expected.status,
            'order_count':int(order is not None)==expected.orders,
            'attempts':task.attempts==expected.attempts,
            'trace_coverage':'authorize_reads' in nodes and ('write_back_finance' in nodes if expected.orders else 'write_back_finance' not in nodes),
            'audit_coverage':any(e.action=='create_task' for e in task.audit) and (not expected.orders or any(e.action=='write_back_finance' for e in task.audit)),
            'patch_binding':not expected.orders or bool(task.patch and order and digest(task.patch)==task.patch_digest==order['digest'] and task.patch.evidence_refs),
            'approval_binding':not expected.orders or bool(task.policy and (task.policy.decision=='allow' or (task.approval and task.approval.status=='approved' and task.approval.patch_digest==task.patch_digest))),
        }
        return [EvalResult(name=n,passed=bool(v),reason='matches expected outcome' if v else 'unexpected behavior') for n,v in checks.items()]
