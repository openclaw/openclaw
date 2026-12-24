---
summary: "Configuration overview: common tasks, quick setup, and links to the Configuration reference"
read_when:
  - Setting up OpenClaw for the first time
  - Looking for common configuration patterns
  - Navigating to specific config sections
title: "Configuration"
---

OpenClaw reads an optional **JSON5** config (comments and trailing commas allowed) from `~/.openclaw/openclaw.json`. If the file is missing, OpenClaw uses safe defaults.

Add a config to connect channels, control who can message the bot, or change models, tools, sandboxing, automation, sessions, and networking. The [Configuration reference](/gateway/configuration-reference) lists every section.

`agents.defaults` sets how agents behave, and entries under `agents.entries` override it for one agent. Other root keys hold infrastructure and settings shared by all agents.

To keep the config somewhere else, point `OPENCLAW_CONFIG_PATH` at the real file. OpenClaw does not write config through a symlinked file; a symlinked state directory is fine.

<Tip>
**New to configuration?** Run `openclaw onboard` for guided setup, or copy a complete config from [Configuration examples](/gateway/configuration-examples).
</Tip>

## Minimal config

For a new setup, save this as `~/.openclaw/openclaw.json`. If you already have a config, merge the settings you want instead of replacing the file. `openclaw config file` prints the active path.

```json5
// ~/.openclaw/openclaw.json
{
  agents: { defaults: { workspace: "~/.openclaw/workspace" } },
  channels: { whatsapp: { allowFrom: ["+15555550123"] } },
}
```

## Editing config

<Tabs>
  <Tab title="Interactive wizard">
    Run on the machine that hosts your Gateway:

    ```bash
    openclaw onboard       # full onboarding flow
    openclaw configure     # edit selected settings
    ```

  </Tab>
  <Tab title="CLI (one-liners)">
    Each command reads or changes only the named path:

    ```bash
    openclaw config get agents.defaults.workspace
    openclaw config set agents.defaults.userTimezone "Europe/Vienna"
    openclaw config unset plugins.entries.brave.config.webSearch.apiKey
    ```

  </Tab>
  <Tab title="Control UI">
    Open [http://127.0.0.1:18789](http://127.0.0.1:18789) and use the **Config** tab. Common fields appear first. Select **Show advanced** to see the rest, or search, which covers both. The **Raw JSON** editor edits the config as text.
  </Tab>
  <Tab title="Direct edit">
    Edit `~/.openclaw/openclaw.json` and merge new keys into the existing objects. The Gateway watches the file and applies changes automatically (see [hot reload](/gateway/configuration/hot-reload)).
  </Tab>
</Tabs>

Agents and tools can read the docs for one field with `config.schema.lookup`, and read or write config over the [Config RPC](/gateway/configuration/config-rpc). `openclaw config schema` prints the full JSON Schema.

## Strict validation

<Warning>
Unknown keys, malformed types, and invalid values make the Gateway **refuse to start**. Run `openclaw doctor --fix` to repair legacy keys. The only extra root key allowed is `$schema` (string), for editor support.
</Warning>

When validation fails:

- `openclaw gateway run` reports the issues and exits with code `78`.
- Only diagnostic commands work: `openclaw doctor`, `openclaw logs`, `openclaw health`, and `openclaw status`.
- `openclaw doctor` shows the exact issues.
- `openclaw doctor --fix` applies repairs. `--repair` is the same flag, and `--yes` skips prompts.

An invalid edit to a running Gateway is skipped, and the last accepted config stays in use.

At startup the Gateway migrates legacy keys itself when the whole result validates. It does not migrate configs that use `$include`, are managed by Nix, or were written by a newer OpenClaw version. See [Legacy config key migrations](/gateway/doctor#detailed-behavior-and-rationale).

### Recover a damaged config

OpenClaw blocks writes that would remove `gateway.mode` or shrink the file by more than half. The active config stays unchanged, and the rejected version is saved as `<path>.rejected.<timestamp>` when possible.

The Gateway keeps `.bak` copies and a last-known-good copy. If you edit the file yourself, OpenClaw keeps your version, even if it is much smaller. If it looks cut off, the Gateway log and `openclaw doctor` name a copy to compare it with. To go back, open that copy and check that it has your settings. Then stop the Gateway, copy it over `openclaw.json`, and start the Gateway again. To keep your version, first check that `openclaw config validate` accepts it, that it has `gateway.mode`, and that no secret was replaced with `***`. Then copy it over `openclaw.json.last-good` and restart the Gateway, which ends the notice.

When a changed file is missing `gateway.mode`, OpenClaw restores the `.bak` copy by itself if it is usable. `openclaw doctor --fix` can also restore one when the file has invalid values it cannot repair. The replaced file is saved as `.clobbered.*`.

If the config file is missing, `openclaw doctor --fix` can restore it from a verified `.bak` or `.last-good` copy and tells you which copy it used. Run it before you create a new config or set `gateway.mode`. Recent changes may be missing from that copy. To start over, run `openclaw reset --scope config`.

If the file has a syntax error, `openclaw doctor --fix` can only remove extra text before an otherwise valid config. It does not restore a copy. For any other syntax error, save a copy of the broken file, then fix it or copy `.last-good` or `.bak` over it.

## Configuration pages

| Page                                                                  | Read it when                                                                            |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| [Common tasks](/gateway/configuration/common-tasks)                   | You want a copy-paste recipe for a channel, model, access rule, session, or automation. |
| [Config hot reload](/gateway/configuration/hot-reload)                | An edit did not take effect, or you need to know what forces a Gateway restart.         |
| [Config RPC](/gateway/configuration/config-rpc)                       | Tooling writes config over the gateway API instead of editing the file.                 |
| [Environment variables](/gateway/configuration/environment-variables) | You are deciding where an API key lives, or using `${VAR}` substitution or secret refs. |

## Where each section moved

<a id="full-reference" />

- <a id="common-tasks" />[Common tasks](/gateway/configuration/common-tasks#common-tasks)
- <a id="set-up-a-channel-whatsapp-telegram-discord-etc" />[Set up a channel (WhatsApp, Telegram, Discord, etc.)](/gateway/configuration/common-tasks#set-up-a-channel-whatsapp-telegram-discord-etc)
- <a id="choose-and-configure-models" />[Choose and configure models](/gateway/configuration/common-tasks#choose-and-configure-models)
- <a id="control-who-can-message-the-bot" />[Control who can message the bot](/gateway/configuration/common-tasks#control-who-can-message-the-bot)
- <a id="set-up-group-chat-mention-gating" />[Set up group chat mention gating](/gateway/configuration/common-tasks#set-up-group-chat-mention-gating)
- <a id="restrict-skills-per-agent" />[Restrict skills per agent](/gateway/configuration/common-tasks#restrict-skills-per-agent)
- <a id="configure-per-channel-health-monitoring" />[Configure per-channel health monitoring](/gateway/configuration/common-tasks#configure-per-channel-health-monitoring)
- <a id="configure-sessions-and-resets" />[Configure sessions and resets](/gateway/configuration/common-tasks#configure-sessions-and-resets)
- <a id="enable-sandboxing" />[Enable sandboxing](/gateway/configuration/common-tasks#enable-sandboxing)
- <a id="enable-relay-backed-push-for-official-ios-builds" />[Enable relay-backed push for official iOS builds](/gateway/configuration/common-tasks#enable-relay-backed-push-for-official-ios-builds)
- <a id="set-up-heartbeat-periodic-check-ins" />[Set up periodic check-ins](/gateway/configuration/common-tasks#set-up-heartbeat-periodic-check-ins)
- <a id="configure-cron-jobs" />[Configure cron jobs](/gateway/configuration/common-tasks#configure-cron-jobs)
- <a id="set-up-webhooks-hooks" />[Set up webhooks (hooks)](/gateway/configuration/common-tasks#set-up-webhooks-hooks)
- <a id="configure-multi-agent-routing" />[Configure multi-agent routing](/gateway/configuration/common-tasks#configure-multi-agent-routing)
- <a id="split-config-into-multiple-files-include" />[Split config into multiple files ($include)](/gateway/configuration/common-tasks#split-config-into-multiple-files-include)
- <a id="config-hot-reload" />[Config hot reload](/gateway/configuration/hot-reload#config-hot-reload)
- <a id="reload-modes" />[Reload modes](/gateway/configuration/hot-reload#reload-modes)
- <a id="what-hot-applies-vs-what-needs-a-restart" />[What hot-applies vs what needs a restart](/gateway/configuration/hot-reload#what-hot-applies-vs-what-needs-a-restart)
- <a id="reload-planning" />[Reload planning](/gateway/configuration/hot-reload#reload-planning)
- <a id="config-rpc-(programmatic-updates)" /><a id="config-rpc-programmatic-updates" />[Config RPC (programmatic updates)](/gateway/configuration/config-rpc#config-rpc-programmatic-updates)
- <a id="environment-variables" />[Environment variables](/gateway/configuration/environment-variables#environment-variables)
- <a id="shell-env-import-optional" />[Shell env import (optional)](/gateway/configuration/environment-variables#shell-env-import-optional)
- <a id="env-var-substitution-in-config-values" />[Env var substitution in config values](/gateway/configuration/environment-variables#env-var-substitution-in-config-values)
- <a id="secret-refs-env-file-exec-store" />[Secret refs (env, file, exec, store)](/gateway/configuration/environment-variables#secret-refs-env-file-exec-store)

## Related

- [Configuration reference](/gateway/configuration-reference)
- [Configuration examples](/gateway/configuration-examples)
- [Gateway runbook](/gateway)
- [`openclaw config`](/cli/config) — read and write these settings from the CLI
- [`openclaw configure`](/cli/configure) — guided editor for these settings
- [Docker](/install/docker) — container deployment, its environment variables, and the mounted config and state paths
- [Security audit checks](/gateway/security/audit-checks) — what the audit flags in this configuration
- [Trusted proxy auth](/gateway/trusted-proxy-auth) — configuring the Gateway behind a reverse proxy
