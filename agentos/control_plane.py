"""演示身份目录 + 强制授权。CLI 身份可被用户指定，绝非真实认证。"""
from .domain import Subject

def identity(user_id):
    entries = {'EMP-001':('demo-company',['employee']),
               'MGR-001':('demo-company',['manager']),
               'EMP-OTHER':('other-company',['employee'])}
    tenant, roles = entries.get(user_id, ('unknown',[]))
    return Subject(user_id=user_id,tenant_id=tenant,roles=roles)

def authorize(registry, subject, agent_id, tool_id, tenant_id):
    agent = registry.agents.get(agent_id)
    tool = registry.tools.get(tool_id)
    if not agent or not tool or tool_id not in agent.allowed_tools:
        raise PermissionError('tool not delegated')
    if subject.tenant_id != tenant_id or tenant_id != 'demo-company':
        raise PermissionError('tenant mismatch')
    if not set(tool.required_roles).issubset(subject.roles):
        raise PermissionError('role denied')
    return tool
