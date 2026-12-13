# Duplicate-group curation

## Step 5: Reuse Or Create One prtags Group

Search before creating:

```bash
prtags search text -R openclaw/openclaw "<problem phrase>" --types group --limit 10
prtags search similar -R openclaw/openclaw "<problem summary>" --types group --limit 10
prtags group list -R openclaw/openclaw
```

Inspect likely groups:

```bash
prtags group get <group-id>
prtags group get <group-id> --include-metadata
```

Reuse only a coherent group with related members, matching problem, implementation path and maintainer intent. Never widen based on archive proximity. If none fits and membership is clear, create one:

```bash
prtags group create -R openclaw/openclaw \
  --kind mixed \
  --title "<problem-centered title>" \
  --description "<same intent, subsystem, and duplicate-resolution path>" \
  --status open
```

Check [exclusive membership](../SKILL.md#one-group-rule) before attaching the target and known duplicates:

```bash
prtags group add-pr <group-id> <pr-number>
prtags group add-issue <group-id> <issue-number>
```

## Step 6: Ensure The Annotation Fields Exist

Use `field ensure` so the skill is idempotent.

Recommended target-level fields:

```bash
prtags field ensure -R openclaw/openclaw --name duplicate_status --scope pull_request --type enum --enum-values not_duplicate,candidate,confirmed --filterable
prtags field ensure -R openclaw/openclaw --name duplicate_status --scope issue --type enum --enum-values not_duplicate,candidate,confirmed --filterable
prtags field ensure -R openclaw/openclaw --name duplicate_confidence --scope pull_request --type enum --enum-values low,medium,high --filterable
prtags field ensure -R openclaw/openclaw --name duplicate_confidence --scope issue --type enum --enum-values low,medium,high --filterable
prtags field ensure -R openclaw/openclaw --name duplicate_rationale --scope pull_request --type text --searchable
prtags field ensure -R openclaw/openclaw --name duplicate_rationale --scope issue --type text --searchable
```

Recommended group-level fields:

```bash
prtags field ensure -R openclaw/openclaw --name duplicate_confidence --scope group --type enum --enum-values low,medium,high --filterable
prtags field ensure -R openclaw/openclaw --name duplicate_rationale --scope group --type text --searchable
prtags field ensure -R openclaw/openclaw --name cluster_summary --scope group --type text --searchable
```

## Step 7: Save The Maintainer Judgment In prtags

For a PR:

```bash
prtags annotation pr set -R openclaw/openclaw <pr-number> \
  duplicate_status=confirmed \
  duplicate_confidence=high \
  duplicate_rationale="<same problem, same fix direction, overlapping files and comments>"
```

For an issue:

```bash
prtags annotation issue set -R openclaw/openclaw <issue-number> \
  duplicate_status=confirmed \
  duplicate_confidence=high \
  duplicate_rationale="<same user-visible problem and same intended fix path>"
```

For the group:

```bash
prtags annotation group set <group-id> \
  duplicate_confidence=high \
  cluster_summary="<one-sentence problem summary>" \
  duplicate_rationale="<why these items belong in one duplicate cluster>"
```

When the evidence is incomplete, set `duplicate_status=candidate` and lower the confidence.

If the mirror cannot resolve a target, stop. Keep saved group state, report the missing object and defer its annotation until the mirror catches up. Never force another write path.

## Step 8: Let prtags Sync The Group Comment

Configured group writes enqueue GitHub comments automatically. Never post directly. Use manual sync only for repair or retry:

```bash
prtags group sync-comments <group-id>
```

If the maintainer needs to see which groups still need attention, use:

```bash
prtags group list-comment-sync-targets -R openclaw/openclaw
```
