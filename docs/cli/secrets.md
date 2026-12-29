---
summary: "CLI reference for `openclaw secrets` (store, reload, audit, configure, apply)"
read_when:
  - Re-resolving secret refs at runtime
  - Managing team-scoped values in the shared secret store
  - Auditing plaintext residues and unresolved refs
  - Configuring SecretRefs and applying one-way scrub changes
title: "Secrets CLI"
---

# `openclaw secrets`

Store secrets, find plaintext keys, and move them to references (SecretRefs).

| Command     | Effect                                                                |
| ----------- | --------------------------------------------------------------------- |
| `audit`     | Find plaintext secrets and references that do not resolve. Read-only. |
| `configure` | Interactively replace plaintext with references.                      |
| `apply`     | Run a saved plan and remove the plaintext.                            |
| `reload`    | Make the running Gateway read all secrets again.                      |
| `store`     | Manage values in OpenClaw's own secret store.                         |

Typical order:

```bash
openclaw secrets audit --check
openclaw secrets configure --plan-out /tmp/openclaw-secrets-plan.json
openclaw secrets apply --from /tmp/openclaw-secrets-plan.json --dry-run
openclaw secrets apply --from /tmp/openclaw-secrets-plan.json
openclaw secrets audit --check
openclaw secrets reload
```

If the plan uses `exec` providers, pass `--allow-exec` to both `apply` commands. See
[Secrets Management](/gateway/secrets) for concepts and
[SecretRef Credential Surface](/reference/secretref-credential-surface) for the supported fields.

Exit codes:

| Code | Meaning                                                                 |
| ---- | ----------------------------------------------------------------------- |
| `1`  | `audit --check` found something.                                        |
| `2`  | A reference does not resolve, or `store` rejected the input or request. |
| `3`  | `store get` did not find the name.                                      |

## Shared secret store

The store belongs to the whole Gateway. Everyone who uses the Gateway shares it. You can also manage it in
**Settings → Secrets**, and agents can ask you for a credential with the [`secrets` tool](/tools/secrets).

```bash
openclaw secrets store list
openclaw secrets store set <NAME>
openclaw secrets store get <NAME>
openclaw secrets store rm <NAME>...
openclaw secrets store import [--from <file>]
```

If the Gateway is running but too old or not reachable, writes are refused. Update it or stop it. These commands
have no `--url` or `--token`. `--scope team` is the only scope.

Each entry has a kind:

| Kind     | Behavior                                                                                                                          |
| -------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `secret` | Never shown again. Not passed to commands, except as a placeholder with the [egress proxy](/gateway/secrets#secret-egress-proxy). |
| `env`    | Readable. Passed to Gateway-host agent commands that receive it.                                                                  |

A new name that ends in `_API_KEY`, `_TOKEN`, `_PASSWORD`, `_PRIVATE_KEY`, `_SECRET`, or a similar suffix becomes
`secret`. Other new names become `env`. Use `--kind secret|env` to choose or change the kind.

- Names must match `^[A-Z][A-Z0-9_]{0,127}$`.
- Values can be up to 64 KiB and must be UTF-8. A `secret` cannot be empty.
- Masked values such as `__OPENCLAW_REDACTED__` are not stored.

### Set values safely

```bash
# Pipe the value
op read 'op://Engineering/OpenAI/apiKey' | \
  openclaw secrets store set OPENAI_API_KEY --kind secret

# Read it from a file
openclaw secrets store set TLS_PRIVATE_KEY --kind secret --value-file ./client-key.pem

# Only for env values
openclaw secrets store set LOG_LEVEL --kind env --value debug
```

You can also run `store set <NAME>` and type the value at the hidden prompt. `--value` is refused for a `secret`,
because command arguments can leak into shell history. `--value-file -` reads stdin. `--dry-run` checks the input
without saving.

If the value was saved but the Gateway could not refresh, run `openclaw secrets reload`.

To use a secret with the egress proxy, list the exact hosts it can be sent to. This does not change the value:

```bash
openclaw secrets store set SERVICE_TOKEN \
  --allow-host api.example.com \
  --allow-host uploads.example.com
openclaw secrets store set SERVICE_TOKEN --clear-allowed-hosts
```

Schemes, paths, ports, and wildcards are rejected.

### Choose which commands get an entry

A new entry is injected `on-request`: a command gets it only when its exec call names it in `secrets`. Set `always` to give it to every Gateway-host command. Changing the setting does not change the value: for an existing entry, a value piped on stdin is not read unless you also pass `--value-file -`. `store import --inject` applies the setting to everything imported. See [Choose what each command receives](/gateway/secrets/secret-store-and-egress#choose-what-each-command-receives).

```bash
openclaw secrets store set LOG_LEVEL --inject always
openclaw secrets store set SERVICE_TOKEN --inject on-request
```

### Read values

```bash
openclaw secrets store list --json
openclaw secrets store list --plain
openclaw secrets store get LOG_LEVEL
```

Secret values never appear in any output, and `store get` refuses them.

<Warning>
`env` entries reach only commands that OpenClaw itself runs on the Gateway host. Sandboxes, remote nodes, the
Codex shell, and ACP agents such as Claude Code do not get them. In Codex, use `gateway_exec`.
</Warning>

### Remove values

```bash
openclaw secrets store rm OLD_TOKEN
openclaw secrets store rm OLD_TOKEN LEGACY_PASSWORD --yes
openclaw secrets store rm OLD_TOKEN --dry-run
```

`--yes` skips the confirmation. Removed values are purged after 30 days.

### Import dotenv files

```bash
openclaw secrets store import --from .env --dry-run
openclaw secrets store import --from .env --yes
op read 'op://Engineering/service-account/dotenv' | openclaw secrets store import --yes
```

Quoted and multiline values work. Existing entries keep their kind unless you pass `--kind`.

## Reload runtime snapshot

```bash
openclaw secrets reload
openclaw secrets reload --json
openclaw secrets reload --url ws://127.0.0.1:18789 --token <token>
```

Options: `--url <url>`, `--token <token>`, `--timeout <ms>`, `--json`. Config is not changed. API clients use
the `secrets.reload` RPC method, and the admin-scoped `secrets.store.*` methods for the store.

Some secrets can fail while the reload succeeds. Check `warningCount`: an affected integration keeps its last
value, or stays unavailable if its reference is new or changed. If the command returns an error, all previous
values stay active.

## Audit

```bash
openclaw secrets audit
openclaw secrets audit --check
openclaw secrets audit --json
openclaw secrets audit --allow-exec
```

`audit` scans config, auth profiles, generated model files, and the `.env` files in the state and config
directories. `exec` references are skipped unless you pass `--allow-exec`.

| Finding                   | Meaning                                                                                                                                     |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `PLAINTEXT_FOUND`         | A secret is stored as plaintext.                                                                                                            |
| `REF_UNRESOLVED`          | A reference does not resolve.                                                                                                               |
| `REF_SHADOWED`            | An auth profile overrides a reference in `openclaw.json`.                                                                                   |
| `STORE_PLAINTEXT_RESIDUE` | A stored value also appears as plaintext in `openclaw.json`.                                                                                |
| `PLACEHOLDER_VALUE`       | A masked placeholder was saved instead of a secret. For a Gateway token, see [token recovery](/cli/doctor/recovery#invalid-gateway-tokens). |
| `LEGACY_RESIDUE`          | An old auth store or OAuth entry remains.                                                                                                   |

JSON output:

- `status`: `clean | findings | unresolved`
- `resolution`: `refsChecked`, `skippedExecRefs`, `resolvabilityComplete`
- `summary`: `plaintextCount`, `unresolvedRefCount`, `shadowedRefCount`, `storeResidueCount`, `legacyResidueCount`

## Configure (interactive helper)

```bash
openclaw secrets configure
openclaw secrets configure --plan-out /tmp/openclaw-secrets-plan.json
openclaw secrets configure --apply --yes
openclaw secrets configure --agent ops
```

It sets up providers, lets you choose the fields to change, checks the references, and asks before it applies them.
It always needs an interactive terminal.

| Flag                    | Effect                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------ |
| `--plan-out <path>`     | Save the plan. Maximum 16 MiB.                                                       |
| `--apply`               | Apply after the check. Asks once more, because removed plaintext cannot be restored. |
| `--yes`                 | Skip that question.                                                                  |
| `--providers-only`      | Only set up `secrets.providers`. Not with `--skip-provider-setup`.                   |
| `--skip-provider-setup` | Only map credentials to existing providers.                                          |
| `--agent <id>`          | Use this agent's auth profiles.                                                      |
| `--allow-exec`          | Allow checks to run `exec` provider commands.                                        |
| `--json`                | Print the plan and check as JSON.                                                    |

`env` and `store` references need no provider entry when they use the default provider (`secrets.defaults.env` or
`secrets.defaults.store`, or else `default`). `file` and `exec` references always need one under
`secrets.providers`.

### Exec provider safety

Configure the real, absolute path of the command, not a symlink. Find it with
`realpath "$(command -v vault)"`. Use `trustedDirs` to limit where commands can be. Run `openclaw config validate`
on the Gateway host to check the paths. On Windows, a path is rejected when its permissions cannot be verified.

## Apply a saved plan

```bash
openclaw secrets apply --from /tmp/openclaw-secrets-plan.json --dry-run
openclaw secrets apply --from /tmp/openclaw-secrets-plan.json
openclaw secrets apply --from /tmp/openclaw-secrets-plan.json --allow-exec
openclaw secrets apply --from /tmp/openclaw-secrets-plan.json --json
```

`apply` can change `openclaw.json`, auth profiles, and `.env` files in the state and config directories.
`--dry-run` changes nothing, and skips `exec` checks unless you pass `--allow-exec`. A plan with `exec` providers
is rejected without that flag. The plan file can be up to 16 MiB.

See [Secrets Apply Plan Contract](/gateway/secrets-plan-contract) for the plan format.

### Why no rollback backups

<Warning>
`apply` removes plaintext permanently. It makes no backup, because a backup would contain the old key.
</Warning>

Before it writes, it lists existing `.bak` and `.last-good` config files that still contain the keys. It does not
change them, and `secrets audit` does not scan them. Rotate those keys with your provider, and check your own
copies and archives.

<a id="example" />

## Related

- [CLI reference](/cli)
- [Secrets management](/gateway/secrets)
- [Vault SecretRefs](/plugins/vault)
- [1Password plugin](/plugins/onepassword)
