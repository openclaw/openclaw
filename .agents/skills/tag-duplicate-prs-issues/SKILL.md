---
name: tag-duplicate-prs-issues
description: Use gitcrawl to search duplicate OpenClaw PRs/issues, group related work in prtags, and sync duplicate state to GitHub.
---

# Tag Duplicate PRs and Issues

Triage duplicate work, not implementation quality.

## Required Setup

Do not write duplicate groups or annotations until this setup is complete.
Read-only discovery can still proceed with `gitcrawl` and live `gh`.

### Companion Skills

Use `$gitcrawl` first for local candidate discovery.
Use the `prtags` skill from the `prtags` repo at `skills/prtags/SKILL.md` when it is available.

### Install the CLIs

When installation is actually needed, read
[the setup procedure](references/setup.md#install-the-clis) in full.

### Authenticate prtags

When authentication is actually needed, read
[the setup procedure](references/setup.md#authenticate-prtags) in full.

## Missing-Setup Rule

Check setup only when needed. At the write step, stop all writes if `prtags` is missing or unauthenticated. For a missing CLI, ask the user to run only the pinned command in [Install the CLIs](references/setup.md#install-the-clis). If `prtags auth status` shows no login, ask them to run:

```bash
prtags auth login
```

Resume only after the missing tool or login state has been fixed.

## Read-Path Default

Verify the target and each candidate live with `gh` or `gh api` before judgment. Use `gh search` only for missing, stale, failed or unsupported Gitcrawl queries. Report why.

## Goal

Decide each target from evidence. For authorized duplicates, save one coherent group and judgment.

## Tool Roles

- `gitcrawl`: local history, search, neighbors and clusters.
- `gh`: current state, bodies, comments, reviews, files and linked issues.
- `prtags`: groups, confidence, rationale, summaries and automatic GitHub comment sync when configured.

## Working Rules

Require the same problem, intent and substantial overlap in implementation or investigation. Titles, keywords or files alone never suffice.

## One-Group Rule

Search before creating. Each target belongs to at most one group. Resolve conflicting membership first. Ask the maintainer if two plausible groups cannot safely be reconciled.

## What A Good Duplicate Group Represents

Name the problem, not a subsystem: `whatsapp: QR preflight timeout handling`. Describe the shared subsystem, intent and resolution path.

## Evidence Checklist

Require at least two categories beyond archive leads:

- PRs: problem, file/range overlap, fix direction, subsystem and failure mode, linked issue or symptom.
- Issues: symptom, reproduction or failure mode, fix area, linked PRs, maintainer grouping.

## Gather evidence

Follow [the discovery procedure](references/discovery.md) to read the target, find candidates in Gitcrawl, and verify current GitHub evidence.

## Step 4: Decide The Outcome

- `not_duplicate`: distinct work.
- `duplicate_confirmed`: strong enough to close or retag safely.
- `duplicate_needs_judgment`: ambiguous wording or groups, weak overlap or divergent intent. Apply [stop conditions](#stop-conditions).

## Curate the result

For `not_duplicate`, report the evidence without attaching the target to a duplicate group. Before authorized group, field, annotation, or comment-sync writes, follow [the curation procedure](references/curation.md). Group writes own automatic comment sync.

## Output Format

Return a short maintainer report with these sections:

```text
Decision: duplicate_confirmed | duplicate_needs_judgment | not_duplicate
Target: PR #<n> | Issue #<n>
Confidence: high | medium | low

Evidence:
- ...
- ...
- ...

prtags actions:
- none | reused group <group-id> | created group <group-id>
- added members: ...
- annotations written: ...
- comment sync: automatic if configured | manual repair triggered for <group-id>
```

## Stop Conditions

Escalate unclear or overlapping groups, matching wording with different goals, shared files changed for different reasons, or similar symptoms with different likely causes. Return `duplicate_needs_judgment` instead of forcing a match.
