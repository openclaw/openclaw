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

With tracing on, OpenClaw also sends its own `traceparent` header on outbound model requests. It replaces any `traceparent` that a plugin or provider option sets.

## MCP tool calls

The built-in agent can send the trace and span IDs of an MCP tool call to a trusted server and its proxies. This is off by default. To opt in, enable trace export through `diagnostics-otel` and map the server name to its exact HTTP(S) origin in the Gateway config:

```json5
{ mcp: { traceparentOrigins: { docs: "https://mcp.example.test" } } }
```

Use the origin only, without a path or credentials. The name and origin must match a current `mcp.servers` entry in the Gateway config. A server record alone, a bundle manifest or a node-host setting cannot grant this permission. OpenClaw adds `traceparent` only for sampled, recording spans on Streamable HTTP and SSE resource POSTs to that origin. It checks the method and origin again on each redirect. If a connection resolver selects a different origin, the call proceeds without an automatic trace header. It skips GET streams and OAuth requests, keeps any existing `traceparent`, and never adds `tracestate`.

The [CLI backend loopback bridge](/gateway/cli-backends#bundle-mcp-overlays) does not forward the CLI run’s `traceparent`. This includes Claude CLI with `tools.exec.host: "node"`, even when the Gateway connects to an opted-in MCP server.

With `OPENCLAW_OTEL_PRELOADED=1`, OpenClaw cannot verify that the external SDK exports spans. It does not add an automatic MCP trace header in that mode.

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
