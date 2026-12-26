---
summary: "Model authentication: OAuth, API keys, Claude CLI reuse, and Anthropic setup-token"
read_when:
  - Debugging model auth or OAuth expiry
  - Documenting authentication or credential storage
title: "Authentication"
---

<Note>
This page covers **model provider** authentication. For **gateway connection** authentication (token, password, trusted-proxy), see [Configuration](/gateway/configuration) and [Trusted Proxy Auth](/gateway/trusted-proxy-auth).
</Note>

OpenClaw supports OAuth and API keys for model providers. For an always-on gateway host, an API key is the most predictable option.

- OAuth flow and storage layout: [OAuth](/concepts/oauth)
- Credentials from `env`, `file`, `exec`, or `store` providers: [Secrets management](/gateway/secrets)
- Reason codes shown by `models status --probe`: [Auth credential semantics](/auth-credential-semantics)

## Recommended setup: API key (any provider)

1. Create an API key in your provider console.
2. Put it on the **gateway host** (the machine running `openclaw gateway`):

```bash
export <PROVIDER>_API_KEY="..."
openclaw models status
```

3. If the gateway runs under systemd/launchd, put the key in `~/.openclaw/.env` so the daemon can read it:

```bash
cat >> ~/.openclaw/.env <<'EOF'
<PROVIDER>_API_KEY=...
EOF
```

4. Restart the gateway, then re-check:

```bash
openclaw models status
openclaw doctor
```

`openclaw onboard` can also store API keys for the daemon. See [Environment variables](/help/environment) for the loading order.

## Anthropic: Claude CLI reuse

When Claude Code is logged in on the host, reusing that login is the preferred path for local and desktop use. For long-lived gateway hosts, an Anthropic API key is more predictable.

Log Claude Code in on the gateway host, then route Anthropic models through the local `claude-cli` backend:

```bash
claude auth login
claude auth status --text
openclaw models auth login --provider anthropic --method cli --set-default
```

`claude` reads and refreshes its own login; OpenClaw does not copy its tokens. The gateway service must find `claude` on its `PATH`. For a nonstandard path, register a wrapper through a [CLI backend plugin](/plugins/cli-backend-plugins).

To keep this login separate from your personal Claude login, see [separate Claude configuration](/gateway/cli-backends#separate-claude-configuration).

### Anthropic setup-token

Run `claude setup-token` on any machine with Claude Code installed. It prints a long-lived token starting with `sk-ant-oat01-`. Store it on the gateway host from an interactive terminal:

```bash
openclaw models auth login --provider anthropic --method setup-token
```

See [`openclaw models`](/cli/models#auth-profiles) to manage the stored token, and [Anthropic](/providers/anthropic) for provider details.

## Manual token entry

Works for any provider:

```bash
openclaw models auth paste-token --provider openrouter
```

Auth profiles are stored per agent in `openclaw-agent.sqlite`. Endpoint details (`baseUrl`, `api`, model ids, headers, timeouts) belong under `models.providers.<id>` in `openclaw.json` or `models.json`, not in auth profiles.

If an older install still has `auth-profiles.json`, `auth-state.json`, or a flat shape like `{ "openrouter": { "apiKey": "..." } }`, run `openclaw doctor --fix` to import it. Doctor keeps timestamped backups beside the original files.

For a named Bedrock route, set `auth.profiles.<id>.mode: "aws-sdk"` in `openclaw.json`. Do not write `type: "aws-sdk"` into the auth profile store; `openclaw doctor --fix` moves older entries into config.

### SecretRef-backed credentials

- `api_key` credentials can use `keyRef: { source, provider, id }`.
- `token` credentials can use `tokenRef: { source, provider, id }`.
- Profiles with `auth.profiles.<id>.mode: "oauth"` reject both.

## Checking model auth status

| Command                          | Use                                                               |
| -------------------------------- | ----------------------------------------------------------------- |
| `openclaw models status`         | Show credentials and which are expiring                           |
| `openclaw models status --check` | For scripts: exits `1` when expired or missing, `2` when expiring |
| `openclaw models status --probe` | Test credentials with live requests                               |

Narrow a probe with `--probe-provider`, `--probe-profile`, `--probe-timeout`, `--probe-concurrency`, or `--probe-max-tokens`.

- `excluded_by_auth_order` means `auth.order.<provider>` omits that stored profile.
- `status: no_model` means credentials exist but no testable model was found for that provider.
- A rate-limit cooldown can apply to one model only. The same profile can still serve another model.

Optional ops scripts (systemd/Termux): [Auth monitoring scripts](/help/scripts#auth-monitoring-scripts).

## API key rotation (gateway)

Some providers retry a rate-limited request with another configured key. Keys are tried in this order:

1. `OPENCLAW_LIVE_<PROVIDER>_KEY` (pins one key)
2. `<PROVIDER>_API_KEYS` (comma, space, or semicolon-separated list)
3. `<PROVIDER>_API_KEY`
4. `<PROVIDER>_API_KEY_*` (any variable with this prefix)

`google` also falls back to `GOOGLE_API_KEY`. `google-vertex` does not use Gemini keys; its own environment key is `GOOGLE_CLOUD_API_KEY`.

Rotation happens only when the error mentions a rate limit, `429`, an exceeded quota, exhausted resources, or too many requests. Other errors are not retried with another key. If every key fails, you see the last error. Switching models or providers after failures is separate; see [Model failover](/concepts/model-failover).

If a model fallback chain ends with an OAuth refresh failure, the reply distinguishes
the primary attempt from the failed fallback. A fallback refresh timeout means the
refresh did not finish; it does not establish that the login expired. Retry and
check the Gateway logs for the original failure before changing credentials.

## Removing provider auth while the gateway is running

Removing provider auth deletes its saved profiles and aborts active runs that use that provider. Aborted runs end with `stopReason: "auth-revoked"`.

This does not revoke the key. Rotate or revoke it in the provider dashboard.

## Controlling which credential is used

### OpenAI and legacy `openai-codex` ids

OpenAI API-key profiles and ChatGPT/Codex OAuth profiles both use the provider id `openai`. Use `openai:*` profile ids and `auth.order.openai`.

If older config still has `openai-codex` ids, migrate them:

```bash
openclaw doctor --fix
openclaw models auth list --provider openai
```

For model and runtime routing, see [OpenAI](/providers/openai).

### During login (CLI)

`--profile-id` keeps multiple logins for the same provider separate inside one agent:

```bash
openclaw models auth login --provider openai --profile-id openai:ritsuko
openclaw models auth login --provider openai --profile-id openai:lain
```

`--force` deletes the saved profiles for that provider in the selected agent, then logs in again. Use it when a profile is stuck, expired, or tied to the wrong account. It does not revoke credentials at the provider.

```bash
openclaw models auth login --provider anthropic --force
```

### Per-session (chat command)

- `/model <alias-or-id>@<profileId> -s` pins a credential for the current session, for example `anthropic:work`.
- `/model` or `/model list` shows a compact picker. `/model status` shows candidates and the next auth profile.

`/new` and `/reset` keep a profile you pinned. To replace it, choose another `@profile`.

### Per-agent (CLI override)

```bash
openclaw models auth order get --provider anthropic
openclaw models auth order set --provider anthropic anthropic:default
openclaw models auth order clear --provider anthropic
```

Use `--agent <id>` to target a specific agent; omit it for the configured default agent.

## Troubleshooting

### "No credentials found"

Configure an Anthropic API key on the **gateway host**, or use the [Anthropic setup-token](#anthropic-setup-token), then run `openclaw models status`.

### Token expiring/expired

Run `openclaw models status` to see which profile is expiring. Refresh an Anthropic token through [setup-token](#anthropic-setup-token), or switch to an API key.

## Related

- [Secrets management](/gateway/secrets)
- [Remote access](/gateway/remote)
- [Auth storage](/concepts/oauth)
