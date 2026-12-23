---
summary: "Export redacted trajectory bundles for debugging an OpenClaw agent session"
read_when:
  - Debugging why an agent answered, failed, or called tools a certain way
  - Exporting a support bundle for an OpenClaw session
  - Investigating prompt context, tool calls, runtime errors, or usage metadata
  - Disabling trajectory capture
title: "Trajectory bundles"
---

OpenClaw records a timeline of every agent run. `/export-trajectory` packages the
current session's timeline into a redacted support bundle. It shows:

- The prompt, system prompt, and tools sent to the model
- The messages and tool calls that led to an answer
- Timeouts, aborts, compaction, and provider errors
- The active model, plugins, skills, and runtime settings
- Usage and prompt-cache data from the provider

For a general Gateway support report, start with
[`/diagnostics`](/gateway/diagnostics#chat-command) instead.

## Quick start

Send this in the session (alias `/trajectory`):

```text
/export-trajectory
```

OpenClaw asks for exec approval, because a bundle can contain prompts, messages,
tool results, and local paths. Approve it once; do not use allow-all. The bundle is
written under the workspace:

```text
.openclaw/trajectory-exports/openclaw-trajectory-<session>-<timestamp>/
```

To choose the directory name, pass a relative name such as
`/export-trajectory bug-1234`. Absolute paths and `~` paths are rejected.

In group chats, the approval prompt and the result go to the owner privately. The
group sees only a status notice.

You can also run the export from the CLI:

```bash
openclaw sessions export-trajectory --session-key "agent:main:telegram:direct:123" --workspace .
```

| Flag              | Description                                          |
| ----------------- | ---------------------------------------------------- |
| `--output <path>` | Directory name inside `.openclaw/trajectory-exports` |
| `--store <path>`  | Session store override                               |
| `--agent <id>`    | Agent id for store resolution                        |
| `--json`          | Structured output                                    |

## Access

Only an owner can export a trajectory. The sender must also pass the channel's
normal command authorization.

## Bundle files

| File                  | Contents                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| `manifest.json`       | Bundle schema, source files, event counts, and generated file list                             |
| `events.jsonl`        | Ordered runtime and transcript timeline                                                        |
| `session-branch.json` | Redacted active transcript branch and session header                                           |
| `metadata.json`       | OpenClaw version, OS/runtime, model, config snapshot, plugins, skills, and prompt metadata     |
| `artifacts.json`      | Final status, errors, usage, prompt cache, compaction count, assistant text, and tool metadata |
| `prompts.json`        | Submitted prompts and selected prompt-building details                                         |
| `system-prompt.txt`   | Latest compiled system prompt, when captured                                                   |
| `tools.json`          | Tool definitions sent to the model, when captured                                              |

A file is left out when the session has no data for it.

## What gets recorded

Capture is on by default for all agent runs, including runs on a CLI backend such
as Claude Code. Runtime events are:

- `session.started` and `session.ended`
- `trace.metadata` and `trace.artifacts`
- `context.compiled`
- `prompt.submitted`
- `tool.call` and `tool.result`. A result without `success` means the outcome is not known.
- `model.fallback_step` (source model, next model, reason, and outcome)
- `model.completed`

The bundle also includes the session's messages, tool calls and results,
compactions, model changes, and labels.

Each event is a JSON line with this schema marker:

```json
{
  "traceSchema": "openclaw-trajectory",
  "schemaVersion": 1
}
```

## Privacy and limits

Bundles are for support and debugging, not public posting. The export redacts
credentials, known secret fields, image data, and local state paths. It replaces
workspace paths with `$WORKSPACE_DIR` and hides home directories where detected.

<Warning>
Redaction is best-effort and cannot know every secret in your application. Review a
bundle before you share it outside your team.
</Warning>

| Limit                           | Value                                       |
| ------------------------------- | ------------------------------------------- |
| Runtime events kept per session | Latest 10 MiB                               |
| Runtime data per export         | 50 MiB                                      |
| Transcript data per export      | 50 MiB                                      |
| Runtime events per export       | 200,000                                     |
| Total exported events           | 250,000                                     |
| One runtime record              | 256 KiB; larger events are truncated        |
| One string in a runtime event   | 65,536 characters, then a truncation marker |

Text cut during capture cannot be recovered by exporting again.

## Capture storage

With SQLite, events are stored in a private folder next to the agent database:
`openclaw-agent.sqlite.trajectories/` for the default store.

<Warning>
Trace files and their backups contain **unredacted** data. Expired events disappear
from trace views and exports immediately. They can remain in the files until
OpenClaw compacts the trace and in backups made before then. Use the export
command to inspect or share a session.
</Warning>

Eligible runs older than `session.maintenance.trajectoryMaxAge` (14 days by default) are removed. After that, the oldest runs are removed until
the total fits `session.maintenance.trajectoryMaxBytes` (512 MiB by default). A
Gateway crash can lose the most recent events.

**Backups.** Use the [agent snapshot command](/cli/backup#sqlite-snapshots), Git
backup, or a full state archive; all of them include these events. To copy by hand,
stop the Gateway and copy the database and its trajectory folder together. Copying
or restoring only the database loses or mixes history.

**Rolling back.** Older versions may show expired events or fail to read the
trace folder. Keep a backup from before the upgrade and follow these steps to roll back.

1. Stop the Gateway and take an agent snapshot for later recovery.
2. Export any diagnostics you still need.
3. Restore the pre-upgrade backup to a fresh location for the older version. It shows history only up to that backup.

Do not open a newer database with an older build unless that build supports its
schema.

OpenClaw does not read `.trajectory.jsonl` and `.trajectory-path.json` files from
before July 2026. You can delete them.

## Disable capture

Set this before starting OpenClaw:

```bash
export OPENCLAW_TRAJECTORY=0
```

`/export-trajectory` still exports the transcript, but without compiled context,
provider artifacts, and prompt metadata.

## Tune flush timeout

If the log shows an `openclaw-trajectory-flush` timeout, for example on a slow
disk, raise the limit from its default of 10,000 ms before starting OpenClaw:

```bash
export OPENCLAW_TRAJECTORY_FLUSH_TIMEOUT_MS=30000
```

`OPENCLAW_AGENT_CLEANUP_TIMEOUT_MS` sets the limit for the other agent cleanup
steps.

## Bulk archives

You can export every finished run of an agent, for example to keep traces longer
than 14 days. This needs an agent with its own local SQLite database.

<Warning>
Bulk exports are raw. They can contain prompts, tool results, and other private
data. Use a private output directory. Listings include session and run IDs.
</Warning>

<Steps>
  <Step title="Protect runs that are not archived yet">
    Set `session.maintenance.trajectoryArchiveGuard: true` on the Gateway. Automatic
    cleanup then keeps runs until you acknowledge them. If exports stop, the files can
    grow past the configured limits, so watch free disk space.

    Do this before the Gateway starts handling traffic if you have older runs to keep.
    Otherwise, cleanup can delete runs older than the configured
    `session.maintenance.trajectoryMaxAge` cutoff (14 days by default), and lowering
    that value can remove stored runs on the next eligible append. Pause bulk session
    deletion until your exports are verified.

  </Step>
  <Step title="Wait for the backfill">
    Repeat this command until `backfillComplete` is true. Continue while `more` is
    true. A large store may need many calls.

    ```bash
    openclaw sessions export-trajectories --agent main --status --json
    ```

  </Step>
  <Step title="Export">
    ```bash
    openclaw sessions export-trajectories --agent main --output-dir ./trace-archive --raw --json
    ```

    This writes a Zstandard-compressed JSONL file and a checksum manifest per run. A
    run is ready two hours after its last event, once its end is recorded. Pass the
    returned cursor to `--after` to continue.

  </Step>
  <Step title="Verify, then acknowledge">
    Upload and verify the files first. Then acknowledge the cursor. Acknowledged
    runs can be deleted by automatic cleanup, so never acknowledge past a run you
    have not verified.

    ```bash
    openclaw sessions export-trajectories --agent main --ack "<cursor>" --json
    ```

  </Step>
</Steps>

| Flag                  | Description                                                                                    |
| --------------------- | ---------------------------------------------------------------------------------------------- |
| `--status`            | Show backfill and archive progress.                                                            |
| `--list --raw`        | List pending runs without writing files. A listing does not prove that a run was exported.     |
| `--output-dir <path>` | Where to write the archive. Export needs this flag and `--raw`.                                |
| `--after <cursor>`    | Continue after this cursor. After a failed export or upload, retry from the last verified one. |
| `--limit-runs <n>`    | Limit runs per call, from 1 to 128 (default 128).                                              |
| `--max-logical-bytes` | Limit bytes per call, up to 128 MB (the default).                                              |
| `--ack <cursor>`      | Mark runs up to this cursor as archived.                                                       |

The guard does not protect sessions that you delete or incognito runs. Runs with no
recorded end are kept but not exported. Shared SQLite and PostgreSQL stores do not
support the guard.

## Troubleshooting

**The export has no runtime events.** Check that OpenClaw was started without
`OPENCLAW_TRAJECTORY=0`, send another message, and export again. `manifest.json`
shows `runtimeEventCount`.

**The output path is rejected.** Use a relative name such as `bug-1234`, not
`/tmp/...` or `~/...`.

**The export fails with a size error.** The session exceeds the limits above. Start a
new session, or reproduce the problem in a smaller one.

## Related

- [Diffs](/tools/diffs)
- [Session management](/concepts/session)
- [Exec tool](/tools/exec)
- [Codex runtime behavior](/plugins/codex-harness/runtime-behavior)
