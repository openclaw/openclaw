---
summary: "Storage errors, missing replies, and dashboard or Control UI connectivity and auth codes"
title: "Agent replies and Control UI"
sidebarTitle: "Agent replies and Control UI"
read_when:
  - An agent run fails with a storage error
  - Messages arrive but no reply comes back
  - The dashboard or Control UI will not connect and you need the auth detail codes
---

## Agent run failed with a storage error

An error that names the **Gateway state database** means OpenClaw could not read or write its own storage.

| SQLite message                                     | Next step                                                                                                      |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `database is locked` or `database table is locked` | Retry. If it repeats, check Gateway logs and concurrent storage maintenance.                                   |
| `database or disk is full`                         | Free disk space on the Gateway host, then retry.                                                               |
| `attempt to write a readonly database`             | Check the Gateway service user's storage permissions and filesystem mount mode.                                |
| `disk I/O error`                                   | Check storage health and filesystem access before retrying. This message alone does not prove disk exhaustion. |

- **Transcript writer ownership error:** retry in the same session. If it repeats, check the Gateway logs.
- **`UNAVAILABLE` with `details.code: "SQLITE_FULL"`:** the disk is full. Free space first. If `retryable` is false, check whether the session or change already exists before you retry, because it may have been saved.
- **Conversation is blocked after a storage error:** let current work finish and reopen the conversation. If it is still blocked, restart OpenClaw.
- **`Session entry committed`:** OpenClaw saved a session entry, but the turn may not have finished. Reopen the conversation and check any tool or command results before retrying.

OpenClaw does not rerun the failed run for you. To see what happened, use `openclaw logs --follow`. Do not run full database compaction while agents are working.

## Provider rejected the request

A reply that starts with `LLM request rejected:` shows the provider's own error message, with credentials removed.

For `Invalid service_tier argument`, the model does not support the selected speed. Use `/fast off`, or choose a model that supports it. See [OpenAI Fast mode](/providers/openai/advanced#fast-mode).

## Connection to the AI service failed

Check the connection to the provider. In a direct chat on a messaging channel, when OpenClaw knows which model failed to connect, the reply starts with its name, for example `⚠️ local/my-model request failed:` for a [custom OpenAI-compatible provider](/gateway/local-models). Ollama on the same machine has its own warning instead: `Ollama isn’t responding. Check that it’s running.` Group and channel replies, the Control UI, and the text of the saved warning do not include the model name, and neither do direct replies when `messages.providerErrorDetails.direct` is `false`. The failure record in chat history still holds the requested provider and model. For a local model, check that its server is running at the configured URL. Before you retry, check the conversation: some work may already be done. For details, use `openclaw logs --follow`.

## Unreadable conversation history

If a reply says OpenClaw could not read the conversation's history, run `openclaw doctor --fix` on the Gateway host, with the same profile. Doctor cannot repair every case. If the error stays, keep the state directory and restore from a backup, or contact support with the Gateway logs. `/new` and `/compact` do not repair the history.

See [Doctor's session repairs](/gateway/doctor/state-and-sessions) and [running Doctor](/gateway/doctor/running).

## No replies

If channels are up but nothing answers, check routing and policy before reconnecting anything.

```bash
openclaw status
openclaw channels status --probe
openclaw pairing list --channel <channel> [--account <id>]
openclaw config get channels
openclaw logs --follow
```

Look for:

- Pairing pending for DM senders.
- Group mention gating (`requireMention`, `mentionPatterns`).
- Channel/group allowlist mismatches.

Common signatures:

- `drop guild message (mention required` → group message ignored until mention.
- `pairing request` → sender needs approval.
- `blocked` / `allowlist` → sender/channel was filtered by policy.
- `Session delivery: entry <id> was dead-lettered and moved to failed` → a saved message was not delivered and will not be retried. Check the conversation before you send it again, because it may have been partly processed.
- `Session delivery endpoint was replaced` → the target session was reset, replaced, or archived. Send the update again if you still need it.

If the model picker shows **Models unavailable**, open it again or send a new message to retry. You do not need to restart the Gateway. Messages sent earlier are not replayed.

Related:

- [Channel troubleshooting](/channels/troubleshooting)
- [Groups](/channels/groups)
- [Pairing](/channels/pairing)

## Dashboard control UI connectivity

When the dashboard/control UI will not connect, validate its URL, authentication, and device identity.

```bash
openclaw gateway status
openclaw status
openclaw logs --follow
openclaw doctor
openclaw gateway status --json
```

Look for:

- Correct check URL and dashboard URL.
- Auth mode/token mismatch between client and gateway.
- Clients that connect without a device identity. Plain HTTP is not the cause; see [Insecure HTTP](/web/control-ui/connect-and-pair#insecure-http).

If a local browser cannot connect to `127.0.0.1:18789` after an update, restart the Gateway and check that it serves the dashboard:

```bash
openclaw gateway restart
lsof -i :18789
curl http://127.0.0.1:18789
```

If `curl` returns OpenClaw HTML, the Gateway works and the problem is in the browser. Open `http://127.0.0.1:18789` in a new tab. If the service is not running, run `openclaw gateway start` and recheck `openclaw gateway status`.

<AccordionGroup>
  <Accordion title="Connect / auth signatures">
    - `device identity required` → the client sent no device identity. In token or password mode, the Control UI needs one as well as the shared secret.
    - `origin not allowed` → add the page's origin to `gateway.controlUi.allowedOrigins`. Private addresses, `.local`, and `.ts.net` hosts that serve the UI themselves do not need an entry.
    - `device nonce required` / `device nonce mismatch` → the client did not complete the `connect.challenge` step. Update the client.
    - `device signature invalid` / `device signature expired` → the client signed the wrong data, or its timestamp is old. Update the client and check its clock.
    - `AUTH_TOKEN_MISMATCH` with `canRetryWithDeviceToken=true` → the client can retry once with its stored device token, which uses the scopes already approved for it.
    - `AUTH_SCOPE_MISMATCH` → the device is known but lacks the requested scopes. Approve the scopes or pair again. Do not rotate the shared token.
    - `too many failed authentication attempts (retry later)` → wait for the lockout to end. See [Rate limiting](/gateway/security/rate-limiting#authentication-attempts-pre-auth).
    - Repeated `unauthorized` → the shared token or device token is out of date. Update the token, then approve or rotate the device token.
    - `gateway connect failed:` → wrong host, port, or URL.

    Credentials are tried in this order: shared token or password, explicit `deviceToken`, stored device token, bootstrap token.

  </Accordion>
</AccordionGroup>

### Auth detail codes quick map

Use `error.details.code` from the failed `connect` response to pick the next action:

| Detail code                  | Meaning                                                                                                                                                                                      | Recommended action                                                                                                                                                                |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTH_TOKEN_MISSING`         | Client did not send a required shared token.                                                                                                                                                 | On the Gateway host, run `openclaw gateway auth-token --show` in an interactive terminal, paste the output into the client, and retry.                                            |
| `AUTH_TOKEN_MISMATCH`        | Shared token did not match gateway auth token.                                                                                                                                               | If `canRetryWithDeviceToken=true`, retry once with the stored device token. If that fails, run the [token drift recovery checklist](/cli/devices#token-drift-recovery-checklist). |
| `AUTH_DEVICE_TOKEN_MISMATCH` | Cached per-device token is stale or revoked.                                                                                                                                                 | Rotate/re-approve device token using [devices CLI](/cli/devices), then reconnect.                                                                                                 |
| `AUTH_SCOPE_MISMATCH`        | Device token is valid, but its approved role/scopes do not cover this connect request.                                                                                                       | Approve the requested scopes or pair the device again. Do not rotate the shared token.                                                                                            |
| `PAIRING_REQUIRED`           | Device identity needs approval. Check `error.details.reason` for `not-paired`, `scope-upgrade`, `role-upgrade`, or `metadata-upgrade`, and use `requestId` / `remediationHint` when present. | Approve pending request: `openclaw devices list` then `openclaw devices approve <requestId>`. Scope/role upgrades use the same flow after you review the requested access.        |

<Note>
If a local backend client that uses the shared token or password fails with `scope-upgrade`, check that it sends `client.id: "gateway-client"` and `client.mode: "backend"`, and no `deviceIdentity` or device token.
</Note>

If logs show nonce or signature errors, update the client. A client must do these steps in order:

<Steps>
  <Step title="Wait for connect.challenge">
    Client waits for the gateway-issued `connect.challenge`.
  </Step>
  <Step title="Sign the payload">
    Client signs the challenge-bound payload.
  </Step>
  <Step title="Send the device nonce">
    Client sends `connect.params.device.nonce` with the same challenge nonce.
  </Step>
</Steps>

If `openclaw devices rotate` / `revoke` / `remove` is denied unexpectedly:

- Paired-device token sessions can manage only **their own** device unless the caller also has `operator.admin`.
- `openclaw devices rotate --scope ...` can only request operator scopes that the caller session already holds.

Related:

- [Configuration](/gateway/configuration) (gateway auth modes)
- [Control UI](/web/control-ui)
- [Gateway protocol auth](/gateway/protocol/auth) — the wire contract behind `AUTH_TOKEN_MISMATCH` and `AUTH_SCOPE_MISMATCH`
- [Devices](/cli/devices)
- [Remote access](/gateway/remote)
- [Trusted proxy auth](/gateway/trusted-proxy-auth)
