"""业务主线：先读授权和证据，再候选变更及策略，审批后原子模拟写回。"""
from dataclasses import dataclass
from hashlib import sha256
from typing import TypedDict
from .domain import (TaskRun,BusinessPatch,ApprovalRequest,PolicyDecision,ExpenseRequest)
from .control_plane import identity,authorize
from .store import connect,load,save,query
from .connectors import read_invoice,invoice_evidence,existing_order,write_expense
from .knowledge import retrieve
from .data_engine import budget_metric,budget_evidence
from .model_gateway import analyze
from .policy import decide
from .observability import measured,record

@dataclass(frozen=True)
class Options:
    graph: str='python'
    tools: str='local'
    knowledge: str='local'
    model: str='offline'
    policy: str='local'
    model_budget: float=.05
    sensitivity: str='internal'
    stale: bool=False

class State(TypedDict):
    task: TaskRun

def digest(patch):
    return sha256(patch.model_dump_json().encode()).hexdigest()

def facts_for(db,req,invoice,evidence_ok):
    metric=budget_metric(db,req.tenant_id)
    duplicate=db.execute('SELECT 1 FROM orders WHERE tenant=? AND invoice_id=?',(req.tenant_id,req.invoice_id)).fetchone()
    return {'amount':req.amount,'remaining':metric['remaining'],'invoice_ok':invoice.valid and invoice.amount==req.amount,
            'duplicate':bool(duplicate),'evidence_ok':evidence_ok},metric

def prepare(path, request, registry, agent_id, options, tracer=None):
    task=TaskRun(task_id=request.request_id,request=request,policy_mode=options.policy)
    actor=identity(request.employee_id)
    record(task,request.employee_id,'create_task','created')
    # Temporary read state is not persisted until analysis finishes.
    evidence=[]; facts={}
    def guard(state):
        with measured(task,'authorize_reads',tracer):
            try:
                for tool in ('invoice.read','budget.read','knowledge.read'):
                    authorize(registry,actor,agent_id,tool,request.tenant_id)
            except PermissionError as exc:
                task.status='denied'; task.stop_reason=str(exc)
                task.policy=PolicyDecision(decision='deny',reason=str(exc))
            record(task,actor.user_id,'authorize_reads',task.status)
        return {'task':task}
    def collect(state):
        with measured(task,'collect_evidence',tracer):
            if options.tools=='mcp':
                from .mcp_client import call_invoice
                invoice=call_invoice(request.invoice_id)
            elif options.tools=='local': invoice=read_invoice(request.invoice_id)
            else: raise ValueError('unknown tool mode')
            docs=retrieve(actor,'expense reimbursement',options.knowledge,stale=options.stale)
            with connect(path) as db: f,metric=facts_for(db,request,invoice,bool(docs))
            facts.update(f); evidence.extend([invoice_evidence(invoice),budget_evidence(metric),*docs])
            if not docs:
                task.status='review_required'; task.stop_reason='missing approved policy evidence'
            record(task,agent_id,'collect_evidence',task.status)
        return {'task':task}
    def model(state):
        with measured(task,'analyze_evidence',tracer):
            try:
                task.advice,task.cost=analyze(request.amount,facts['invoice_ok'],request.amount<=facts['remaining'],mode=options.model,budget=options.model_budget,sensitivity=options.sensitivity)
            except PermissionError as exc:
                task.status='review_required'; task.stop_reason=str(exc)
            record(task,agent_id,'analyze_evidence',task.status)
        return {'task':task}
    def draft(state):
        with measured(task,'draft_business_patch',tracer):
            task.patch=BusinessPatch(patch_id='patch:'+task.task_id,request=request,evidence_refs=evidence,idempotency_key='expense:'+request.tenant_id+':'+task.task_id)
            task.patch_digest=digest(task.patch)
            record(task,agent_id,'draft_business_patch','draft')
        return {'task':task}
    def policy(state):
        with measured(task,'policy_check',tracer):
            try: authorize(registry,actor,agent_id,'expense.write',request.tenant_id)
            except PermissionError as exc: task.policy=PolicyDecision(decision='deny',reason=str(exc))
            else: task.policy=decide(facts,options.policy)
            task.status={'allow':'queued','deny':'denied','approval_required':'waiting_approval'}[task.policy.decision]
            if task.status=='waiting_approval':
                task.approval=ApprovalRequest(approval_id='approval:'+task.task_id,patch_digest=task.patch_digest)
            if task.status=='denied': task.stop_reason=task.policy.reason
            record(task,agent_id,'policy_check',task.policy.decision)
        return {'task':task}
    steps=[('authorize_reads',guard),('collect_evidence',collect),('analyze_evidence',model),('draft_business_patch',draft),('policy_check',policy)]
    try:
        if options.graph=='python':
            state={'task':task}
            for _,fn in steps:
                if task.status!='created': break
                state=fn(state)
        elif options.graph=='langgraph':
            from langgraph.graph import StateGraph,START,END
            graph=StateGraph(State)
            for name,fn in steps: graph.add_node(name,fn)
            graph.add_edge(START,steps[0][0])
            for (name,_),(nxt,_) in zip(steps,steps[1:]):
                graph.add_conditional_edges(name,lambda state: 'continue' if state['task'].status=='created' else 'stop',{'continue':nxt,'stop':END})
            graph.add_edge(steps[-1][0],END)
            task=graph.compile().invoke({'task':task})['task']
        else: raise ValueError('unknown graph mode')
    except Exception as exc:
        # Do not hide configured dependency failures by falling back to mocks.
        task.status='review_required'; task.stop_reason='preparation error: '+type(exc).__name__
        record(task,agent_id,'preparation_error','blocked')
    return task

def submit(path,request,registry,agent_id='expense-agent',options=Options(),tracer=None):
    # Pre-check duplicate request, then prepare outside the write lock. Recheck before saving.
    def get_existing(db):
        row=db.execute('SELECT data FROM tasks WHERE task_id=?',(request.request_id,)).fetchone()
        if row:
            old=TaskRun.model_validate_json(row['data'])
            if old.request!=request: raise ValueError('request ID conflict')
            return old
    with connect(path) as db:
        old=get_existing(db)
        if old: return old
    task=prepare(path,request,registry,agent_id,options,tracer)
    with connect(path) as db:
        old=get_existing(db)
        if old: return old
        save(db,task)
    return task

def validate_patch(task):
    patch=task.patch
    if not patch or digest(patch)!=task.patch_digest or patch.request!=task.request or task.task_id!=task.request.request_id or patch.patch_id!='patch:'+task.task_id or patch.idempotency_key!='expense:'+task.request.tenant_id+':'+task.task_id:
        raise ValueError('patch integrity mismatch')
    return patch

def approve(path,task_id,approved,registry,approver='MGR-001',tracer=None):
    with connect(path) as db:
        task=load(db,task_id)
        authorize(registry,identity(approver),'expense-agent','approval.submit',task.request.tenant_id)
        validate_patch(task)
        decision='approved' if approved else 'rejected'
        if task.approval and task.approval.status==decision and task.approval.approver==approver: return task
        if task.status!='waiting_approval' or not task.approval or task.approval.patch_digest!=task.patch_digest:
            raise ValueError('invalid approval transition')
        with measured(task,'request_approval',tracer):
            task.approval.status=decision; task.approval.approver=approver
            task.status='queued' if approved else 'denied'
            if not approved: task.stop_reason='approval rejected'
            record(task,approver,'request_approval',decision)
        save(db,task)
        return task

def work(path,task_id,registry,*,tracer=None,lose_response=False,fail_before_commit=False):
    with connect(path) as db:
        task=load(db,task_id)
        if task.status not in {'queued','completed'}: return None
        try:
            with measured(task,'restore_and_reauthorize',tracer):
                patch=validate_patch(task)
                req=patch.request; actor=identity(req.employee_id)
                for tool in ('invoice.read','knowledge.read','budget.read','expense.write'):
                    authorize(registry,actor,'expense-agent',tool,req.tenant_id)
                old=existing_order(db,task,task.patch_digest)
                if old:
                    record(task,'expense-agent','idempotent_replay','returned original')
                elif task.status=='completed': raise ValueError('missing completed order')
                else:
                    # Recheck authoritative demo data and current approved document version.
                    docs=retrieve(actor,'expense reimbursement')
                    prior={e.uri:e.summary for e in patch.evidence_refs if e.source=='expense-policy'}
                    evidence_ok=bool(docs) and all(prior.get(e.uri)==e.summary for e in docs)
                    facts,_=facts_for(db,req,read_invoice(req.invoice_id),evidence_ok)
                    current=decide(facts,task.policy_mode)
                    if current.decision=='deny': raise PermissionError(current.reason)
                    if not task.policy or task.policy.decision not in {'allow','approval_required'} or current.version!=task.policy.version:
                        raise PermissionError('policy version changed')
                    if 'approval_required' in {current.decision,task.policy.decision}:
                        approval=task.approval
                        if not approval or approval.status!='approved' or approval.patch_digest!=task.patch_digest:
                            raise PermissionError('approval binding missing')
                        authorize(registry,identity(approval.approver),'expense-agent','approval.submit',req.tenant_id)
        except (ValueError,PermissionError) as exc:
            # Preserve completed record if access revoked; do not change historical outcome.
            if task.status=='completed': raise
            task.status='denied'; task.stop_reason=str(exc)
            record(task,'expense-agent','write_guard','denied'); save(db,task); return None
        if old:
            save(db,task); return old
        with measured(task,'write_back_finance',tracer):
            task.attempts+=1
            result=write_expense(db,task,task.patch_digest)
            if fail_before_commit: raise RuntimeError('simulated rollback before commit')
            task.status='completed'; task.writeback=result
            record(task,'expense-agent','write_back_finance','written')
        save(db,task)
    if lose_response: raise TimeoutError('simulated response lost after local commit')
    return result
