# Enterprise AgentOS · 企业级 Agent 系统教学项目

**简体中文** | [English](README.en.md)

一个可以完整运行的教学项目，用"财务报销"这件小事，演示企业里的 AI Agent 系统应该怎么搭：
**谁能做什么、凭什么做、谁来批准、做了之后怎么查**。

它不是一个聊天机器人。聊天机器人说错话，后果是一句错话；企业里的 Agent 做错事，后果是一笔错账。
所以这个项目的重点不在"模型多聪明"，而在模型周围的那一圈东西：权限、证据、策略、审批、幂等写入和审计。

> 所有账号、发票、制度和财务记录都是模拟数据，登录是演示级的。**不要接入真实业务数据。**

![员工工作台](docs/images/workspace.png)

## 它能做什么

| 角色 | 页面 | 能做的事 |
|---|---|---|
| 员工 | 员工工作台 | 用一句话或表单提交报销，查报销制度，看部门预算 |
| 部门经理 | 审批中心 | 查看证据和策略原因，批准或拒绝超过 500 元的报销 |
| 平台管理员 | 平台管理台 | 查看全部任务、执行轨迹、审计记录、Agent 和工具的授权关系 |

一笔 800 元的报销会经过这些步骤：

1. 员工提交，系统核对身份和权限。
2. Agent 收集证据：发票是否有效、预算还剩多少、现行制度怎么规定。
3. 系统起草一份"变更单"（BusinessPatch），并给内容算一个指纹。
4. 策略判断：500 元及以下自动放行，超过 500 元需要经理审批。
5. 经理批准。批准绑定在这份内容的指纹上。
6. 后台 Worker 重新核对一遍，然后在一个事务里写入财务记录。
7. 每一步都留下轨迹和审计记录，管理员随时可查。

| 审批中心 | 平台管理台 |
|---|---|
| ![审批中心](docs/images/approvals.png) | ![平台管理台](docs/images/admin.png) |

## 快速开始

需要 Python 3.10 或更高版本，不需要 API Key、Docker 或任何外部服务。

```bash
git clone https://github.com/yuhaotai666-dot/enterprise-agentos-final.git
cd enterprise-agentos-final
python -m venv .venv
source .venv/bin/activate            # Windows: .venv\Scripts\Activate.ps1
python -m pip install -r requirements-web.txt
python -m uvicorn agentos.api:app --port 8000
```

浏览器打开 http://127.0.0.1:8000/ ，在登录页点一个角色直接进入（演示密码都是 `agentos-demo`）。

建议的第一次体验：

1. 选"员工"，在助手框输入 `帮我报销 INV-001 800元`，确认表单后点"提交报销"，状态变为**待审批**。
2. 退出，选"部门经理"，查看证据后点"批准"，状态变为**排队执行**。
3. 约 2 秒后后台 Worker 写入财务记录，状态变为**已完成**。
4. 退出，选"平台管理员"，在"任务"页点开这条任务，查看每一步的耗时和审计记录。

只想用命令行的话，见 [README_CLI.md](README_CLI.md)。

运行测试：

```bash
python -m pytest -q
```

当前结果是 158 项通过、5 项跳过。跳过的是 LangGraph、MCP、LlamaIndex、Temporal 等可选 SDK 的测试，没安装对应的包时会自动跳过。

## 文档导航

| 文档 | 内容 | 适合谁 |
|---|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | **企业级架构怎么设计**：分层、九个关键设计决定、一次请求的完整旅程、怎么加新业务 | 想理解"为什么这么设计"的人 |
| [docs/COMMON_PROBLEMS.md](docs/COMMON_PROBLEMS.md) | **常见问题怎么解决**：重复写入、审批被绕过、身份冒充、模型幻觉等 16 个问题，每个都能在本项目里复现 | 想知道"会出什么事、怎么防"的人 |
| [LEARNING_MAP.md](LEARNING_MAP.md) | 七天课程和源码的对应关系、建议的动手练习 | 按课程进度学习的人 |
| [README_Web.md](README_Web.md) | Web 界面的使用说明、演示账号、已知限制 | 想跑网页的人 |
| [README_CLI.md](README_CLI.md) | 命令行用法，以及 LangGraph、MCP、OPA、Temporal 等可选框架的接入方法 | 想跑命令行或接真实框架的人 |
| [docs/WEB_CONTRACT.md](docs/WEB_CONTRACT.md) | 每个 HTTP 接口的请求、响应和错误码 | 想改接口或前端的人 |

## 项目结构

```text
agentos/                  后端
├── domain.py             数据契约：所有业务对象的形状和校验规则
├── registry.py           注册中心：有哪些 Agent、哪些工具、谁能调用谁
├── control_plane.py      控制平面：身份目录和授权检查
├── policy.py             策略：放行、拒绝，还是需要审批
├── runtime.py            运行时：准备 → 提交 → 审批 → 执行，整条业务主线
├── store.py              持久化：SQLite 任务快照和财务记录
├── connectors.py         连接器：读发票、写财务记录（模拟）
├── knowledge.py          知识库：带权限和版本的制度检索
├── data_engine.py        数据引擎：受控的预算统计 SQL
├── model_gateway.py      模型网关：按风险、密级、预算选模型，模型只给意见
├── observability.py      可观测：耗时、轨迹、审计、检查点
├── evaluation.py         评测：按业务预期检查任务结果
├── benchmark.py          基准：把 9 种案例各跑若干次
├── system.py             系统：把三个业务场景组装起来
├── main.py               命令行入口
├── api.py                HTTP 接口（FastAPI）
├── auth.py               演示登录和令牌
├── worker.py             后台 Worker：自动执行已批准的任务
└── intent.py             意图路由：把一句话变成结构化的表单内容
web/                      前端：纯 HTML 和原生 JavaScript，不需要 Node
tests/                    测试
policies/expense.rego     OPA 版本的报销策略
docs/                     架构教学、常见问题、接口约定
```

## 三个业务场景

| 场景 | Agent | 说明 |
|---|---|---|
| 报销 `expense` | expense-agent | 完整流程：证据、策略、审批、写入、轨迹、持久化 |
| 制度查询 `document` | document-agent | 只读：检查权限后检索现行制度，返回引用 |
| 预算分析 `analytics` | analytics-agent | 只读：检查权限后统计预算使用情况 |

后两个场景故意做得很薄，用来说明"多个 Agent 共用同一套注册中心、权限和数据"是什么样子。

## 核心设计原则

> **模型提建议，策略做判断，人来授权，代码执行副作用。**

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

每条原则对应的代码讲解见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 默认情况下没有用到大模型

这一点容易误解，所以单独说明：

- 默认运行**不调用任何大模型**。模型分析那一步返回的是一句固定文字；网页助手用的是正则规则。
- 默认**不使用 LangGraph**。流程是普通的 Python 循环；LangGraph 是可选的执行方式。
- 真实的 LiteLLM、LangGraph、MCP、LlamaIndex、OPA、OpenTelemetry、Temporal 适配代码都在，按需安装后用开关启用，方法见 [README_CLI.md](README_CLI.md)。除 OpenTelemetry 的控制台输出外，这些适配都没有对着真实服务做过端到端验证。

这样安排是有意的：先把模型周围的治理底座讲清楚，模型是可以替换的一环。

## 离生产环境还差什么

这是教学项目，下面这些都没有做：

- 真实的身份认证（现在是写在代码里的演示账号）、HTTPS、防暴力破解。
- 真实的 ERP、财务、OA 系统对接（现在是 SQLite 里的一张表）。
- 高并发支持（SQLite 单机，查询也加写锁）。
- 任务租约、自动重试调度、死信队列。
- Agent 和权限的在线管理（注册表写在代码里）。
- 文件上传、发票识别。

更完整的对照表见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 的最后一节。

## 来源说明

本项目是《从零搭建企业级 AgentOS》七天课程的综合练习，参考了教材配套源码
[AgentOS-Lab](https://github.com/JiayuXu0/AgentOS-Lab) 的接口设计，但代码是重新编写的，
不是教材官方仓库的替代品。Web 界面、HTTP 接口、后台 Worker 和意图路由是在课程项目基础上新增的。
