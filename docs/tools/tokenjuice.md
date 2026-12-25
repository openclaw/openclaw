---
summary: "Compact noisy exec and bash tool results with the optional Tokenjuice plugin"
title: "Tokenjuice"
read_when:
  - You want shorter `exec` or `bash` tool results in OpenClaw
  - You want to install or enable the Tokenjuice plugin
  - You need to understand what tokenjuice changes and what it leaves raw
---

`tokenjuice` is an optional plugin that shortens noisy `exec` and `bash` results
before the model sees them. It does not change the command, rerun it, or change its
exit code.

It works in OpenClaw's own runs and for OpenClaw tools in the Codex harness. Codex's
native shell results are not shortened.

## Enable the plugin

```bash
openclaw plugins install @openclaw/tokenjuice
openclaw plugins enable tokenjuice
```

Or set it in the config file:

```json5
{
  plugins: {
    entries: {
      tokenjuice: {
        enabled: true,
      },
    },
  },
}
```

## What tokenjuice changes

These results stay unchanged:

- Exact file reads
- Mixed command sequences that are not safe to shorten
- Timeouts, and output that was already saved to a file
- Oversized or whitespace-heavy output
- Any result Tokenjuice fails to shorten, for example because of a malformed local rule file

[Code Mode](/tools/code-mode) scripts receive the shortened shell results. The
script's own result is not shortened.

## Verify it is working

Ask your agent to run a noisy command such as `git status` with OpenClaw's `exec`
tool. The result should be shorter than the raw output. Short output can stay
unchanged.

Smaller tool results do not always mean lower cost, because the agent may make extra
requests to recover detail. To judge the effect, compare the token usage of the same
complete task with and without the plugin.

## Disable the plugin

```bash
openclaw plugins disable tokenjuice
```

## Related

- [Exec tool](/tools/exec)
- [Thinking levels](/tools/thinking)
- [Context engine](/concepts/context-engine)
