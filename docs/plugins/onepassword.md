---
summary: "Resolve SecretRefs and give agents curated, audited access to 1Password"
read_when:
  - You want agents to request curated 1Password secrets
  - You want OpenClaw config credentials to resolve from 1Password
  - You need per-secret approval policy and audit history
  - You are configuring a 1Password service account for OpenClaw
title: "1Password plugin"
---

# 1Password

The bundled `onepassword` plugin does two separate things. You opt in to each:

- resolves configured [SecretRefs](/gateway/secrets) from 1Password
- gives agents a policy-controlled tool that reads a fixed list of 1Password fields

Both use the official `op` CLI and the same service-account token file. Enabling the
plugin alone does not expose the agent tool; you must also register items.

## Security model

- Service-account authentication only. The token stays in a local credentials
  file and is never accepted in `openclaw.json`.
- Agents can list and read only the slugs you register, never a whole vault.
- Each slug has an `auto`, `approve`, or `deny` policy.
- Every access attempt is recorded, including the reason the agent gave. Keep
  reasons non-sensitive. Secret values and the token are never written to the audit
  log.

<Warning>
A successful `get` value reaches the model and stays in tool results and saved
transcripts without masking. Later tool calls and replies can also contain it. Keep
policies narrow, protect transcripts, and review conversation text before sharing it.
</Warning>

Give the service account read access only to the vaults and items used by
registered SecretRefs and agent-tool slugs.

## Before you begin

You need:

- the 1Password CLI (`op`) installed on the Gateway host
- a 1Password service account with access to the selected items
- a dedicated service-account token file

Enable the bundled plugin:

```bash
openclaw plugins enable onepassword
```

Create the token directory and file under the OpenClaw state directory:

```bash
mkdir -p ~/.openclaw/credentials/onepassword
chmod 700 ~/.openclaw/credentials/onepassword
printf '%s' "$OP_SERVICE_ACCOUNT_TOKEN" > \
  ~/.openclaw/credentials/onepassword/service-account-token
chmod 600 ~/.openclaw/credentials/onepassword/service-account-token
unset OP_SERVICE_ACCOUNT_TOKEN
```

When `OPENCLAW_STATE_DIR` is set, replace `~/.openclaw` with that directory.
The plugin warns once when the token file is readable or writable by group or
other users.

## Configure SecretRefs

Create a secrets apply plan for common model provider keys:

```bash
openclaw onepassword secretref setup \
  --anthropic-id op://Automation/Anthropic/credential \
  --openrouter-id op://Automation/OpenRouter/credential \
  --plan-out ./openclaw-1password-secrets-plan.json
```

Use `--provider-key <provider=id>` for another model provider, or
`--target <path=id>` for any registered
[SecretRef credential target](/reference/secretref-credential-surface).
The command requires at least one target and writes a plan. Inspect it, check
the local `op` and token-file prerequisites, then apply and reload:

```bash
openclaw onepassword secretref status
openclaw secrets apply --from ./openclaw-1password-secrets-plan.json --dry-run --allow-exec
openclaw secrets apply --from ./openclaw-1password-secrets-plan.json --allow-exec
openclaw secrets audit --check --allow-exec
openclaw secrets reload
```

Before apply, `prerequisites ready: yes` means the `op` executable and token file are
ready. After apply, `ready: yes` means the provider is configured too.

Manual provider configuration uses the existing plugin id:

```json5
{
  plugins: {
    entries: {
      onepassword: { enabled: true },
    },
  },
  secrets: {
    providers: {
      onepassword: {
        source: "exec",
        pluginIntegration: {
          pluginId: "onepassword",
          integrationId: "onepassword",
        },
      },
    },
  },
  models: {
    providers: {
      openai: {
        apiKey: {
          source: "exec",
          provider: "onepassword",
          id: "op://Automation/OpenAI/credential",
        },
      },
    },
  },
}
```

References use `op://<vault>/<item>/<field>` or
`op://<vault>/<item>/<section>/<field>`. Names may contain spaces. The setup command
may store a reference in an encoded form. For very long references, use 1Password IDs;
they also need fewer 1Password API requests.

Both features refuse an `op` executable that another local account could replace. On
Windows, OpenClaw must also be able to verify its ACLs. Check readiness with:

```bash
openclaw onepassword secretref status --json
```

### Timeouts for SecretRef batches

The managed resolver reads at most 32 distinct references per request, four at a
time. Each `op read` defaults to 7,000 ms. To change that per-read wait, set
`OPENCLAW_TIMEOUTS='{"plugin.onepassword.secret-read":15000}'` in the Gateway
service environment and restart the Gateway with that environment. The agent
tool’s `opTimeoutMs` setting does not apply to SecretRefs.

The managed preset allows **90 seconds total** and **90 seconds without output**.
The resolver writes its response only after the batch finishes. For example,
32 reads taking 12 seconds each need about 96 seconds at concurrency four: a
15-second per-read timeout does not make that batch fit.

- **Keep the managed preset:** configure a second provider alias (for example,
  `onepassword_b`) with the same `pluginIntegration` and point some SecretRefs’
  `provider` fields at it. OpenClaw groups reads by provider alias. With 16
  references per alias and a 15-second per-read wait, allow about 60 seconds
  per batch plus startup and scheduling overhead.
- **Change the outer waits:** `pluginIntegration` does not accept timeout fields.
  On installations with a trusted resolver script on disk, use a
  [manual exec provider](/gateway/secrets/secretref-contract) instead. Set
  `command` to the absolute trusted Node executable and `args` to the absolute
  installed `onepassword-secret-ref-resolver.js` path. Set **both** `timeoutMs`
  and `noOutputTimeoutMs` (for example, `120000` each, the supported maximum).
  Keep the preset’s environment allowlist, including `OPENCLAW_TIMEOUTS`, and
  its `maxOutputBytes: 16777216`; keep using the token file. If the batch
  still cannot fit with overhead, split it across aliases.

## Configure registered secrets

Add plugin config to `openclaw.json`:

```jsonc
{
  "plugins": {
    "entries": {
      "onepassword": {
        "enabled": true,
        "config": {
          "vault": "Automation",
          "defaultPolicy": "approve",
          "cacheTtlSeconds": 300,
          "grantTtlHours": 720,
          "opTimeoutMs": 15000,
          "items": {
            "repository-token": {
              "item": "Repository automation token",
              "field": "credential",
              "policy": "approve",
              "description": "Token for repository automation",
            },
            "model-key": {
              "item": "Model provider key",
              "vault": "Agent credentials",
              "policy": "auto",
            },
          },
        },
      },
    },
  },
}
```

| Key               | Type   | Default          | Purpose                                                            |
| ----------------- | ------ | ---------------- | ------------------------------------------------------------------ |
| `vault`           | string | required         | Default vault. Must be set together with `items`.                  |
| `items`           | object | required         | Up to 32 registered slugs.                                         |
| `defaultPolicy`   | string | `approve`        | `auto`, `approve`, or `deny`.                                      |
| `cacheTtlSeconds` | number | `300`            | How long a fetched value is kept in memory. `0` turns caching off. |
| `grantTtlHours`   | number | `720`            | How long an **allow always** approval lasts.                       |
| `opTimeoutMs`     | number | `15000`          | Time limit for each `op` call.                                     |
| `opBin`           | string | `op` from `PATH` | Absolute path to the `op` executable.                              |

Slugs use lowercase letters, numbers, and hyphens, start with a letter or number, and
have at most 64 characters. Each item accepts:

| Key           | Default         | Purpose                                                     |
| ------------- | --------------- | ----------------------------------------------------------- |
| `item`        | required        | Item title. Must not start with a hyphen.                   |
| `field`       | `credential`    | One field label or ID, without a comma.                     |
| `vault`       | top-level vault | Vault for this item.                                        |
| `policy`      | `defaultPolicy` | Policy for this item.                                       |
| `description` | none            | Text shown when an agent lists slugs, up to 200 characters. |

## Use the agent tool

The tool name is `onepassword`.

List registered slugs:

```json
{ "action": "list" }
```

The result contains the slug, description, policy, and whether a standing grant is
active. It never contains a secret value.

Request one secret:

```json
{
  "action": "get",
  "slug": "repository-token",
  "reason": "Authenticate the requested repository operation"
}
```

`reason` is required, must be non-empty, and is limited to 300 characters. A
successful `get` returns the value plus the configured slug, item title, and
field label.

Do not set the schema's `authorizationNonce` parameter. OpenClaw fills it in.

## Policy tiers and approvals

- `auto`: fetch immediately and audit the request.
- `deny`: block and audit the request.
- `approve`: use an unexpired standing grant, or ask a human to allow once,
  always, or deny.

**Allow once** covers only the current tool call. **Allow always** covers that agent
and slug until `grantTtlHours` passes; other agents need their own approval. It is
offered only when OpenClaw can identify the agent. The plugin keeps up to 1,024
standing grants and drops the oldest beyond that.

An unresolved approval is denied after at most 600 seconds. Neither `opTimeoutMs`
nor the [operation timeouts](/gateway/configuration-reference#operation-timeouts)
change how long an approval stays valid.

Policy is checked before every read, including cached ones. Disabling the plugin, or
removing, denying, or retargeting a slug, takes effect without waiting for the cache to
expire.

## Inspect status and audit history

Show readiness and registry counts:

```bash
openclaw onepassword status
```

This reports whether the token file exists, the `op` path, and item counts per policy.
It never prints the token or secret values.

Show the 50 most recent audit rows:

```bash
openclaw onepassword audit
openclaw onepassword audit --limit 100
```

Rows are newest first and show timestamp, agent, slug, outcome, an `errorCode`
when the attempt failed, and a truncated reason.

<a id="1password-cli-behavior" />

## Fix failed reads

- **SecretRefs**: a value larger than 64 KiB is refused. Fix the underlying problem, then run
  `openclaw secrets reload`.
- **Agent tool**: OpenClaw does not retry failed reads. After `RATE_LIMITED`, wait
  before asking the agent again.

A 1Password app on the Gateway host never shows biometric or permission dialogs for
these reads.

## Error codes

Failed attempts carry one of these codes in the tool result and the audit row.

1Password access errors:

| Code              | Meaning                                                          |
| ----------------- | ---------------------------------------------------------------- |
| `TOKEN_MISSING`   | Token file is missing or empty                                   |
| `OP_NOT_FOUND`    | `op` binary could not be resolved                                |
| `ITEM_NOT_FOUND`  | Configured item is not in the vault                              |
| `FIELD_NOT_FOUND` | Configured field is not on the item; available labels are listed |
| `RATE_LIMITED`    | 1Password service-account rate limit reached                     |
| `AUTH_FAILED`     | Service-account authentication failed                            |
| `TIMEOUT`         | `op` exceeded `opTimeoutMs`                                      |
| `OP_ERROR`        | Any other `op` failure or invalid output                         |

Policy and validation errors:

| Code                                               | Meaning                                                                      |
| -------------------------------------------------- | ---------------------------------------------------------------------------- |
| `INVALID_ACTION`, `INVALID_REASON`, `INVALID_SLUG` | Request failed input validation                                              |
| `UNKNOWN_SLUG`                                     | Slug is not in the configured registry                                       |
| `TOOL_CALL_ID_MISSING`                             | Call arrived without a tool call id                                          |
| `POLICY_NOT_EVALUATED`                             | No matching authorization for this call; the request was not policy-approved |
| `POLICY_CHANGED`                                   | Config changed between approval and execution                                |
| `GRANT_EXPIRED`                                    | Standing grant lapsed before execution                                       |
| `APPROVAL_CANCELLED`                               | The run was aborted while the approval was pending                           |

## Related

- [Secrets management](/gateway/secrets)
- [1Password](/gateway/1password): the built-in `op://` secret source, and how the plugin, skill, and MCP options compare
- [`openclaw secrets`](/cli/secrets) — store, reload, audit, configure, and apply SecretRefs from the CLI
