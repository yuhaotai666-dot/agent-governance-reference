"""本地规则 + OPA Data API；外部策略失败或与基线不同则拒绝。"""
import json
from urllib.request import Request,urlopen
from .domain import PolicyDecision

def local_decide(facts):
    if not facts['invoice_ok']: return PolicyDecision(decision='deny',reason='invoice invalid')
    if facts['duplicate']: return PolicyDecision(decision='deny',reason='duplicate invoice')
    if facts['amount']<=0 or facts['amount']>facts['remaining']: return PolicyDecision(decision='deny',reason='budget exceeded')
    if not facts['evidence_ok']: return PolicyDecision(decision='deny',reason='missing approved policy evidence')
    if facts['amount']>500: return PolicyDecision(decision='approval_required',reason='manager approval needed')
    return PolicyDecision(decision='allow',reason='low amount')

def decide(facts,mode='local'):
    local=local_decide(facts)
    if mode=='local': return local
    if mode!='opa': raise ValueError('unknown policy mode')
    try:
        req=Request('http://127.0.0.1:8181/v1/data/agentos/expense/decision',data=json.dumps({'input':facts}).encode(),headers={'Content-Type':'application/json'},method='POST')
        with urlopen(req,timeout=3) as r: remote=PolicyDecision.model_validate(json.load(r)['result'])
        if remote.decision!=local.decision or remote.version!=local.version:
            return PolicyDecision(decision='deny',reason='OPA baseline mismatch')
        return remote
    except (OSError,ValueError,KeyError,TypeError):
        return PolicyDecision(decision='deny',reason='OPA unavailable or invalid')
