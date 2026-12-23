---
summary: "Hook config: HTTP contract, agent payload, session policy, mapping, retries, and Gmail"
read_when:
  - Wiring an inbound hook endpoint
  - Mapping hook payloads to agents or sessions
  - Tuning hook retries, fan-out, or the Gmail integration
title: "Configuration — hooks"
---

`hooks.*` lets other systems send HTTP requests that wake the agent or start a run. For setup and a first request, see [Webhooks](/automation/cron-jobs#webhooks).

## Hooks

These are HTTP hooks. [Internal hooks](/automation/hooks) (`hooks.internal`, `HOOK.md`) are separate.

```json5
{
  hooks: {
    enabled: true,
    token: "<long-random-hook-token>",
    path: "/hooks",
    allowedAgentIds: ["main"],
    allowRequestSessionKey: false,
  },
}
```

Replace `main` with your agent.

<Warning>
A hook token lets anyone who has it start runs. Treat the content they send as untrusted, and restrict the target agent's tools and workspace.
</Warning>

| Key                         | Default                        | Description                                                                                        |
| --------------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------- |
| `enabled`                   | `false`                        | Turn on the HTTP endpoints. Requires `token`.                                                      |
| `token`                     | unset                          | Shared secret. Use a long random value that you use nowhere else. SecretRefs are not supported.    |
| `path`                      | `/hooks`                       | Base path. `/` is rejected.                                                                        |
| `allowedAgentIds`           | all                            | Agents that hooks can use. `[]` allows none.                                                       |
| `defaultSessionKey`         | unset                          | Session key when the request and mapping give none. Otherwise a new `hook:<uuid>` is used.         |
| `allowRequestSessionKey`    | `false`                        | Accept session keys that come from the request.                                                    |
| `allowedSessionKeyPrefixes` | all                            | Prefixes that session keys must start with. Ignores case. An empty list allows all.                |
| `presets`                   | `[]`                           | Built-in mappings, used after your own. Available: `"gmail"`.                                      |
| `mappings`                  | `[]`                           | Your mappings. The first match wins. See [Mapping details](/gateway/config-hooks#mapping-details). |
| `transformsDir`             | `~/.openclaw/hooks/transforms` | Folder for transform modules. It must stay inside the default folder.                              |
| `gmail`                     | unset                          | See [Gmail integration](/gateway/config-hooks#gmail-integration).                                  |

- Do not reuse the Gateway token or password. `openclaw security audit` reports this as critical. `openclaw doctor --fix` creates a new hook token; then update every sender.
- If `token` refers to an environment variable that is not set, HTTP hooks stay off and the Gateway logs a warning. Set the variable for the Gateway service, then restart. `openclaw doctor` reports it, but your shell and the service can have different environments.
- When `token` is `${NAME}`, commands the agent runs do not see `NAME`. MCP servers, plugin processes, and ACP harnesses still can.

### Hook HTTP contract

Send `POST` with a JSON body. The paths below assume `hooks.path: "/hooks"`.

Authenticate with `Authorization: Bearer <token>` or `x-openclaw-token`. A `token` query parameter is rejected with `400`. After 20 failures in 60 seconds, a client gets `429` with `Retry-After`. This includes loopback. Behind a proxy, configure trusted proxies so that clients are told apart.

Bodies are limited to 1 MiB and must arrive within 30 seconds. Gmail has a larger limit.

| Endpoint             | Request and response                                                                                                                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /hooks/wake`   | Requires `text`. Optional `mode` (`"now"` or `"next-heartbeat"`), `agentId`, and `sessionKey`. Returns `200 { ok: true, mode, eventOutcome }`. `eventOutcome` is `"queued"`, or `"coalesced"` when the same wake is already waiting. |
| `POST /hooks/agent`  | Takes the [agent payload](/gateway/config-hooks#hook-agent-payload). Returns `200 { ok: true, runId }` when the run is accepted, or waits for the result with `waitForCompletion: true`.                                             |
| `POST /hooks/<name>` | Runs the first matching mapping. Returns `404` when none matches and `204` when it produces no action. For several runs, see [fan-out](/gateway/config-hooks#hook-retries-and-fan-out).                                              |

`mode` and `wakeMode` default to `"now"`. Unknown values return `400`.

| Status | Meaning                                                                                                                 |
| ------ | ----------------------------------------------------------------------------------------------------------------------- |
| `400`  | Invalid JSON, payload, session key, agent, or destination. Read `error`.                                                |
| `401`  | Missing or wrong token.                                                                                                 |
| `404`  | No hook at that path.                                                                                                   |
| `405`  | Wrong method. Use `POST`.                                                                                               |
| `408`  | The body took too long to arrive.                                                                                       |
| `409`  | The target session changed or cannot accept work.                                                                       |
| `413`  | The body is too large.                                                                                                  |
| `429`  | Too many failed sign-ins. Wait for `Retry-After`.                                                                       |
| `500`  | A mapping or transform failed. Check the Gateway log.                                                                   |
| `502`  | The run could not be prepared.                                                                                          |
| `503`  | A single run was not accepted within 15 seconds and was canceled, or the Gateway is restarting (`gateway_unavailable`). |

Agent errors use `{ ok: false, error, runId? }`. Other errors can be plain text.

`200` means the run was accepted. It does not mean the agent finished or a message was delivered. See [hook verification](/automation/cron-jobs#verify-and-troubleshoot-hook-requests).

### Hook agent payload

| Field               | Default              | Description                                                                                            |
| ------------------- | -------------------- | ------------------------------------------------------------------------------------------------------ |
| `message`           | required             | Text for the agent. It is marked as external content.                                                  |
| `name`              | `"Hook"`             | Label for logs and events.                                                                             |
| `agentId`           | default agent        | A configured agent.                                                                                    |
| `sessionKey`        | default or generated | Requires `allowRequestSessionKey`.                                                                     |
| `sessionMode`       | `"isolated"`         | `"isolated"` starts a new session. `"persistent"` reuses the session.                                  |
| `idempotencyKey`    | unset                | Prevents duplicate runs when you retry. See [retries](/gateway/config-hooks#hook-retries-and-fan-out). |
| `waitForCompletion` | `false`              | Keep the request open and return `completion`. Direct `/agent` requests only.                          |
| `wakeMode`          | `"now"`              | When to announce the result: `"now"` or `"next-heartbeat"`. The run itself starts right away.          |
| `deliver`           | `true`               | `false` does not announce a successful result.                                                         |
| `channel`, `to`     | unset                | Where to send the result. Set both or neither. `"last"` is not accepted.                               |
| `accountId`         | channel default      | Account to send from. Requires `channel` and `to`.                                                     |
| `model`, `thinking` | agent defaults       | Overrides for this run. The model must be allowed.                                                     |
| `timeoutSeconds`    | agent timeout        | Turn timeout in whole seconds.                                                                         |

Without `channel` and `to`, the result can appear as an event in the agent's main session.

`deliver: false` does not stop the agent from using messaging tools. Restrict those in the agent's tool policy.

### Hook session and agent policy

The agent must pass `allowedAgentIds`. If the session store belongs to one agent (`agents.defaults.sessionStore.agentId`), only that agent can be used.

The session key comes from the request or mapping, then `defaultSessionKey`, then a new `hook:<uuid>`. Every key must match `allowedSessionKeyPrefixes`, including the default. Without a default, allow `hook:`.

| Request                                                           | What it needs                                                                    |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `/agent` with `sessionMode: "persistent"`                         | A `sessionKey` in the request, `allowRequestSessionKey: true`, and a prefix list |
| Persistent mapping                                                | A `sessionKey` in the mapping, or `defaultSessionKey`                            |
| Mapping with a templated `sessionKey`, including the Gmail preset | `allowRequestSessionKey: true` and a prefix list                                 |
| `/wake` with a `sessionKey`                                       | `mode: "now"`, `allowRequestSessionKey: true`, and an allowed prefix             |

Without a key, `/wake` uses the agent's main session.

- Isolated sessions stay readable until `cron.sessionRetention` expires (24 hours by default).
- Runs with the same session key happen one at a time, even in isolated mode. With a fixed `defaultSessionKey`, a long run can cause later requests to time out with `503`.
- `sessionMode` controls conversation history. It does not restrict tools.

### Mapping details

Mappings turn a request to `/hooks/<name>` into a wake or an agent run. They are tried in order, before `presets`. Only the first match is used. When you set both `match` fields, both must match.

| Field                        | Default                     | Description                                                                      |
| ---------------------------- | --------------------------- | -------------------------------------------------------------------------------- |
| `id`                         | `mapping-<index>`           | Name shown in records.                                                           |
| `match.path`                 | any                         | Path after `hooks.path`. `gmail` matches `/hooks/gmail`.                         |
| `match.source`               | any                         | Exact value of the payload's `source` field.                                     |
| `action`                     | `"agent"`                   | `"agent"` or `"wake"`.                                                           |
| `wakeMode`                   | `"now"`                     | `"now"` or `"next-heartbeat"`.                                                   |
| `name`                       | `"Hook"`                    | Label. Accepts templates.                                                        |
| `agentId`                    | default agent               | Target agent. An unknown id falls back to the default agent.                     |
| `sessionKey`                 | default or generated        | Session key. Accepts templates.                                                  |
| `sessionMode`                | `"isolated"`                | `"isolated"` or `"persistent"`.                                                  |
| `messageTemplate`            | empty                       | Text for the agent. The final message cannot be empty.                           |
| `textTemplate`               | empty                       | Text for a wake. It cannot be empty. Do not include untrusted content.           |
| `forEach`                    | unset                       | Name of a top-level array in the payload. Starts one action per item, up to 200. |
| `deliver`                    | `true`                      | Announce the result.                                                             |
| `channel`                    | `"last"`                    | Channel id or `"last"`.                                                          |
| `to`                         | unset                       | Recipient. Accepts templates. Set it together with `channel`.                    |
| `model`, `thinking`          | agent defaults              | Overrides. Accept templates.                                                     |
| `timeoutSeconds`             | agent timeout               | Turn timeout.                                                                    |
| `allowUnsafeExternalContent` | `false`                     | Dangerous: sends the content without marking it as external.                     |
| `transform.module`           | unset                       | JS or TS module inside `transformsDir`. Use a relative path.                     |
| `transform.export`           | `default`, then `transform` | Function to call.                                                                |

Templates can use `{{payload.field}}` or `{{field}}`, `{{messages[0].subject}}`, `{{headers.x-event-type}}`, `{{query.kind}}`, `{{path}}`, and `{{now}}`. Missing values become empty text. Objects become JSON.

**Transforms** are code that builds the action. They receive `{ payload, headers, url, path }` and return changes to it: `kind: "agent"` with `message`, or `kind: "wake"` with `text`. Return `null` to skip.

- Transforms run as trusted Gateway code, not in the agent's sandbox.
- A session key from a transform counts as coming from the request. Set `sessionKeySource: "static"` only for a fixed key, never for one built from the payload.
- Edited transforms load when the hook config reloads.

### Hook retries and fan-out

To retry safely, send an `Idempotency-Key` header, an `X-OpenClaw-Idempotency-Key` header, or `idempotencyKey` in the payload. If you send several, the first in that order wins. Keys can be up to 256 characters.

A retry returns the first result only if the token, path, message, and routing are the same. Results are remembered for 5 minutes after the run ends. A Gateway restart clears them, so a retry after that can start a second run.

With `waitForCompletion: true`, the response includes `completion`:

| Field                            | Values                                                 |
| -------------------------------- | ------------------------------------------------------ |
| `status`                         | `ok`, `error`, or `skipped`                            |
| `replyDisposition`               | `visible`, `silent`, or `empty`                        |
| `delivered`, `deliveryAttempted` | Present when known                                     |
| `deliveryError`                  | `"delivery-failed"`                                    |
| `deliverySuppressionReason`      | `empty`, `silent`, `heartbeat`, or `channel_transform` |

A run that fails after it was accepted still returns HTTP `200`. The reply text is never included.

With `forEach`, templates see one array item at a time, as an array with that single item. An empty or missing array returns `204`. Items after the first **200** are dropped with a log warning, so split larger batches.

The request waits up to 8 seconds for the runs to be accepted. When all are, it returns:

```json
{
  "ok": true,
  "runId": "<first-hook-request-run-id>",
  "runIds": ["<hook-request-run-id-1>", "<hook-request-run-id-2>"],
  "dispatched": 2
}
```

A batch with one item returns `{ ok: true, runId }`. If some items fail or are still pending, the response is an error with `ok: false`, the accepted `runIds`, and up to five messages in `errors`. Pending items can still run after that.

You can repeat an identical batch: agent runs that were already accepted are not started again while they are remembered. Wake actions have no such protection and are sent again. When a mapping sends wakes, the response also includes `eventOutcome`: `"queued"` if any was accepted, otherwise `"coalesced"`.

### Gmail integration

The Gmail preset handles `/hooks/gmail` and starts one isolated run per message.

<Warning>
Set up the [restricted Gmail reader](/automation/cron-jobs#configure-a-restricted-gmail-reader-recommended) before you connect untrusted mail. Without a mapping `agentId`, email goes to your default agent with all its tools. The setup command configures only the connection.
</Warning>

The preset uses a templated session key. Set `allowRequestSessionKey: true` and `allowedSessionKeyPrefixes: ["hook:gmail:"]` with a `defaultSessionKey` that matches, or allow `"hook:"`. To keep request keys off, add your own mapping with a fixed `sessionKey`.

```json5
{
  hooks: {
    gmail: {
      account: "reader@example.com",
      topic: "projects/<project-id>/topics/gog-gmail-watch",
      subscription: "gog-gmail-watch-push",
      pushToken: "<separate-random-push-token>",
      hookUrl: "http://127.0.0.1:18789/hooks/gmail",
      includeBody: true,
      maxBytes: 20000,
      renewEveryMinutes: 720,
      serve: { bind: "127.0.0.1", port: 8788, path: "/" },
      tailscale: { mode: "funnel", path: "/gmail-pubsub" },
      model: "openai/gpt-6-astra",
      thinking: "high",
    },
  },
}
```

| `hooks.gmail` key            | Default                      | Description                                                                                |
| ---------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------ |
| `account`                    | required                     | Gmail account already signed in with `gog`.                                                |
| `label`                      | `"INBOX"`                    | Label to watch. Spam, trash, drafts, and sent mail are excluded.                           |
| `topic`                      | required                     | Full Pub/Sub topic path. Setup can create it.                                              |
| `subscription`               | `"gog-gmail-watch-push"`     | Pub/Sub subscription.                                                                      |
| `pushToken`                  | required                     | Secret for incoming pushes. Separate from `hooks.token`. Setup creates one.                |
| `hookUrl`                    | local Gateway `/hooks/gmail` | Where the watcher sends mail.                                                              |
| `includeBody`                | `true`                       | Include body text.                                                                         |
| `maxBytes`                   | `20000`                      | Body limit per message.                                                                    |
| `renewEveryMinutes`          | `720`                        | How often the watch is renewed.                                                            |
| `serve.bind`, `serve.port`   | `"127.0.0.1"`, `8788`        | Watcher address.                                                                           |
| `serve.path`                 | `"/gmail-pubsub"`            | Watcher path. Becomes `/` behind Tailscale unless you set `tailscale.target`.              |
| `tailscale.mode`             | `"off"`                      | `"off"`, `"serve"`, or `"funnel"`. Setup uses `"funnel"`.                                  |
| `tailscale.path`             | serve path                   | Public path.                                                                               |
| `tailscale.target`           | local watcher                | Port, `host:port`, or URL.                                                                 |
| `model`                      | agent default                | Model for Gmail runs. A mapping's `model` wins.                                            |
| `thinking`                   | agent default                | `"off"`, `"minimal"`, `"low"`, `"medium"`, or `"high"`.                                    |
| `allowUnsafeExternalContent` | `false`                      | Dangerous: sends email without marking it as external. Leave it off for untrusted inboxes. |

Requests to the Gmail path can be up to 32 MiB, depending on `maxBytes`.

With `hooks.enabled` and `hooks.gmail.account` set, the Gateway starts `gog gmail watch serve` and renews the watch. Do not start a second watcher on the same port. Set `OPENCLAW_SKIP_GMAIL_WATCHER=1` to stop the Gateway from starting one.

Use Gog v0.48.0 or newer. Older versions put tokens in process arguments, where other local users can see them. After you upgrade Gog, restart the Gateway. See [compatibility and upgrades](/cli/webhooks#webhooks-gmail-run). Setup output can also contain tokens.

To confirm that mail is processed, check [the reader's logs and output](/automation/cron-jobs#verify-the-reader-boundary). If the reader hands work to another agent, limit [`tools.agentToAgent`](/gateway/config-tools#tools-agenttoagent) with `allow`, or turn it off. See also [Prompt injection](/gateway/security/prompt-injection) and [per-agent sandbox and tools](/tools/multi-agent-sandbox-tools).
