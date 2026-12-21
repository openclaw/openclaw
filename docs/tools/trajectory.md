---
summary: "Export redacted trajectory bundles for debugging an OpenClaw agent session"
read_when:
  - Debugging why an agent answered, failed, or called tools a certain way
  - Exporting a support bundle for an OpenClaw session
  - Investigating prompt context, tool calls, runtime errors, or usage metadata
  - Disabling trajectory capture
title: "Trajectory bundles"
---

Trajectory capture is OpenClaw's per-session flight recorder. It records a
structured timeline for each agent run, then `/export-trajectory` packages the
current session into a redacted support bundle covering:

- The prompt, system prompt, and tools sent to the model
- Which transcript messages and tool calls led to an answer
- Whether the run timed out, aborted, compacted, or hit a provider error
- Which model, plugins, skills, and runtime settings were active
- Usage and prompt-cache metadata the provider returned

For a broad Gateway support report, start with
[`/diagnostics`](/gateway/diagnostics#chat-command) instead; it collects the
sanitized Gateway bundle and, for OpenAI Codex harness sessions, can send Codex
feedback to OpenAI after approval. Use `/export-trajectory` when you need the
detailed per-session prompt, tool, and transcript timeline.

## Quick start

Send in the active session (alias `/trajectory`):

```text
/export-trajectory
```

OpenClaw writes the bundle under the workspace:

```text
.openclaw/trajectory-exports/openclaw-trajectory-<session>-<timestamp>/
```

Pass a relative output directory name to override it:

```text
/export-trajectory bug-1234
```

The name resolves inside `.openclaw/trajectory-exports/`. Absolute paths and
`~` paths are rejected.

Trajectory bundles can contain prompts, model messages, tool schemas, tool
results, runtime events, and local paths, so the chat command always runs
through exec approval. Approve the export once when you intend to create the
bundle; do not use allow-all. In group chats, OpenClaw sends the approval
prompt and export result to the owner privately instead of posting trajectory
details back to the shared room. The room receives only a status notice that
distinguishes confirmed, pending, and suppressed private delivery.

For local inspection or support workflows, run the underlying CLI command
directly:

```bash
openclaw sessions export-trajectory --session-key "agent:main:telegram:direct:123" --workspace .
```

Other flags: `--output <path>` (directory name inside
`.openclaw/trajectory-exports`), `--store <path>` (session store override),
`--agent <id>` (agent id for store resolution), `--json` (structured output).

## Bulk archives

For an agent with its own local SQLite database, enable `session.maintenance.trajectoryArchiveGuard` on the Gateway before starting the archive. Check `--status` until `backfillComplete` is true; each call advances a bounded slice of legacy data. Large existing stores may need many calls. Continue checking while `more` is true. Run eligibility requires a recorded terminal event and two hours without later events. Then export the ready runs:

```bash
openclaw sessions export-trajectories --agent main --status --json
openclaw sessions export-trajectories --agent main --output-dir ./trace-archive --raw --json
```

`--raw` exports runtime events as stored, not the redacted support bundle or the full transcript. Files can contain prompts, tool results, and other private data. Use a private output directory and restrict access to any copies. The command writes a Zstandard-compressed JSONL file and checksum manifest for each run. It does not upload files or save your upload checkpoint.

Use `--list --raw` to check which whole runs are pending without writing artifacts or recording an acknowledgment. The JSON includes private session and run IDs, sequence numbers, and cursors. It omits event contents and session keys. The list covers both SQLite and trajectory logs. Limit the page with `--limit-runs` and resume with `--after`. A listing is not proof of export. Verify the files before acknowledging any cursor.

```bash
openclaw sessions export-trajectories --agent main --list --raw --limit-runs 32 --json
```

Pass the returned export cursor to `--after` to resume. `--limit-runs` and `--max-logical-bytes` bound each invocation. Keep the last acknowledged cursor if export or upload fails, and retry the same range. Only advance past a contiguous prefix of runs whose uploads and checksums you have verified.

```bash
openclaw sessions export-trajectories --agent main --ack "<cursor>" --json
openclaw sessions export-trajectories --agent main --status --json
```

With `session.maintenance.trajectoryArchiveGuard` enabled, age eviction, byte-budget eviction, and the per-session rolling window in dedicated per-agent SQLite stores preserve unacknowledged runs. Shared SQLite and PostgreSQL stores do not support the archive guard and keep their ordinary trajectory behavior. The guard and trajectory byte budget are read from the live configuration on subsequent writes and sweeps, including for existing recorders. If exports stop, the logs can grow beyond the configured limits. Monitor archive lag and free disk space. Runs without a recorded terminal event remain protected but do not enter the completed-run archive. The guard does not protect explicit session deletion, incognito runs, or events already lost to the capture limit of a single oversized run.

Trajectory writes trigger the hourly retention scan. When an acknowledgement advances the archive cursor or the retention policy changes, the next write can trigger an earlier scan. Checking archive status also advances the upgrade and registers eligible runs.

Before enabling cleanup on a host with a backlog you need to retain, pause bulk session deletion and export and verify the backlog. If the Gateway must start on the new build first, enable the guard before it serves traffic and leave the watermark unset until the uploads are verified. Re-enable automatic updates only after the archive job and guard have been verified.

## Access

Trajectory export is an owner command. The sender must pass the normal command
authorization checks plus the owner check for the channel.

## What gets recorded

Trajectory capture is on by default for OpenClaw agent runs.
This includes conversations that stay entirely on a CLI backend, such as Claude
Code: their runtime timeline records the session lifecycle, submitted prompt,
observed tool calls and results, model completion, and usage without requiring a
fallback to another runtime. Earlier CLI turns are not backfilled.

Runtime events include:

- `session.started`
- `trace.metadata`
- `context.compiled`
- `prompt.submitted`
- `tool.call`, with the tool identity and sanitized arguments
- `tool.result`, with the sanitized result and execution outcome
- `model.fallback_step`, including the source model, next model, failure reason/detail, chain position, and whether the chain advanced, succeeded, or was exhausted
- `model.completed`
- `trace.artifacts`
- `session.ended`

Native tool results include `success` only for a settled outcome. A tool that is
still running or has an unknown outcome omits `success`; it is not recorded as a
successful completion.

Transcript events are reconstructed from the active session branch: user
messages, assistant messages, tool calls, tool results, compactions, model
changes, labels, and custom session entries.

Events are written as JSON Lines with this schema marker:

```json
{
  "traceSchema": "openclaw-trajectory",
  "schemaVersion": 1
}
```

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

`manifest.json` lists the files present in a given bundle; some files are
omitted when the session did not capture the corresponding runtime data.

## Capture storage

With SQLite, OpenClaw writes a private log for each session next to the agent
database, under `openclaw-agent.sqlite.trajectories/` for the default store.
The directory follows the database name for custom and shared stores. File names
use a hash of the session ID. OpenClaw uses its shared file writer but keeps
trajectory events out of the Gateway log and its OpenTelemetry log export.
Trajectory files contain unredacted data and can include binary Brotli records.
Use the export command to inspect or share a session.
Stop the Gateway before copying and restoring the directory and database together.
The [agent snapshot command](/cli/backup#sqlite-snapshots) and Git backup embed
logged events in the private backup copy. Full state archives and session
repair backups use the same snapshot worker. Copying only the live database loses
access to events already moved to logs. Restoring
only the database over newer logs can mix histories. If the old events conflict
with a previous import, cleanup stops and leaves both copies intact. Restore a
matching pair before resuming the archive. Incognito capture stays in memory.
PostgreSQL keeps its existing storage.

On upgrade, exports and session tail can read existing SQLite events immediately.
The first write to a session includes those events in its log. Background cleanup
also moves older sessions, and removes the old rows only after the log is on
disk. Archive acknowledgments stay in the agent database.

Older installations cannot read the logs. Before upgrading, keep a backup made
by the older version. If you need to roll back, stop the Gateway, take a new
agent snapshot and keep it for recovery on the current version. Export any
new diagnostics you need on the older version. Restore the pre-upgrade backup
to a fresh location for the older installation. It will only show history
through the time of that backup. Do not open a newer database with an older
build unless that build supports its schema.

OpenClaw writes trajectory events at turn cleanup, after 32 pending events,
or when the queue exceeds the rolling limit. A crash can lose recent events
even after a turn finishes.

Each session keeps the most recent 10 MiB of runtime events. Global cleanup runs
on first use and hourly thereafter. It removes whole runs older than 14 days,
then the oldest remaining runs until the total fits
`session.maintenance.trajectoryMaxBytes` (512 MiB by default). The session
that triggered cleanup uses its own rolling window. Limits count event bytes
and line endings before compression. The rolling window uses UTF-8. Global
cleanup uses the agent database's text encoding, including UTF-16 on older stores.

Pre-July 2026 `.trajectory.jsonl` and
`.trajectory-path.json` sidecars are no longer read or followed. Existing files
can be removed after retaining any needed diagnostic data.

## Disable capture

```bash
export OPENCLAW_TRAJECTORY=0
```

This disables runtime trajectory capture before starting OpenClaw.
`/export-trajectory` can still export the transcript branch, but runtime-only
data such as compiled context, provider artifacts, and prompt metadata may be
missing.

## Tune flush timeout

OpenClaw drains any pending runtime trajectory rows during agent cleanup. The
default cleanup timeout is 10,000 ms. On slow disks or large stores, set
`OPENCLAW_TRAJECTORY_FLUSH_TIMEOUT_MS` before starting OpenClaw:

```bash
export OPENCLAW_TRAJECTORY_FLUSH_TIMEOUT_MS=30000
```

This controls when OpenClaw logs an `openclaw-trajectory-flush` timeout and
continues; it does not change the trajectory size caps. To tune all agent
cleanup steps that do not pass an explicit timeout, set
`OPENCLAW_AGENT_CLEANUP_TIMEOUT_MS`.

## Privacy and limits

Trajectory bundles are for support and debugging, not public posting. OpenClaw
redacts sensitive values before writing export files:

- credentials and known secret-like payload fields
- image data
- local state paths
- workspace paths, replaced with `$WORKSPACE_DIR`
- home directory paths, where detected

The exporter also bounds input size:

- runtime capture: the live capture is a rolling window capped at 10 MiB, dropping the oldest events to make room for new ones; export accepts up to 50 MiB of runtime data
- session (transcript) sources: 50 MiB, whether read from the SQLite transcript store or a session file
- runtime events per export: 200,000
- total exported events: 250,000
- persisted runtime records are capped at 256 KiB each; oversized events that cannot be split are truncated

Large prepared conversation snapshots use bounded internal records when the
whole group fits the existing capture window. Export reassembles complete,
hash-matching groups before redaction. Missing or evicted records leave explicit
partial markers. A single oversized message and existing field limits still
truncate normally. A reconstructed export event can span several stored records;
this does not recover data discarded by earlier captures.

Older readers that can open the same database do not reconstruct these groups.
Their exports include separate redacted snapshot fragments and a partial
completion event. Their session tail output also counts and displays fragment
rows. Use the current exporter for a complete snapshot. This format behavior
does not guarantee database compatibility when rolling back across other schema
changes.

The general runtime string limit is 65,536 UTF-16 code units (JavaScript string
length). Longer strings are replaced with an explicit truncation marker.
Field-specific bounds and the separate event byte limit still apply, including
UTF-8 and JSON escaping overhead.
Export masks secrets and local paths without shortening text to the generic
support-message preview length. Text discarded during capture is not recovered.

Runtime capture preserves structured results within its field limits, including
explicit truncation markers. If a tool result exceeds the event size limit,
capture keeps its tool identity and outcome while dropping oversized payload
fields.

The source byte limits are checked before parsing events. Runtime sources use
UTF-8 JSONL size, including separators between rows, regardless of the database
encoding. Runtime event counts are checked before decoding payloads.
Oversized sources fail with a size error before an export bundle is created.

These are per-source limits, not a bound on total process memory. Parsing,
projection, redaction, and output serialization can retain additional copies;
large exports can still require more memory than their source size.

Review bundles before sharing them outside your team. Redaction is best-effort
and cannot know every application-specific secret.

## Troubleshooting

If the export has no runtime events:

- confirm OpenClaw was started without `OPENCLAW_TRAJECTORY=0`
- run another message in the session, then export again
- inspect `manifest.json` for `runtimeEventCount`

If the command rejects the output path:

- use a relative name like `bug-1234`
- do not pass `/tmp/...` or `~/...`
- keep the export inside `.openclaw/trajectory-exports/`

If the export fails with a size error, a transcript or runtime source — the
SQLite store or a file — exceeded the export safety limits above. Start a new
session or export a smaller reproduction.

## Related

- [Diffs](/tools/diffs)
- [Session management](/concepts/session)
- [Exec tool](/tools/exec)
- [Codex runtime behavior](/plugins/codex-harness/runtime-behavior)
