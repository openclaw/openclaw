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

Git history is on whenever the `git` executable is installed and `writesEnabled`
is `true`. The first save creates `<store>/vault/.git`, or reuses a repository at
exactly that path. An enclosing repository is never used.

Knowledge never fetches, pulls, or pushes, and needs no credentials or network
access.

## Publication and checkpoints

Each save writes its records first, then commits them. A failed Git step never
undoes a save. Receipts report `git.state` as `committed` (with `git.commit`),
`pending`, or `unavailable`.

**Activity & issues** in the Knowledge page shows these states with a retry
control. `knowledge_resume` also retries a commit. If you install Git later,
waiting versions are committed in order.

Bulk claim imports need a local vault filesystem. A group may include up to 16 MiB
of non-media attachments; split a larger group and retry with the same request
IDs. One vault can hold up to 256 MiB of originals waiting for a commit. If it is
full, restore local Git and resume the pending commits before retrying.

Downgrades are unsupported. If you switch to 2026.12.7 while a bulk group is
pending, Knowledge reads and writes are blocked for that vault. Switch back and
resume with any source request ID.

## What gets committed

- Each save gets one commit with its records and evidence.
- Edits, renames, and deletions you make on disk are committed together at the
  next scan. Intermediate versions between two scans are not kept.
- Non-media originals below 100 MiB are committed. Larger originals and media are
  not.
- Your unrelated edits and staged content are left out. Knowledge never checks
  out, resets, or overwrites working files.
- Commits are labeled `agent`, `operator`, or external. These labels are not
  authenticated identities.
- Hooks, filters, and signing are not used. Your Git configuration is not
  changed.

`vault.json`, `.knowledge-history/`, and SQLite files are not committed.

## Failures and recovery

A repository problem leaves visible `pending` commits. Causes include
permissions, a lock file, a detached HEAD, a linked worktree, or an unfinished
merge or rebase. Fix the repository and retry. Knowledge never removes a stale
lock. Run only one Gateway against a vault.

Local Git is content history, not a full backup. Keep the registry,
`state.sqlite`, and the vault together. Deleting or replacing `.git` does not
restore a store.

<Warning>
The repository covers the whole vault, including every conversation partition.
Plugin access checks do not filter it. Do not share the `.git` directory as if
it were scoped.
</Warning>
