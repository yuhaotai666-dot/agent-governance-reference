"""Web API：把现有的报销/审批/写回流程包成 HTTP 接口，并托管 web/ 前端页面。

要点（详见 docs/WEB_CONTRACT.md）：
- 身份只来自登录令牌，请求体里不允许出现 employee_id、tenant_id、approver。
- 这里只"调用"现有模块（runtime、system、store），不改变它们的行为。
- 看不到的任务一律回 404，不泄露它是否存在。

启动：.venv/bin/python -m uvicorn agentos.api:app --port 8000
"""
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timezone
from pathlib import Path
import os
import secrets
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.staticfiles import StaticFiles
from pydantic import Field, ValidationError

from . import runtime
from .auth import TokenStore, bearer_token, check_password, current_user, require_role, user_for
from .connectors import INVOICES
from .data_engine import budget_metric
from .demo import DemoResetter
from .domain import ExpenseRequest, Model, Subject
from .store import connect, list_tasks, order_count, query
from .system import AgentOSSystem
from .worker import BackgroundWorker

WEB_DIR = Path(__file__).resolve().parent.parent / 'web'


# ---------- 请求体 ----------
# 都继承 domain.Model（extra='forbid'），多出任何字段都会 422。

class LoginBody(Model):
    user_id: str
    password: str


class SubmitBody(Model):
    invoice_id: str = Field(min_length=1)
    amount: int = Field(strict=True, gt=0)
    request_id: str | None = Field(default=None, min_length=1, max_length=80, pattern=r'^[A-Za-z0-9_-]+$')


class ApproveBody(Model):
    decision: Literal['approved', 'rejected']


class IntentBody(Model):
    text: str = Field(min_length=1, max_length=500)


# ---------- 小工具 ----------

@contextmanager
def runtime_errors():
    """把 runtime 抛出的异常翻译成契约规定的 HTTP 状态码。

    PermissionError -> 403；ValueError('task not found') -> 404；其他 ValueError -> 409。
    """
    try:
        yield
    except PermissionError as exc:
        raise HTTPException(status_code=403, detail=str(exc))
    except ValidationError as exc:
        # pydantic 的 ValidationError 也是 ValueError 的子类，要先单独处理
        raise HTTPException(status_code=422, detail=str(exc))
    except ValueError as exc:
        if str(exc) == 'task not found':
            raise HTTPException(status_code=404, detail='task not found')
        raise HTTPException(status_code=409, detail=str(exc))


def can_see(user, task):
    """可见范围：员工只看自己的；经理看本租户的；管理员看全部。"""
    if 'admin' in user.roles:
        return True
    if 'manager' in user.roles and task.request.tenant_id == user.tenant_id:
        return True
    if 'employee' in user.roles and task.request.employee_id == user.user_id:
        return True
    return False


def summarize(task):
    """TaskRun -> TaskSummary（列表页用的扁平字典）。"""
    created_at = task.audit[0].timestamp if task.audit else None
    updated_at = task.audit[-1].timestamp if task.audit else None
    return {
        'task_id': task.task_id,
        'employee_id': task.request.employee_id,
        'tenant_id': task.request.tenant_id,
        'invoice_id': task.request.invoice_id,
        'amount': task.request.amount,
        'status': task.status,
        'policy_decision': task.policy.decision if task.policy else None,
        'policy_reason': task.policy.reason if task.policy else None,
        'approval_status': task.approval.status if task.approval else None,
        'approver': task.approval.approver if task.approval else None,
        'stop_reason': task.stop_reason,
        'record_id': task.writeback.record_id if task.writeback else None,
        'created_at': created_at,
        'updated_at': updated_at,
    }


def detail(task):
    """TaskRun -> TaskDetail：摘要 + 完整任务快照。"""
    return {'summary': summarize(task), 'task': task.model_dump(mode='json')}


def new_request_id():
    """生成 EXP-YYYYMMDD-<6位hex> 形式的请求编号。"""
    today = datetime.now(timezone.utc).strftime('%Y%m%d')
    return 'EXP-' + today + '-' + secrets.token_hex(3)


# ---------- 应用 ----------

def create_app(db_path=None, worker_interval=None, demo_reset_minutes=None):
    """创建 FastAPI 应用。

    db_path 默认读环境变量 AGENTOS_DB（再默认 data/web.sqlite3）；
    worker_interval 默认读 AGENTOS_WORKER_INTERVAL（再默认 2 秒），0 表示不启动后台 Worker。
    demo_reset_minutes 默认读 AGENTOS_DEMO_RESET_MINUTES（再默认 0），大于 0 时定时清空演示数据，
    只用于公开的在线 Demo。
    每个应用实例只有一个 AgentOSSystem / Registry，接口和 Worker 共用。
    """
    if db_path is None:
        db_path = os.environ.get('AGENTOS_DB', 'data/web.sqlite3')
    if worker_interval is None:
        worker_interval = float(os.environ.get('AGENTOS_WORKER_INTERVAL', '2'))
    if demo_reset_minutes is None:
        demo_reset_minutes = float(os.environ.get('AGENTOS_DEMO_RESET_MINUTES', '0'))

    system = AgentOSSystem(db_path)
    worker = BackgroundWorker(db_path, system.registry, worker_interval)
    resetter = DemoResetter(db_path, demo_reset_minutes)

    @asynccontextmanager
    async def lifespan(app):
        # 服务启动时开后台线程，关闭时停掉
        worker.start()
        resetter.start()
        try:
            yield
        finally:
            resetter.stop()
            worker.stop()

    app = FastAPI(title='Enterprise AgentOS Web', lifespan=lifespan)
    app.state.system = system
    app.state.worker = worker
    app.state.resetter = resetter
    app.state.tokens = TokenStore()

    def load_visible(user, task_id):
        """读任务；不存在或当前用户无权看到时都回 404。"""
        with runtime_errors():
            task = query(db_path, task_id)
        if not can_see(user, task):
            raise HTTPException(status_code=404, detail='task not found')
        return task

    # ----- 演示模式 -----

    @app.get('/api/demo')
    def demo_status():
        """不需要登录。告诉登录页：演示数据是否会定时清空、多久清一次。"""
        return resetter.status()

    # ----- 4.1 会话 -----

    @app.post('/api/login')
    def login(body: LoginBody, request: Request):
        """用演示账号登录，返回令牌和用户信息。账号或密码错误时 401。"""
        if not check_password(body.user_id, body.password):
            raise HTTPException(status_code=401, detail='invalid user ID or password')
        user = user_for(body.user_id)
        token = request.app.state.tokens.issue(user)
        return {'token': token, 'user': user.model_dump()}

    @app.get('/api/me')
    def me(user: Subject = Depends(current_user)):
        """返回当前登录用户。"""
        return user.model_dump()

    @app.post('/api/logout')
    def logout(request: Request, token: str = Depends(bearer_token), user: Subject = Depends(current_user)):
        """退出登录：让当前令牌失效。"""
        request.app.state.tokens.revoke(token)
        return {'ok': True}

    # ----- 4.2 任务 -----

    @app.get('/api/invoices')
    def invoices(user: Subject = Depends(require_role('employee'))):
        """模拟的发票列表，给报销表单的下拉框用。"""
        return [{'invoice_id': invoice_id, 'amount': amount} for invoice_id, amount in INVOICES.items()]

    @app.post('/api/tasks', status_code=201)
    def submit_task(body: SubmitBody, user: Subject = Depends(require_role('employee'))):
        """员工提交报销。员工编号和租户取自令牌，不信任请求体。

        相同 request_id 且内容相同会直接返回原任务（幂等）；内容不同则 409。
        """
        request = ExpenseRequest(
            request_id=body.request_id or new_request_id(),
            employee_id=user.user_id,
            tenant_id=user.tenant_id,
            invoice_id=body.invoice_id,
            amount=body.amount,
        )
        with runtime_errors():
            result = system.run('expense', request=request)
        return detail(result.task)

    @app.get('/api/tasks')
    def tasks(status: str | None = None, user: Subject = Depends(current_user)):
        """当前用户能看到的任务列表，最近更新的在前。"""
        visible = [task for task in list_tasks(db_path, status) if can_see(user, task)]
        summaries = [summarize(task) for task in visible]
        summaries.sort(key=lambda s: s['updated_at'] or '', reverse=True)
        return summaries

    @app.get('/api/tasks/{task_id}')
    def task_detail(task_id: str, user: Subject = Depends(current_user)):
        """单个任务的摘要和完整快照。"""
        return detail(load_visible(user, task_id))

    @app.get('/api/tasks/{task_id}/trace')
    def task_trace(task_id: str, user: Subject = Depends(current_user)):
        """任务的执行轨迹：耗时 span、审计事件、检查点。"""
        task = load_visible(user, task_id)
        return {
            'task_id': task.task_id,
            'trace': [span.model_dump() for span in task.traces],
            'audit': [event.model_dump() for event in task.audit],
            'checkpoints': [point.model_dump() for point in task.checkpoints],
        }

    @app.get('/api/approvals/pending')
    def pending_approvals(user: Subject = Depends(require_role('manager'))):
        """经理的待审批列表：本租户 waiting_approval 的任务，最早提交的在前。"""
        waiting = list_tasks(db_path, 'waiting_approval')
        mine = [task for task in waiting if task.request.tenant_id == user.tenant_id]
        summaries = [summarize(task) for task in mine]
        summaries.sort(key=lambda s: s['created_at'] or '')
        return summaries

    @app.post('/api/tasks/{task_id}/approve')
    def approve_task(task_id: str, body: ApproveBody, user: Subject = Depends(require_role('manager'))):
        """经理批准或拒绝。审批人取自令牌；状态不对时 runtime 抛 ValueError -> 409。"""
        load_visible(user, task_id)
        with runtime_errors():
            task = runtime.approve(
                db_path,
                task_id,
                body.decision == 'approved',
                system.registry,
                approver=user.user_id,
            )
        return detail(task)

    # ----- 4.3 只读 Agent -----

    @app.get('/api/documents')
    def documents(
        query_text: str = Query(alias='query', min_length=1, max_length=200),
        user: Subject = Depends(require_role('employee')),
    ):
        """制度文档检索（只读）。"""
        with runtime_errors():
            result = system.run('document', employee=user.user_id, tenant=user.tenant_id, query=query_text)
        return result.model_dump(mode='json')

    @app.get('/api/analytics/budget')
    def analytics_budget(user: Subject = Depends(require_role('employee'))):
        """本租户预算分析（只读）。"""
        with runtime_errors():
            result = system.run('analytics', employee=user.user_id, tenant=user.tenant_id)
        return result.model_dump(mode='json')

    # ----- 4.4 意图路由 -----

    @app.post('/api/intent')
    def intent(body: IntentBody, user: Subject = Depends(require_role('employee'))):
        """把一句话解析成建议的表单参数。只解析，不创建任务。"""
        # 延迟导入：intent 模块可选，缺了也不影响其他接口
        from .intent import IntentError, parse_intent
        try:
            result = parse_intent(body.text)
        except IntentError as exc:
            raise HTTPException(status_code=502, detail=str(exc))
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc))
        return result.model_dump(mode='json')

    # ----- 4.5 管理台（只读，除手动触发 Worker） -----

    @app.get('/api/admin/registry')
    def admin_registry(user: Subject = Depends(require_role('admin'))):
        """注册中心里的 Agent、工具和场景。"""
        registry = system.registry
        return {
            'agents': [agent.model_dump() for agent in registry.agents.values()],
            'tools': [tool.model_dump() for tool in registry.tools.values()],
            'scenarios': list(registry.runners),
        }

    @app.get('/api/admin/stats')
    def admin_stats(user: Subject = Depends(require_role('admin'))):
        """全平台统计：任务数、各状态数量、写回订单、模型成本、demo-company 预算。"""
        all_tasks = list_tasks(db_path)
        by_status = {}
        for task in all_tasks:
            by_status[task.status] = by_status.get(task.status, 0) + 1
        model_cost = sum(task.cost.estimated_cost for task in all_tasks if task.cost)
        with connect(db_path) as db:
            written = db.execute('SELECT COALESCE(SUM(amount), 0) FROM orders').fetchone()[0]
            budget = budget_metric(db, 'demo-company')
        return {
            'total_tasks': len(all_tasks),
            'tasks_by_status': by_status,
            'total_orders': order_count(db_path),
            'written_amount': written,
            'estimated_model_cost': round(model_cost, 6),
            'budget': budget,
        }

    @app.get('/api/admin/worker')
    def admin_worker(user: Subject = Depends(require_role('admin'))):
        """后台 Worker 的运行状态。"""
        return worker.status()

    @app.post('/api/admin/worker/run-once')
    def admin_worker_run_once(user: Subject = Depends(require_role('admin'))):
        """立即处理所有排队任务。"""
        return {'results': worker.run_now()}

    # ----- 静态前端：必须放在所有 API 路由之后 -----
    app.mount('/', StaticFiles(directory=WEB_DIR, html=True), name='web')

    return app


app = create_app()
