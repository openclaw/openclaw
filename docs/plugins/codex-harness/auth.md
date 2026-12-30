---
summary: "Codex auth selection order, credential handling, and environment isolation"
read_when:
  - You need the Codex auth selection order
  - You are sharing or isolating the native Codex home
  - You are migrating Codex credentials or assets into an agent
title: "Codex auth and environment isolation"
sidebarTitle: "Auth and isolation"
---

Which credential a Codex turn uses, and what the app-server process inherits. Part of the [Codex harness](/plugins/codex-harness) guide.

## Auth and environment isolation

With the default `appServer.homeScope: "agent"`, OpenClaw supplies credentials in this order:

1. The explicit or first usable OpenAI auth profile for the agent, from `auth.order.openai`.
2. For an API-key route only: a prepared key, or with local stdio, `CODEX_API_KEY`, then `OPENAI_API_KEY`.

OpenClaw writes no credential file, and the app-server does not read an existing `codex-home/auth.json`. [Import that file](#import-codex-credentials-and-assets) if you need it. Run `openclaw doctor --fix` to migrate legacy Codex profile ids and auth order.

- **Subscription profiles:** OpenClaw removes `CODEX_API_KEY` and `OPENAI_API_KEY` from the Codex process, so a subscription turn is never billed to the API by accident.
- **WebSocket app-servers** don't receive Gateway environment keys. Use an auth profile or the remote server's own account.
- **`homeScope: "user"`** uses the native Codex account instead. See [Credentials and account ownership](/plugins/codex-harness/native-features#credentials-and-account-ownership). Hosted web search and [final-answer recovery](/plugins/codex-harness/replies#final-answers-after-settled-tool-work) still use OpenClaw auth in a private temporary home.
- **Custom command wrappers** must forward Codex's `-c` arguments.

If a token refresh fails, the turn fails rather than using another credential. Retry if your ChatGPT workspace changed. Otherwise sign in again with `openclaw models auth login --provider openai` and select that profile.

### Usage limits

When a subscription profile reaches its Codex limit, OpenClaw records the reset time and tries the next profile in the order for the same run. The model and runtime don't change. The profile becomes usable again after the reset, or earlier if purchased credits cover the usage. Separate quotas and spending caps still apply.

### Keep quota for yourself

To stop automatic turns from using up a ChatGPT/Codex subscription, set a reserve on its profile:

```json5
{
  auth: {
    profiles: {
      "openai:user@example.com": {
        provider: "openai",
        mode: "oauth",
        quotaReservePercent: 20,
      },
    },
  },
}
```

When 20% or less is left in any usage window the account reports, including model-specific ones, OpenClaw picks the next account before the next turn. Chats that were using the account automatically move too. The account returns once a new reading is above the reserve in every window.

- An account you choose yourself keeps working below its reserve.
- If current usage can't be confirmed, OpenClaw doesn't pick the account automatically. A reading counts for up to 10 minutes.
- If every account is held back, OpenClaw uses your [model fallbacks](/concepts/model-failover#model-fallback), or stops with a message that names the reserve. It doesn't switch to an API key from the environment. A provider you set to `auth: "api-key"` keeps using its key.
- A bound Codex chat doesn't use model fallbacks for this: when every eligible account is at its reserve, it refuses the message even if you configured a backup model.
- A turn that is already running can go below the reserve.
- `/codex review`, `/codex goal set`, `/codex goal resume`, and Codex compaction are refused when the thread's account is at its reserve. Pausing or clearing a goal still works.
- Codex continues a goal by itself, without asking OpenClaw. Threads on an account with a reserve are therefore loaded with goals off, so goals don't continue on their own there.

`/status` lists skipped accounts, without their names in group chats. The reserve is off by default, takes 0 to 99, and has no effect on API keys, other providers, or ChatGPT sign-ins that use token sharing, which report no subscription usage.

### Environment isolation

OpenClaw sets `CODEX_HOME` to a directory for each agent, so config, accounts, plugins, and threads stay separate from your `~/.codex`. The app-server otherwise inherits the Gateway's environment.

<Warning>
`HOME` is not isolated. Commands that Codex runs, such as `gh`, `git`, and cloud CLIs, can read your user config and tokens. Codex can also find `$HOME/.agents/skills` and `$HOME/.agents/plugins/marketplace.json`.
</Warning>

To remove more variables from the Codex process, list them in `appServer.clearEnv`. `CODEX_HOME` and `HOME` can't be removed:

```json5
{
  plugins: {
    entries: {
      codex: {
        enabled: true,
        config: { appServer: { clearEnv: ["CODEX_API_KEY", "OPENAI_API_KEY"] } },
      },
    },
  },
}
```

### Import Codex credentials and assets

An isolated agent doesn't use skills or plugins from your personal Codex home. List them, then import:

```bash
openclaw migrate codex --dry-run
openclaw migrate apply codex --yes
```

Credentials need the sensitive path. Replace `<agent-id>` with the agent that should own them:

```bash
openclaw migrate plan codex --from <codex-home> --agent <agent-id> --include-secrets --item auth:openai
openclaw migrate apply codex --from <codex-home> --agent <agent-id> --include-secrets --item auth:openai --yes
```

### Manage native threads

With `homeScope: "user"`, owner turns can use `codex_threads` to list, search, read, fork, rename, archive, and unarchive native threads. Fork a thread before you continue it in OpenClaw; separate Codex processes don't coordinate writes to one thread.

In a model-locked supervised chat, `codex_threads` can't attach another fork or archive the chat's own thread. There, transcript reads and list search need `allowRawTranscripts`, and changes to other threads need `allowWriteControls`. See [supervision settings](/plugins/codex-harness/supervision#agent-tools).

## Custom providers with native command auth

Use `auth: "native-command"` for your own HTTPS Responses endpoint whose token comes from a command that Codex runs. Choose a provider ID that no provider plugin owns:

```json5
{
  models: {
    providers: {
      "company-inference": {
        baseUrl: "https://inference.example.com/v1",
        api: "openai-responses",
        auth: "native-command",
        agentRuntime: { id: "codex" },
        models: [{ id: "company-model", name: "Company model" }],
      },
    },
  },
}
```

Configure the same ID and endpoint in the selected Codex home's `config.toml`:

```toml
[model_providers.company-inference]
name = "Company inference"
base_url = "https://inference.example.com/v1"
wire_api = "responses"
requires_openai_auth = false

[model_providers.company-inference.auth]
command = "/absolute/path/to/provider-token"
args = ["--audience", "inference"]
timeout_ms = 5000
refresh_interval_ms = 300000
```

The command must print only the bearer token to stdout and exit successfully. Then select `company-inference/company-model` for a Codex session. OpenClaw doesn't run the command itself, so command failures appear when Codex runs the turn.

- Don't combine this mode with an OpenClaw API key, profile pin, custom headers, or request transport overrides. OpenClaw forwards no stored profile and no ambient `CODEX_API_KEY`, `OPENAI_API_KEY`, or `CODEX_ACCESS_TOKEN`.
- Headers and a secondary `gateway_oauth` account in Codex's own configuration still work. That account isn't necessarily the OpenClaw user who sent the message.
- Not supported: the embedded OpenClaw runtime, isolated completions, supervised native sessions, manual compaction, and `remote-exec` placement. Automatic compaction still works.

## Upgrading from 2026.9.4 with Codex sign-in

OpenClaw 2026.9.5 and later no longer create `openai:default` from a native Codex sign-in. If that is your only `openai:default`, sign in through OpenClaw before you upgrade from 2026.9.4, then check the saved profile:

```bash
openclaw models auth login --provider openai --method device-code --profile-id openai:default --agent main
openclaw models auth list --agent main --json
```

Keep `--profile-id`: without it, 2026.9.4 can import under a different ID and remove the old profile. Other agents [inherit the shared profile](/auth-credential-semantics#agent-copy-portability) unless they have a local profile with the same ID. Sign in with `--agent <id>` only when you want a separate local login.
