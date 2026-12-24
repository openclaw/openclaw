---
summary: "Override the recall model's thinking, fast mode, and prompt, or save recall transcripts for debugging."
read_when:
  - You need to override the sub-agent prompt or thinking level
  - You want blocking sub-agent transcripts on disk
title: "Advanced overrides and transcripts"
---

## Advanced escape hatches

These settings are not part of the [recommended setup](/concepts/active-memory/recommended-setup).
They go under `plugins.entries.active-memory.config`:

| Key              | Default | Use it to                                                                                                                                         |
| ---------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `thinking`       | `"off"` | Give the recall sub-agent more thinking. This delays every reply that uses recall.                                                                |
| `fastMode`       | inherit | Set fast mode for recall only: `true`, `false`, or `"auto"`. `"auto"` uses the recall model's `fastAutoOnSeconds` cutoff.                         |
| `promptAppend`   | unset   | Add instructions after the default prompt, for example when a memory plugin needs a specific tool order.                                          |
| `promptOverride` | unset   | Replace the default prompt. The conversation is still added after it. Use only for testing; the default prompt returns `NONE` or a short summary. |

```json5
{
  plugins: {
    entries: {
      "active-memory": {
        config: {
          fastMode: true,
          promptAppend: "Prefer stable long-term preferences over one-off events.",
        },
      },
    },
  },
}
```

If your own `promptOverride` lets the model explain a `NONE` answer, ask it to end
the reply with `[[NONE]]` alone on the last line. Without that line, the
explanation is added to the conversation as a memory.

## Transcript persistence

OpenClaw deletes each recall transcript when the run finishes. Recall
transcripts never appear in memory search.

To save them as JSONL files for debugging:

```json5
{
  plugins: {
    entries: {
      "active-memory": {
        enabled: true,
        config: {
          agents: ["main"],
          persistTranscripts: true,
          transcriptDir: "active-memory",
        },
      },
    },
  },
}
```

Files are written to:

```text
<state-dir>/plugins/active-memory/transcripts/agents/<encoded-agent>/active-memory/<blocking-memory-sub-agent-session-id>.jsonl
```

Agent IDs are URI-encoded, so `support/agent` becomes `support%2Fagent`.
`config.transcriptDir` changes the last directory name.

<Warning>
These files contain hidden prompt context and recalled memories. They build up
quickly on busy sessions, especially in `full` query mode. Turn the setting off
when you finish debugging.
</Warning>

Incognito conversations never save transcripts, even with `persistTranscripts`
on.
