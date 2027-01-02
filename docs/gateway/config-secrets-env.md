---
summary: "Environment variables, secret providers, auth storage, and $include config splitting"
read_when:
  - Setting inline env vars or substitutions
  - Configuring secret providers or the egress proxy
  - Splitting config across files with $include
title: "Configuration — environment, secrets, and includes"
---

How to pass environment variables and secrets to OpenClaw, and how to split the config into several files. For other keys, see [Configuration reference](/gateway/configuration-reference).

## Environment

### `env` (inline env vars)

```json5
{
  env: {
    vars: {
      OPENROUTER_API_KEY: "sk-or-...",
      GROQ_API_KEY: "gsk-...",
    },
    shellEnv: {
      enabled: true,
      timeoutMs: 15000,
    },
  },
}
```

- `vars` applies only when the variable is not already set.
- `.env` in the working directory and `~/.openclaw/.env` are also read. They do not replace variables that are already set.
- `shellEnv` reads missing variables from your login shell.

See [Environment](/help/environment) for the full order.

### Env var substitution

Use `${VAR_NAME}` in any config string:

```json5
{
  gateway: {
    auth: { token: "${OPENCLAW_GATEWAY_TOKEN}" },
  },
}
```

- Names must be uppercase: `[A-Z_][A-Z0-9_]*`.
- A missing or empty variable logs a warning, and any feature that needs the value does not work.
- To write a literal `${VAR}`, use `$${VAR}`.

#### Default values

Use `${VAR_NAME:-fallback}` to set a value for when the variable is unset or empty:

```json5
{
  mcp: {
    servers: {
      nautobot: {
        env: { NAUTOBOT_TIMEOUT: "${NAUTOBOT_TIMEOUT:-60}" },
      },
    },
  },
}
```

- `${VAR:-}` gives an empty string.
- The fallback is plain text. It cannot contain `$` or `{`, so you cannot nest variables.
- Other shell operators, such as `:=` and `:?`, are not supported.
- Do not put secrets in a fallback. Use `env.vars` or a [SecretRef](#secretref).

---

## Secrets

Plaintext values work everywhere. A SecretRef keeps the value out of the config file.

### `secrets.egressProxy`

The egress proxy lets agent commands use a stored secret without seeing it. It is off by default:

```json5
{
  secrets: {
    egressProxy: {
      enabled: false,
      allowedHosts: ["api.example.com"],
      bypassHosts: ["pinned-api.example.com"],
    },
  },
}
```

| Key            | Default | Description                                                                                                                         |
| -------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`      | `false` | Turn on the proxy.                                                                                                                  |
| `allowedHosts` | unset   | Exact hostnames that commands can reach. Hosts bound to a secret and `bypassHosts` are always included. `[]` allows only those.     |
| `bypassHosts`  | unset   | Exact hostnames for clients that pin certificates. Secrets are not inserted for these hosts, so sign-in with a stored secret fails. |

Changing `enabled` or `allowedHosts` needs a Gateway restart. See [Secret egress proxy](/gateway/secrets#secret-egress-proxy).

### `SecretRef`

Choose one [SecretRef source](/gateway/secrets/secretref-contract#secretref-contract) per setting. For example, to read `OPENAI_API_KEY` from the environment, use this value on a field that accepts a SecretRef.

```json5
{ source: "env", provider: "default", id: "OPENAI_API_KEY" }
```

| Field                      | Rule                                                                                                                |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `provider`                 | `^[a-z][a-z0-9_-]{0,63}$`                                                                                           |
| `id` for `env` and `store` | `^[A-Z][A-Z0-9_]{0,127}$`                                                                                           |
| `id` for `file`            | An absolute JSON pointer such as `"/providers/openai/apiKey"` for JSON files, or `"value"` for `singleValue` files. |
| `id` for `exec`            | `^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,255}$`, such as `secret#json_key`. No `.` or `..` path segments.                   |

### Supported credential surface

See [SecretRef Credential Surface](/reference/secretref-credential-surface) for the settings that accept a SecretRef.

### Secret providers config

```json5
{
  secrets: {
    providers: {
      default: { source: "env" }, // optional explicit env provider
      filemain: {
        source: "file",
        path: "~/.openclaw/secrets.json",
        mode: "json",
        timeoutMs: 5000,
      },
      vault: {
        source: "exec",
        command: "/usr/local/bin/openclaw-vault-resolver",
        passEnv: ["PATH", "VAULT_ADDR"],
      },
    },
    defaults: {
      env: "default",
      file: "filemain",
      exec: "vault",
    },
  },
}
```

- **`file`**: `mode` is `"json"` or `"singleValue"`. With `singleValue`, `id` must be `"value"`.
- **`exec`**: `command` must be an absolute path to the real file, not a symlink. Other users must not be able to write to it, and on Linux and macOS you must own it. If you set `trustedDirs`, the file must be in one of them.
- **`exec`** commands get almost no environment. List what they need in `passEnv`.
- On Windows, OpenClaw rejects paths whose permissions it cannot verify.

Secrets are read at startup and on config reload. If one that is in use cannot be read, startup or the reload fails. See [Secrets Management](/gateway/secrets).

---

## Auth storage

```json5
{
  auth: {
    profiles: {
      "anthropic:default": { provider: "anthropic", mode: "api_key" },
      "anthropic:work": { provider: "anthropic", mode: "api_key" },
      "openai:personal": { provider: "openai", mode: "oauth" },
    },
    order: {
      anthropic: ["anthropic:default", "anthropic:work"],
      openai: ["openai:personal"],
    },
  },
}
```

This block names profiles and the order to try them. The credentials are in each agent's database, `<agentDir>/openclaw-agent.sqlite`.

- API key and token profiles can use SecretRefs (`keyRef`, `tokenRef`). OAuth profiles cannot.
- `openclaw doctor --fix` converts an old `auth-profiles.json` and keeps a `.legacy-flat.*.bak` backup.

See [OAuth](/concepts/oauth) and [Secrets Management](/gateway/secrets).

---

## Config includes (`$include`)

Split config into multiple files:

```json5
// ~/.openclaw/openclaw.json
{
  gateway: { port: 18789 },
  agents: { $include: "./agents.json5" },
  broadcast: {
    $include: ["./clients/mueller.json5", "./clients/schmidt.json5"],
  },
}
```

- A single file replaces the object that contains it.
- A list of files is merged in order. Later files win.
- Other keys in the same object win over the included file.
- Includes can be nested up to 10 levels deep.
- Paths are relative to the including file and must stay in the config directory. To allow other folders, list their absolute paths in `OPENCLAW_INCLUDE_ROOTS`.
- Each file can be up to 2 MB. Each path must be shorter than 4,096 characters.

**Changes made by OpenClaw.** When you edit a setting in the Control UI or CLI, OpenClaw writes it to the included file if one single-file include owns that setting. Otherwise it rejects the write and leaves your files unchanged. Edit these by hand:

- An `$include` at the top of the config, inside a list, or with several files
- An object with both `$include` and other keys
- A file that is included in several places, or that has its own `$include`
- Files in `OPENCLAW_INCLUDE_ROOTS`

`openclaw doctor --fix` follows the same rules. If it cannot write a repair, it names the setting to fix.
