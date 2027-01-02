---
summary: "The hooks shipped with OpenClaw and the behavior and options of each"
read_when:
  - You want to enable a hook without writing one
  - You need `boot-md`, `bootstrap-extra-files`, `command-logger`, `compaction-notifier`, or `session-memory` behavior
  - You are configuring a bundled hook's per-entry options
title: "Bundled hooks"
---

The hooks shipped with OpenClaw, and the behavior and options of each. Part of the [Hooks](/automation/hooks) guide.

## Bundled hooks

| Hook                    | Events                                               | Purpose                                                    |
| ----------------------- | ---------------------------------------------------- | ---------------------------------------------------------- |
| `boot-md`               | `gateway:startup`                                    | Run workspace `BOOT.md` instructions at startup.           |
| `bootstrap-extra-files` | `agent:bootstrap`                                    | Add matching workspace bootstrap files to context.         |
| `command-logger`        | `command`                                            | Append emitted command events to a JSONL log.              |
| `compaction-notifier`   | `session:compact:before`, `session:compact:after`    | Add compaction status notices on supported delivery paths. |
| `session-memory`        | `command:new`, `command:reset`, `session:auto-reset` | Save recent conversation excerpts to workspace memory.     |

Enable one with `openclaw hooks enable <hook-name>` and verify its side effect.
Startup-only hooks such as `boot-md` wait for the next Gateway start.

<a id="boot-md"></a>

### boot-md details

At Gateway startup, runs an agent turn with the instructions in `BOOT.md` from each
configured agent's workspace. Agents that share a workspace run it once. Missing or
empty files are skipped, and a failed task is logged and does not stop later ones.

Each run uses a temporary session, and its final reply is not delivered. To notify
someone, tell the agent to use the message tool with a channel and target.

For sandboxed runs, `BOOT.md` must be inside the workspace; a link that points
outside it fails the task.

Keep boot instructions short and safe to repeat on every restart. They can cause
model calls and outbound messages.

<a id="bootstrap-extra-files"></a>

### bootstrap-extra-files config

```json
{
  "hooks": {
    "internal": {
      "entries": {
        "bootstrap-extra-files": {
          "enabled": true,
          "paths": ["packages/*/AGENTS.md"]
        }
      }
    }
  }
}
```

`paths` is preferred. If it is empty, the hook tries `patterns`, then `files`; the
lists are not merged.

Paths resolve relative to the workspace and must stay inside it, including after
symlink resolution. Only these filenames load: `AGENTS.md`, `SOUL.md`,
`IDENTITY.md`, `USER.md`, `BOOTSTRAP.md`, and `MEMORY.md`. Other skipped paths log a
warning; missing files are skipped quietly.

Files are read up to 2 MiB each. Injection defaults to 20,000 characters per file
and 60,000 total, controlled by `bootstrapMaxChars` and `bootstrapTotalMaxChars` in
agent defaults or overrides; `USER.md` has a separate 4,000-character cap. Subagents
get only `AGENTS.md`; cron and non-private conversations have extra privacy
filters. Check the injected result with `/context detail`; see
[Context](/concepts/context).

`TOOLS.md` does not load. `openclaw doctor --fix` moves a customized workspace-root
`TOOLS.md` into the `## Tools` section of `AGENTS.md`. For `TOOLS.md` files in other
folders, point your patterns at `AGENTS.md` instead.

<a id="command-logger"></a>

### command-logger details

Appends one JSON line for each `/new`, `/reset`, and `/stop` to
`<stateDir>/logs/commands.log`. Fields are `timestamp`, `action`, `sessionKey`,
`senderId`, and `source`; absent sender/source values become `unknown`.

The hook does not rotate the log or send a chat confirmation. Set access and
retention for the session and sender identifiers it records. See
[Log inspection](/cli/hooks#command-logger-log-file).

<a id="compaction-notifier"></a>

### compaction-notifier details

Adds a short notice before compaction and another after it succeeds. Notices can
include message and token counts. Not every path can deliver them: manual `/compact`
does not, so do not use it to test the hook. A before notice without an after
notice can mean the compaction was skipped, failed, or interrupted.

<a id="session-memory"></a>

### session-memory details

Saves the ended session's recent user and assistant text on `/new`, `/reset`
(including soft reset), or automatic daily/idle rollover. Automatic rollover
happens on the next message after expiry, not on a timer.

The file is `<workspace>/memory/YYYY-MM-DD-HHMM.md` by default, with a numeric
suffix if that name exists. Dates use `agents.defaults.userTimezone`, then process
`TZ`, then the host timezone.

| Entry option | Default       | Behavior                                                                                                        |
| ------------ | ------------- | --------------------------------------------------------------------------------------------------------------- |
| `messages`   | `15`          | Recent user/assistant messages to include; use a positive integer.                                              |
| `llmSlug`    | `false`       | Ask a model for a descriptive filename slug.                                                                    |
| `model`      | Agent default | Optional configured alias, bare model ID on the default provider, or `provider/model` used for slug generation. |

The file is written in the background. Wait for `Session context saved to ...` in
logs before expecting it. Incognito sessions are never saved. Agents whose tool
policy allows neither file-writing nor memory tools are also skipped, before
writing files or asking a model to name the file. Agents with permitted memory
tools keep saving snapshots even when their file-writing tools are disabled.

The file is a filtered excerpt, not a complete transcript or a summary. It omits
slash commands, tool messages, input from other sessions, and silent replies.

With `llmSlug: true`, conversation text is sent to the configured model to name the
file. If that fails, the name uses a timestamp.

<Note>
If [session transcript indexing](/reference/memory-config#session-memory-search)
is also enabled, one conversation can appear in both `memory` and `sessions`
search results. For hook-only recall, set `memory.search.sources: ["memory"]` and
`memory.search.rememberAcrossConversations: false`; you need both settings. For
full-transcript recall instead, disable `session-memory`.
</Note>
