---
summary: "Knowledge scheduled maintenance: zero-model claim relink, schedule configuration, and status"
read_when:
  - You want to change or disable the Knowledge maintenance schedule
  - You are checking why remembered claims are or are not linked to entity pages
  - You are running knowledge_relink on demand
title: "Knowledge maintenance"
sidebarTitle: "Maintenance"
---

Knowledge runs a daily **relink** pass. It links claims that
`knowledge_remember` saved without a subject to the one entity page they name.
Relink never calls a model, creates pages, or changes claim text. Part of the
[Knowledge plugin](/plugins/knowledge) guide.

## Relink

Relink looks at active remembered claims with no linked entities:

| Outcome                    | Rule                                                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| `linked` (tier `page`)     | The claim's `source_page` is an active entity page.                                          |
| `linked` (tier `hint`)     | The claim's `subject_hint` names exactly one entity page.                                    |
| `linked` (tier `mention`)  | The claim text names exactly one entity page by ID, title, or alias, with no competing name. |
| `ambiguous` / `no_subject` | Anything else. The claim stays unlinked.                                                     |

A link that cannot be saved counts as `failed` and is retried on the next pass.

### Run it on demand

`knowledge_relink` runs relink in the caller's partition. It needs writes
enabled.

- `dryRun: true` reports counts and up to 10 examples per outcome without
  publishing. Run it first.
- `limit` (1–500, default 100) bounds how many unlinked claims one call examines.
- Follow `nextCursor` with the same `dryRun` value until it is `null`.
- `include: "all"` (dry run only) lists every current claim with no linked page
  and no source page, whichever tool saved it. Relink links only remembered
  claims; the rest are for review.

## Schedule

The pass is on by default and runs daily at 03:30 in the Gateway host's time
zone, only while `writesEnabled` is `true`. It does not appear in OpenClaw
automations.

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

`schedule` is a five-field cron expression in the configured time zone. With an
invalid schedule or time zone, the pass does not run and **Settings →
Maintenance** shows the error.

Each pass covers every existing store and its conversation partitions. If the
Gateway was down at the scheduled time, the pass runs shortly after the next
start.

## Status

**Settings → Maintenance** in the Knowledge page shows the schedule, next run,
last run, and per-store counts. Operators with `operator.read` or higher can read
the same data when `operatorRead` is `true`:

```bash
openclaw gateway call plugins.sessionAction --params '{"pluginId":"knowledge","actionId":"maintenance_status","payload":{}}' --json
```

Each pass logs one summary line, as a warning if any store failed.

## Agent review

Claims that relink leaves unlinked are handled by **Knowledge Consolidation**, a
[scribe](/plugins/knowledge/scribes). It reviews every private claim with no
linked page and no source page, and does not cover conversation partitions. After
an administrator opens the Control UI, it runs weekly for the default agent, on
Sundays at 3:45 AM. Nightly runs cost more.
Use the Scribes tab to change the schedule or set it up for another agent.

<Note>
Automatic weekly scheduling requires OpenClaw 2026.12.18 or later. On earlier
releases, turn on **Knowledge Consolidation** from the Scribes tab; nothing is
scheduled until an administrator does.
</Note>

You can also ask an agent to run the `knowledge-claim-consolidation` skill on one
page, or on the claims about one subject since a date.

If validation rejects `maintenance.reviewJobId`, run `openclaw doctor --fix` to
remove it.
