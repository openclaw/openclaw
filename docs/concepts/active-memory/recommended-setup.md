---
summary: "A starting active memory configuration, and extra time for the first recall after a restart."
read_when:
  - You want a starting configuration to tune from
  - Your first recall after a gateway restart times out
title: "Recommended setup"
---

## Recommended setup

Start with this:

```json5
{
  plugins: {
    entries: {
      "active-memory": {
        enabled: true,
        config: {
          agents: ["main"],
          mode: "escalate",
          queryMode: "recent",
          promptStyle: "balanced",
          timeoutMs: 15000,
          maxSummaryChars: 220,
          logging: true,
        },
      },
    },
  },
}
```

While tuning, send `/verbose on` for a status line and `/trace on` for a debug
summary. Both arrive after the main reply. Then adjust the
[query mode](/concepts/active-memory/tuning#query-modes). Use `mode: "always"`
only if every eligible reply is worth the extra delay.

### Cold-start grace

After a Gateway restart, loading the model and the memory index can use up
`timeoutMs`, so the first recall returns empty. `setupGraceTimeoutMs` adds time
for that. It defaults to `0`:

```json5
{
  plugins: {
    entries: {
      "active-memory": {
        config: {
          timeoutMs: 15000,
          setupGraceTimeoutMs: 30000,
        },
      },
    },
  },
}
```

Recall defaults to 15 seconds, or 45 seconds for a CLI backend. An explicit
`timeoutMs` or `plugin.active-memory.recall` setting skips the CLI check used to
choose that default. The plugin setting wins if you set both.

When needed, CLI and sign-in checks count toward the overall wait. Session
preflight starts afterward and defaults to 1,500 ms. Neither phase uses the
recall budget. To cap all phases together, including cold-start grace, set
`plugin.active-memory.before-prompt-hook` in [operation timeouts](/gateway/configuration-reference#operation-timeouts).
A shorter limit can leave the first reply without recalled context.

If you set `timeoutMs` on v2026.4.x, use `setupGraceTimeoutMs: 30000` to keep the
total time you had there.
