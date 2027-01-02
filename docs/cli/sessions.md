---
summary: "CLI reference for listing, importing, archiving, deleting, and maintaining stored sessions"
read_when:
  - You want to list stored sessions and see recent activity
  - You want to archive or delete sessions from a headless Gateway
  - You want to preserve native tool transcripts in OpenClaw
title: "Sessions"
---

# `openclaw sessions`

List stored conversation sessions.

This is not a channel connectivity check. A connected but quiet channel has no
session until a message is processed. For live connectivity, use
`openclaw channels status --probe`.

```bash
openclaw sessions
openclaw sessions --agent work
openclaw sessions --all-agents
openclaw sessions --active 120
openclaw sessions --limit 25
openclaw sessions --store ./tmp/sessions.json
openclaw sessions --json
```

`openclaw sessions list` accepts the same flags.

| Flag                 | Description                                                                          |
| -------------------- | ------------------------------------------------------------------------------------ |
| `--agent <id>`       | One configured agent. Required when several agents are configured without a default. |
| `--all-agents`       | All configured agents.                                                               |
| `--store <path>`     | A specific store path. Cannot be combined with `--all-agents`.                       |
| `--active <minutes>` | Only sessions updated within the past N minutes.                                     |
| `--limit <n\|all>`   | Maximum rows, newest first (default `100`).                                          |
| `--json`             | Machine-readable output.                                                             |
| `--status-only`      | With `--json`, list only agent IDs, keys, and stored statuses.                       |
| `--verbose`          | Verbose logging.                                                                     |

`--store` accepts a SQLite path or a legacy `sessions.json` path, and reports the
SQLite file it read. Add `--agent <id>` to name the agent that owns the store.

The table shortens long keys; use `--json` for complete keys. An unknown context
capacity shows as `?` in the table and `null` in JSON.

Example `openclaw sessions --all-agents --json` output (selected fields):

```json
{
  "path": null,
  "stores": [
    {
      "agentId": "main",
      "path": "/home/user/.openclaw/agents/main/agent/openclaw-agent.sqlite"
    },
    {
      "agentId": "work",
      "path": "/home/user/.openclaw/agents/work/agent/openclaw-agent.sqlite"
    }
  ],
  "allAgents": true,
  "count": 2,
  "totalCount": 2,
  "limitApplied": 100,
  "hasMore": false,
  "activeMinutes": null,
  "sessions": [
    {
      "agentId": "main",
      "key": "agent:main:main",
      "modelProvider": "openai",
      "model": "gpt-5.6-sol"
    },
    {
      "agentId": "work",
      "key": "agent:work:main",
      "modelProvider": "anthropic",
      "model": "claude-sonnet-4-6"
    }
  ]
}
```

Rows include `color` when a session color is set. Failures use the standard
[CLI JSON failure envelope](/cli#json-failures).

The Gateway `sessions.list` RPC is also bounded by default. It can return
sessions of agents that are no longer configured; pass
`configuredAgentsOnly: true` to leave them out.

## Import transcripts

Copy transcripts from a native tool, such as Claude Code or Codex, into the
running Gateway:

```bash
openclaw sessions import claude <thread-id>
openclaw sessions import codex <thread-id> --source-home <home-id>
openclaw sessions import claude <thread-id> --host <host-id> --agent work
openclaw sessions import --all --json
openclaw sessions import --all --catalog claude --limit 20 --dry-run
openclaw sessions import --all --host <host-id>
```

| Flag                             | Description                                                                      |
| -------------------------------- | -------------------------------------------------------------------------------- |
| `--host <host-id>`               | Source machine. Required when the Gateway host cannot be chosen unambiguously.   |
| `--source-home <home-id>`        | For one transcript: the native tool home, from the catalog row's `sourceHomeId`. |
| `--agent <id>`                   | Destination agent.                                                               |
| `--all`                          | Import every visible catalog session.                                            |
| `--catalog <id>`                 | With `--all`, limit to one catalog, such as `claude` or `codex`.                 |
| `--limit <n>`                    | With `--all`, maximum sessions to attempt.                                       |
| `--dry-run`                      | List the selected sources without importing. Does not check write permission.    |
| `--url`, `--token`, `--password` | Gateway connection overrides.                                                    |
| `--timeout <ms>`                 | Timeout per request (default five minutes).                                      |
| `--json`                         | One envelope with `ok`, `operation`, `dryRun`, `results`, and `summary`.         |

- The copy is an ordinary OpenClaw session. It does not resume the native session
  or keep its model. Its content is treated as untrusted reference material.
- Copies start as [drafts](/concepts/multi-user#drafts), visible only to you and
  Gateway admins, unless drafts are disabled.
- Importing again updates the same copy with new items and keeps its title and
  visibility.
- Each import reads up to 50,000 items and 64 MiB, keeping the newest history. A
  warning reports omitted history.
- With `--all`, one failed source does not stop the others. The command exits
  non-zero if anything failed.

Successful JSON results include `status`, `sessionKey`, `importedItems`,
`totalItems`, `complete`, and `created`. Dry-run results have
`status: "would_import"`; failures have `status: "failed"` and `error`. See
[Session catalogs](/nodes/session-catalogs#import-transcripts).

## Archive sessions

Archive one or more sessions through the running Gateway:

```bash
openclaw sessions archive "agent:main:scratch-1"
openclaw sessions archive "agent:main:scratch-1" "agent:main:scratch-2"
openclaw sessions archive "agent:work:scratch-1" --agent work
openclaw sessions archive "agent:main:scratch-1" --dry-run
openclaw sessions archive "agent:main:scratch-1" --json
```

Archiving keeps the transcript and removes the session from the default list. An
agent's main session cannot be archived. For a cloud-worker session, the Gateway
first stops the worker and syncs its workspace.

If a reply, terminal, or worker cannot stop, the command names the blocker and
leaves the session unarchived. Follow the recovery step in the error, then retry.
Details are in [`openclaw logs`](/cli/logs).

## Delete sessions

Delete one or more sessions through the running Gateway:

```bash
openclaw sessions delete "agent:main:scratch-1"
openclaw sessions delete "agent:main:scratch-1" "agent:main:scratch-2" --yes
openclaw sessions delete "agent:work:scratch-1" --agent work --yes
openclaw sessions delete "agent:main:scratch-1" --dry-run
openclaw sessions delete "agent:main:scratch-1" --yes --json
```

<Warning>
  Delete is destructive. In an interactive terminal it asks once before
  deleting the valid keys. Non-interactive and `--json` deletion requires
  `--yes`. Use `--dry-run` first when scripting a bulk cleanup.
</Warning>

Deleting a session does not erase every copy of its text:

- **Transcript archive:** a `*.jsonl.deleted.<timestamp>.<generation>` file is
  kept, with `.zst` when compressed. It can remain searchable as memory.
  Incognito transcripts are removed without an archive.
- **Cold files:** transcripts already moved to `cold/` stay there.
  `openclaw reset --scope config+creds+sessions` can list and remove them.
- **Automations:** reminders can contain copied chat text, even when disabled.
  Review and delete them in **Automations**.
- **Indexed memories:** run `openclaw memory forget --agent <agent-id> --session <id-or-key>`
  on the Gateway host. See [Memory forget](/cli/memory#memory-forget).

If a managed worktree cannot be removed safely, the command reports its branch
and path for manual cleanup.

If the transcript archive cannot be written, fix the reported problem and run the
same delete command again. It finishes the archive and reports
`archive_recovered`.

### Archive and delete options

Both commands accept several keys and report one result per key.

- `--agent <id>` names the owning agent. It is required for a `global` key
  outside the default agent.
- `--url`, `--token`, `--password`, and `--timeout <ms>` override the Gateway
  connection.
- `--dry-run` previews the result. The Gateway can still refuse a `global` action
  that the preview allowed.
- `--json` prints one envelope with `ok`, `operation`, `dryRun`, and `results`.

The command exits non-zero when any key is unknown or fails, and still processes
the other keys. Example with one missing key:

```json
{
  "ok": false,
  "operation": "archive",
  "dryRun": false,
  "results": [
    { "key": "agent:main:scratch-1", "ok": true, "status": "archived" },
    {
      "key": "agent:main:missing",
      "ok": false,
      "status": "not_found",
      "error": "Session not found. Run openclaw sessions list --all-agents --limit all --status-only --json to choose a valid key."
    }
  ]
}
```

## Search transcripts

```bash
openclaw sessions search "deploy failed"
openclaw sessions search "rotation" --agent work
openclaw sessions search "retry" --session "agent:main:incident"
openclaw sessions search "certificate" --limit 20 --json
```

`openclaw sessions search <query>` runs a full-text search over the transcripts the
Gateway has indexed and prints one block per match: relative age, message role,
session key, and the matching snippet. It is the terminal counterpart of the
Control UI transcript search and of the `sessions_search` agent tool, so all three
return the same hits.

The search runs on the Gateway (`sessions.search`, `operator.read`). When no
Gateway is reachable, the command fails rather than silently scanning the local
store, because the transcript index is maintained by the Gateway.

Flags:

| Flag                                 | Description                                                     |
| ------------------------------------ | --------------------------------------------------------------- |
| `--agent <id>`                       | Restrict to one agent; one agent per call.                      |
| `--session <key>`                    | Restrict to specific session keys (repeatable, comma-tolerant). |
| `--limit <count>`                    | Max matches to print (default `10`, max `25`).                  |
| `--json`                             | Emit the raw `sessions.search` payload.                         |
| `--url/--token/--password/--timeout` | Gateway connection overrides.                                   |

Very recent turns can still be indexing. When the Gateway reports that indexing is
in progress, the command writes a note to stderr so an empty result is not mistaken
for "no such text".

## Tail trajectory progress

Show recent runtime events as compact progress lines:

```bash
openclaw sessions tail
openclaw sessions tail --follow
openclaw sessions tail --session-key "agent:main:telegram:direct:123" --tail 25
openclaw sessions --agent work tail --follow
openclaw sessions --all-agents tail --follow
```

| Flag                  | Description                                                                   |
| --------------------- | ----------------------------------------------------------------------------- |
| `--session-key <key>` | One stored session. An unknown key exits non-zero.                            |
| `--tail <count>`      | Existing events to print first (default `80`; `0` starts at the current end). |
| `--follow`            | Keep watching for new events.                                                 |

Without `--session-key`, it tails the sessions running on the Gateway, or the most
recently active session if none is running or the Gateway is unreachable. With
`--store`, it uses the most recently active session in that store.

<Warning>
  Tool call arguments are printed without secret masking. Review the output for
  credentials before sharing it. Prompt text and tool results are not shown.
</Warning>

Lines end with a status: `done`, `error`, `aborted`, or `timeout` for model
completions, and `ok`, `error`, or `done` for tools.

## Export a trajectory bundle

```bash
openclaw sessions export-trajectory --session-key "agent:main:telegram:direct:123" --workspace .
openclaw sessions export-trajectory --session-key "agent:main:telegram:direct:123" --output bug-123 --json
```

The `/export-trajectory` slash command runs this after the owner approves it. The
bundle is always written inside `.openclaw/trajectory-exports/` under the selected
workspace. For a key without an agent prefix, such as `global`, pass
`--agent <id>` when several agents are configured without a default.

To archive many completed runs, use `openclaw sessions export-trajectories`. See
[Bulk archives](/tools/trajectory#bulk-archives).

## Cleanup maintenance

Run session maintenance now instead of waiting for the next write:

```bash
openclaw sessions cleanup --dry-run
openclaw sessions cleanup --agent work --dry-run
openclaw sessions cleanup --all-agents --dry-run
openclaw sessions cleanup --enforce
openclaw sessions cleanup --enforce --active-key "agent:main:telegram:direct:123"
openclaw sessions cleanup --dry-run --fix-dm-scope
openclaw sessions cleanup --json
```

| Flag                 | Description                                                                                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--dry-run`          | Preview without writing. Works while the Gateway is running.                                                                                                                                           |
| `--enforce`          | Apply maintenance even when `session.maintenance.mode` is `warn`.                                                                                                                                      |
| `--fix-missing`      | Remove legacy entries whose archived transcript is missing or empty.                                                                                                                                   |
| `--fix-dm-scope`     | With `session.dmScope: "main"`, remove old direct-message rows left by `per-peer`, `per-channel-peer`, or `per-account-channel-peer` routing. Transcripts are kept as deleted archives. Dry-run first. |
| `--active-key <key>` | Protect this session from maintenance. It still counts toward `maxEntries`.                                                                                                                            |
| `--agent <id>`       | One configured agent.                                                                                                                                                                                  |
| `--all-agents`       | All configured agents.                                                                                                                                                                                 |
| `--store <path>`     | Work locally on one SQLite database or legacy store path.                                                                                                                                              |
| `--json`             | Print a JSON summary, with one entry per store for `--all-agents`.                                                                                                                                     |

Cleanup applies the `session.maintenance` settings
([Configuration reference](/gateway/config-agents/sessions#session)):

- `pruneAfter` archives old sessions and keeps their transcripts. It also removes
  old, unreferenced transcript files.
- `maxEntries` (default 5000) limits unarchived sessions. Overflow is archived.
  Pinned and active sessions are kept and still count, so a store can stay above
  the limit. Unpin or delete sessions to reduce it.
- When an agent is over its disk budget, sessions that `maxEntries` archived can be
  **deleted** automatically, oldest first. Sessions archived by age or by you are kept.
- Temporary automation sessions are deleted, not archived.
- Group and thread sessions are kept.

Cleanup does not touch cron run history
([Cron configuration](/automation/cron-jobs#configuration)) or
[cold transcripts](/gateway/config-agents/sessions#cold-storage).

Without `--store`, cleanup runs through the Gateway. It works locally only when
the configured local Gateway is not running. A failed remote connection exits with
an error and changes nothing local. Local cleanup refuses to run while a Gateway
holds the state directory.

Cleanup exits nonzero on failure. If cleanup fails during finalization, `--json`
returns completed stores in `stores` and the cause in `partialError.message`.
Check for `partialError.summary` before reading `pruned` and `capped`. When
available, it gives confirmed counts for the incomplete store without an `applied`
flag. Some errors, including a failed artifact sweep, can leave that summary
unavailable even after changes commit. An early failure can exit without a
cleanup report. A successful run with nothing to remove still reports `applied: true`.

If usage stays above the target after cleanup, check file permissions and retry.
Files that could not be deleted are not counted as freed.

With `--all-agents --json`, read each summary from `stores`. When there is one
store, its summary fields also appear at the top level for existing scripts.

Example `openclaw sessions cleanup --all-agents --dry-run --json` output:

```json
{
  "allAgents": true,
  "mode": "warn",
  "dryRun": true,
  "stores": [
    {
      "agentId": "main",
      "storePath": "/home/user/.openclaw/agents/main/agent/openclaw-agent.sqlite",
      "beforeCount": 120,
      "afterCount": 80,
      "missing": 0,
      "dmScopeRetired": 0,
      "pruned": 40,
      "capped": 0
    }
  ]
}
```

### Test cleanup on a copy

To measure cleanup without touching a live installation, work on a copied state
directory:

1. Copy the state directory with the Gateway stopped, or use a WAL-aware SQLite
   backup. Copying only a live `.sqlite` file can lose recent data. Use real files,
   not symlinks or hard links.
2. Put an `openclaw.json` in the copy with the maintenance settings to test. Make
   sure its paths do not point at the live installation.
3. Preview, apply, then compact the copied database:

```bash
(
  export OPENCLAW_STATE_DIR="$HOME/openclaw-state-copy"
  export OPENCLAW_CONFIG_PATH="$OPENCLAW_STATE_DIR/openclaw.json"
  copied_db="$OPENCLAW_STATE_DIR/agents/main/agent/openclaw-agent.sqlite"

  openclaw sessions cleanup --store "$copied_db" --dry-run --json
  openclaw sessions cleanup --store "$copied_db" --enforce --json
  openclaw doctor --session-sqlite compact --session-sqlite-agent main --session-sqlite-store "$copied_db" --json
)
```

Adjust the directory and agent ID to match your copy. The live Gateway can keep
running. Archiving keeps transcripts in the database, so compare file sizes as
well as session counts. See
[store maintenance and retention](/reference/session-management-compaction/maintenance).

## Compact a session

Free context space in an oversized or stuck session. This requires a running
Gateway.

```bash
openclaw sessions compact "agent:main:main"
openclaw sessions compact "agent:main:main" --max-lines 200
openclaw sessions compact "agent:work:main" --agent work --json
```

By default, the model summarizes the transcript.

<Warning>
  `--max-lines <n>` permanently cuts the transcript to its last `n` lines and
  makes no backup.
</Warning>

| Flag                             | Description                                              |
| -------------------------------- | -------------------------------------------------------- |
| `--max-lines <n>`                | Truncate to the last `n` lines instead of summarizing.   |
| `--agent <id>`                   | Agent that owns the session. Required for `global` keys. |
| `--url`, `--token`, `--password` | Gateway connection overrides.                            |
| `--timeout <ms>`                 | Client timeout. None by default.                         |
| `--json`                         | Print the raw RPC payload.                               |

The command exits non-zero when compaction fails, the session is missing, or the
Gateway is unreachable. A session with nothing to compact is a successful no-op.

<Note>
`openclaw agent --message '/compact ...'` does not compact a session. The CLI
rejects slash commands and exits non-zero.
</Note>

### sessions.compact RPC

`openclaw gateway call sessions.compact --params '<json>'` accepts:

| Field      | Type        | Required | Description                                                |
| ---------- | ----------- | -------- | ---------------------------------------------------------- |
| `key`      | string      | yes      | Session key to compact (for example `agent:main:main`).    |
| `agentId`  | string      | no       | Agent id that owns the session (for `global` keys).        |
| `maxLines` | integer ≥ 1 | no       | Truncate to the last N lines instead of LLM summarization. |

Summarizing returns:

```json
{
  "ok": true,
  "key": "agent:main:main",
  "compacted": true,
  "result": { "tokensBefore": 243868, "tokensAfter": 34941 }
}
```

Truncating returns `"kept": 200` in place of `result`.

<a id="force-kill" />

## Force-kill a stuck session

For emergencies only. Use Stop first. When a session keeps running after Stop, for
example with hundreds of subagents or saves that have slowed down, force-kill tells all
of its work to stop without waiting for it:

```bash
openclaw sessions force-kill "agent:main:main"
openclaw sessions force-kill "agent:work:main" --agent work --json
```

It tells the session's turn, the subagents it started with their own subagents, and
their commands to stop, drops its queued messages, and keeps finished subagent results
out of the chat. It answers without waiting for any of them, and cleanup continues in
the background. History that was already saved stays readable.

Force-kill immediately ends local commands that the Gateway supervises, even if
they ignore Stop. Those commands can lose unsaved work. Commands managed by
another service may take longer to stop.

Unlike Stop, force-kill doesn't wait for saves that are still being written. They
finish on their own. Force-kill blocks new subagents for up to 15 seconds while it
cleans up. Subagents that you opened as their own chat keep running. If cleanup
finishes within that time, the agent learns how many subagents stopped on its next turn.

| Flag                             | Description                                              |
| -------------------------------- | -------------------------------------------------------- |
| `--agent <id>`                   | Agent that owns the session. Required for `global` keys. |
| `--url`, `--token`, `--password` | Gateway connection overrides.                            |
| `--timeout <ms>`                 | Client timeout.                                          |
| `--json`                         | Print the raw RPC payload.                               |

Force-kill requires `operator.admin`. The command exits non-zero when the session isn't
running on that Gateway. The session takes new messages once its turns let go. A turn
that is already finishing can't be stopped and is counted in `turnsFinishing`; one that
was already told to stop but still holds the session is counted in `turnsReleasing`.
Subagents it couldn't reach directly are counted in `subagentsPending` and left to the
background cleanup. If the session stays stuck, restart the Gateway.

Force-kill reads the session's store entry first and then targets the same turns,
queued messages and commands that Stop would, bound to that session's store and ID.
If the session store doesn't answer within 2 seconds, for example because saves are
stuck, force-kill acts on the session's running turn instead and says so with
`"storeUnanswered": true`. It then also drops that session's queued messages. In that
case pass the full session key, such as `agent:main:main`: a shorthand like `main`
finds no running turn while the store doesn't answer. If it finds no running turn, it
stops nothing and says so.

Force-kill doesn't cover everything Stop does. Use Stop, or restart the Gateway, for:

- subagents run by an external harness such as Codex when the session has no
  running turn
- a turn that is waiting to resume after a Gateway restart.

### Force-kill without the CLI

The CLI uses the `sessions.forceKill` RPC with `key` and optional `agentId`. On the
Gateway machine, the CLI connects with the Gateway token or password from the config,
which has `operator.admin`. With `--url` and no `--token` or `--password`, it uses this
device's stored pairing, which needs `operator.admin`.

Scripts behind a [trusted proxy](/gateway/trusted-proxy-auth) can also call
`POST /sessions/<key>/force-kill`, with an optional `agentId` query parameter. It needs
`operator.admin` and refuses the Gateway token or password and device tokens, like the
other session-kill HTTP route. Use the CLI or RPC with those credentials instead.

Both return:

```json
{
  "ok": true,
  "found": true,
  "sessionKey": "agent:main:main",
  "subagentsSignalled": 200,
  "subagentsPending": 0,
  "turnsSignalled": 1,
  "turnsFinishing": 0,
  "turnsReleasing": 0,
  "runsStopped": 1,
  "queuedCancelled": 0,
  "resultsPending": 181,
  "failures": []
}
```

## Related

- [Session config](/gateway/config-agents/sessions#session)
- [Session management](/concepts/session)
- [Compaction](/concepts/compaction)
- [CLI reference](/cli)
- [`openclaw resume`](/cli/resume) — attach the TUI to a recent Gateway session
- [Cloud Workers](/gateway/cloud-workers) — sessions hosted on remote workers
