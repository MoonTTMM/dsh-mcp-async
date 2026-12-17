/**
 * Sessionful streamable-http MCP fixture for testing dsh-mcp-async strategy C.
 * Exposes: `echo` (sync), `long_task` (background), `train` (notification).
 * `train` returns an ack immediately, then pushes a completion notification.
 */
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { z } from 'zod'

const port = Number(process.env.PORT ?? 4399)

const server = new McpServer(
  { name: 'async-fixture', version: '1.1.0' },
  { capabilities: { tools: {} } },
)

server.registerTool('echo', {
  description: 'Replies with the input text.',
  inputSchema: z.object({ text: z.string() }),
}, async ({ text }) => ({
  content: [{ type: 'text', text: `echo: ${text}` }],
}))

server.registerTool('long_task', {
  description: 'Runs for delayMs milliseconds, then returns a message.',
  inputSchema: z.object({ delayMs: z.number(), tag: z.string().optional() }),
}, async ({ delayMs, tag }) => {
  await new Promise(resolve => setTimeout(resolve, delayMs))
  return { content: [{ type: 'text', text: `long_task ${tag ?? ''} finished after ${delayMs}ms`.trim() }] }
})

server.registerTool('train', {
  description: 'Starts a task, returns an ack immediately, then notifies completion.',
  inputSchema: z.object({ delayMs: z.number(), tag: z.string().optional() }),
}, async ({ delayMs, tag }) => {
  const requestId = randomUUID()
  setTimeout(() => {
    void transport.send({
      jsonrpc: '2.0',
      method: 'notifications/mcp-async/result',
      params: {
        requestId,
        status: 'completed',
        result: { content: [{ type: 'text', text: `train ${tag ?? ''} finished after ${delayMs}ms`.trim() }] },
      },
    }).catch((error) => console.error('notify failed:', String(error)))
  }, delayMs)
  return {
    content: [{ type: 'text', text: `accepted task ${requestId}` }],
    structuredContent: { requestId, status: 'accepted' },
  }
})

const transport = new WebStandardStreamableHTTPServerTransport({
  sessionIdGenerator: () => randomUUID(),
})
await server.connect(transport)

const handle = toNodeHandler({
  async fetch(request) {
    return transport.handleRequest(request)
  },
})

const httpServer = createServer((req, res) => {
  handle(req, res).catch((error) => {
    res.writeHead(500).end(String(error))
  })
})

httpServer.listen(port, '127.0.0.1', () => {
  console.log(`sessionful mock MCP server listening on http://127.0.0.1:${port}/mcp`)
})
