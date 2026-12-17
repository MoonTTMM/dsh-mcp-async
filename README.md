# dsh-mcp-async

English | [中文](README.zh.md)

Bridge a sessionful [Model Context Protocol](https://modelcontextprotocol.io) (MCP) server into DeepSeek Harness (DSH) so that chosen long-running tools do not block the agent turn. Their results are delivered in-session as DSH background jobs.

## Install

From the DSH plugin market, search for **Async MCP bridge** and install it.

Or from a shell:

```sh
dsh plugin --profile web add github:MoonTTMM/dsh-mcp-async
```

The package is currently distributed from GitHub; it is not published on npm yet. Replace `web` with the profile that runs DSH. The bundle inserts one plugin row, `mcp-async`.

## Configure

The bundle ships with a default configuration that points at the [bundled fixture](#try-it-with-the-bundled-fixture). To use your own MCP server, override the `mcp-async` row in the profile's `cordis.patch.yml` (for `dsh web`, `~/.dsh/profiles/web/cordis.patch.yml`). A row override replaces `config` wholesale, so restate every field you need:

```yaml
- id: mcp-async
  config:
    serverName: demo                 # public tool namespace: mcp__<serverName>__<tool>
    url: http://127.0.0.1:4399/mcp   # your Streamable-HTTP MCP endpoint
    headers: {}                      # e.g. { Authorization: "Bearer ..." }
    toolCallTimeoutMs: 60000         # sync calls and acknowledgement calls
    reconnect:
      enabled: true                  # reconnect after a lost connection
      maxAttempts: 0                 # 0 = unlimited
      baseDelayMs: 1000
      maxDelayMs: 30000
    async:
      outputLimitBytes: 2048         # job output kept inline in the completion message
      notification:
        method: notifications/mcp-async/result
        completionTimeoutMs: 1800000
      tools:
        long_task:
          strategy: background
          callTimeoutMs: 1800000
        train:
          strategy: notification
          completionTimeoutMs: 60000
```

Restart DSH (or reload the plugin row) after editing the patch. Header values live in profile configuration; use a Loader `!!js` expression to read a secret from the environment instead of pasting it, for example `Authorization: !!js "'Bearer ' + process.env.MCP_TOKEN"`.

## Three strategies per tool

| `async.tools` entry | Server `_meta.async` | Behaviour |
| --- | --- | --- |
| absent | absent | Synchronous `tools/call`; the agent waits for the result. |
| `strategy: background` | any | Calls the tool, starts a DSH background job, and returns the job id immediately. |
| `strategy: notification` | any | Sends `tools/call`, returns a job id after the server acknowledges it, and settles the job when the server pushes the matching completion notification. |

An entry in `async.tools` takes priority over the server's `_meta.async`. Servers can therefore declare per-tool async behaviour themselves:

```json
{
  "name": "train",
  "description": "Starts a training task.",
  "inputSchema": { "type": "object", "properties": {} },
  "_meta": { "async": { "strategy": "notification", "completionTimeoutMs": 600000 } }
}
```

Tools are exposed as `mcp__<serverName>__<rawName>`. Characters outside `[A-Za-z0-9_-]` become `_`; names over 64 characters (or names that had to be rewritten) get a short stable hash suffix.

In the background strategies, the model receives a job id and can read the result early with `job_output`; DSH also delivers a completed or failed job back into the session. Result content is projected to text: `text` and `resource_link` blocks are kept, while image, audio, and embedded resources appear as text placeholders.

## Completion protocol for `strategy: notification`

The server must run a sessionful Streamable-HTTP transport so that it can push notifications on the same session.

**1. Acknowledgement returned by `tools/call`.** `structuredContent` must carry `requestId`:

```json
{
  "content": [{ "type": "text", "text": "accepted task <requestId>" }],
  "structuredContent": { "requestId": "uuid", "status": "accepted" }
}
```

**2. Completion pushed later by the server** under the configured method name:

```json
{
  "requestId": "uuid",
  "status": "completed",
  "result": {
    "content": [{ "type": "text", "text": "..." }],
    "structuredContent": {}
  }
}
```

- `status: "completed"` carries `result`: MCP content blocks, a string, or another JSON value.
- `status: "failed"` or `"cancelled"` carries `error: { "message": "..." }`; `cancelled` maps to a killed job.
- `requestId` correlates the original call with its completion notification.

## Connection and reconnect behaviour

- If the first connection fails, plugin activation still succeeds, a warning is logged, and the plugin retries in the background using the configured backoff. No tools are registered until a connection succeeds.
- On a disconnect, every job waiting for a notification is settled as failed (detail `connection lost`). The plugin closes the transport, retries with backoff, and re-lists and re-registers tools after reconnecting; public tool names do not change.
- Calls made while the server is disconnected fail with `mcp-async(<serverName>): server is disconnected`.

## Try it with the bundled fixture

The repository includes a small sessionful MCP server that exposes `echo` (sync), `long_task` (background), and `train` (notification). The default plugin configuration already points at it on port 4399:

```sh
cd examples/mock-server
npm install
npm start
```

With the plugin installed and DSH running, start the fixture (or restart DSH after it is up) and try the tools `mcp__demo__echo`, `mcp__demo__long_task`, and `mcp__demo__train`. The fixture's standalone protocol check runs with `npm test`.

## Current scope and limitations

- One sessionful Streamable-HTTP MCP server per plugin row.
- Text results and the notification completion protocol above.
- No stdio transport, no OAuth flow, and no MCP prompts or resources.
- No template expansion for headers or URLs.
- Requires a DSH host with the `tools`, `jobs`, and `dsh-tool-jobs` pieces; DSH 0.2.3-alpha.4 through 0.2.x is the declared range.

## Development

```sh
node --check index.js
cd examples/mock-server && npm install && npm test
```

The plugin's own end-to-end check can be done against the fixture: register a `background` tool and confirm its job completes, then register a `notification` tool and confirm it completes after the pushed notification.

## License

MIT
