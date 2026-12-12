"""MCP 1.x 客户端，SDK 依赖可选。同步流程中调用 asyncio.run。"""
import asyncio,json,sys
from .connectors import InvoiceResult
async def _call(invoice_id):
    from mcp import ClientSession,StdioServerParameters
    from mcp.client.stdio import stdio_client
    from mcp.types import TextContent
    params=StdioServerParameters(command=sys.executable,args=['-m','agentos.mcp_server'])
    async with stdio_client(params) as (read,write):
        async with ClientSession(read,write) as session:
            await session.initialize()
            if not any(t.name=='read_invoice' for t in (await session.list_tools()).tools): raise ValueError('missing MCP tool')
            result=await session.call_tool('read_invoice',arguments={'invoice_id':invoice_id})
            if result.isError: raise ValueError('MCP tool error')
            if result.structuredContent is not None: data=result.structuredContent
            elif len(result.content)==1 and isinstance(result.content[0],TextContent): data=json.loads(result.content[0].text)
            else: raise ValueError('invalid MCP response')
            invoice=InvoiceResult.model_validate(data)
            if invoice.invoice_id!=invoice_id: raise ValueError('invoice mismatch')
            return invoice

def call_invoice(invoice_id):
    async def bounded(): return await asyncio.wait_for(_call(invoice_id),timeout=20)
    return asyncio.run(bounded())
