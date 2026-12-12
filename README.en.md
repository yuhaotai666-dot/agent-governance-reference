# Governed Agent

[简体中文](README.md) | **English**

[![License: MIT](https://img.shields.io/badge/License-MIT-0d5c54.svg)](LICENSE)
![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-0d5c54.svg)

> **What does an AI agent need before it is allowed to change business data?**
> A runnable reference implementation: permissions, evidence, policy, human approval, idempotent writes and audit,
> shown end to end on one expense claim.

![Demo: an employee submits, a manager approves, an admin inspects the trace](docs/images/demo.gif)

When a chatbot gets something wrong, the result is a wrong sentence. When an enterprise agent gets something wrong,
the result is a wrong ledger entry. So this project is not about how clever the model is. It is about the controls
around the model: **who may do what, on what grounds, who approves it, and how it is traced afterwards.**

> All accounts, invoices, policies and finance records are simulated, and the login is demo-grade.
> **Do not connect real business data.**

> The demo recording above shows the Chinese interface. The app itself is bilingual; switch language in the top-right corner.
> The in-depth documents are written in Chinese.

## Run it in three minutes

**With Docker (one command):**

```bash
docker build -t governed-agent . && docker run --rm -p 8000:8000 governed-agent
```

**Or with Python 3.10+:**

```bash
git clone https://github.com/yuhaotai666-dot/agent-governance-reference.git
cd agent-governance-reference
python -m venv .venv
source .venv/bin/activate            # Windows: .venv\Scripts\Activate.ps1
python -m pip install -r requirements-web.txt
python -m uvicorn agentos.api:app --port 8000
```

Open http://127.0.0.1:8000/ and click a role on the sign-in page. No API key and no external service is needed.

A good first run:

1. Choose **Employee**. Type `reimburse invoice INV-001, 800 yuan` into the assistant box, check the form it fills in,
   then press **Submit claim**. The status becomes **Waiting for approval**.
2. Sign out and choose **Manager**. Review the evidence and press **Approve**. The status becomes **Queued**.
3. About two seconds later the background worker writes the finance record and the status becomes **Completed**.
4. Sign out and choose **Platform admin**. Open the task on the **Tasks** tab to see the latency of each step and the audit log.

## What it demonstrates

An 800-yuan claim goes through these steps:

1. The employee submits it, and the system checks identity and permissions.
2. The agent collects evidence: is the invoice valid, how much budget is left, what does the current policy say.
3. The system drafts a change request (a `BusinessPatch`) and computes a fingerprint of its content.
4. Policy decides: 500 yuan or less is allowed automatically; more than 500 yuan needs a manager.
5. The manager approves. The approval is bound to that fingerprint, so it stops counting if the content changes.
6. A background worker re-checks everything, then writes the finance record inside one transaction.
7. Every step leaves a trace and an audit record that the admin can inspect at any time.

| Role | Page | What they can do |
|---|---|---|
| Employee | Workspace | Submit a claim with one sentence or a form, look up the expense policy, check the department budget |
| Manager | Approvals | Review the evidence and the policy reason, then approve or reject claims over 500 yuan |
| Platform admin | Control Panel | Inspect every task, its execution trace and audit log, and which agent may call which tool |

| Approvals | Control Panel |
|---|---|
| ![Approvals](docs/images/approvals.png) | ![Control Panel](docs/images/admin.png) |

## What it guards against

Each of these can be reproduced by hand in this project; the steps are in [docs/COMMON_PROBLEMS.md](docs/COMMON_PROBLEMS.md).

| What goes wrong | How it is prevented here |
|---|---|
| A retry after a network timeout writes the same payment twice | An idempotency key plus a unique constraint; the retry returns the original record |
| The same invoice is claimed twice | Checked at submission, checked again before the write, and backed by a database constraint |
| The content is changed after approval | The approval is bound to a content fingerprint; a mismatch is denied |
| A request claims "I am the manager" | Identity comes only from the login token; extra fields in the request body are rejected |
| The agent has more rights than the user | Agent grant, user role and tenant must all hold at once |
| The budget is used up after approval | Invoice, budget, policy and permissions are re-checked right before the write |
| The model invents an invoice number or amount | Model output only pre-fills a form, and each value must appear in the user's own words |
| The policy service is down and the system quietly allows | A failed dependency means deny; nothing falls back to mock data |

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

## How it relates to agent frameworks

This project is **not an agent framework** and does not compete with tools such as LangGraph, CrewAI or Dify.
A framework answers "how do I wire a model, tools and a flow together". This project shows the layer of control
that still has to be added after that, before the result touches real business data.

So it treats those tools as replaceable parts. Each has adapter code and a switch:

| Part | What it does here | Default | Optional |
|---|---|---|---|
| Flow execution | Runs the five preparation steps in order | Plain Python loop | LangGraph |
| Tool calls | Reads the invoice | Local function | MCP |
| Knowledge retrieval | Finds the current policy | Keyword match | LlamaIndex |
| Model | Gives an advisory opinion | Offline, fixed sentence | LiteLLM |
| Policy | Allow, deny or require approval | Local rules | OPA |
| Observability | Latency and outcome of each step | Stored with the task | OpenTelemetry |
| Long-running tasks | Resumes after waiting for approval | SQLite plus a background thread | Temporal |

See [README_CLI.md](README_CLI.md) for how to enable each one. Apart from OpenTelemetry's console exporter, none of
these adapters has been verified end to end against a real service.

**A default run calls no language model and does not use LangGraph.** The model-analysis step returns a fixed sentence,
and the web assistant uses regular-expression rules. This is intentional: the controls around the model come first,
and the model is a replaceable part.

## Documentation

The documents below are in Chinese.

| Document | What it covers |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | **How the architecture is designed**: layering, nine key design decisions, the full journey of one request, how to add a new business scenario |
| [docs/COMMON_PROBLEMS.md](docs/COMMON_PROBLEMS.md) | **How common problems are solved**: 16 problems, each reproducible in this project |
| [docs/CODE_TOUR.md](docs/CODE_TOUR.md) | Code tour: every function derived from one expense claim, plus exercises from easy to hard |
| [README_Web.md](README_Web.md) | Using the web interface, demo accounts, known limitations |
| [README_CLI.md](README_CLI.md) | Command-line usage, and how to plug in LangGraph, MCP, OPA, Temporal and other optional frameworks |
| [docs/WEB_CONTRACT.md](docs/WEB_CONTRACT.md) | Request, response and error codes of every HTTP endpoint |
| [deploy/huggingface/DEPLOY.md](deploy/huggingface/DEPLOY.md) | How to deploy a public online demo |
| [ROADMAP.md](ROADMAP.md) · [CONTRIBUTING.md](CONTRIBUTING.md) | What comes next, and how to take part |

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
├── intent.py             Intent router: turns one sentence into structured form content
└── demo.py               Online demo mode: wipes the data on a timer
web/                      Frontend: plain HTML and vanilla JavaScript, no Node required, Chinese and English
tests/                    Tests
policies/expense.rego     The expense policy written for OPA
docs/                     Architecture, common problems, code tour, API contract
deploy/                   Files for deploying the online demo
scripts/                  Small utilities
```

The three business scenarios share one registry, one permission model and one data store:

| Scenario | Agent | Description |
|---|---|---|
| `expense` | expense-agent | The full flow: evidence, policy, approval, write-back, trace, persistence |
| `document` | document-agent | Read-only: checks permissions, then retrieves the current policy and returns citations |
| `analytics` | analytics-agent | Read-only: checks permissions, then reports budget usage |

## Tests

```bash
python -m pytest -q                                  # 160 passed, 5 skipped
python -m agentos.main release-check --samples 3     # each of the 9 business cases, 3 times
```

The 5 skipped tests cover optional SDKs (LangGraph, MCP, LlamaIndex, Temporal) and are skipped automatically when
those packages are not installed. Evaluation follows the business expectation of each case: a request that should be
denied only passes if it is denied.

## What is missing for production

This is a reference implementation, not a system you can put into production as is. None of the following is implemented:

- Real authentication (accounts are hard-coded for the demo), HTTPS, brute-force protection.
- Integration with a real ERP, finance or OA system (it is one table in SQLite).
- High concurrency (single-node SQLite, where reads also take the write lock).
- Task leases, automatic retry scheduling, a dead-letter queue.
- Online management of agents and permissions (the registry lives in code).
- File upload and invoice recognition.

An item-by-item comparison is at the end of [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); plans are in [ROADMAP.md](ROADMAP.md).

## Acknowledgements

The architecture is inspired by the book *Building an Enterprise AgentOS from Scratch* (《从零搭建企业级 AgentOS》)
by Jiayu Xu and its companion code [AgentOS-Lab](https://github.com/JiayuXu0/AgentOS-Lab) (MIT). The code in this
repository was written independently and does not copy source from that repository.

## License

[MIT](LICENSE)
