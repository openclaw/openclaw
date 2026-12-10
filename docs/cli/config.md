---
summary: "CLI reference for `openclaw config` (get/set/patch/unset/file/schema/validate)"
read_when:
  - You want to read or edit config non-interactively
  - You manage config externally and want OpenClaw to leave it unchanged
title: "Config"
sidebarTitle: "Config"
---

Non-interactive helpers for `openclaw.json`: get/set/patch/unset a value by path, print the schema, validate, or print the active file path. Run `openclaw config` with no subcommand to open the same guided wizard as `openclaw configure`.

Validation, dry-run, and config-update reports escape terminal control characters
in config file paths. JSON path fields and the raw path from `openclaw config file`
retain their original values.

When a local Gateway owns the state directory, `config set`, `config patch`, and
`config unset` route the write through that Gateway instead of writing the file
themselves. The CLI prepares the same change and validation as an offline write,
then sends it as one `config.patch` guarded by the `hash` from `config.get`, so the
Gateway stays the only writer and applies the change under its reload policy.
Output and exit codes match the offline command. With `gateway.reload.mode: "off"`,
a routed write is saved without a Gateway restart and prints
`Restart the gateway to apply.`, as an offline write does. Older Gateways, such as
2026.10.7, still restart to apply such a write. If the config changed in between,
the Gateway rejects the write; rerun the command. If the Gateway saved the edit
but failed to apply it, the CLI briefly checks whether that exact revision
became active. The CLI reports success if the Gateway confirms it. If the
outcome is still uncertain, the CLI reports the original error. Check the
path with `openclaw config get` before retrying.

Some changes still need the Gateway stopped: `database.*` settings, which
select the state database the Gateway holds open, changes a merge patch
cannot express (for example an authored `null`), and changes the Gateway would
save differently because it cannot see which paths the command set. The last
group includes activating an escaped `$${VAR}` literal as a `${VAR}` reference,
and setting `agents.defaults.authInheritance` or
`agents.defaults.sessionStore.agentId` in the same command that changes the
agent roster or `session.store`. Run the owner change as a separate command
after the roster or store change. Otherwise, stop the Gateway through its
service owner, wait for it to exit, then rerun the command. When a routed
`session.store` change clears a copied session-store owner, the CLI reports it
as the offline command does. `--dry-run` never
contacts the Gateway. See [Config RPC](/gateway/configuration/config-rpc) for the
underlying methods.

<Note>
When `OPENCLAW_CONFIG_READONLY=1` or `OPENCLAW_NIX_MODE=1`, OpenClaw treats `openclaw.json` as immutable. Read-only commands (`config get`, `config file`, `config schema`, `config validate`) still work; config writers refuse.
</Note>

## Externally managed config

Set `OPENCLAW_CONFIG_READONLY=1` in the environment of both the Gateway and any
OpenClaw CLI processes when a deployment system manages your config:

```bash
export OPENCLAW_CONFIG_READONLY=1
openclaw config validate
openclaw gateway run
```

For a service or container, set the variable in its service environment or
container definition. This is a host-environment switch, not an `openclaw.json`
field. Do not set `OPENCLAW_CONFIG_READONLY` in config `env` or `env.vars`.
Entries in `env.vars` are ignored, including differently cased spellings; flat
`env` keys are not valid configuration. Config reload cannot enable, disable,
or change the host-selected read-only mode. Only the host value `1` enables
this switch. Existing `OPENCLAW_NIX_MODE` behavior is unchanged.

Config writes are blocked, including setup, onboarding, Doctor config repairs, plugin
install/update/uninstall/enable/disable, and mutating `openclaw update` flows.
Startup-derived defaults stay runtime-only. Change the config through your
external deployment system, then let the Gateway reload it or restart the Gateway
as needed. Runtime state still needs a writable `OPENCLAW_STATE_DIR`.
If `config get` reports a valid but unset setting in this mode, it points you
to the deployment source instead of suggesting a CLI write.

Doctor's `--fix --non-interactive` pass, including the official Docker image's
startup pass, still repairs writable SQLite, session, and plugin state in this
mode. Pending config repairs are printed as a redacted merge patch to apply in
your external deployment source; the mounted config and its includes stay
unchanged. Valid config permits Gateway startup even with optional repairs
pending. If legacy or invalid config prevents startup, Doctor exits nonzero and
names the required edits. State schema migration runs before config repair so
plugin and session migrations can use the current schema; keep a matched
pre-upgrade state backup when reverting to an older image.

`OPENCLAW_CONFIG_READONLY=1` uses generic externally managed config messages and
does not enable Nix-specific installation or service behavior. `OPENCLAW_NIX_MODE=1`
continues to imply immutable config, even if `OPENCLAW_CONFIG_READONLY` is unset or
`0`. For Nix installs, edit the Nix source instead; see [Nix](/install/nix).

## Root options

<ParamField path="--section <section>" type="string">
  Repeatable guided-setup section filter when you run `openclaw config` without a subcommand.
</ParamField>

Guided sections: `workspace`, `model`, `web`, `gateway`, `daemon`, `channels`, `plugins`, `skills`, `health`.

## Examples

```bash
openclaw config file
openclaw config file --json
openclaw config --section model
openclaw config --section gateway --section daemon
openclaw config schema
openclaw config schema --json
openclaw config get browser.executablePath
openclaw config set browser.executablePath "/usr/bin/google-chrome"
openclaw config set browser.profiles.work '{"cdpPort":18801,"executablePath":"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"}' --strict-json --merge
openclaw config set agents.defaults.userTimezone "Europe/Vienna"
openclaw config set logging.audit.executionIdentity true
openclaw config set 'agents.entries.main.tools.exec.node' "node-id-or-name"
openclaw config set agents.defaults.models '{"openai/gpt-5.4":{}}' --strict-json --merge
openclaw config set channels.discord.token --ref-provider default --ref-source env --ref-id DISCORD_BOT_TOKEN
openclaw config set secrets.providers.vaultfile --provider-source file --provider-path /etc/openclaw/secrets.json --provider-mode json
openclaw config patch --file ./openclaw.patch.json5 --dry-run
openclaw config unset plugins.entries.brave.config.webSearch.apiKey
openclaw config set channels.discord.token --ref-provider default --ref-source env --ref-id DISCORD_BOT_TOKEN --dry-run
openclaw config validate
openclaw config validate --json
```

### Paths

Dot or bracket notation. Quote bracket paths in shell examples so zsh does not glob-expand `[0]`:

```bash
openclaw config get agents.defaults.workspace
openclaw config get agents.entries.main
openclaw config get agents.entries
openclaw config set 'agents.entries.work.tools.exec.node' "node-id-or-name"
```

For missing containers, dotted numeric segments use the config schema to distinguish
arrays from maps. Use `[0]` for an explicit array index or `["0"]` for a numeric map
key. All writes validate the resulting config before saving.

Prefer `agents.entries.<id>` paths for agent edits. The legacy `agents.list[0]`
syntax and whole-list inputs still work with `set`, `patch`, and `unset`; writes
persist the current keyed roster. Indexed edits use the current roster order.
Within a batch, a submitted list keeps its order across subsequent keyed edits,
including when agent IDs are numeric strings. Existing roster-deletion and
`$include` ownership protections still apply. `config unset agents.entries.<id>`,
or a patch that sets it to `null`, removes only that config entry; use
`openclaw agents delete` to also clean up the agent's state.

When a legacy roster expands a single-agent installation in the root config file,
writes retire its `default` marker and preserve the existing agent's responsibilities
with explicit owners. An explicitly authored `ownership: "explicit"` cannot be
combined with a legacy `default: true` marker.

For root-file writes, changing `session.store` clears a copied
`agents.defaults.sessionStore.agentId` because that owner belongs to the previous
store. To assign the destination store's owner, set that owner path explicitly in
the same batch. Unrelated writes preserve the owner, including when `session.store`
is unset and per-agent default stores apply. A committed write that clears the
owner prints a warning naming the key and the store change.

If an older version already removed the owner, Doctor checks the retained config
backups and offers to restore the most recent owner with the same authored
`session.store` value. Restoration
requires interactive confirmation because the removal might have been intentional;
unattended Doctor runs show the recovery command instead. If no usable backup
remains, the legacy-session finding names `agents.defaults.sessionStore.agentId`
so you can assign the owner explicitly.

### `config get`

Reads a value from the redacted config snapshot (secrets never print). `--json` prints the same redacted value as JSON; otherwise strings/numbers/booleans print bare and objects/arrays print as formatted JSON.

Pass exactly one config path. Extra arguments, including an empty quoted argument (`""`),
are rejected; they do not suppress validation of later options.

A schema-valid but unset authorable path explains that the runtime default applies and suggests
`openclaw config set`. For automatically managed metadata, such as `meta.lastTouchedVersion`,
`meta.migrations.modelPolicyAllowlist`, `meta.migrations.utilityModelSeparation`,
`meta.migrations.skillWorkshopPlugin`, and `meta.migrations.skillLibraryToolSplit`, the message
instead explains that OpenClaw manages the values on config writes. Reading their unset parent
paths (`meta` or `meta.migrations`) gives the same explanation, not a refused set command.
An unknown path suggests `openclaw config schema`. An out-of-range index in an existing array
reports the valid index range or says the array is empty. With `--json`, these errors use the
standard [CLI JSON failure envelope](/cli#json-failures) on stdout and exit with status 1.
Without `--json`, diagnostics remain on stderr.

Nested paths inside open-ended parameter bags, such as `agents.defaults.params.custom.nested`,
are schema-valid even before they are set. This does not confirm that a provider supports the parameter.

Explicit `null`, `false`, `0`, and empty strings remain readable values in both modes;
`--json` preserves their types. Optional fields with no runtime value are reported as unset.

```bash
openclaw config get browser.executablePath
openclaw config get agents.defaults.model --json
```

### `config file`

Prints the active config file path, resolved from `OPENCLAW_CONFIG_PATH` or the default location. The path names a regular file, not a symlink; see [Write safety](#write-safety).

With `--json`, stdout contains an object with the resolved path under `path`.

### `config schema`

Prints the generated JSON schema for `openclaw.json` to stdout.

<AccordionGroup>
  <Accordion title="What it includes">
    - The current root config schema, plus a root `$schema` string field for editor tooling.
    - Field `title` / `description` docs metadata used by the Control UI.
    - Nested object, wildcard (`*`), and array-item (`[]`) nodes inherit the same `title` / `description` metadata when matching field docs exist.
    - `anyOf` / `oneOf` / `allOf` branches inherit the same docs metadata too.
    - Best-effort live plugin + channel schema metadata when runtime manifests can be loaded.
    - A clean fallback schema even when the current config is invalid. If the config cannot be parsed, the fallback uses the core schema and bundled channel metadata without reading installed plugin state.

  </Accordion>
  <Accordion title="Related runtime RPC">
    `config.schema.lookup` returns one normalized config path with a shallow schema node (`title`, `description`, `type`, `enum`, `const`, common bounds), matched UI hint metadata, and immediate child summaries. Use it for path-scoped drill-down in Control UI or custom clients.
  </Accordion>
</AccordionGroup>

```bash
openclaw config schema
openclaw config schema --json
openclaw config schema > openclaw.schema.json
```

The schema is JSON in both modes. `--json` is accepted as the explicit
machine-output spelling and keeps stdout reserved for the schema document.

### `config validate`

Schema refusals from `config set`, `config patch`, and `config unset` explain the affected setting and confirm that no settings were saved. Correct the reported value or use `openclaw config schema` to inspect supported settings, then retry. These refusals still exit with status 1. Explicit validation reports settings that need correction without changing the file; `config validate --json` retains its `valid: false`, `error`, and `issues` fields for scripts.

Known retired core settings are reported before loading plugin migration diagnostics. Both `config get` and `config validate` include the `openclaw doctor --fix` repair hint. JSON errors keep their existing `error.message` and add the guidance in `repairHint`. Doctor still inspects all applicable core and plugin migrations when applying repairs.

Config read failures name the file being read and preserve the underlying error. Resolve the reported file-access or runtime problem, then retry; a read failure alone does not mean the settings need repair.

Human validation diagnostics quote literal record keys, such as `agents.defaults.models["provider/model.v1"].alias`, instead of displaying the dot inside a key as nested traversal. Numeric array positions use brackets, such as `agents.entries.main.skills[0]`. The `issues[].path` field in `config validate --json` keeps its existing dot-joined representation.

Validates the current config against the active schema without starting the gateway. It also checks provider/source compatibility for every registry-declared SecretRef, including disabled plugin or channel configuration. This strict command can report an inactive mismatch that does not block normal Gateway startup, where SecretRef resolution remains limited to effectively active surfaces.

Generated bundled channel schemas are normally checked without loading the channel's plugin runtime, because validation seeds them from generated channel metadata. Schema contributed by plugins for other settings is checked only where it is available to the validating process, and incomplete discovery can defer even the bundled channel schema for a channel whose configured plugin path is missing or unreadable; those configurations are preserved with warnings, and the running Gateway can still reject the keys on hot reload. Validate in an environment with the same plugins available, or re-check the warnings after loading them.

After schema validation, it checks every configured manual exec provider's command path using the same non-executing trust checks as startup: file presence, symlinks, trusted directories, permissions, ownership, and Windows ACL availability. `config set`, `config patch`, and `config unset` apply these checks only to providers changed or referenced by the operation, including during dry runs. Replacing the `secrets` or `secrets.providers` collection checks every remaining provider. An unrelated inactive provider does not block targeted repairs or removal of that provider.

Path validation does not execute providers or verify their output. Passing it does not guarantee successful secret resolution; exec dry runs require `--allow-exec` to test that separately.

```bash
openclaw config validate
openclaw config validate --json
```

<Note>
The exec-provider checks inspect the filesystem of the host where the CLI
runs. Run `config validate` on the gateway host itself (or on a host with
matching command paths, ownership, and ACLs). Paths and permissions can change
after validation; startup checks them again before execution.
</Note>

<Note>
If validation is already failing, start with `openclaw configure` or `openclaw doctor --fix`. `openclaw chat` does not bypass the invalid-config guard.
</Note>

Provider and runtime `params` bags are intentionally typed as
`Record<string, unknown>` because their owners define the supported keys and
values. `openclaw config validate` can validate the container and overall
config shape, but it cannot type-check provider-specific parameter names or
values. Passing validation does not prove that a param is supported; consult
the provider docs and verify behavior on the selected runtime and provider.

## Values

Values parse as JSON5 when possible; otherwise they are treated as raw strings. Use `--strict-json` to require standard JSON with no string fallback (JSON5-only syntax such as comments, trailing commas, or unquoted keys is then rejected). `--json` is a legacy alias for `--strict-json` on `config set`.

```bash
openclaw config set agents.defaults.typingMode "never"
openclaw config set gateway.port 19001 --strict-json
openclaw config set channels.whatsapp.groups '{"*":{"requireMention":true}}' --strict-json
```

For structured values that are awkward to quote in your shell, put a config-shaped JSON5 object in a file and use [`config patch --file <path> --dry-run`](/cli/config#config-patch). The file contains config keys and their values, not a bare array.

`config get <path> --json` prints the redacted value as JSON instead of terminal-formatted text.

When a model uses string shorthand, setting its `fallbacks` or a supported tool-model `timeoutMs` preserves that string as `primary`. This also applies to chat `/config set`. Setting `primary` explicitly replaces the primary, and setting the whole model still replaces the whole value.

When a write changes `agents.defaults.model` or a per-agent `agents.entries.*.model`, OpenClaw resolves each changed primary or fallback through the configured catalogs and the selected provider's model resolver before writing. Provider-supported exact `provider/model` pins are accepted even when absent from the curated picker; validation does not replace the selected model. Unknown model references are rejected without changing the active config. Refusals for newly authored per-agent references include the entered value and resolver reason; inherited values and environment-expanded details remain redacted. Run `openclaw models list` to browse the picker, or check the provider's documentation for an exact model ID. Successful validation does not prove that your account can call the model. [`openclaw models set`](/cli/models#common-commands) is deliberately more permissive for the same setting: it saves a model the local catalog cannot confirm and prints a warning instead of rejecting the write.

Provider registration during model validation sees the full candidate config,
including other values in the same patch. A provider-specific option and its
supported model choice can therefore change atomically.

<Note>
Object assignment replaces the target path by default. Protected paths that commonly hold user-added entries refuse replacements that would remove existing entries unless you pass `--replace`: `agents.defaults.models`, `agents.entries`, `models.providers`, `models.providers.<id>`, `models.providers.<id>.models`, `plugins.entries`, and `auth.profiles`.
</Note>

Use `--merge` when adding entries to those maps:

```bash
openclaw config set agents.defaults.models '{"openai/gpt-5.4":{}}' --strict-json --merge
openclaw config set models.providers.ollama.models '[{"id":"llama3.2","name":"Llama 3.2"}]' --strict-json --merge
```

Use `--replace` only when the provided value should intentionally become the complete target value.

### Conditional writes

Use a conditional expectation when automation must update one authored path only if it has not
changed since the caller last observed it:

```bash
openclaw config set gateway.port 19001 --strict-json --expect-current-json 18789
openclaw config set gateway.port 19001 --strict-json --expect-current-absent
```

`--expect-current-json <json>` uses strict JSON and compares the value by JSON type and structure.
`null` is an authored value, so it does not satisfy `--expect-current-absent`. The comparison uses
the effective authored config after includes and environment substitution, before runtime defaults
are applied.

If the expectation does not match, no settings are saved. Read the current config and
review the expected value before retrying; repeating the same mismatched expectation
will not succeed.

The two expectation flags are mutually exclusive. They apply only to a single `config set`
operation, require a direct non-redirected config path, and cannot be combined with batch mode or
`--dry-run`. If input or roster resolution would write a different path than the caller requested,
such as a sibling `*Ref` path, the command exits with status 1 instead of retargeting the
expectation. A mismatch exits with status 1, writes nothing, and does not print either the expected
or current value. OpenClaw's config snapshot guard still rejects a later race between the
expectation check and the final file replacement.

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
    Targets `secrets.providers.<alias>` paths only:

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
    ```

    ```bash
    openclaw config set --batch-file ./config-set.batch.json --dry-run
    ```

    Batch files are limited to 8 MiB.

  </Tab>
</Tabs>

<Warning>
SecretRef assignments are rejected on unsupported runtime-mutable surfaces (for example `hooks.token`, Discord thread-binding webhook tokens, and WhatsApp creds JSON). See [SecretRef Credential Surface](/reference/secretref-credential-surface).
</Warning>

Batch parsing always uses the batch payload (`--batch-json`/`--batch-file`) as the source of truth; `--strict-json` / `--json` do not change batch parsing behavior.

Supplying either batch option selects batch mode. Empty or whitespace-only values are rejected; omit both options to use positional `<path> <value>` mode.

Supplying any `--ref-*` or `--provider-*` option selects that builder mode, even when its value is empty. Builder modes do not accept a positional `<value>`; omit builder options to use value mode.

`--batch-file` and `config patch --file` use the exact file path you provide, including leading or trailing spaces. Quote paths that contain spaces in your shell.

Batch assignments apply in order, then validation checks the final config. A SecretRef replaced by a later assignment is not resolved or counted in dry-run output, even with `--allow-exec`. Providers that remain in a changed provider collection still receive command-path trust checks.

JSON path/value mode also works for SecretRefs and providers directly:

```bash
openclaw config set channels.discord.token \
  '{"source":"env","provider":"default","id":"DISCORD_BOT_TOKEN"}' \
  --strict-json

openclaw config set secrets.providers.vaultfile \
  '{"source":"file","path":"/etc/openclaw/secrets.json","mode":"json"}' \
  --strict-json
```

### Provider builder flags

Provider builder targets must use `secrets.providers.<alias>` as the path.

<AccordionGroup>
  <Accordion title="Common flags">
    - `--provider-source <env|file|exec|store>`
    - `--provider-timeout-ms <ms>` (`file`, `exec`)

  </Accordion>
  <Accordion title="Env provider (--provider-source env)">
    - `--provider-allowlist <ENV_VAR>` (repeatable)

  </Accordion>
  <Accordion title="File provider (--provider-source file)">
    - `--provider-path <path>` (required)
    - `--provider-mode <singleValue|json>`
    - `--provider-max-bytes <bytes>`

  </Accordion>
  <Accordion title="Exec provider (--provider-source exec)">
    - `--provider-command <path>` (required)
    - `--provider-arg <arg>` (repeatable); each occurrence preserves one literal argument, including an empty string or surrounding whitespace. Quote these values in your shell.
    - `--provider-no-output-timeout-ms <ms>`
    - `--provider-max-output-bytes <bytes>`
    - `--provider-json-only`
    - `--provider-env <KEY=VALUE>` (repeatable; keys `__proto__`, `constructor`, and `prototype` are reserved)
    - `--provider-pass-env <ENV_VAR>` (repeatable)
    - `--provider-trusted-dir <path>` (repeatable)

  </Accordion>
</AccordionGroup>

Hardened exec provider example:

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

Paste or pipe a config-shaped JSON5 patch instead of running many path-based `config set` commands. Objects merge recursively; arrays and scalar values replace the target; `null` deletes the target path.

```bash
openclaw config patch --file ./openclaw.patch.json5 --dry-run
openclaw config patch --file ./openclaw.patch.json5
```

Patch files are limited to 8 MiB. Piped `--stdin` patches are limited to 1 MiB.

While `--stdin` is waiting for input, Ctrl-C or SIGTERM stops the read and exits
with status 130 or 143 without applying the pending patch. A write already
admitted after input preparation keeps its existing completion and cleanup path.

Pipe a patch over stdin for remote setup scripts:

```bash
ssh user@gateway-host 'openclaw config patch --stdin --dry-run' < ./openclaw.patch.json5
ssh user@gateway-host 'openclaw config patch --stdin' < ./openclaw.patch.json5
```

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

The runtime pin makes this an embedded OpenClaw recipe. A valid `fastMode`
value is a portable typed runtime control and does not choose OpenClaw by
itself.

Use `--replace-path <path>` when one object or array must become exactly the provided value instead of being recursively patched:

```bash
openclaw config patch --file ./discord.patch.json5 --replace-path 'channels.discord.guilds["123"].channels'
```

`--dry-run` runs schema and SecretRef resolvability checks without writing. Exec-backed SecretRefs are skipped by default during dry-run; add `--allow-exec` when you intentionally want dry-run to execute provider commands.

### Reuse selected non-secret settings

On each destination, complete onboarding and authorize its AI connection
separately. Share a reviewed patch rather than copying another host's full
configuration, credential store, workspace history, or device identity. Back up
an existing installation before changing it; see [Backups](/install/backups).

For example, save this as `small-host.patch.json5`:

```json5
{
  agents: {
    defaults: {
      maxConcurrent: 1,
    },
  },
}
```

This patch sets only `agents.defaults.maxConcurrent` to `1`. It does not select
a model, copy credentials, or change Gateway networking, tool permissions,
channels, plugins, or schedules. It is not a provider spending cap.

On the destination Gateway host, inspect the current setting and validate the
proposed patch without writing:

```bash
openclaw config get agents.defaults.maxConcurrent
openclaw config patch --file ./small-host.patch.json5 --dry-run
```

An unset setting uses its runtime default. Dry-run checks the proposed
configuration; it does **not** show a before/after diff or test inference.
Review the file and the current value before applying it:

```bash
openclaw config patch --file ./small-host.patch.json5 &&
  openclaw config validate &&
  openclaw config get agents.defaults.maxConcurrent
```

Unmentioned settings are preserved. Follow any apply/restart instruction printed
by the command. A successful validation and readback do not prove a model reply;
verify chat separately through [Getting Started](/start/getting-started).

Keep model/provider selection with the destination's existing
[model controls](/cli/models). [Agent Templates](/cli/templates) reuse agent
instructions and workspace material, not host-wide model/provider settings.
Optional plugins still require their own [installation and consent](/plugins/manage-plugins);
a config patch does not grant those permissions.

## Dry run

`--dry-run` simulates a change without writing `openclaw.json`. Available on `config set`, `config patch`, and `config unset`. Which checks run depends on the input mode. Value mode (`config set <path> <value>` without `--strict-json`) skips the full schema pass and the ordinary SecretRef resolvability scan. Policy, provider, and model-reference checks can still run. When no checks apply, value mode reports `Dry run successful` even for a value the real write rejects. Use `--strict-json` (or `config patch --file --dry-run`) when you need schema validation.

For `config patch` and `config unset`, `--json` requires `--dry-run`. Using `--json` without `--dry-run` returns the standard [CLI JSON failure envelope](/cli#json-failures) on stdout, keeps diagnostics on stderr, and exits with status 1.

```bash
openclaw config set channels.discord.token \
  --ref-provider default \
  --ref-source env \
  --ref-id DISCORD_BOT_TOKEN \
  --dry-run \
  --json

openclaw config set channels.discord.token \
  --ref-provider vault \
  --ref-source exec \
  --ref-id discord/token \
  --dry-run \
  --allow-exec
```

<AccordionGroup>
  <Accordion title="Dry-run behavior">
    - Value mode (a plain `<value>` without `--strict-json`): skips the full schema pass and ordinary SecretRef resolvability scan. Policy, provider, and model-reference checks can still run. When no checks apply, the CLI prints `Dry run note: value mode does not run schema/resolvability checks` and can succeed even when the real write would fail schema validation.
    - Builder mode: runs SecretRef resolvability checks for changed refs/providers. A SecretRef builder target outside the registered config secret paths also runs full schema validation, so an unsupported path fails instead of reporting a successful preview.
    - JSON mode (`--strict-json`, `--json`, or batch mode): runs schema validation plus SecretRef resolvability checks.
    - Policy validation runs against the full post-change config, so parent-object writes (for example setting `hooks` as an object) cannot bypass unsupported-surface validation.
    - Exec command-path trust checks run without executing providers. Exec SecretRef resolvability checks are skipped by default to avoid command side effects; pass `--allow-exec` to opt in (this may execute provider commands). `--allow-exec` is dry-run only and errors without `--dry-run`.

  </Accordion>
  <Accordion title="--dry-run --json fields">
    - `ok`: whether dry-run passed
    - `operations`: number of assignments evaluated
    - `checks`: whether schema/resolvability checks ran
    - `checks.resolvabilityComplete`: whether resolvability checks ran to completion (false when exec refs are skipped)
    - `refsChecked`: number of refs actually resolved during dry-run
    - `skippedExecRefs`: number of exec refs skipped because `--allow-exec` was not set
    - `errors`: structured failures when `ok=false`; each carries a `kind` of `missing-path`, `schema`, `resolvability`, `model`, or `conflict` (`conflict` means the write was declined because its config snapshot, target, or conditional expectation no longer matched; follow the message before retrying)

  </Accordion>
</AccordionGroup>

### JSON output shape

```json5
{
  ok: boolean,
  operations: number,
  configPath: string,
  inputModes: ["value" | "json" | "builder" | "unset", ...],
  checks: {
    schema: boolean,
    resolvability: boolean,
    resolvabilityComplete: boolean,
  },
  refsChecked: number,
  skippedExecRefs: number,
  errors?: [
    {
      kind: "missing-path" | "schema" | "resolvability" | "model" | "conflict",
      message: string,
      ref?: string, // present for resolvability errors
    },
  ],
}
```

<Tabs>
  <Tab title="Success example">
    ```json
    {
      "ok": true,
      "operations": 1,
      "configPath": "/home/user/.openclaw/openclaw.json",
      "inputModes": ["builder"],
      "checks": {
        "schema": false,
        "resolvability": true,
        "resolvabilityComplete": true
      },
      "refsChecked": 1,
      "skippedExecRefs": 0
    }
    ```
  </Tab>
  <Tab title="Failure example">
    ```json
    {
      "ok": false,
      "operations": 1,
      "configPath": "/home/user/.openclaw/openclaw.json",
      "inputModes": ["builder"],
      "checks": {
        "schema": false,
        "resolvability": true,
        "resolvabilityComplete": true
      },
      "refsChecked": 1,
      "skippedExecRefs": 0,
      "errors": [
        {
          "kind": "resolvability",
          "message": "Error: Environment variable \"MISSING_TEST_SECRET\" is not set.",
          "ref": "env:default:MISSING_TEST_SECRET"
        }
      ]
    }
    ```
  </Tab>
</Tabs>

<AccordionGroup>
  <Accordion title="If dry-run fails">
    - `config schema validation failed`: your post-change config shape is invalid; fix the path/value or provider/ref object shape.
    - `Config policy validation failed: unsupported SecretRef usage`: move that credential back to plaintext/string input; keep SecretRefs on supported surfaces only.
    - `SecretRef assignment(s) could not be resolved`: the referenced provider/ref cannot currently resolve (missing env/store name, invalid file pointer, exec provider failure, or provider/source mismatch).
    - `model reference validation failed`: a changed text-model primary or fallback is unknown; run `openclaw models list` and choose an available model.
    - `Dry run note: skipped <n> exec SecretRef resolvability check(s)`: rerun with `--allow-exec` if you need exec resolvability validation.
    - For batch mode, fix failing entries and rerun `--dry-run` before writing.

  </Accordion>
</AccordionGroup>

## Applying changes

After every successful `config set` / `config patch` / `config unset`, the CLI prints one of three hints so you know whether the gateway needs a restart:

| Hint                                                | Meaning                                                               |
| --------------------------------------------------- | --------------------------------------------------------------------- |
| `Restart the gateway to apply.`                     | The changed path needs a full restart, or passive reload is disabled. |
| `Change will apply without restarting the gateway.` | Hot reload picks it up automatically.                                 |
| `No gateway restart needed.`                        | Nothing runtime-relevant changed.                                     |
| `The Gateway is restarting to apply it.`            | An older running Gateway accepted the write and scheduled a restart.  |

Plugin entry changes use the same reload planner as other settings. In the default
`hybrid` mode, ordinary `plugins.entries.<id>` edits replace the affected plugin
instance automatically. A plugin's narrower restart policy or
`gateway.reload.mode: "off"` can still require a Gateway restart. The CLI hint
describes expected application; it is not a receipt from a running Gateway.
See [Config hot reload](/gateway/configuration/hot-reload).

When a running Gateway commits the write and it moves a configured model consumer to another billing route (metered API key, subscription/OAuth or token profile, or a CLI runtime's own credentials), the CLI prints the Gateway's warning on stderr. Each warning names the consumer path, the model, and the old and new route. The `config.set`, `config.patch`, and `config.apply` Gateway methods return the same lines as `billingRouteWarnings` on success and write them to the Gateway log. Offline writes (no running Gateway) write the same lines to the OpenClaw log.

Successful `config set` or `config unset` operations that produce no effective config diff print `No change` and leave the JSON5 file byte-for-byte untouched. A `config unset` target that is absent from the authored config exits with status 1 and also leaves the file untouched. Setting an absent key to a value equal to its runtime default is still an authored change and persists the explicit value.

Model references are normalized before a mutation is saved. Core agent model references do not require plugin discovery; provider catalog model IDs reuse compatible prepared plugin metadata or load their manifest normalization policies on demand.
Unrelated edits leave provider catalogs unchanged. Catalog writes and changes to plugin discovery or activation policy normalize provider model IDs before saving.

## Write safety

`openclaw config set` and other OpenClaw-owned config writers validate the full post-change config before committing it to disk. If the new payload fails schema validation or looks like a destructive clobber, the active config is left alone and the rejected payload is saved beside it as `openclaw.json.rejected.*`.

Normal writes refuse malformed UTF-8 in the root config or an included source
before staging backups, preserving the original source and recovery bytes.

If staging a config save fails, the existing root or include backup ring is left
untouched. OpenClaw prepares backup contents without blocking unrelated Gateway
requests. If a copy fallback removes the file before a conflict, OpenClaw restores
the original when it still owns the missing destination. Otherwise, the error
reports partial publication and the backup location to inspect before another save.

If the file is saved but later processing fails, the error names the written file
and reports whether the write was rolled back. This can name an included file
when that file owns the edited setting. If rollback did not happen or could not
be confirmed, inspect the named file and the active config before retrying.

OpenClaw-owned writes that change config reserialize JSON5 as standard JSON. When the source contains comments, the writer warns immediately before removing them; use a direct editor when preserving comments matters.

<Warning>
The active config path must be a regular file. Symlinked `openclaw.json` layouts are unsupported for writes; use `OPENCLAW_CONFIG_PATH` to point directly at the real file instead.
</Warning>

Prefer CLI writes for small edits:

```bash
openclaw config set gateway.reload.mode '"hybrid"' --strict-json --dry-run
openclaw config set gateway.reload.mode '"hybrid"' --strict-json
openclaw config validate
```

If a write is rejected, inspect the saved payload and fix the full config shape:

```bash
CONFIG="$(openclaw config file)"
ls -lt "$CONFIG".rejected.* 2>/dev/null | head
openclaw config validate
```

Direct editor writes are still allowed, but the running Gateway treats them as untrusted until they validate. Startup validates config without rewriting legacy keys. Invalid direct edits stop startup; hot reload skips invalid edits without rewriting `openclaw.json`. Run `openclaw doctor --fix` for legacy-key repair, prefixed/clobbered config, or last-known-good recovery. See [Gateway troubleshooting](/gateway/troubleshooting#gateway-rejected-invalid-config).

### Agent-assisted recovery

The agent's `openclaw` tool accepts exact config commands in its `message`, including
`config set <path> <value>`, `config unset <path>`, `config get <path>`,
`config schema <path>`, and `config validate`. These commands use the existing config
executor and approval checks without requiring a working setup-helper model.
Natural-language setup requests still require working inference. A permission-policy
change still requires its exact human approval; a helper outage does not grant it.

If broken config or an unavailable setup tool prevents an explicitly requested local
repair, an agent may use its available file or exec tools under their existing
permissions. Prefer validated CLI edits. If the CLI cannot load the config, inspect
the actual file, preserve a rollback copy, make the narrow repair, then validate and
read back. This is not a way to override an approval decision, readonly config,
containment, or disabled tools, or to change access, approval, or ownership policies.
Gateway updates, restarts, and service control still use supervised maintenance.

Ordinary recovery can restore an eligible, valid current backup verbatim. Backups that need legacy transformations must be recovered through Doctor. Plugin schema changes or `minHostVersion` skew stay loud instead of rolling back unrelated user settings such as models, providers, auth profiles, channels, gateway exposure, tools, memory, browser, or cron config.

## Repair loop

After `openclaw config validate` passes, use the local TUI to have an embedded agent compare the active config against the docs while you validate each change from the same terminal:

```bash
openclaw chat
```

Inside the TUI, a leading `!` runs a literal local shell command (after a one-time per-session confirmation prompt):

```text
!openclaw config file
!openclaw docs gateway auth token secretref
!openclaw config validate
!openclaw doctor
```

<Steps>
  <Step title="Compare with docs">
    Ask the agent to compare your current config with the relevant docs page and suggest the smallest fix.
  </Step>
  <Step title="Apply targeted edits">
    Apply targeted edits with `openclaw config set` or `openclaw configure`.
  </Step>
  <Step title="Re-validate">
    Rerun `openclaw config validate` after each change.
  </Step>
  <Step title="Doctor for runtime issues">
    If validation passes but the runtime is still unhealthy, run `openclaw doctor` or `openclaw doctor --fix` for migration and repair help.
  </Step>
</Steps>

## Related

- [CLI reference](/cli)
- [Configuration](/gateway/configuration)
- [`openclaw configure`](/cli/configure) — guided editor for the same settings
