---
summary: "CLI reference for `openclaw configure` (interactive configuration prompts)"
read_when:
  - You want to tweak credentials, devices, or agent defaults interactively
title: "Configure"
---

# `openclaw configure`

Interactive prompts for targeted changes to an existing setup: credentials, devices, agent defaults, gateway, channels, plugins, skills, and health checks.

Use `openclaw onboard` or `openclaw setup` for the full guided first-run journey, `openclaw setup --baseline` for the baseline config/workspace only, and `openclaw channels add` when you only need channel account setup.

<Tip>
`openclaw config` with no subcommand opens the same wizard. Use `openclaw config get|set|unset` for non-interactive edits.
</Tip>

## Options

Before writing local credentials or config, `openclaw configure` checks that the CLI's state and config paths match the local Gateway or its installed service (including when `OPENCLAW_HOME` relocates the state directory, and while the Gateway is stopped). A proven mismatch stops before the write. A remote Gateway, or paths that cannot be verified, produce a warning instead; inspect the service with `openclaw gateway status --deep` before relying on local changes. On Windows the comparison ignores letter case.

`--section <section>`: repeatable section filter. Available sections:

`workspace`, `model`, `memory`, `web`, `gateway`, `daemon`, `channels`, `plugins`, `skills`, `health`

```bash
openclaw configure
openclaw configure --section web
openclaw configure --section memory
openclaw configure --section model --section channels
openclaw configure --section gateway --section daemon
```

Selecting `gateway`, `daemon`, or `health` (or running with no `--section`) asks where the Gateway runs and updates `gateway.mode`; other filters skip that prompt. Remote mode writes the remote config and exits without local-only steps such as plugin installs.

Workspace, model, memory, plugin, skill, and channel sections use the configured System Agent in a multi-agent setup. If none is set, the wizard asks which agent to use for the remaining sections without changing the System Agent setting. Gateway, daemon, health, web, and channel removal need no agent.

<Note>
`openclaw configure` requires an interactive terminal (both stdin and stdout must be TTYs). Without one it prints the equivalent non-interactive `openclaw config get|set|patch|validate` commands and exits with an error instead of partially running.
</Note>

## Gateway section

The Gateway section offers an auth-mode picker. The mode selects the configured secret; clients may send it in either `auth.token` or `auth.password`. Tailscale Funnel requires password mode. (First-run `openclaw onboard` and `openclaw setup` generate a token without a picker and keep existing password mode; pass `--gateway-auth password` or `--gateway-password <value>` there to choose a password.)

Changing an existing Gateway from a network bind to **Loopback** (directly or because Tailscale requires it) shows a warning before saving: remote nodes still using the old address disconnect while staying paired. Give them a reachable endpoint first; see [Remote access](/gateway/remote).

Remote configuration asks for one **Gateway secret** and stores it as `gateway.remote.token`, whether the remote Gateway calls it a token or password.

For **Trusted Proxy** auth, enter comma-separated IPv4 or IPv6 addresses or CIDR ranges, such as `10.0.0.1, ::1, 10.0.0.0/24`. Malformed addresses and empty entries are rejected; surrounding whitespace is ignored. An entry matching a loopback source shows a security warning and asks for consent before setting `gateway.auth.trustedProxy.allowLoopback`; declining leaves it unset, and loopback proxy requests are rejected at runtime. When reconfiguring, the prompt defaults to the existing choice and `deviceAutoApprove` is kept; an explicit refusal revokes loopback consent, and without a matching loopback source the existing setting is kept. See [Trusted proxy auth](/gateway/trusted-proxy-auth#configure-with-the-wizard).

## Model section

The provider picker lists featured providers first. **More…** opens a searchable list of every available provider, including the ones on the first screen, so typing `google` finds **Google** too.

<Note>
**Model** includes a multi-select of the provider's models. Configure never creates a model allowlist:

- **No `modelPolicy.allow` yet:** the prompt is **Fallback models**. It starts from your primary model and fallbacks, and the models you select become fallbacks. `/model` and the model picker already show the models of every provider with working auth.
- **An existing `modelPolicy.allow`** (for the defaults or the selected agent): the prompt is **Models in /model picker**. It starts from the models that list already allows, wildcards included. Your selection replaces the provider's entries in that list, and unrelated providers stay as they are.
  - Configure writes exact `provider/model` refs. It never adds a `<provider>/*` wildcard on its own, because a picker can show fewer models than the provider has.
  - An existing `<provider>/*` stays while every model shown for that provider stays selected.
  - Saving credentials for a provider adds `<provider>/*` when the list hides all of that provider's models.

Per-model aliases and parameters stay under `agents.defaults.models`. Configure does not add selected models to that map, and those entries do not restrict model overrides by themselves.

Re-running provider auth keeps an existing `agents.defaults.model.primary`, even when the provider recommends its own default. Use `openclaw models auth login --provider <id> --set-default` or `openclaw models set <model>` to intentionally change the default model.
</Note>

After a provider auth choice, the model pickers show that provider first, including coding-plan variants for Volcengine and BytePlus (`volcengine-plan/*`, `byteplus-plan/*`). If that filter would be empty, the full catalog is shown.

## Memory section

`openclaw configure --section memory` sets up optional semantic memory search. Choose an embedding provider and model, then use existing credentials, enter a masked API key, or select a SecretRef. The selected account and model must pass a small test embedding request before saving; stored OAuth credentials do not guarantee embedding access. Shell-only environment variables may not reach the Gateway service.

For local servers, choose **lmstudio** or **ollama** (including configured aliases), start the server, and download the embedding model first. Ollama supports models such as `bge-m3` and `nomic-embed-text`; LM Studio defaults to `text-embedding-nomic-embed-text-v1.5`. Choose **Use existing credentials / no key** when the server needs no authentication. For managed llama.cpp, see [llama.cpp provider setup](/plugins/llama-cpp).

Skipping, a failed check, or declining to save leaves memory config and agent overrides unchanged. The flow does not download models or build an index. A provider change replaces the shared memory endpoint, headers, and key; agents with their own remote settings, or a pinned provider using the shared settings, keep their previous effective settings as per-agent overrides (SecretRefs stay references); other agents adopt the new shared defaults. An embedding change can require an index rebuild; see [Memory configuration](/reference/memory-config).

## Web section

`openclaw configure --section web` picks a web-search provider and configures its credentials. Some providers show provider-specific follow-ups:

- **Grok** can offer optional `x_search` setup with the same xAI OAuth profile or API key, and let you pick an `x_search` model.
- **Kimi** can ask for the Moonshot API region (`api.moonshot.ai` vs `api.moonshot.cn`) and the default Kimi web-search model.

## Other notes

- Plugin numeric fields require JSON number syntax; integer fields also require a whole number. Invalid answers show a validation error and stay on the same field so you can correct them.
- Gateway reconfiguration preserves existing `gateway.auth.allowTailscale`, `gateway.auth.rateLimit`, and `gateway.auth.identityScopes` policies. The selected auth mode replaces its credentials or trusted-proxy settings and removes fields belonging to other auth modes.
- After local config writes, configure installs selected downloadable plugins when the chosen setup path requires them. Remote gateway config does not install local plugin packages.
- Channel-oriented services (Slack/Discord/Matrix/Microsoft Teams) prompt for channel/room allowlists during setup. You can enter names or IDs. The wizard resolves names to IDs when possible.
- **Reinstall** keeps the existing Gateway service until the replacement is ready; cancelling or failing leaves it installed.
- After daemon setup, the Gateway status check waits the same startup grace period as onboarding. If the Gateway is still not detected, run `openclaw health`.
- Daemon install with token auth requires a token. A SecretRef-managed `gateway.auth.token` is validated but never written as plaintext into the service environment; an unresolved SecretRef blocks the install with remediation steps.
- If both `gateway.auth.token` and `gateway.auth.password` are configured and `gateway.auth.mode` is unset, configure blocks daemon install until you set the mode explicitly.

## Related

- [CLI reference](/cli)
- [Configuration](/gateway/configuration)
- Config CLI: [Config](/cli/config)
