---
summary: "Optional Workboard boards for agent-owned cards and rule-based session views"
read_when:
  - You want a Kanban-style workboard in the Control UI
  - You are enabling or disabling the bundled Workboard plugin
  - You want to track planned agent work without an external project manager
  - You want sessions grouped by session status, observer health, and pull-request state
title: "Workboard plugin"
doc-schema-version: 1
---

Workboard adds an optional Kanban-style board to the [Control UI](/web/control-ui).
It has two kinds of board:

- **Cards** boards track agent-sized work, with links to each card's task, run, and session.
- **Sessions** boards group existing sessions into columns using rules.

Workboard tracks local work for one OpenClaw Gateway. It does not replace GitHub
Issues, Linear, or Jira.

## Enable it

Workboard is bundled but disabled by default. In the Control UI, open **Plugins**,
select **Workboard**, then **Lifecycle**, and turn it on. Or use the CLI:

```bash
openclaw plugins enable workboard
openclaw dashboard
```

Enablement applies to a running Gateway automatically. The Workboard tab appears in
the navigation after the plugin loads. See
[Apply changes and inspect](/plugins/manage-plugins#apply-changes-and-inspect).

## Configuration

Workboard has no plugin-specific config:

```json5
{
  plugins: {
    entries: {
      workboard: {
        enabled: true,
        config: {},
      },
    },
  },
}
```

To turn it off, run `openclaw plugins disable workboard`.

## Storage recovery

If a storage worker fails, Workboard reopens its store on the next call. An operation
already in flight can report a failure or an unknown outcome and is not replayed, so
check the board before you retry. No Gateway restart is needed once the underlying
storage problem is fixed.

## Board appearance

- **Create:** choose **New board**, then **Cards** (the default) or **Sessions**. A board's kind is permanent.
- **Pin:** right-click a board in the sidebar, or press **Shift+F10** on its link, to **Pin to sidebar** or **Unpin from sidebar**. Drag pins to reorder them. Boards you create are pinned automatically.
- **Edit:** **Edit board** changes the name, icon, and color. **Reset to default** clears the icon and color when you save.
- **Delete:** the same menu offers **Delete board…** for boards with no active or archived cards.
- **Archive a card:** use **Archive card**. To restore it, turn on **Filters → Show archived**, open the card menu, and choose **Restore from archive**.

With more than one board, use the **Board** filter. Each board has a bookmarkable
page at `/workboard/<boardId>`; `/workboard?board=<boardId>` still redirects there.
Cards without a board id belong to the `default` board.

### Automation link

A board can reference an automation job (`automationJobId`) that categorizes its cards.
Matching session events trigger that job, at most once every 60 seconds per board, in
addition to its own schedule. Disabled automations are not triggered. To remove the link,
open **Edit board** and select **Unlink**, or send `"automationJobId": null` to
`workboard.boards.upsert`. Deleting the board does not delete the automation.

## Sessions board

A Sessions board shows where your conversations stand without creating cards. By default it
includes sessions, including subagents, from all configured agents with activity in the last
72 hours. It excludes archived, automation (cron), system, home, and dock sessions. Draft and
incognito sessions never appear.

- Open a tile to continue its conversation. A tile shows the agent, run state, observer headline, up to four pull requests, and recent activity.
- **Hide from this board** in the tile menu hides a session for everyone on this board. To show it again, ask the Board agent.
- **Load more sessions** appears when more than 100 sessions match.

Under **Edit board**, choose optional session types and edit column labels, colors,
descriptions, order, and the fallback column. These settings apply to everyone. Under
**Advanced**, limit the board to **Only selected sessions**, or filter by sidebar group, linked
project, or title text. Filters apply together.

**People filter:** choose **Everyone** (the default), **Involving me**, or a person. This choice
is yours only and does not change the shared board.

New Sessions boards use these columns, in this order:

| Column      | Rule                                                              |
| ----------- | ----------------------------------------------------------------- |
| Needs input | Observer health is `waiting-on-user`.                             |
| Stuck       | Observer health is `stuck` or `failed`, or run state is `failed`. |
| Working     | Run is active.                                                    |
| In review   | A pull request is open or draft.                                  |
| Merged      | A pull request is merged.                                         |
| Done        | Observer health is `done`. This is also the fallback column.      |

Placement uses an operator pin, then the first matching column, then the fallback column. Drag a
session to another column to pin it there. If a pinned column is removed, the rules apply again.

Run state comes from live runs. Health exists only for sessions someone watched in the Control UI.
Failed pull-request reads keep the last known state and retry after one minute, backing off to
15 minutes. Sessions with no known facts use the fallback column with reason `facts-unavailable`.

### Board agent

**Board agent** opens a conversation beside the board that can change columns, rules, scope, and pins.
It stays out of session lists and people counts. It uses these tools:

| Tool                              | Arguments and behavior                                                                                                        |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `workboard_sessions_board_read`   | Optional `boardId`; returns board, columns, sessions, and any warning.                                                        |
| `workboard_sessions_board_update` | Optional `boardId`, plus `columns` or `scope`. `columns` replaces the complete ordered list; retain ids when renaming labels. |
| `workboard_sessions_board_move`   | Optional `boardId`, required `sessionKey` and `columnId`; pins that session's placement.                                      |

Every agent has these three tools once the plugin is enabled, with no `tools.allow` entry. They follow the
calling agent's [session-tool visibility](/concepts/session-tool), including `tools.sessions.visibility` and
`tools.agentToAgent`. Omit `boardId` only when exactly one Sessions board exists.

### Columns and scope

A board has 2–12 columns. Each has a unique lowercase slug id (1–48 characters), a label (1–60), a
description (1–400), and an optional color. Exactly one column must have `fallback: true`.

`match` accepts one rule or an any-of array, such as `[{health:["stuck","failed"]},{run:["failed"]}]`. Every field
in a rule must match; values within a field are alternatives.

| Rule field    | Values                                                                    |
| ------------- | ------------------------------------------------------------------------- |
| `health`      | Observer health, such as `waiting-on-user`, `stuck`, `failed`, `done`     |
| `run`         | `active`, `idle`, `failed`                                                |
| `pullRequest` | `none`, `open`, `draft`, `merged`, `closed`. Unknown state is not `none`. |
| `archived`    | Archive state                                                             |

| Scope field                                           | Default | Description                                               |
| ----------------------------------------------------- | ------- | --------------------------------------------------------- |
| `agentIds`                                            | all     | Included agents                                           |
| `includeSessionKeys`                                  | all     | Only these sessions. An empty array selects none.         |
| `hiddenSessionKeys`                                   | none    | Hidden sessions, up to 500                                |
| `group`, `projectId`                                  | unset   | Exact match. An empty `group` matches ungrouped sessions. |
| `titleContains`                                       | unset   | Case-insensitive title text                               |
| `includeSubagents`                                    | `true`  | Include subagent sessions                                 |
| `includeArchived`, `includeAutomation`, `includeHome` | `false` | Include those session types                               |
| `maxAgeHours`                                         | 72      | Activity window                                           |

A scope update replaces the whole scope: read the board first and keep the fields you are not changing.

Sessions boards never hold cards. Deleting one removes its pins but no sessions.

## Card fields

| Field       | Values                                                                                                        |
| ----------- | ------------------------------------------------------------------------------------------------------------- |
| `title`     | required, up to 180 characters                                                                                |
| `notes`     | optional, up to 4000 characters                                                                               |
| `status`    | `triage`, `backlog`, `todo`, `scheduled`, `ready`, `running`, `review`, `blocked`, `done`                     |
| `priority`  | `low`, `normal`, `high`, `urgent`                                                                             |
| `labels`    | free-form strings, up to 40 characters each; only the first 12 distinct labels are kept                       |
| `agentId`   | optional assigned agent                                                                                       |
| linked refs | optional task, run, session, or source URL                                                                    |
| `execution` | optional metadata for a Codex/Claude run started from the card (engine, mode, model, session, run id, status) |
| `parents`   | on create: up to 20 card ids or unique prefixes, up to 120 characters each                                    |
| `skills`    | on create: up to 20 entries, up to 80 characters each                                                         |
| comments    | up to 2000 characters each                                                                                    |

Values over a length limit are rejected, for example `labels must be 40 characters or fewer.` Create and update
RPCs also reject unsupported top-level `metadata` keys.

Cards also keep attempts, comments, links, proof, artifacts, attachments, worker logs, claims, diagnostics,
notifications, and these recent events:

| Metadata      | Values                                                                                                                                                                                                                                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| recent events | `created`, `edited`, `moved`, `linked`, `specified`, `decomposed`, `claimed`, `heartbeat`, `execution_updated`, `attempt_started`, `attempt_updated`, `comment_added`, `link_added`, `proof_added`, `artifact_added`, `attachment_added`, `diagnostic`, `notification`, `dispatch`, `orchestration`, `protocol_violation`, `archived`, `unarchived`, `stale` |

The open tab reloads cards when they change; **Refresh** reloads manually. Card search, filters, and counts apply to
loaded cards, so use **Load more cards** until all are loaded before you reorder them.

## Starting work from a card

- **Run Claude** / **Run OpenAI** starts a task-tracked agent run, sends the card prompt, and marks the card `running`. Claude runs use `anthropic/claude-sonnet-4-6`. OpenAI runs use `openai/gpt-6-astra`.
- **Open Claude** / **Open OpenAI** creates a linked session without sending the prompt, for manual work. It clears any schedule and moves a `scheduled` card to `todo`.

These actions need an unlinked card without an active or unresolved task. Workboard links the run and session to the card
and records each attempt. If the link cannot be saved at once, the action still opens the session; do not start another
worker.

## Agent tools

Except for the three Sessions board tools, agents need Workboard tools allowed. Add the plugin id to allow all of them,
or list tool names or a pattern such as `workboard_*`:

```json5
{
  agents: {
    entries: {
      main: {
        tools: { alsoAllow: ["workboard"] },
      },
    },
  },
}
```

Workers that Workboard starts from a card do not need this. Each gets `workboard_heartbeat`, `workboard_complete`, and
`workboard_block` for its card.

| Tool                                                                                                                                             | Purpose                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `workboard_list`                                                                                                                                 | List compact cards with claim/diagnostic state; optional board filter.                                                        |
| `workboard_read`                                                                                                                                 | Return one card plus bounded worker context.                                                                                  |
| `workboard_create`                                                                                                                               | Create a card with optional parents, tenant, skills, board, workspace metadata, idempotency key, runtime limit, retry budget. |
| `workboard_link`                                                                                                                                 | Link a parent to a child card. See [Dependency promotion](#dependency-promotion).                                             |
| `workboard_claim`                                                                                                                                | Claim a card for the calling agent; moves `backlog`/`todo`/`ready` into `running`.                                            |
| `workboard_heartbeat`                                                                                                                            | Refresh the claim heartbeat during a longer run.                                                                              |
| `workboard_release`                                                                                                                              | Release the claim. Pass `status` to pause or hand off; otherwise the status stays, including `running`.                       |
| `workboard_complete` / `workboard_block`                                                                                                         | Finish with a summary, proof, artifacts, and created-card manifest, or block with a reason.                                   |
| `workboard_attachment_add` / `workboard_attachment_read` / `workboard_attachment_delete`                                                         | Manage small card attachments.                                                                                                |
| `workboard_worker_log` / `workboard_protocol_violation`                                                                                          | Record worker log lines, or block a card when a worker stops without completing or blocking it.                               |
| `workboard_board_create` / `workboard_board_archive` / `workboard_board_delete`                                                                  | Manage boards.                                                                                                                |
| `workboard_runs`                                                                                                                                 | Return a card's run-attempt history.                                                                                          |
| `workboard_specify`                                                                                                                              | Turn a rough triage/backlog card into a clarified `todo` card.                                                                |
| `workboard_decompose`                                                                                                                            | Split a parent card into linked children; can complete the parent.                                                            |
| `workboard_notify_subscribe` / `workboard_notify_list` / `workboard_notify_events` / `workboard_notify_advance` / `workboard_notify_unsubscribe` | Manage notification subscriptions. Event reads are replay-safe; `advance` moves the durable cursor.                           |
| `workboard_boards` / `workboard_stats`                                                                                                           | Inspect boards and queue stats.                                                                                               |
| `workboard_promote` / `workboard_reassign` / `workboard_reclaim`                                                                                 | Recover or hand off stuck work. No claim token needed.                                                                        |
| `workboard_comment` / `workboard_proof`                                                                                                          | Add handoff notes or attach proof/artifact references.                                                                        |
| `workboard_verify`                                                                                                                               | Record a checker's conclusion. See [Verification](#verification).                                                             |
| `workboard_unblock`                                                                                                                              | Move blocked work back to `todo`.                                                                                             |
| `workboard_move`                                                                                                                                 | Move a card to another status; claimed cards require the caller's agent claim scope.                                          |
| `workboard_dispatch`                                                                                                                             | Run dependency promotion and stale-claim cleanup without starting workers.                                                    |

- **Claims:** other agents cannot change a claimed card without the token that `workboard_claim` returns once. Everywhere else the token shows as `[redacted]`.
- **Partial failures:** linking and decomposition save one card at a time and do not roll back. Inspect the board before you retry.
- **Promotion** only moves `todo` to `ready`. Use `workboard_unblock` first for blocked cards. `force` bypasses only dependency or schedule holds.
- **Proof** is worker-reported, not independent verification. `workboard_proof` returns a `proofId`; pass it to `workboard_complete` to resolve that record. Without it, completion appends a new proof.
- **Completion** fails without changing the card if its proof, artifacts, or notification do not validate. Run IDs can have up to 512 characters.

### Verification

`workboard_verify` records `scope` (what was checked), `outcome` (`confirmed`, `disputed`, or `inconclusive`), and
optionally a `proofId`, `artifactId`, or `runId`, a note, and an http(s) URL. Workboard adds `checkerId` and sets
`checkedOwnWork` when the caller is the card's assignee, session, or claim owner. `false` does not establish independence.

Verifications are evidence only. They never block completion, and a `disputed` one leaves a `done` card `done`. A card keeps
its 4 newest within its 24 KiB metadata budget; `workboard_verify` returns an error when a new one cannot fit.

## Dispatch

One dispatch pass:

1. Promotes dependency-ready cards.
2. Blocks expired claims or timed-out runs.
3. Marks board-configured triage cards as orchestration candidates.
4. Claims a small batch of ready cards and starts worker runs through the Gateway subagent runtime.

The result shows the counts and the first start failure. A card marked for planning is not yet specified or decomposed.

### Dependency promotion

With open parents, `backlog` and `triage` children become `todo`. When all parents are `done`, eligible children move to
`ready`. Blocked children are skipped until `workboard_unblock`. A future `scheduledAt` holds the card in `scheduled` until the
next dispatch at or after that time. A `scheduled` card without `scheduledAt` stays scheduled until you open a session from it.

### Workspace access

Workspace paths follow the caller's filesystem authority, at assignment and again at dispatch:

- Gateway clients with `operator.write` can use configured agent workspaces.
- `operator.admin` clients can use other host checkouts.
- Sandboxed agent tools use their sandbox workspace access.
- Unsandboxed workspace-only tools use their configured workspace root.

Re-save the workspace of an older card if an error says its authority is unknown.

Unless the caller has full host access, the repository root must exactly match the target agent's workspace, and a worktree
request becomes a directory workspace. The target worker must use a writable, non-shared Docker sandbox for that workspace, with no
elevated execution, host/node exec overrides, or unclassified plugin and MCP tools.

### Worker selection

Each pass starts **at most 3 workers by default**, ordered by priority, position, then creation time. Each agent may hold one active
card at a time across all boards. Raise this per board with `maxActivePerOwner` (1 to 20). Unassigned cards share one owner,
`workboard-dispatcher`. A card is active while it is `running`, its run is running, or its claim has not expired. Archived, claimed, and
non-`ready` cards are never selected.

Repeated dispatches of a card reuse the same session:

- Assigned cards: `agent:<agentId>:subagent:workboard-<boardId>-<cardId>`
- Unassigned cards: `subagent:workboard-<boardId>-<cardId>`, on the configured default agent

If a worker does not start, read `startFailures` in `openclaw workboard dispatch --json`:

| Failure                    | Fix                                                                                                                                                                          |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace refused          | The card stays `ready`. Select a workspace that meets the [workspace rules](#workspace-access).                                                                              |
| Target policy refused      | The card stays `ready`. Check the agent with [sandbox explain](/cli/sandbox), then use a compatible sandboxed target. Recreate the sandbox if its Docker settings are stale. |
| Worker session is archived | Restore the worker session.                                                                                                                                                  |
| Failed after the claim     | The card is blocked and the reason is in its comments and under **Details → Technical details**.                                                                             |

To pause scheduled dispatch for a card, archive it and restore it later.

### Entry points

Dispatch from the Control UI, `openclaw workboard dispatch`, or `/workboard dispatch` in a channel. If the CLI cannot reach a local
Gateway, it runs data-only dispatch: it promotes dependencies, cleans stale claims, and blocks timed-out runs, but starts no workers. It does
not do this when you pass `--url`/`--token`, when a remote Gateway is configured (`OPENCLAW_GATEWAY_URL` or `gateway.mode: remote`), or on auth,
permission, and validation failures.

Board metadata can also set `autoDecompose`, `autoDecomposePerDispatch`, `defaultAssignee`, and `orchestratorProfile`. OpenClaw passes these
to workers as intent; agents still specify and decompose cards with the Workboard tools.

## CLI and slash command

```bash
openclaw workboard list [--board <id>] [--status <status>] [--include-archived] [--json]
openclaw workboard create "Fix stale card lifecycle" --priority high --labels bug,workboard
openclaw workboard show <card-id> [--json]
openclaw workboard move <card-id> --status <status> [--json]
openclaw workboard dispatch [--board <id>] [--json]
```

`list` hides archived cards unless you pass `--include-archived`; `--json` always includes them. `show` and `move` accept an unambiguous
id prefix.

<Warning>
`list`, `create`, `show`, and `move` access local plugin state directly. Stop the Gateway before `create`, `move`, or data-only dispatch; while it
runs, use the Control UI or Gateway RPC for changes. Loading the plugin can also upgrade the local database, even for `list` and `show`, so run
the first command after an update with the Gateway stopped. A connection error does not prove that the Gateway stopped.
</Warning>

See [Workboard CLI](/cli/workboard) for full flags and JSON output.

`/workboard list`, `/workboard show <card-id>`, `/workboard create <title>`, `/workboard move <card-id> --status <status>`, and
`/workboard dispatch` mirror the CLI. Any authorized command sender can list and show. Create, move, and dispatch require owner status on chat
surfaces, or a Gateway client with `operator.write`/`operator.admin`.

## Session lifecycle sync

Use **Add to Workboard** in a session's header or the Sessions tab to capture it as a card. Its header then shows the linked card's title and
status; select it to open the card.

While a card is active, its status follows the linked session, even with no browser open:

| Linked session state                  | Card status |
| ------------------------------------- | ----------- |
| active                                | `running`   |
| completed                             | `review`    |
| failed, killed, timed out, or aborted | `blocked`   |

**Manual review states win.** Moving a card to `review`, `blocked`, or `done` stops auto-sync for that card until you move it back to `todo` or
`running`.

- A session that stops reporting activity marks the card `stale`.
- A failed run releases the worker's claim, so the card can be dispatched again.
- Archived sessions still update their cards.
- **Stop** on a live linked card aborts the run and marks the card `blocked`.

If a card shows **Session state unknown** or **Session unavailable**, use **Refresh**. For **Session link ambiguous**, choose an exact session in
**Edit card**. To start fresh, clear the link there; **Start** stays unavailable while the old task is active or unresolved. Changing a card's
assignee does not change its session's owner.

<a id="dashboard-workflow" />

## Control UI workflow

1. Create a card, or capture a session with **Add to Workboard**. Templates (`bugfix`, `docs`, `release`, `pr_review`, `plugin`) prefill the title, notes, labels, and priority.
2. Drag the card between columns, or focus its status control and use the menu or ArrowLeft/ArrowRight.
3. Start the card, and open its session while the agent works.
4. Lifecycle sync moves the card to `review` or `blocked`. Move it to `done` when you accept the work.

In bulk edits, the label modes are Keep unchanged, Add, Replace (empty clears labels), and Remove. Commas are part of a label, not a separator.

### Session-board widgets

The agent can pin three native widgets to a [session dashboard](/web/dashboards) with its `dashboard` tool, using
`content: { kind: "plugin", pluginKind, props }`:

- `workboard:card` with `props: { cardId }`: one card with its status control, priority, and agent.
- `workboard:board` with optional `props: { boardId }`: the full Kanban board.
- `workboard:mini` with optional `props: { boardId, limit }`: per-status counts plus the top ready/running cards.

Without `boardId`, the board widgets cover every board.

Granted HTML dashboard widgets can use the read bindings `workboard.cards.list`, `workboard.stats`, and `workboard.boards.list`, and the action verb
`workboard.dispatch` (see [plugin capability declarations](/web/dashboard-architecture#plugin-capability-declarations)).

## Diagnostics

| Kind                        | Condition                                                                      |
| --------------------------- | ------------------------------------------------------------------------------ |
| `stranded_ready`            | Assigned `todo`/`backlog`/`ready` card not updated in over 1 hour.             |
| `running_without_heartbeat` | `running` card with no claim heartbeat or execution update in over 20 minutes. |
| `blocked_too_long`          | `blocked` card not updated in over 24 hours.                                   |
| `repeated_failures`         | Card's tracked failure count reaches 2 or more.                                |
| `missing_proof`             | `done` card with no proof, artifacts, or attachments.                          |
| `orphaned_session`          | `running` card with a `sessionKey` but no `execution` metadata.                |
| `archived_but_active`       | Archived card remains in any non-`done` lifecycle status.                      |

## Permissions

Gateway RPC methods live under `workboard.*`:

| Scope            | Methods                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `operator.read`  | `cards.list`, `cards.export`, `cards.diagnostics`, attachment list/get, notification event reads, `boards.list`, `cards.stats`, `cards.runs`, `sessionsBoard.read`                                                                                                                                                                                                                                                                                    |
| `operator.write` | `cards.diagnostics.refresh`, create/captureSession/update/move/delete/comment/link/linkDependency/proof/artifact, attachment add/delete, worker log, protocol violation, claim/heartbeat/release/promote/reassign/reclaim/complete/block/unblock/start, `cards.dispatch`, `cards.bulk`, archive, `boards.upsert`/`archive`/`delete`, `cards.specify`/`decompose`, notification subscribe/delete/advance, `sessionsBoard.update`, `sessionsBoard.move` |

No method requires `operator.admin`; an admin scope only widens accepted host paths.

### API notes

- **Guarded writes:** `workboard.cards.update`, `workboard.cards.move`, `workboard.cards.archive`, and `workboard.cards.delete` accept an optional `expectedUpdatedAt`, the `updatedAt` of the card you read. If the card changed, the request fails with `workboard_conflict` and returns the latest card in `error.details.card` (`error.details.type` is `workboard_card_conflict`).
- **Paging:** `workboard.cards.list` and `workboard.sessionsBoard.read` return up to 100 entries. Pass `nextCursor` as `after` with the same query for the next page; the last page omits it. Sessions also return a `total`. For cards the cursor is a `{ position, createdAt, id }` object, for sessions a string.
- **Change checks:** the first page returns `revision`. Repeat the query with `{ sinceRevision: revision }` to get `{ unchanged: true, revision }` when nothing changed.
- **Change events:** `plugin.workboard.changed` carries `revision`, `cardsRevision`, and `sessionsRevision`.
- **Card filters:** `workboard.cards.list` accepts `boardId` and `sessionKey` (cards linked directly, through their execution, or through a recorded attempt or event).
- **Sessions boards:** create one with `workboard.boards.upsert` and `kind: "sessions"`, or `workboard_board_create`. `workboard.sessionsBoard.read`, `.update`, and `.move` require `boardId`. Update takes a `patch` object, which can include the dock's `agentSessionKey`; move also needs `sessionKey` and `columnId`. Read accepts `view: { agentId?: string, involvingMe?: boolean, involvingProfileId?: string, includePeople?: boolean }`.
- **Appearance:** in `workboard.boards.upsert`, an omitted, `null`, or empty `icon` or `color` keeps the current value. To clear them, send `clearAppearance: ["icon", "color"]`.

## Storage

Workboard stores boards, cards, attachments, run attempts, and notifications in its own SQLite database under the OpenClaw state
directory. A card export omits attachment contents. Session transcripts stay in the normal session store.

If you roll back to a release without Sessions boards, each one shows as an empty Cards board. Do not add cards to it: they are rejected once
the newer release runs again.

Installations with Workboard data from before July 2026 must upgrade through OpenClaw `2026.9.7` and run `openclaw doctor --fix` before
upgrading to the latest version.

## Troubleshooting

**The tab says Workboard is unavailable**

```bash
openclaw plugins inspect workboard --runtime --json
```

If `plugins.allow` is configured, add `workboard` to it. If `plugins.deny` contains `workboard`, remove it.

**Cards do not save**

Confirm the browser connection has `operator.write` access.

**Starting a card does not open the expected session**

Check the card's agent id and linked session, then open Sessions or Chat to inspect the run state.

**Dispatch does not start a worker**

Confirm there is at least one `ready` card without an active claim:

```bash
openclaw workboard list --status ready
```

If the CLI reports data-only dispatch, start the Gateway and retry. If the same agent already holds as many active cards as `maxActivePerOwner`
allows, finish, block, or release that work, or raise the limit. For other failures, see [Worker selection](#worker-selection).

## Related

- [Control UI](/web/control-ui)
- [Workboard CLI](/cli/workboard)
- [Plugins](/tools/plugin)
- [Manage plugins](/plugins/manage-plugins)
- [Sessions](/concepts/session)
- [Managed worktrees](/concepts/managed-worktrees)
