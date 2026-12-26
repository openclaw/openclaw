---
summary: "Expose an OpenResponses-compatible /v1/responses HTTP endpoint from the Gateway"
read_when:
  - Integrating clients that speak the OpenResponses API
  - You want item-based inputs, client tool calls, or SSE events
title: "OpenResponses API"
---

The Gateway can serve an OpenResponses-compatible `POST /v1/responses` endpoint. It is **disabled by default** and shares the Gateway port: `http://<gateway-host>:<port>/v1/responses`.

Requests run as normal agent runs, with the same routing, permissions and config as `openclaw agent`.

Set `gateway.http.endpoints.responses.enabled: true` to turn it on. This also serves `GET /v1/models`, `GET /v1/models/{id}` and `POST /v1/embeddings`. `POST /v1/chat/completions` is enabled separately. See [OpenAI Chat Completions](/gateway/openai-http-api).

## Authentication, security, and routing

Treat the endpoint as full operator access to the Gateway. Token and password callers act as the Gateway owner.

Authentication, scopes, agent selection and the `x-openclaw-*` headers work as they do for [OpenAI Chat Completions](/gateway/openai-http-api#authentication). See its [security boundary](/gateway/openai-http-api#security-boundary-important) and [agent targets and headers](/gateway/openai-http-api#agent-first-model-contract).

## Session behavior

By default each request starts a new session. There are three ways to continue one:

- Send the same `user` string on each call.
- Send `previous_response_id` with only the new input items. The request must come from the same caller, for the same agent and the same `x-openclaw-session-key`.
- Send `x-openclaw-session-key` to choose the session yourself.

`previous_response_id` works for up to 30 days, for the newest 5,000 responses on the Gateway. An unknown, expired or out-of-scope ID returns HTTP `400` with `invalid_request_error`. To recover, resend the full input history without `previous_response_id`.

If the session is archived, the request fails with HTTP `409` and `invalid_request_error`. Restore the session in the Control UI, then retry.

Right after a Gateway start, a request can fail with HTTP `503`, `Retry-After: 1` and code `agent_database_starting`. Retry after the delay. Streaming requests report these errors in the stream.

### Explicit incognito session continuation

Response IDs from incognito sessions do not work as `previous_response_id`. Continue the session with the same `x-openclaw-session-key` while it is alive.

This requires `operator.admin`. Other callers get HTTP `403`. See [incognito sessions in Chat Completions](/gateway/openai-http-api#explicit-incognito-session-continuation).

## Request shape

| Field                                                            | Support                                                                                                                        |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `input`                                                          | String or array of item objects.                                                                                               |
| `instructions`                                                   | Merged into the system prompt.                                                                                                 |
| `tools`                                                          | Client tool definitions (function tools).                                                                                      |
| `tool_choice`                                                    | `"auto"`, `"none"`, `"required"`, or `{ "type": "function", "name": "..." }` to filter or require client tools.                |
| `stream`                                                         | Enables SSE streaming.                                                                                                         |
| `max_output_tokens`                                              | Best-effort output limit (provider dependent).                                                                                 |
| `temperature`                                                    | Best-effort sampling temperature. Ignored by the ChatGPT-based Codex Responses backend, which uses fixed server-side sampling. |
| `top_p`                                                          | Best-effort nucleus sampling. Same Codex Responses caveat as `temperature`.                                                    |
| `user`                                                           | Stable session routing.                                                                                                        |
| `previous_response_id`                                           | Session continuity (see above).                                                                                                |
| `max_tool_calls`, `reasoning`, `metadata`, `store`, `truncation` | Accepted but currently ignored.                                                                                                |

## Items (input)

### `message`

Roles: `system`, `developer`, `user`, `assistant`.

- `system` and `developer` are appended to the system prompt.
- The most recent `user` or `function_call_output` item becomes the "current message."
- Earlier user/assistant messages are included as history for context.

### `function_call_output` (turn-based tools)

Send tool results back to the model:

```json
{
  "type": "function_call_output",
  "call_id": "call_123",
  "output": "{\"temperature\": \"72F\"}"
}
```

### `reasoning` and `item_reference`

Accepted for schema compatibility but ignored when building the prompt.

## Tools (client-side function tools)

Provide tools with `tools: [{ type: "function", name, description?, parameters? }]`.

If the agent calls a tool, the response contains a `function_call` output item. Send a follow-up request with `function_call_output` to continue the turn. If the tool produced no text, send `output: ""` with its `call_id`.

If you manage history yourself, append `response.output` to `input`, then add the new items. Keep the returned assistant metadata and function-call IDs, names and arguments unchanged.

With `tool_choice: "required"` or a pinned function, the request fails if the agent does not call a matching tool: `502` with an `api_error`, or a `response.failed` event when streaming.

## Images (`input_image`)

Supports base64 or URL sources:

```json
{
  "type": "input_image",
  "source": { "type": "url", "url": "https://example.com/image.png" }
}
```

Accepts JPEG, PNG, GIF, WebP, HEIC and HEIF up to 10MB by default. HEIC and HEIF are converted to JPEG before they reach the provider.

## Files (`input_file`)

Supports base64 or URL sources:

```json
{
  "type": "input_file",
  "source": {
    "type": "base64",
    "media_type": "text/plain",
    "data": "SGVsbG8gV29ybGQh",
    "filename": "hello.txt"
  }
}
```

Accepts plain text, Markdown, HTML, CSV, JSON and PDF up to 5MB by default.

- File content goes into the **system prompt**, not the user message, and is not saved in session history.
- Text downloaded from a URL is marked as untrusted external content. Text sent in the request is not marked.
- PDFs are read as text first. If a PDF has little text, its first pages are sent as images. This uses the bundled `document-extract` plugin.
- A file that exceeds the page, text or image limits is cut, and the model sees a `[Partial document: ...]` marker.

## File + image limits

The request body limit is 20 MB, with 60 seconds to upload it. Slower uploads return HTTP `408`. Configure file and image sources under `gateway.http.endpoints.responses`:

```json5
{
  gateway: {
    http: {
      endpoints: {
        responses: {
          enabled: true,
          maxUrlParts: 8,
          files: {
            allowUrl: true,
            urlAllowlist: ["cdn.example.com", "*.assets.example.com"],
            allowedMimes: [
              "text/plain",
              "text/markdown",
              "text/html",
              "text/csv",
              "application/json",
              "application/pdf",
            ],
            maxBytes: 5242880,
            maxChars: 60000,
            maxRedirects: 3,
            timeoutMs: 10000,
            pdf: {
              maxPages: 4,
              maxPixels: 4000000,
              minTextChars: 200,
            },
          },
          images: {
            allowUrl: true,
            urlAllowlist: ["images.example.com"],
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

| Key                                         | Default         | Description                                                                                         |
| ------------------------------------------- | --------------- | --------------------------------------------------------------------------------------------------- |
| `maxUrlParts`                               | 8               | URL-based file and image parts per request                                                          |
| `files.allowUrl`, `images.allowUrl`         | `true`          | Accept URL sources. Set to `false` to disable URL fetches.                                          |
| `files.urlAllowlist`, `images.urlAllowlist` | unset           | Allowed hosts: exact, or `*.` for subdomains (not the apex). Unset or empty allows any public host. |
| `files.allowedMimes`, `images.allowedMimes` | the types above | Accepted types                                                                                      |
| `files.maxBytes`                            | 5MB             | Size limit per file                                                                                 |
| `files.maxChars`                            | 60k             | Text limit per file                                                                                 |
| `files.maxRedirects`                        | 3               | Redirect limit per URL                                                                              |
| `files.timeoutMs`                           | 10s             | Download timeout                                                                                    |
| `files.pdf.maxPages`                        | 4               | Pages read from a PDF                                                                               |
| `files.pdf.maxPixels`                       | 4,000,000       | Pixel limit for rendered pages                                                                      |
| `files.pdf.minTextChars`                    | 200             | Below this much text, pages are sent as images                                                      |
| `images.maxBytes`                           | 10MB            | Size limit per image                                                                                |
| `images.maxRedirects`                       | 3               | Redirect limit per URL                                                                              |
| `images.timeoutMs`                          | 10s             | Download timeout                                                                                    |

Allowlists are also checked on redirects. Allowlisting a hostname does not permit private or internal IP addresses. For internet-exposed gateways, also apply network egress controls. See [Security](/gateway/security).

## Streaming (SSE)

Set `stream: true` to receive Server-Sent Events:

- `Content-Type: text/event-stream`
- Each event line is `event: <type>` and `data: <json>`
- Stream ends with `data: [DONE]`
- While the agent is silent, the Gateway sends an SSE comment line (`: keepalive`) every 15 seconds so idle-timeout proxies and clients keep the connection open; clients should ignore comment lines

Event types: `response.created`, `response.in_progress`, `response.output_item.added`, `response.content_part.added`, `response.output_text.delta`, `response.output_text.done`, `response.content_part.done`, `response.output_item.done`, `response.completed`, `response.incomplete` (output token limit reached), `response.failed` (error).

A failed run, including a timeout, emits `response.failed` followed by `[DONE]`. The client may already have received partial content. Timeouts follow the [agent loop](/concepts/agent-loop#timeouts).

A reply cut off by the output token limit has `status: "incomplete"` and `incomplete_details: { "reason": "max_output_tokens" }`.

If the limit is reached after tool work and before an answer, the response is `status: "failed"` with code `incomplete_turn` (HTTP `500` when not streaming). It may include a summary of the work so far. The task did not finish.

Disconnecting the HTTP client cancels the agent run, streaming or not. If the Gateway cancels the run, the response fails with the message `agent run was cancelled` (HTTP `500` when not streaming).

## Usage

`usage` holds the token counts the provider reported. It is omitted when final counts are not available.

## Errors

Errors use a JSON object like:

```json
{ "error": { "message": "...", "type": "invalid_request_error" } }
```

Common cases: `400` invalid request body, `401` missing/invalid auth, `403` missing operator scope, `405` wrong method, `429` too many failed auth attempts (with `Retry-After`).

## Examples

Non-streaming:

```bash
curl -sS http://127.0.0.1:18789/v1/responses \
  -H 'Authorization: Bearer YOUR_TOKEN' \
  -H 'Content-Type: application/json' \
  -H 'x-openclaw-agent-id: main' \
  -d '{
    "model": "openclaw",
    "input": "hi"
  }'
```

Streaming:

```bash
curl -N http://127.0.0.1:18789/v1/responses \
  -H 'Authorization: Bearer YOUR_TOKEN' \
  -H 'Content-Type: application/json' \
  -H 'x-openclaw-agent-id: main' \
  -d '{
    "model": "openclaw",
    "stream": true,
    "input": "hi"
  }'
```

## Related

- [OpenAI chat completions](/gateway/openai-http-api)
- [Operator scopes](/gateway/operator-scopes)
- [OpenAI](/providers/openai)
