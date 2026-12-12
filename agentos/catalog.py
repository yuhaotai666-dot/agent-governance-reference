"""从真实 Registry 生成 Backstage Component 目录，并解析校验。"""
from pathlib import Path
import yaml
from .registry import Registry

def export_catalog(path,registry=None):
    registry=registry if registry is not None else Registry()
    entities=[]
    for agent in registry.agents.values():
        entities.append({'apiVersion':'backstage.io/v1alpha1','kind':'Component','metadata':{'name':agent.agent_id,'title':agent.title,'annotations':{'agentos.io/tool-count':str(len(agent.allowed_tools)),'agentos.io/policies':','.join(agent.policy_refs)}},'spec':{'type':'service','lifecycle':'experimental','owner':agent.owner,'system':'agent-governance-reference'}})
    entities += [{'apiVersion':'backstage.io/v1alpha1','kind':'Group','metadata':{'name':'agentos-platform-team'},'spec':{'type':'team','children':[]}}, {'apiVersion':'backstage.io/v1alpha1','kind':'System','metadata':{'name':'agent-governance-reference'},'spec':{'owner':'agentos-platform-team'}}]
    Path(path).parent.mkdir(parents=True,exist_ok=True)
    Path(path).write_text(yaml.safe_dump_all(entities,allow_unicode=True,sort_keys=False,explicit_start=True),encoding='utf8')
    return validate_catalog(path,registry)

def validate_catalog(path,registry=None):
    registry=registry if registry is not None else Registry()
    entities=list(yaml.safe_load_all(Path(path).read_text(encoding='utf8')))
    components=[e for e in entities if e['kind']=='Component']
    ids=[e['metadata']['name'] for e in components]
    if set(ids)!=set(registry.agents) or len(ids)!=len(set(ids)): raise ValueError('catalog agent mismatch')
    for e in components:
        a=registry.agents[e['metadata']['name']]
        if e['apiVersion']!='backstage.io/v1alpha1' or e['spec']['owner']!=a.owner or e['spec']['lifecycle']!='experimental' or not set(a.allowed_tools)<=set(registry.tools): raise ValueError('invalid catalog contract')
        if e['metadata']['annotations']['agentos.io/tool-count']!=str(len(a.allowed_tools)): raise ValueError('tool count mismatch')
    return {'status':'valid','agent_count':len(components),'entities':len(entities),'note':'local checks, not Backstage server validation or production release approval'}
