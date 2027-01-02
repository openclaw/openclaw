---
summary: "Where timezones show up in OpenClaw — envelopes, tool payloads, runtime context"
read_when:
  - You want a quick mental model for timezone handling
  - You are deciding where to set or override a timezone
title: "Timezones"
---

OpenClaw gives the model a **single reference time** instead of a mix of provider-local clocks.

## Three timezone surfaces

| Surface           | What it shows                                                                                              | Default                               | Configured via                                         |
| ----------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------ |
| Message envelopes | Wraps inbound channel messages: `[Signal +1555 Sun 2026-01-18 00:19:42 PST] hello`                         | Host timezone if `userTimezone` unset | `agents.defaults.userTimezone`                         |
| Tool payloads     | Channel `readMessages`-style tools return raw provider time plus normalized `timestampMs` / `timestampUtc` | UTC fields always present             | Not configurable; preserves provider-native timestamps |
| Runtime context   | A per-turn `Temporal Context` block with the local date and time zone; exact time remains tool-backed      | Host timezone if `userTimezone` unset | `agents.defaults.userTimezone`                         |

The runtime context has the date but not the time. For the exact time, the agent calls the `session_status` tool.

## Setting the user timezone

```json5
{
  agents: {
    defaults: {
      userTimezone: "America/Chicago",
    },
  },
}
```

If `userTimezone` is unset, OpenClaw uses the host timezone. Message envelopes, queued
system events, and the prompt's local date all use the same zone. Active hours default to
this zone as well, but each automation can set its own `activeHours.timezone` (`local` or
an IANA zone); see
[Monitoring policies](/automation/cron-jobs/schedules#monitoring-policies) for the options.

The 12-hour or 24-hour clock follows the host's operating system and locale. There is no
config setting for it.

For provider examples and elapsed-time formatting, see [Date & Time](/date-time).

## Related

- [Date & Time](/date-time) - full envelope/tool/prompt behavior and examples.
- [Heartbeat](/gateway/heartbeat) - active hours use timezone for scheduling.
- [Cron Jobs](/automation/cron-jobs) - cron expressions use timezone for scheduling.
- [System prompt](/concepts/system-prompt) - the Temporal Context section that carries the user-local date and time zone into the prompt.
