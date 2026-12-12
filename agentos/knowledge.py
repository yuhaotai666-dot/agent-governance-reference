"""RAG：先权限和版本过滤，再检索。真实 LlamaIndex 可选，采用关键词索引。"""
from dataclasses import dataclass
from .domain import EvidenceRef

@dataclass(frozen=True)
class Chunk:
    doc_id: str
    version: str
    tenant: str
    roles: tuple[str,...]
    text: str

APPROVED={'expense-policy':'v2','travel-policy':'v1'}
CHUNKS=[
    Chunk('expense-policy','v1','demo-company',('employee',),'expense reimbursement: approval above 1000 CNY (obsolete)'),
    Chunk('expense-policy','v2','demo-company',('employee',),'expense reimbursement: valid invoice and available budget required; manager approval above 500 CNY.'),
    Chunk('travel-policy','v1','demo-company',('employee',),'travel reimbursement: retain valid receipts.'),
    Chunk('secret-policy','v1','demo-company',('director',),'restricted executive policy'),
    Chunk('expense-policy','v2','other-company',('employee',),'other tenant expense rules'),
]

def retrieve(subject, query, mode='local', *, stale=False):
    allowed=[c for c in CHUNKS if c.tenant==subject.tenant_id and set(c.roles).issubset(subject.roles)
             and APPROVED.get(c.doc_id)==c.version and not(stale and c.doc_id=='expense-policy')]
    if mode=='local':
        words=query.lower().split()
        hits=[c for c in allowed if all(w in c.text.lower() for w in words)]
    elif mode=='llamaindex':
        from llama_index.core import SimpleKeywordTableIndex
        from llama_index.core.schema import TextNode
        from llama_index.core.llms import MockLLM
        if not allowed: return []
        nodes=[TextNode(id_=str(i),text=c.text) for i,c in enumerate(allowed)]
        idx=SimpleKeywordTableIndex(nodes=nodes,llm=MockLLM())
        found=idx.as_retriever(retriever_mode='simple',llm=MockLLM()).retrieve(query)
        ids={n.node.node_id for n in found}
        hits=[c for i,c in enumerate(allowed) if str(i) in ids and all(w in c.text.lower() for w in query.lower().split())]
    else: raise ValueError('unknown knowledge mode')
    return [EvidenceRef(source=c.doc_id,summary=c.text,uri=f'policy://{c.doc_id}/{c.version}',version=c.version) for c in hits]
