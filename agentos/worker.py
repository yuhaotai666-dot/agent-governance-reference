"""后台 Worker：定时把"排队执行"(queued) 的任务真正写回财务系统。

为什么单独一个 Worker：审批通过后，写回动作不在审批请求里同步完成，
而是由 Worker 重新校验授权、策略和审批绑定后再执行（runtime.work 负责这些检查）。
"""
from datetime import datetime, timezone
import threading

from .runtime import work
from .store import list_tasks


def run_once(path, registry):
    """处理当前所有 queued 任务，返回每个任务的结果。

    outcome 的取值：
    - written   新写入了一条财务记录
    - replayed  记录早已存在，按幂等返回了原记录
    - denied    重新校验没通过，任务被标记为 denied
    - error:<异常类型>  意外错误；不影响其他任务
    """
    results = []
    for task in list_tasks(path, status='queued'):
        try:
            result = work(path, task.task_id, registry)
        except Exception as exc:
            outcome = 'error:' + type(exc).__name__
        else:
            if result is None:
                outcome = 'denied'
            elif result.created:
                outcome = 'written'
            else:
                outcome = 'replayed'
        results.append({'task_id': task.task_id, 'outcome': outcome})
    return results


class BackgroundWorker:
    """每隔 interval 秒调用一次 run_once 的后台线程，并记录运行状态给管理台看。

    interval <= 0 表示不启动线程，但仍可通过 run_now() 手动触发。
    """

    def __init__(self, path, registry, interval):
        self.path = path
        self.registry = registry
        self.interval = interval
        self.last_run = None
        self.processed = 0
        self.last_error = None  # 最近一次见到的错误，之后成功运行也不清空，方便排查
        self._lock = threading.Lock()  # 保证手动触发和后台线程不会同时跑
        self._stop = threading.Event()
        self._thread = None

    @property
    def enabled(self):
        return self._thread is not None and self._thread.is_alive()

    def run_now(self):
        """立即处理一轮，并更新统计信息。"""
        with self._lock:
            try:
                results = run_once(self.path, self.registry)
            except Exception as exc:
                self.last_error = type(exc).__name__ + ': ' + str(exc)
                raise
            finally:
                self.last_run = datetime.now(timezone.utc).isoformat()
            self.processed += len(results)
            for item in results:
                if item['outcome'].startswith('error:'):
                    self.last_error = item['task_id'] + ' ' + item['outcome']
            return results

    def start(self):
        """启动后台线程（daemon 线程，主进程退出时不会卡住）。"""
        if self.interval <= 0 or self.enabled:
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name='agentos-worker', daemon=True)
        self._thread.start()

    def stop(self):
        """通知线程退出并等它结束。"""
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=5)
            self._thread = None

    def _loop(self):
        # Event.wait 既是"睡 interval 秒"，也能被 stop() 立刻叫醒
        while not self._stop.wait(self.interval):
            try:
                self.run_now()
            except Exception:
                pass  # 错误已经记在 last_error 里，线程继续跑

    def status(self):
        """给 GET /api/admin/worker 用的状态字典。"""
        return {
            'enabled': self.enabled,
            'interval': self.interval,
            'last_run': self.last_run,
            'processed': self.processed,
            'last_error': self.last_error,
        }
