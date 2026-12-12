# 路线图 · Roadmap

这份路线图只列确实打算做的事，按先后分三段。它不是承诺的时间表。
想参与的话，带 `good first issue` 标签的 issue 是最好的起点，见 [CONTRIBUTING.md](CONTRIBUTING.md)。

This roadmap lists only what is actually planned, in three stages. It is not a schedule.
Issues labelled `good first issue` are the best place to start; see [CONTRIBUTING.md](CONTRIBUTING.md).

## 近期 · Now

让第一次接触的人更容易看懂、跑通。
Make the first run easier to understand.

- [ ] 公开的在线演示（Hugging Face Spaces），不用安装就能体验 · A public online demo
- [ ] 证据内容用人话显示，不再出现 `valid=True; amount=800` · Human-readable evidence in the UI
- [ ] 核心文档的英文版（架构设计、常见问题） · English versions of the architecture and common-problems docs
- [ ] 规则助手认识更多说法：不带单位的金额、中文数字 · Broader phrasing in the rule-based assistant
- [ ] 持续集成：每次提交自动跑测试 · CI that runs the tests on every push

## 接下来 · Next

把"可选接入"从"有代码"推进到"验证过"。
Move the optional integrations from "code exists" to "verified".

- [ ] 用真实模型端到端验证 LiteLLM 接入和大模型意图识别，并记录结果 · End-to-end verification with a real model
- [ ] 用真实服务验证 OPA、Temporal、MCP 接入，各配一份可复现的步骤 · Verified runs against real OPA, Temporal and MCP
- [ ] 网页上可以选择用 LangGraph 执行，并在轨迹里看出区别 · LangGraph execution selectable from the web UI
- [ ] 第二个带写入的业务场景（采购申请），检验公共底座是否真的通用 · A second write scenario (purchase requests)
- [ ] 制度查询和预算分析也留下轨迹，在管理台可见 · Traces for the two read-only scenarios

## 以后 · Later

向生产形态靠近的几步，每一步都会保持"能在本机跑起来"。
Steps toward a production shape, each still runnable on a laptop.

- [ ] 注册表持久化，Agent 和权限可以在线管理并留下变更记录 · A persistent registry with audited changes
- [ ] 签名的审批凭证，替代摘要比对 · Signed approval tokens instead of digest comparison
- [ ] 任务租约、重试调度和死信队列 · Task leases, retry scheduling and a dead-letter queue
- [ ] 登录令牌持久化，对接标准的 OAuth 登录 · Persistent sessions and standard OAuth login
- [ ] 支持 PostgreSQL · PostgreSQL support

## 不打算做 · Not planned

- 成为通用的 Agent 框架。这个项目演示的是控制层，流程编排交给现有框架。
  Becoming a general agent framework. This project demonstrates the control layer and leaves orchestration to existing frameworks.
- 对接真实的财务或支付系统。
  Integrating with a real finance or payment system.
