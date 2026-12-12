"""受控语义指标：固定 SQL、参数绑定、租户过滤。"""
from .domain import EvidenceRef
BUDGET=2000

def budget_metric(db, tenant_id):
    spent,n=db.execute('SELECT COALESCE(SUM(amount),0), COUNT(*) FROM orders WHERE tenant=?',(tenant_id,)).fetchone()
    return {'budget':BUDGET,'spent':spent,'remaining':BUDGET-spent,'count':n}

def budget_evidence(metric):
    return EvidenceRef(source='sql.budget',summary=f"remaining={metric['remaining']} CNY; count={metric['count']}",uri='sqlite://orders/budget')
