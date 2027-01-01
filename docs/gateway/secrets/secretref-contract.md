---
summary: "SecretRef sources, id formats, validation rules, and provider configuration"
read_when:
  - Writing SecretRefs for provider credentials and auth profiles
  - Configuring the env, file, exec, and store providers
title: "SecretRef contract and provider config"
---

This page lists the SecretRef sources, their `id` formats, and the settings for each provider.

## SecretRef contract

A SecretRef always has exactly these three fields:

```json5
{ source: "env" | "file" | "exec" | "store", provider: "default", id: "..." }
```

`env` and `store` work without a provider entry when `provider` is the default alias (`default`, or `secrets.defaults.env` / `secrets.defaults.store`). Every other alias, and all `file` and `exec` refs, need a `secrets.providers` entry with the same `source`.

If you change a default alias, refs that still name the old alias need a matching provider entry.

Run `openclaw doctor --fix` to update older refs that have no `provider`. Doctor backs up config and auth databases first, removes extra fields, and reports what it removed.

In every tab, `provider` must match `^[a-z][a-z0-9_-]{0,63}$`.

<Tabs>
  <Tab title="env">
    ```json5
    { source: "env", provider: "default", id: "OPENAI_API_KEY" }
    ```

    Shorthand strings also work on SecretRef fields:

    ```json5
    "${OPENAI_API_KEY}"
    "$OPENAI_API_KEY"
    ```

    `id` must match `^[A-Z][A-Z0-9_]{0,127}$`.

  </Tab>
  <Tab title="file">
    ```json5
    { source: "file", provider: "filemain", id: "/providers/openai/apiKey" }
    ```

    `id` must be an absolute JSON pointer (`/...`), or `value` for a `singleValue` provider. In a pointer, write `~` as `~0` and `/` as `~1`.

  </Tab>
  <Tab title="exec">
    ```json5
    { source: "exec", provider: "vault", id: "providers/openai/apiKey#value" }
    ```

    `id` must match `^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,255}$`. It can include a selector such as `secret#json_key`, but not `.` or `..` as a path segment.

  </Tab>
  <Tab title="store">
    ```json5
    { source: "store", provider: "default", id: "OPENAI_API_KEY" }
    ```

    `id` must match `^[A-Z][A-Z0-9_]{0,127}$`. Only the Gateway-wide team scope is supported.

  </Tab>
</Tabs>

## Provider config

Define providers under `secrets.providers`:

```json5
{
  secrets: {
    providers: {
      default: { source: "env" },
      teamstore: { source: "store" },
      filemain: {
        source: "file",
        path: "~/.openclaw/secrets.json",
        mode: "json", // or "singleValue"
      },
      vault: {
        source: "exec",
        command: "/usr/local/bin/openclaw-vault-resolver",
        args: ["--profile", "prod"],
        passEnv: ["PATH", "VAULT_ADDR"],
        jsonOnly: true,
      },
      "team-secrets": {
        source: "exec",
        pluginIntegration: {
          pluginId: "acme-secrets",
          integrationId: "secret-store",
        },
      },
    },
    defaults: {
      env: "default",
      file: "filemain",
      exec: "vault",
      store: "teamstore",
    },
  },
}
```

<Accordion title="Env provider">

| Key         | Default  | Meaning                                                |
| ----------- | -------- | ------------------------------------------------------ |
| `allowlist` | Any name | Exact variable names to allow. `[]` denies every name. |

A missing or empty variable fails. OpenClaw does not try another credential.

</Accordion>

<Accordion title="File provider">

| Key         | Default  | Meaning                                                                                         |
| ----------- | -------- | ----------------------------------------------------------------------------------------------- |
| `path`      | Required | The file to read.                                                                               |
| `mode`      | `json`   | `json` reads a JSON object. `singleValue` returns the file contents without a trailing newline. |
| `timeoutMs` | `5000`   | Read timeout.                                                                                   |
| `maxBytes`  | 1 MiB    | Largest file to read.                                                                           |

With `mode: "json"`, the file must be private and owned by the Gateway user. Symlinks and hardlinks are rejected.

With `mode: "singleValue"` on Linux and macOS, OpenClaw also reads mounted and linked files, such as Docker and Kubernetes secrets. The file, its links, and every folder on the way must belong to root or the Gateway user, and no other user may be able to change them. A shared folder with the sticky bit is accepted. A private file that isn't linked is accepted in any folder, as before. If other users can read a file you own, `openclaw doctor` and `openclaw secrets audit` tell you how to restrict it.

On Windows, both modes need a private file, and resolution fails if OpenClaw cannot verify the file's ACL; move the file to a path where it can.

If you see `must not be hardlinked`, replace the file with a new private copy. On Linux or macOS, run this as the Gateway user with your credential path:

```bash
(
  set -eu
  umask 077
  credential_path="$HOME/.openclaw/secrets.json"
  replacement="$(mktemp "${credential_path}.XXXXXX")"
  trap 'rm -f "$replacement"' EXIT
  cat "$credential_path" > "$replacement"
  chmod 600 "$replacement"
  mv -f "$replacement" "$credential_path"
)
```

Then run `openclaw secrets reload`, or start the Gateway if it was down. The [1Password integration](/gateway/secrets/integration-examples#1password) has its own setting for hardlinked token files.

</Accordion>

<Accordion title="Exec provider">

A plugin-managed provider accepts only `source: "exec"` and `pluginIntegration`. The plugin sets the command, environment and timeouts. To set those fields yourself, replace `pluginIntegration` with a manual exec configuration under the same provider alias.

| Key                 | Default             | Meaning                                                                                                      |
| ------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------ |
| `command`           | Required            | Absolute path to the program. It runs without a shell.                                                       |
| `args`              | None                | Arguments.                                                                                                   |
| `env`, `passEnv`    | None                | Variables to set, and names to pass through from the Gateway.                                                |
| `trustedDirs`       | None                | Limit programs to these directories.                                                                         |
| `timeoutMs`         | `5000`              | Total time limit.                                                                                            |
| `noOutputTimeoutMs` | Same as `timeoutMs` | Time limit without output.                                                                                   |
| `maxOutputBytes`    | 1 MiB               | Largest output.                                                                                              |
| `jsonOnly`          | `true`              | Set `false` to accept plain text output when one id is requested.                                            |
| `pluginIntegration` | None                | Use a plugin's resolver instead of `command` and `args`. The plugin must be installed, enabled, and trusted. |

`command` must not be a symlink or writable by group or others. On Linux and macOS it must be owned by the Gateway user. For a package-manager shim, use the real path from `realpath "$(command -v vault)"`. On Windows, use a path whose ACL OpenClaw can verify.

[`config validate`](/cli/config#config-validate) checks these path rules. It does not run the program.

Request on stdin:

```json
{ "protocolVersion": 1, "provider": "vault", "ids": ["providers/openai/apiKey"] }
```

Response on stdout:

```jsonc
{ "protocolVersion": 1, "values": { "providers/openai/apiKey": "<openai-api-key>" } }
```

Optional per-id errors:

```json
{
  "protocolVersion": 1,
  "values": {},
  "errors": { "providers/openai/apiKey": { "code": "NOT_FOUND" } }
}
```

OpenClaw shows the codes `NOT_FOUND` and `AMBIGUOUS_DUPLICATE_KEY` with the provider and id. It accepts other codes and fields such as `message`, but does not show them because they could contain a secret.

</Accordion>

<Accordion title="Store provider">

Reads the [shared secret store](/gateway/secrets/secret-store-and-egress#shared-secret-store). It has no settings. `secrets.defaults.store` chooses its default alias.

</Accordion>
