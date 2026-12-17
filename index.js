/**
 * dsh-mcp-async — bridge an MCP server's tools into DSH, running whitelisted
 * long-running tools as DSH background jobs so a tool call does not block the
 * agent turn. Completion is delivered in-session by dsh-tool-jobs.
 *
 * Three strategies per tool (config `async.tools`):
 *   - `background`   : a normal synchronous MCP call, run in a background job.
 *   - `notification` : the MCP call returns an acknowledgement immediately and
 *                      the server later pushes a completion notification; the
 *                      job settles when the correlated notification arrives.
 *   - (unlisted)     : synchronous, called directly.
 *
 * Reconnect: when the connection drops, all pending jobs fail and the plugin
 * reconnects with backoff, re-listing and re-registering tools.
 */

import { createHash } from 'node:crypto'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'

export const name = 'mcp-async'
export const inject = ['tools', 'jobs']

const MAX_PUBLIC_NAME_LENGTH = 64
const INVALID_NAME_CHARS = /[^A-Za-z0-9_-]/g
const HASH_LENGTH = 12

const DEFAULT_ASYNC_CALL_TIMEOUT_MS = 1800000
const DEFAULT_COMPLETION_TIMEOUT_MS = 1800000
const DEFAULT_NOTIFICATION_METHOD = 'notifications/mcp-async/result'
const PLUGIN_VERSION = '0.3.0'

/** Deterministic model-facing name `mcp__<serverName>__<rawName>` (v1 stable). */
function publicToolName(serverName, rawName) {
  const joined = `mcp__${serverName}__${rawName}`
  const normalized = joined.replace(INVALID_NAME_CHARS, '_')
  if (normalized === joined && normalized.length <= MAX_PUBLIC_NAME_LENGTH) return normalized
  const hash = createHash('sha256').update(`${serverName}\0${rawName}`).digest('hex').slice(0, HASH_LENGTH)
  return `${normalized.slice(0, MAX_PUBLIC_NAME_LENGTH - HASH_LENGTH - 1)}_${hash}`
}

/** Project MCP content blocks into a single text string. */
function extractText(content, toolName) {
  if (!Array.isArray(content)) return `(${toolName} returned no model-visible content)`
  const parts = []
  for (const value of content) {
    if (typeof value !== 'object' || value === null) {
      parts.push('[unsupported MCP content block: expected an object]')
      continue
    }
    switch (value.type) {
      case 'text': if (typeof value.text === 'string') parts.push(value.text); break
      case 'image': parts.push('[image result unavailable as text]'); break
      case 'resource_link': parts.push(`Resource link: ${value.name ?? ''} (${value.uri ?? ''})`); break
      case 'audio': parts.push('[audio result unsupported]'); break
      case 'resource': parts.push('[embedded resource unsupported]'); break
      default: parts.push(`[unsupported MCP content type: ${value.type}]`)
    }
  }
  const text = parts.join('\n')
  return text.length > 0 ? text : `(${toolName} returned no model-visible content)`
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

function asArgsObject(args) {
  return typeof args === 'object' && args !== null ? args : {}
}

/** The standard completion `result` field: MCP content blocks, a string, or JSON. */
function resultToText(result) {
  if (result === undefined || result === null) return ''
  if (typeof result === 'string') return result
  if (Array.isArray(result)) return extractText(result, '')
  if (typeof result === 'object') {
    if (Array.isArray(result.content)) return extractText(result.content, '')
    return JSON.stringify(result)
  }
  return String(result)
}

/**
 * Map a standard completion notification to a JobOutcome.
 *
 * Standard payload (see README):
 *   { requestId, status: 'completed'|'failed'|'cancelled', result?, error? }
 */
function notificationOutcome(params) {
  const status = params?.status
  if (status === 'failed' || status === 'cancelled') {
    const message = params?.error?.message ?? status
    return { status: status === 'cancelled' ? 'killed' : 'failed', detail: message }
  }
  const text = resultToText(params?.result)
  if (text.length === 0) return { status: 'failed', detail: 'completion notification carried no result' }
  return { status: 'completed', result: text }
}

/** Canonical output schema and text renderer shared by every strategy. */
const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    content: { type: 'array', items: {}, description: 'MCP content blocks in order.' },
    structuredContent: {},
  },
  required: ['content'],
}

function renderContent(_args, value, rawName) {
  return [{ type: 'text', text: extractText(value?.content, rawName) }]
}

/** Resolve a per-tool async spec from `true` or an options object. */
function resolveAsyncSpec(value) {
  if (value === true) return { strategy: 'background' }
  if (typeof value === 'object' && value !== null) {
    return {
      strategy: value.strategy === 'notification' ? 'notification' : 'background',
      callTimeoutMs: typeof value.callTimeoutMs === 'number' && value.callTimeoutMs > 0 ? value.callTimeoutMs : undefined,
      completionTimeoutMs: typeof value.completionTimeoutMs === 'number' && value.completionTimeoutMs > 0 ? value.completionTimeoutMs : undefined,
    }
  }
  return undefined
}

/**
 * Fall back to a tool's `_meta.async` (MCP 标准扩展字段) when the tool is not
 * listed in `async.tools`. This lets the server declare async behavior itself:
 *   { "_meta": { "async": { "strategy": "notification", "completionTimeoutMs": 600000 } } }
 * so cordis.patch.yml does not need to enumerate every async tool by hand.
 */
function specFromMeta(tool) {
  const meta = tool?._meta ?? tool?.meta
  if (meta === null || typeof meta !== 'object') return undefined
  const asyncMeta = meta.async
  if (asyncMeta === null || typeof asyncMeta !== 'object') return undefined
  return resolveAsyncSpec(asyncMeta)
}

/** A normal MCP tool: call it directly and return its content. */
function syncDefinition(getClient, tool, serverName, toolCallTimeoutMs) {
  const publicName = publicToolName(serverName, tool.name)
  const rawName = tool.name
  const { outputSchema: _outputSchema, ...callDefinition } = tool
  return {
    name: publicName,
    description: tool.description ?? '',
    parameters: tool.inputSchema ?? { type: 'object' },
    environment: 'independent',
    output: { schema: OUTPUT_SCHEMA, render: (args, value) => renderContent(args, value, rawName) },
    async execute(args, exec) {
      const result = await getClient().callTool(
        { name: rawName, arguments: asArgsObject(args) },
        { signal: exec.signal, timeout: toolCallTimeoutMs, toolDefinition: callDefinition },
      )
      if (result.isError === true) {
        throw new Error(extractText(result.content, rawName))
      }
      return {
        content: Array.isArray(result.content) ? result.content : [],
        ...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
      }
    },
  }
}

/** A long-running synchronous tool: run the MCP call in a background job. */
function backgroundDefinition(ctx, getClient, tool, serverName, spec, outputLimitBytes) {
  const publicName = publicToolName(serverName, tool.name)
  const rawName = tool.name
  const callTimeoutMs = spec.callTimeoutMs ?? DEFAULT_ASYNC_CALL_TIMEOUT_MS
  const { outputSchema: _outputSchema, ...callDefinition } = tool
  return {
    name: publicName,
    description: tool.description ?? '',
    parameters: tool.inputSchema ?? { type: 'object' },
    environment: 'independent',
    output: { schema: OUTPUT_SCHEMA, render: (args, value) => renderContent(args, value, rawName) },
    execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error(`mcp-async(${serverName}): tool "${rawName}" needs an agent to run in the background`)
      const jobId = ctx.jobs.start({
        kind: 'mcp-async',
        label: `mcp:${serverName}/${rawName}`,
        owner: agent.id,
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
        outputLimitBytes,
        run() {
          const controller = new AbortController()
          let killReason
          const done = (async () => {
            try {
              const result = await getClient().callTool(
                { name: rawName, arguments: asArgsObject(args) },
                { signal: controller.signal, timeout: callTimeoutMs, toolDefinition: callDefinition },
              )
              if (result.isError === true) {
                return { status: 'failed', detail: extractText(result.content, rawName) }
              }
              return { status: 'completed', result: extractText(result.content, rawName) }
            } catch (error) {
              if (controller.signal.aborted) return { status: 'killed', detail: killReason ?? 'cancelled' }
              return { status: 'failed', detail: describeError(error) }
            }
          })()
          return {
            cancel(reason) { killReason = reason; controller.abort(new Error(reason ?? 'killed')) },
            done,
          }
        },
      })
      return {
        content: [{
          type: 'text',
          text: `Started background job ${jobId} (mcp-async: ${serverName}/${rawName}); the MCP tool call runs in the background and its result is delivered in-session when it finishes. Read it early with job_output if needed.`,
        }],
      }
    },
  }
}

/** An async tool completed by server push: call, wait for the correlated notification. */
function notificationDefinition(ctx, getClient, pending, tool, serverName, spec, outputLimitBytes, completionTimeoutMs) {
  const publicName = publicToolName(serverName, tool.name)
  const rawName = tool.name
  const callTimeoutMs = spec.callTimeoutMs ?? 60000
  const timeoutMs = spec.completionTimeoutMs ?? completionTimeoutMs
  const { outputSchema: _outputSchema, ...callDefinition } = tool
  return {
    name: publicName,
    description: tool.description ?? '',
    parameters: tool.inputSchema ?? { type: 'object' },
    environment: 'independent',
    output: { schema: OUTPUT_SCHEMA, render: (args, value) => renderContent(args, value, rawName) },
    execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error(`mcp-async(${serverName}): tool "${rawName}" needs an agent to run in the background`)
      const jobId = ctx.jobs.start({
        kind: 'mcp-async',
        label: `mcp:${serverName}/${rawName}`,
        owner: agent.id,
        toolCall: { callId: exec.callId, rootCallId: exec.rootCallId },
        outputLimitBytes,
        run() {
          const controller = new AbortController()
          let killReason
          const done = (async () => {
            try {
              const ack = await getClient().callTool(
                { name: rawName, arguments: asArgsObject(args) },
                { signal: controller.signal, timeout: callTimeoutMs, toolDefinition: callDefinition },
              )
              if (ack.isError === true) return { status: 'failed', detail: extractText(ack.content, rawName) }
              const id = ack.structuredContent?.requestId
              if (typeof id !== 'string' || id.length === 0) {
                return { status: 'failed', detail: 'acknowledgement carried no requestId in structuredContent' }
              }
              return await new Promise((resolve) => {
                const timer = setTimeout(() => {
                  pending.delete(id)
                  resolve({ status: 'failed', detail: 'timed out waiting for the completion notification' })
                }, timeoutMs)
                pending.set(id, {
                  timer,
                  settle: (outcome) => { clearTimeout(timer); pending.delete(id); resolve(outcome) },
                })
                controller.signal.addEventListener('abort', () => {
                  clearTimeout(timer)
                  pending.delete(id)
                  resolve({ status: 'killed', detail: killReason ?? 'cancelled' })
                }, { once: true })
              })
            } catch (error) {
              if (controller.signal.aborted) return { status: 'killed', detail: killReason ?? 'cancelled' }
              return { status: 'failed', detail: describeError(error) }
            }
          })()
          return {
            cancel(reason) { killReason = reason; controller.abort(new Error(reason ?? 'killed')) },
            done,
          }
        },
      })
      return {
        content: [{
          type: 'text',
          text: `Started background job ${jobId} (mcp-async: ${serverName}/${rawName}); the server notifies completion in-session — read the result with job_output if needed.`,
        }],
      }
    },
  }
}

export async function apply(ctx, config) {
  if (typeof config !== 'object' || config === null) throw new Error('mcp-async: config is required')
  const serverName = config.serverName
  if (typeof serverName !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/.test(serverName)) {
    throw new Error('mcp-async: serverName must match /^[A-Za-z0-9_-]{1,32}$/')
  }
  if (typeof config.url !== 'string' || config.url.length === 0) {
    throw new Error('mcp-async: url is required')
  }
  let endpoint
  try {
    endpoint = new URL(config.url)
  } catch {
    throw new Error(`mcp-async: url is not a valid URL: ${config.url}`)
  }
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
    throw new Error(`mcp-async: url must use http or https: ${config.url}`)
  }
  const headers = typeof config.headers === 'object' && config.headers !== null ? config.headers : {}
  const toolCallTimeoutMs = typeof config.toolCallTimeoutMs === 'number' && config.toolCallTimeoutMs > 0
    ? config.toolCallTimeoutMs
    : 60000
  const reconnect = typeof config.reconnect === 'object' && config.reconnect !== null ? config.reconnect : {}
  const reconnectEnabled = reconnect.enabled !== false
  const reconnectMaxAttempts = typeof reconnect.maxAttempts === 'number' ? reconnect.maxAttempts : 0
  const reconnectBaseDelayMs = typeof reconnect.baseDelayMs === 'number' && reconnect.baseDelayMs > 0 ? reconnect.baseDelayMs : 1000
  const reconnectMaxDelayMs = typeof reconnect.maxDelayMs === 'number' && reconnect.maxDelayMs > 0 ? reconnect.maxDelayMs : 30000
  const asyncConfig = typeof config.async === 'object' && config.async !== null ? config.async : {}
  const asyncTools = typeof asyncConfig.tools === 'object' && asyncConfig.tools !== null ? asyncConfig.tools : {}
  const outputLimitBytes = typeof asyncConfig.outputLimitBytes === 'number' && asyncConfig.outputLimitBytes > 0
    ? asyncConfig.outputLimitBytes
    : 2048
  const notificationConfig = typeof asyncConfig.notification === 'object' && asyncConfig.notification !== null ? asyncConfig.notification : {}
  const notificationMethod = typeof notificationConfig.method === 'string' && notificationConfig.method.length > 0
    ? notificationConfig.method
    : DEFAULT_NOTIFICATION_METHOD
  const completionTimeoutMs = typeof notificationConfig.completionTimeoutMs === 'number' && notificationConfig.completionTimeoutMs > 0
    ? notificationConfig.completionTimeoutMs
    : DEFAULT_COMPLETION_TIMEOUT_MS

  /** requestId → { timer, settle } for in-flight notification-strategy jobs. */
  const pending = new Map()
  /** The live connection generation. */
  let current = undefined
  /** Disposers of the current tool registrations. */
  let disposers = []
  let disposed = false
  let reconnectTimer = undefined
  let reconnectAttempts = 0

  const getClient = () => {
    if (current === undefined) throw new Error(`mcp-async(${serverName}): server is disconnected`)
    return current.client
  }

  const failPending = (reason) => {
    for (const [, entry] of pending) {
      clearTimeout(entry.timer)
      entry.settle({ status: 'failed', detail: reason })
    }
    pending.clear()
  }

  const settleByRequestId = (id, outcome) => {
    const entry = pending.get(id)
    if (entry === undefined) return
    clearTimeout(entry.timer)
    pending.delete(id)
    entry.settle(outcome)
  }

  const connectGeneration = async () => {
    if (disposed) return
    const transport = new StreamableHTTPClientTransport(endpoint, { requestInit: { headers } })
    const client = new Client({ name: 'dsh-mcp-async', version: PLUGIN_VERSION }, {
      capabilities: {},
      versionNegotiation: { mode: 'auto' },
    })
    client.fallbackNotificationHandler = async (notification) => {
      if (notification.method !== notificationMethod) return
      const id = notification.params?.requestId
      if (typeof id !== 'string' || id.length === 0) return
      settleByRequestId(id, notificationOutcome(notification.params))
    }
    client.onclose = () => {
      if (disposed || current?.client !== client) return
      onLost('connection closed')
    }
    try {
      await client.connect(transport)
      const listed = await client.listTools(undefined, { cacheMode: 'refresh' })
      if (disposed) {
        await client.close().catch(() => {})
        return
      }

      for (const dispose of disposers) dispose()
      disposers = []
      try {
        for (const tool of listed.tools) {
          const spec = resolveAsyncSpec(asyncTools[tool.name]) ?? specFromMeta(tool)
          const definition = spec === undefined
            ? syncDefinition(getClient, tool, serverName, toolCallTimeoutMs)
            : spec.strategy === 'notification'
              ? notificationDefinition(ctx, getClient, pending, tool, serverName, spec, outputLimitBytes, completionTimeoutMs)
              : backgroundDefinition(ctx, getClient, tool, serverName, spec, outputLimitBytes)
          disposers.push(ctx.tools.register(definition))
        }
      } catch (error) {
        for (const dispose of disposers) dispose()
        disposers = []
        throw error
      }
      current = { client }
      reconnectAttempts = 0
      ctx.logger.info(`mcp-async(${serverName}): connected and registered ${listed.tools.length} tool(s)`)
    } catch (error) {
      await client.close().catch(() => {})
      throw error
    }
  }

  const onLost = (reason) => {
    if (disposed) return
    failPending(`connection lost: ${reason}`)
    for (const dispose of disposers) dispose()
    disposers = []
    const old = current
    current = undefined
    void old?.client.close().catch(() => {})
    scheduleReconnect()
  }

  const scheduleReconnect = () => {
    if (disposed || !reconnectEnabled || reconnectTimer !== undefined) return
    if (reconnectMaxAttempts > 0 && reconnectAttempts >= reconnectMaxAttempts) {
      ctx.logger.warn(`mcp-async(${serverName}): reconnect budget exhausted; tools stay offline`)
      return
    }
    const delay = Math.min(reconnectBaseDelayMs * 2 ** reconnectAttempts, reconnectMaxDelayMs)
    reconnectAttempts += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined
      connectGeneration().catch((error) => {
        ctx.logger.warn(`mcp-async(${serverName}): reconnect failed: ${describeError(error)}`)
        scheduleReconnect()
      })
    }, delay)
  }

  ctx.effect(() => () => {
    disposed = true
    if (reconnectTimer !== undefined) clearTimeout(reconnectTimer)
    failPending('plugin unloaded')
    for (const dispose of disposers) dispose()
    disposers = []
    void current?.client.close().catch(() => {})
    current = undefined
  })

  try {
    await connectGeneration()
  } catch (error) {
    ctx.logger.warn(
      `mcp-async(${serverName}): could not connect to ${config.url}: ${describeError(error)}; `
      + (reconnectEnabled ? 'retrying in the background' : 'reconnect is disabled'),
    )
    scheduleReconnect()
  }
}
