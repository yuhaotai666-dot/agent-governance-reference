"""统一数据契约：所有业务对象均可校验、序列化和恢复。"""
from typing import Literal
from datetime import datetime, timezone
from pydantic import BaseModel, ConfigDict, Field

class Model(BaseModel):
    model_config = ConfigDict(extra='forbid', validate_assignment=True)

class ExpenseRequest(Model):
    request_id: str = Field(min_length=1, max_length=80, pattern=r'^[A-Za-z0-9_-]+$')
    employee_id: str = Field(min_length=1)
    tenant_id: str = 'demo-company'
    invoice_id: str = Field(min_length=1)
    amount: int = Field(strict=True, gt=0)  # 教学：整数人民币元

class Subject(Model):
    user_id: str
    tenant_id: str
    roles: list[str]

class ToolContract(Model):
    tool_id: str
    required_roles: list[str]
    risk: Literal['low','medium','high']
    idempotency_required: bool = False

class AgentDefinition(Model):
    agent_id: str
    title: str
    allowed_tools: list[str]
    owner: str = 'agentos-platform-team'
    policy_refs: list[str]

class EvidenceRef(Model):
    source: str
    summary: str
    uri: str
    version: str | None = None

class BusinessPatch(Model):
    patch_id: str
    request: ExpenseRequest
    evidence_refs: list[EvidenceRef] = Field(min_length=1)
    idempotency_key: str

class PolicyDecision(Model):
    decision: Literal['allow','deny','approval_required']
    reason: str
    version: str = 'expense-v1'

class ApprovalRequest(Model):
    approval_id: str
    patch_digest: str
    status: Literal['pending','approved','rejected'] = 'pending'
    approver: str | None = None

class CostTag(Model):
    model_profile: str
    estimated_cost: float = Field(ge=0)
    mode: str

class TraceSpan(Model):
    node: str
    status: str
    latency_ms: float = Field(ge=0)
    trace_id: str | None = None
    span_id: str | None = None

class AuditEvent(Model):
    actor: str
    action: str
    decision: str
    timestamp: str = Field(default_factory=lambda: datetime.now(timezone.utc).isoformat())

class Checkpoint(Model):
    status: str
    step: str

class WriteBackResult(Model):
    record_id: str
    idempotency_key: str
    created: bool

class TaskRun(Model):
    task_id: str
    request: ExpenseRequest
    goal: str = 'submit governed expense'
    status: Literal['created','waiting_approval','queued','denied','review_required','completed'] = 'created'
    patch: BusinessPatch | None = None
    patch_digest: str | None = None
    policy: PolicyDecision | None = None
    approval: ApprovalRequest | None = None
    attempts: int = 0
    traces: list[TraceSpan] = Field(default_factory=list)
    audit: list[AuditEvent] = Field(default_factory=list)
    checkpoints: list[Checkpoint] = Field(default_factory=list)
    cost: CostTag | None = None
    advice: str = ''
    stop_reason: str = ''
    policy_mode: Literal['local','opa'] = 'local'
    writeback: WriteBackResult | None = None

class EvalResult(Model):
    name: str
    passed: bool
    reason: str

class Artifact(Model):
    title: str
    data: dict
    evidence_refs: list[EvidenceRef] = Field(default_factory=list)

class ScenarioResult(Model):
    scenario: str
    status: str
    task: TaskRun | None = None
    artifacts: list[Artifact] = Field(default_factory=list)
