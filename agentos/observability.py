"""真实 perf_counter 耗时 + 可选 OTel SDK。业务审计与 Span 分开。"""
from contextlib import contextmanager,nullcontext
from time import perf_counter
import sys
from .domain import TraceSpan,AuditEvent,Checkpoint

def setup_otel(mode):
    if mode=='off': return None,None
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import SimpleSpanProcessor,ConsoleSpanExporter
    if mode=='console': exporter=ConsoleSpanExporter(out=sys.stderr)
    elif mode=='otlp':
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
        exporter=OTLPSpanExporter(endpoint='http://127.0.0.1:4318/v1/traces',timeout=3)
    else: raise ValueError('unknown otel mode')
    provider=TracerProvider(resource=Resource.create({'service.name':'agent-governance-reference'}))
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    return provider,provider.get_tracer('agentos')

@contextmanager
def measured(task,node,tracer=None):
    start=perf_counter(); status='ok'; tid=sid=None
    try:
        with (tracer.start_as_current_span(node,record_exception=False,set_status_on_exception=False) if tracer else nullcontext()) as span:
            if span:
                span.set_attribute('agentos.node',node)
                ctx=span.get_span_context(); tid=f'{ctx.trace_id:032x}'; sid=f'{ctx.span_id:016x}'
            try: yield
            except BaseException:
                status='error'
                if span:
                    from opentelemetry.trace import Status,StatusCode
                    span.set_status(Status(StatusCode.ERROR))
                raise
    finally:
        task.traces.append(TraceSpan(node=node,status=status,latency_ms=round((perf_counter()-start)*1000,3),trace_id=tid,span_id=sid))

def record(task,actor,action,decision):
    task.audit.append(AuditEvent(actor=actor,action=action,decision=decision))
    task.checkpoints.append(Checkpoint(status=task.status,step=action))
