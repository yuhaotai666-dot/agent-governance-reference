# 参与贡献 · Contributing

欢迎提 issue 和 pull request。中文或英文都可以。
Issues and pull requests are welcome, in Chinese or English.

## 本地环境 · Setup

```bash
git clone https://github.com/yuhaotai666-dot/agent-governance-reference.git
cd agent-governance-reference
python -m venv .venv
source .venv/bin/activate            # Windows: .venv\Scripts\Activate.ps1
python -m pip install -r requirements-web.txt
python -m pytest -q                  # 应该全部通过 · should all pass
python -m uvicorn agentos.api:app --port 8000
```

前端是纯 HTML 和原生 JavaScript，改完刷新浏览器即可，不需要构建。
The frontend is plain HTML and vanilla JavaScript. Edit, refresh, done. There is no build step.

## 从哪里开始 · Where to start

- 带 `good first issue` 标签的 issue 范围小、说明完整。
  Issues labelled `good first issue` are small and fully described.
- 想先理解代码，读 [docs/CODE_TOUR.md](docs/CODE_TOUR.md) 和 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。
  To understand the code first, read the code tour and the architecture guide (both in Chinese).
- 大一点的改动请先开 issue 说明想法，免得白做。
  For larger changes, open an issue first to discuss the idea.

## 这个项目的几条规矩 · Ground rules

这些规矩是项目要演示的东西本身，所以改动不能破坏它们。
These rules are what the project exists to demonstrate, so changes must not break them.

1. **模型输出不能直接触发副作用。** 模型只给意见或预填表单，提交、审批和写入都由人或受控的代码完成。
   **Model output never triggers a side effect directly.**
2. **身份只来自登录令牌。** 接口的请求体里不接受员工编号、租户、审批人。
   **Identity comes only from the login token**, never from the request body.
3. **依赖失败时拒绝，不静默回退。** 不要加"连不上就用默认值"的逻辑。
   **Fail closed.** No silent fallback to defaults or mock data.
4. **写入必须幂等，并在写入前重新核对。**
   **Writes are idempotent and re-checked right before they happen.**
5. **不要改变已有业务模块的行为**，除非这正是 PR 的目的，并且有对应的测试。
   **Do not change the behaviour of existing business modules** unless that is the point of the PR and it is tested.

## 提交之前 · Before you open a pull request

- `python -m pytest -q` 全部通过。新行为要有测试；修 bug 要有能复现它的测试。
  All tests pass. New behaviour comes with tests; a bug fix comes with a test that reproduces the bug.
- `python -m agentos.main release-check --samples 1` 显示 `"local_gate": "pass"`。
- 改了界面的话，中文和英文两种语言都要检查，并在手机宽度（375px）下看一眼。
  For UI changes, check both languages and a phone-width viewport (375px).
- 界面文字用 `AgentOS.t('中文', 'English')`，两种语言都要写。
  UI strings go through `AgentOS.t('中文', 'English')`, with both languages filled in.
- 代码要好读：正常换行、清楚的命名，新逻辑配一句简短的注释。
  Keep code readable: normal line breaks, clear names, a short comment on new logic.
- PR 描述写清楚：改了什么、为什么、怎么验证的。
  The PR description says what changed, why, and how it was verified.

## 报告问题 · Reporting a bug

请写明：做了什么、期望什么、实际发生了什么，以及 Python 版本和操作系统。
管理台任务详情里的"原始 JSON"对排查很有帮助，可以一并贴上（数据都是模拟的）。

Say what you did, what you expected and what happened, plus your Python version and operating system.
The raw JSON from the task detail in the Control Panel helps a lot; the data is all simulated, so it is safe to paste.

## 安全问题 · Security

这个项目的登录是演示级的，不适合接入真实数据，这一点不算漏洞。
如果发现的是"控制被绕过"一类的问题（比如不经审批就能写入），请直接开 issue，这正是项目最想知道的。

The login is demo-grade by design and is not a vulnerability. If you find a way around a control
(for example, writing without approval), please open an issue. That is exactly what this project wants to hear about.
