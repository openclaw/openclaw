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

Before `openclaw configure` changes local credentials or configuration, OpenClaw compares the selected CLI state/config paths with the local Gateway or its installed service. A proven mismatch stops before the write. A remote Gateway or an authenticated path that cannot be verified produces a warning instead.

On Windows, this comparison ignores letter case, including for directories that do not exist yet.

This comparison also applies when `OPENCLAW_HOME` relocates the CLI's default state directory. The installed service's recorded environment determines its paths, including while the Gateway is stopped. The CLI's path overrides do not replace them. If the service definition or its recorded paths cannot be verified, OpenClaw warns and leaves configuration available. Inspect the service with `openclaw gateway status --deep` before relying on local changes to reach it.

`--section <section>`: repeatable section filter. Available sections:

`workspace`, `model`, `memory`, `web`, `gateway`, `daemon`, `channels`, `plugins`, `skills`, `health`

```bash
openclaw configure
openclaw configure --section web
openclaw configure --section memory
openclaw configure --section model --section channels
openclaw configure --section gateway --section daemon
```

Selecting `gateway`, `daemon`, or `health` (or running the full wizard with no `--section`) prompts where the Gateway runs and updates `gateway.mode`. Section filters that skip all three go straight to the requested setup with no gateway-mode prompt. Picking remote gateway mode writes the remote config and exits immediately. It does not run local-only steps like plugin installs.

Gateway, daemon, health, and web settings do not require an agent owner. Workspace, model, memory, plugin, skill, and channel setup use the configured System Agent in an explicit fleet. If none is configured, the wizard asks which existing agent to use. That selection applies to the remaining agent-scoped sections without changing the System Agent setting. Channel setup uses the selected workspace for plugin discovery. Removing channel configuration does not require an agent selection.

<Note>
`openclaw configure` requires an interactive terminal (both stdin and stdout must be TTYs). Without one it prints the equivalent non-interactive `openclaw config get|set|patch|validate` commands and exits with an error instead of partially running.
</Note>

## Gateway section

First-run `openclaw onboard` and `openclaw setup` generate a Gateway secret in
token mode without a token/password picker. They preserve existing password
mode. Use their `--gateway-auth password` or `--gateway-password <value>` flags
to choose a password explicitly. Tailscale Funnel still requires password mode.
The local `configure` Gateway section retains its auth-mode picker for targeted
reconfiguration. The mode selects the configured secret. Clients may send it
in either `auth.token` or `auth.password`.

Changing an existing Gateway's non-loopback bind to **Loopback** shows a
node-reachability warning before saving, including implicit container defaults
and changes forced by Tailscale. Nodes using
the previous direct network address may disconnect while remaining paired. Plan
a protected, reachable endpoint supported by each node client, update its saved
endpoint, and verify reconnection. Configure does not migrate node endpoints or
change pairing. See [Remote access](/gateway/remote) and the CLI node host
[SSH tunnel example (token auth)](/nodes/node-host#remote-gateway-via-ssh-tunnel-loopback-bind).
That example does not apply to Trusted Proxy auth and is not a firmware migration
procedure for other devices.

Remote configuration asks for one **Gateway secret** and stores it as
`gateway.remote.token`, whether the remote Gateway calls it a token or password.

For **Trusted Proxy** auth, enter comma-separated IPv4 or IPv6 addresses or CIDR ranges, such as `10.0.0.1, ::1, 10.0.0.0/24`. The wizard rejects malformed addresses and empty entries before saving. It ignores surrounding whitespace.

For **Trusted Proxy** auth, an address or CIDR that matches a loopback source shows a security warning. The wizard then asks for explicit consent before it sets `gateway.auth.trustedProxy.allowLoopback`. Declining leaves it unset and warns that loopback proxy requests will be rejected at runtime. See [Trusted proxy auth](/gateway/trusted-proxy-auth#configure-with-the-wizard) for the trust requirements.

Reconfiguring trusted-proxy mode defaults the loopback prompt to the existing opt-in and preserves `deviceAutoApprove` unchanged. An explicit refusal revokes loopback consent. Without a matching loopback source, the existing setting is retained.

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

Re-running provider auth from configure preserves an existing `agents.defaults.model.primary`, even when the provider's auth step returns a config patch with its own recommended default model. Adding or reauthing a provider makes its models available without taking over your current primary model. Use `openclaw models auth login --provider <id> --set-default` or `openclaw models set <model>` to intentionally change the default model.
</Note>

When configure starts from a provider auth choice, the default-model and model-policy pickers prefer that provider automatically. For paired providers such as Volcengine and BytePlus, the same preference also matches their coding-plan variants (`volcengine-plan/*`, `byteplus-plan/*`). If the preferred-provider filter would produce an empty list, configure falls back to the unfiltered catalog instead of showing a blank picker.

## Memory section

`openclaw configure --section memory` offers optional semantic memory search setup.
Choose an available embedding provider and its default or an explicit model,
then use existing credentials, enter a masked API key, or select a SecretRef.
For local servers, choose **lmstudio** or **ollama** (including configured provider
aliases). Start the server and download the embedding model first. Ollama supports
models such as `bge-m3` and `nomic-embed-text`; LM Studio defaults to
`text-embedding-nomic-embed-text-v1.5`. Choose **Use existing credentials / no key**
when the server needs no authentication. The check allows time to load an
already-downloaded model. Managed llama.cpp setup remains available through the
[llama.cpp provider setup](/plugins/llama-cpp).
Stored OAuth credentials are not a guarantee of embedding access: the selected
account and model must pass a small synthetic embedding request before saving.
Shell-only environment variables may not be available to the Gateway service.

Skipping, a failed check, or declining to save leaves the memory section unsaved.
The flow does not download local models, create an index, or re-index memories.
A provider change drops the old shared memory endpoint, headers, and key. Agents
with their own remote settings, or a pinned provider inheriting shared remote
settings, keep their previous effective provider, model, endpoint, and credentials
in explicit per-agent overrides. SecretRefs remain references. Other agents adopt
the new shared defaults. Skipping, failed checks, and declining save leave all
agent overrides unchanged.
An embedding identity change can require an explicit index rebuild afterward;
see [Memory configuration](/reference/memory-config).

## Web section

`openclaw configure --section web` picks a web-search provider and configures its credentials. Some providers show provider-specific follow-ups:

- **Grok** can offer optional `x_search` setup with the same xAI OAuth profile or API key, and let you pick an `x_search` model.
- **Kimi** can ask for the Moonshot API region (`api.moonshot.ai` vs `api.moonshot.cn`) and the default Kimi web-search model.

## Other notes

- Plugin numeric fields require JSON number syntax; integer fields also require a whole number. Invalid answers show a validation error and stay on the same field so you can correct them.
- Gateway reconfiguration preserves existing `gateway.auth.allowTailscale`, `gateway.auth.rateLimit`, and `gateway.auth.identityScopes` policies. The selected auth mode replaces its credentials or trusted-proxy settings and removes fields belonging to other auth modes.
- After local config writes, configure installs selected downloadable plugins when the chosen setup path requires them. Remote gateway config does not install local plugin packages.
- Channel-oriented services (Slack/Discord/Matrix/Microsoft Teams) prompt for channel/room allowlists during setup. You can enter names or IDs. The wizard resolves names to IDs when possible.
- Choosing **Reinstall** keeps the existing Gateway service in place while you select its runtime and configure validates authentication and prepares the replacement. Cancelling or failing during preparation leaves the existing service installed.
- After successful daemon setup, the final Gateway status uses the same platform-specific startup grace period as onboarding before reporting reachability. Service installation and Gateway reachability are separate outcomes. If the Gateway is still not detected, run `openclaw health` to check it again.
- If you run the daemon install step, token auth requires a token. If `gateway.auth.token` is SecretRef-managed, configure validates the SecretRef. It does not persist resolved plaintext token values into supervisor service environment metadata. If the SecretRef is unresolved, configure blocks daemon install with actionable remediation guidance.
- If both `gateway.auth.token` and `gateway.auth.password` are configured and `gateway.auth.mode` is unset, configure blocks daemon install until you set the mode explicitly.

## Related

- [CLI reference](/cli)
- [Configuration](/gateway/configuration)
- Config CLI: [Config](/cli/config)
