"""本地发票夹具与财务写回；真正财务系统应替换这些接口。"""
from .domain import Model, Field, EvidenceRef, WriteBackResult

INVOICES={'INV-001':800,'INV-002':300,'INV-003':2500,'INV-004':1200,'INV-005':500}

class InvoiceResult(Model):
    invoice_id: str
    amount: int | None = Field(default=None,ge=0,strict=True)
    valid: bool

def read_invoice(invoice_id):
    value=INVOICES.get(invoice_id)
    return InvoiceResult(invoice_id=invoice_id,amount=value,valid=value is not None)

def invoice_evidence(invoice):
    return EvidenceRef(source='invoice.read',summary=f'valid={invoice.valid}; amount={invoice.amount}',uri='fixture://invoice/'+invoice.invoice_id)

def existing_order(db, task, digest):
    row=db.execute('SELECT * FROM orders WHERE idem_key=?',(task.patch.idempotency_key,)).fetchone()
    if row:
        if row['digest']!=digest or row['task_id']!=task.task_id or task.status!='completed':
            raise ValueError('idempotency conflict')
        return WriteBackResult(record_id=row['record_id'],idempotency_key=row['idem_key'],created=False)
    return None

def write_expense(db,task,digest):
    req=task.patch.request
    record='FIN-'+task.task_id
    db.execute('INSERT INTO orders VALUES (?,?,?,?,?,?,?)',
               (task.patch.idempotency_key,task.task_id,req.tenant_id,req.invoice_id,req.amount,record,digest))
    return WriteBackResult(record_id=record,idempotency_key=task.patch.idempotency_key,created=True)
