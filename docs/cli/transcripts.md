---
summary: "CLI reference for `openclaw transcripts` (list, show, and export stored transcripts)"
read_when:
  - You want to read stored transcript summaries from the terminal
  - You need the path to a transcripts markdown summary
  - You want an agent or the Control UI to read past meeting notes
  - You want to browse meetings or configure capture in the Control UI
title: "Transcripts CLI"
---

# `openclaw transcripts`

Read and export stored meeting transcripts and notes.

Meeting capture is on by default. [Google Meet](/plugins/google-meet),
[Microsoft Teams](/plugins/teams-meetings), [Slack huddles](/plugins/slack-huddles),
and [Zoom](/plugins/zoom-meetings) meetings that OpenClaw joins are captured
automatically. To turn capture off, see [Configuration](#configuration).

## Commands

For `path`, choose at most one of `--dir`, `--metadata`, or `--transcript`.
Combining them exits with status `1` without exporting files.

```bash
openclaw transcripts list
openclaw transcripts show <session>
openclaw transcripts show 2026-05-22/standup
openclaw transcripts path <session> --dir
```

| Command                       | Description                                   |
| ----------------------------- | --------------------------------------------- |
| `list`                        | List stored sessions.                         |
| `show <session>`              | Print the notes and export `summary.md`.      |
| `path <session>`              | Export `summary.md` and print its path.       |
| `path <session> --dir`        | Export all files and print their directory.   |
| `path <session> --metadata`   | Export `metadata.json` and print its path.    |
| `path <session> --transcript` | Export `transcript.jsonl` and print its path. |
| `--json`                      | Machine-readable output, for any subcommand.  |

`<session>` is the selector printed by `list`, such as `2026-05-22/standup`. A raw
session ID also works when only one capture matches. `show` and `path` exit with
status `1` when they cannot find the session.

If the session has no notes, `show` and the default `path` exit with status `1`
in text mode. Use [JSON output](#json-output) to check for missing notes in a
script. Use `path --metadata`, `path --transcript`, or `path --dir` to export
available artifacts before notes are ready.

If names are too long for the file system, `openclaw doctor --fix` repairs their
selectors.

## Output

`list` prints one tab-separated line per session: selector, start time, title,
summary path.

```text
2026-05-22/standup  2026-05-22T09:00:00.000Z  Weekly standup  /Users/user/.openclaw/transcripts/2026-05-22/standup/summary.md
```

Transcripts are stored in SQLite at `$OPENCLAW_STATE_DIR/state/openclaw.sqlite`.
`show` and `path` write copies here:

```text
$OPENCLAW_STATE_DIR/transcripts/YYYY-MM-DD/<session>/
  metadata.json
  transcript.jsonl
  summary.json
  summary.md
```

These files are exports. Editing or deleting them does not change the stored
meeting.

### JSON output

- `list --json`: `sessionId`, `selector`, `date`, `title`, `startedAt`,
  `stoppedAt`, `source`, `path`, `summaryPath`, `hasSummary`.
- `show --json`: session metadata, selector, directory, summary path, and summary
  text. When notes are missing, `summary` is `null`.
- `path --json`: the path and whether the file exists. A summary has
  `exists: false` until notes are saved.

## Read transcripts in the Control UI

Open the sidebar's pencil menu (**Edit pinned items**) and choose **Meetings**, or
go to `/meetings`. See [Control UI](/web/control-ui/settings#meetings-page).

- Search covers titles, session and source IDs, notes, and transcript text. You can
  filter by provider, account, agent, and start date (UTC).
- Each meeting has a **Summary** and a **Transcript** tab. Opening a meeting without
  notes generates them if you have write access.
- **Download Markdown** and **Download JSONL** work up to 4 MiB. For larger
  meetings, run `openclaw transcripts path <session> --dir` on the Gateway host.

Reading needs `operator.read` and permission to read the shared archive. Changing
capture settings needs `operator.admin`.

<a id="missing-summaries"></a>

## How notes are made

During a meeting, notes are updated about every five minutes when there is new
speech. Final notes are saved when capture stops. They include an overview,
participants, decisions, action items, risks, and the transcript.

Notes use the agent's utility model, then its primary model. If no model works,
OpenClaw saves simpler rule-based notes. Notes saved during a Gateway shutdown are
also rule-based. The model reads at most 48,000 characters, so the middle of a long
meeting can be missing from its notes. The full transcript is always kept.

To regenerate notes, ask an agent to use the `transcripts` tool's `summarize`
action.

If a session has no summary, it is still active, no speech was captured, or the
provider failed while stopping. Check the transcript with
`openclaw transcripts path <session> --transcript`.

If an export fails, fix the destination and run `show` or `path` again. The stored
notes are safe.

For an old session that belongs to no account, or whose provider was removed, run
a local agent turn:

```bash
openclaw agent --agent <owning-agent-or-main> --local --message \
  "Use transcripts summarize for session <session>."
```

<a id="tool-selectors"></a>

## Agent tool

Agents use the `transcripts` tool to read past meetings and to start, stop, or
import captures. Operators can read all meetings on the Gateway. People on a
channel can read only what that channel's provider allows; for Discord voice, that
is their own server.

| Parameter                                                                | Used by                     | Notes                                                                          |
| ------------------------------------------------------------------------ | --------------------------- | ------------------------------------------------------------------------------ |
| `action`                                                                 | all                         | Required. `list`, `show`, `status`, `start`, `stop`, `import`, or `summarize`. |
| `title`, `providerId`, `accountId`, `guildId`, `channelId`, `meetingUrl` | `start`, `import`           | `providerId` defaults to `manual-transcript`                                   |
| `sessionId`                                                              | `start`, `import`           | Optional fixed ID; must be unique within the day                               |
| `transcript`, `speakerLabel`                                             | `import`                    | `transcript` is required                                                       |
| `selector` or `sessionId`                                                | `stop`, `summarize`, `show` | Never both; prefer `selector`                                                  |
| `limit`, `offset`                                                        | `list`                      | `limit` 1-50, default 20                                                       |

```json validate=false
{ "action": "show", "selector": "2026-05-22/notes-room-one" }
```

- `list` checks at most 200 meetings per call. When `details.nextOffset` is
  present, call again with it as `offset`, even if the page was empty.
- `show` returns at most 12,000 characters. Use the CLI for the full notes.
- `status` lists active captures. It does not prove that audio is being recorded. For a capture under `pendingFinalization` or with
  `cleanupPending: true`, call `stop` again.

## Gateway and Control UI reads

| Method                  | Parameters                                                                                                                                             | Result                                                                                                                 |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `transcripts.list`      | Optional `limit` (1–200, default 50), `cursor`, `query`, exact `providerId`/`accountId`/`agentId`, and `startedAfter`/`startedBefore` date-time bounds | Newest-first `sessions` and `nextCursor`.                                                                              |
| `transcripts.get`       | Required `selector`; optional `includeUtterances`, `limit` (1–100, default 50), `cursor`, and utterance `query`                                        | One `session`, stored `summary`, optional `utterances`, and `nextCursor`.                                              |
| `transcripts.summarize` | Required `selector`                                                                                                                                    | Generates missing notes and returns the same `session` and `summary` shape. Existing notes are kept.                   |
| `transcripts.export`    | Required `selector` and `format` (`markdown` or `jsonl`)                                                                                               | A base64-encoded file with `filename`, `mimeType`, and `sizeBytes`. Limited to 4 MiB.                                  |
| `transcripts.status`    | None                                                                                                                                                   | Capture enablement, provider availability, configured-source health, active captures, and the latest saved transcript. |

Read methods need `operator.read`; `transcripts.summarize` needs `operator.write`.
Any reader can see all meetings on the Gateway, and an agent filter does not limit
access. Use separate Gateways when readers must be isolated.

- `startedAfter` is inclusive and `startedBefore` is exclusive.
- A cursor is valid only for the same query and filters. A null `nextCursor` means
  the end.
- `transcripts.get` returns utterances only with `includeUtterances: true`. Pass
  `limit` to page through complete text. Without `limit`, `cursor`, or `query` you
  get the latest 2,000 utterances, each cut to 4,000 characters.
- List, status, and paged responses are limited to 1 MiB.
- Pages and JSONL use the order in which speech arrived. Markdown is sorted by
  speech time.
- Browser and RPC exports leave out private provider metadata and file paths. Meeting
  URLs keep only the origin and path.

See [Gateway protocol](/gateway/protocol).

## Configuration

Edit these settings in **Settings → Communications → Meeting capture**, or in the
config file. They apply without a Gateway restart.

| Key                     | Type    | Default | Description                                                                                      |
| ----------------------- | ------- | ------- | ------------------------------------------------------------------------------------------------ |
| `transcripts.enabled`   | boolean | `true`  | Automatic meeting notes, the `transcripts` tool, and auto-start sources. `false` stores nothing. |
| `transcripts.autoStart` | array   | none    | Sources to capture without joining a meeting first.                                              |

Fields of an `autoStart` entry:

| Field          | Default           | Description                                                                                         |
| -------------- | ----------------- | --------------------------------------------------------------------------------------------------- |
| `providerId`   | required          | `discord-voice` is the bundled source that supports auto-start.                                     |
| `guildId`      | required, Discord | Discord server ID.                                                                                  |
| `channelId`    | required, Discord | Discord voice channel ID.                                                                           |
| `accountId`    | see below         | Key under `channels.discord.accounts`.                                                              |
| `title`        | none              | Meeting title.                                                                                      |
| `sessionId`    | generated         | Fixed ID. Ignored with `whenOccupied`.                                                              |
| `whenOccupied` | `false`           | `false` captures from Gateway start until stopped. `true` captures one meeting per occupied period. |

```json
{
  "transcripts": {
    "enabled": true,
    "autoStart": [
      {
        "providerId": "discord-voice",
        "accountId": "work",
        "guildId": "1234567890",
        "channelId": "2345678901",
        "whenOccupied": true
      }
    ]
  }
}
```

You can omit `accountId` when only one Discord account has voice enabled, or when
`channels.discord.defaultAccount` names an account that has it. Otherwise the entry
is rejected.

With `whenOccupied: true`:

- Bots do not count. Capture stops 30 seconds after the last person leaves.
- If someone returns within 10 minutes of the stop, the same meeting continues.
- Use one entry per Discord account and server. A bot can be in only one voice
  channel per server, so later entries are skipped with a warning.

See [Discord meeting notes](/channels/discord/voice-transcripts#meeting-notes) for
a listen-only setup.

The meeting provider IDs are `google-meet`, `teams`, `slack-huddle`, and `zoom`.
They do not need an `autoStart` entry.

## Upgrading the legacy file store

Older releases stored transcripts as files under
`$OPENCLAW_STATE_DIR/transcripts/`. Import them with:

```bash
openclaw doctor --fix
```

Doctor moves the old files to a `transcripts.migrated-*` archive. Keep it until you
have checked the imported sessions.

## Related

- [CLI reference](/cli)
- [Meeting plugins](/plugins/meeting-plugins) — the plugins that capture these transcripts
