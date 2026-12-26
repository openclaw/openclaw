---
summary: "List, initialize, and test configured storage locations"
title: "storage"
read_when:
  - You are connecting a disk or object store as a storage location
  - You need to check storage access or encryption keys
---

# `openclaw storage`

Manage named destinations configured under `storage.locations`. See
[Storage locations](/concepts/storage-locations) for configuration, encryption,
and provider contracts.

```bash
openclaw storage list
openclaw storage init archive
openclaw storage test archive
```

All three commands accept `--json`.

## List

`storage list` shows each configured location, its provider, and whether access and
the encryption key work. It writes nothing. JSON output includes free and total
bytes when the provider reports them.

## Initialize

`storage init <name>` prepares a new location by writing its identity and
encryption marker. Running it again checks the existing marker and never replaces
it. A wrong passphrase fails.

For a `filesystem` location, the configured absolute path must already exist.
Confirm that an external disk is mounted before you initialize it.

If a location reports a missing marker, initialize it only if it is new.
Otherwise the disk is disconnected, or the bucket or prefix is wrong:

> Storage location "r2test" (r2://bucket/prefix) has no initialization marker. If this is a new location, run `openclaw storage init r2test`; otherwise reconnect the disk or check the bucket and prefix.

## Test

`storage test <name>` writes a small `.openclaw-probe-<uuid>` object, reads it back,
checks it, and deletes it. The location must be initialized. A successful JSON
result includes `state: "ok"` and `sizeBytes`.

If the provider becomes unreachable during cleanup, reconnect it, then remove any
leftover `.openclaw-probe-*` objects.

Storage locations can contain credentials and private conversations. Use
encryption unless the destination is already protected and you deliberately
choose `encryption: "none"`.

## Related

- [CLI reference](/cli)
- [Storage locations](/concepts/storage-locations)
