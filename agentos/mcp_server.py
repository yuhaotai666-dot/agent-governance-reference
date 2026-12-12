"""MCP 1.x stdio：只读的模拟发票工具，不提供写回工具。"""
from mcp.server.fastmcp import FastMCP
from .connectors import read_invoice as lookup
mcp=FastMCP('expense-fixtures')
@mcp.tool()
def read_invoice(invoice_id: str) -> dict:
    return lookup(invoice_id).model_dump()
if __name__=='__main__': mcp.run(transport='stdio')
