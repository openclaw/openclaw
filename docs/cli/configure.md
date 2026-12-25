---
summary: "CLI reference for `openclaw configure` (interactive configuration prompts)"
read_when:
  - You want to tweak credentials, devices, or agent defaults interactively
title: "Configure"
---

# `openclaw configure`

Change parts of an existing setup with guided prompts. `openclaw config` without a subcommand opens the same prompts.

- First-time setup: use `openclaw onboard`, or `openclaw setup --baseline` for the config and workspace only.
- Channel accounts only: use `openclaw channels add`.
- Scripts: use [`openclaw config get|set|patch|validate`](/cli/config). `configure` needs an interactive terminal.

```bash
openclaw configure
openclaw configure --section web
openclaw configure --section memory
openclaw configure --section model --section channels
openclaw configure --section gateway --section daemon
```

`--section` can be repeated. Sections: `workspace`, `model`, `memory`, `web`, `gateway`, `daemon`, `channels`, `plugins`, `skills`, `health`.

The command stops if the CLI and the local Gateway use different state or config paths. If it only warns, check the service with `openclaw gateway status --deep`.

With several agents, the workspace, model, memory, plugin, skill, and channel sections change the default agent. If none is set, the wizard asks which agent to use.

## Gateway section

You first choose where the Gateway runs. Remote mode saves only the connection. It asks for one **Gateway secret**, which works whether the remote Gateway calls it a token or a password.

- **Auth mode:** choose token, password, or trusted proxy. Tailscale Funnel requires a password. Settings of the other modes are removed.
- **Loopback:** when you change a network Gateway to loopback, remote nodes disconnect. They stay paired. Give them another address first; see [Remote access](/gateway/remote).
- **Trusted Proxy:** enter addresses or CIDR ranges separated by commas, such as `10.0.0.1, ::1, 10.0.0.0/24`. A loopback address needs your consent, because it sets `gateway.auth.trustedProxy.allowLoopback`. See [Trusted proxy auth](/gateway/trusted-proxy-auth#configure-with-the-wizard).

### Service

- Token auth needs a token before you install the service. If the token is a SecretRef that cannot be resolved, the installation stops and explains the fix.
- If both `gateway.auth.token` and `gateway.auth.password` are set, set `gateway.auth.mode` first.
- **Reinstall** keeps the current service until the new one is ready.
- The Daemon section does not save `gateway.port`. It blocks a change to an unsaved port if there is no service yet or if the service command explicitly uses the CLI's current port. **Restart** keeps the existing service definition.
- To change both ports, make sure the new port is free, then run `openclaw gateway install --force --port <port>`. When `openclaw gateway status` shows that port and `Connectivity check: ok`, run `openclaw config set gateway.port <port>`. Use the same `--profile`, `--container` and `OPENCLAW_*` variables as for `openclaw configure`. To change only the service port, run just the install command. `OPENCLAW_GATEWAY_PORT` still overrides `gateway.port`.
- A reinstall does not replace a systemd drop-in that sets the service command, so set the new port there first. The install command does not change a system-level service: edit its unit, reload systemd and restart it instead.
- If the Gateway is not detected afterward, run `openclaw health`.

## Model section

Choose a provider. **More…** opens a searchable list of all providers. Signing in again does not change your default model. To change it, use `openclaw models set <model>` or `openclaw models auth login --provider <id> --set-default`.

Then select models:

- **Fallback models** appears when you have no `modelPolicy.allow` list. The models you select become fallbacks.
- **Models in /model picker** appears when you have that list. Your selection replaces this provider's entries. Other providers stay as they are, and a `<provider>/*` entry stays while all its models are selected. If the list hides every model of a provider you sign in to, `<provider>/*` is added.

Aliases and parameters for each model are in `agents.defaults.models`. They do not restrict which models can be used.

## Memory section

Set up semantic memory search. Choose an embedding provider and model, then use existing credentials, an API key, or a SecretRef. OpenClaw sends a small test request before it saves. A chat subscription sign-in does not always include embeddings, and variables from your shell may not reach the Gateway service.

For a local server, choose **lmstudio** or **ollama**. Start the server and download the model first. Ollama supports models such as `bge-m3` and `nomic-embed-text`; LM Studio uses `text-embedding-nomic-embed-text-v1.5` by default. Choose **Use existing credentials / no key** if the server has no sign-in. For llama.cpp, see [llama.cpp provider setup](/plugins/llama-cpp).

If you skip or the test fails, nothing changes. Agents with their own memory settings keep them. A new model can require an index rebuild; see [Memory configuration](/reference/memory-config).

## Web section

Choose a web-search provider and enter its credentials.

- **Grok** can also set up `x_search` with the same xAI sign-in.
- **Kimi** can ask for the API region (`api.moonshot.ai` or `api.moonshot.cn`) and the search model.

## Channels section

Slack, Discord, Matrix, and Microsoft Teams ask which channels or rooms to allow. Enter names or IDs; names are changed to IDs when possible. Needed plugins are installed for a local Gateway.

## Related

- [CLI reference](/cli)
- [Configuration](/gateway/configuration)
- [Config](/cli/config)
