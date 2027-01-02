---
summary: "Env var sources and precedence, inline env config, shell env import, substitution, and secret refs"
title: "Environment variables"
sidebarTitle: "Environment variables"
read_when:
  - Deciding where an API key should live
  - Using ${VAR} substitution inside config values
  - Pointing a config field at a secret ref
---

## Environment variables

OpenClaw reads env vars from the parent process plus:

- `.env` from the current working directory (if present)
- `~/.openclaw/.env` (global fallback)

Neither file overrides existing env vars. The working-directory `.env` cannot set `TAR_OPTIONS`,
because workspace-controlled tar options could affect host-side archive operations. If an
operator needs this setting, set it in the trusted process environment or
`~/.openclaw/.env` instead. You can also set inline env vars in config:

```json5
{
  env: {
    vars: {
      OPENROUTER_API_KEY: "sk-or-...",
      GROQ_API_KEY: "gsk-...",
    },
  },
}
```

<Accordion title="Shell env import (optional)">
  If enabled and expected keys aren't set, OpenClaw runs your login shell and imports only the missing keys:

```json5
{
  env: {
    shellEnv: { enabled: true, timeoutMs: 15000 },
  },
}
```

Env var equivalent: `OPENCLAW_LOAD_SHELL_ENV=1`. Default `timeoutMs`: `15000`.
</Accordion>

<Accordion title="Env var substitution in config values">
  Reference env vars in any config string value with `${VAR_NAME}`:

```json5
{
  gateway: { auth: { token: "${OPENCLAW_GATEWAY_TOKEN}" } },
  models: { providers: { openai: { apiKey: "${OPENAI_API_KEY}" } } },
}
```

Rules:

- Only uppercase names matched: `[A-Z_][A-Z0-9_]*`
- A missing or empty variable logs a warning, and the setting that needs it is unavailable
- Escape with `$${VAR}` to produce a literal `${VAR}` value
- Works inside `$include` files
- Inline substitution: `"${BASE}/v1"` → `"https://api.example.com/v1"`

</Accordion>

<Accordion title="Secret refs (env, file, exec, store)">
  For fields that support SecretRef objects, you can use:

```json5
{
  models: {
    providers: {
      openai: { apiKey: { source: "env", provider: "default", id: "OPENAI_API_KEY" } },
    },
  },
  skills: {
    entries: {
      "image-lab": {
        apiKey: {
          source: "file",
          provider: "filemain",
          id: "/skills/entries/image-lab/apiKey",
        },
      },
    },
  },
  channels: {
    googlechat: {
      serviceAccount: {
        source: "exec",
        provider: "vault",
        id: "channels/googlechat/serviceAccount",
      },
    },
  },
}
```

`env` and `store` refs work with the built-in `default` provider. `file` and `exec` refs need a provider under `secrets.providers`. See [Secrets Management](/gateway/secrets#secretref-contract) for provider setup and [SecretRef Credential Surface](/reference/secretref-credential-surface) for the fields that accept refs.

</Accordion>

See [Environment](/help/environment) for full precedence and sources.
