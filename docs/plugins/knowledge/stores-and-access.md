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

Every agent has an effective knowledge store: its own isolated store by default,
or a named shared store assigned in configuration.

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

- `stores` sets each agent's store. An agent in no named store uses its own
  isolated store.
- An agent listed in two named stores is unavailable until the duplicate is
  removed. Knowledge never resolves it by first match.
- A named store with an empty `agents` list remains in the inventory.
- Removing a named entry does not delete its storage. The store stays listed as
  unassigned and can be joined again.
- Agents removed from the host lose access; their stores are not deleted.
- Membership edits under `plugins.entries.knowledge.config.stores` apply
  without a plugin reload.
- Stores are created on an agent's first authorized use. Settings discovery,
  operator inspection, and status polling never create one.
- A store that existed and then lost its directory, manifest, or database is
  reported unavailable. It is never re-created empty.

### Manage stores from the Control UI

**Settings → Stores & sharing** in the Knowledge page lists each agent, its
store, and every known store including unused isolated stores and unassigned
named stores. Changes there require `operator.admin` and edit the `stores`
configuration:

- **Share this store** names the agent's existing isolated store and adds other
  agents. The store is renamed, not copied. Agents already in another named
  store switch to it.
- **Use shared store** moves an agent to an existing named store. Nothing from
  the agent's current store is moved or merged.
- **Use own store** returns an agent to its previous isolated store, or to a new
  empty one that is created on first use. Nothing from the shared store is copied
  or removed.

When an agent shares its isolated store, that store becomes the named store. If
that agent later chooses its own store, it gets a new empty store.

## Conversation access

By default, a group or channel conversation reads and saves only its own
conversation partition. An owner can grant one conversation access to its
agent's private partition from **Settings → Stores & sharing → Conversation
access** (requires `operator.admin`, and the agent within the operator's role):

- **Can read** reads the private partition and cannot save. Saves fail with an
  error, and save guidance is left out of the conversation's prompt.
- **Can read and save** reads and saves the private partition, like an
  owner-direct turn.

Grants are keyed by conversation session key:

- Thread, topic, and other sessions whose key extends a granted key with `:`
  inherit its grant. The most specific grant wins. Spawned children already
  share their root conversation's audience.
- Read grants also include the
  [Knowledge index](/plugins/knowledge/memory-provider#knowledge-index) and
  automatic recall candidates.
- Read-and-save grants also allow approving automatic recall with
  `knowledge_recall`.
- There is no save-only grant, because save results would reveal existing
  private records.
- Grants are kept in `registry.sqlite`, not configuration, and apply
  immediately. A revoked or narrowed grant fails in-flight work and returns the
  conversation to its own partition.
- An existing grant shows the conversation name when available and always its
  session key. If the session list is incomplete, a grant may show only its
  key. When the complete list has no match, the grant is marked **No known
  conversation**.

Removing access stops future reads and saves. It cannot remove what the
conversation already retrieved.

## Storage layout

Knowledge keeps all state under the Gateway state directory (`~/.openclaw` by
default, or `$OPENCLAW_STATE_DIR`):

```text
<state dir>/knowledge/
  registry.sqlite             # store identities, bindings, assignment journal, conversation grants, maintenance schedule
  registry.id                 # sentinel: a missing or emptied registry needs recovery
  stores/<vaultId>/
    state.sqlite              # journal, history, search index, Git queue, Recent projection, scribe progress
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

Configuration sets membership; the registry holds store identities and paths.
A store created outside `stores/` by an earlier release keeps its location.

`vault.json` is a strict JSON object owned by the store:

```json
{
  "format": "knowledge-vault-v2",
  "vaultId": "11111111-1111-4111-8111-111111111111",
  "generation": 0,
  "publicationId": "22222222-2222-4222-8222-222222222222"
}
```

The manifest is bound to the store's `state.sqlite`. Identity mismatches and an
older vault paired with a newer database fail closed.

<Warning>
There is no complete backup/restore procedure. Back up `registry.sqlite`, each
store's `state.sqlite`, and its `vault/` directory together. The database holds
receipts, history, withdrawal safeguards, and session activity that cannot be
rebuilt from Markdown or Git.
</Warning>

## Partitions

Each store has a private partition and one partition per conversation. There are no cross-partition links or artifact reads. The shipped ontology applies in every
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

Records with missing, invalid, or mismatched scope are withheld and never
relabeled. History records which agent wrote each revision, so a shared store
keeps each revision's author.

## Caller authority

| Caller                                             | Required trusted evidence                                                                                                                                           | Scope                                                                                         |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Control UI or operator RPC                         | Authenticated connection, host `operator.read` (or write/admin), `operatorRead: true`, the agent within the caller's role, and `operator.admin` on a shared Gateway | Private partition of the default agent's store, or of an agent selected in the Knowledge page |
| Operator changing assignments or grants            | `operator.admin`, and the grant's agent within the caller's role                                                                                                    | Store membership and conversation grants only; never knowledge edits                          |
| Agent, owner-private audience                      | Host-minted `owner-private` memory audience and current invocation guard                                                                                            | Private partition of that agent's store                                                       |
| Agent, conversation audience                       | Host-minted `conversation` memory audience with its session key and UUID, and invocation guard                                                                      | That session's conversation partition in the agent's store                                    |
| Agent, conversation audience with an owner grant   | The conversation audience above, and an owner grant covering its session key                                                                                        | Private partition of the agent's store for the granted reads or saves; otherwise as above     |
| Spawned child                                      | Root audience validated and delegated by the host                                                                                                                   | Same partition as the originating root                                                        |
| Missing or stale audience, sandboxed provider call | Insufficient authority                                                                                                                                              | Denied                                                                                        |

Operator browsing reads an agent's private partition. A named operator role
limits it to the role's agents. When several people share the Gateway, it also
requires `operator.admin`, the same owner status that gives session turns the
owner-private audience.

Agent writes use the same scope mapping as reads, except that a read-only grant
refuses them. Operator
read access cannot save. Cross-conversation recall, background host access, and operator browsing
of conversation partitions are not exposed.

## Runtime

Each physical store has one runtime, shared by every agent using it. Vault
scans, evidence checks, SQLite, and Git run off the Gateway main thread. The
private partition is watched for external edits; conversation partitions are
not. Pending or conflicted publications block ordinary reads rather than
serving a partial catalog.

If Knowledge reports that the vault root identity changed, pause retries and
ask the store owner to review recovery. An accepted write belongs to the
original vault directory; repeating the request cannot move it to another one.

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

Original source files are hash-verified with streaming reads; see
[Evidence files](/plugins/knowledge/evidence). An incomplete scan fails instead
of returning a partial or empty result. File access rejects symlinks and
hardlinks.
