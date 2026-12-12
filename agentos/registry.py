"""共享能力注册：运行时实际读取同一个 Registry，而非仅用于展示。"""
from .domain import AgentDefinition, ToolContract

class Registry:
    def __init__(self):
        self.tools = {x.tool_id:x for x in [
            ToolContract(tool_id='invoice.read',required_roles=['employee'],risk='low'),
            ToolContract(tool_id='knowledge.read',required_roles=['employee'],risk='low'),
            ToolContract(tool_id='budget.read',required_roles=['employee'],risk='low'),
            ToolContract(tool_id='expense.write',required_roles=['employee'],risk='high',idempotency_required=True),
            ToolContract(tool_id='approval.submit',required_roles=['manager'],risk='medium'),
        ]}
        self.agents = {x.agent_id:x for x in [
            AgentDefinition(agent_id='expense-agent',title='财务报销',allowed_tools=['invoice.read','knowledge.read','budget.read','expense.write','approval.submit'],policy_refs=['expense-v1']),
            AgentDefinition(agent_id='document-agent',title='制度查询',allowed_tools=['knowledge.read'],policy_refs=['document-access']),
            AgentDefinition(agent_id='analytics-agent',title='预算分析',allowed_tools=['budget.read'],policy_refs=['budget-access']),
        ]}
        self.runners = {}
    def register_runner(self, name, agent_id, runner):
        if agent_id not in self.agents or name in self.runners:
            raise ValueError('unknown agent or duplicate scenario')
        self.runners[name] = (agent_id, runner)
    def run(self, name, **kwargs):
        agent_id, runner = self.runners[name]
        return runner(agent_id=agent_id, **kwargs)
