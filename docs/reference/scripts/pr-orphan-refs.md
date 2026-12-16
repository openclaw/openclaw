---
summary: "Recover selected local PR refs after the native checkout is already absent"
read_when:
  - Completing a merged PR whose native checkout disappeared before local branch cleanup
title: "Recover orphaned PR refs"
---

# Recover orphaned PR refs

If the native checkout and its Git registration are already absent but its local
refs remain, inspect their ownership and select all three current refs explicitly:

```bash
scripts/pr gc --pr 123 --orphan-refs --expected-outcome <outcome-oid> \
  --expected-ref refs/heads/pr-123=<sha> \
  --expected-ref refs/heads/pr-123-prep=<sha> \
  --expected-ref refs/heads/temp/pr-123=<sha> --dry-run
```

Use full lowercase OIDs. Inspect the dry-run, then repeat without `--dry-run`.
This selection authorizes removal of these current refs; their names and retained
ancestry do not prove historical ownership or detect recreation at the same OID.
The command requires an exact accepted version-1 `merged`, `commented`, or
`complete` receipt and the matching live merged PR. Version-2 resource retention,
uncertain outcomes, present checkouts, damaged metadata, branches held by checkout,
rebase or bisect operations, and any selected branch configuration (including
linked-worktree settings) refuse cleanup. Configured branches need
their owning workflow; this command never removes their configuration.

All selected refs must be direct commits at the selected OIDs and retained through
the receipt's physical history, without Git replacements or legacy grafts. Inherited
Git repository-location overrides are refused. One atomic transaction
removes the complete set after rechecking the receipt, operation ownership, native
absence and branch guards with the ref locks held. Already-absent selections are
verified absent in that transaction for
safe retries. Dry-run changes no refs or operation locks. The outcome and workflow
binding stay unchanged; finish delayed completion with the current outcome OID.
If the transaction outcome is uncertain, inspect all selected refs before retrying;
the command does not claim preservation after requesting commit.
This mode cannot be combined with [finalized-task selections](/reference/scripts/pr-tooling#finalized-task-closeout).
