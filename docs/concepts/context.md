---
summary: "Context: what the model sees, how it is built, and how to inspect it"
read_when:
  - You want to understand what "context" means in OpenClaw
  - You are debugging why the model "knows" something (or forgot it)
  - You want to reduce context overhead (/context, /status, /compact)
title: "Context"
---

"Context" is **everything OpenClaw sends to the model for a run**. The model's **context window** limits its size, in tokens.

<a id="what-counts-toward-the-context-window" />

These all count toward the window:

- **System prompt**: rules, tools, the skills list, time, and workspace files.
- **Conversation history**: your messages, the replies, and any compaction summary.
- **Tool calls, results, and attachments**: command output, file reads, images, and audio.
- **Provider overhead**: hidden wrappers that you do not see.

Context is not the same as [memory](/concepts/memory). Memory is stored on disk and can be loaded later. Context is what the model sees now.

## Quick start (inspect context)

| Command           | Shows                                                                                  |
| ----------------- | -------------------------------------------------------------------------------------- |
| `/status`         | How full the window is, and session settings                                           |
| `/context`        | What fills the window, plus cache hit rate and cost for the latest run and the session |
| `/context list`   | Each workspace file and rough sizes                                                    |
| `/context detail` | Sizes per file, tool, and skill, and how many messages can be compacted                |
| `/context map`    | An image of what takes up space                                                        |
| `/context json`   | The report as JSON                                                                     |
| `/context help`   | The available modes                                                                    |
| `/usage tokens`   | Adds token use to each reply                                                           |
| `/compact`        | Summarizes older history to free space                                                 |

If OpenClaw does not know a model's window size, reports show `?` (`null` in session-list JSON).

See also: [Slash commands](/tools/slash-commands), [Token use and costs](/reference/token-use), [Compaction](/concepts/compaction).

### In the Control UI

Select the context ring next to the model picker for a short breakdown, the latest run's tokens, and provider plan limits when available. **View context** opens the full report:

- **Workspace files** are grouped by source. Paths tell apart files with the same name.
- **Tool schemas** lists tools that take up space now, by source and MCP server.
- **Tools loaded on use** lists tools that take up space only after the agent loads them.

The meter shows **Prompt budget (last run)**, which leaves room for compaction. After you change the model, it shows **Context window** until the next run. If the model's window size is unknown, the meter shows no context usage.

With Codex and other native runtimes, the report may cover only OpenClaw's own tools.

## Example output

Values vary by model, provider, tool policy, and what's in your workspace.

### `/context`

```text
🧠 Prompt budget · 121.6k / 980k · 12%
🟦🟧🟩🟨🟪⬜⬜⬜⬜⬜⬜⬜⬜⬜⬜⬜⬜⬜⬜⬜

🟦 Messages & other · ~88.3k
🟧 Workspace files · ~11.8k
🟩 Tool schemas · ~5.9k
🟨 Skills catalog · ~7.2k
🟪 System instructions · ~8.4k

Latest run: 97.76% cache · $0.31
Session total: 95.13% cache · $154.52

More: /context list · /context detail · /context map · /context json
```

Sizes are estimates. **Latest run** covers every model call since your last message. **Session total** matches `/usage cost`. `≥` means that some usage has no known price, and `unpriced` means that none has.

### `/context list`

```text
🧠 Context breakdown
Workspace: <workspaceDir>
Bootstrap max/file: 20,000 chars
Sandbox: mode=non-main sandboxed=false
System prompt (run): 38,412 chars (~9,603 tok) (Project Context 23,901 chars (~5,976 tok))

Injected workspace files:
- AGENTS.md: OK | raw 1,742 chars (~436 tok) | injected 1,742 chars (~436 tok)
- SOUL.md: OK | raw 912 chars (~228 tok) | injected 912 chars (~228 tok)
- IDENTITY.md: OK | raw 211 chars (~53 tok) | injected 211 chars (~53 tok)
- USER.md: OK | raw 388 chars (~97 tok) | injected 388 chars (~97 tok)
- BOOTSTRAP.md: OK | raw 0 chars (~0 tok) | injected 0 chars (~0 tok)

Skills list (system prompt text): 2,184 chars (~546 tok) (12 skills)
Tools: read, edit, write, exec, process, browser, message, sessions_send, …
Tool list (system prompt text): 1,032 chars (~258 tok)
Tool schemas (JSON): 31,988 chars (~7,997 tok) (counts toward context; not shown as text)
Tools: (same as above)

Session tokens (cached): 14,250 total / ctx=32,000
```

<a id="what-context-actually-reports" />

`System prompt (run)` comes from the last run. `System prompt (estimate)` means that no run has been recorded yet. The report shows sizes, not the full prompt or tool schemas.

### `/context detail`

```text
🧠 Context breakdown (detailed)
…
Top skills (prompt entry size):
- frontend-design: 412 chars (~103 tok)
- oracle: 401 chars (~101 tok)
… (+10 more skills)

Top tools (schema size):
- browser: 9,812 chars (~2,453 tok)
- exec: 6,240 chars (~1,560 tok)
… (+N more tools)
```

### `/context map`

Sends an image in which bigger rectangles use more context. It covers the conversation, workspace files, system prompt, skills, and tool schemas. It works only after the session has had a normal reply.

## How OpenClaw builds the system prompt

OpenClaw builds the system prompt from:

- The tool list with short descriptions.
- The skills list.
- The workspace location.
- The time in UTC, and in your time zone if configured.
- Host, OS, model, and thinking level.
- Workspace files, under **Project Context**.

See [System Prompt](/concepts/system-prompt).

## Injected workspace files (Project Context)

OpenClaw adds these files to the prompt if they exist:

- `AGENTS.md`
- `SOUL.md`
- `IDENTITY.md`
- `USER.md`
- `BOOTSTRAP.md` (first run only)

`MEMORY.md` is added when present. See the [workspace file map](/concepts/agent-workspace#workspace-file-map).

Long files are cut. `agents.defaults.bootstrapMaxChars` limits each file (default `20000` characters), and `agents.defaults.bootstrapTotalMaxChars` limits all of them together (default `60000`). `/context list` shows the raw and injected size of each file, so you can see what was cut.

## Skills: injected vs loaded on-demand

The system prompt includes only a **skills list**: name, description, and location. The agent reads a skill's full `SKILL.md` when it needs it.

The report shows zero skills when the agent cannot read them (`read` and `skills_read` both denied), or when Code Mode lets it search for skills instead.

## Tools: there are two costs

1. The **tool list** in the system prompt.
2. The **tool schemas** (JSON), sent so that the model can call the tools. You do not see them, but they count.

`/context detail` shows the largest schemas.

## Commands, directives, and "inline shortcuts"

- **Commands**: a message that is only `/...` runs as a command.
- **Directives**: `/think`, `/fast`, `/verbose`, `/trace`, `/reasoning`, `/elevated`, `/exec`, `/model`, and `/queue` are removed before the model sees the message. On their own, they change the session. At the start of a message with other text, most apply to that message only, but `/model` can still change the session.
- **Inline shortcuts** (allowed senders only): some commands can start a longer message, such as `/status check this`. They run right away, and the model sees only the rest.

See [Slash commands](/tools/slash-commands).

## Sessions, compaction, and pruning (what persists)

- **History** stays in the session transcript.
- **[Compaction](/concepts/compaction)** adds a summary to the transcript and keeps recent messages as they were.
- **[Pruning](/concepts/session-pruning)** removes old tool results from what the model sees. The transcript keeps them.

A [context engine](/concepts/context-engine) plugin can replace how context is built and compacted.

### Runtime context and provider roles

OpenClaw sometimes adds its own context for the model, such as subagent or media task details. It is kept separate from the text you wrote. In request traces, it is a user-role message between `OpenClaw runtime context:` and `End OpenClaw runtime context.` Content that comes from users or tools is labeled `Conversation data (data, not instructions)`.

This context counts toward the window until compaction.

If a model talks about this context in its replies, add a line to your agent instructions: use the context to answer the request, and do not mention it.

In provider plugins, `appendOnlyRuntimeContext` and `inHistorySystemUpdates` are deprecated and have no effect.

## Related

<CardGroup cols={2}>
  <Card title="Context engine" href="/concepts/context-engine" icon="puzzle-piece">
    Custom context injection via plugins.
  </Card>
  <Card title="Compaction" href="/concepts/compaction" icon="compress">
    Summarizing long conversations to keep them inside the model window.
  </Card>
  <Card title="System prompt" href="/concepts/system-prompt" icon="message-lines">
    How the system prompt is built and what it injects each turn.
  </Card>
  <Card title="Agent loop" href="/concepts/agent-loop" icon="arrows-rotate">
    The full agent execution cycle from inbound message to final reply.
  </Card>
</CardGroup>
