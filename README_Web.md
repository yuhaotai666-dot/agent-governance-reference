# Web 界面使用说明

在原有命令行项目上加的一层：FastAPI 接口、后台 Worker 和三个网页。
原有模块的行为没有改动，命令行照常可用。所有账号和业务数据仍是模拟数据，登录不是生产级认证。

## 启动

```bash
python -m venv .venv
source .venv/bin/activate            # Windows: .venv\Scripts\Activate.ps1
python -m pip install -r requirements-web.txt
python -m uvicorn agentos.api:app --port 8000
```

浏览器打开 http://127.0.0.1:8000/ 。数据保存在 `data/web.sqlite3`，想从头再来就换一个文件：
`AGENTOS_DB=data/web2.sqlite3 python -m uvicorn agentos.api:app --port 8000`

## 演示账号（密码都是 `agentos-demo`）

| 账号 | 角色 | 登录后进入 |
|---|---|---|
| EMP-001 | 员工 | 员工工作台 |
| MGR-001 | 部门经理 | 审批中心 |
| ADM-001 | 平台管理员 | 平台管理台 |
| EMP-OTHER | 其他公司员工 | 员工工作台（用来演示跨租户被拒绝） |

## 走一遍完整流程

1. 用 **EMP-001** 登录。在助手框输入"帮我报销 INV-001 800元"，助手只会把表单填好，不会替你提交。
2. 确认表单后点"提交报销"。800 元超过 500 元限额，状态变为**待审批**。
3. 退出，用 **MGR-001** 登录。在审批中心查看证据和策略原因，点"批准"。状态变为**排队执行**。
4. 后台 Worker 约 2 秒内写入财务记录，状态变为**已完成**，记录号形如 `FIN-EXP-…`。
5. 用 **ADM-001** 登录，在管理台查看这条任务的轨迹、审计记录和各步骤耗时。

可以再试的情况：

- 报销 INV-002 / 300 元：不超过限额，不需要审批，直接排队执行。
- 同一张发票再报一次：被拒绝，原因是发票已经报销过。
- 用 EMP-OTHER 提交：被拒绝，原因是租户不匹配。
- 在助手框问"报销制度是怎么规定的？"或"预算还剩多少？"。

## 新增文件

| 文件 | 作用 |
|---|---|
| `docs/WEB_CONTRACT.md` | 接口和前端的完整约定，想看每个接口的细节读这个 |
| `agentos/api.py` | 全部 HTTP 接口 |
| `agentos/auth.py` | 演示登录和令牌 |
| `agentos/worker.py` | 后台 Worker：自动执行已批准的任务 |
| `agentos/intent.py` | 意图路由：把一句话变成结构化的表单内容 |
| `agentos/store.py` | 只新增了 `list_tasks` |
| `web/index.html` | 登录页 |
| `web/workspace.html`、`workspace.js` | 员工工作台 |
| `web/approvals.html`、`approvals.js` | 审批中心 |
| `web/admin.html`、`admin.js` | 平台管理台（只读） |
| `web/common.js`、`common.css` | 三个页面共用的脚本和样式 |
| `tests/test_api.py`、`tests/test_intent.py` | 新增测试 |

前端是纯 HTML 和原生 JavaScript，不需要 Node 或打包。

界面支持中文和英文。默认跟随浏览器语言，右上角的按钮可以切换，也可以在网址后面加 `?lang=en` 或 `?lang=zh`。
界面文字写在代码里：JavaScript 用 `AgentOS.t('中文', 'English')`，HTML 用 `data-en` 属性。

## 设计要点

- **身份只来自登录。** 接口不接受请求里的员工编号或审批人，带了会返回 422。
- **助手不会替人做决定。** 意图路由只解析文字、预填表单；提交和审批都要人点按钮。
- **审批不等于写入。** 批准后任务进入排队，由 Worker 重新核对发票、预算、制度和审批绑定后才写入。
  所以会出现"经理批准了，但写入前复核没通过"的情况，页面会显示原因。
- **管理台只读。** Agent 和工具的注册表写在代码里，不能在线修改。

## 已知限制

- 意图路由默认用规则（正则），认不出没有单位的金额（"INV-001 800"）、中文数字（"八百元"）、
  不含"报销/发票"字样的说法（"打车费能报吗"）；一句话里有两个需求时只处理一个。
- 大模型模式（`AGENTOS_INTENT_MODE=llm`，需要 litellm 和 `AGENTOS_INTENT_MODEL`）没有用真实模型验证过，
  测试里用的是假的模型返回。开启后会把员工输入的原话发给模型供应商，默认关闭。
- 令牌存在内存里，服务重启后需要重新登录。密码是写在代码里的演示密码。
- 没有文件上传；发票仍是 `connectors.py` 里的固定数据。
- SQLite 单机运行，不适合多人同时大量使用。
- 没有 HTTPS，也没有防暴力破解登录。不要接入真实报销数据。

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `AGENTOS_DB` | `data/web.sqlite3` | 数据库文件 |
| `AGENTOS_WORKER_INTERVAL` | `2` | Worker 轮询间隔（秒），`0` 表示关闭，只能在管理台手动触发 |
| `AGENTOS_INTENT_MODE` | `rule` | 意图识别方式：`rule` 或 `llm` |
| `AGENTOS_DEMO_RESET_MINUTES` | `0` | 大于 0 时每隔这么多分钟清空任务和财务记录，只用于公开的在线演示 |
