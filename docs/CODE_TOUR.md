# 源码导读

## 先理解整体结构

```
main.py (CLI)
  └── AgentOSSystem / Registry
        ├── expense → runtime.prepare → 持久化等待 → approve → work
        ├── document → Control Plane → Knowledge Engine → Artifact
        └── analytics → Control Plane → SQL → Artifact
                    │
                    ├── Domain / Policy / Connectors
                    ├── SQLite + Audit + Trace + Evaluation
                    └── Catalog / Benchmark / Release Check
```

不要从第一行 import 开始逐个文件阅读。先执行一次 submit、approve、work，拿到真实 JSON，再回头看产生对象的函数。


## 从业务需求推导代码

用户：报销800元。
1. ExpenseRequest 校验员工、发票与整数金额。
2. main.py → AgentOSSystem.run('expense') → Registry.run → runtime.submit。
3. prepare 创建 TaskRun；authorize_reads 先检查员工身份/租户及三项读取工具。
4. collect_evidence 读取发票、预算 SQL、制度正式版本，生成 EvidenceRef。
5. analyze_evidence 选择模型并形成参考意见；无权改变金额。
6. draft_business_patch 生成候选变更及稳定幂等键、摘要。
7. policy_check 检查写入工具授权与策略，生成 PolicyDecision；800元进入 waiting_approval。
8. store.save 保存完整 TaskRun JSON，程序退出。
9. approve 从原数据恢复对象；检查审批人角色及摘要；转 queued。
10. work 恢复原 BusinessPatch；重新检查授权、发票、预算、正式知识版本、审批绑定；在同一事务中新增模拟财务记录并完成任务。
11. 重复 work 查原幂等记录，返回 created=False，不增加订单。
12. trace 读取持久化历史；evaluate 依据案例预期检查任务、订单、尝试次数、Trace、Audit、内容及审批绑定。

## 最值得掌握的五个函数

- `runtime.prepare()`：将公共能力按节点组织成工作流。
- `runtime.submit()`：将候选业务对象保存在持久化边界。
- `runtime.approve()`：人工审批只是状态转换，不是业务写回。
- `runtime.work()`：恢复原变更并复核执行条件，可靠地执行副作用。
- `system.run()`：用 Registry 调度不同业务场景。

## 自己修改代码（从易到难）

1. 新增一张500元发票（connectors.py），验证500元不需审批。
2. 在 knowledge.py 中加入新的正式文档版本，验证旧版本不再返回。
3. 从 expense-agent 移除 expense.write 工具，验证不能写回。
4. 为新业务设计 Pydantic 对象和独立 runner，注册到 AgentOSSystem；不要复制公共模块。
5. 安装真实 LangGraph 后复跑 tests/test_agentos.py；逐项集成 MCP、OPA、Temporal 等。
