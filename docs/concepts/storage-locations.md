---
summary: "Named storage destinations, explicit initialization, encryption, and provider configuration"
title: "Storage locations"
read_when:
  - Configuring an external disk or another storage destination
  - Choosing storage encryption and initializing a location
  - Diagnosing unavailable storage or a wrong encryption key
---

# Storage locations

A storage location is a named destination for OpenClaw files such as backups, with
its own encryption setting. Adding one does not schedule a backup or move existing
data.

The built-in `filesystem` provider uses an existing directory, including an external
disk or a mounted network filesystem. Plugins add other providers. Using a bundled
provider in config enables its plugin, unless you disabled that plugin.

For Cloudflare R2 object storage, follow the
[Cloudflare plugin setup](/plugins/cloudflare) to create a bucket, configure
SecretRefs, and initialize an `r2` location.

## Configure and initialize a directory

Mount the intended disk and create the destination directory on it before
initializing storage. OpenClaw never creates the configured root directory. Use
an absolute path as seen by the process running the CLI or Gateway.

Set `OPENCLAW_STORAGE_PASSPHRASE` in that process's environment and keep a recoverable
copy of its value in your secret manager. Add a location to your config:

```json5
{
  storage: {
    locations: {
      archive: {
        provider: "filesystem",
        settings: { path: "/mnt/archive/openclaw" },
        encryption: {
          passphrase: {
            source: "env",
            provider: "default",
            id: "OPENCLAW_STORAGE_PASSPHRASE",
          },
        },
      },
    },
  },
}
```

Initialize the destination explicitly, then verify a write/read/delete cycle:

```bash
openclaw storage init archive
openclaw storage test archive
openclaw storage list --json
```

Initialization writes `openclaw-storage.json` at the location root. Running `init`
again with the same encryption settings and passphrase is safe. Only `init` creates
this file, so an unmounted disk does not silently become storage on the system disk.

## Configuration reference

Storage is optional; omitting `storage` or `storage.locations` defines no locations.
Each key under `storage.locations` is a name matching
`[a-z0-9][a-z0-9-]{0,62}`: 1–63 lowercase letters, digits, or hyphens, starting with
a letter or digit.

| Key                                              | Required                   | Meaning                                                                                    |
| ------------------------------------------------ | -------------------------- | ------------------------------------------------------------------------------------------ |
| `storage.locations.<name>.provider`              | Yes                        | Nonempty provider id; `filesystem` is built in.                                            |
| `storage.locations.<name>.settings`              | Yes                        | Provider-owned JSON object, validated before opening a backend.                            |
| `storage.locations.<name>.encryption`            | Yes                        | `{ passphrase: SecretInput }` or the explicit string `"none"`.                             |
| `storage.locations.<name>.encryption.passphrase` | When encryption is enabled | Passphrase string or [SecretRef](/gateway/secrets/secretref-contract); prefer a reference. |

The filesystem provider accepts `settings: { path: "/absolute/existing/directory" }`.
It refuses a missing root and never overwrites an existing object key. Its check
reports free and total filesystem space when available.

Provider settings must be finite, bounded JSON: at most 32 nesting levels, 4,096
values, 512 keys per object, string lengths of 65,536, and 256 KiB when serialized.
Secret-bearing settings, including `accessKeyId`, `secretAccessKey`, and nested
credentials, must use valid SecretRefs. Provider-specific validation can impose
additional constraints.

## Choose encryption deliberately

With a passphrase, OpenClaw encrypts files before the provider receives them, using
AES-256-GCM with a key derived by scrypt. A wrong passphrase gives `wrong-key` and no
access. Changing the passphrase does not re-encrypt existing data.

Keep both the passphrase and the location marker. Losing either can make encrypted
objects unreadable. The storage provider can still see object names and the marker.

Set `encryption: "none"` only as an explicit operator choice, such as a destination
already protected by disk encryption. **Backups can contain credentials.** Without
storage encryption, anyone who can read the destination can read the stored bytes.

## Share a location across installations

Backups use `backups/<namespace>/` within a location. The namespace defaults to
the sanitized hostname; use `--namespace <name>` to choose a stable, distinct
name for each installation sharing the destination.

The first upload claims the namespace for that installation. A backup from a different
installation is refused and recorded as a failed attempt, so two hosts with the same
name do not delete each other's backups.

To take over a namespace, for example after a move to new hardware, pass
`--claim-namespace` to `backup create --to <location>`. `backup enable --to` also
accepts the flag. Its scheduled runs can then replace another installation's claim, so
use a separate namespace when both installations keep running.

`backup list`, `backup verify`, and `backup restore` with `--from <location>` never
change the claim. `backup list` without `--namespace` also shows the available
namespaces and their hosts.

A restored installation keeps its identity and continues its namespace. A cloned copy
has the same identity, so give it its own `--namespace` if both run at the same time.

See [Backups](/install/backups#copy-backups-offsite) and the
[Backup CLI](/cli/backup#recorded-runs-and-freshness).

## Diagnose a location

`openclaw storage list` checks configured locations. `openclaw storage test <name>`
also writes, reads, and deletes a temporary `.openclaw-probe-<uuid>` file there. Every storage command supports `--json`; see the
[CLI reference](/cli/storage).

| State           | Next step                                                                                                                               |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `ok`            | The marker and encryption identity are valid, and the backend check succeeded.                                                          |
| `unavailable`   | Reconnect the disk or restore access to the configured destination. Check that the CLI and Gateway see the same path and credentials.   |
| `uninitialized` | Confirm this is the intended new destination, then run `openclaw storage init <name>`. Never initialize an unexpected empty mountpoint. |
| `wrong-key`     | Restore the original passphrase or correct the SecretRef. Do not replace the marker to hide the mismatch.                               |
| `error`         | Read the returned message and correct provider settings, permissions, or the reported backend failure.                                  |

Gateway clients can list locations with `storage.locations.list` and check one with
`storage.locations.probe { name }`. Both require operator read scope. Only the CLI can
initialize a location.

## Related

- [Backups](/install/backups)
- [Storage CLI](/cli/storage)
- [Configuration reference](/gateway/configuration-reference)
- [Secrets](/gateway/secrets)
