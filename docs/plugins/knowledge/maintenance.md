---
summary: "Knowledge scheduled maintenance: zero-model claim relink, schedule configuration, and status"
read_when:
  - You want to change or disable the Knowledge maintenance schedule
  - You are checking why remembered claims are or are not linked to entity pages
  - You are running knowledge_relink on demand
title: "Knowledge maintenance"
sidebarTitle: "Maintenance"
---

Knowledge runs one small scheduled pass. Part of the
[Knowledge plugin](/plugins/knowledge) guide.

The pass does one job, **relink**: it links claims that
`knowledge_remember` saved without a subject to the one entity page they name.
Relink never calls a model, never creates pages or stores, and never changes
claim text, evidence, or lifecycle.

## Relink

A claim qualifies when it is active, valid, has no linked entities, and cites a
retained `knowledge_remember` excerpt. Claims are processed in stable ID order:

| Outcome                    | Rule                                                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| `linked` (tier `page`)     | The claim's `source_page` is an active entity page.                                          |
| `linked` (tier `hint`)     | The claim's `subject_hint` names exactly one entity page.                                    |
| `linked` (tier `mention`)  | The claim text names exactly one entity page by ID, title, or alias, with no competing name. |
| `ambiguous` / `no_subject` | Anything else. The claim stays unlinked.                                                     |

A link is an `entities` annotation with a normal receipt and history entry. An
interrupted pass replays instead of duplicating. A link that cannot publish
counts as `failed` and is retried on the next pass.

### Run it on demand

`knowledge_relink` runs relink in the caller's authorized partition. It needs
writes enabled.

- `dryRun: true` reports counts and up to 10 examples per outcome without
  publishing. Run it first.
- `limit` (1–500, default 100) bounds how many unlinked claims one call examines.
- Follow `nextCursor` with the same `dryRun` value until it is `null`.
- `include: "all"` (dry run only) lists every current claim with no linked page
  and no source page, whichever tool saved it. Relink links only remembered
  claims; the rest are for review.

## Schedule

The pass is on by default and runs daily at 03:30 in the Gateway host's time
zone. It uses the plugin service scheduler, so it does not appear in OpenClaw
automations. It runs only while `writesEnabled` is `true`.

```json5
{
  plugins: {
    entries: {
      knowledge: {
        config: {
          maintenance: {
            enabled: true,
            schedule: "30 3 * * *",
            timezone: "America/Los_Angeles",
          },
        },
      },
    },
  },
}
```

`schedule` is a five-field cron expression (minute, hour, day, month, weekday).
Schedules use local time in the configured zone; a time skipped by a
daylight-saving jump is skipped. An invalid schedule or time zone does not disable the plugin: the pass is not
scheduled, a warning is logged, and **Settings → Maintenance** shows the error.

Each pass visits every existing store and its conversation partitions. Stores
that do not exist yet are never created, and one failing store does not stop
the others. If a slot passes while the Gateway is down, the pass catches up 60
seconds after the next start (with the `lean` resource profile, 60 seconds after
Knowledge's first use; see
[Lean resource policy](/plugins/knowledge#lean-resource-policy)).

## Status

**Settings → Maintenance** in the Knowledge page shows the schedule, next run,
last run, and per-store counts. Operators with `operator.read` or higher can read
the same data when `operatorRead` is `true`:

```bash
openclaw gateway call plugins.sessionAction --params '{"pluginId":"knowledge","actionId":"maintenance_status","payload":{}}' --json
```

Each pass logs one summary line, as a warning if any store failed.

Relink has no model tier: a claim that cannot be resolved stays unlinked
rather than receiving a guess.

## Agent review

Maintenance never runs an agent. The claims relink leaves unlinked are handled
by **Knowledge Consolidation**, a [scribe](/plugins/knowledge/scribes) that
follows the `knowledge-claim-consolidation` skill over every private claim with
no linked page and no source page. It runs weekly (Sundays at 3:45 AM) by
default, or nightly at 3:45 AM, after the 3:30 AM maintenance pass; nightly
costs more. It reviews pages even when no claims need linking. When an
administrator connects to the Control UI, Knowledge schedules it for the
default agent; the first run waits for Sunday. Automatic scheduling needs
OpenClaw 2026.12.18-beta.1 or a later build. On 2026.12.15, turn on
**Knowledge Consolidation** from the Scribes tab. To run it sooner or set it up
for another agent, open the Scribes tab. Each run receives the
[example run message](/plugins/knowledge/scribes#example-run-message). If the
scribe's session is reset or removed, start the scribe again. It doesn't
review conversation partitions.

The retired `maintenance.reviewJobId` setting fails validation; run
`openclaw doctor --fix` to remove it.

The same skill also runs a claim consolidation review over other scopes when
you ask: the claims on one hub or oversized page, or the claims about one
subject since a date. It chooses subject pages with judgment, creates pages for
substantial missing subjects, retires exact duplicates, supersedes replaced
claims and status snapshots by their outcome, and folds durable outcomes into
page State. The default result is no change: restructuring or splitting a page
needs a reason the report names, and no citation is lost.
