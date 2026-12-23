---
summary: "Contract for `secrets apply` plans: file shape, target validation, provider changes, and scrubbing"
read_when:
  - Generating or reviewing `openclaw secrets apply` plans
  - Debugging `Invalid plan target path` errors
  - Understanding target type and path validation behavior
title: "Secrets apply plan contract"
---

A plan tells `openclaw secrets apply` which plaintext credentials to replace with SecretRefs.
`openclaw secrets configure --plan-out <plan.json>` writes one for you. Use this page to review
or write a plan yourself.

## Operator checks

Always do a dry run first:

```bash
openclaw secrets apply --from /tmp/openclaw-secrets-plan.json --dry-run
openclaw secrets apply --from /tmp/openclaw-secrets-plan.json
```

If the plan uses `exec` providers, add `--allow-exec` to both commands.

## Plan file shape

<a id="plan-file-requirements" />

The plan is a regular file of at most 16 MiB:

```json5
{
  version: 1,
  protocolVersion: 1,
  targets: [
    {
      type: "models.providers.apiKey",
      path: "models.providers.openai.apiKey",
      pathSegments: ["models", "providers", "openai", "apiKey"],
      providerId: "openai",
      ref: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
    },
    {
      type: "auth-profiles.api_key.key",
      path: "profiles.openai:default.key",
      pathSegments: ["profiles", "openai:default", "key"],
      agentId: "main",
      ref: { source: "env", provider: "default", id: "OPENAI_API_KEY" },
    },
  ],
}
```

<a id="supported-target-scope" />
<a id="target-type-behavior" />
<a id="path-validation-rules" />

### Target fields

| Field                     | Rules                                                                                                                |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `type`                    | Required. A type from the [SecretRef credential surface](/reference/secretref-credential-surface).                   |
| `path`                    | Required. A dot path with the shape that the type expects. `__proto__`, `prototype`, and `constructor` are rejected. |
| `pathSegments`            | Optional. Must describe the same path.                                                                               |
| `ref`                     | The SecretRef to write.                                                                                              |
| `providerId`, `accountId` | Optional. Must match the ID in the path.                                                                             |
| `agentId`                 | Required for auth-profile targets.                                                                                   |
| `authProfileProvider`     | Required when the plan creates a new auth profile.                                                                   |

Some types have a second accepted name:

| Type                                 | Also accepted                                   |
| ------------------------------------ | ----------------------------------------------- |
| `models.providers.apiKey`            | `models.providers.*.apiKey`                     |
| `skills.entries.apiKey`              | `skills.entries.*.apiKey`                       |
| `channels.googlechat.serviceAccount` | `channels.googlechat.accounts.*.serviceAccount` |

## Provider upserts and deletes

A plan can also change `secrets.providers`:

- `providerUpserts` adds or replaces providers, keyed by alias. Targets in the same plan can use them.
- `providerDeletes` lists aliases to remove.

```json5
{
  version: 1,
  protocolVersion: 1,
  providerUpserts: {
    onepassword_anthropic: {
      source: "exec",
      command: "/usr/bin/op",
      args: ["read", "op://Vault/Anthropic/credential"],
    },
  },
  providerDeletes: ["legacy_unused_alias"],
  targets: [
    {
      type: "models.providers.apiKey",
      path: "models.providers.anthropic.apiKey",
      pathSegments: ["models", "providers", "anthropic", "apiKey"],
      providerId: "anthropic",
      ref: { source: "exec", provider: "onepassword_anthropic", id: "credential" },
    },
  ],
}
```

`provider "<alias>" is not configured` means a target uses a provider that is neither in your
config nor in `providerUpserts`.

## Exec provider consent behavior

A plan with `exec` providers or refs is refused unless you pass `--allow-exec`. A dry run
without that flag skips the exec checks.

<a id="runtime-and-audit-scope-notes" />

## Scrub old plaintext

After it writes the refs, `apply` removes the old plaintext. Both options are on by default.
Turn one off inside `options`, for example `"options": { "scrubEnv": false }`.

| Option                                | Removes                                                                                                                                                                                                                                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `scrubEnv`                            | Migrated values from `.env` files in the state and config directories. Values that an `env` SecretRef, an active `${VAR}` inline substitution, or an exec provider's `passEnv` still uses stay; escaped `$${VAR}` templates are not references, and `secrets audit` can still report surviving values. |
| `scrubAuthProfilesForProviderTargets` | Plaintext in auth profiles for the migrated providers, if the profile has a `keyRef` or `tokenRef`. Other profiles keep their credentials and cause a warning; add a target for each account.                                                                                                          |

`scrubLegacyAuthJson` is deprecated and has no effect. Use `openclaw doctor --fix` for old
`auth.json` files.

## Failure behavior

An invalid plan changes nothing. The error names the target:

```text
Invalid plan target path for models.providers.apiKey: models.providers.openai.baseUrl
```

Correct the path, or create a new plan with `openclaw secrets configure`.

If a write fails partway, `apply` tries to restore the files and auth profiles. It does not
overwrite credentials that changed in the meantime.

<a id="related-docs" />

## Related

- [Secrets Management](/gateway/secrets)
- [CLI `secrets`](/cli/secrets)
- [SecretRef Credential Surface](/reference/secretref-credential-surface)
- [Configuration Reference](/gateway/configuration-reference)
