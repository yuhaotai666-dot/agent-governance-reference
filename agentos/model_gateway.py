"""风险/密级/预算路由；模型只能生成参考意见，不能审批或写入。"""
import os
from .domain import CostTag

def route(amount, budget, sensitivity):
    if sensitivity not in {'internal','confidential'} or budget<0:
        raise ValueError('invalid route settings')
    high=amount>500
    profile='reviewer' if high else 'classifier'
    estimate=0.02 if high else 0.005 # 教学估算美元，非报价
    if budget<estimate: raise PermissionError('model budget insufficient')
    return profile,estimate

def analyze(amount, invoice_ok, budget_ok, *, mode='offline', budget=.05, sensitivity='internal'):
    profile,estimate=route(amount,budget,sensitivity)
    if mode=='offline':
        return 'SIMULATED: check invoice, budget and policy; no autonomous write.', CostTag(model_profile=profile,estimated_cost=estimate,mode='offline')
    if mode!='litellm': raise ValueError('unknown model mode')
    if sensitivity!='internal': raise PermissionError('external model route blocked for confidential data')
    from litellm import completion
    model=os.environ.get('AGENTOS_REVIEW_MODEL' if profile=='reviewer' else 'AGENTOS_FAST_MODEL')
    if not model: raise ValueError('configure approved model in environment')
    # Only synthetic booleans, never employee/invoice IDs, raw docs or amounts.
    resp=completion(model=model,messages=[{'role':'system','content':'Give a short advisory summary. Do not approve or authorize expenses.'},
      {'role':'user','content':f'Invoice check={invoice_ok}; budget check={budget_ok}; manager review tier={profile=="reviewer"}.'}],max_tokens=100,timeout=15,num_retries=0)
    return (resp.choices[0].message.content or '')[:1000], CostTag(model_profile=profile,estimated_cost=estimate,mode='litellm')
