import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { z } from 'zod'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

// --- sessionful server (ephemeral port, single session) ---
const server = new McpServer({ name: 'test', version: '1.0.0' }, { capabilities: { tools: {} } })
server.registerTool('train', { description: 'async', inputSchema: z.object({ delayMs: z.number() }) }, async ({ delayMs }) => {
  const requestId = randomUUID()
  setTimeout(() => {
    void transport.send({
      jsonrpc: '2.0',
      method: 'notifications/mcp-async/result',
      params: { requestId, status: 'completed', result: { content: [{ type: 'text', text: `done after ${delayMs}ms` }] } },
    }).catch(e => console.error('send failed:', String(e)))
  }, delayMs)
  return { content: [{ type: 'text', text: 'accepted' }], structuredContent: { requestId, status: 'accepted' } }
})
const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() })
await server.connect(transport)
const handle = toNodeHandler({ fetch: req => transport.handleRequest(req) })
const http = createServer((req, res) => { handle(req, res).catch(e => { res.writeHead(500).end(String(e)) }) })
await new Promise(r => http.listen(0, '127.0.0.1', r))
const port = http.address().port

// --- client ---
const client = new Client({ name: 'test', version: '0.0.1' }, { capabilities: {}, versionNegotiation: { mode: 'auto' } })
let received = null
client.fallbackNotificationHandler = async (n) => { if (n.method === 'notifications/mcp-async/result') received = n.params }
const ctransport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: { headers: {} } })
await client.connect(ctransport)
const ack = await client.callTool({ name: 'train', arguments: { delayMs: 1200 } }, { timeout: 10000 })
console.log('ack.requestId:', ack.structuredContent?.requestId)
const t0 = Date.now()
while (received === null && Date.now() - t0 < 5000) await new Promise(r => setTimeout(r, 50))
console.log(received === null
  ? 'NOTIFICATION MISSED'
  : `notification after ${Date.now() - t0}ms: requestId=${received.requestId} status=${received.status} text=${received.result.content[0].text}`)
console.log('correlation match:', received?.requestId === ack.structuredContent?.requestId ? 'YES' : 'NO')
await client.close()
await http.close()
