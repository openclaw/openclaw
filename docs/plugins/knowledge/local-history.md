---
summary: "Automatic local Git history for Knowledge vaults: what is committed, failure states, and recovery boundaries"
read_when:
  - You want to inspect or understand the Git repository inside a Knowledge vault
  - A Knowledge receipt shows git state pending or unavailable
  - You are planning backups of Knowledge data
title: "Knowledge local history"
sidebarTitle: "Local history"
---

Knowledge keeps a local Git history of each store's vault. Part of the
[Knowledge plugin](/plugins/knowledge) guide.

## Policy

Git is used whenever the `git` executable is installed and `writesEnabled` is
`true`. There is no separate opt-in. The first content checkpoint initializes
`<store>/vault/.git` if it is missing, or reuses an existing repository at exactly
that root. An enclosing repository is never adopted.

There are no remotes, fetch, pull, push, or GitHub integration, and no
credentials or network access are needed.

## Publication and checkpoints

1. A publication validates its files and journals its intent in a short SQLite
   transaction, then installs and syncs the record and retained evidence outside
   the SQLite write lock. The accepted intent remains recoverable throughout.
   Attachments likewise retain committed chunks until their files are durable.
2. The transaction that acknowledges the publication queues the exact changed
   bytes in `state.sqlite`, after rechecking the current request and vault
   checkpoint. A retry after file installation settles that request once.
3. Knowledge commits that batch outside a SQLite write transaction, then records
   the commit and receipt together in a short transaction. Queued batches stay
   ordered; a retry after interruption reuses the checkpoint commit.

The queue is an outbox, not a second knowledge store; Markdown stays
authoritative. Because exact snapshots are queued, a Git outage followed by more
edits does not lose intermediate versions.

A failed Git step never rolls back a publication or turns it into a conflict.
Receipts report `git.state` as `committed` (with `git.commit`), `pending`, or
`unavailable`. **Activity & issues** in the Knowledge page shows these states with
a retry control. `knowledge_resume` retries a publication's checkpoint, and
ordinary authorized scans retry waiting batches. If Git is installed later, queued
versions are committed in order. There is no background retry timer.

Downgrades are unsupported. If you switch to 2026.12.7 while a bulk group is
pending, ordinary Knowledge reads and writes, including attachments, are blocked
across every partition in that physical vault. History and mutation inspection
remain available. Switch back to a version with bulk publication and resume using
any source request ID. Once a group settles, the newer reader resolves every
source’s Git status from its group. Older readers can show stale Git badges.

Bulk creation needs a local vault filesystem that supports an atomic move without
replacement. The writer checks this before accepting the group. A stopped move
leaves its staged file available for retry. Moving the file consumes it, so a
later deletion stays deleted.

Bulk claim imports use the agent’s private Knowledge. Conversation partitions
use the individual claim and batch writers. Reserving import originals only in
private Knowledge keeps their checkpoints reachable after a conversation is deleted.

A group may retain up to 16 MiB of non-media original attachments. Files with the same
SHA-256 digest count once in that group, even when cited at different paths.
The writer verifies and prepares their bytes before taking the SQLite write lock.
Split a group that exceeds this limit and retry with the same request IDs.
A single claim that exceeds the limit on its own needs smaller evidence inputs.
Grouped publication rejects oversized non-media originals even when ordinary
Git observation would skip the file.

Across all partitions, one vault can retain 4,096 pending chunks of up to 64 KiB
each (at most 256 MiB of original bytes). An empty or short original occupies
one chunk. Checkpoint acknowledgement frees its group's chunks. If the vault is
full, restore local Git and resume pending checkpoints before retrying.

## What gets committed

- Each successful publication gets one commit with exactly its records and
  evidence. A bulk claim publication puts the whole group in one commit. Each
  source receipt names its own claim and points to that shared commit. The writer
  retains the exact eligible original bytes until Git acknowledges the checkpoint,
  so moving or editing an attachment cannot stall later checkpoints.
- The first scan of a partition commits a baseline of its Markdown and YAML.
  Later scans group observed external edits, renames, and deletions into one
  checkpoint. Edits made between two scans cannot be reconstructed.
- Non-media originals below 100 MiB are committed as exact blobs. Larger
  originals and media stay outside automatic snapshots.
- Unrelated working-tree edits and staged content are not swept into a
  publication commit. Knowledge never checks out, resets, or overwrites working
  files. Updating the working index reuses the exact committed blobs, including
  when retrying an interrupted checkpoint.
- Commits name the Knowledge service as committer and label the actor (`agent`,
  `operator`, or external observation). These labels are coarse provenance, not
  authenticated identities.
- Hooks, clean/smudge filters, signing, and network commands are not used. User
  and global Git configuration are not changed.

`vault.json`, recovery files under `.knowledge-history/`, and SQLite are not
committed.

## Failures and recovery

Repository problems are not treated as missing Git. Permissions, locks, a
detached HEAD, linked worktree `.git` files, malformed repositories, or an
in-progress merge leave visible `pending` checkpoints. Fix the repository and
retry. A stale lock is never removed automatically. Finish manual merges or
rebases before automatic history can continue, and run only one Gateway against a
vault.

Local Git is content history, not a full backup. Keep the registry,
`state.sqlite`, and the vault together. Deleting or replacing `.git` is not a
restore workflow.

<Warning>
The repository covers the whole vault, including every conversation partition.
Plugin access checks do not filter it. Do not share the `.git` directory as if
it were scoped.
</Warning>
