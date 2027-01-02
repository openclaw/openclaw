---
summary: "Agent tools for creating, listing, reading, messaging, and managing sessions and subagents"
read_when:
  - You want to understand what session tools the agent has
  - You want to configure cross-session access or sub-agent spawning
  - You want to inspect spawned sub-agent status
title: "Session tools"
---

Session tools let an agent find and read other sessions, send messages to them, and
start new ones.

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

`tools.profile: "coding"` and `tools.profile: "messaging"` both include the session
tools. Only `coding` adds `suggest_task` and `dismiss_task`, which also need a client
that supports them. Group, provider, sandbox, and per-agent policies can remove tools.
Run `/tools` in a session to see what it has.

### Acting for a person

`sessions_list`, `sessions_history`, `sessions_search`, `session_status`,
`sessions_send`, `sessions`, `sessions_create`, and `sessions_spawn` accept an optional
`user`: the verified `requester_profile.id` of a person in the current turn. The call
then uses that person's permissions. Without `user`, it uses the person who started the
turn. Unknown or revoked people are rejected.

Selecting a person does not mean that they asked for or approved the action.

## Creating an independent session

`sessions_create` starts a visible session with no parent. It does not report back, and
stays when its creator is archived or deleted.

| Parameter   | Meaning                                                                   |
| ----------- | ------------------------------------------------------------------------- |
| `message`   | First message. Omit it to create an idle session.                         |
| `label`     | Session name.                                                             |
| `agentId`   | Agent to run. Defaults to the requesting agent.                           |
| `projectId` | [Project](/tools/session-project) for a new worktree. Optional.           |
| `group`     | Sidebar group.                                                            |
| `model`     | Model for the session.                                                    |
| `user`      | Person to act for. Ignored for a channel sender without a linked profile. |

The result has `sessionKey`, `sessionId`, and `runStarted`, plus `runId` when a turn
started. If `runError` says the turn failed to start, the session remains. Check it
before retrying.

The new session inherits the requester's sandbox requirement, permission mode, and tool
limits. The `subagents` limits on agents, depth, and children apply. To give a different
agent its own tools, use a
[native target grant](/tools/subagents/tool-policy#delegate-tools-to-a-coding-agent).

A sandboxed requester, or a non-main one with `tree` [visibility](#visibility), cannot
reach it later: put everything in `message`.

Related tools:

- `sessions_spawn` delegates work to a subagent that reports back. Set `visible: true` for a child that you want to open or steer.
- `suggest_task` proposes a task. Nothing starts until someone accepts it.

### Let one agent start sessions as you

<Warning>
Reports or events can prompt the trusted agent to message writable chats under
your name, including shared chats, or start workers with tools you denied it.
</Warning>

Start the Gateway with the ID of one existing agent, such as `research`:

```sh
openclaw gateway run --dangerously-allow-worker-messages-as-user research
```

The Gateway rejects the older `--dangerously-allow-sessions-as-user` option. Remove it
and its agent ID before you upgrade. The Gateway also rejects agents that another agent
or a template created, except agents installed with Template Add. It refuses to delete
the named agent until you restart without the option.

As an admin, start a top-level chat with that agent and open the chat in the returned
`key`. Leave out `user`:

```sh
openclaw gateway call sessions.create --admin --params '{"agentId":"research"}' --json
```

- Workers start with their own tools, model, and [default permissions](/gateway/permission-modes#session-root-and-defaults). They see your profile but cannot pass on your authority.
- The coordinator briefs workers by `sessionKey` with `sessions_send`. [Visibility](#visibility) can block delivery. [Coordinator limits](/gateway/config-tools/sessions-and-subagents#requests-from-a-narrower-session) may require command approval.
- Without `sessions_send`, `sessions_create` offers `message` under the worker's permissions. Workers reply in their chats unless older calls wait for replies.
- If a restart happens before the opening message runs, send it again.
- Stopping the coordinator cancels an opening message that the worker has not accepted. After that, stop the worker in its own chat.
- For the named agent, `sessions_create` always starts a top-level worker as you. The agent cannot choose a child session instead.
- `sessions_send` reaches chats you can write to, except incognito, its own and supervised children. `notify` and `resume` are refused.
- Personal accounts need current access. For background sends, first message the coordinator from the Control UI.
- Turning off or replacing a shared token does not stop sends as Gateway owner.
- Sandboxed turns and messages from outside channels without a verified sign-in cannot act as you.

This option is the only switch. To turn it off, restart without it.

## Listing and reading sessions

`sessions_list` returns session metadata, not message text.

Check `status` before you replace or steer work. `queued` and `running` mean current
work. `done`, `failed`, `timeout`, and `killed` describe only the last run. A child with
`subagentRunState: "paused"` still has unfinished work. `backgroundProcessCount`,
`waitingForBackgroundProcess`, and `yieldWaitReasons` show what a session waits for.
Missing fields do not prove that a session is idle.

| Filter                       | Meaning                                                                              |
| ---------------------------- | ------------------------------------------------------------------------------------ |
| `relationship`               | `owned`, `created`, or `involving`, for the signed-in requester.                     |
| `ownerId`, `creatorId`       | Exact person or agent ID.                                                            |
| `projectId`, `workspaceDir`  | Exact stored project or folder.                                                      |
| `group`                      | Exact sidebar group. An empty value selects ungrouped sessions.                      |
| `pinned`                     | Pinned by the signed-in requester. Not available without a verified requester.       |
| `hasBoard`                   | Has saved dashboard tabs.                                                            |
| `activeOnly`                 | Queued, running, or waiting for its own background command. Needs a running Gateway. |
| `activeMinutes`              | Active within this many minutes.                                                     |
| `excludeSubagents`           | Leaves out subagent runs and ungrouped spawned sessions.                             |
| `kinds`                      | `main`, `group`, `cron`, `hook`, `node`, or `other`.                                 |
| `label`, `agentId`, `search` | Exact label, exact agent, or text in the metadata.                                   |
| `archived`                   | Omitted or `false`: unarchived. `true`: archived. `"all"`: both.                     |

Filters never grant access.

`limit` defaults to 100, with at most 200 rows (`limitApplied`) and 64 KiB per response. While `hasMore`
is true, pass `nextOffset` as `offset` with the same filters, even after an empty page.
`truncationReason` is `scan-limit` or `byte-limit` for a partial page. Rows can move
between pages, so remove duplicates and start again at offset zero when you need a full
list.

`includeDerivedTitles`, `includeLastMessage`, and `messageLimit` (up to 20 messages per
row) add text from the transcript. If it does not fit, `enrichmentOmitted: true` is set.

Before you archive sessions in bulk, confirm in the history that each one is finished,
and refresh the list right before you act.

### Read a transcript

`sessions_history` reads a session. For completed automations, see
[run history](/automation/cron-jobs/managing-jobs#run-history).

| Parameter                | Meaning                                                                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `limit`                  | Number of messages.                                                                                                                 |
| `includeTools`           | Adds tool results. Tool calls are included by default.                                                                              |
| `conversationOnly`       | Leaves out tool calls, results, and empty thinking. Overrides `includeTools`.                                                       |
| `cursor`                 | Continue from `olderCursor` or `newerCursor`. After `windowReset`, start over.                                                      |
| `offset`                 | Fallback for rows without IDs: start at `0`, then use `nextOffset`.                                                                 |
| `messageId`, `sessionId` | Open the history around one message, for example a [search](/concepts/session-search) hit. A missing message returns empty history. |
| `pendingBefore`          | Older pending inputs, from `nextBefore`.                                                                                            |
| `maxChars`               | Text per field, 1 to 64000 (default 4000).                                                                                          |

Responses are limited to 80 KiB. Oversized messages become
`[sessions_history omitted: message too large]`. `truncated`, `droppedMessages`,
`contentTruncated`, and `contentRedacted` describe omissions. If a page exceeds
8 MiB, use a smaller `limit`.

<Warning>
Text is returned as it was saved, including tool results and any credentials in them.
</Warning>

Messages that have not run yet are in `pendingInputs`, not `messages`. Each is `queued`,
`cancelled`, or `interrupted`. An interrupted message runs only if the user asks to
continue it. `pendingInputs.total` counts all of them, and `pendingInputs.queuedCount`
is how many the Gateway saw waiting.

### Reading recorded shell commands

Use `view: "exec"` to list the shell commands of one session. `sessionKey` can be
`current`. This finds failures without their output:

```js
return await sessions_history({
  sessionKey: "agent:main:main",
  view: "exec",
  failuresOnly: true,
  matchLimit: 5,
});
```

Rows can include `command`, a timestamp, call and message IDs, and the requested `host`
or `node`. `failuresOnly` selects `failed` and `blocked` rows. A missing `status` does not
mean success. `includeTools: true` adds up to 4,000 characters of output per command.

Activity views leave out conversation text and cannot be combined with
`conversationOnly: true`.

### Reading file operations

Use `view: "files"` for recorded read, write, edit, and patch operations:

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

Rows have `operation`, `path`, and `movePath` for a rename. Only `changed` proves a change;
`attempted` and `returned` do not. File changes made by shell commands are not listed.

### Finding activity across sparse pages

`limit` counts messages, so an activity view can return an empty page. Add
`matchLimit: 1..256` to read back until enough rows match:

```js
const query = { sessionKey: "agent:main:main", view: "files", matchLimit: 5, limit: 16 };
const recent = await sessions_history(query);
if ("error" in recent || !recent.olderCursor) return recent;
const older = await sessions_history({ ...query, cursor: recent.olderCursor });
if ("error" in older || older.windowReset) return older;
return { older, recent };
```

With `matchLimit`, `limit` defaults to 32 and is capped at 64 per read. A call makes at
most 8 reads and requests 256 messages. Do not combine it with an offset, a newer cursor,
`messageId`, `sessionId`, or `pendingBefore`.

| `scan.stopReason` | Meaning                                                        |
| ----------------- | -------------------------------------------------------------- |
| `target`          | Enough matches. Use `olderCursor` for more.                    |
| `end`             | No older history.                                              |
| `budget`          | A limit was reached. Continue from `olderCursor` when present. |
| `noCursor`        | Cannot continue. Stop, even if `hasMore` is true.              |
| `reset`           | The history changed. Start again at the newest messages.       |

If a failed result has no matching call in the window, `scan.resultAnchors` can hold its
message ID. Read again with that `messageId` and without `matchLimit`.

## Managing session settings and groups

Who can use the `sessions` tool:

| Caller                                  | Allowed                                                                     |
| --------------------------------------- | --------------------------------------------------------------------------- |
| Gateway owner                           | Everything below                                                            |
| Operator with `operator.write`          | Archive or restore sessions they created; stop sessions they created or own |
| Operator with `operator.sessions.write` | Rename sessions they created; another session needs `expectedSessionId`     |
| Any other sender                        | `assign_owner` for sessions they can see                                    |

Actions:

- `patch`: edit the current session or `sessionKey` (`label`, `icon`, `group`, `sidebarRoot`, pin, archive, model, thinking level, `snoozedUntil`).
- `reset`: reset another session.
- `stop`: stop another session without archiving it. Needs `expectedSessionId`. Pass `runId` to stop one run. Queued messages are canceled too, unless `clearQueued: false`. `status: "settling"` means that the stop is still in progress; check the status before you retry.
- `delete`: archive and then delete another session. The transcript is kept as a deleted archive. With `deleteTranscript: false`, the transcript is left as it is.
- `owner_profiles`: list people who can own a session, at most 32 per page (`nextOffset`). `githubAccountIds` finds profiles by GitHub account.
- `assign_owner`: make a person or agent responsible. Needs `ownerType` (`"human"` or `"agent"`) and `ownerId`. For a person, use the Gateway profile ID, never a Discord or Slack ID. Ownership does not grant access; see [assigning an owner](/concepts/multi-user#assigning-an-owner).
- `group_list`, `group_set`, `group_rename`, `group_delete`: manage sidebar groups. `group_set` replaces the whole list in `names` and removes empty groups that you leave out. It refuses to drop a group that has sessions.

Details for `patch`:

- `icon` accepts one emoji, a name (`braces`, `book`, `monitor`, `bot`, `kanban`, `coins`), or SVG up to 16 KiB with `xmlns="http://www.w3.org/2000/svg"` and a `viewBox`, without scripts or external references. An empty string clears it.
- `group` creates a new group when the name is new. `null` or an empty string clears it.
- `snoozedUntil` is a future Unix time in milliseconds, or `null` to wake the session. A new user message also wakes it. Waking does not start a run.
- For nested chats, send `sidebarRoot: true` (promote for everyone), then `pinned: true` separately (personal pin). Neither applies to hidden subagent runs.
- For `sidebarRoot`, archive, restore, snooze, wake, or delete, pass `expectedSessionId` for other sessions and each batch target. Deleting your own spawned children needs only `sessionKey`.
- If a model chosen by an agent fails with an authentication, billing, or model-not-found error before its first successful run, OpenClaw reverts it and adds a note.

An agent cannot reset, delete, or stop its own session this way.

To patch several sessions, pass 1–100 `targets` instead of `sessionKey`:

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

Some targets can succeed while others fail. `succeeded` and `failed` list their positions
in `targets`, and `errors` explains each failure. Archive or snooze the current session with
a single patch; it takes effect when the run ends.

## Sessions versus conversations

A **session** is the agent's local history. A **conversation** is an external address: a
person, channel, or thread.

`conversations_list` returns a `conversationRef` for each address. Pass a `channel` to
refresh addresses from that channel's directory, and `query` to find a person. Use
`conversations_send` to send without waiting, and `conversations_turn` to wait for the
reply. These tools are owner-only, because they use the Gateway's channel credentials.

Use the `message` tool when you have a raw channel target or need a channel-specific
action.

## Sending cross-session messages

### Communication preferences

In the session menu, open **Advanced** to set **Send messages** and **Receive messages**
to **Always** (default), **Ask**, or **Never**. **Reset** restores
[`session.communication`](/gateway/config-agents/sessions#communication-defaults).

**Ask** prompts an authorized person in the Control UI. Explicitly choosing **Full access**
preapproves only that session's side. Defaults don't count. For automatic send approval, the turn
must retain full access. Codex applies changes on the next turn.

A recipient set to **Ask** needs separate approval. Ancestors still prompt for **Ask**.
**Never**, refusal, or expiration blocks delivery.

Only the creator or a Gateway administrator can change these settings. They don't grant
access, block people from writing, or interrupt ongoing work.

### Send a message

`sessions_send` sends `message` by `sessionKey`, `label`, or `agentId` and creates missing
target sessions. The Control UI previews the optional `description` (280 characters).
For channel posts, use `message`.

| `timeoutSeconds` | Behavior                                                                                       |
| ---------------- | ---------------------------------------------------------------------------------------------- |
| Omitted or `0`   | Returns when the message is accepted. If the target is busy, the message joins its active run. |
| Above `0`        | Starts a separate turn and waits for the reply.                                                |

| `mode`     | Behavior                                                                                                               |
| ---------- | ---------------------------------------------------------------------------------------------------------------------- |
| `steer`    | Joins the active run [after its current step](/concepts/queue-steering#runtime-boundary). Otherwise starts a turn.     |
| `followup` | Always starts its own turn after active work.                                                                          |
| `notify`   | Adds context without starting a turn. The target reads it on its next turn. Fails when 20 notices are already waiting. |
| `resume`   | Continues a paused child task. Sending to your own paused child without `mode` does the same.                          |

A `followup` answers a child paused with `waitFor: "message"`, ending the task without announcement.
`resume` requires zero wait and returns a new `runId`, the original `taskRunId` and
`completion: "task"`. The result arrives once at completion.

Some targets behave differently:

- **Your busy child:** joins its run regardless of timeout.
- **Your own session:** starts a turn unless you specify `steer`.
- **[A target with broader permissions](/gateway/config-tools/sessions-and-subagents#requests-from-a-narrower-session):** starts a separate turn.
- **Supervised child to parent:** no new turn or reply. The parent reads it this turn or next.
- **[Swarm collectors](/tools/swarm#how-collector-children-behave):** refuse `sessions_send`. Collect their results with `agents_wait`.
- **Threads and topics:** require [`tools.sessions.allowThreadTargets: true`](/gateway/config-tools/sessions-and-subagents), even for a follow-up in the same thread.
- **Scheduled jobs:** `cron:<jobId>` reaches only the latest run. See [isolated jobs](/automation/cron-jobs/payloads#what-fresh-session-means-for-isolated-jobs).
- **Archived or replaced sessions**, and sessions you cannot see: refused.

### Read the result

Look for `status: "accepted"` and `targetDisposition: "queued"`. Rejections can include `runId`.

| Field                | Meaning                                                                                                                                        |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `targetDisposition`  | `steered`: joined the active run. `queued`: starts its own turn.                                                                               |
| `delivery.status`    | `pending`: the result comes back later, only for your own child, a chat handed over to you, or yourself. `skipped`: nothing more is delivered. |
| `status: "no_reply"` | No text, or the target replied directly.                                                                                                       |
| `replyTruncated`     | Incomplete reply. Ask for the rest or a file.                                                                                                  |
| `note`               | Queued in the active run, not read yet. Do not resend while it runs.                                                                           |
| `replyWait`          | `{ status: "unavailable", reason }`: your role cannot watch that run. Read the reply later.                                                    |
| `sentBeforeError`    | Already sent. Check the run before retrying.                                                                                                   |

<Warning>
A reply timeout or a failed run can follow delivery. Check `sentBeforeError` before resending.
</Warning>

Read late replies in `sessions_history`. An unread `steer` returns after 30 seconds and stays queued.
`timeoutSeconds` limits the reply wait. Gateway RPC `sessions.send` limits receiver runtime
with `timeoutMs`. See [`gateway call --timeout`](/cli/gateway/query#gateway-call-%3Cmethod%3E).

If the active run ends or the Gateway restarts before reading a steered message, that message
starts its own turn, or the sending agent is told it was not delivered. If the receiver had
already taken it, OpenClaw cannot tell whether it arrived and tells the sending agent.
Check with the recipient before resending.

After restart, the Gateway redelivers unread messages if both sessions exist
and access permits. `endpoint-replaced` means the target session was replaced.

### Authority

Messages from other sessions are marked as data (`[Inter-session message ... isUser=false]`),
not as user instructions. They carry no authority, except with
[trusted owner requests](#let-one-agent-start-sessions-as-you). A steered run keeps its own
permissions.

A message sent from a script with the operator CLI does not show that an agent sent it.
Subagent shells cannot use the CLI for `sessions.send`, `sessions.steer`, or `chat.send`.

To let an agent message another agent without reading its sessions, set
`agents.entries.<agentId>.tools.agentToAgent.send`. `[]` denies cross-agent sends. Global
agent-to-agent, incognito, and sandbox restrictions still apply. See
[send-only configuration](/gateway/config-tools/sessions-and-subagents#per-agent-send-only-access).
A send-only caller gets a reply only while it waits. Send-only access does not protect you
from what a target with more privileges does.

Removing access does not cancel a message that the target already accepted. The exception is a
message sent as you that a running turn has not read yet, where the runtime can withdraw it.

An operator with `operator.sessions.write` can use `steer` and `notify` for sessions they
created.

### Post in a channel and continue there

To post in another conversation and have the agent continue there, call `message` with
`action: "send"`, `channel`, `target`, a text `message`, and `run: true`. Once the channel
confirms the post, OpenClaw starts a turn in that conversation's session with the posted
text, and the answer is delivered there. Add `threadId` for a topic when
`tools.sessions.allowThreadTargets` is on.

The target must already have its own session for this agent, not the main or a shared one. Direct chats need
`session.dmScope: "per-account-channel-peer"` without an identity link. The agent needs
both the `message` send action and `sessions_send`. Media, several targets, and the current
conversation are refused before anything is posted.

`run.status` is `started`, `not_started`, or `unknown`. If the post succeeded but the turn
did not start, do not send it again.

## Status and orchestration helpers

`session_status` shows usage, time, model, background tasks, and what the session waits
for. Use `sessionKey="current"` for the caller's session. A model change applies only to
that session; `model=default` clears it.

Pass `capabilities: true` to list the session's tools and, for each missing tool, the
reason, such as `Denied by tools.deny`.

The `Route context` block has `origin` (where the session was created), `active` (the
current route), and `deliveryContext` (the saved route for later replies).

`changesSince: <version>` returns what changed since then. See
[Session state awareness](/concepts/session-state).

`sessions_yield` ends the turn so that the next message can be a child's result. It does
not work for [Swarm collectors](/tools/swarm); use `agents_wait` or `agents.run()`.

`subagents` lists subagent runs in the session tree. Pass a `runId` with
`action: "cancel"` to cancel one.

## Spawning sub-agents

`sessions_spawn` starts a background session and returns its `runId` and
`childSessionKey` at once.

| Option               | Meaning                                                                                                                                                                            |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runtime`            | `"subagent"` (default), or `"acp"` for an external harness. See [ACP Agents](/tools/acp-agents).                                                                                   |
| `model`, `thinking`  | Overrides for the child.                                                                                                                                                           |
| `runTimeoutSeconds`  | Run limit. `0` disables it.                                                                                                                                                        |
| `thread: true`       | Bind the child to a chat thread.                                                                                                                                                   |
| `sandbox: "require"` | Require a sandbox for the child.                                                                                                                                                   |
| `worktree: true`     | Give the child its own [managed checkout](/concepts/managed-worktrees), with optional `projectId`, `worktreeName`, and `worktreeBaseRef`. Not for ACP.                             |
| `cleanup`            | `"delete"` snapshots and removes the checkout when the session is deleted. `"keep"` keeps it.                                                                                      |
| `context`            | `"isolated"` starts clean. `"fork"` continues the current context; same agent only. Default: isolated, or `threadBindings.defaultSpawnContext` (`fork`) for thread-bound children. |
| `visible: true`      | Create a visible child that you can open and steer. `group`, `projectGitUrl`, and cloud placement profiles need this.                                                              |

A visible spawn returns a `sessionUrl` and an `owner`. When the agent announces it in a
channel, it puts the URL on the first line and `Owner: <label>` on the second.

Subagents can start their own subagents, up to depth `5`. Lower `maxSpawnDepth` to stop
that sooner. See [Sub-agents](/tools/subagents#tool-parameters) for all parameters and how
results come back.

<a id="session-state-changes" />

## Visibility

`tools.sessions.visibility` sets which sessions the tools can reach:

| Level           | Scope                                                             |
| --------------- | ----------------------------------------------------------------- |
| `self`          | Only the current session                                          |
| `tree`          | Current + spawned; when called from main, all same-agent sessions |
| `agent`         | All sessions for this agent                                       |
| `all` (default) | All sessions of all agents                                        |

<Warning>
With the default, an unsandboxed agent can list, read, search, and message sessions of
every agent on the Gateway, including other people's transcripts.
</Warning>

- `tools.agentToAgent.enabled: false` blocks access to other agents. `tools.agentToAgent.allow` limits it to agent pairs. Children that the session started stay reachable under `tree` and `all`.
- `agent` does not include children owned by another agent.
- An agent's `tools.agentToAgent.send` list allows sending only, not reading.
- Incognito sessions are hidden from all session tools.

A sandboxed session can reach only the sessions it spawned. There is one exception. When a
signed-in person who is not the owner or an admin asks from a **Draft** session, the
read-only tools also reach the other sessions that person created. Main, `global`, group,
and channel sessions stay out. Text in those sessions can then reach the sandboxed run,
even if other people wrote it.

<a id="further-reading" />

## Related

- [Session Management](/concepts/session): routing, lifecycle, maintenance
- [Session pruning](/concepts/session-pruning)
- [Sub-agents](/tools/subagents): child-session lifecycle and delivery
- [ACP Agents](/tools/acp-agents): external harness spawning
- [Multi-agent](/concepts/multi-agent): multi-agent architecture
- [Goal](/tools/goal): durable per-session objectives
- [Gateway Configuration](/gateway/configuration): session tool config knobs
