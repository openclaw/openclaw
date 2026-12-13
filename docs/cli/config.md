---
summary: "CLI reference for `openclaw config` (get/set/patch/unset/file/schema/validate)"
read_when:
  - You want to read or edit config non-interactively
  - You manage config externally and want OpenClaw to leave it unchanged
title: "Config"
sidebarTitle: "Config"
---

Read, change, and check `openclaw.json` from the terminal. `openclaw config` without a subcommand opens the same guided setup as [`openclaw configure`](/cli/configure).

## Examples

```bash
openclaw config file
openclaw config --section gateway --section daemon
openclaw config get browser.executablePath
openclaw config set browser.executablePath "/usr/bin/google-chrome"
openclaw config set browser.profiles.work '{"cdpPort":18801,"executablePath":"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}' --strict-json --merge
openclaw config set agents.defaults.userTimezone "Europe/Vienna"
openclaw config set 'agents.entries.main.tools.exec.node' "node-id-or-name"
openclaw config set agents.defaults.models '{"openai/gpt-5.4":{}}' --strict-json --merge
openclaw config set channels.discord.token --ref-provider default --ref-source env --ref-id DISCORD_BOT_TOKEN --dry-run
openclaw config patch --file ./openclaw.patch.json5 --dry-run
openclaw config unset plugins.entries.brave.config.webSearch.apiKey
openclaw config validate
```

`--section <section>` opens one part of the guided setup and can be repeated: `workspace`, `model`, `memory`, `web`, `gateway`, `daemon`, `channels`, `plugins`, `skills`, or `health`.

## Writes with a running Gateway

`config set`, `config patch`, and `config unset` send the change to the local Gateway when it is running, and otherwise write the file. If the config changed in the meantime, the write is rejected; run the command again. If the result is unclear, check the value with `openclaw config get` before you retry.

Stop the Gateway first for these changes:

- `database.*` settings
- a value of `null` that must stay in the file
- turning an escaped `$${VAR}` into a `${VAR}` reference
- setting `agents.defaults.authInheritance` or `agents.defaults.sessionStore.agentId` together with agent or `session.store` changes. You can also run it as a separate command.

## Externally managed config

If a deployment system manages your config, make it read-only. Set this in the environment of the Gateway service or container, and of every CLI process:

```bash
export OPENCLAW_CONFIG_READONLY=1
openclaw config validate
openclaw gateway run
```

Only the value `1` works, and setting it in config `env` has no effect.

- `config get`, `file`, `schema`, and `validate` still work. Everything that writes config is refused: setup, onboarding, plugin changes, and `openclaw update`.
- Change the config in your deployment system, then reload or restart the Gateway.
- `OPENCLAW_STATE_DIR` must still be writable.
- `openclaw doctor --fix --non-interactive` repairs state and prints config fixes as a patch for you to apply. If the config prevents startup, it exits nonzero and names the edits.

`OPENCLAW_NIX_MODE=1` also makes config read-only. For Nix, see [Nix](/install/nix).

## Commands

### Paths

Use dots or brackets. Quote paths with brackets so that your shell does not expand them:

```bash
openclaw config get agents.defaults.workspace
openclaw config get agents.entries.main
openclaw config set 'agents.entries.work.tools.exec.node' "node-id-or-name"
```

Use `[0]` for a list position and `["0"]` for a key that is a number.

Use `agents.entries.<id>` to edit an agent. Old `agents.list[0]` paths still work. Removing an entry here deletes only its config; use [`openclaw agents delete`](/cli/agents) to remove the agent completely.

If you change `session.store`, set `agents.defaults.sessionStore.agentId` again in the same batch when the CLI warns that it was cleared.

### `config get`

Prints one value. Secrets are never shown. `--json` prints JSON, also for errors.

```bash
openclaw config get browser.executablePath
openclaw config get agents.defaults.model --json
```

If a path is valid but not set, the command says that the default applies. For an unknown path, look at `openclaw config schema`.

### `config file`

Prints the path of the active config file. `--json` returns it under `path`. Set `OPENCLAW_CONFIG_PATH` to use another file.

### `config schema`

Prints the JSON schema for `openclaw.json`, including installed plugins and channels when they can be read. Use it for editor completion:

```bash
openclaw config schema > openclaw.schema.json
```

Custom clients can look up one path with the `config.schema.lookup` RPC.

### `config validate`

Checks the config without changing it or starting the Gateway. It exits `1` if there is a problem.

```bash
openclaw config validate
openclaw config validate --json
```

Run it on the Gateway host, where the same plugins and secret commands are installed. With a missing plugin, its settings are not checked.

`--json` returns `valid`, `error`, and `issues`. Each issue has `path` and `message`, and `file` and `line` when known. For `code: "unrecognized_keys"`, `keys` lists the names. For retired settings, `repairHint` gives the fix.

- **Retired settings:** run `openclaw doctor --fix`.
- **Syntax errors:** save a copy of the broken file, then fix it or restore a nearby `.last-good` or `.bak` file.
- Provider and runtime `params` accept any key. Check those names in the provider docs.

## Values

`config set` reads values as JSON5, and treats anything else as text. `--strict-json` accepts only standard JSON. `--json` is an old name for `--strict-json`, except with `--dry-run`, where it also prints the result as JSON.

```bash
openclaw config set agents.defaults.typingMode "never"
openclaw config set gateway.port 19001 --strict-json
openclaw config set channels.whatsapp.groups '{"*":{"requireMention":true}}' --strict-json
```

For values that are hard to quote, use [`config patch --file`](#config-patch).

### Merge or replace

When a model uses string shorthand, setting its `fallbacks` or a supported tool-model `timeoutMs` preserves that string as `primary`. This also applies to chat `/config set`. Setting `primary` explicitly replaces the primary, and setting the whole model still replaces the whole value.

When a write changes `agents.defaults.model` or a per-agent `agents.entries.*.model`, OpenClaw resolves each changed primary or fallback through the configured catalogs and the selected provider's model resolver before writing. Provider-supported exact `provider/model` pins are accepted even when absent from the curated picker; validation does not replace the selected model. Unknown model references are rejected without changing the active config. Refusals for newly authored per-agent references include the entered value and resolver reason; inherited values and environment-expanded details remain redacted. Run `openclaw models list` to browse the picker, or check the provider's documentation for an exact model ID. Successful validation does not prove that your account can call the model. [`openclaw models set`](/cli/models#common-commands) is deliberately more permissive for the same setting: it saves a model the local catalog cannot confirm and prints a warning instead of rejecting the write.

Provider registration during model validation sees the full candidate config,
including other values in the same patch. A provider-specific option and its
supported model choice can therefore change atomically.

<Note>
Object assignment replaces the target path by default. Protected paths that commonly hold user-added entries refuse replacements that would remove existing entries unless you pass `--replace`: `agents.defaults.models`, `agents.entries`, `agents.entries.<id>.models`, `agents.list[<index>].models`, `channels.<id>.accounts`, `mcp.servers`, `models.providers`, `models.providers.<id>`, `models.providers.<id>.models`, `plugins.entries`, `secrets.providers`, and `auth.profiles`.
</Note>

Use `--merge` when adding entries to those maps:

```bash
openclaw config set models.providers.ollama.models '[{"id":"llama3.2","name":"Llama 3.2"}]' --strict-json --merge
```

### Models

Changes to `agents.defaults.model` and `agents.entries.*.model` are checked, and unknown models are rejected. Find the exact ID with `openclaw models list`. This does not prove that your account can use the model. To save a model that the catalog does not know, use [`openclaw models set`](/cli/models#common-commands).

### Conditional writes

In automation, write only if the value is still what you expect:

```bash
openclaw config set gateway.port 19001 --strict-json --expect-current-json 18789
openclaw config set gateway.port 19001 --strict-json --expect-current-absent
```

If it differs, nothing is saved and the command exits `1`. `null` does not count as absent. You cannot combine these flags with each other, a batch, or `--dry-run`.

## `config set` modes

<Tabs>
  <Tab title="Value mode">
    ```bash
    openclaw config set <path> <value>
    ```
  </Tab>
  <Tab title="SecretRef builder mode">
    ```bash
    openclaw config set channels.discord.token \
      --ref-provider default \
      --ref-source env \
      --ref-id DISCORD_BOT_TOKEN
    ```
  </Tab>
  <Tab title="Provider builder mode">
    Only for `secrets.providers.<alias>` paths:

    ```bash
    openclaw config set secrets.providers.vault \
      --provider-source exec \
      --provider-command /usr/local/bin/openclaw-vault \
      --provider-arg read \
      --provider-arg openai/api-key \
      --provider-timeout-ms 5000
    ```

  </Tab>
  <Tab title="Batch mode">
    Changes are applied in order and checked together. A batch file can be up to 8 MiB.

    ```bash
    openclaw config set --batch-json '[
      {
        "path": "secrets.providers.default",
        "provider": { "source": "env" }
      },
      {
        "path": "channels.discord.token",
        "ref": { "source": "env", "provider": "default", "id": "DISCORD_BOT_TOKEN" }
      }
    ]'

    openclaw config set --batch-file ./config-set.batch.json --dry-run
    ```

  </Tab>
</Tabs>

<Warning>
Some settings do not accept a SecretRef, for example `hooks.token`, Discord thread-binding webhook tokens, and WhatsApp credentials. See [SecretRef credential surface](/reference/secretref-credential-surface).
</Warning>

You can also write references and providers as JSON:

```bash
openclaw config set channels.discord.token \
  '{"source":"env","provider":"default","id":"DISCORD_BOT_TOKEN"}' \
  --strict-json

openclaw config set secrets.providers.vaultfile \
  '{"source":"file","path":"/etc/openclaw/secrets.json","mode":"json"}' \
  --strict-json
```

### Provider builder flags

| Flag                                         | Sources        | Description                                       |
| -------------------------------------------- | -------------- | ------------------------------------------------- |
| `--provider-source <env\|file\|exec\|store>` | all            | Provider type.                                    |
| `--provider-allowlist <ENV_VAR>`             | `env`          | Allowed variable. Repeatable.                     |
| `--provider-path <path>`                     | `file`         | Required. Secret file.                            |
| `--provider-mode <singleValue\|json>`        | `file`         | File format.                                      |
| `--provider-max-bytes <bytes>`               | `file`         | Largest file size.                                |
| `--provider-timeout-ms <ms>`                 | `file`, `exec` | Timeout.                                          |
| `--provider-command <path>`                  | `exec`         | Required. Command to run.                         |
| `--provider-arg <arg>`                       | `exec`         | Command argument. Repeatable.                     |
| `--provider-no-output-timeout-ms <ms>`       | `exec`         | Stop if the command prints nothing for this long. |
| `--provider-max-output-bytes <bytes>`        | `exec`         | Largest output size.                              |
| `--provider-json-only`                       | `exec`         | Accept only JSON output.                          |
| `--provider-env <KEY=VALUE>`                 | `exec`         | Set a variable for the command. Repeatable.       |
| `--provider-pass-env <ENV_VAR>`              | `exec`         | Pass a variable to the command. Repeatable.       |
| `--provider-trusted-dir <path>`              | `exec`         | Directory the command may be in. Repeatable.      |

Restricted exec provider:

```bash
openclaw config set secrets.providers.vault \
  --provider-source exec \
  --provider-command /usr/local/bin/openclaw-vault \
  --provider-arg read \
  --provider-arg openai/api-key \
  --provider-json-only \
  --provider-pass-env VAULT_TOKEN \
  --provider-trusted-dir /usr/local/bin \
  --provider-timeout-ms 5000
```

## `config patch`

Change several settings at once with a JSON5 file. Objects merge, lists and single values replace, and `null` deletes.

```bash
openclaw config patch --file ./openclaw.patch.json5 --dry-run
openclaw config patch --file ./openclaw.patch.json5
```

For a remote host, pipe the patch:

```bash
ssh user@gateway-host 'openclaw config patch --stdin --dry-run' < ./openclaw.patch.json5
ssh user@gateway-host 'openclaw config patch --stdin' < ./openclaw.patch.json5
```

Files can be up to 8 MiB, and `--stdin` input up to 1 MiB.

Example patch:

```json5
{
  channels: {
    slack: {
      enabled: true,
      mode: "socket",
      botToken: { source: "env", provider: "default", id: "SLACK_BOT_TOKEN" },
      appToken: { source: "env", provider: "default", id: "SLACK_APP_TOKEN" },
      groupPolicy: "open",
      requireMention: false,
    },
    discord: {
      enabled: true,
      token: { source: "env", provider: "default", id: "DISCORD_BOT_TOKEN" },
      dmPolicy: "disabled",
      dm: { enabled: false },
      groupPolicy: "allowlist",
    },
  },
  agents: {
    defaults: {
      model: { primary: "openai/gpt-6-astra" },
      models: {
        "openai/gpt-6-astra": {
          agentRuntime: { id: "openclaw" },
          params: { fastMode: true },
        },
      },
    },
  },
}
```

To replace one object or list completely instead of merging it, use `--replace-path`:

```bash
openclaw config patch --file ./discord.patch.json5 --replace-path 'channels.discord.guilds["123"].channels'
```

## Dry run

`--dry-run` checks a change without saving it. It works with `config set`, `config patch`, and `config unset`, and never contacts the Gateway.

```bash
openclaw config set channels.discord.token \
  --ref-provider vault \
  --ref-source exec \
  --ref-id discord/token \
  --dry-run \
  --allow-exec
```

- A plain value without `--strict-json` is not checked against the full schema, so a dry run can succeed when the real write fails. Use `--strict-json` or `config patch`.
- Secret references are resolved, but exec providers are skipped. `--allow-exec` runs their commands.

| Message                                                           | Fix                                                                        |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `config schema validation failed`                                 | Fix the path or the value.                                                 |
| `Config policy validation failed: unsupported SecretRef usage`    | This setting needs a plain value.                                          |
| `SecretRef assignment(s) could not be resolved`                   | Check the variable, store name, file, or command that the reference names. |
| `model reference validation failed`                               | Choose a model from `openclaw models list`.                                |
| `Dry run note: skipped <n> exec SecretRef resolvability check(s)` | Add `--allow-exec` to check them.                                          |

### JSON output shape

`--dry-run --json` prints:

```json5
{
  ok: boolean,
  operations: number,
  configPath: string,
  inputModes: ["value" | "json" | "builder" | "unset", ...],
  checks: {
    schema: boolean, // whether the schema check ran
    resolvability: boolean, // whether secret references were checked
    resolvabilityComplete: boolean, // false when exec references were skipped
  },
  refsChecked: number,
  skippedExecRefs: number,
  errors?: [
    {
      kind: "missing-path" | "schema" | "resolvability" | "model" | "conflict",
      message: string,
      ref?: string, // for resolvability errors
    },
  ],
}
```

`conflict` means that the config changed or no longer matched your condition. For `config patch` and `config unset`, `--json` works only with `--dry-run`.

## Applying changes

After a write, the CLI says what happens next:

| Message                                             | Meaning                                                           |
| --------------------------------------------------- | ----------------------------------------------------------------- |
| `Restart the gateway to apply.`                     | The setting needs a restart, or `gateway.reload.mode` is `"off"`. |
| `Change will apply without restarting the gateway.` | Hot reload applies it.                                            |
| `No gateway restart needed.`                        | Nothing that is running uses it.                                  |
| `The Gateway is restarting to apply it.`            | An older Gateway saved it and is restarting.                      |
| `No change`                                         | The value was already set.                                        |

See [Config hot reload](/gateway/configuration/hot-reload).

If a change moves a model to another way of paying, for example from a subscription to an API key, the CLI prints a warning with the old and new route. The Gateway methods return it as `billingRouteWarnings`.

## Write safety

Every write is checked first. If the result is invalid or would remove too much, your config stays as it is and the rejected version is saved as `openclaw.json.rejected.*`:

```bash
CONFIG="$(openclaw config file)"
ls -lt "$CONFIG".rejected.* 2>/dev/null | head
openclaw config validate
```

- **Comments are lost.** OpenClaw saves standard JSON and warns before it removes comments. Use an editor to keep them.
- The config must be a regular file, not a symlink. Point `OPENCLAW_CONFIG_PATH` at the real file.
- If you edit the file yourself, an invalid edit stops the Gateway from starting. A running Gateway ignores it. Run `openclaw doctor --fix` to repair old keys or restore the last good config. See [Gateway troubleshooting](/gateway/troubleshooting#gateway-rejected-invalid-config).

## Repair loop

If the config is valid but something is still wrong, ask an agent in the local terminal UI to compare it with the docs:

```bash
openclaw chat
```

A line that starts with `!` runs a shell command, after you confirm once per session:

```text
!openclaw config file
!openclaw docs gateway auth token secretref
!openclaw config validate
!openclaw doctor
```

Change one setting at a time and validate after each. If the config is valid but the Gateway is unhealthy, run `openclaw doctor`.

You can also send the agent's `openclaw` tool exact commands, such as `config get <path>` or `config set <path> <value>`. They work without a model and use the normal approvals.

## Related

- [CLI reference](/cli)
- [Configuration](/gateway/configuration)
- [Config RPC](/gateway/configuration/config-rpc)
- [`openclaw configure`](/cli/configure)
