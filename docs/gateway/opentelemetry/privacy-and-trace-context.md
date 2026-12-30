---
summary: "Continue a W3C trace through Gateway HTTP, WebSocket and CLI requests, and control what content leaves the process"
title: "Privacy and trace context"
sidebarTitle: "Privacy and trace context"
read_when:
  - You want one OpenTelemetry trace per dataset item to cover the matching OpenClaw execution
  - You need to know exactly what prompt, response, or tool content is exported
  - You are approving `captureContent` against a retention policy
---

## Continue an HTTP or CLI trace

HTTP requests start local traces by default, including after an upgrade. To continue a W3C trace through a webhook, OpenAI-compatible request or WebSocket handshake, first configure your reverse proxy to strip untrusted `traceparent` values and supply only trusted ones. Then add its IP address or CIDR to `diagnostics.otel.httpTraceparentProxies`.

The direct peer on an ordinary HTTP connection must match **both** that list and `gateway.trustedProxies`. Forwarded addresses do not count. Other connections and missing or malformed headers start a new trace. A handshake header never applies to later RPCs.

With the default hot reload settings, changing only `httpTraceparentProxies` affects new requests. Requests already in progress keep their trace until the response ends.

The Gateway reads this header before authentication. It can affect trace grouping and sampling, never access. Do not broaden [trusted proxy access](/gateway/trusted-proxy-auth) just to enable tracing. The Gateway does not import `tracestate` or `baggage`.

For scripts, set `TRACEPARENT` in the environment of the `openclaw` command. The CLI sends a valid value on each Gateway RPC after connecting. It ignores malformed values. This does not trace commands that run entirely locally.

## Continue an upstream WebSocket trace

An authenticated Gateway WebSocket client can attach a W3C `traceparent` to
each request frame:

```json
{
  "type": "req",
  "id": "eval-item-42",
  "method": "agent",
  "params": {},
  "traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
}
```

Agent, model-call, provider, tool and exec spans for that request join your trace. An evaluation runner can use this to keep one trace per dataset item.

Send a `traceparent` with every request; it does not carry over to the next one. The Gateway ignores it on the initial `connect` frame. A malformed value starts a fresh trace, and a value over 128 characters makes the frame invalid. `tracestate` and `baggage` are not accepted.

`traceparent` does not affect authentication or permissions.

When tracing is enabled, the Gateway sends the caller's `traceparent` with WebSocket invocations to paired nodes. The OpenClaw Node.js host returns it on progress and result requests for that invocation only. Older hosts can still reply without it.

To accommodate devices with smaller receive limits, the Gateway omits the field if the traced invocation would exceed 16 MiB. This does not reduce the command size limit. Replies omit the field if it would exceed the negotiated frame limit. Direct Apple Watch HTTP notifications do not carry it.

With tracing on, OpenClaw also sends its own `traceparent` header on outbound model requests. It replaces any `traceparent` that a plugin or provider option sets.

## MCP tool calls

With trace export enabled, each MCP request made by the built-in agent during a tool call appears as a client span under the tool span. The span shows the method, the server’s tool catalog alias, transport, outcome and, for tool calls, the tool name. It does not record arguments or results.

Sharing trace context with servers and their proxies is off by default. Enable trace export through `diagnostics-otel` and choose one setting per trusted server in the Gateway config:

| Setting                   | Type                                                      | Default | Shares                                                                     |
| ------------------------- | --------------------------------------------------------- | ------- | -------------------------------------------------------------------------- |
| `mcp.traceparentOrigins`  | Server name to HTTP(S) origin                             | Empty   | Sampled trace and span IDs (`traceparent`) only                            |
| `mcp.traceContextTargets` | Server name to HTTP(S) origin or stdio launch fingerprint | Empty   | `traceparent` and vendor-specific `tracestate` when present, never baggage |

```json5
{ mcp: { traceContextTargets: { docs: "https://mcp.example.test" } } }
```

The name must match a current `mcp.servers` entry. A server record alone, bundle manifest or node-host setting cannot grant permission. If both settings name a server, `traceContextTargets` takes precedence. Only opt in servers you trust with vendor trace state.

- **Streamable HTTP and SSE:** Use the exact origin without a path or credentials. OpenClaw adds headers only to resource POSTs to that origin. It checks each redirect and skips GET streams, OAuth requests and other origins. The server needs HTTP instrumentation that reads W3C headers. A server that only reads MCP `_meta` starts a separate trace.
- **Stdio:** Review the configured launch. Run `openclaw mcp show local --trace-target` in the same working directory and environment as the Gateway and copy the printed `stdio:` fingerprint into `mcp.traceContextTargets.local`. Replace `local` with your server name. OpenClaw sends trace fields in `params._meta` only when the server name, command, arguments, configured environment, resolved executable and physical working directory match. If a `PATH` or symlink change selects a different executable or directory, review it and generate a new fingerprint. The fingerprint does not pin file contents or verify what the program starts. Choose the trusted server or interpreter directly. Docker launches, known dispatchers such as `env`, `env.exe` and `gtimeout`, BusyBox, Toybox, Windows command wrappers and unresolved launches run without automatic trace sharing. On Windows, use an absolute path for a configured working directory. If Windows launchers can select different programs, set `command` to the absolute path of the executable you trust, including its `.exe` or `.com` extension. On Linux, the running executable must also match the fingerprint, even when the command includes a path. If OpenClaw cannot verify the process or a script starts an interpreter, it withholds automatic trace context. On macOS and other Unix systems without this process check, a bare command must resolve to one physical executable across `PATH`. If several programs share the name, or if you use Bun with an empty `PATH`, set `command` to the absolute path you trust. On Unix, the CLI only prints a fingerprint for a recognized native executable (ELF or Mach-O). Direct scripts, including scripts without a `#!` line, do not receive automatic trace context. Set `command` to the interpreter’s absolute path and pass the script in `args`.

Changing or removing a stdio launch clears a fingerprint in the file you edit, even when that file owns only part of the launch. A fingerprint in another file stays in place. If an `$include` also defines a fingerprint for the same server, OpenClaw keeps the root override so the included fingerprint cannot authorize the replacement. This applies even when both fingerprints match. Restoring the exact original launch can resume sharing under a retained fingerprint. To prevent that, remove the fingerprint before editing the launch. If both files define it, remove the included grant first, then the root override.

Automatic forwarding for connection handshakes, subscription setup and detached task polling also requires the full-context opt-in. Both transports keep an existing `traceparent` and only add automatic context for sampled, recording spans.

The [CLI backend loopback bridge](/gateway/cli-backends#bundle-mcp-overlays) makes the active turn's trace available to plugin tool handlers. A plugin can use the diagnostic SDK to continue that trace on downstream requests. The bridge uses the Gateway's turn context, not trace headers supplied by the caller. Connections reused by another turn do not carry over the previous trace. Automatic forwarding from the bridge to another MCP server requires `mcp.traceContextTargets`. A `traceparentOrigins` entry alone does not opt in loopback calls.

With `OPENCLAW_OTEL_PRELOADED=1`, OpenClaw cannot verify that the external SDK exports spans. It does not add automatic MCP trace context in that mode.

## Control UI browser telemetry

With [`diagnostics.otel.controlUi`](/gateway/opentelemetry/configuration#trace-the-control-ui) on, the browser sends spans, JS errors, web vitals and session events. It never sends console output, input values, message or tool content, or element text.

Before export, the Gateway removes URL query strings and fragments, replaces session names, keys and IDs in URL paths with `:id`, and drops session-key attributes.

JS error messages can quote user input. They are exported only with `captureContent`. Secrets are then redacted, but other text is not.

## Privacy and content capture

By default, spans, metrics and logs contain **no** prompt text, replies, tool inputs or outputs, log bodies, sender IDs, session IDs or session keys. They contain names, sizes, timings, error categories and hashed request IDs. Talk metrics never contain transcripts, audio or call IDs.

Model server addresses are off by default, even with content capture on. Set `diagnostics.otel.captureModelServerAddress: true` only if trace readers may see private hostnames and IP addresses. This adds the hostname or IP reported by the transport to `server.address` on request spans, without credentials, port, path or query. A request override can select a different host from the catalog. Unknown endpoints are omitted. It does not enable content capture or add metric labels.

Set `diagnostics.otel.captureContent: true` only when your collector and its retention policy are approved for prompts, replies and tool data. It then exports:

| Content                                                                      | Where                                                                         |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Model input and output messages, tool definitions                            | Model-call spans                                                              |
| Tool inputs: `openclaw.content.tool_input`, `gen_ai.tool.call.arguments`     | Tool spans, built-in runtime only                                             |
| Tool outputs: `openclaw.content.tool_output`, `gen_ai.tool.call.result`      | Completed tool spans, built-in runtime only                                   |
| Turn prompt and final answer: `input.value`, `output.value`                  | `openclaw.message.processed`, `openclaw.harness.run` and `openclaw.run` spans |
| Assistant commentary between tool calls, up to 16,384 characters             | `openclaw.agent.commentary` events                                            |
| Log bodies and attributes, which can include sender IDs and raw session keys | Log records                                                                   |
| Session ID                                                                   | See [Session identity](#session-identity)                                     |

Exported text is redacted for secrets and has size limits. System prompts, model thinking, and inline images over 128 KiB are never exported. Tool calls from external harnesses such as Codex and Claude CLI export no content.

Skill spans can include a SHA-256 fingerprint of the skill instructions, even with content capture off. Anyone with the same skill text can recognize it.

## Session identity

With `captureContent: true`, run, message, model, harness, tool and skill spans also carry the session ID:

- `gen_ai.conversation.id`, which Langfuse, LangWatch, Phoenix and others use to group a conversation
- `openclaw.session.id`, the same value

The session ID stays the same after `/new`, so those turns stay in one conversation. It is not the session key, and metrics never carry it.
