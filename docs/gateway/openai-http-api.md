---
summary: "Expose an OpenAI-compatible /v1/chat/completions HTTP endpoint from the Gateway"
read_when:
  - Integrating tools that expect OpenAI Chat Completions
title: "OpenAI chat completions"
---

The Gateway can serve a small OpenAI-compatible Chat Completions surface. It is **disabled by default**.

Once enabled, it serves all of these on the same port as the Gateway (WS + HTTP multiplex):

| Method | Path                   |
| ------ | ---------------------- |
| POST   | `/v1/chat/completions` |
| GET    | `/v1/models`           |
| GET    | `/v1/models/{id}`      |
| POST   | `/v1/embeddings`       |

`POST /v1/responses` is enabled separately. See [OpenResponses API](/gateway/openresponses-http-api). Enabling that endpoint alone also serves the model and embedding routes above, so leaving `chatCompletions.enabled` off does not close them.

Requests run as normal agent runs, with the same routing, permissions and config as `openclaw agent`.

## Enabling the endpoint

```json5
{
  gateway: {
    http: {
      endpoints: {
        chatCompletions: { enabled: true },
      },
    },
  },
}
```

Set `enabled: false` (or omit it) to disable.

## Security boundary (important)

Treat this endpoint as **full operator access** to the Gateway:

- A Gateway token or password used here is an owner credential, not a per-user scope.
- If the target agent's policy allows sensitive tools, callers can use them.
- Keep the endpoint on loopback, a tailnet or private ingress. Do not expose it to the public internet.

What each caller gets:

| Auth path                                                       | Access                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Token or password (`Authorization: Bearer ...`)                 | Gateway owner. Gets every default operator scope: `operator.admin`, `operator.approvals`, `operator.pairing`, `operator.questions`, `operator.read`, `operator.talk.secrets`, `operator.write`. Includes owner-only tools, GitHub PR actions and skill authoring. `x-openclaw-scopes` is ignored. |
| Trusted proxy, or `gateway.auth.mode="none"` on private ingress | Uses `x-openclaw-scopes` when sent, otherwise the default operator scopes. A caller that narrows its scopes without `operator.admin` is not an owner and cannot use owner controls such as `x-openclaw-model`.                                                                                    |

See [Operator scopes](/gateway/operator-scopes), [Security](/gateway/security), and [Remote access](/gateway/remote).

## Authentication

Uses the Gateway auth configuration (see [Trusted proxy auth](/gateway/trusted-proxy-auth) for that mode's details):

| Mode                                | How to authenticate                                                                                                                                                                     |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gateway.auth.mode="token"`         | `Authorization: Bearer <token>`. Set via `gateway.auth.token` or `OPENCLAW_GATEWAY_TOKEN`.                                                                                              |
| `gateway.auth.mode="password"`      | `Authorization: Bearer <password>`. Set via `gateway.auth.password` or `OPENCLAW_GATEWAY_PASSWORD`.                                                                                     |
| `gateway.auth.mode="trusted-proxy"` | Route through the configured identity-aware proxy; it injects the required identity headers. Same-host loopback proxies need explicit `gateway.auth.trustedProxy.allowLoopback = true`. |
| `gateway.auth.mode="none"`          | No auth header required (private ingress only).                                                                                                                                         |

Notes:

- Same-host callers that bypass the proxy on a `trusted-proxy` gateway can fall back to `gateway.auth.password` / `OPENCLAW_GATEWAY_PASSWORD` directly. Any `Forwarded`, `X-Forwarded-*`, or `X-Real-IP` header evidence keeps the request on the trusted-proxy path instead.
- If `gateway.auth.rateLimit` is configured and too many auth attempts fail, the endpoint returns `429` with a `Retry-After` header.

## When to use this endpoint

- Prefer this over adding a new built-in channel when your integration is just another operator/client surface for the same gateway.
- For native mobile clients that connect directly to a remote gateway, prefer [WebChat](/web/webchat) or the [Gateway Protocol](/gateway/protocol) with the paired-device bootstrap/device-token flow, so the device does not need a shared HTTP token/password.
- Build a channel plugin instead when integrating an external messaging network with its own users, rooms, webhook delivery, or outbound transport. See [Building plugins](/plugins/building-plugins).

## Agent-first model contract

OpenClaw treats the OpenAI `model` field as an **agent target**, not a raw provider model id.

| `model` value                                | Routes to                                                                                                                |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `openclaw`                                   | Configured default agent                                                                                                 |
| `openclaw/default`                           | Configured default agent (stable alias; safe to hardcode even if the real default agent id changes between environments) |
| `openclaw/<agentId>` or `openclaw:<agentId>` | Specific agent                                                                                                           |
| `agent:<agentId>`                            | Specific agent (compatibility alias)                                                                                     |

Optional request headers:

| Header                                          | Effect                                                                                                                               |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `x-openclaw-model: <provider/model-or-bare-id>` | Overrides the agent's model. Trusted-proxy and no-auth callers need `operator.admin`, otherwise `403 missing scope: operator.admin`. |
| `x-openclaw-agent-id: <agentId>`                | Selects the agent.                                                                                                                   |
| `x-openclaw-session-key: <sessionKey>`          | Selects the session. Reserved namespaces (`subagent:`, `cron:`, `acp:`) return `400 invalid_request_error`.                          |
| `x-openclaw-message-channel: <channel>`         | Sets the channel context for channel-aware prompts and policies.                                                                     |

`/v1/models` lists agent targets, not provider models or sub-agents. The list and detail routes require `operator.read` or a scope that includes it.

## Session behavior

By default each request starts a new session.

To continue a conversation, send the same OpenAI `user` string on each call. Use one value per conversation thread. An account-level value would share one session across all of that user's conversations. Use `x-openclaw-session-key` only when you need to choose the session key yourself.

If the session is archived, the request fails with HTTP `409` and `invalid_request_error` (streaming requests report the error in the stream). Restore the session in the Control UI, then retry.

### Explicit incognito session continuation

Selecting an incognito session with `x-openclaw-session-key` requires `operator.admin`. Other callers get HTTP `403` with a `forbidden` error. The message is `missing scope: operator.admin`, or, for callers with a user profile, `Incognito session "<sessionKey>" was not found.`

A no-auth request without `x-openclaw-scopes` has the default scopes, so it counts as admin.

## Request limits

| Limit                    | Value                                                                       |
| ------------------------ | --------------------------------------------------------------------------- |
| Request body             | 20 MB                                                                       |
| Body upload time         | 60 seconds, then HTTP `408` (also for `/v1/responses` and `/v1/embeddings`) |
| `image_url` parts        | 8, from the latest user message                                             |
| Total decoded image data | 20 MB                                                                       |

Configure image sources under `gateway.http.endpoints.chatCompletions.images`:

```json5
{
  gateway: {
    http: {
      endpoints: {
        chatCompletions: {
          enabled: true,
          images: {
            allowUrl: false,
            urlAllowlist: ["cdn.example.com", "*.assets.example.com"],
            allowedMimes: [
              "image/jpeg",
              "image/png",
              "image/gif",
              "image/webp",
              "image/heic",
              "image/heif",
            ],
            maxBytes: 10485760,
            maxRedirects: 3,
            timeoutMs: 10000,
          },
        },
      },
    },
  },
}
```

| Key                   | Default             | Description                                  |
| --------------------- | ------------------- | -------------------------------------------- |
| `images.allowUrl`     | `false`             | Accept `image_url` parts that point to a URL |
| `images.urlAllowlist` | unset               | Allowed hosts, exact or `*.` wildcard        |
| `images.allowedMimes` | the six types above | Accepted image types                         |
| `images.maxBytes`     | 10MB                | Size limit per image                         |
| `images.maxRedirects` | 3                   | Redirect limit per URL                       |
| `images.timeoutMs`    | 10s                 | Download timeout                             |

HEIC and HEIF images are converted to JPEG before they reach the provider.

Allowlisting a hostname does not permit private or internal IP addresses. For internet-exposed gateways, also apply network egress controls. See [Security](/gateway/security).

## Chat tool contract

### Supported request fields

| Field                      | Notes                                                                                        |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| `tools`                    | Array of `{ "type": "function", "function": { ... } }`                                       |
| `tool_choice`              | `"auto"`, `"none"`, `"required"`, or `{ "type": "function", "function": { "name": "..." } }` |
| `messages[*].role: "tool"` | Tool result in a follow-up turn                                                              |
| `messages[*].tool_call_id` | The tool call this result answers                                                            |
| `max_completion_tokens`    | Positive integer. Caps completion tokens per model call, reasoning included.                 |
| `max_tokens`               | Positive integer. Legacy name, ignored when `max_completion_tokens` is set.                  |
| `temperature`              | Number 0 to 2                                                                                |
| `top_p`                    | Number 0 to 1                                                                                |
| `frequency_penalty`        | Number -2.0 to 2.0                                                                           |
| `presence_penalty`         | Number -2.0 to 2.0                                                                           |
| `seed`                     | Integer                                                                                      |
| `stop`                     | String, or array of up to 4 non-empty strings                                                |

An invalid value returns `400 invalid_request_error`. Sampling and token fields are passed to the provider on a best-effort basis. Some backends do not support all of them:

- Models served through the OpenAI Responses API ignore `stop`.
- Google models ignore `frequency_penalty` and `presence_penalty`.
- The ChatGPT-based Codex backend ignores `temperature` and `top_p`.

### Unsupported variants

Returns `400 invalid_request_error` for:

- non-array `tools`, non-function tool entries, or missing `tool.function.name`
- `tool_choice` variants such as `allowed_tools` and `custom`
- `tool_choice.function.name` values that do not match a provided tool

With `tool_choice: "required"` or a pinned function, the request fails if the agent does not call a matching tool. This covers only the `tools` you send, not OpenClaw's own agent tools.

### Non-streaming tool response shape

When the agent calls tools, the response uses:

- `choices[0].finish_reason = "tool_calls"`
- `choices[0].message.tool_calls[]` entries with `id`, `type: "function"`, `function.name`, `function.arguments` (JSON string)
- Assistant commentary before the tool call, in `choices[0].message.content` (possibly empty)

If the agent produces neither text nor tool calls, the Gateway returns HTTP `502` with `error.type` set to `api_error`.

### Streaming tool response shape

With `stream: true`, the stream sends an assistant role delta, optional text deltas, one or more `delta.tool_calls` chunks, a final chunk with `finish_reason: "tool_calls"`, then `data: [DONE]`. With a required or pinned tool, text is held until the tool call is confirmed.

### Tool follow-up loop

Run the requested functions, then send a follow-up request that includes the assistant tool-call message plus one `role: "tool"` message per call with the matching `tool_call_id`.

If a tool produces no text, still send its result with `content: ""` or an empty text-part array. Legacy `role: "function"` results may use `content: null` with the function `name`.

## Streaming (SSE)

Set `stream: true` to receive Server-Sent Events:

- `Content-Type: text/event-stream`
- Each event line is `data: <json>`
- Stream ends with `data: [DONE]`

Set `stream_options.include_usage=true` to get a usage chunk before `[DONE]`. When final usage is not available, the chunk is omitted, and so is `usage` in JSON responses.

A failed run, including a timeout, emits an `error` object followed by `[DONE]`. The client may already have received partial content. Timeouts follow the [agent loop](/concepts/agent-loop#timeouts).

Non-streaming errors:

| Response                                                | Cause                                                                                                                  |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `500`                                                   | The run failed. `error.message` has the reason and `error.code` a code when there is one, such as `tool_repeat_limit`. |
| `500`, code `incomplete_turn`                           | The model reached its output limit after using tools. The task did not finish. `error.message` has a summary.          |
| `500 api_error`, `agent run was cancelled`              | The Gateway cancelled the run.                                                                                         |
| `503`, `Retry-After: 1`, code `agent_database_starting` | The Gateway just started. Retry after the delay.                                                                       |

Disconnecting the HTTP client cancels the agent run, streaming or not.

## Open WebUI quick setup

- Base URL: `http://127.0.0.1:18789/v1`
- Docker on macOS base URL: `http://host.docker.internal:18789/v1`
- API key: your Gateway bearer token
- Model: `openclaw/default`

Open WebUI lists `openclaw/default` as the chat model. To use a specific provider model, set it as the agent's default or send `x-openclaw-model`.

Check the connection:

```bash
curl -sS http://127.0.0.1:18789/v1/models \
  -H 'Authorization: Bearer YOUR_TOKEN'
```

The response should list `openclaw/default`.

### Optional: keep one chat and skip background tasks

The setup above works as-is, but Open WebUI starts a new OpenClaw session for every request, and it also asks the model to generate a chat title, tags, and follow-up suggestions. Each of those is a separate agent run, so a single question can leave several OpenClaw chats in the Control UI.

The steps below were verified with Open WebUI v0.14.3 against Gateway 2026.12.24-beta.1, on saved chats. Older Open WebUI releases can forward `{{CHAT_ID}}` literally (v0.8.0 does), which puts every saved chat into one OpenClaw session, so confirm that your version expands chat-ID placeholders in connection headers before using this recipe. Setting names and menu locations also vary between releases; v0.11.4 keeps the generation switches under **Interface**.

To keep one Open WebUI chat in one OpenClaw session and stop those extra runs, change two things in Open WebUI's admin settings:

1. In **Connections**, edit the OpenClaw connection, open **Advanced**, and add this header:

   ```json
   { "x-openclaw-session-key": "{{CHAT_ID}}" }
   ```

   Open WebUI fills `{{CHAT_ID}}` with the current chat, so every message in that chat reuses one session. The header is sent only to the OpenClaw connection, so you do not need Open WebUI's global settings that forward user details to every provider.

2. In **System Model**, turn off **Title Generation**, **Follow Up Generation**, and **Tags Generation**.

With the header set, generation requests sent to the chat's agent can appear in the same session. Sending them to another agent on this Gateway still starts a run here. On v0.14.3, to keep generation enabled without sending these requests to this Gateway, choose a task model served through a connection that does not use it. The three switches apply to all of Open WebUI, so turning them off also stops title, tag, and follow-up generation for its other models.

## Examples

Continue one conversation across calls:

```bash
curl -sS http://127.0.0.1:18789/v1/chat/completions \
  -H 'Authorization: Bearer YOUR_TOKEN' \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "openclaw/default",
    "user": "conv:YOUR_CONVERSATION_ID",
    "messages": [{"role":"user","content":"Summarize my tasks for today"}]
  }'
```

Non-streaming:

```bash
curl -sS http://127.0.0.1:18789/v1/chat/completions \
  -H 'Authorization: Bearer YOUR_TOKEN' \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "openclaw/default",
    "messages": [{"role":"user","content":"hi"}]
  }'
```

Streaming:

```bash
curl -N http://127.0.0.1:18789/v1/chat/completions \
  -H 'Authorization: Bearer YOUR_TOKEN' \
  -H 'Content-Type: application/json' \
  -H 'x-openclaw-model: openai/gpt-5.4' \
  -d '{
    "model": "openclaw/research",
    "stream": true,
    "messages": [{"role":"user","content":"hi"}]
  }'
```

Fetch one model:

```bash
curl -sS http://127.0.0.1:18789/v1/models/openclaw%2Fdefault \
  -H 'Authorization: Bearer YOUR_TOKEN'
```

## Embeddings

```bash
curl -sS http://127.0.0.1:18789/v1/embeddings \
  -H 'Authorization: Bearer YOUR_TOKEN' \
  -H 'Content-Type: application/json' \
  -H 'x-openclaw-model: openai/text-embedding-3-small' \
  -d '{
    "model": "openclaw/default",
    "input": ["alpha", "beta"]
  }'
```

| Field        | Notes                                                                                                                      |
| ------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `model`      | An agent target. Uses that agent's embedding setup. Your operator role must allow the agent.                               |
| `input`      | String or array of strings                                                                                                 |
| `dimensions` | Optional positive integer. Output vector size, for models that support it. Overrides `memory.search.outputDimensionality`. |

Send `x-openclaw-model` to pick another embedding model from the agent's configured embedding provider. You cannot switch providers this way. Model IDs that contain a slash, such as `library/bge-m3` or `hf:org/model`, are accepted.

`usage.prompt_tokens` and `usage.total_tokens` are zero when the provider does not report them.

| Error                                       | Meaning and fix                                                                                                                               |
| ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `400`, code `embedding_dimensions_mismatch` | The model returned a different vector size. Omit `dimensions` and `memory.search.outputDimensionality`, or request a size the model supports. |
| `401 authentication_error`                  | Provider credentials are missing.                                                                                                             |
| `404 invalid_request_error`                 | The provider does not know the model.                                                                                                         |
| `503 api_error`                             | The provider is overloaded.                                                                                                                   |
| `500 api_error`, `internal error`           | Unexpected failure. If embeddings stay blocked for an agent, check the Gateway log and restart the Gateway.                                   |

## Related

- [Configuration reference](/gateway/configuration-reference)
- [Operator scopes](/gateway/operator-scopes)
- [OpenAI](/providers/openai)
