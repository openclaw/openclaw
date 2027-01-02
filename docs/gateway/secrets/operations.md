---
summary: "SecretRef precedence, reload triggers, degraded signals, and the audit, configure, and apply workflow"
read_when:
  - Operating secrets audit, configure, and apply safely in production
  - Understanding startup failures, reload triggers, and last-known-good behavior
title: "Secrets operations and behavior"
---

This page covers day-to-day secrets work: which value wins, when secrets are re-read, what failures look like, and how to move plaintext credentials to SecretRefs.

## Supported credential surface

See [SecretRef Credential Surface](/reference/secretref-credential-surface) for the fields that accept a SecretRef. Rotating credentials and OAuth refresh tokens are not supported.

## Required behavior and precedence

- A field without a ref works as before.
- A field with a ref must resolve while its feature is in use.
- If a field has both plaintext and a ref, the ref wins.
- `__OPENCLAW_REDACTED__` is reserved for redacted config output. Submitting it as a value is rejected.

| Code                              | Where           | Meaning                                                                              |
| --------------------------------- | --------------- | ------------------------------------------------------------------------------------ |
| `SECRETS_REF_OVERRIDES_PLAINTEXT` | Runtime warning | A ref replaced a plaintext value.                                                    |
| `REF_SHADOWED`                    | Audit finding   | An auth-profile credential takes priority over an `openclaw.json` ref.               |
| `STORE_PLAINTEXT_RESIDUE`         | Audit finding   | A stored name still has the same plaintext value in config.                          |
| `PLACEHOLDER_VALUE`               | Audit error     | A credential or store entry contains a redaction placeholder. Counted as unresolved. |

Google Chat `serviceAccount` accepts inline JSON or a SecretRef. `openclaw doctor --fix` moves the retired `serviceAccountRef` into it when it is unset.

## Activation triggers

OpenClaw reads secrets:

- at Gateway startup
- on config reload
- on `openclaw secrets reload` (RPC `secrets.reload`)
- before saving `config.set`, `config.apply`, or `config.patch`

If you rotate a value without changing its SecretRef, run `openclaw secrets reload`. Saving an unrelated setting may leave the old value in use.

If credentials keep changing during a refresh, OpenClaw stops after three attempts and keeps the active snapshot. Deferred agent startup retries automatically with backoff. If its retries are exhausted, wait for the credential changes to settle and restart the Gateway; database repair is not needed. For other operations, retry once those changes settle.

When a ref cannot resolve:

- **Gateway auth, invalid values, and policy violations** stop startup, or reject the reload or config write.
- **Other owners**, such as a model provider or channel account, become unavailable while the rest of the Gateway works. Requests that need them fail with `SECRET_SURFACE_UNAVAILABLE`. OpenClaw does not fall back to environment or auth-profile credentials.
- **On reload**, an owner whose refs and settings did not change keeps its last working value.
- **Config writes** accept the ref and return a `degradedSecretOwners` report.

A redaction placeholder used as a credential makes its owner unavailable. In Gateway auth it stops startup. Doctor can repair a store-backed Gateway token. Replace other secrets at their source.

## Degraded and recovered signals

| Code                         | Meaning                                                                    |
| ---------------------------- | -------------------------------------------------------------------------- |
| `SECRETS_RELOADER_DEGRADED`  | A reload failed after a healthy state. Sent once.                          |
| `SECRETS_RELOADER_RECOVERED` | The next successful reload. Sent once.                                     |
| `SECRETS_DEGRADED`           | One affected owner, with its state, a redacted reason, and recovery steps. |
| `SECRETS_PROVIDER_DEGRADED`  | A secret provider is down. Lists every affected owner.                     |

A `stale` owner keeps its last working value. A `cold` owner has none and is unavailable. Warnings never include secret values or SecretRef ids.

To recover:

1. Run `openclaw doctor` to list affected owners and config paths. If the Gateway did not start, run `openclaw secrets audit`, which works without it.
2. Restore the secret. For an env ref, restore the variable in the Gateway service's environment and restart.
3. For other refs, run `openclaw secrets reload`.

`auth profile migration required` means old auth-profile files need importing. Run `openclaw doctor --fix`; a secrets reload does not migrate them.

Channel status shows an affected account as configured but unavailable. `/healthz` still reports the Gateway as live, and `/readyz` may report the channel as failing.

## Command-path resolution

<a id="strict-command-paths" />
<a id="read-only-command-paths" />

CLI commands read secrets from the running Gateway through the `secrets.resolve` RPC.

- **Strict commands** fail when a required SecretRef is unavailable. Examples: `openclaw memory` with remote memory, and `openclaw qr --remote`.
- **Read-only commands** continue and report that the ref is configured but unavailable. They try a local lookup when the Gateway is down. Examples: `openclaw status`, `openclaw channels status`, `openclaw channels resolve`, `openclaw security audit`, and read-only doctor checks.

An unavailable provider does not block agent turns that use another provider.

## Audit and configure workflow

<Steps>
  <Step title="Audit current state">
    ```bash
    openclaw secrets audit --check
    ```
  </Step>
  <Step title="Configure and apply SecretRefs">
    ```bash
    openclaw secrets configure --apply
    ```

    If you save a plan instead, apply it with `openclaw secrets apply --from <plan-path>`.

  </Step>
  <Step title="Re-audit">
    ```bash
    openclaw secrets audit --check
    ```
  </Step>
</Steps>

The migration is complete only when the re-audit is clean. Until then, agents may still read plaintext values on disk.

<AccordionGroup>
  <Accordion title="secrets audit">
    Reports:

    - Plaintext values in `openclaw.json`, auth profiles, `.env`, and generated `agents/*/agent/models.json`. Sensitive header names in `models.json` are matched by common patterns such as `authorization`, `x-api-key`, and `token`.
    - Unresolved refs, and `models.json` files that are unreadable, symlinked, or over 5 MiB (`REF_UNRESOLVED`).
    - Auth profiles that take priority over config refs.
    - Plaintext config values that match a stored secret.
    - `singleValue` secret files that other users can read (`SECRET_FILE_READABLE`), with the command to restrict them.

    Audit skips exec SecretRefs so it does not run their commands. Add `--allow-exec` to check them.

  </Accordion>
  <Accordion title="secrets configure">
    An interactive helper. It sets up `secrets.providers`, lets you choose fields in `openclaw.json` and one agent's auth profiles, checks that the refs resolve, and can apply the result.

    | Flag                    | Effect                                                               |
    | ----------------------- | -------------------------------------------------------------------- |
    | `--apply`               | Apply after the checks.                                              |
    | `--providers-only`      | Configure providers only.                                            |
    | `--skip-provider-setup` | Skip provider setup and map credentials.                             |
    | `--agent <id>`          | Use this agent's auth profiles.                                      |
    | `--allow-exec`          | Run exec providers during checks. Also required to apply exec refs.  |

    Applying removes the matching static credentials from auth profiles and `.env` files. It does not touch the retired `auth.json`; run `openclaw doctor --fix` to migrate it.

  </Accordion>
  <Accordion title="secrets apply">
    ```bash
    openclaw secrets apply --from /tmp/openclaw-secrets-plan.json
    openclaw secrets apply --from /tmp/openclaw-secrets-plan.json --allow-exec
    openclaw secrets apply --from /tmp/openclaw-secrets-plan.json --dry-run
    openclaw secrets apply --from /tmp/openclaw-secrets-plan.json --dry-run --allow-exec
    ```

    A plan with exec refs or providers needs `--allow-exec` to apply. Without it, a dry run skips the exec checks. See [Secrets Apply Plan Contract](/gateway/secrets-plan-contract) for plan rules.

  </Accordion>
</AccordionGroup>

<a id="legacy-auth-compatibility-notes" />

## One-way safety policy

<Warning>
Applying a plan makes no config backup. OpenClaw lists existing `.bak` and `.last-good` copies that still contain the keys being moved, and leaves them unchanged. Restoring one can bring an old key back into use. Rotate the affected keys with your provider and update the referenced secrets.
</Warning>

OpenClaw checks that every ref resolves before it writes. If a write fails, it tries to restore the original files.

## Control UI

Open **Settings → Secrets** to list, add, edit, bulk-import, or delete stored entries. Only admins can manage secrets. A deleted value cannot be recovered.

- **Protected secret** values are write-only. SecretRefs and the [secret egress proxy](/gateway/secrets/secret-store-and-egress#secret-egress-proxy) can use them.
- **Agent-readable environment** values are passed to agent commands as plaintext. The agent can print, send, or save them.
- **Bulk add** accepts dotenv `NAME=VALUE` lines, including quoted multiline values. Names that look like API keys default to protected.

This page manages values only. To use one, set a `store` SecretRef on a supported field in its settings form or in the raw editor.
