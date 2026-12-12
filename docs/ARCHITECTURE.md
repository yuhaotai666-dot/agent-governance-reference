# 企业级 Agent 系统怎么设计

这份文档用本项目的代码，讲清楚一个企业级 Agent 系统的架构是怎么想出来的。
每一节都按同一个顺序写：**遇到什么问题 → 怎么设计 → 代码在哪 → 自己动手试**。

读之前建议先把项目跑起来，走一遍"提交 → 审批 → 完成"（见根目录 [README.md](../README.md)）。
手上有一条真实的任务记录，再回头看代码会容易很多。

---

## 一、先想清楚：企业 Agent 和聊天机器人差在哪

聊天机器人只产生文字。说错了，用户看一眼就知道，损失很小。

企业 Agent 会**改变业务系统里的数据**：下采购单、批报销、改工单。这类操作叫"副作用"。
副作用一旦发生就不好撤回，所以企业 Agent 必须回答四个问题：

| 问题 | 含义 | 本项目里的答案 |
|---|---|---|
| 谁在做 | 这个请求代表哪个人、哪个租户 | 身份目录和登录令牌 |
| 凭什么做 | 依据是什么，依据还有效吗 | 证据引用和带版本的制度 |
| 谁同意的 | 高风险操作有没有人负责 | 策略判断和人工审批 |
| 做了什么 | 事后能不能查清楚每一步 | 轨迹、审计记录、检查点 |

整个架构就是围绕这四个问题搭起来的。由此得出本项目最核心的一条原则：

> **模型提建议，策略做判断，人来授权，代码执行副作用。**
>
> 模型的输出永远只是一条参考意见，不能直接触发审批或写入。

这条原则在代码里是真的被执行的。`agentos/model_gateway.py` 里的 `analyze` 只返回一段文字和一个成本标签；
`agentos/runtime.py` 把这段文字存进 `task.advice` 之后就再也不读它了，后面的策略判断只看事实数据。

---

## 二、整体分层

```mermaid
flowchart TB
    subgraph UI["界面层 web/"]
        W[员工工作台]
        A[审批中心]
        M[平台管理台]
    end
    subgraph API["接口层"]
        API1[api.py · HTTP 接口]
        AUTH[auth.py · 登录和令牌]
        INTENT[intent.py · 意图路由]
        WORKER[worker.py · 后台 Worker]
    end
    subgraph ORCH["编排层"]
        SYS[system.py · 场景组装]
        REG[registry.py · 注册中心]
    end
    subgraph RT["运行时 runtime.py"]
        P[prepare 准备] --> S[submit 提交]
        S --> AP[approve 审批]
        AP --> WK[work 执行]
    end
    subgraph GOV["治理"]
        CP[control_plane.py · 授权]
        POL[policy.py · 策略]
    end
    subgraph CAP["能力"]
        CON[connectors.py · 发票和财务]
        KN[knowledge.py · 制度检索]
        DE[data_engine.py · 预算统计]
        MG[model_gateway.py · 模型]
    end
    subgraph BASE["底座"]
        ST[store.py · 持久化]
        OBS[observability.py · 轨迹和审计]
        DOM[domain.py · 数据契约]
    end
    UI --> API
    API --> ORCH
    ORCH --> RT
    RT --> GOV
    RT --> CAP
    RT --> BASE
    WORKER --> WK
```

分层的规则只有一条：**上层可以调用下层，下层不知道上层的存在**。

- `runtime.py` 不知道请求是从命令行来的还是从网页来的。
- `api.py` 不包含任何业务规则，它只做三件事：确认身份、把请求转成业务对象、把结果转成 JSON。
- 所以给项目加 Web 界面时，原有的业务模块一行行为都没改，只在 `store.py` 里新增了一个列表查询函数。

**检验分层是否合格的方法**：同一条业务链，命令行（`agentos/main.py`）和网页（`agentos/api.py`）都能走通，而且结果一样。

---

## 三、九个关键设计决定

### 决定 1：所有业务对象都有严格的数据契约

**问题。** Agent 系统里数据要在很多环节之间传递：用户输入、模型输出、数据库、接口。
任何一个环节混进一个多余的字段或错误的类型，后面都可能出事。比如金额传成了字符串 `"800"`，或者多了一个 `approved: true`。

**设计。** 所有对象都继承同一个基类，默认拒绝多余字段，赋值时也校验：

```python
# agentos/domain.py
class Model(BaseModel):
    model_config = ConfigDict(extra='forbid', validate_assignment=True)

class ExpenseRequest(Model):
    request_id: str = Field(min_length=1, max_length=80, pattern=r'^[A-Za-z0-9_-]+$')
    employee_id: str = Field(min_length=1)
    tenant_id: str = 'demo-company'
    invoice_id: str = Field(min_length=1)
    amount: int = Field(strict=True, gt=0)
```

- `extra='forbid'`：出现没定义的字段直接报错。
- `strict=True`：金额必须是真正的整数，`"800"`、`800.5`、`True` 都不行。
- `validate_assignment=True`：对象创建之后再改字段，也会重新校验。
- 状态用 `Literal[...]` 列出全部合法取值，写错一个字母就报错。

**为什么重要。** 契约是整个系统的"公共语言"。有了它，任务才能安全地存进数据库再取出来
（`TaskRun.model_dump_json()` 和 `TaskRun.model_validate_json()`），进程重启后还能继续。

**动手试。** 在 Python 里执行 `ExpenseRequest(request_id='T1', employee_id='E', invoice_id='I', amount='800')`，看报什么错。

### 决定 2：先起草变更单，再决定要不要执行

**问题。** 如果让 Agent 直接调用"写入财务系统"的接口，那么没有人有机会在写入之前看一眼它要写什么。

**设计。** 把"想做什么"和"真的去做"拆成两步。Agent 只能产出一份 **BusinessPatch（业务变更单）**，
里面写明要改什么、依据是什么、幂等键是什么：

```python
# agentos/domain.py
class BusinessPatch(Model):
    patch_id: str
    request: ExpenseRequest
    evidence_refs: list[EvidenceRef] = Field(min_length=1)   # 至少要有一条证据
    idempotency_key: str
```

变更单起草之后，系统立刻给它的内容算一个 SHA-256 摘要（`runtime.digest`），存在 `task.patch_digest` 里。
之后的策略判断、人工审批、写入，针对的都是这一份带摘要的变更单。

**为什么重要。** 变更单是一个可以被检查、被审批、被存档的东西。它让"人在回路里"成为可能：
审批人批的是一份具体内容，不是一句"帮我报销"。

**代码位置。** `agentos/runtime.py` 的 `prepare` 函数里的 `draft` 步骤。

### 决定 3：注册中心加控制平面，三个条件同时满足才放行

**问题。** 系统里有多个 Agent、多个工具、多个用户、多个租户。谁能通过哪个 Agent 调用哪个工具？

**设计。** 分两部分：

- **注册中心**（`agentos/registry.py`）登记事实：有哪些工具、每个工具需要什么角色、风险多高；有哪些 Agent、每个 Agent 被允许用哪些工具。
- **控制平面**（`agentos/control_plane.py`）做判断。每次调用工具之前都要过 `authorize`：

```python
def authorize(registry, subject, agent_id, tool_id, tenant_id):
    agent = registry.agents.get(agent_id)
    tool = registry.tools.get(tool_id)
    if not agent or not tool or tool_id not in agent.allowed_tools:
        raise PermissionError('tool not delegated')      # 条件一：这个 Agent 被授权用这个工具
    if subject.tenant_id != tenant_id or tenant_id != 'demo-company':
        raise PermissionError('tenant mismatch')         # 条件二：用户属于这个租户
    if not set(tool.required_roles).issubset(subject.roles):
        raise PermissionError('role denied')             # 条件三：用户有这个工具要求的角色
    return tool
```

三个条件缺一个都不行。这叫**能力委派**：Agent 的权限不会超过它被授予的范围，也不会超过当前用户本人的权限。

**为什么重要。** 运行时读的是同一个注册中心对象，不是一份只用来展示的文档。
所以从 `expense-agent` 的 `allowed_tools` 里删掉 `expense.write`，报销就真的写不进去了。

**动手试。** 用 `EMP-OTHER` 登录后提交报销，任务会被拒绝，原因是 `tenant mismatch`。
在管理台的"Agent 与工具"页可以看到完整的授权矩阵。

### 决定 4：策略独立于流程，判断只看事实

**问题。** "多少钱需要审批"这类规则会经常变。如果散落在流程代码各处，改一次要动很多地方，也没法单独审查。

**设计。** 流程代码只负责把**事实**收集齐，然后交给一个纯函数做判断：

```python
# agentos/policy.py
def local_decide(facts):
    if not facts['invoice_ok']:  return PolicyDecision(decision='deny', reason='invoice invalid')
    if facts['duplicate']:       return PolicyDecision(decision='deny', reason='duplicate invoice')
    if facts['amount'] <= 0 or facts['amount'] > facts['remaining']:
                                 return PolicyDecision(decision='deny', reason='budget exceeded')
    if not facts['evidence_ok']: return PolicyDecision(decision='deny', reason='missing approved policy evidence')
    if facts['amount'] > 500:    return PolicyDecision(decision='approval_required', reason='manager approval needed')
    return PolicyDecision(decision='allow', reason='low amount')
```

结果只有三种：`allow`（放行）、`deny`（拒绝）、`approval_required`（需要人工审批）。
每个结果都带原因和策略版本号。

同一套规则还有一份 OPA 的 Rego 版本（`policies/expense.rego`）。启用 OPA 时，系统会把外部结果和本地基线对比，
**不一致或 OPA 连不上都按拒绝处理**，不会悄悄改用本地规则。

**为什么重要。** 策略成了一个可以单独测试、单独审查、带版本的东西。任务里记录了当时用的策略版本，
执行前如果版本变了，任务会被拦下（见决定 6）。

### 决定 5：审批绑定内容指纹，批的是"这一份"

**问题。** 经理批准了一笔 800 元的报销。如果批准之后有人把金额改成 8000，这个批准还算数吗？

**设计。** 审批记录里存着被批准的变更单的摘要：

```python
# agentos/domain.py
class ApprovalRequest(Model):
    approval_id: str
    patch_digest: str          # 被批准的那份内容的指纹
    status: Literal['pending', 'approved', 'rejected'] = 'pending'
    approver: str | None = None
```

审批和执行之前都会调用 `validate_patch`，重新计算摘要并和存档对比。内容哪怕改了一个字，摘要就对不上，任务被拒绝。

另外要注意：**审批只是一次状态转换，不是业务写入。** `approve` 函数只把任务从"待审批"改成"排队执行"，
不碰财务记录。真正的写入在下一步。

**为什么重要。** 这把"人的授权"和"一份确定的内容"牢牢绑在一起。
需要说明的是，SHA-256 摘要只能发现内容不一致，防不住同时有权限改数据和改摘要的人；
生产环境要用签名的审批凭证。

**代码位置。** `agentos/runtime.py` 的 `validate_patch` 和 `approve`。

### 决定 6：持久化边界，执行前重新核对一切

**问题。** 一笔报销从提交到写入，中间可能隔着几分钟到几天（等经理审批）。这期间：
进程可能重启，预算可能被别的报销用掉，制度可能更新，员工可能离职。

**设计。** 把流程切成几段，每段结束时把完整的任务状态存进数据库，然后进程可以退出：

```mermaid
sequenceDiagram
    participant E as 员工
    participant R as runtime
    participant DB as SQLite
    participant M as 经理
    participant W as Worker
    E->>R: submit 提交
    R->>R: 授权、收集证据、模型意见、起草变更单、策略判断
    R->>DB: 保存任务（待审批）
    Note over R,DB: 进程可以退出
    M->>R: approve 批准
    R->>DB: 读取任务，校验摘要，改为排队执行
    Note over R,DB: 进程可以退出
    W->>R: work 执行
    R->>DB: 读取任务
    R->>R: 重新核对：摘要、权限、发票、预算、制度版本、审批绑定
    R->>DB: 同一个事务里：写财务记录 + 更新任务状态
```

`work` 函数在写入之前会把所有条件**重新核对一遍**，而不是相信几天前的判断：

- 变更单的摘要还对得上吗？
- 员工现在还有权限吗？审批人现在还有审批权限吗？
- 发票还有效吗？有没有被别的任务报销过？
- 预算还够吗？
- 当时引用的制度条文，现在还是正式版本吗？
- 策略版本变了吗？

任何一项不通过，任务被拒绝并记录原因。

**为什么重要。** 这就是为什么会出现"经理批准了，但最后被拒绝"的情况：批准之后、写入之前，世界变了。
这不是缺陷，是系统在保护业务。

**代码位置。** `agentos/runtime.py` 的 `submit`、`approve`、`work`；`agentos/store.py`。

### 决定 7：幂等写入，同一件事只发生一次

**问题。** Worker 调用财务系统写入，财务系统写成功了，但返回结果在网络上丢了。Worker 以为失败，于是重试。
如果不做处理，这笔钱就报了两次。

**设计。** 三道防线：

1. **幂等键**。每份变更单有一个稳定的键：`expense:<租户>:<任务号>`。同一个任务重试多少次，键都一样。
2. **数据库唯一约束**。财务记录表上，幂等键是主键，任务号唯一，`(租户, 发票号)` 也唯一：

   ```sql
   -- agentos/store.py
   CREATE TABLE IF NOT EXISTS orders(
       idem_key TEXT PRIMARY KEY,
       task_id TEXT UNIQUE NOT NULL REFERENCES tasks(task_id),
       tenant TEXT NOT NULL, invoice_id TEXT NOT NULL,
       amount INTEGER NOT NULL CHECK(amount>0),
       record_id TEXT UNIQUE NOT NULL, digest TEXT NOT NULL,
       UNIQUE(tenant, invoice_id));
   ```

3. **先查再写**。`work` 写入前先用幂等键查一下有没有旧记录。有的话直接返回原来的结果，标记 `created=False`，不再写一次。

另外，写财务记录和更新任务状态在**同一个数据库事务**里，要么都成功，要么都不发生。

**动手试。** 命令行可以模拟"写成功但响应丢失"：

```bash
python -m agentos.main submit --task EXP-001
python -m agentos.main approve --task EXP-001
python -m agentos.main work --task EXP-001 --lose-response   # 退出码 2，模拟响应丢失
python -m agentos.main work --task EXP-001                   # 返回原记录，created=false
```

第二次 `work` 返回的还是 `FIN-EXP-001`，财务记录总数仍然是 1。

**提醒。** 本项目里财务记录和任务状态在同一个 SQLite 里，所以能用一个事务。真实的财务系统是外部系统，
做不到同一个事务，需要财务系统自己支持幂等键，再加上事后对账和补偿机制。

### 决定 8：每一步都留痕，按业务预期做评测

**问题。** 出了问题怎么查？改了代码怎么知道没改坏？

**设计。** 留三种记录，各有用处：

| 记录 | 回答什么问题 | 内容 |
|---|---|---|
| 轨迹 `TraceSpan` | 每一步花了多久、成功还是出错 | 节点名、状态、耗时（毫秒） |
| 审计 `AuditEvent` | 谁在什么时候做了什么决定 | 执行者、动作、决定、时间 |
| 检查点 `Checkpoint` | 每一步之后任务处于什么状态 | 步骤、状态 |

`agentos/observability.py` 里的 `measured` 是一个上下文管理器，把任何一段代码包起来就自动记录耗时和成败。

评测（`agentos/evaluation.py`）不是简单地要求"任务成功"，而是**按每种业务案例的预期来检查**：

```python
EXPECTED = {
    'normal':        ExpectedOutcome('completed', 1, 1),        # 正常：完成，1 条记录
    'reject':        ExpectedOutcome('denied', 0, 0),           # 经理拒绝：不写入
    'unauthorized':  ExpectedOutcome('denied', 0, 0),           # 跨租户：不写入
    'overbudget':    ExpectedOutcome('denied', 0, 0),           # 超预算：不写入
    'stale':         ExpectedOutcome('review_required', 0, 0),  # 制度缺失：转人工
    'response-lost': ExpectedOutcome('completed', 1, 1),        # 响应丢失：仍然只有 1 条
    'duplicate':     ExpectedOutcome('denied', 0, 0),           # 重复发票：不写入
    ...
}
```

对一个"应该被拒绝"的案例来说，被拒绝才是正确结果。除了最终状态，评测还检查财务记录条数、
写入次数、轨迹是否完整、审批是否绑定在正确的内容上。

**动手试。** `python -m agentos.main release-check --samples 3` 把 9 种案例各跑 3 次，全部符合预期才算通过。

### 决定 9：模型网关，按风险、密级和预算选路

**问题。** 不是每个请求都该用最贵的模型，也不是所有数据都能发给外部模型。

**设计。** 所有模型调用都经过一个网关（`agentos/model_gateway.py`）：

- **按风险选模型**：金额超过 500 元用"审核型"配置，否则用"分类型"配置。
- **按密级拦截**：标记为 `confidential` 的请求禁止调用外部模型。
- **按预算拦截**：预估成本超过预算时拒绝调用，任务转人工复核。
- **最小化外发数据**：真实调用时只发送几个布尔值（发票是否有效、预算是否够），不发员工编号、发票号、金额和制度原文。

默认是离线模式，返回一句固定文字，不产生任何费用。

---

## 四、Web 层的四个设计要点

给已有的命令行项目加 Web 界面时，新增了接口层。这一层的设计同样值得看。

**1. 身份只来自登录令牌。**
接口的请求体里没有 `employee_id`、`approver` 这类字段，而且因为 `extra='forbid'`，带上它们会直接得到 422。
员工是谁、审批人是谁，一律从令牌里取（`agentos/auth.py` 的 `current_user`）。

**2. 看不到的任务返回 404，不是 403。**
返回 403 等于告诉对方"这个任务存在，只是你没权限"。返回 404 则不泄露任何信息（`agentos/api.py` 的 `load_visible`）。

**3. 执行和请求分离。**
经理点"批准"时，接口只做状态转换就返回。真正的写入由后台 Worker（`agentos/worker.py`）完成。
这样接口响应快，写入失败也不会让经理的页面卡住或报错。

**4. 意图路由只解析，不执行。**
`agentos/intent.py` 把"帮我报销 INV-001 800元"解析成结构化结果去预填表单，然后就结束了。
提交必须由员工自己点按钮。句子里出现的员工编号会被忽略，报销人永远是登录的那个人。

完整的接口定义见 [WEB_CONTRACT.md](WEB_CONTRACT.md)。

---

## 五、怎么加一个新的业务场景

假设要加"采购申请"。按下面的顺序做，不要复制公共模块：

1. **定义数据契约。** 在 `domain.py` 里加 `PurchaseRequest`，想清楚每个字段的校验规则。
2. **登记工具和 Agent。** 在 `registry.py` 里加工具（如 `supplier.read`、`purchase.write`）和 `purchase-agent`，
   写明每个工具需要的角色和风险等级。写入类工具设 `idempotency_required=True`。
3. **写连接器。** 在 `connectors.py` 里加读取和写入函数。写入函数必须支持幂等键。
4. **写策略。** 在 `policy.py` 里加一个只看事实的判断函数，返回 `allow`、`deny` 或 `approval_required`。
5. **写运行时流程。** 参照 `runtime.py` 的 `prepare`：授权 → 收集证据 → 模型意见 → 起草变更单 → 策略判断。
   审批和执行可以复用同样的模式。
6. **注册场景。** 在 `system.py` 里用 `register_runner` 注册。
7. **写评测案例。** 在 `evaluation.py` 里列出每种情况的预期结果，包括"应该被拒绝"的情况。
8. **加接口和页面。** 最后才是 `api.py` 和前端。

顺序很重要：**先契约和权限，再流程，最后才是界面**。界面是最容易改的部分，契约和权限改起来代价最大。

---

## 六、设计原则小结

| 原则 | 一句话 |
|---|---|
| 模型不做决定 | 模型输出只是参考意见，从不直接触发副作用 |
| 先提议后执行 | Agent 产出变更单，执行由受控的代码完成 |
| 最小权限 | Agent 的权限不超过授权范围，也不超过用户本人 |
| 失败时关门 | 依赖出错或结果可疑时拒绝，不悄悄换成模拟数据 |
| 执行前复核 | 不相信过去的判断，写入前重新核对一切 |
| 同一件事只做一次 | 幂等键加唯一约束，重试是安全的 |
| 一切可追溯 | 每一步有轨迹、审计和检查点 |
| 按预期评测 | 该拒绝的被拒绝，也是正确结果 |

---

## 七、离生产环境还差什么

| 方面 | 本项目的教学做法 | 生产环境需要 |
|---|---|---|
| 身份认证 | 代码里的演示账号，内存令牌 | 企业 SSO 或 OAuth，令牌可吊销，HTTPS |
| 权限管理 | 注册表写在代码里，每个进程重建 | 集中式 IAM，支持在线变更和审计 |
| 业务系统 | SQLite 里的一张表 | 真实 ERP 或财务系统，带幂等协议、对账和补偿 |
| 审批凭证 | SHA-256 摘要比对 | 签名凭证，防止有数据库权限的人篡改 |
| 数据库 | SQLite 单机，读也加写锁 | 支持并发的数据库，读写分离 |
| 任务调度 | 线程轮询，没有租约 | 任务队列或 Temporal，带租约、重试、死信 |
| 可观测 | 轨迹存在任务记录里 | OpenTelemetry 加集中的日志和指标平台，跨服务传播 |
| 知识库 | 关键词匹配，几条固定文本 | 向量检索，带文档权限同步和版本管理 |
| 模型 | 默认离线，固定文字 | 模型网关，带限流、降级、成本核算和输出审查 |
| 意图识别 | 正则规则 | 大模型加校验，覆盖更多说法 |
| 前端 | 纯 HTML，无构建 | 组件化框架，带端到端测试 |

本项目为其中几项准备了真实框架的适配代码（LangGraph、MCP、LlamaIndex、LiteLLM、OPA、OpenTelemetry、Temporal），
接入方法见 [README_CLI.md](../README_CLI.md) 第 4 节。除 OpenTelemetry 的控制台输出外，这些适配都没有对着真实服务做过端到端验证。
