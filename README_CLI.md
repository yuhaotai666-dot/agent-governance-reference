# Enterprise AgentOS Final · 七天综合毕业项目

这是基于七天课程的**新编综合教学项目**，以财务报销为主线，增加制度查询、预算分析两个只读 Agent。参考原教材 `agentos-source-20260910.zip` 的 Domain、Registry、System、FastMCP、LiteLLM、LlamaIndex、OPA、Temporal 和 Backstage 接口设计，以及 Day 5 Mini 4.0 的持久化与评测设计；不是教材官方仓库的替代品。教材原项目：https://github.com/JiayuXu0/AgentOS-Lab 。本项目没有上传 GitHub。

## 1. 最短运行路径（不需要 API Key、Docker 或外部服务）

要求 Python 3.10+；实际验证 Python 3.13.5。解压 ZIP，在 VS Code 中打开 `Enterprise-AgentOS-Final` 文件夹，终端定位到包含 `requirements.txt` 的目录。

```bash
python -m venv .venv
```

Windows PowerShell: `.venv\Scripts\Activate.ps1`；macOS/Linux: `source .venv/bin/activate`。若不激活，请使用虚拟环境中的 Python 可执行文件。

```bash
python -m pip install -r requirements.txt
python -m pytest -q
python -m agentos.main release-check --samples 3
```

`release-check` 执行9种案例、每种3次、共27次，并生成能力目录。它验证本地教学行为，不是生产发布许可。`verification/` 中保存本次实际测试记录。

## 2. 一条完整报销链（每个命令都是独立进程）

使用新数据库；如果任务 EXP-001 已存在，请统一换 `--db data/practice2.sqlite3`，不要删除需要保留的任务数据。

```bash
python -m agentos.main submit --task EXP-001
python -m agentos.main work --task EXP-001
python -m agentos.main approve --task EXP-001
python -m agentos.main work --task EXP-001 --lose-response
python -m agentos.main work --task EXP-001
python -m agentos.main query --task EXP-001
python -m agentos.main trace --task EXP-001
python -m agentos.main evaluate --task EXP-001 --case response-lost
```

预期：waiting_approval → 未审批，无写回 → queued → 模拟提交成功但响应丢失（退出码2）→ 返回原 FIN-EXP-001，created=false，total_orders=1 → completed。原 patch 内容与摘要不变。attempts=1 统计成功提交的本地写入尝试，不统计幂等返回或回滚中的未提交计数。trace 只读数据库中的历史记录，**不重新运行场景**。审批人 MGR-001 仅是教学身份。

```bash
python -m agentos.main document
python -m agentos.main analytics
python -m agentos.main registry
python -m agentos.main catalog
```

制度查询返回 v2 引用；预算分析返回真实 SQLite SUM/COUNT，800元已写入后剩余1200元。catalog 生成 `catalog/catalog-info.yaml`（3个 Component、Group、System），可供 Backstage 导入；不包含实际门户网站。

其他实验使用新的任务 ID 或独立 DB：

```bash
python -m agentos.main submit --db data/low.sqlite3 --task LOW --invoice INV-002 --amount 300
python -m agentos.main work --db data/low.sqlite3 --task LOW
python -m agentos.main submit --db data/deny.sqlite3 --employee EMP-OTHER
python -m agentos.main submit --db data/stale.sqlite3 --stale
python -m agentos.main submit --db data/budget.sqlite3 --model-budget 0
python -m agentos.main benchmark --samples 3
```

合成规则：总预算2000元，单笔超过500元需经理批准；发票唯一性、预算累计扣减、原变更摘要绑定、并发写入事务均有测试。金额用整数人民币元，真实系统应使用精确的最小货币单位和币种。

## 3. 文件阅读顺序

| 文件 | 职责 |
|---|---|
| agentos/domain.py | Pydantic 业务对象 |
| agentos/registry.py | Agent、Tool、Scenario 注册 |
| agentos/control_plane.py | 工具委派、角色、租户检查 |
| agentos/connectors.py | 模拟发票与财务连接器 |
| agentos/data_engine.py | 参数化 SQL 指标 |
| agentos/knowledge.py | 文档权限、版本及检索 |
| agentos/model_gateway.py | 风险、密级、预算路由与模型意见 |
| agentos/policy.py | allow/deny/approval_required；OPA HTTP |
| agentos/runtime.py | prepare、submit、approve、work |
| agentos/store.py | SQLite 事务及任务快照 |
| agentos/observability.py | 实际耗时、TraceSpan、AuditEvent、Checkpoint |
| agentos/system.py | 三种场景的组合与调度 |
| agentos/evaluation.py | 场景预期、对象链检查 |
| agentos/benchmark.py | 重复运行案例并计算指标 |
| agentos/catalog.py | Backstage YAML 生成及本地检查 |
| agentos/main.py | CLI 统一入口 |
| agentos/mcp_client.py / mcp_server.py | 真实 SDK 1.x stdio 调用 |
| agentos/temporal_workflow.py / temporal_activities.py / temporal_cli.py | 真实 SDK Workflow、Activity、Signal、Worker |
| policies/expense.rego | OPA Rego 策略 |
| tests/test_agentos.py | 本地回归及可选 SDK smoke tests |

详见 [七天知识与源码阅读地图](LEARNING_MAP.md)。

## 4. 可选真实框架接入（按需安装，不建议一次启用全部）

以下适配代码是真实 API 调用，不是只打印快照。除 OTel Console 外，本次环境缺少相应 SDK 或服务器，**未进行端到端验证**。依赖为兼容版本范围，非全量锁定环境。优先安装单项。MCP 明确使用 1.x API（与教材一致），不能直接换 v2。任何已选择的适配器失败时不会偷偷回退成 mock；准备阶段失败保存 review_required，OPA 失败保存 deny。为了避免复用已完成任务，使用不同 DB/任务号。

### LangGraph：实际 StateGraph

```bash
python -m pip install "langgraph>=1,<2"
python -m agentos.main submit --db data/graph.sqlite3 --graph langgraph
```

编译并执行与普通 Python 模式相同的五个节点。图只执行准备阶段，持久化边界在图外 SQLite。没有配置 LangGraph Checkpointer。后续审批和 work 命令使用相同数据库。

### MCP：真实 stdio server/client

```bash
python -m pip install "mcp>=1,<2"
python -m agentos.main submit --db data/mcp.sqlite3 --tools mcp
```

Client 自动启动 `python -m agentos.mcp_server`，执行 initialize、list_tools、call_tool；仅查询合成发票。服务端不开放财务写回，不具备生产认证。同步调用入口，勿在已运行的 asyncio event loop 中直接调用。需要真实服务时应改为受认证的工具接入。

### LlamaIndex：真实关键词索引

```bash
python -m pip install "llama-index-core>=0.12,<1"
python -m agentos.main document --knowledge llamaindex
python -m agentos.main submit --db data/knowledge.sqlite3 --knowledge llamaindex
```

先过滤租户、角色和正式版本，再构建 `SimpleKeywordTableIndex` 并检索，MockLLM 不进行真实推理。非向量检索，无嵌入 API 调用；SDK 可能需要本地分词资源。真实向量 RAG 需额外配置向量嵌入及索引服务，未实现。

### LiteLLM：真实模型 SDK

```bash
python -m pip install "litellm>=1,<2"
```

在 shell 环境中设置 `AGENTOS_FAST_MODEL`、`AGENTOS_REVIEW_MODEL`（你批准使用的 provider/model ID）以及对应供应商 API Key（如 OPENAI_API_KEY）。不要把密钥提交 GitHub。模型费用另计，ChatGPT 订阅不等于 API 额度。代码仅发送合成布尔判断，不发送员工/发票 ID、真实金额或原文；confidential 禁止外部调用。模型输出仅为参考意见，不直接控制审批或写入。

```bash
python -m agentos.main submit --db data/model.sqlite3 --model litellm
```

`--model-budget` 是教学估算美元预算，不是实时账单或强制真实限额。配置 `config/litellm_proxy.yaml` 是另一个可选网关示例，默认 SDK 直连供应商，不会自动使用 Proxy。实际 Proxy 需单独安装相应 extra、设置服务端 master key 并配置 SDK 客户端地址及凭据。

### OPA：真实 Rego 策略

自行安装 OPA 1.x CLI，单独终端运行：

```bash
opa run --server --addr 127.0.0.1:8181 policies/expense.rego
```

另一个终端：

```bash
python -m agentos.main submit --db data/opa.sqlite3 --policy opa
python -m agentos.main approve --db data/opa.sqlite3
python -m agentos.main work --db data/opa.sqlite3
```

策略模式保存在任务中，恢复时仍使用 OPA，不会静默切回本地策略。外部决策与本地基线或版本不一致时拒绝。OPA 当前只计算业务规则，身份和工具委派仍由 Control Plane 检查。

### OpenTelemetry：真实 SDK（Console 已实测）

```bash
python -m pip install "opentelemetry-sdk>=1,<2" "opentelemetry-exporter-otlp-proto-http>=1,<2"
python -m agentos.main submit --db data/otel.sqlite3 --otel console
python -m agentos.main approve --db data/otel.sqlite3 --otel console
python -m agentos.main work --db data/otel.sqlite3 --otel console
```

真实 Span 输出 stderr；业务 JSON 输出 stdout。`--otel otlp` 向本地 `http://127.0.0.1:4318/v1/traces` 发送，先启动兼容 Collector（示例 `config/otel-collector.yaml`，debug exporter）或支持 OTLP HTTP 的 Jaeger。未启动实际 Collector/Jaeger。节点 Span 独立，跨进程通过任务业务记录关联；未实现分布式 trace context 传播。

### Temporal：真实长任务调度（本地开发服务）

```bash
python -m pip install "temporalio>=1,<2"
```

安装 Temporal CLI，在第一个终端 `temporal server start-dev`（仅开发环境）。第二个终端启动 `python -m agentos.temporal_cli worker`。第三个终端执行：

```bash
python -m agentos.temporal_cli start --task TEMP-001 --lose-response
python -m agentos.temporal_cli status --task TEMP-001
python -m agentos.temporal_cli approve --task TEMP-001
python -m agentos.temporal_cli result --task TEMP-001
```

等待 status 为 waiting_approval 后，可 Ctrl+C 停止 Worker，在第三个终端提交审批 Signal，再启动 Worker。服务保存 Workflow 历史，Signal 到达后继续 Activity；超时后的重试查原幂等结果。默认 DB 为 `data/temporal.sqlite3`，Worker 重启必须访问同一路径；可通过 `AGENTOS_DB` 指定。不要同时用本地 CLI 操作同一个 Temporal 任务。开发服务本身需要持久化配置才能跨服务进程重启；上述只演示 Worker 重启。真正的 Temporal 端到端运行、Worker 重启、Signal、SDK 重试尚未测试。Activity 重试耗尽时 Workflow 失败，未实现死信/自动补偿；需运维人工处理。SDK Signal 也不是审批身份认证。

### Backstage：能力目录

```bash
python -m agentos.main catalog --output catalog/catalog-info.yaml
```

Backstage 需要另行部署，在其 Software Catalog 中注册可访问的 YAML 文件 URL 或位置。该 YAML 由 Registry 真实生成，并通过本地解析和检查。未部署门户、未验证服务器导入。配置示例中 lifecycle=experimental。

## 5. 验证边界与生产差距

- 本地身份、发票、制度和财务系统是合成数据；CLI 没有真实认证，查询也没有生产访问控制。不得接入真实报销/支付数据直接运行。
- SQLite 模拟财务订单和任务状态处于同一个事务内。真实 ERP/财务系统需独立幂等协议、结果核对、可信审批凭证与补偿机制；SHA-256 只能检测摘要不一致，不能抵抗有权同时修改摘要和数据的攻击者。
- 注册中心默认每个进程重新构建；未部署中心化 Registry/IAM，不会自动跨进程同步管理员修改。运行时会实际检查当前 Registry，而非仅生成目录。
- 提交准备阶段记录在完成后持久化；并发提交同一任务可能重复进行只读准备/模型调用，最终只能保存一个任务。没有生产级任务租约、自动重试调度或全局预算预留。SQLite 查询也使用 BEGIN IMMEDIATE，单机教学而非高并发方案。
- 审批绑定了原 patch，写回前复核现有预算、发票、制度及授权。模型输出永不作为授权。外部读工具仍为合成发票。
- 本地测试验证业务行为，不代表生产安全。未部署真实 ERP、IAM、Backstage、OPA、Temporal、Jaeger、模型代理等。不包含完整 Web 控制台、向量数据库或 A2A 网络服务。
- 参考 API 文档： https://docs.langchain.com/oss/python/langgraph/overview ; https://docs.litellm.ai/ ; https://py.sdk.modelcontextprotocol.io/v1/ ; https://developers.llamaindex.ai/python/framework/ ; https://docs.temporal.io/develop/python ; https://www.openpolicyagent.org/docs/ ; https://opentelemetry.io/docs/languages/python/ ; https://backstage.io/docs/features/software-catalog/descriptor-format/ 。
