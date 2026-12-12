# Web 层契约（API + 前端公共约定）

本文件是后端 API、意图路由和三个前端页面之间的约定。
所有数据仍是模拟数据；登录是演示用的，不是生产认证。

## 0. 总原则

- 不修改现有模块的行为（`runtime.py`、`policy.py`、`control_plane.py` 等）。Web 层只调用它们。
  唯一允许的改动：在 `agentos/store.py` **新增** `list_tasks`。
- **身份只来自登录令牌**。`employee_id`、`tenant_id`、`approver` 一律由服务端从令牌得到，
  请求体里出现这些字段时必须拒绝（Pydantic `extra='forbid'`）。
- 模型和意图路由的输出只是建议，从不直接触发提交、审批或写回。
- 任何失败都要显式报错，不静默回退到 mock。
- 零构建前端：纯 HTML + 原生 JS，不用 npm、不用 CDN、不引外部字体。

## 1. 文件一览

| 文件 | 作用 |
|---|---|
| `agentos/api.py` | 全部 HTTP 接口 |
| `agentos/auth.py` | 演示登录和令牌 |
| `agentos/worker.py` | 后台 Worker |
| `agentos/intent.py` | 意图路由 |
| `agentos/demo.py` | 在线演示模式：定时清空数据 |
| `agentos/store.py` 的 `list_tasks` | 任务列表查询 |
| `web/index.html` | 登录页 |
| `web/workspace.html`、`web/workspace.js` | 员工工作台 |
| `web/approvals.html`、`web/approvals.js` | 审批中心 |
| `web/admin.html`、`web/admin.js` | 平台管理台 |
| `web/common.js`、`web/common.css` | 三个页面共用的脚本和样式 |
| `tests/test_api.py`、`tests/test_intent.py` | 接口和意图路由的测试 |

## 2. 运行方式

```bash
.venv/bin/python -m pip install -r requirements-web.txt
.venv/bin/python -m uvicorn agentos.api:app --port 8000
# 浏览器打开 http://127.0.0.1:8000/
```

- `agentos/api.py` 提供 `create_app(db_path=None, worker_interval=None) -> FastAPI` 和模块级 `app = create_app()`。
- 环境变量：`AGENTOS_DB`（默认 `data/web.sqlite3`）、`AGENTOS_WORKER_INTERVAL`（秒，默认 `2`，`0` 表示不启动后台 Worker）、
  `AGENTOS_DEMO_RESET_MINUTES`（默认 `0`；大于 0 时定时清空数据，只用于公开的在线演示，此时 `GET /api/demo` 返回 `{"reset_minutes", "last_reset"}`）。
- 静态文件：`web/` 目录挂在 `/`（`html=True`），API 全部在 `/api` 下。API 路由必须先于静态挂载注册。
- 测试用 `create_app(db_path=临时文件, worker_interval=0)` 和 `fastapi.testclient.TestClient`；
  `tests/test_api.py` 开头用 `pytest.importorskip('fastapi')`，保证不装 Web 依赖时原有测试仍可运行。

## 3. 演示账号（`agentos/auth.py`）

| user_id | 密码 | API 角色 | 说明 |
|---|---|---|---|
| EMP-001 | agentos-demo | employee | demo-company 员工 |
| MGR-001 | agentos-demo | manager | demo-company 经理 |
| EMP-OTHER | agentos-demo | employee | other-company 员工，用来演示租户拒绝 |
| ADM-001 | agentos-demo | admin | 平台管理员，只读管理台；不在 control_plane 身份目录里 |

- 租户和业务角色以 `control_plane.identity(user_id)` 为准；`ADM-001` 的租户记为 `platform`，角色 `['admin']`。
- 令牌：`secrets.token_urlsafe(32)`，服务端内存保存，8 小时过期，进程重启后失效。
- 传输：请求头 `Authorization: Bearer <token>`。
- 密码比较用 `hmac.compare_digest`。

## 4. API

错误统一为 FastAPI 默认格式 `{"detail": "<原因>"}`。

| 状态码 | 含义 |
|---|---|
| 401 | 未登录、令牌无效或过期 |
| 403 | 角色不够，或 runtime 抛出 `PermissionError` |
| 404 | 任务不存在，**或当前用户无权看到它**（不泄露是否存在） |
| 409 | runtime 抛出其他 `ValueError`（如 `invalid approval transition`、`request ID conflict`） |
| 422 | 请求体校验失败 |

### 4.1 会话

- `POST /api/login` 请求 `{"user_id": str, "password": str}` → `{"token": str, "user": User}`；失败 401。
- `GET /api/me` → `User`
- `POST /api/logout` → `{"ok": true}`

`User = {"user_id": str, "tenant_id": str, "roles": [str]}`

### 4.2 任务

**TaskSummary**（列表用）：

```json
{
  "task_id": "EXP-20261211-a1b2c3",
  "employee_id": "EMP-001",
  "tenant_id": "demo-company",
  "invoice_id": "INV-001",
  "amount": 800,
  "status": "waiting_approval",
  "policy_decision": "approval_required",
  "policy_reason": "…",
  "approval_status": "pending",
  "approver": null,
  "stop_reason": "",
  "record_id": null,
  "created_at": "2026-12-11T09:00:00+00:00",
  "updated_at": "2026-12-11T09:00:00+00:00"
}
```

`created_at` / `updated_at` 取 `task.audit` 第一条和最后一条的 `timestamp`；`policy_*`、`approval_*`、`record_id` 没有时为 `null`。

**TaskDetail** = `{"summary": TaskSummary, "task": TaskRun.model_dump(mode='json')}`

可见范围：employee 只看 `request.employee_id` 是自己的任务；manager 看本租户全部；admin 看全部。

| 方法和路径 | 角色 | 说明 |
|---|---|---|
| `GET /api/invoices` | employee | 模拟数据发票列表 `[{"invoice_id","amount"}]`，供表单下拉框用 |
| `POST /api/tasks` | employee | 请求 `{"invoice_id": str, "amount": int>0, "request_id"?: str}`。不传 `request_id` 时服务端生成 `EXP-YYYYMMDD-<6位hex>`。内部调用 `AgentOSSystem.run('expense', request=…)`，使用默认 `Options()`。返回 201 + `TaskDetail`。相同 `request_id` 且内容相同时返回原任务（幂等） |
| `GET /api/tasks?status=<可选>` | 已登录 | 可见范围内的 `[TaskSummary]`，按 `updated_at` 倒序 |
| `GET /api/tasks/{task_id}` | 已登录 | `TaskDetail` |
| `GET /api/tasks/{task_id}/trace` | 已登录 | `{"task_id","trace":[TraceSpan],"audit":[AuditEvent],"checkpoints":[Checkpoint]}` |
| `GET /api/approvals/pending` | manager | 本租户 `waiting_approval` 的 `[TaskSummary]`，按 `created_at` 正序 |
| `POST /api/tasks/{task_id}/approve` | manager | 请求 `{"decision": "approved"\|"rejected"}`。审批人取自令牌。调用 `runtime.approve`。返回 `TaskDetail` |

### 4.3 只读 Agent

| 方法和路径 | 角色 | 说明 |
|---|---|---|
| `GET /api/documents?query=<文本>` | employee | `system.run('document', employee=<me>, tenant=<my tenant>, query=…)` → `ScenarioResult` JSON |
| `GET /api/analytics/budget` | employee | `system.run('analytics', employee=<me>, tenant=<my tenant>)` → `ScenarioResult` JSON |

### 4.4 意图路由

`POST /api/intent`（employee）请求 `{"text": str(1..500)}` → **IntentResult**：

```json
{
  "intent": "expense",
  "params": {"invoice_id": "INV-001", "amount": 800},
  "missing": [],
  "query": null,
  "mode": "rule",
  "message": "识别为报销申请，请确认表单后提交。"
}
```

- `intent` ∈ `expense | document | analytics | unknown`
- `params` 只可能有 `invoice_id`（str）和 `amount`（int）；识别不出的键不出现
- `missing`：`intent == "expense"` 时缺少的字段名列表（`invoice_id`、`amount`），其他意图为 `[]`
- `query`：`intent == "document"` 时的检索文本，否则 `null`
- `mode`：实际使用的模式，`rule` 或 `llm`
- `message`：给用户看的一句中文说明
- **永远不包含员工编号、租户等身份字段**，即使文本里出现"帮 EMP-002 报销"
- 这个接口只做解析，**不创建任务**

`agentos/intent.py` 对外接口（由 `api.py` 直接调用）：

```python
class IntentResult(Model): ...            # 字段如上，继承 agentos.domain.Model
class IntentError(RuntimeError): ...      # LLM 模式失败时抛出
def parse_intent(text: str, mode: str | None = None) -> IntentResult
```

`mode=None` 时读环境变量 `AGENTOS_INTENT_MODE`（默认 `rule`）。API 把 `IntentError` 映射为 502，
把 `ValueError`（未知 mode、空文本）映射为 422。

### 4.5 管理台（admin，全部只读，除手动触发 Worker）

| 方法和路径 | 说明 |
|---|---|
| `GET /api/admin/registry` | `{"agents":[AgentDefinition],"tools":[ToolContract],"scenarios":[str]}` |
| `GET /api/admin/stats` | `{"total_tasks": int, "tasks_by_status": {status: int}, "total_orders": int, "written_amount": int, "estimated_model_cost": float, "budget": <data_engine.budget_metric 对 demo-company 的结果>}` |
| `GET /api/admin/worker` | `{"enabled": bool, "interval": number, "last_run": iso字符串或null, "processed": int, "last_error": str或null}` |
| `POST /api/admin/worker/run-once` | 立即处理所有 `queued` 任务，返回 `{"results":[{"task_id","outcome"}]}`，`outcome` ∈ `written \| replayed \| denied \| error:<类型>` |

管理员通过 `GET /api/tasks` 和 `GET /api/tasks/{id}/trace` 查看全部任务和轨迹。

### 4.6 后台 Worker（`agentos/worker.py`）

- `run_once(path, registry) -> list[dict]`：列出 `queued` 任务，逐个调用 `runtime.work(path, task_id, registry)`。
  单个任务出错不影响其他任务。`work` 返回 `None` 记为 `denied`；返回结果的 `created` 为 True 记 `written`，False 记 `replayed`。
- 后台线程在 FastAPI lifespan 里启动和停止（daemon 线程 + `threading.Event`），间隔为 `worker_interval` 秒。
- `store.list_tasks(path, status=None) -> list[TaskRun]`：在 `connect()` 里读全部任务并用 Python 过滤（数据量小）。

## 5. 前端公共约定

页面结构固定为：

```html
<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>审批中心 · Governed Agent</title>
  <link rel="stylesheet" href="common.css">
</head>
<body>
  <header id="nav"></header>
  <main class="page"> … </main>
  <script src="common.js"></script>
  <script src="approvals.js"></script>
</body>
</html>
```

### 5.1 `common.js` 提供的全局对象 `AgentOS`

| 函数 | 说明 |
|---|---|
| `AgentOS.requireLogin(roles?)` | 返回当前 `User`。未登录跳到 `index.html`；传了 `roles` 数组而用户一个都不具备时，跳到该用户自己的首页。返回 `null` 时页面应立即停止初始化 |
| `AgentOS.renderNav(active)` | 把顶部导航渲染进 `#nav`。`active` ∈ `workspace \| approvals \| admin` |
| `await AgentOS.api(method, path, body?)` | 调 `/api` + `path`，自动带令牌，返回解析后的 JSON。失败时抛 `Error`，`err.status` 是状态码，`err.message` 是 `detail`。401 会自动清会话并跳登录页 |
| `AgentOS.esc(value)` | HTML 转义。**所有来自接口的文本插进 innerHTML 前必须过这个函数** |
| `AgentOS.statusBadge(status)` | 返回任务状态徽标的 HTML 字符串（已带中文名） |
| `AgentOS.statusLabel(status)` | 状态的中文名 |
| `AgentOS.money(n)` | `800` → `¥800` |
| `AgentOS.time(iso)` | 本地时间短格式，空值返回 `—` |
| `AgentOS.toast(message, kind?)` | 右下角提示，`kind` ∈ `ok \| error \| info` |
| `AgentOS.user()` | 当前 `User` 或 `null` |

### 5.2 `common.css` 提供的类

布局：`.page`、`.page-head`（标题区，内含 `h1` 和 `.sub`）、`.grid-2`、`.stack`、`.row`、`.spacer`
容器：`.card`、`.card-head`、`.empty`（空状态）、`.notice`（`.notice.warn`、`.notice.error`）
表格：`table.table`，数字列加 `.num`
表单：`.field`（内含 `label` 和 `input/select/textarea`）、`.hint`、`.error-text`
按钮：`.btn`、`.btn.primary`、`.btn.danger`、`.btn.ghost`、`.btn.small`
徽标：`.badge` + `.badge.ok / .warn / .danger / .info / .muted`
其他：`.kv`（`dl` 键值对）、`.mono`、`.muted`、`.timeline`（`ol`，每个 `li` 一步）、`.tabs` + `.tab`（`.tab.active`）

颜色只用 `common.css` 里的 CSS 变量（`--bg`、`--surface`、`--text`、`--muted`、`--border`、`--accent`、
`--ok`、`--warn`、`--danger` 等），不要写死色值，这样深色模式自动生效。
页面自己的样式写在该页 HTML 的 `<style>` 里，尽量少。

### 5.3 界面文字

- 中文界面，写给不懂代码的企业员工看：说清楚发生了什么、下一步是什么。
- 状态统一用 `statusLabel` 的叫法：已创建、待审批、排队执行、已拒绝、需人工复核、已完成。
- 按钮写动作本身（"批准""拒绝""提交报销"），不写"确定"。
- 每个页面都要处理：加载中、空数据、接口报错三种情况。
- 页面底部不需要重复"演示"声明，导航栏里已经有。
