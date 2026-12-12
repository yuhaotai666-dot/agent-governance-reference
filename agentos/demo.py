"""在线演示模式：定时清空演示数据。

公开的在线 Demo 是所有访客共用一个数据库的。演示预算只有 2000 元，
前几位访客提交几笔报销之后，后来的人提交什么都会因为"预算不足"被拒绝。
所以在线部署时，每隔一段时间把任务和财务记录清空，让每位访客都能走通完整流程。

本地运行默认不开启。开启方式：设置环境变量 AGENTOS_DEMO_RESET_MINUTES=30。
"""
from datetime import datetime, timezone
import threading

from .store import connect


def reset_data(path):
    """清空任务和财务记录。两张表在同一个事务里删，不会出现只删了一半的情况。"""
    with connect(path) as db:
        # orders 引用了 tasks（外键），所以必须先删 orders
        db.execute('DELETE FROM orders')
        db.execute('DELETE FROM tasks')


class DemoResetter:
    """每隔 minutes 分钟清空一次演示数据的后台线程。

    minutes <= 0 表示不启动。
    """

    def __init__(self, path, minutes):
        self.path = path
        self.minutes = minutes
        self.last_reset = None
        self._stop = threading.Event()
        self._thread = None

    @property
    def enabled(self):
        return self._thread is not None and self._thread.is_alive()

    def reset_now(self):
        """立即清空一次，并记下时间。"""
        reset_data(self.path)
        self.last_reset = datetime.now(timezone.utc).isoformat()

    def start(self):
        if self.minutes <= 0 or self.enabled:
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._loop, name='agentos-demo-reset', daemon=True)
        self._thread.start()

    def stop(self):
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=5)
            self._thread = None

    def _loop(self):
        # Event.wait 既是"睡这么久"，也能被 stop() 立刻叫醒
        while not self._stop.wait(self.minutes * 60):
            try:
                self.reset_now()
            except Exception:
                pass  # 这一轮没清成功，下一轮再试

    def status(self):
        """给 GET /api/demo 用：前端据此提示访客"数据会定时清空"。"""
        return {'reset_minutes': self.minutes if self.minutes > 0 else 0, 'last_reset': self.last_reset}
