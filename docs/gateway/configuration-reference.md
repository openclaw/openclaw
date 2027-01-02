---
summary: "Index of OpenClaw config sections, with a link to the page that documents each one"
title: "Configuration reference"
read_when:
  - You need exact field-level config semantics or defaults
  - You are validating channel, model, gateway, or tool config blocks
doc-schema-version: 1
---

Find the page that documents each key in `~/.openclaw/openclaw.json`. For setup recipes, see [Configuration](/gateway/configuration).

The config file is **JSON5**: comments and trailing commas are allowed. All fields are optional, and OpenClaw uses safe defaults for the ones you leave out.

`openclaw config schema` prints the live JSON Schema, including plugin and channel keys. If it disagrees with these pages, trust the schema. Agents should use the `gateway` tool action `config.schema.lookup` to read one path before editing it.

## Pages in this reference set

<a id="agent-defaults-multi-agent-sessions-and-messages" />
<a id="identity" />
<a id="channels" />
<a id="tools-and-custom-providers" />
<a id="worktreeroot" />
<a id="models" />
<a id="discovery" />
<a id="mdns-bonjour" />
<a id="wide-area-dns-sd" />
<a id="update" />
<a id="acp" />
<a id="wizard" />
<a id="bridge-legacy-removed" />
<a id="mcp" />
<a id="skills" />
<a id="plugins" />
<a id="codex-harness-plugin-config" />
<a id="canvas-widget-presenter" />
<a id="browser" />
<a id="ui" />
<a id="desktop" />
<a id="paired-node-desktops" />
<a id="gateway" />
<a id="gateway-field-details" />
<a id="openai-compatible-endpoints" />
<a id="multi-instance-isolation" />
<a id="gatewaytls" />
<a id="gatewayreload" />
<a id="cloud-worker-environments" />
<a id="crabbox-profile" />
<a id="static-ssh-development-profile" />
<a id="hooks" />
<a id="hook-http-contract" />
<a id="hook-agent-payload" />
<a id="hook-session-and-agent-policy" />
<a id="mapping-details" />
<a id="hook-retries-and-fan-out" />
<a id="gmail-integration" />
<a id="environment" />
<a id="env-inline-env-vars" />
<a id="env-var-substitution" />
<a id="secrets" />
<a id="secretsegressproxy" />
<a id="secretref" />
<a id="supported-credential-surface" />
<a id="secret-providers-config" />
<a id="auth-storage" />
<a id="config-includes-include" />
<a id="audit" />
<a id="logging" />
<a id="diagnostics" />
<a id="telemetry" />
<a id="automations-cron" />
<a id="cronfailurealert" />
<a id="media-model-template-variables" />

| Keys                                                          | Page                                                              |
| ------------------------------------------------------------- | ----------------------------------------------------------------- |
| `agents`, `bindings`, `session`, `messages`, `talk`           | [Agents](/gateway/config-agents)                                  |
| `channels`                                                    | [Channels](/gateway/config-channels)                              |
| `tools`, custom tool and model providers                      | [Tools and custom providers](/gateway/config-tools)               |
| `models`, `worktree*`, `discovery`, `update`, `acp`, `wizard` | [Runtime basics](/gateway/config-runtime)                         |
| `mcp`, `skills`, `plugins`, canvas widgets                    | [MCP, skills, and plugins](/gateway/config-extensions)            |
| `browser`, `ui`, `desktop`                                    | [Browser, UI, and desktop](/gateway/config-browser-ui-desktop)    |
| `gateway`                                                     | [Gateway](/gateway/config-gateway)                                |
| `gateway.sessionControl`                                      | [Session control opt-ins](#session-control-opt-ins)               |
| `cloudWorkers`                                                | [Cloud worker environments](/gateway/config-cloud-workers)        |
| `hooks`                                                       | [Hooks](/gateway/config-hooks)                                    |
| `env`, `secrets`, `auth`, `$include`                          | [Environment, secrets, and includes](/gateway/config-secrets-env) |
| `audit`, `logging`, `diagnostics`, `telemetry`                | [Observability](/gateway/config-observability)                    |
| `cron`, media model template variables                        | [Automations and media variables](/gateway/config-automation)     |
| `memory`                                                      | [Memory configuration](/reference/memory-config)                  |
| `storage.locations`                                           | [Storage locations](/concepts/storage-locations)                  |
| `database`                                                    | [PostgreSQL operator guide](/gateway/postgresql)                  |
| `timeouts`                                                    | [Operation timeouts](#operation-timeouts)                         |

## Session control opt-ins

<a id="publication-reader-opt-in" />
<a id="active-steering-opt-in" />
<a id="publication-writer-opt-in" />

These keys under `gateway.sessionControl` are independent of each other.

| Key                       | Type    | Default | Allows                                                                                                                                                          |
| ------------------------- | ------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `publicationReadEnabled`  | boolean | `false` | Restricted publication-reader connections. Device and source permissions are still required. See [Session Share](/plugins/session-share#outbound-gateway-pull). |
| `publicationWriteEnabled` | boolean | `false` | Restricted publication-writer requests. The source plugin must also enable its writer capability and admit the device.                                          |
| `steeringEnabled`         | boolean | `false` | Authenticated people to steer a run that is already active. It does not start idle sessions.                                                                    |

Turning a key off refuses new requests. A request that was already accepted may finish. When you retry a steering request, keep its original message ID.

## Operation timeouts

Use `timeouts` to change how long OpenClaw waits for a particular operation. For example, this gives session title generation 45 seconds instead of 15 seconds without changing how long an agent can run:

```json5
{
  timeouts: {
    "session-title": 45000,
  },
}
```

| Key        | Type                                         | Default | What it changes                                                             |
| ---------- | -------------------------------------------- | ------- | --------------------------------------------------------------------------- |
| `timeouts` | Map of operation names to whole milliseconds | Unset   | Sets a default for each named operation. Related operations can inherit it. |

These waits have their own settings in `timeouts`. Raising `session-title` does not extend them.

| Operation key                       | Default   | What it controls                                                                                                                           |
| ----------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `agent.cli-session-slot`            | 10000 ms  | How long an internal turn waits for a busy Claude CLI session slot before reporting that none opened. User messages do not use this limit. |
| `agent.cli-session-slot-user`       | No limit  | How long a user message waits for a busy Claude CLI session slot before reporting that none opened. Use positive whole milliseconds.       |
| `cli-state-read`                    | 5000 ms   | How long a one-shot CLI command waits for a schema lease before a fresh shared SQLite read.                                                |
| `doctor.backup-folder`              | 5000 ms   | On macOS, Doctor reports and skips slow backup folders after this wait. During updates, it skips scanning recorded backup folders.         |
| `gateway.chat-history-wait`         | 3000 ms   | How long a send tied to a chat branch waits for history to rebuild before asking you to try again.                                         |
| `gateway.cron-add-naming`           | 5000 ms   | An unnamed automation is saved with its prompt-derived name if the model has not answered.                                                 |
| `gateway.desktop-connect`           | 10000 ms  | How long Desktop waits to connect and sign in to a screen or sandbox browser viewer when a view starts.                                    |
| `gateway.discussion-title-wait`     | 10000 ms  | The discussion opens without waiting any longer for a title. Title generation can finish later.                                            |
| `gateway.sandbox-desktop-probe`     | 1000 ms   | How long Desktop checks that a sandbox browser viewer answers before it starts a view.                                                     |
| `gateway.session-file-stat-probe`   | 2000 ms   | Shared budget for passive `sessions.files.stat` file-availability probes in one request. A probe that cannot finish returns `unknown`.     |
| `projects.project-checkout-wait`    | 30000 ms  | How long to wait for a busy project checkout. Automatic naming also stops waiting when its title budget runs out.                          |
| `sandbox.browser-lookup`            | 5000 ms   | How long Desktop waits for Docker to find a sandbox browser. The check of its mounts has its own limit, `sandbox.mount-inspect`.           |
| `sessions.transcript-rebuild-stall` | 180000 ms | How long a chat history rebuild can go without progress before it is stopped and tried again.                                              |

For example, with a 45-second title budget and the default checkout setting, naming waits at most 30 seconds for the checkout. Set `"projects.project-checkout-wait": 40000` to allow up to 40 seconds if that much time remains in the title budget.

Keep the automation and discussion waits well below 60 seconds when using the Dashboard. A visible browser reconnects if the request receives no first reply within 60 seconds; raising either budget does not extend that limit.

Find the key and its default in the [operation timeout catalog (JSON)](https://github.com/openclaw/openclaw/blob/main/docs/reference/operation-timeouts.json). Search by key or by the affected component. Each entry identifies the setting, its unit, and where the default comes from. Some defaults depend on the caller rather than a fixed duration.

Use the exact operation name as one quoted key, including any dots. Values run from `1` to `2147000000` milliseconds. There's no wildcard. To return to the built-in default, remove the key from both the config and the environment. Don't set it to `0`.

For a CLI or service that starts before it can read the config, set `OPENCLAW_TIMEOUTS` in its launch environment. Use a JSON object such as `{"session-title":45000}`. When both sources set the same key, the config value wins. For Gateway and CLI operations that take whole seconds, OpenClaw rounds the millisecond override up.

For example, `OPENCLAW_TIMEOUTS='{"cli-state-read":750}' openclaw skills list --json` allows up to 750 ms for another command to finish setting up shared state. The command and its read worker share that budget. This setting leaves query execution and Gateway reads unchanged. Offline maintenance still refuses reads immediately.

Use an existing feature setting or an explicit command timeout when available. For example, [`agents.defaults.timeoutSeconds`](/gateway/config-agents/models#defaults-for-each-run) controls each model attempt and accepts `0` for no limit. That setting is in seconds, not milliseconds. A longer operation timeout doesn't extend a shorter caller deadline, a permission or protocol limit, or an external service's timeout. Ending a wait doesn't necessarily cancel work already dispatched.

## Related

- [Configuration](/gateway/configuration)
- [Configuration examples](/gateway/configuration-examples)
- [Doctor](/gateway/doctor)
- [Cloud Workers](/gateway/cloud-workers): the feature that the worker settings configure
- [Slash commands](/tools/slash-commands)
- [`openclaw configure`](/cli/configure): edit these settings through prompts
