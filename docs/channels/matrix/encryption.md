---
summary: "E2EE setup, device verification, cross-signing, and room-key backup"
read_when:
  - Configuring Matrix E2EE and verification
  - Recovering a Matrix device that lost cross-signing trust
  - Restoring room keys from a Matrix backup
title: "Matrix encryption and verification"
sidebarTitle: "Encryption"
---

## Encryption and verification

All `openclaw matrix` commands accept `--verbose` (full diagnostics), `--json`, and `--account <id>`.

`verify status`, `verify bootstrap`, and `verify device` work while the local Gateway runs. For other `openclaw matrix` commands, stop the local Gateway first and start it again afterward. If one of the three fails against an older Gateway, update the Gateway.

### Before you upgrade

Use the normal [`openclaw update` flow](/install/updating). It restarts the managed Gateway and updates the official npm Matrix plugin.

If several Gateway or CLI installations share the same account state, stop all of them and upgrade each one before you start any again.

<Warning>
If the old version did not save its encryption state when it stopped, keys received since its last save can be lost. The new version cannot recover or detect this.
</Warning>

### Recover a blocked account

If OpenClaw could not save encryption state, for example after a crash, it refuses to open that Matrix account again.

1. Stop **all** Gateway and CLI processes.
2. List blocked accounts:

   ```bash
   openclaw matrix doctor inspect
   ```

3. Copy the state directory somewhere safe.
4. Recover the account. Keys received after the last successful save may be lost:

   ```bash
   openclaw matrix doctor recover --account <id> --accept-snapshot-rollback
   ```

5. Finish pending migrations with `openclaw update repair` or `openclaw doctor --fix`, then start the Gateway.

`openclaw doctor --fix` alone reports a blocked account but does not unblock it. Recovery also refuses when the saved state is missing or invalid, or when the account has several blocked stores. In those cases, or if Matrix reports a corrupt crypto snapshot at startup, stop all processes and restore a valid backup.

Do not delete `.owner.poisoned` files. They also exist after a clean shutdown, so finding one does not mean the account is blocked.

### Enable encryption

```bash
openclaw matrix encryption setup
printf '%s\n' "$MATRIX_RECOVERY_KEY" | openclaw matrix encryption setup --recovery-key-stdin
```

Bootstraps secret storage and cross-signing, creates a room-key backup if needed, then prints status and next steps. Useful flags:

- `--recovery-key-stdin` reads the recovery key from stdin. `--recovery-key <key>` also works but exposes the key in process arguments.
- `--force-reset-cross-signing` discards the current cross-signing identity and creates a new one. Use it only on purpose.

For a new account, enable E2EE at creation time:

```bash
openclaw matrix account add \
  --homeserver https://matrix.example.org \
  --access-token syt_xxx \
  --enable-e2ee
```

`--encryption` is an alias for `--enable-e2ee`. Restart the Gateway after either command. If verification setup fails, the encryption setting is still saved; follow the printed next steps.

Manual config equivalent:

```json5
{
  channels: {
    matrix: {
      enabled: true,
      homeserver: "https://matrix.example.org",
      accessToken: "syt_xxx",
      encryption: true,
      dm: { policy: "pairing" },
    },
  },
}
```

### Status and trust signals

```bash
openclaw matrix verify status
openclaw matrix verify status --include-recovery-key --json
```

The second command prints your recovery key, so keep its output private. Without `--json`, the key is never printed.

`verify status` reports three independent trust signals (`--verbose` shows all of them):

- `Locally trusted`: trusted by this client only
- `Cross-signing verified`: verified through cross-signing
- `Signed by owner`: signed by your own self-signing key (diagnostic only)

`Verified by owner` is `yes` only when `Cross-signing verified` is `yes`; local trust or an owner signature alone is not enough.

`--allow-degraded-local-state` returns partial diagnostics for offline or partly configured accounts.

### Verify this device with a recovery key

Pipe the recovery key via stdin instead of passing it on the command line:

```bash
printf '%s\n' "$MATRIX_RECOVERY_KEY" | openclaw matrix verify device --recovery-key-stdin
```

The command reports three states:

- `Recovery key accepted`: Matrix accepted the key for secret storage or device trust.
- `Backup usable`: room-key backup can be loaded with the trusted recovery material.
- `Device verified by owner`: this device has full Matrix cross-signing identity trust.

It exits non-zero when full identity trust is incomplete, even if the recovery key unlocked backup material. In that case, finish self-verification from another Matrix client:

```bash
openclaw matrix verify self
```

`verify self` waits for `Cross-signing verified: yes` before exiting successfully. Use `--timeout-ms <ms>` to tune the wait.

The literal-key form `openclaw matrix verify device "<recovery-key>"` also works, but the key ends up in shell history.

### Bootstrap or repair cross-signing

```bash
openclaw matrix verify bootstrap
```

This sets up or repairs secret storage, cross-signing, this device's signature, and the room-key backup. It reuses an existing recovery key when possible. If the saved key cannot be read, it stops; fix the reported storage error and retry.

Some homeservers require a password to upload cross-signing keys. Set `channels.matrix.password` for them.

Useful flags:

- `--recovery-key-stdin` (pair with `printf '%s\n' "$MATRIX_RECOVERY_KEY" | ...`) or `--recovery-key <key>`
- `--force-reset-cross-signing` to discard the current cross-signing identity (intentional only; requires the active recovery key stored or supplied with `--recovery-key-stdin`)

### Room-key backup

```bash
openclaw matrix verify backup status
printf '%s\n' "$MATRIX_RECOVERY_KEY" | openclaw matrix verify backup restore --recovery-key-stdin
```

`backup status` shows whether a server-side backup exists and whether this device can decrypt it. `backup restore` imports backed-up room keys into the local crypto store; omit `--recovery-key-stdin` if the recovery key is already on disk.

If editing a message fails because its history is not fully decrypted, run `backup restore` and retry the edit. If the keys are unavailable, send a new message.

To replace a broken backup with a fresh baseline (accepts losing unrecoverable old history; can also recreate secret storage if the current backup secret is unloadable):

```bash
openclaw matrix verify backup reset --yes
```

Add `--rotate-recovery-key` only when the previous recovery key should intentionally stop unlocking the fresh backup baseline.

### Listing, requesting, and responding to verifications

```bash
openclaw matrix verify list
```

Lists pending verification requests for the selected account.

```bash
openclaw matrix verify request --own-user
openclaw matrix verify request --user-id @ops:example.org --device-id ABCDEF
```

Sends a verification request from this account. `--own-user` requests self-verification (accept the prompt in another Matrix client of the same user); `--user-id`/`--device-id`/`--room-id` target someone else. `--own-user` cannot combine with the other targeting flags.

To handle one request step by step, use its `<id>` from `verify list` or `verify request`:

| Command                                    | Purpose                                                             |
| ------------------------------------------ | ------------------------------------------------------------------- |
| `openclaw matrix verify accept <id>`       | Accept an inbound request                                           |
| `openclaw matrix verify start <id>`        | Start the SAS flow                                                  |
| `openclaw matrix verify sas <id>`          | Print the SAS emoji or decimals                                     |
| `openclaw matrix verify confirm-sas <id>`  | Confirm that the SAS matches what the other client shows            |
| `openclaw matrix verify mismatch-sas <id>` | Reject the SAS when the emoji or decimals do not match              |
| `openclaw matrix verify cancel <id>`       | Cancel; takes optional `--reason <text>` and `--code <matrix-code>` |

All of these accept `--user-id` and `--room-id` for a verification that runs in a direct-message room.

### Multi-account notes

Without `--account <id>`, commands use the default account. With several named accounts, set `channels.matrix.defaultAccount` or pass `--account`.

<AccordionGroup>
  <Accordion title="Startup behavior">
    With `encryption: true`, an unverified device asks another of your Matrix clients to verify it at startup, at most once every 24 hours. Change the interval with `startupVerificationCooldownHours`, or turn it off with `startupVerification: "off"`.

    Startup also tries to repair broken cross-signing. If the homeserver needs a password for that, it logs a warning and continues.

  </Accordion>

  <Accordion title="Verification notices">
    OpenClaw posts verification progress and the emoji or decimal codes in the DM with that user. The agent does not see these notices.

    Requests from your other Matrix clients are accepted automatically. For self-verification, OpenClaw confirms its side; you must still compare the emoji and confirm "They match" in your client.

  </Accordion>

  <Accordion title="Deleted or invalid Matrix device">
    If `verify status` says the current device is no longer listed on the homeserver, create a new OpenClaw Matrix device. For password login:

```bash
openclaw matrix account add \
  --account assistant \
  --homeserver https://matrix.example.org \
  --user-id '@assistant:example.org' \
  --password '<password>' \
  --device-name OpenClaw-Gateway
```

    For token auth, create a fresh access token in your Matrix client or admin UI, then update OpenClaw:

```bash
openclaw matrix account add \
  --account assistant \
  --homeserver https://matrix.example.org \
  --access-token '<token>'
```

    Replace `assistant` with the account ID from the failed command, or omit `--account` for the default account.

  </Accordion>

  <Accordion title="Device hygiene">
    Old OpenClaw-managed devices can accumulate. List and prune:

```bash
openclaw matrix devices list
openclaw matrix devices prune-stale
```

  </Accordion>

  <Accordion title="Crypto store">
    Encryption state, including the recovery key, is stored under `~/.openclaw/matrix/accounts/<account>/<homeserver>__<user>/<token-hash>/`. Include it in backups. It is reused when the access token changes.

    If OpenClaw logs `matrix: multiple populated token-hash storage roots detected`, confirm that Matrix works, then move the old folders into an `_archive/` directory. Do not delete them immediately.

    For older `crypto-idb-snapshot.json` files, see [Matrix migration](/channels/matrix-migration#retired-pre-july-state-files).

  </Accordion>
</AccordionGroup>
