# Governed Agent

**简体中文** | [English](README.en.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-0d5c54.svg)](LICENSE)
![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-0d5c54.svg)

> **AI Agent 要改业务数据之前，需要先具备什么？**
> 这是一个能跑起来的参考实现：权限、证据、策略、人工审批、幂等写入和审计，用一笔报销从头到尾演示一遍。

![演示：员工提交、经理审批、管理员查看轨迹](docs/images/demo.gif)

聊天机器人说错话，后果是一句错话。企业里的 Agent 做错事，后果是一笔错账。
所以这个项目不关心"模型多聪明"，只关心模型周围的那一圈控制：
**谁能做什么、凭什么做、谁来批准、做了之后怎么查。**

> 所有账号、发票、制度和财务记录都是模拟数据，登录是演示级的。**不要接入真实业务数据。**

## 三分钟跑起来

**用 Docker（一条命令）：**

```bash
docker build -t governed-agent . && docker run --rm -p 8000:8000 governed-agent
```

**或者用 Python 3.10+：**

```bash
git clone https://github.com/yuhaotai666-dot/agent-governance-reference.git
cd agent-governance-reference
python -m venv .venv
source .venv/bin/activate            # Windows: .venv\Scripts\Activate.ps1
python -m pip install -r requirements-web.txt
python -m uvicorn agentos.api:app --port 8000
```

打开 http://127.0.0.1:8000/ ，在登录页点一个角色直接进入。不需要 API Key，也不需要任何外部服务。
界面支持中文和英文，右上角可以切换。

第一次体验建议这样走：

1. 选"员工"，在助手框输入 `帮我报销 INV-001 800元`，确认表单后点"提交报销"。状态变为**待审批**。
2. 退出，选"部门经理"，查看证据后点"批准"。状态变为**排队执行**。
3. 约 2 秒后后台 Worker 写入财务记录，状态变为**已完成**。
4. 退出，选"平台管理员"，在"任务"页点开这条任务，查看每一步的耗时和审计记录。

## 它演示了什么

一笔 800 元的报销会经过这些步骤：

1. 员工提交，系统核对身份和权限。
2. Agent 收集证据：发票是否有效、预算还剩多少、现行制度怎么规定。
3. 系统起草一份"变更单"（BusinessPatch），并给内容算一个指纹。
4. 策略判断：500 元及以下自动放行，超过 500 元需要经理审批。
5. 经理批准。批准绑定在这份内容的指纹上，内容变了批准就失效。
6. 后台 Worker 重新核对一遍，然后在一个事务里写入财务记录。
7. 每一步都留下轨迹和审计记录，管理员随时可查。

| 角色 | 页面 | 能做的事 |
|---|---|---|
| 员工 | 员工工作台 | 用一句话或表单提交报销，查报销制度，看部门预算 |
| 部门经理 | 审批中心 | 查看证据和策略原因，批准或拒绝超过 500 元的报销 |
| 平台管理员 | 平台管理台 | 查看全部任务、执行轨迹、审计记录、Agent 和工具的授权关系 |

| 审批中心 | 平台管理台 |
|---|---|
| ![审批中心](docs/images/approvals.png) | ![平台管理台](docs/images/admin.png) |

## 它能防住哪些事

每一条都可以在项目里亲手复现，步骤见 [docs/COMMON_PROBLEMS.md](docs/COMMON_PROBLEMS.md)。

| 会出的事 | 这里怎么防 |
|---|---|
| 网络超时后重试，同一笔钱写了两次 | 幂等键加数据库唯一约束，重试返回原记录 |
| 同一张发票报销两次 | 提交时查、执行前再查、数据库约束兜底 |
| 审批之后内容被改 | 审批绑定内容指纹，对不上就拒绝 |
| 请求里自己写"我是经理" | 身份只来自登录令牌，请求体多带字段直接拒绝 |
| Agent 的权限比用户还大 | Agent 授权、用户角色、租户，三个条件同时满足才放行 |
| 审批通过后预算被别人用掉 | 写入前重新核对发票、预算、制度和权限 |
| 模型编造发票号或金额 | 模型输出只预填表单，值必须能在原话里找到 |
| 策略服务挂了，系统悄悄放行 | 依赖失败时按拒绝处理，不回退到模拟数据 |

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

## 和 Agent 框架是什么关系

这个项目**不是一个 Agent 框架**，不和 LangGraph、CrewAI、Dify 这类工具竞争。
框架解决的是"怎么把模型、工具和流程串起来"；这个项目演示的是串起来之后、接触真实业务之前，还要补上的那一层控制。

所以它把这些工具当作可以插拔的零件，每个都有适配代码和开关：

| 零件 | 在这里负责什么 | 默认 | 可选接入 |
|---|---|---|---|
| 流程执行 | 按顺序跑准备阶段的五个步骤 | 普通 Python 循环 | LangGraph |
| 工具调用 | 读取发票 | 本地函数 | MCP |
| 知识检索 | 查现行制度 | 关键词匹配 | LlamaIndex |
| 模型 | 给出参考意见 | 离线，固定文字 | LiteLLM |
| 策略 | 放行、拒绝或需要审批 | 本地规则 | OPA |
| 可观测 | 每一步的耗时和成败 | 存在任务记录里 | OpenTelemetry |
| 长任务 | 等待审批后恢复执行 | SQLite 加后台线程 | Temporal |

接入方法见 [README_CLI.md](README_CLI.md)。除 OpenTelemetry 的控制台输出外，这些适配都没有对着真实服务做过端到端验证。

**默认运行不调用任何大模型，也不使用 LangGraph。** 模型分析那一步返回一句固定文字，网页助手用的是正则规则。
这是有意的安排：先把模型周围的控制讲清楚，模型是可以替换的一环。

## 文档

| 文档 | 内容 |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | **架构怎么设计**：分层、九个关键设计决定、一次请求的完整旅程、怎么加新业务 |
| [docs/COMMON_PROBLEMS.md](docs/COMMON_PROBLEMS.md) | **常见问题怎么解决**：16 个问题，每个都能在本项目里复现 |
| [docs/CODE_TOUR.md](docs/CODE_TOUR.md) | 源码导读：从一笔报销推导出每个函数，以及由易到难的改代码练习 |
| [README_Web.md](README_Web.md) | 网页界面的使用说明、演示账号、已知限制 |
| [README_CLI.md](README_CLI.md) | 命令行用法，以及 LangGraph、MCP、OPA、Temporal 等可选框架的接入方法 |
| [docs/WEB_CONTRACT.md](docs/WEB_CONTRACT.md) | 每个 HTTP 接口的请求、响应和错误码 |
| [deploy/huggingface/DEPLOY.md](deploy/huggingface/DEPLOY.md) | 怎么部署一个公开的在线演示 |
| [ROADMAP.md](ROADMAP.md) · [CONTRIBUTING.md](CONTRIBUTING.md) | 接下来要做什么，以及怎么参与 |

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
├── intent.py             意图路由：把一句话变成结构化的表单内容
└── demo.py               在线演示模式：定时清空数据
web/                      前端：纯 HTML 和原生 JavaScript，不需要 Node，支持中英文
tests/                    测试
policies/expense.rego     OPA 版本的报销策略
docs/                     架构设计、常见问题、源码导读、接口约定
deploy/                   在线演示的部署文件
scripts/                  小工具
```

三个业务场景共用同一套注册中心、权限和数据：

| 场景 | Agent | 说明 |
|---|---|---|
| 报销 `expense` | expense-agent | 完整流程：证据、策略、审批、写入、轨迹、持久化 |
| 制度查询 `document` | document-agent | 只读：检查权限后检索现行制度，返回引用 |
| 预算分析 `analytics` | analytics-agent | 只读：检查权限后统计预算使用情况 |

## 测试

```bash
python -m pytest -q                                  # 160 项通过，5 项跳过
python -m agentos.main release-check --samples 3     # 9 种业务案例各跑 3 次
```

跳过的 5 项是 LangGraph、MCP、LlamaIndex、Temporal 等可选 SDK 的测试，没安装对应的包时自动跳过。
评测按每种案例的业务预期来判断：一个应该被拒绝的请求，被拒绝才算通过。

## 离生产环境还差什么

这是参考实现，不是可以直接上线的系统。下面这些都没有做：

- 真实的身份认证（现在是写在代码里的演示账号）、HTTPS、防暴力破解。
- 真实的 ERP、财务、OA 系统对接（现在是 SQLite 里的一张表）。
- 高并发支持（SQLite 单机，查询也加写锁）。
- 任务租约、自动重试调度、死信队列。
- Agent 和权限的在线管理（注册表写在代码里）。
- 文件上传、发票识别。

逐项对照见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 的最后一节，计划见 [ROADMAP.md](ROADMAP.md)。

## 致谢

架构思路受《从零搭建企业级 AgentOS》（Jiayu Xu）及其配套代码
[AgentOS-Lab](https://github.com/JiayuXu0/AgentOS-Lab)（MIT 许可）的启发。本仓库的代码是独立编写的，没有复制该仓库的源码。

## 许可

[MIT](LICENSE)
