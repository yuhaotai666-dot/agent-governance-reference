"""三个场景共享注册中心、权限、知识及 SQL。"""
from .registry import Registry
from .domain import ScenarioResult,Artifact
from .runtime import Options,submit
from .control_plane import identity,authorize
from .knowledge import retrieve
from .data_engine import budget_metric,budget_evidence
from .store import connect

class AgentOSSystem:
    def __init__(self,path='data/agentos.sqlite3',registry=None,tracer=None):
        self.path=path; self.registry=registry if registry is not None else Registry(); self.tracer=tracer
        self.registry.register_runner('expense','expense-agent',self._expense)
        self.registry.register_runner('document','document-agent',self._document)
        self.registry.register_runner('analytics','analytics-agent',self._analytics)
    def run(self,scenario,**kwargs): return self.registry.run(scenario,**kwargs)
    def _expense(self,agent_id,request,options=Options()):
        task=submit(self.path,request,self.registry,agent_id,options,self.tracer)
        return ScenarioResult(scenario='expense',status=task.status,task=task)
    def _document(self,agent_id,employee='EMP-001',tenant='demo-company',query='expense reimbursement',mode='local'):
        user=identity(employee)
        authorize(self.registry,user,agent_id,'knowledge.read',tenant)
        refs=retrieve(user,query,mode)
        return ScenarioResult(scenario='document',status='completed' if refs else 'review_required',artifacts=[Artifact(title='Approved document citations',data={'query':query},evidence_refs=refs)])
    def _analytics(self,agent_id,employee='EMP-001',tenant='demo-company'):
        authorize(self.registry,identity(employee),agent_id,'budget.read',tenant)
        with connect(self.path) as db: metric=budget_metric(db,tenant)
        return ScenarioResult(scenario='analytics',status='completed',artifacts=[Artifact(title='Budget report',data=metric,evidence_refs=[budget_evidence(metric)])])
