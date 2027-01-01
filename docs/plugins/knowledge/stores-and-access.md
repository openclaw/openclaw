---
summary: "Knowledge stores, storage layout, partitions, caller authority, and catalog limits"
read_when:
  - You are sharing a Knowledge store between agents
  - You need to know which caller can read or write which Knowledge records
  - You want a group chat to use an agent's private knowledge
  - You are backing up or inspecting Knowledge storage on disk
title: "Knowledge stores and access"
sidebarTitle: "Stores and access"
---

How Knowledge stores records, who can reach them, and what bounds apply. Part of
the [Knowledge plugin](/plugins/knowledge) guide.

## Stores

Every agent has a knowledge store: its own by default, or a named shared store
you assign in configuration.

```json5
{
  plugins: {
    entries: {
      knowledge: {
        config: {
          stores: {
            personal: { label: "Personal", agents: ["main", "research"] },
          },
        },
      },
    },
  },
}
```

- An agent in no named store uses its own store.
- An agent listed in two named stores has no Knowledge until you remove the
  duplicate.
- Removing a named entry or an agent does not delete storage. A removed named
  store stays listed as unassigned and can be joined again.
- Membership changes apply without a plugin reload.
- Stores are created on an agent's first use.
- A store that lost its directory, manifest, or database is reported unavailable.
  It is never re-created empty.

### Manage stores from the Control UI

**Settings → Stores & sharing** in the Knowledge page lists each agent and every
known store. Changes there require `operator.admin` and edit the `stores`
configuration:

- **Share this store** names the agent's existing store and adds other agents.
  The store is renamed, not copied. Agents already in another named store switch
  to it.
- **Use shared store** moves an agent to an existing named store. Nothing from
  the agent's current store is moved or merged.
- **Use own store** returns an agent to its previous store, or to a new empty one
  if it had none or shared it. Nothing from the shared store is copied or
  removed.

## Conversation access

By default, a group or channel conversation reads and saves only its own
conversation partition. An owner can grant one conversation access to its
agent's private partition from **Settings → Stores & sharing → Conversation
access** (requires `operator.admin`, and the agent within the operator's role):

- **Can read** reads the private partition and cannot save. Saves fail with an
  error, and save guidance is left out of the conversation's prompt.
- **Can read and save** reads and saves the private partition, like an
  owner-direct turn.

A grant belongs to one conversation:

- Threads and topics in the conversation inherit its grant. The most specific
  grant wins.
- Read grants also include the
  [Knowledge index](/plugins/knowledge/memory-provider#knowledge-index) and
  automatic recall. Read-and-save grants also allow approving automatic recall
  with `knowledge_recall`.
- There is no save-only grant, because save results would reveal existing
  private records.
- Grants are not stored in configuration. Changes apply immediately, and work in
  progress under a revoked grant fails.
- A grant marked **No known conversation** no longer matches a session.

Removing access stops future reads and saves. It cannot remove what the
conversation already retrieved.

## Storage layout

Knowledge keeps all state under the Gateway state directory (`~/.openclaw` by
default, or `$OPENCLAW_STATE_DIR`):

```text
<state dir>/knowledge/
  registry.sqlite             # store identities, assignments, conversation grants, maintenance schedule
  registry.id                 # marks that a registry must exist
  stores/<vaultId>/
    state.sqlite              # receipts, history, search index, scribe progress
    vault/
      vault.json              # store manifest
      .git/                   # local history, created automatically in writable mode
      private/
        ontology.yaml         # optional extension of the shipped ontology
        people/, projects/, … # page records
        claims/, relationships/
        artifacts/            # retained evidence for this partition
      conversations/<sessionId>/
        …                     # same layout, scoped to one conversation
```

Do not edit `vault.json` or mix files from different backups. A vault that does
not match its database is refused.

<Warning>
There is no complete backup/restore procedure. Back up `registry.sqlite`, each
store's `state.sqlite`, and its `vault/` directory together. The database holds
receipts, history, withdrawal safeguards, and session activity that cannot be
rebuilt from Markdown or Git.
</Warning>

## Partitions

Each store has a private partition and one partition per conversation. Links and
attachments do not cross partitions. The shipped ontology applies in every
partition; private ontology extensions do not apply to conversations.

Records carry a store-owned scope that must match their partition:

```yaml
scope:
  visibility: private
```

```yaml
scope:
  visibility: conversation
  sessionId: 33333333-3333-4333-8333-333333333333
```

Records with a missing or mismatched scope are withheld. History shows which agent
wrote each revision.

## Caller authority

| Caller                                  | Requires                                                                                                                      | Reaches                                                                            |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Control UI or operator RPC              | `operator.read` or higher, `operatorRead: true`, the agent within the caller's role, and `operator.admin` on a shared Gateway | Reads the private partition of the default agent, or of an agent you select        |
| Operator changing assignments or grants | `operator.admin`, and the grant's agent within the caller's role                                                              | Store membership and conversation grants only                                      |
| Agent in an owner session               | A turn from the owner                                                                                                         | Private partition of that agent's store                                            |
| Agent in a conversation                 | A turn in that conversation                                                                                                   | That conversation's partition                                                      |
| Agent in a conversation with a grant    | An owner grant covering the conversation                                                                                      | Private partition for the granted reads or saves; otherwise the conversation's own |
| Spawned child                           | A parent turn with access                                                                                                     | Same partition as the parent                                                       |
| Sandboxed session                       | Not available                                                                                                                 | Denied                                                                             |

Operator read access cannot save. No caller can browse or recall across
conversation partitions.

<a id="runtime" />

## Recovery

If Knowledge reports that the vault root identity changed, stop retrying and ask
the store owner to review recovery.

An interrupted edit doesn't stop reads if it changes only one active record and
`vault.json`, and hasn't changed either file yet. The rest of the scope must also match
what Knowledge last recorded; if anything else changed, or if writes are turned
off, reads stay blocked. Lookups and browsing keep returning the last published
records, without the waiting edit. New saves stay blocked until the edit is
finished or recovered. Other interrupted writes stop reads too: new records, edits to inactive records, edits that add source files,
batches, corrections and partly installed files.

### Recover an interrupted edit after a device number change

If a remount changed the device number, the store owner can review **one accepted
edit** that has not started installing files. First stop all writers, including
the Gateway, and verify a backup of the store and its registry. Independently
confirm the original filesystem, subvolume and directory. Matching inode numbers
alone cannot establish continuity. Never use this procedure to move a write to a
copy or restore.

This command supports a registered store at `knowledge/stores/<vaultId>` and an
edit that changes only one existing record and `vault.json`. All cited files
must still match. For inline sources that add files, batches, stores in other
locations or partially installed edits, preserve the write for separate review.

From a matching source checkout, select the Gateway's state directory and run
the command as the store owner. It takes the Gateway's offline lock and opens
only the named vault under that state directory. Use the original request ID
and the scope reported by `knowledge_status` before the interruption: `private`
or `conversation:<sessionId>`. The stored form `conversations/<sessionId>` also
works. Supply the saved and current `device:inode` pairs. The first run checks
the journal, checkpoint and files and prints the plan's SHA-256 digest.

```sh
OPENCLAW_STATE_DIR="$state_dir" node --import tsx scripts/knowledge-recover-device.ts \
  --vault "$vault_id" --scope "$scope" --request "$request_id" \
  --from "$saved_identity" --to "$current_identity"
```

Compare the digest with the accepted plan in the backup. Repeat with
`--apply "$verified_sha256"` only after they match. This updates the pending
plan's root identity and leaves the edit unpublished. Restart the Gateway,
resume the **same request** in the original scope with `knowledge_resume`,
then verify its receipt and look up the record. If a check fails, preserve the
store and investigate before proceeding.

## Limits

| Limit                                       | Value                                      |
| ------------------------------------------- | ------------------------------------------ |
| Filesystem entries per partition scan       | 100,000 (runaway guard, not a size budget) |
| Directory depth                             | 8                                          |
| Complete record size, including frontmatter | 5,000,000 UTF-8 bytes                      |
| Ontology and manifest file size             | 64 KiB                                     |
| Frontmatter nesting                         | 20 levels                                  |
| Diagnostics per response                    | 1,000 findings, with truncation reported   |

An incomplete scan fails instead of returning a partial result. Symlinks and
hardlinks are rejected. See [Evidence files](/plugins/knowledge/evidence).
