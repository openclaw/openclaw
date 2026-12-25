---
summary: "Pause or resume active memory for one chat or globally, and see what it added to a reply."
read_when:
  - You want to pause active memory for one conversation
  - You want to see what active memory injected
title: "Session controls"
---

## Session toggle

Check, pause, or resume active memory in the current chat:

```text
/active-memory status
/active-memory off
/active-memory on
```

This changes only the current session, not your config.

To change it for all sessions, add `--global`. This requires owner or
`operator.admin`:

```text
/active-memory status --global
/active-memory off --global
/active-memory on --global
```

The global form writes `plugins.entries.active-memory.config.enabled`. The
plugin stays loaded, so you can use the command to turn it back on.

## How to see it

Recalled memory is added as hidden context, so you do not see it in the reply.
To show what happened, turn on one or both:

```text
/verbose on
/trace on
```

OpenClaw then sends extra lines after the reply:

```text
...normal assistant reply...

🧩 Active Memory: status=ok elapsed=842ms query=recent summary=34 chars
🔎 Active Memory Debug: Lemon pepper wings with blue cheese.
```

`/verbose on` adds the status line. `/trace on` adds the debug summary. No status
line means recall did not report a result; it does not mean recall succeeded.

`/trace raw` shows the hidden text itself, inside the `Model Input (User Role)`
block:

```text
Context:
<active_memory_plugin>
...
</active_memory_plugin>
```

To keep the recall transcripts, see
[Transcript persistence](/concepts/active-memory/advanced-options#transcript-persistence).
