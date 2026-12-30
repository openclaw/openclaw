---
summary: "Manifest dangerous-flag, SecretRef migration, and secret provider preset metadata"
read_when:
  - You need doctor to flag a dangerous config literal your plugin owns
  - You are migrating plugin config values to SecretRefs
  - You are publishing a reusable SecretRef exec provider preset
title: "Manifest config and secret fields"
sidebarTitle: "Config and secret fields"
---

Manifest fields for config and secrets that OpenClaw reads without loading your plugin code. Part of the [Plugin manifest](/plugins/manifest) reference; the [top-level field reference](/plugins/manifest#top-level-field-reference) lists every field.

## configContracts reference

`configContracts` declares executable argument review, dangerous flags, SecretRef paths, and legacy config paths.

```json
{
  "configContracts": {
    "argvPaths": ["workers.*.args"],
    "compatibilityMigrationPaths": ["legacyProvider"],
    "compatibilityRuntimePaths": ["legacyProvider.webhook"],
    "dangerousFlags": [
      {
        "path": "accounts.*.allowUnverifiedSenders",
        "equals": true
      }
    ],
    "secretInputs": {
      "bundledDefaultEnabled": false,
      "paths": [
        {
          "path": "routes.*.secret",
          "expected": "string",
          "ownerKind": "route"
        }
      ]
    }
  }
}
```

| Field                         | Required | Type                   | What it means                                                                                                                                    |
| ----------------------------- | -------- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `argvPaths`                   | No       | `(string \| object)[]` | Executable argument paths relative to `plugins.entries.<id>.config`. See [argvPaths entries](#argvpaths-entries).                                |
| `compatibilityMigrationPaths` | No       | `string[]`             | Root-relative config paths that mean this plugin's setup-time migrations might apply.                                                            |
| `compatibilityRuntimePaths`   | No       | `string[]`             | Root-relative legacy paths this plugin can serve at runtime before it fully activates.                                                           |
| `dangerousFlags`              | No       | `object[]`             | Config literals that `openclaw doctor` should flag as insecure or dangerous when enabled. See [dangerousFlags entries](#dangerousflags-entries). |
| `secretInputs`                | No       | `object`               | Config paths under `plugins.entries.<id>.config` that accept SecretRefs. See [secretInputs paths](#secretinputs-paths).                          |

### argvPaths entries

Declare executable argument lists that may contain credentials, so OpenClaw can hide them when someone approves a config change. Each path is dot-separated, ends in `args`, and supports `*` for a map key or array entry. The sibling `command` field identifies the executable. For example, `workers.*.args` covers every configured worker.

A string entry describes literal arguments, including empty ones. If your plugin trims each argument and drops empty entries, use `{ "path": "appServer.args", "normalization": "trim-drop-empty" }` so the right value is hidden.

Delegated edits must submit the complete argument list as a string array, even if your plugin also accepts a string.

### dangerousFlags entries

Each `dangerousFlags` entry supports:

| Field    | Required | Type                                  | What it means                                                                                                       |
| -------- | -------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `path`   | Yes      | `string`                              | Dot-separated config path relative to `plugins.entries.<id>.config`. Supports `*` wildcards for map/array segments. |
| `equals` | Yes      | `string \| number \| boolean \| null` | Exact literal that marks this config value as dangerous.                                                            |

### secretInputs paths

`secretInputs` supports:

| Field                   | Required | Type       | What it means                                                                                                                                                                                                                                                                   |
| ----------------------- | -------- | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bundledDefaultEnabled` | No       | `boolean`  | For bundled plugins: set `false` when this SecretRef surface should stay inactive until it is enabled in config.                                                                                                                                                                |
| `paths`                 | Yes      | `object[]` | Secret config paths. Each has `path` (dot-separated, relative to `plugins.entries.<id>.config`, supports `*`), optional `expected` (only `"string"`), and optional `ownerKind` (`"capability"` or `"route"`). With an `ownerKind`, a resolution failure affects only that path. |

When a secret cannot be resolved, a `capability` stops working rather than using a stale credential. A `route` may keep its last working value while its plugin config and provider definition stay unchanged.

Settings hides the values at declared paths. A SecretRef still shows its `source` and `provider`; its `id` is hidden. To change the source or provider, enter the identifier again.

`configSchema` validates the config as written, before secrets are resolved. A valid SecretRef passes even where the schema expects another shape; invalid plaintext still fails. Your plugin receives resolved values.

In paths, record keys that contain dots are quoted, as in `plugins.entries["example.plugin"].config.headers["X.Trace"]`.

## secretProviderIntegrations reference

Use `secretProviderIntegrations` to publish a reusable SecretRef exec provider preset. Presets are offered only for bundled plugins and plugins installed through OpenClaw, such as git and ClawHub installs.

```json
{
  "secretProviderIntegrations": {
    "secret-store": {
      "providerAlias": "team-secrets",
      "displayName": "Team secrets",
      "source": "exec",
      "command": "${node}",
      "args": ["./bin/resolve-secrets.mjs"]
    }
  }
}
```

The map key is the integration id. `providerAlias` defaults to it, and must be a valid SecretRef provider alias, for example `team-secrets` or `onepassword-work`.

When an operator selects the preset, OpenClaw writes a provider reference like:

```json
{
  "secrets": {
    "providers": {
      "team-secrets": {
        "source": "exec",
        "pluginIntegration": {
          "pluginId": "acme-secrets",
          "integrationId": "secret-store"
        }
      }
    }
  }
}
```

Disabling or removing the plugin revokes the provider for active SecretRefs.

- `source` must be `"exec"` and `command` must be `${node}`, which runs the current Node executable.
- `args[0]` must be a `./` resolver script relative to the plugin root. Node options such as `--require`, `--loader`, and `--env-file` are not supported.
- The script and every directory between it and the plugin root must be owned by the current user or root and must not be world-writable.
- `timeoutMs`, `noOutputTimeoutMs`, `maxOutputBytes`, `jsonOnly`, `env`, and `passEnv` work as in any SecretRef exec provider. `trustedDirs` is ignored.

For a non-Node command, operators can configure an exec provider by hand; see [Secrets](/gateway/secrets).
