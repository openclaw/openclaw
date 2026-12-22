---
summary: "CLI reference for `openclaw config` (get/set/patch/unset/file/schema/validate)"
read_when:
  - You want to read or edit config non-interactively
  - You manage config externally and want OpenClaw to leave it unchanged
title: "Config"
sidebarTitle: "Config"
---

Non-interactive helpers for `openclaw.json`: get/set/patch/unset a value by path, print the schema, validate, or print the active file path. Run `openclaw config` with no subcommand to open the same guided wizard as `openclaw configure`.

Reports escape terminal control characters in config file paths; JSON path fields and `openclaw config file` keep the raw path.

`config get`, `config schema`, and `config validate` read plugin metadata from the state database in place, without staging a copy.

## Writes with a running Gateway

When a local Gateway owns the state directory, `config set`, `config patch`, and `config unset` send the change to that Gateway as one `config.patch` instead of writing the file. Validation, output, and exit codes match the offline command, and the Gateway applies the change under its reload policy. With `gateway.reload.mode: "off"`, the write is saved without a restart and prints `Restart the gateway to apply.`; older Gateways, such as 2026.10.7, still restart to apply such a write. If the config changed in between, the Gateway rejects the write; rerun the command. If the Gateway saved the edit but failed to apply it, the CLI briefly checks whether that revision became active and reports success if the Gateway confirms it. If the outcome is still uncertain, the CLI reports the original error; check the path with `openclaw config get` before retrying.

Stop the Gateway first (through its service manager, then rerun) for:

- `database.*` settings.
- Changes a merge patch cannot express, such as an authored `null`.
- Activating an escaped `$${VAR}` literal as a `${VAR}` reference.
- Setting `agents.defaults.authInheritance` or `agents.defaults.sessionStore.agentId` in the same command that changes the agent roster or `session.store`. Alternatively, run the owner change as a separate command.

`--dry-run` never contacts the Gateway. See [Config RPC](/gateway/configuration/config-rpc).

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

For a service or container, set it in the service environment or container definition. It is a host-environment switch: setting it in config `env` or `env.vars` has no effect, and only the value `1` enables it. Config reload cannot enable, disable, or change the host-selected read-only mode.

Config writes are blocked, including setup, onboarding, Doctor config repairs, plugin install/update/uninstall/enable/disable, and mutating `openclaw update` flows. Change the config through your deployment system, then let the Gateway reload or restart it. Runtime state still needs a writable `OPENCLAW_STATE_DIR`. `config get` on a valid but unset setting points to the deployment source instead of suggesting a CLI write.

`openclaw doctor --fix --non-interactive` (including the official Docker image's startup pass) still repairs SQLite, session, and plugin state. Pending config repairs print as a redacted merge patch to apply in your deployment source; valid config still lets the Gateway start. If legacy or invalid config prevents startup, Doctor exits nonzero and names the required edits. Keep a matched state backup when reverting to an older image.

`OPENCLAW_NIX_MODE=1` also makes config immutable, even if `OPENCLAW_CONFIG_READONLY` is unset or `0`, and adds Nix-specific installation and service behavior. For Nix installs, edit the Nix source; see [Nix](/install/nix).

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

For missing containers, the config schema decides whether a dotted numeric segment is an array index or a map key. Use `[0]` for an explicit array index or `["0"]` for a numeric map key. All writes validate the resulting config before saving.

Prefer `agents.entries.<id>` paths for agent edits. Legacy `agents.list[0]` paths and whole-list inputs still work with `set`, `patch`, and `unset`, use the current roster order, and are saved as the keyed roster. `config unset agents.entries.<id>`, or a patch that sets it to `null`, removes only the config entry; use `openclaw agents delete` to also clean up the agent's state. An authored `ownership: "explicit"` cannot be combined with a legacy `default: true` marker.

Changing `session.store` in the root config clears a copied `agents.defaults.sessionStore.agentId` and prints a warning, because that owner belongs to the previous store. Set the new owner explicitly in the same batch. If the owner is already missing, `openclaw doctor` offers to restore it from config backups after confirmation, or names `agents.defaults.sessionStore.agentId` so you can set it.

### `config get`

Reads a value from the redacted config snapshot (secrets never print). `--json` prints the same redacted value as JSON; otherwise strings/numbers/booleans print bare and objects/arrays print as formatted JSON.

Pass exactly one config path; extra or empty (`""`) arguments are rejected.

- An unset but valid path says the runtime default applies and suggests `openclaw config set`. Automatically managed metadata (`meta`, `meta.migrations`, `meta.lastTouchedVersion`, `meta.migrations.modelPolicyAllowlist`, `meta.migrations.utilityModelSeparation`, `meta.migrations.skillWorkshopPlugin`, `meta.migrations.skillLibraryToolSplit`) instead says OpenClaw manages the value.
- An unknown path suggests `openclaw config schema`. An out-of-range array index reports the valid range or says the array is empty.
- With `--json`, errors use the [CLI JSON failure envelope](/cli#json-failures) on stdout and exit `1`; otherwise diagnostics go to stderr.
- Nested paths inside open-ended parameter bags, such as `agents.defaults.params.custom.nested`, are valid before they are set. This does not confirm that a provider supports the parameter.
- Explicit `null`, `false`, `0`, and empty strings are readable values; `--json` keeps their types. Optional fields with no value are reported as unset.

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

The schema is JSON in both modes; `--json` is accepted as the explicit spelling.

### `config validate`

Validates the current config against the active schema without starting the Gateway, without changing the file. Unknown settings are grouped under their parent path, one name per line. A failed check exits `1`.

`--json` reports `valid: false`, `error`, and `issues` for scripts. Each issue has `path` and `message`, plus `file` and `line` in the main file when available. For `code: "unrecognized_keys"`, `keys` lists the exact names; count them with `jq '[.issues[]?.keys[]?] | length'`. Check `valid` separately, because a known setting can have a bad value.

- Schema refusals from `config set`, `config patch`, and `config unset` explain the affected setting, confirm nothing was saved, and exit `1`.
- Known retired core settings are reported first. `config get` and `config validate` include the `openclaw doctor --fix` repair hint; JSON errors keep `error.message` and add `repairHint`.
- Read failures name the file and the underlying error; they do not mean the settings need repair.
- Human diagnostics quote literal record keys, such as `agents.defaults.models["provider/model.v1"].alias`, and use brackets for array positions, such as `agents.entries.main.skills[0]`. `issues[].path` in `--json` stays dot-joined.
- Every registry-declared SecretRef is checked for provider/source compatibility, including disabled plugin or channel config. This can report an inactive mismatch that would not block Gateway startup.
- Bundled channel schemas are checked without loading the channel plugin. Other plugin schemas are checked only where the plugin is available, and a channel with a missing or unreadable plugin path is kept with warnings; the running Gateway can still reject those keys on reload. Validate where the same plugins are installed.
- Manual exec providers get the same non-executing command-path checks as startup: file presence, symlinks, trusted directories, permissions, ownership, and Windows ACL availability. `config set`, `config patch`, and `config unset` check only the providers they change or reference (all remaining providers when replacing `secrets` or `secrets.providers`); an unrelated inactive provider does not block targeted repairs or removal of that provider. Path checks do not run providers; use `--dry-run --allow-exec` to test resolution.

```bash
openclaw config validate
openclaw config validate --json
```

<Note>
Exec-provider checks inspect the host where the CLI runs. Run `config validate` on the Gateway host, or one with matching command paths, ownership, and ACLs.
</Note>

<Note>
For syntax errors, edit the file or check nearby `.last-good` and `.bak` copies. Save the broken file before restoring one. Run `openclaw config validate` again before using `openclaw chat`.
</Note>

Provider and runtime `params` bags accept any keys, so validation cannot check provider-specific parameter names or values. Check the provider docs.

## Values

`config set` parses values as JSON5 when possible and treats other input as a raw string. Use `--strict-json` to require standard JSON. It rejects comments, trailing commas, unquoted keys, and other invalid JSON.

For input parsing, `--json` is a deprecated alias for `--strict-json`. Keep using `--dry-run --json` when a script needs the validation result as JSON. This combination also requires strict JSON for a positional value.

```bash
openclaw config set agents.defaults.typingMode "never"
openclaw config set gateway.port 19001 --strict-json
openclaw config set channels.whatsapp.groups '{"*":{"requireMention":true}}' --strict-json
```

For structured values that are awkward to quote in your shell, put a config-shaped JSON5 object in a file and use [`config patch --file <path> --dry-run`](/cli/config#config-patch). The file contains config keys and their values, not a bare array.

When a model uses string shorthand, setting its `fallbacks` or a supported tool-model `timeoutMs` preserves that string as `primary`. This also applies to chat `/config set`. Setting `primary` explicitly replaces the primary, and setting the whole model still replaces the whole value.

Writes that change `agents.defaults.model` or `agents.entries.*.model` resolve each changed primary or fallback through the configured catalogs and provider before saving. Exact `provider/model` pins the provider supports are accepted even when absent from the picker. Unknown references are rejected without changing the config; refusals for newly authored per-agent references include the entered value and resolver reason, while inherited values and environment-expanded details stay redacted. Run `openclaw models list` or check the provider docs for an exact ID. Validation does not prove your account can call the model. A provider option and its model can change together in one patch. [`openclaw models set`](/cli/models#common-commands) is more permissive: it saves a model the local catalog cannot confirm and prints a warning.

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

- `--expect-current-json <json>` compares strict JSON by type and structure against the authored config after includes and environment substitution, before runtime defaults.
- `--expect-current-absent` requires the path to be unset; an authored `null` does not count as absent.
- The flags are mutually exclusive, apply only to a single `config set` on a direct path, and cannot be combined with batch mode or `--dry-run`. If the write would target a different path (such as a sibling `*Ref` path), the command exits `1`.
- A mismatch exits `1`, saves nothing, and prints neither value. Read the current config before retrying.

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

- `--batch-json` or `--batch-file` selects batch mode (blank values are rejected). The batch payload is the source of truth; `--strict-json` / `--json` do not change batch parsing. Assignments apply in order, then the final config is validated. A SecretRef replaced by a later assignment is not resolved or counted in dry-run output.
- Any `--ref-*` or `--provider-*` option selects that builder mode, even with an empty value. Builder modes do not accept a positional `<value>`.
- `--batch-file` and `config patch --file` use the exact path you provide, including leading or trailing spaces.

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

While `--stdin` waits for input, Ctrl-C or SIGTERM exits with status 130 or 143 without applying the patch.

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

The `agentRuntime` pin selects the embedded OpenClaw runtime; `fastMode` alone does not.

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

`--dry-run` simulates a change without writing `openclaw.json`, on `config set`, `config patch`, and `config unset`. Checks depend on the input mode (below). Value mode can report `Dry run successful` for a value the real write rejects; use `--strict-json` or `config patch --file --dry-run` when you need schema validation.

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

In the default `hybrid` reload mode, `plugins.entries.<id>` edits replace the affected plugin automatically; a plugin's own restart policy or `gateway.reload.mode: "off"` can still require a restart. The hint describes expected behavior, not a confirmation from the Gateway. See [Config hot reload](/gateway/configuration/hot-reload).

When a running Gateway commits a write that moves a configured model consumer to another billing route (metered API key, subscription/OAuth or token profile, or a CLI runtime's own credentials), the CLI prints the Gateway's warning on stderr, naming the consumer path, model, and old and new route. The `config.set`, `config.patch`, and `config.apply` Gateway methods return the same lines as `billingRouteWarnings` and write them to the Gateway log. Offline writes (no running Gateway) write the same lines to the OpenClaw log.

`config set` or `config unset` with no effective change prints `No change` and leaves the file untouched. `config unset` on a path absent from the authored config exits `1`. Setting an absent key to its runtime default still saves the explicit value.

Model references are normalized before saving. Unrelated edits leave provider catalogs unchanged.

## Write safety

`openclaw config set` and other OpenClaw-owned config writers validate the full post-change config before committing it to disk. If the new payload fails schema validation or looks like a destructive clobber, the active config is left alone and the rejected payload is saved beside it as `openclaw.json.rejected.*`.

Writes refuse malformed UTF-8 in the root config or an included file. If a save fails, existing backups are untouched; if the error reports partial publication, inspect the named backup location before saving again. If the file was saved but later processing failed, the error names the file and whether the write was rolled back; if not confirmed, inspect that file before retrying.

OpenClaw writes reserialize JSON5 as standard JSON. When the source has comments, the writer warns before removing them; use an editor when comments matter.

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

The agent's `openclaw` tool accepts exact config commands in its `message`: `config set <path> <value>`, `config unset <path>`, `config get <path>`, `config schema <path>`, and `config validate`. These use the normal approval checks and work without a setup-helper model; natural-language requests still need working inference. Permission-policy changes still need their exact human approval.

If broken config blocks an explicitly requested local repair, an agent may use its file or exec tools under their existing permissions: preserve a rollback copy, make the narrow repair, then validate. This cannot override an approval decision, readonly config, containment, or disabled tools, or change access, approval, or ownership policies. Gateway updates, restarts, and service control still use supervised maintenance.

Recovery can restore a valid current backup as-is. Backups that need legacy transformations go through Doctor. Plugin schema changes or `minHostVersion` skew are reported instead of rolling back unrelated settings.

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
