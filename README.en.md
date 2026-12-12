# Enterprise AgentOS · A Teaching Project for Enterprise Agent Systems

[简体中文](README.md) | **English**

A fully runnable teaching project that uses one small task, expense reimbursement, to show how an AI agent system
should be built inside a company: **who may do what, on what grounds, who approves it, and how it is traced afterwards**.

This is not a chatbot. When a chatbot gets something wrong, the result is a wrong sentence. When an enterprise agent
gets something wrong, the result is a wrong ledger entry. So the focus here is not on how clever the model is, but on
everything around the model: permissions, evidence, policy, approval, idempotent writes and audit.

> All accounts, invoices, policies and finance records are simulated, and the login is demo-grade.
> **Do not connect real business data.**

> The user interface and the in-depth documents are written in Chinese. This page is the English overview.

![Employee workspace](docs/images/workspace.png)

## What it does

| Role | Page | What they can do |
|---|---|---|
| Employee | Workspace | Submit a claim with one sentence or a form, look up the expense policy, check the department budget |
| Manager | Approval Center | Review the evidence and the policy reason, then approve or reject claims over 500 yuan |
| Platform admin | Control Panel | Inspect every task, its execution trace and audit log, and which agent may call which tool |

An 800-yuan claim goes through these steps:

1. The employee submits it, and the system checks identity and permissions.
2. The agent collects evidence: is the invoice valid, how much budget is left, what does the current policy say.
3. The system drafts a change request (a `BusinessPatch`) and computes a fingerprint of its content.
4. Policy decides: 500 yuan or less is allowed automatically; more than 500 yuan needs a manager.
5. The manager approves. The approval is bound to the fingerprint of that exact content.
6. A background worker re-checks everything, then writes the finance record inside one transaction.
7. Every step leaves a trace and an audit record that the admin can inspect at any time.

| Approval Center | Control Panel |
|---|---|
| ![Approval Center](docs/images/approvals.png) | ![Control Panel](docs/images/admin.png) |

## Quick start

You need Python 3.10 or later. No API key, Docker or external service is required.

```bash
git clone https://github.com/yuhaotai666-dot/enterprise-agentos-final.git
cd enterprise-agentos-final
python -m venv .venv
source .venv/bin/activate            # Windows: .venv\Scripts\Activate.ps1
python -m pip install -r requirements-web.txt
python -m uvicorn agentos.api:app --port 8000
```

Open http://127.0.0.1:8000/ and click a role on the login page to sign in (every demo password is `agentos-demo`).

A good first run:

1. Choose 员工 (Employee). Type `帮我报销 INV-001 800元` into the assistant box, check the form it fills in,
   then press 提交报销 (Submit). The status becomes **待审批** (waiting for approval).
2. Sign out and choose 部门经理 (Manager). Review the evidence and press 批准 (Approve).
   The status becomes **排队执行** (queued).
3. About two seconds later the background worker writes the finance record and the status becomes **已完成** (completed).
4. Sign out and choose 平台管理员 (Platform admin). Open the task on the 任务 (Tasks) tab to see the latency of
   each step and the audit log.

For command-line use only, see [README_CLI.md](README_CLI.md).

Run the tests:

```bash
python -m pytest -q
```

The current result is 158 passed and 5 skipped. The skipped tests cover optional SDKs (LangGraph, MCP, LlamaIndex,
Temporal) and are skipped automatically when those packages are not installed.

## Documentation

The documents below are in Chinese.

| Document | What it covers | Who it is for |
|---|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | **How to design an enterprise architecture**: layering, nine key design decisions, the full journey of one request, how to add a new business scenario | Readers who want to know why it is designed this way |
| [docs/COMMON_PROBLEMS.md](docs/COMMON_PROBLEMS.md) | **How to solve common problems**: duplicate writes, bypassed approvals, identity spoofing, model hallucination and 12 more, each reproducible in this project | Readers who want to know what goes wrong and how to prevent it |
| [LEARNING_MAP.md](LEARNING_MAP.md) | How the seven-day course maps to the source code, with suggested exercises | Learners following the course |
| [README_Web.md](README_Web.md) | Using the web interface, demo accounts, known limitations | Anyone running the web pages |
| [README_CLI.md](README_CLI.md) | Command-line usage, and how to plug in LangGraph, MCP, OPA, Temporal and other optional frameworks | Anyone using the CLI or real frameworks |
| [docs/WEB_CONTRACT.md](docs/WEB_CONTRACT.md) | Request, response and error codes of every HTTP endpoint | Anyone changing the API or the frontend |

## Project layout

```text
agentos/                  Backend
├── domain.py             Data contracts: the shape and validation rules of every business object
├── registry.py           Registry: which agents and tools exist, and who may call what
├── control_plane.py      Control plane: identity directory and authorization checks
├── policy.py             Policy: allow, deny, or require approval
├── runtime.py            Runtime: prepare → submit → approve → work, the main business flow
├── store.py              Persistence: SQLite task snapshots and finance records
├── connectors.py         Connectors: read invoices, write finance records (simulated)
├── knowledge.py          Knowledge base: policy retrieval with permissions and versions
├── data_engine.py        Data engine: controlled SQL for budget figures
├── model_gateway.py      Model gateway: routes by risk, sensitivity and budget; the model only advises
├── observability.py      Observability: latency, traces, audit events, checkpoints
├── evaluation.py         Evaluation: checks task results against business expectations
├── benchmark.py          Benchmark: runs each of the 9 cases several times
├── system.py             System: wires the three business scenarios together
├── main.py               Command-line entry point
├── api.py                HTTP API (FastAPI)
├── auth.py               Demo login and tokens
├── worker.py             Background worker: executes approved tasks automatically
└── intent.py             Intent router: turns one sentence into structured form content
web/                      Frontend: plain HTML and vanilla JavaScript, no Node required
tests/                    Tests
policies/expense.rego     The expense policy written for OPA
docs/                     Architecture guide, common problems, API contract
```

## The three business scenarios

| Scenario | Agent | Description |
|---|---|---|
| `expense` | expense-agent | The full flow: evidence, policy, approval, write-back, trace, persistence |
| `document` | document-agent | Read-only: checks permissions, then retrieves the current policy and returns citations |
| `analytics` | analytics-agent | Read-only: checks permissions, then reports budget usage |

The last two are deliberately thin. They show what it looks like when several agents share one registry,
one permission model and one data store.

## Core design principles

> **The model advises, policy decides, a human authorizes, and code performs the side effect.**

| Principle | In one sentence |
|---|---|
| The model never decides | Model output is advice only and never triggers a side effect directly |
| Propose, then execute | The agent produces a change request; controlled code carries it out |
| Least privilege | An agent's rights never exceed what it was granted, nor what the user personally holds |
| Fail closed | When a dependency fails or a result looks wrong, deny; never fall back to mock data silently |
| Re-check before executing | Past decisions are not trusted; everything is verified again right before the write |
| Each thing happens once | An idempotency key plus unique constraints make retries safe |
| Everything is traceable | Every step has a trace span, an audit event and a checkpoint |
| Evaluate against expectations | A request that should be denied and is denied counts as a correct result |

Each principle is explained with code in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## No large language model is used by default

This is easy to misread, so it is stated separately:

- A default run **calls no language model**. The model-analysis step returns a fixed sentence, and the web assistant
  uses regular-expression rules.
- A default run **does not use LangGraph**. The flow is an ordinary Python loop; LangGraph is an optional execution mode.
- Real adapter code exists for LiteLLM, LangGraph, MCP, LlamaIndex, OPA, OpenTelemetry and Temporal. Install what you
  need and enable it with a switch, as described in [README_CLI.md](README_CLI.md). Apart from OpenTelemetry's console
  exporter, none of these adapters has been verified end to end against a real service.

This is intentional: the governance foundation around the model is taught first, and the model is a replaceable part.

## What is missing for production

This is a teaching project. None of the following is implemented:

- Real authentication (accounts are hard-coded for the demo), HTTPS, brute-force protection.
- Integration with a real ERP, finance or OA system (it is one table in SQLite).
- High concurrency (single-node SQLite, where reads also take the write lock).
- Task leases, automatic retry scheduling, a dead-letter queue.
- Online management of agents and permissions (the registry lives in code).
- File upload and invoice recognition.

A fuller comparison table is at the end of [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Origin

This project is a capstone exercise for the seven-day course *Building an Enterprise AgentOS from Scratch*
(《从零搭建企业级 AgentOS》). It follows the interface design of the textbook's companion code,
[AgentOS-Lab](https://github.com/JiayuXu0/AgentOS-Lab), but the code was written anew and is not a replacement for
the official textbook repository. The web interface, HTTP API, background worker and intent router were added on top
of the course project.
