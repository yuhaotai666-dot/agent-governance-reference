"""SQLite：任务快照、唯一业务记录，原子本地事务。"""
from contextlib import contextmanager
from pathlib import Path
import sqlite3
from .domain import TaskRun

@contextmanager
def connect(path):
    Path(path).parent.mkdir(parents=True,exist_ok=True)
    db=sqlite3.connect(path,timeout=10)
    db.row_factory=sqlite3.Row
    try:
        db.execute('PRAGMA foreign_keys=ON')
        db.executescript('''
        CREATE TABLE IF NOT EXISTS tasks(task_id TEXT PRIMARY KEY,data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS orders(
            idem_key TEXT PRIMARY KEY, task_id TEXT UNIQUE NOT NULL REFERENCES tasks(task_id),
            tenant TEXT NOT NULL, invoice_id TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount>0),
            record_id TEXT UNIQUE NOT NULL, digest TEXT NOT NULL, UNIQUE(tenant,invoice_id));
        ''')
        db.execute('BEGIN IMMEDIATE')
        yield db
        db.commit()
    except BaseException:
        db.rollback()
        raise
    finally:
        db.close()

def load(db, task_id):
    row=db.execute('SELECT data FROM tasks WHERE task_id=?',(task_id,)).fetchone()
    if not row: raise ValueError('task not found')
    return TaskRun.model_validate_json(row['data'])

def save(db, task):
    db.execute('INSERT INTO tasks VALUES (?,?) ON CONFLICT(task_id) DO UPDATE SET data=excluded.data',
               (task.task_id,task.model_dump_json()))

def query(path, task_id):
    with connect(path) as db: return load(db,task_id)

def order_count(path):
    with connect(path) as db: return db.execute('SELECT COUNT(*) FROM orders').fetchone()[0]

def list_tasks(path, status=None):
    """列出全部任务（可按状态过滤）。教学规模很小，所以直接全读出来再用 Python 过滤。"""
    with connect(path) as db:
        rows = db.execute('SELECT data FROM tasks').fetchall()
    tasks = [TaskRun.model_validate_json(row['data']) for row in rows]
    if status is not None:
        tasks = [task for task in tasks if task.status == status]
    return tasks
