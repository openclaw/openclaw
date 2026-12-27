---
name: github-secret-scanning-triage
description: When GitHub security shows a secret-scanning alert, triage it read-only: alert fields, commit reachability, other scanners, dismissal options.
---

# GitHub secret-scanning alert triage

Produce a factual, read-only report of a secret-scanning alert: what was found, where it really lives (history or unreachable), and which remediation paths are actually effective. Change nothing unless the owner explicitly asks for a specific action.

## 1. Read the alerts

```
gh api "repos/OWNER/REPO/secret-scanning/alerts?state=open&per_page=100"
```

The `state` parameter accepts only `open` and `resolved` (`state=all` returns HTTP 400). Query `state=resolved` separately to see whether anything was already dismissed.

Report per alert: `number`, `state`, `secret_type` / `secret_type_display_name`, `provider`, `validity` (`unknown` is normal — GitHub did not verify the key), `publicly_leaked`, `html_url`, and from `first_location_detected`: `path`, `start_line`, `commit_sha`. Note `resolution`, `resolved_at`, `resolution_comment` when set.

Never print the `secret` field or any reconstructed value, even masked; refer to "the key" and report only type and location. If you need the blob to reason about the file, read structure and sizes, not the key line's content.

## 2. Prove where the alert object stands

A reported commit is often unreachable — pushed, then orphaned by force-push or branch deletion. A full `git clone --mirror` and `git fetch --all --prune` will **not** contain it, so local `git cat-file -t <sha>` failing proves nothing about whether GitHub still holds the object. Decide through the API:

- Existence: `gh api repos/OWNER/REPO/git/commits/<sha>` (200 vs 422).
- Files and sizes: take `.tree.sha` from that response, then `gh api "repos/OWNER/REPO/git/trees/<tree>?recursive=1"` and filter by path prefix; sum `size` for the total bytes the orphaned commit carries.
- Ancestry of any ref: `gh api "repos/OWNER/REPO/compare/<alert_sha>...<ref>"` and read `status` plus `ahead_by`/`behind_by`.
  - `ahead_by=0` with `behind_by>0` (`status: behind`) means the alert commit is an ancestor of that ref — the ref is simply behind it in the other direction.
  - `status: ahead` means the ref is an ancestor of the alert commit.
  - `status: diverged`, or `behind_by=0` with `ahead_by>0`, means the alert commit is not in that ref.
- Enumerate all branches with `repos/OWNER/REPO/branches?per_page=100` and test each. For tags, read `git/ref/tags/<tag>`: if `.object.type` is `tag`, peel it through `git/tags/<sha>` before comparing, otherwise you compare against a tag object and every result looks wrong.
- Optionally corroborate with a local mirror: `git log --all --oneline -- <path>` and a per-ref `git ls-tree -r --name-only` scan. Empty local results confirm the object is in no current ref, not that it never existed.

State the conclusion as one of: still in the history of ref X → fix needs history rewrite; parent in main but commit itself orphaned → rewrite of main changes nothing; object still retrievable but unreachable → dismiss or ask GitHub Support to purge.

## 3. Other scanners, one line each

- Dependabot: `gh api repos/OWNER/REPO/dependabot/alerts?state=open` — HTTP 403 "Dependabot alerts are disabled for this repository" means the feature is off, not that alerts are zero.
- Code scanning: `.../code-scanning/alerts?state=open` — HTTP 404 "no analysis found" means no analysis is configured.

Report the distinction; do not collapse "disabled" or "not configured" into "0 open alerts".

## 4. Remediation options, only after the owner decides

Present the options with their real effect, then act only on an explicit choice:

- Dismiss with a resolution such as `not_used`/`wont_fix` plus a one-line comment, appropriate for a key that belongs to a third party (e.g. inside a vendored third-party APK) and is not the owner's to rotate.
- Ask GitHub Support to purge the unreachable object, for a secret that must disappear entirely.
- Removing the file from the working tree only helps once the commit is reachable and force-pushed out; against an orphaned commit it is cosmetic.
- Rotating a foreign/upstream key is not the owner's task; say so instead of proposing it.

Report the alert URL, the counts, and any access limitation (missing scope, disabled feature) that qualifies the conclusion.
