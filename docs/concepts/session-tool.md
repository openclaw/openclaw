---
summary: "Agent tools for session creation, cross-session status, recall, messaging, and sub-agent orchestration"
read_when:
  - You want to understand what session tools the agent has
  - You want to configure cross-session access or sub-agent spawning
  - You want to inspect spawned sub-agent status
title: "Session tools"
---

OpenClaw gives agents tools to work across sessions, inspect status, and orchestrate sub-agents.

`sessions_list`, `sessions_history`, `sessions_search`, `session_status`,
`sessions_send`, `sessions`, `sessions_create`, and `sessions_spawn` accept optional
`user` (an admitted participant's verified `requester_profile.id`). Omit it to use
the active execution's original requester, even after another person steers the
turn. Explicit selection uses that participant's authority; unknown or revoked
participants are rejected. New executions also require the selected person's
authenticated requester facts and resolve current applicable destination policy.
The initiating agent and parent execution remain unchanged. Children do not inherit
the parent's participant roster, and native delegation retains the original requester.

Selecting Bob does not establish that Bob requested or approved the action.
Message authors, execution authority, initiating agents, and actual approval
responses remain separate facts. Scheduled jobs and SDK/plugin runs without turn
participants retain their existing session access rules.

System continuations, including exec completion, subagent handoffs, and Goal turns,
keep the originating caller's current authority and policy. A guest's continuation
stays that guest; it never inherits the session owner's privileges. Unattributed
host events, including restart resume, use the session principal's current authority.
Access is checked again before effects. When no person has authority, a person must
resume the work before selecting a user. Cron retains its own authority rules.

## Available tools

| Tool                 | What it does                                                                |
| -------------------- | --------------------------------------------------------------------------- |
| `sessions`           | Manage visible sessions and organize session groups                         |
| `sessions_create`    | Create an independent session, optionally starting work                     |
| `sessions_list`      | List sessions with optional filters (kind, label, agent, archive, preview)  |
| `sessions_search`    | Search visible session transcripts and return matching excerpts             |
| `sessions_history`   | Read the transcript of a specific session                                   |
| `sessions_send`      | Run another session on the same Gateway and optionally wait                 |
| `conversations_list` | List stable external conversation addresses                                 |
| `conversations_send` | Send to one exact external conversation without running a local session     |
| `conversations_turn` | Send to one exact external conversation and wait for its correlated reply   |
| `sessions_spawn`     | Spawn an isolated sub-agent session for background work                     |
| `sessions_yield`     | End the current turn and wait for follow-up sub-agent results               |
| `subagents`          | List or cancel background work in this session tree                         |
| `session_status`     | Show a `/status`-style card and optionally set a per-session model override |

These tools are still subject to the active tool profile and allow/deny policy. `tools.profile: "coding"` includes the full session orchestration set. `tools.profile: "messaging"` includes session self-service, discovery, recall, cross-session messaging, external-conversation tools, and the complete spawn lifecycle (`sessions_spawn`, `sessions_yield`, and `subagents`). The task-suggestion tools `suggest_task` and `dismiss_task` require a client that supports task suggestions, such as the Gateway-backed TUI, and remain in the coding profile.

Group, provider, sandbox, and per-agent policies can still remove those tools after the profile stage. Use `/tools` from the affected session to inspect the effective tool list.

Session access denials are rendered from the same typed visibility decision
used by the enforcement boundary. When execution audit collection is enabled
for an admitted run, a private queued fact retains the evaluated policy inputs
and an installation-local opaque target reference, not the raw target session
key. Public inspection renders that generic fact as an unverified
`decision.record`; it does not claim a trusted reason or target display. A
successful session operation is not labeled `enforced` merely because its
mechanics succeeded.

For the same admitted run, create, fork, send, patch, reset, archive, restore,
and delete results can queue attribution-only generic facts. The private facts
distinguish committed or scheduled work from typed lifecycle conflicts and
definitive no-ops; their public display remains generic and unverified. Direct
Gateway sharing operations are outside this run-audit boundary.

## Creating an independent session

Use `sessions_create` when the user explicitly asks to start or
create a session or task, including “spin up a new task.” This creates a normal,
persistent visible session that the user can return to and steer independently.
It is not a supervised child and does not send a completion event to the caller;
do not yield expecting one.

- Supply a nonblank `message` to start the first turn, or omit it to create an idle session.
- Optional `label`, `agentId`, `cwd`, `group`, and `model` configure
  the new session. `user` selects the verified requester when needed, as described
  above. `agentId` defaults to the requesting agent; model selection follows a
  visible `sessions_spawn`. `group` selects a sidebar category, not execution parentage. The tool
  does not accept creator identity, role, key, parent, fork, spawn, or adoption fields.
- The result identifies the new `sessionKey` and `sessionId`. `runStarted` reports
  whether the first turn started; `runId` is present when available. If creation
  succeeds but startup fails, `runError` reports the failure and the session remains
  available. Inspect that session before retrying creation.

By default, `sessions_create` has the same authority as `sessions_spawn` with `visible: true`.
Any turn that can start a visible spawn can create a session, including a channel
turn from a sender without a linked operator profile. The new session records the
requesting session as its parent and inherits its sandbox requirement and permission
mode. By default it also inherits the requester's tool limits. For a different
configured agent, a [native target grant](/tools/subagents/tool-policy#delegate-tools-to-a-coding-agent)
can waive the requester's deny list. Waiving its local allowlist also requires
`delegateToolsWithoutOwnAllowlist: true`. The worker's rules and
all independent limits still apply. Agent targets, spawn depth, and child limits follow the same
`subagents` admission rules. Unlike a visible spawn, the session is not registered
as a supervised run. Its `sessions_send` reports are visible updates, not private
subagent coordination. This distinction is recorded when the session is created;
older sessions without that marker keep their existing classification. Create a
new independent session to use visible reports. Supervised `sessions_spawn`
coordination remains private. Later `sessions_send` messages from its creator
are peer messages, so an exact `NO_REPLY` returns `status: "no_reply"`; the
opening `message` still requires a result.

For an admitted, authenticated channel sender whose account and sender ID have no
linked profile, `sessions_create` ignores a supplied `user` and uses the same
contained creation path as an omitted `user`. It does not select the supplied
profile, borrow a session owner’s authority, or link the sender to that person.
Linked turns still validate explicit participants, including revocation. Missing
source context, known bot input, and later system or delegated turns do not gain
this fallback. Other session tools retain their existing selection rules.

The `sessions_create` definition stays in the session's tool catalog across turns.
The existing `sessions` management tool does not create sessions. The default
sandbox surface for an admitted non-owner with session-write authority includes
creation and renaming. Tool policy still applies.

Use `sessions_spawn` for actual delegated helpers. Hidden children are the default;
`visible: true` remains available for deliberately supervised child work the user
needs to revisit or steer. Use `suggest_task` for proactive, unrequested follow-up
proposals: it records a suggestion and starts nothing until accepted. An explicit request
to start work is not a suggestion request.

### Let one agent start sessions as you

**Dangerous.** A worker can use tools that you have denied to the agent that starts it.
Give this permission only to an agent you trust to act as you.

Start the Gateway with the ID of one existing agent you trust, such as `research`.
OpenClaw rejects agents whose creation record names another agent or a template
as the creator. If the record is missing, OpenClaw accepts your explicit choice
at startup. This includes agents installed with Template Add that have no such record.
After an unclean shutdown, OpenClaw inspects the selected agent’s database before
checking eligibility. Other agents can still finish inspection in the background.

```sh
openclaw gateway run --dangerously-allow-sessions-as-user research
```
The Gateway refuses to delete this agent while the option names it. To delete it,
restart the Gateway without the option first.


As an administrator, start from a top-level chat you created with that agent.
It must have no parent or spawning session. A chat an agent started on your
behalf cannot grant this permission again, even if it has no parent. A new
chat opened from another conversation can still have a parent. To create
a chat without one, run
this command and open the chat identified by the returned `key`.

```sh
openclaw gateway call sessions.create --admin --params '{"agentId":"research"}' --json
```

Ask the agent directly to start work. On eligible requests, `sessions_create`
starts a top-level session as you by default. The worker uses its own tools,
model and [new-session permission mode](/gateway/permission-modes#session-root-and-defaults)
from the first message. The agent can include a `message` or use the returned
`sessionKey` with `sessions_send` to send the brief later. Later sends still
follow [session visibility](#visibility) and messaging rules. A top-level
worker has no parent link, so `tree` visibility can leave it out of reach.
If the coordinator cannot message the worker later, include the brief in
`message` when creating the chat.

For both top-level chats and child chats, stopping the coordinator cancels
an opening message the worker hasn't accepted yet. A saved chat stays
available even if it's empty. Once the worker accepts the message, stop
the worker in its own chat to cancel the work.

If your coordinator plugin relies on a parent link for follow-ups or restart
recovery, leave the startup option off until the plugin can track workers by
the returned `sessionKey` and `sessionId`. With the option on, use `asUser: false`
to create a child session using normal delegation rules. The child keeps a
parent link. A named worker can still use tools the coordinator lacks if
the host grants them.

Omit `user` when acting as the owner. A coordinator running in a sandbox
cannot start a session as you. The same applies if someone steers the
coordinator during the turn or the request comes from another session.
In these cases, omitting `asUser` requests a child under normal delegation
rules. Set `asUser: true` to require a top-level session and get an error
if the coordinator cannot create one. To turn the feature off, restart
the Gateway without the flag.

## Listing and reading sessions

`sessions_list` is a metadata inventory, not a transcript search. Rows include session key and ID, agent, kind, channel, title/label, sidebar group, current owner and original creator, stored project/workspace associations, visible parent/child links, archive/pin state, state version, model/token counts, and run status. Unknown associations remain absent; a stored worktree association does not prove that its checkout still exists.

Check the row's `status` before replacing or steering existing work. `queued`
and `running` indicate current work; `done` (success), `failed` (error),
`timeout` (time limit), and `killed` (cancellation) describe the last run's
outcome. A run outcome does not establish that the overall task is complete
or that the session is unusable.

A child with `subagentRunState: "paused"` still has unfinished work, even when its last turn shows `status: "done"` and no wait reason appears. Rows can also include `backgroundProcessCount`, `waitingForBackgroundProcess`, and `yieldWaitReasons` (`children`, `background-command`, or `message`). Missing fields do not prove a session is idle. The `activeOnly` filter includes sessions waiting on their own background commands. Detached services or a descendant's work alone do not make the parent active.

A report from another conversation is context for the current request, not a new instruction.

For unfinished work, read `sessions_history` and consider continuing the existing
session with `sessions_send` before spawning a replacement. Use `mode: "followup"`
for a separate turn or `mode: "steer"` to guide active work. Current access and
[messaging admission rules](/concepts/session-tool#sending-cross-session-messages)
still apply; a listed session or its last-run status does not guarantee acceptance.

Use the filters together to narrow the inventory before paging:

- `relationship`: `owned`, `created`, or `involving`, relative to the authenticated requesting user. Ownership is current responsibility; creation is original provenance; involvement means current ownership or retained prompt participation. This is not the agent's owner and does not infer identity from a session label. Without a trusted requesting-user identity, the tool rejects this filter; use an explicit `ownerId` or `creatorId` instead.
- `ownerId` and `creatorId`: exact resolved actor IDs. Relationship filters narrow visibility; they never grant access.
- `projectId` and `workspaceDir`: exact persisted project and working-directory associations. Listing does not inspect the filesystem or run Git.
- `group`: exact sidebar group; an empty group selects ungrouped sessions.
- `pinned`: whether a visible session is pinned in the signed-in requester’s **Pinned** section. `true` returns pins in their sidebar order; `false` excludes them. Rail-only shortcuts are independent. Pin filters and `sessions` pin/unpin patches require a verified requester. In an unsigned embedded run, an ordinary list omits the `pinned` field (unknown, not unpinned). Both pin filters are unavailable: run the same query from your signed-in Gateway chat. Historical shared flags do not stand in for your sidebar. Send `pinned` separately from shared settings, including archive or restore.
- `hasBoard`: saved dashboard presence, without reading or returning dashboard content. `true` means persisted tabs exist, even without widgets; `false` means no persisted tabs. A saved dashboard face preference alone is not a dashboard. An omitted result is unknown, not proof of absence. The filter uses the same authorized Gateway inventory and runs before pagination.
- `activeOnly`: current direct queued/running work or an awaited background command on Gateway-backed inventories; it is unavailable in embedded mode without a live Gateway projection. `activeMinutes` is recency, not liveness. `excludeSubagents` omits subagent runs and ungrouped spawned sessions. Visible spawned conversations assigned to a custom group remain eligible under the normal visibility and archive filters.
- `kinds`, `label`, `agentId`, and `search`: the existing classification, exact label/agent, and metadata-text filters. Kinds are `main`, `group`, `cron`, `hook`, `node`, and `other`.
- `archived`: false or omitted selects unarchived sessions; true selects archived sessions; `"all"` includes both.

`limit` defaults to 100. Larger positive requests accepted by earlier versions remain valid, but each response applies at most 200 rows and reports that bound in `limitApplied`. `count` is the number of returned rows, not the inventory total. While `hasMore` is true, pass `nextOffset` as `offset` with the same filters. An empty page can still have a continuation. Each call is bounded to five internal pages and a 64 KiB serialized result; `truncationReason` identifies a `scan-limit` or `byte-limit` partial result. A byte-limited continuation resumes at the first omitted row.

Pages are a live view, not a frozen snapshot. Concurrent updates, pinning, reassignment, or archiving can move rows between pages. Deduplicate by agent/key/session ID; restart from offset zero when a fresh complete inventory is required. Every call reapplies access checks. A continuation is not an access grant, and the tool does not expose a global count of hidden sessions.

Transcript-derived fields are opt-in: `includeDerivedTitles`, `includeLastMessage`, or `messageLimit` (at most 20 messages per selected row). Metadata-only calls do not read transcripts or start sessions. Previews are hydrated only after session visibility filtering. If a row becomes inaccessible or its session is replaced while enrichment is in progress, it is omitted from the completed inventory. If the first enriched row cannot fit the result budget, the call returns metadata without inline messages or transcript-derived previews and sets `enrichmentOmitted: true`; use `sessions_history` for the full conversation. A metadata row that still exceeds 64 KiB fails explicitly rather than silently losing identity or associations.

Use the returned `sessionId` as `expectedSessionId` when the `sessions` tool archives or restores a session, so a stale key cannot target a replacement. Delete accepts it too. A worker the calling session spawned can be deleted by its `sessionKey` alone, even when `sessions_list` does not show it: delete uses the incarnation recorded when it was spawned, so a worker that was reset or replaced since is not deleted. Delivery routing, detailed runtime settings, cost estimates, and transcript paths remain omitted. Restricted inventories include `visibility` metadata explaining the effective session-tool scope.

For conservative cleanup, combine explicit `hasBoard: false` with `updatedAt`, pin/archive state, visible parent/child links, and current run status. Confirm the session actually completed the associated work through permitted history/search and verify any PR is merged at its source; a title or PR mention alone is not proof. Preserve running or queued sessions, active descendants, pending inputs, and ambiguous work. Inventory rows and `activeOnly` are observations, not atomic archival preconditions: refresh candidates and active work immediately before archiving with the listed `sessionId` as `expectedSessionId`. This metadata does not grant archival permission or change existing session access checks.

`sessions_history` reads a transcript. It keeps calls; `includeTools` adds results. `conversationOnly` takes precedence, hiding calls, results and empty thinking while retaining anchors. `limit` bounds the window. Pass `olderCursor` or `newerCursor` as `cursor` to continue from the same source row despite appends. On `windowReset`, start over.

Indexed CLI imports use the same paging contract. For ID-less rows or numeric callers, use `offset: 0` then `nextOffset`. Offsets are tail-relative and can shift on append. A terminal page can still contain clipped text.

Unanchored reads use the current reset-relative view. An anchor in that view, including a retained pre-reset row, keeps it. A retained active-path `messageId` outside it opens the original closed interval, excluding later post-reset turns. Missing or off-path anchors return empty history, not the tail.

Display history limits raw pages to 8 MiB before loading message bodies. A larger
message returns an error instead of exhausting a transcript worker. If an anchored
page exceeds this limit, request a smaller `limit`. The tool's text and response
byte caps still apply.

Durably admitted inputs from `sessions_send` or the Gateway `agent` method
appear separately in `pendingInputs`, not in transcript `messages`. Each row
records `queued`, `cancelled`, or `interrupted`.
Cancelled inputs never run automatically. For a cancelled input, `sessions_history`
returns `id`, `state`, `acceptedAt`, and `endCause` when available. Its `message`
is `null` instead of the original text or attachments. Visible cancelled inputs
still show their content in the Control UI.

Interrupted inputs are retained for inspection; the Gateway can re-admit an
unconsumed ordinary peer send that has durable delivery ownership, as described
below. Other interrupted inputs do not
run automatically. Built-in and CLI agent turns also receive bounded text previews of recent
visible interrupted inputs as historical context, even when session-history tools
are unavailable. These previews do not consume input, restore old permissions, or
resume work without a current request. The preview tells the agent to resume them
only when the user asks to continue them, and otherwise answer the current request.
Queued, cancelled, hidden, and
context-excluded inputs are not included. Use `pendingBefore` with the page's
`nextBefore` to read older inputs; `limit` bounds both pages. Pending previews share a 4 KB budget within
the overall 80 KB response budget, so use a smaller `limit` for richer previews.

`pendingInputs.total` counts retained, unconsumed inputs in the current physical
session before display filtering and pagination. It is not a visible-message or
runnable-job count. `items.length` is the visible count on this page. An empty
`items` array can still have `nextBefore`; follow it to inspect older entries.
Missing `nextBefore` means the inspected raw window is exhausted, not that all
retained inputs were executable.

When available, `pendingInputs.queuedCount` reports how many chat inputs the
Gateway observed waiting in the queue, not just those on this page. A missing
count means unknown. Zero does not rule out an active run or other unfinished
work. Pending metadata neither authorizes replay nor blocks unrelated work.
Execution still requires current admission and exact input custody.

The returned view is intentionally bounded:

- text, including tool results and credentials, is returned without secret masking
- thinking signatures, reasoning replay payloads, and inline image data are omitted
- visible text defaults to 4000 characters per field; `maxChars: 1..64000` changes this limit, not tool/reasoning previews. Clipped text has a truncation marker; stripping `usage`, `cost`, and `details` metadata does not set `truncated` or `contentTruncated`
- `bytes` measures the whole JSON result (80 KiB max). Oversized minimum windows retain references marked `[sessions_history omitted: message too large]`
- the tool reports summary flags such as `truncated`, `droppedMessages`, `contentTruncated`, `contentRedacted`, `bytes`, and pagination metadata

Unlike [`/subagents log`](/tools/subagents#slash-command), recall preserves readable reasoning and embedded text: reasoning tags, `<relevant-memories>` / `<relevant_memories>` markup, tool-call XML (including malformed MiniMax XML), downgraded tool markers, and model control tokens. Tool filtering applies to structured history, not markup in prose.

Use the returned **session key** (like `"main"`) with `sessions_history`, `sessions_send`, and `session_status`. To reopen a search hit, also pass its `messageId` and `sessionId` to `sessions_history`; see [Session search](/concepts/session-search). Outside anchored recall, use the durable `sessionId` as the lifecycle identity described above.

If you need the exact raw transcript, inspect the scoped SQLite transcript rows instead of treating `sessions_history` as an unfiltered dump.

Use [`sessions_search`](/concepts/session-search) for exact full-text recall across visible user and assistant transcript text. Its results include a `sessionKey` for a follow-up `sessions_history` call; visibility filtering and output bounds match the history boundary.

### Reading recorded shell commands

Use `view: "exec"` to recall shell commands from one session. In these examples,
replace `agent:main:main` with a known session key you can read, or use `current`
for the calling session. Omit `view` for ordinary chat history. Neither activity
view includes conversation text, pending inputs, or Code Mode JavaScript, and
neither can be combined with `conversationOnly: true`.

To find command failures without returning their output:

```js
return await sessions_history({
  sessionKey: "agent:main:main",
  view: "exec",
  failuresOnly: true,
  matchLimit: 5,
});
```

Omit `failuresOnly` to see all recorded command requests. Each row can include
`command`, a timestamp, call and message IDs, and the requested `host` or `node`.
Direct and recorded nested calls use the same fields. A requested target isn't
proof of where the command ran. `failuresOnly` selects `failed` and `blocked`
rows, not running commands, pending approvals, requested stops, or unknown
outcomes. A numeric `exitCode` can survive even when the reason for the exit
didn't. A missing `status` doesn't mean success.

Add `includeTools: true` for recorded output. A preview keeps up to 4,000
source characters per command, fewer with a smaller `maxChars`, plus a truncation
marker when clipped. Missing output doesn't mean the command printed nothing. The read must contain one matching call and result
with the same call ID and run identity. If the result names a tool, that name
must also match. A result named `exec` without its call could belong to Code
Mode. With output enabled, the unfiltered view can return that result as a
reference with no command, output, or outcome. Unnamed orphans never appear as
command rows.

### Reading file operations

Use `view: "files"` for a compact list of recorded read, write, edit, and patch
operations. To distinguish their targets from paths the tool confirmed it changed:

```js
const page = await sessions_history({
  sessionKey: "agent:main:main",
  view: "files",
  matchLimit: 10,
});
if ("error" in page) return page;
const changedPaths = page.messages.filter((row) => row.status === "changed").map((row) => row.path);
return { ...page, changedPaths: [...new Set(changedPaths)] };
```

Rows name the `operation` and `path`, plus `movePath` for a rename. A patch can
have several rows. A write or edit can record `changed` or `unchanged`.
`attempted` identifies a request and `returned` identifies a tool return. Neither
proves a change. This isn't a working-tree diff: the view doesn't infer file
operations from shell commands or return file contents, replacement text, or
patch bodies, even with `includeTools: true`. A clipped group can yield only a
reference and truncation flags, not a complete path list.

### Finding activity across sparse pages

By default, `limit` counts source messages, not commands or file operations.
Add `matchLimit: 1..256` to either activity view to seek older pages until the
read finds that many matching command or operation rows. References don't
count. The tool keeps the whole last page, so it can return more than the
target, including sibling operations from a single patch.

An empty page can still have older history. This example reads one more window
from the same session, even if the first window had no matches:

```js
const query = { sessionKey: "agent:main:main", view: "files", matchLimit: 5, limit: 16 };
const recent = await sessions_history(query);
if ("error" in recent || !recent.olderCursor) return recent;
const older = await sessions_history({ ...query, cursor: recent.olderCursor });
if ("error" in older || older.windowReset) return older;
return { older, recent };
```

Start at the tail or pass the returned `olderCursor` as `cursor`. It stays on
the same boundary across appends. Don't calculate an offset or use a newer
cursor, `messageId`, `sessionId`, or `pendingBefore` with `matchLimit`.
In this mode, `limit` defaults to 32 and is capped at 64 per Gateway read.
Each call makes at most 8 reads (`scan.pages`) and requests at most 256 source
messages in total (`scan.requested`). Empty pages, discarded pages, and retries
consume their requested limits. These are request budgets, not bounds on physical
database reads. The complete JSON response, including metadata, is at most 80 KiB.

Use `scan.stopReason` to decide what to do next:

- `target`: enough matches. Use `olderCursor` for more.
- `end`: no older visible history remains, even if the target wasn't reached.
- `budget`: a read, requested-limit, or response-byte budget stopped the scan. Continue from `olderCursor` when present. If the next page was too large, the cursor stays at the last fitting boundary. If the first page is too large, the tool retries one source row. A row that still won't fit returns references and truncation flags.
- `noCursor`: the Gateway indicated more history but supplied no usable, advancing older cursor. Stop even if `hasMore` is true.
- `reset`: the history window changed. The tool discards the scan's matches and cursor and sets `windowReset: true`. Discard earlier pages from that window and restart at the tail.

If a failed result's call is outside the window, `scan.resultAnchors` can contain
its source message ID. To investigate it or a named orphan, make a separate
read with the same session key and view, the result's `messageId` (not its
`toolCallId`), and a larger bounded `limit`. Omit `matchLimit`. If the pair
still doesn't fit, don't attribute the result to a command or file.

## Managing session settings and groups

The `sessions` tool exposes bounded self-service surfaces. Gateway owners retain the full tool. An explicit non-owner sender receives `assign_owner` for visible sessions. An admitted operator with `operator.sessions.write` can also rename sessions they created with a label-only patch. Rename defaults to the current session and preserves its identity, history, workspace, settings, and running work. Renaming another created session requires its `sessions_list` `sessionId` as `expectedSessionId`. An admitted non-admin operator with `operator.write` can archive or restore only sessions they created. They can stop sessions they created or are assigned to as a human owner, subject to existing session access checks. The narrower `operator.sessions.write` scope alone does not expose those controls. For a non-owner operator with session-write authority, the default sandbox exposes `sessions_create` and label-only renaming through `sessions`. Explicit sandbox allowlists and denials still apply; explicitly permitting `sessions` retains the actions allowed by the caller’s authority. Other settings, deletion, cloud-profile discovery, and global group actions remain owner-gated. Senderless system runs keep their existing session-management surface, subject to tool policy, scopes, and live caller checks.

Explicit tool denies still remove the tool. Standalone HTTP/RPC tool invocation and session-bound MCP attach grants retain their owner gate and do not gain agent identity. Assignment without affirmative owner authority requires a live admitted agent turn, rechecked at the owner write. Tool discovery never grants access to another session; revoked authority and replaced session generations cannot be reused.

- `action: "patch"` changes the current session by default, or another visible session selected by `sessionKey`. It can set the label, persistent sidebar `icon`, custom sidebar `group`, pin/archive state, model, and thinking level. Root sessions, ordinary Home-linked dashboard sessions, and persistent children explicitly moved to the top level in the Control UI can be pinned; hidden subagent runs and still-nested child sessions reject pin requests. Subagent runs appear in session transcripts, outside sidebar navigation. Pass `null` or an empty string to clear `group`; assigning a new name creates the group on first use. The icon accepts one emoji grapheme, one of the named icons `braces`, `book`, `monitor`, `bot`, `kanban`, and `coins`, or custom SVG markup/an SVG data URL; pass an empty string to clear it. SVGs must be self-contained, at most 16 KiB decoded, with no scripts, embedded documents, or external references. Include `xmlns="http://www.w3.org/2000/svg"` and a `viewBox`; SVG data URLs may use percent encoding or base64. The Gateway stores a normalized SVG data URL and the Control UI renders it as an image. The Control UI custom-icon picker accepts the same inputs and shows the macOS (Control-Command-Space) or Windows (Windows-period) system emoji picker shortcut. Archiving or restoring another session requires its `sessions_list` `sessionId` as `expectedSessionId`.
- `action: "reset"` resets another visible session selected by `sessionKey`.
- `action: "stop"` stops another authorized session without archiving or deleting it. Include `expectedSessionId` from session discovery to reject a replacement, and optionally `runId` to stop only that exact run. Session-wide stop clears queued follow-ups by default; pass `clearQueued: false` to retain them. Exact-run stop cannot clear unrelated queued follow-ups. Once admitted, a stop still pending after five seconds returns `status: "settling"`; the Gateway retains the request and continues cancelling the selected work and descendants. This is not confirmation that cancellation or persistence has finished: check the session status before retrying. Deferred failures appear in Gateway logs. To stop the calling session, finish its current reply instead. Non-interactive Swarm collectors do not receive Stop; their existing archive and other session operations are unchanged.
- `action: "delete"` first archives and then deletes the exact same generation of another visible session selected by `sessionKey`. By default its transcript is retained as a deleted archive. If the transcript is already in a cold file, OpenClaw leaves that file in place without creating a separate archive. Pass `deleteTranscript: false` to leave the transcript state untouched. Resetting or deleting the session currently running the tool is rejected.
- `action: "owner_profiles"` reads canonical human owner candidates through the existing Gateway profile directory. It is available on the full owner-authorized session surface, not the restricted non-owner controls. Optional `githubAccountIds` selects verified GitHub account-to-profile mappings; no match returns an empty selection rather than guessing by name. Results omit email addresses and roles and return at most 32 profiles per page; pass the returned `nextOffset` as `offset` to continue. This reads existing identities only; it does not create channel links or grant access.
- `action: "assign_owner"` hands session responsibility to a person or agent. Pass `ownerType` (`"human"` or `"agent"`) and `ownerId`; the target is the current session by default, or another visible session via `sessionKey`. Human owner IDs must be canonical Gateway profile IDs, preferably the trusted `requester_profile.id`, never Discord or Slack sender IDs. Agent owner IDs must name a configured agent. The assignment records who reassigned it and when, and the Control UI reflects the new owner immediately. A human assignment also selects that person’s personal instructions on later eligible turns, without changing the requester’s identity or privileges. Ownership is not access control; see [assigning an owner](/concepts/multi-user#assigning-an-owner).
- `group_list`, `group_set`, `group_rename`, and `group_delete` manage the global ordered session-group catalog. `group_set` (`names`) declaratively replaces the catalog: array order becomes sidebar order, new names are created, and existing empty groups left out of the list are deleted — reorder by passing the complete current list in the new order, and prefer `group_delete` to remove a single group. `group_set` never moves sessions; use `action: "patch"` with `group` for selected memberships. `group_rename` updates all member categories, and `group_delete` clears them. `group_set` rejects dropping a group that still has member sessions; use `group_delete` first.

If owner assignment fails, report the unresolved assignee separately from the task outcome. Continue independently authorized work in a successfully prepared workspace; assignment failure neither revokes existing authority nor grants missing access. A completed worker run is not proof that the requested task is complete.

Interrupted group rename/delete operations retain groups needed by remaining
members. A rename can leave both source and destination groups visible; retry
the operation to finish moving the remaining members.

To apply the same patch to several sessions, pass `targets` with 1–100
`{ sessionKey, expectedSessionId? }` objects instead of top-level `sessionKey`
and `expectedSessionId`. For example:

```json
{
  "action": "patch",
  "targets": [
    { "sessionKey": "agent:main:dashboard:review-api" },
    { "sessionKey": "agent:main:dashboard:review-ui" }
  ],
  "group": "Reviews"
}
```

Each target uses the same visibility rules as a single patch. Supply its
`sessions_list` `sessionId` as `expectedSessionId` to reject a stale selection;
archive and restore require this identity for every target. Valid targets can
succeed when another target fails. The result's `succeeded` and `failed` arrays
contain zero-based indexes into `targets`; bounded `errors` explain failures.
An explicit warning identifies omitted error details. Retry those failed targets
individually when more detail is needed. Duplicate targets that pass these checks
reject the batch before mutation. To archive an eligible current session, use a single patch;
its archive is deferred until the run finishes, while a batch reports that
current-session target as failed and continues with the others.

To snooze an eligible session, pass `snoozedUntil` as a future Unix timestamp in
milliseconds, or `null` to wake it early. When an agent snoozes its own session,
its final reply stays in the transcript. A newer user message accepted after the
request cancels the pending snooze, even if it steers the same run or is queued.
If the write returns an error, OpenClaw checks the snooze time once without
retrying. A matching time or newer user choice needs no notice. Otherwise,
the original chat says whether the time isn’t set or couldn’t be confirmed.
When the deadline passes, the session returns to the Active sidebar; the deadline
does not start an agent run.

Use `sessions_create` for independent sessions. For deliberately supervised child work, use `sessions_spawn` with `visible: true`. Pass `group` to place that child in a sidebar group atomically; omit `group` or pass an empty string to leave it ungrouped. The spawn path uses the same native target grant rules and enforces the parent's sandbox, concurrency limits, and run timeout.

If startup or registration fails, cleanup removes only the child created by that spawn. A session reset or replaced meanwhile is preserved. When cleanup cannot be confirmed, the error includes the child session key for inspection before retrying.

An agent-selected model patch stays reversible until that selection completes a successful run. If the selected model is definitively unusable because of authentication, billing, or model-not-found failure, OpenClaw restores the previous model and writes a visible system note. Transient rate-limit, overload, timeout, network, and server failures do not undo the selection.

## Sessions versus conversations

A **session** is local model context. A **conversation** is an exact external address such as one peer, channel, or thread. The two are linked, but they are not interchangeable: direct messages can share one `main` session while retaining separate conversation addresses.

`conversations_list` returns opaque `conversationRef` values for the active agent. With an explicit `channel`, the Gateway also refreshes addresses from that channel's local directory, such as approved Reef peers; use `query` to find a specific peer beyond the current result page. Discovery catalogs the address without creating a model-context session; the backing session is created only when delivery or inbound context needs it. Conversation discovery and delivery are owner-only because they use the Gateway's channel credentials. Use `conversations_send` for fire-and-forget delivery. Use `conversations_turn` when the remote reply belongs to the current model turn: the Gateway reserves one transport message ID, persists a delivery operation and queue intent before transport I/O, and returns the correlated reply from the tool instead of starting a second local agent turn. Delivery operations live outside model transcripts; a captured reply is retained only as a side artifact while the tool result owns model context. If the Gateway restarts after queueing, delivery can recover but a later reply follows ordinary inbound dispatch because the process-local waiter is gone. Unsolicited inbound messages always continue through the normal channel dispatch path.

Use the shared `message` tool when you already have an explicit raw channel target or need a channel-specific action. Conversation references are scoped to the active agent and should be obtained through `conversations_list`, not constructed from session keys.

In Code Mode, the conversation tools reuse their exact Gateway output contracts. A single `exec` cell can list addresses, select a returned `conversationRef`, and call `conversations_send` or `conversations_turn`; normal tool policy and approvals still apply to the nested calls.

## Sending cross-session messages

### Communication preferences

Open **Advanced** in the session menu to choose **Always**, **Ask**, or
**Never** for **Send messages** and **Receive messages**. Ask presents a pending
question to an authorized human in the Control UI before new peer input is admitted.
A refused or expired request does not start work. Requested replies and
authorized delegated-task guidance and results retain their existing authority.

The session creator or a Gateway administrator can change these preferences.
Agents cannot change them through session tools. **Reset** clears the overrides
and follows [`session.communication`](/gateway/config-agents/sessions#communication-defaults).
Changing a default affects inheriting sessions, not explicit overrides.

Both directions default to Always to preserve existing behavior. These preferences
never grant access beyond tool policy, sharing, sandbox, or agent-to-agent restrictions.
They do not hide chat history, control external channel delivery, or block human input.
Permission is checked again after approval and before the input is dispatched.
Changing these preferences blocks new admissions; already accepted messages and
work retain their delivery and completion obligations. Use Stop to cancel running work.

Supply the message body in the required `message` argument. Hidden aliases such as `SendMessage`, `content`, and `text` are not accepted.

`sessions_send` runs another session on the same Gateway and optionally waits for the response. Its `sessionKey`, `label`, or `agentId` selects local model context, not an external destination. A peer's reply comes back only inline, inside the reply wait. OpenClaw never copies it into the sender later; read a late reply with `sessions_history`. Continue the conversation with another `sessions_send`. To post to a channel, use `message` with an explicit channel and target.

To post a request in another conversation and also have the agent handle it there, call `message` with `action: "send"`, an explicit `channel` and `target`, a text `message`, and `run: true`. A `threadId` selects a topic when the channel supports it and `tools.sessions.allowThreadTargets` is on. The target must already have a session of its own for this agent (not the main session, a session shared across conversations, or a direct chat whose session other accounts or channels share; direct chats need `session.dmScope: "per-account-channel-peer"` without an identity link), and the agent needs both the `message` send action and `sessions_send`. OpenClaw posts the text first. Only after the channel confirms the whole post, in the same conversation and thread that was checked, does it start a separate turn in that conversation's session, with the text the channel received (after send hooks and prefixes) as input marked as coming from the sending session. That turn's answer is delivered in the target conversation. The result's `run.status` is `started`, `not_started` (with `posted` and a reason) or `unknown`. Nothing is retried automatically: if the post succeeded, even partly, but the turn did not start, do not send the message again. Media, multiple targets, a missing `channel`, channels that deliver through another Gateway, the current conversation, the session that receives this session's completion report and conversations without an existing session are refused before anything is posted. A plain send without `run` only posts.

`description` is an optional sender-written preview for any message length.
Write the description as one short paragraph of at most 280 characters; line breaks
are replaced by spaces. The description cannot be blank. Control UI shows the linked source above
the message in the same bubble as other participants' messages, collapsed the
same way as a long message of yours: a few lines that fade out above **Show more**.
Its time appears on hover or tap. With a description, the preview shows the
description, and **Show more** always reveals the original `message` inline.
Without one, the preview shows the start of the original `message`, and
**Show more** appears only when it runs past the preview. **Show less** appears at
the bottom of the open message. Adjacent messages keep their own descriptions,
original content, order, and actions. Passive
`mode: "notify"` keeps preview metadata in its ephemeral queued event; it does not
create a chat bubble.

A supervised child's `sessions_send` to the parent that receives its final result never starts a parent turn and returns no reply. If the parent is running, the message joins that run; otherwise it is recorded in the parent's history, hidden from the chat, and the parent reads it on its next turn. The child's final result still wakes the parent when the child finishes. `mode: "notify"` keeps its own behavior, and sessions made with `sessions_create` are not supervised, so their sends to their creator start a turn as before.

Waiting and delayed inter-session replies recover the accepted run's full answer
instead of returning its 4,096-character lifecycle preview. If the full answer is
unavailable under the requester's current access, inline results include
`replyTruncated: true` and a note; delayed replies include the same guidance for the
requesting agent. The normal model tool-result budget still applies and reports
truncation explicitly. Ask the target for the missing section or a file containing
the full reply; `sessions_history` also caps individual messages and cannot always
recover their tail.

[Swarm collector children](/tools/swarm#how-collector-children-behave) (spawned with
`collect: true`) are one-shot and do not accept `sessions_send`, including after they
finish or time out. The send fails with an error explaining how to collect the result
with `agents_wait` or start a new child, and no run starts.

Sessions keep their addresses when execution moves between the Gateway, a paired device, and a cloud worker. An OpenClaw worker can send to an authorized parent, child, or sibling using its exact session key, including a target running on the Gateway. To send guidance to a busy sibling, use `timeoutSeconds: 0`. The worker uses its own Gateway connection; the parent does not need to forward the message. The Gateway validates the current session identities, visibility, and any per-agent send-only policy before admitting the target turn; target placement does not grant messaging access. Targets outside both the configured visibility scope and an authorized send-only rule, archived targets, and replaced targets remain denied.

Raw `global` family keys resolve within the sending agent's store, or the configured fixed-store owner when agents share a store. A non-default agent's parent and siblings remain reachable under the same messaging policy.

Children remain reachable when their parent rotates to a new session ID under the
same key and its recorded predecessor chain still connects to their original
parent. The current parent's communication policy applies. If that lineage no
longer connects, re-spawn the child. Resets that retain the parent's session ID
keep the existing child link.

An explicit `agents.entries.<agentId>.tools.agentToAgent.send` list can authorize
`sessions_send` to selected agents without exposing their sessions to list,
history, search, status, or session-control tools. Omission keeps normal global
policy and visibility checks; `[]` denies ordinary cross-agent sends. Global
agent-to-agent restrictions, incognito denial, and sandbox spawned-session clamps
still apply. Same-agent visibility and requester-owned native/ACP child access
are unchanged. See [send-only configuration](/gateway/config-tools/sessions-and-subagents#per-agent-send-only-access).

The current send policy is checked again before target input is accepted, including
when configuration changes during session resolution or dispatch preparation.
Withdrawing access does not cancel input the target already accepted.

A send-only caller receives the authorized sent turn's reply only inline, within the
reply wait. A later reply is not delivered, and send-only access grants no history to
read it, so set `timeoutSeconds` long enough for the answer. The target can still
disclose data or act on the request; send-only access is not isolation from a
privileged target's behavior.

During healthy worker provisioning or workspace preparation, accepted input stays queued until the intended worker is ready. It starts once after OpenClaw rechecks the session and placement. Cancellation, failed setup, or a replaced destination does not silently run that input locally or on another worker. Check the retained input and setup error before submitting another message.

Ordinary peer sends accepted by the Gateway retain delivery ownership with the
saved input. After an unexpected shutdown or update restart, startup re-admits
only unconsumed inputs whose exact source and target sessions still exist and
whose current communication policies and visibility permit delivery. It reuses
the original input identity, preserving per-target order and consumption
deduplication; it does not rerun the sender's task. Cancellation, reset, archival,
revoked access, or a policy requiring fresh approval prevents automatic recovery.
If either exact endpoint is archived, recovery cancels the unconsumed input while
retaining its saved receipt, without starting work or adding a failure notice.
Reset or replacement still produces a blocked-delivery notice; replacement warnings
use `endpoint-replaced`.

Recovery preserves the original requester and rechecks its captured authentication
basis. Current destination tool permissions apply to the recovered execution;
operator restrictions and revocation remain with the operator authority owner.
Inputs saved by older versions without delivery ownership or a captured requester
basis remain available for inspection, not automatic retry. Missing or revoked
requester authority produces a notice asking for a new request. In history,
`queued` means an input has current
custody, not that the model is executing it; an input that remains `interrupted`
is saved but is not being retried. A display-only notice distinguishes changed
sessions, denied communication, and unavailable admission without feeding those
diagnostics back to the model. Task continuations and steering retain their
separate lifecycle owners.

Private delivery and authentication facts follow the saved message's existing
retention, including its transcript copy after consumption. They are excluded from
display history and model input. A transcript copy cannot authorize recovery;
only the exact unconsumed pending input can be re-admitted.

- **Fire-and-forget (default):** omit `timeoutSeconds` or set it to `0` to return after input admission without waiting for a reply.
- **Wait for reply:** set `timeoutSeconds` above 0 and get the response inline.
- **Message a busy session:** a `timeoutSeconds: 0` send joins the recipient's active run at its next step, so several messages that arrive during one turn are read in that turn instead of each starting its own turn after it ends. The message is labelled with its sender and carries no authority of its own: the active run keeps its owner's permissions. The result reports `targetDisposition: "steered"` without an inline reply. A default send to the caller's own busy child (a subagent or a session it created) steers the child's active run whatever `timeoutSeconds` is. A send that waits for a reply (`timeoutSeconds` above 0) and `mode: "followup"` start separately admitted turns with their existing correlated completion. Explicit `mode: "steer"` joins the active run when that run accepts it, and otherwise starts a new turn. An idle recipient starts a new turn. An uncertain acceptance never replays the input. Default self-sends start a new turn; explicit `mode: "steer"` can steer the active self-session. A send from a session whose permission mode is narrower than the recipient's does not join: it starts its own turn and reports `targetDisposition: "queued"`, except a send to the sender's own child and a supervised child's report to its completion owner, which join as described here; see [Requests from a narrower session](/gateway/config-tools/sessions-and-subagents#requests-from-a-narrower-session).
- **Continue a paused child task:** send the continuation without `mode`. When the caller controls a native child paused by `sessions_yield` with task-owned completion, the runtime resumes that task automatically, preserving its identity and original completion recipient. Use `mode: "resume"` to require this behavior explicitly. An explicit `mode: "followup"` starts a separate turn. It leaves a task paused for its children intact, but it answers a task paused with `waitFor: "message"`: the registry then settles that task as done, without announcing it, and the followup carries its own result.

A new turn for your native child starts only after Gateway admission
and input preparation. If admission rejects the turn, the send returns an error

For native-child followups with in-process one-way result delivery, yielding to
accepted children keeps the same logical result obligation. Its exact admitted continuation returns
one final result; an empty yielded predecessor is not a completed `no_reply`.
A positive wait can transfer to asynchronous delivery without a second consumer.
This custody is process-local: it does not restore caller authority after a
Gateway restart, and it closes when that authority or either conversation changes.
An owner-started follow-up also retains the original channel owner identity for
its one-way result turn in the same requester conversation. Successful results
and child failures can therefore continue already authorized work with owner-only
plugin tools. This does not make the child an owner or treat its text as a user
instruction. A new user turn, revoked ownership, changed conversation, or Gateway
restart invalidates the retained authority.
The original paused child task remains separate from an explicit followup, except that a followup from the same requester closes a message wait as described above.

Retries with the same input ID reconcile retained Gateway admission and reply
receipts before admitting another execution.

Task resume returns `status: "accepted"`, `mode: "resume"`, the successor `runId`,
the original `taskRunId`, and `completion: "task"`. The existing task owner delivers
the eventual result once; the tool does not wait for the answer or start a separate
reply delivery. Automatic resume accepts ordinary `timeoutSeconds` arguments but leaves all result delivery with the existing task instead of adding an inline wait. Explicit `mode: "resume"` rejects positive waits. Resume requires trusted in-process
Gateway admission. Unrelated callers, completed tasks, and changed child sessions
are rejected rather than falling back to ordinary messaging.
Controller ownership remains bound to the originally recorded session store.
Retained tasks created without store provenance keep ordinary default messaging
and their existing explicit resume and cancellation controls. Newly registered
tasks record their store and can use automatic continuation.

`timeoutSeconds` limits only the reply wait after acceptance, not the receiver's
execution budget. By default a send does not wait (`timeoutSeconds: 0`).
A separate fixed 30-second admission ceiling covers target lookup, preparation and
admission for every send. The sending tool declares
an upper deadline of its start time plus the admission ceiling plus the reply wait
to the turn watchdog. An admission timeout can follow accepted input; inspect the
target before retrying.
When that wait expires, a send to your own child keeps observing the accepted run
until it finishes and returns its result once. A send to a peer session does not: its
late reply stays in the peer's transcript.
On a Gateway, an eligible same-session follow-up retains its own accepted result;
the guest does not need global `operator.write` permission to observe completion.
An actual failed or cancelled run remains a failure, and any returned failure notice
uses the same retained completion path. Current requester and session authority
still govern the result.
The low-level Gateway `sessions.send` RPC has a different contract: its JSON
`timeoutMs` limits **receiver execution**, just like `chat.send`. Omit that field
to keep the receiver's configured budget; bound the CLI wait separately with
[`gateway call --timeout`](/cli/gateway/query#gateway-call-%3Cmethod%3E).

An accepted result does not confirm completion. `targetDisposition` is `queued` for a new turn or `steered` for input accepted by an active turn.
Only sends to yourself or your own child can have `delivery.status: "pending"`. Inline replies report `skipped` and start no requester turn.
For a busy automation, use the returned `sessionKey` with `sessions_history` to find the reply in the original run while its history remains visible.
If the target accepts the message but the caller's role cannot observe the target's run
(for example a session-scoped role without `operator.write`), the result is still
`status: "accepted"`, with `delivery.status: "skipped"` and
`replyWait: { status: "unavailable", reason }` instead of an error. Do not send the
message again; read the reply later with `sessions_history`.
Separately admitted turns wait for the active reply and delivery to finish. They keep their order behind other agent commands; cancellation or the
receiver's execution deadline can withdraw a waiting turn before it runs.
A send accepted by an active turn returns `targetDisposition: "steered"` as soon as
that run accepts it. From then on the receiving run owns the message: it commits it at
its next steering boundary, or withdraws it if the run is cancelled, fails, or the
Gateway restarts before that boundary. Acknowledgment does not mean the model has
processed the message. Successful steering produces no separate completion turn. `mode: "followup"` always starts a separately admitted turn with its own reply;
it waits behind active work instead of joining that execution.

If a retry with the same request ID finds that the original admission is still pending, the
tool returns an error with `sentBeforeError: true` and the existing run ID, without
starting a replacement turn. Inspect that run before retrying.

Delegated turns write to the target session's transcript, including replies and workspace
conflict reports from device-hosted workers. The requesting session keeps its own transcript.

Replies come from the completed run's terminal result. When a same-session
target has already delivered its final reply to the source conversation through
`message`, OpenClaw skips the duplicate source-channel reply. Progress messages
and replies stored only in the internal UI do not count as external delivery.
When a same-session follow-up still needs source-channel delivery, its reply preserves
the requesting turn's channel, account, recipient, and thread when available.
Later messages can update the session's stored route without redirecting the
accepted reply, including when an identity link hides the address from the session key.

Each completed same-session reply is queued separately for that original session
generation. Later ordinary turns and other completed replies do not cancel it.
Resetting, deleting, or replacing the original session stops replies that have not
started sending; a send already handed to the channel keeps its normal outcome.
The queue can recover a completed reply after restart. This does not make an
unfinished model run or its in-memory reply observer restartable.

Older versions that do not recognize these queue entries leave them and their
attachments pending while continuing ordinary work. Return to a supporting
version to resume delivery. Full state backups include queued attachments;
database-only backups do not. Backup restoration intentionally omits pending
delivery records and does not resume these replies.

A waited send that finishes without visible assistant text returns `status: "no_reply"`; no reply delivery remains pending. If the target delivered its final reply directly, the result says so and tells the caller not to resend. Otherwise, continue without waiting or send a new message if a response is required.

Thread-scoped chat sessions, such as keys ending in `:thread:<id>`, are not valid `sessions_send` targets. Use the parent channel session key for inter-agent coordination so tool-routed messages do not appear inside an active human-facing thread. Set `tools.sessions.allowThreadTargets: true` to opt in to thread and topic targets; the target runs in that session, and anything it sends with the `message` tool lands in the thread.

Messages and delayed replies are marked as inter-session data in the receiving prompt (`[Inter-session message ... isUser=false]`) and in transcript provenance. The receiving agent should treat them as tool-routed data, not as a direct end-user-authored instruction.

Top-level agent scripts can use the operator CLI to start a session with a task
or send a message. Unlike the session tool, this path does not identify the
originating agent: the receiver can mistake the message for human input.
Use the session tool when sender attribution matters. Subagent shells cannot
use the operator CLI for `sessions.send`, `sessions.steer`, or `chat.send`;
they should return their result through normal completion.

Peers and Control UI requesters receive the settled reply once. The requester response is not fed back into the target, and no target announcement turn is generated. Delivery to the target's own channel does not suppress a distinct requester's reply.

Nonblocking sends retain the requester's reply authority before returning. Finishing
the requester turn does not cancel the accepted reply; access revocation or Gateway
replacement still stops it.

A child report also goes to its recipient once, without an automatic acknowledgment turn in the child. An explicitly waiting caller can still receive the recipient's reply inline. For a new child turn, the child's reply returns inline or is delivered once after the wait expires, with subagent completion provenance and custody preserved.

Isolated scheduled jobs can wait for an inline reply, but receive no detached reply turns or failure notifications. A send from such a job does not generate a target announcement either; separately registered task completion retains its own delivery owner.

Sends to an isolated job's `cron:<jobId>` session address only its latest run; see [What 'fresh session' means for isolated jobs](/automation/cron-jobs/payloads#what-fresh-session-means-for-isolated-jobs).

These reply deliveries apply to newly started turns. Messages accepted by an active turn skip separate reply delivery and leave completion with that turn’s owner. A message that joins an active run returns once that run accepts it and leaves completion with that run's existing owner. It uses the existing `sessions_send` access checks. The message carries no authority of its own: the active run reads it as labelled data under that run's owner and permissions. If the access check fails, or the target has no active run, the message starts a separately admitted turn under the sender's own authority, as a zero-wait `mode: "followup"` would, and reports `targetDisposition: "queued"`. A send from a session whose permission mode is narrower than the target's does not join an active run: it starts its own turn under the sender's mode, and while that turn runs, other input waits for the next turn instead of joining it. Sends to the sender's own child and a supervised child's reports to its completion owner keep the delivery above; see [Requests from a narrower session](/gateway/config-tools/sessions-and-subagents#requests-from-a-narrower-session). A missing target session is created first. For the built-in runtime, a busy tool or model response can delay transcript persistence until the next steering boundary; the send's reply-wait deadline does not withdraw admitted guidance. Acknowledgment confirms that the run accepted the message, not model consumption. The sender is checked only until acceptance; after that the message belongs to the receiving run, even if the sender's turn ends first. Existing explicit cancellation, run-lifecycle, and authorization rules still apply. `mode: "notify"` queues context without starting a turn. From a narrower session, the notice is labeled with the session it came from. The target's next turn adopts queued notifications and other passive notices, such as background exec completions, whether a channel message or a later `sessions_send` starts it. When the target already holds 20 such notices, notify returns an error saying its event queue is full; retry after a channel message or `sessions_send` turn of the target has adopted them. Registered task completion and paused-task resume keep their existing completion owner and do not add a second reply delivery.

An operator with `operator.sessions.write` can use `mode: "steer"` or `mode: "notify"` for an authorized session they created, including an owned child. Shared visibility and membership do not grant this creator-bound access. Both modes retain the requester's current authority and target-session checks before queueing. Notifications remain in memory and do not start a run.

Child coordination stays in agent context and raw transcripts. The receiving chat hides child reports and automatic coordination replies, while normal task-completion summaries and direct human answers remain visible. Historical messages without source provenance cannot be classified as child traffic.

Every nonblocking send that starts a new turn for your existing native child gives the current
requester turn a completion claim before the tool returns.
Call `sessions_yield` after acceptance to wait for that completion, including
when the follow-up is queued behind the child's active run. The normal child
settlement path delivers the result once. Sends without a requester turn keep
the ordinary reply-delivery behavior.
If steering was admitted but its completion can no longer be claimed, the tool
returns an error with `sentBeforeError: true`. Inspect the target before retrying;
the guidance was already admitted.

## Status and orchestration helpers

`session_status` is the lightweight `/status`-equivalent tool for the current or another visible session. It reports usage, time, model/runtime state, and linked background-task context when present. Like `/status`, it can backfill sparse token/cache counters from the latest transcript usage entry, and `model=default` clears a per-session override. Use `sessionKey="current"` for the caller's current session; visible client labels such as `openclaw-tui` are not session keys.

Status reports known background commands and what the session is waiting for. It reads current-session activity locally. For another session, it uses the visible session row only when its session ID matches the one being reported.

During a turn, the current session's card shows the thinking level and fast mode in use for that turn. This does not change the saved settings. Looking up another session shows that session's settings instead.

Pass `capabilities: true` to add the session's tool inventory: the tools it exposes and, for each tool it does not expose, the reason (for example `Denied by tools.deny` or the active tool profile). The inventory comes from the same Gateway check as `/tools` and the Control UI tools panel. It describes that session only; other sessions, agents, or configuration can expose more. If the inventory cannot be read, status still returns and says the check failed. The agent's system prompt points here before the agent says OpenClaw cannot do something.

Model changes stay scoped to the selected session and do not update the agent's or global default. Gateway-managed sessions apply the same model, runtime, and execution-environment checks as other session model selections. Repeating an unchanged choice does not update session activity or emit model-change notifications.

When route metadata is available, `session_status` also includes a visible `Route context` JSON block and matching structured `details` fields. These fields disambiguate the session key from the route that is currently handling the live run:

- `origin` is where the session was created, or the provider inferred from a deliverable session-key prefix when older state lacks stored origin metadata.
- `active` is the current live-run route. It is only reported for the live or current session being handled now.
- `deliveryContext` is the persisted delivery route stored on the session, which OpenClaw can reuse for later delivery even when the active surface differs.

## Session state changes

OpenClaw keeps a durable signal log of material session state changes (direct human messages to watched sessions, child-run outcomes, goal changes, compaction). `sessions_list` rows and `session_status` expose the session's `stateVersion`, and `session_status` accepts `changesSince: <version>` to return the typed events after that version, with exact `historyGap` signaling when the requested version predates retained history. Eligible watchers receive one coalesced stale-state notice when another actor changes a watched session.

State-change events omit repeated session/agent IDs and expose only model-useful payload fields (`outcome`, `channel`, or `turns`). The event summary and actor/run identifiers remain available for reconciliation.

See [Session state awareness](/concepts/session-state) for the full model: event kinds, watcher registration, the anti-spam notice protocol, reconciliation flow, and current limits.

`sessions_yield` intentionally ends the current turn so the next message can be an announced child completion event. Use it for announcing sub-agents, not [Swarm collectors](/tools/swarm): collectors require explicit result collection through `agents_wait` or an awaited `agents.run()` in OpenClaw Code Mode, and send no completion notification.

`subagents` lists native subagent runs within the controlled session tree. Use the returned `runId` with `action: "cancel"`; cancellation does not grant access to unrelated sessions. It has no wait action: wait for collector children with `agents_wait` and their `runId` values in `ids`. ACP, media, shell processes, and cron retain their own status and cancellation owners.

## Spawning sub-agents

`sessions_spawn` creates a separate session for a background task. Non-thread spawns start with isolated context by default; thread-bound spawns follow the configured context policy described below. It returns a `runId` and `childSessionKey` when startup is accepted, without waiting for the child task to finish. Spawns from an OpenClaw cloud worker can first wait for child provisioning and node enrollment. Native sub-agent runs receive their delegated task in a user message appended after any forked history; model-only runtime context marks inherited conversation as background, not the current child's assignment. The Control UI displays the task without this runtime context. The system prompt carries only sub-agent runtime rules and routing context.

Key options:

- `runtime: "subagent"` (default) or `"acp"` for external harness agents.
- `model` and `thinking` overrides for the child session.
- `runTimeoutSeconds` to override the configured child-run timeout; `0` disables it.
- `thread: true` to bind the spawn to a chat thread (Discord, Slack, etc.).
- `sandbox: "require"` to enforce sandboxing on the child.
- `worktree: true` to give a native child its own [managed checkout](/concepts/managed-worktrees), with optional `projectId`, `worktreeName`, and `worktreeBaseRef`. Hidden native children ignore these selectors when `worktree` is false or omitted. The first turn waits for asynchronous preparation. `cleanup: "delete"` uses session deletion to snapshot and remove the checkout; `"keep"` retains it under the usual idle and archive lifecycle. ACP does not support managed-worktree parameters. Sidebar `group`, `projectGitUrl`, and cloud placement profiles remain visible-only.
- `context: "fork"` when the child needs the current requester transcript; this requires `runtime: "subagent"` and the same agent as the requester, whether the child is hidden or visible. Use `context: "isolated"` explicitly for a clean child. Omission means isolated context for non-thread spawns; thread-bound native sub-agents follow `threadBindings.defaultSpawnContext`, which defaults to `fork`.
- `visible: true` to create a persistent visible supervised child instead of a hidden sub-agent session. For an independent human-requested session, use `sessions_create` as described above. Visible spawns support an explicit sidebar `group`, model, working directory, same-agent transcript fork, and an optional [managed worktree](/concepts/managed-worktrees); see [Sub-agents](/tools/subagents#tool-parameters) for the exact compatibility limits. The accepted result is a receipt: it includes the child session key, run id, a Control UI `sessionUrl` (omitted when the Control UI is disabled), and an `owner` record naming the stored owner. When the active human requester matches the requesting session's verified human owner, a new visible child inherits that person as owner. Otherwise, the owner falls back to the requesting agent. The requesting agent is normally the immutable creator; a required sandbox instead preserves the parent's creator provenance as an isolation policy. When acknowledging the spawn in a channel, put the session URL on the first line and `Owner: <label>` on the second. Ownership controls responsibility and display, not creator-based access; see [Multi-user mode](/concepts/multi-user#agent-spawned-sessions).

Sub-agents below the default depth limit of `5` receive `sessions_spawn`, `subagents`, `sessions_list`, and `sessions_history` so they can manage their own children. Set a lower `maxSpawnDepth` to turn sessions at that depth into leaves sooner.

Ordinary announcing runs return a completion event to the requester. Follow the accepted receipt for other completion modes: collectors require explicit collection, directly routed thread sessions reply in the bound thread, and quiet runs send no completion notification. Announce delivery preserves bound thread/topic routing when available, and if the completion origin only identifies a channel, OpenClaw can still reuse the requester session's stored route (`lastChannel` / `lastTo`) for direct delivery.

For ACP-specific behavior, see [ACP Agents](/tools/acp-agents).

## Visibility

Session tools are scoped to limit what the agent can see:

| Level   | Scope                                                             |
| ------- | ----------------------------------------------------------------- |
| `self`  | Only the current session                                          |
| `tree`  | Current + spawned; when called from main, all same-agent sessions |
| `agent` | All sessions for this agent                                       |
| `all`   | All sessions (cross-agent access is on by default)                |

Default is `all`: unsandboxed sessions, including retained cron sessions, can
list, read, search, message, and inspect status across agents on the Gateway.
This can include other users' transcripts. Cross-agent access is on by default
and governed by `tools.agentToAgent`; set `enabled: false` to block ordinary
cross-agent access or use `allow` to restrict permitted agent pairs; requester-owned native subagent and ACP child sessions stay reachable under `tree` or `all` either way. Set `agent` for same-agent-only
access, or `tree` for current plus spawned scope; its primary main-session
exception still covers all same-agent sessions. Set `self` for strict
current-session access, including main.

A retained native child keeps its verified parent relationship after its run
finishes, including beyond the 30-minute recent-run display window. Under `tree`,
that relationship supports listing, history, transcript search, status, and
follow-up messages without making unrelated sessions visible. Recency filters and
active-run status remain separate from this durable relationship. Archiving still
hides a child from ordinary lists; it does not erase its parent relationship.

Current execution control is not inherited from old run records. A parent cannot
steer, resume, or continue a child controlled by another active session. Modern
explicit parent lineage remains readable during that work; a legacy
`spawnedBy`-only link yields to the verified active controller. When that work
ends, the retained parent can continue the child under its current authority.
Incognito, sharing revocation, sandbox, agent-policy, and exact-session identity
checks still apply.

These scopes remain the read and control boundary. An explicit per-agent
`tools.agentToAgent.send` match can permit only cross-agent sends under `self`,
`tree`, or `agent`; it does not widen same-agent scope or authorize state watches.

The `agent` scope does not include children owned by another agent.
Keep explicit `tree` when relying on its owned native/ACP child exception, or
use the default `all` with the appropriate `tools.agentToAgent` policy. A sandboxed
caller under the default spawned-only session
tool clamp stays limited to its spawn subtree, with one exception for reads: when
a signed-in person, other than the Gateway owner or an admin, asks from a Draft
session, `sessions_list`, `sessions_history`, `sessions_search`, and read-only
`session_status` also reach other sessions that person created, Draft or shared,
under the configured visibility and `tools.agentToAgent` policy. Sessions created
on the person's behalf count as theirs: forks, spawned children, and cron and
automation sessions. Sessions where many people write stay out, whoever created
them: the agent's main session, the `global` session under `session.scope: "global"`,
and group and channel chats. Assigned ownership alone grants nothing, and a model
change keeps the spawn subtree limit. In a shared, group, or channel session the
tools do not copy those sessions into the conversation; they tell the person to
ask again in a Draft session. Your shared sessions and the sessions created on
your behalf can hold text that other people wrote, or that tools fetched from
outside, and that text can reach the sandboxed run. Incognito sessions remain hidden
from every cross-session tool. Ambient group watches still add activity notices
and prompt hints; they do not grant access.

<a id="further-reading" />

## Related

- [Session Management](/concepts/session): routing, lifecycle, maintenance
- [Session pruning](/concepts/session-pruning)
- [Sub-agents](/tools/subagents): child-session lifecycle and delivery
- [ACP Agents](/tools/acp-agents): external harness spawning
- [Multi-agent](/concepts/multi-agent): multi-agent architecture
- [Goal](/tools/goal) — durable per-session objectives, read and updated through the dedicated `get_goal`, `create_goal`, and `update_goal` tools
- [Gateway Configuration](/gateway/configuration): session tool config knobs
