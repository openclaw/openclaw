---
doc-schema-version: 1
summary: "What happens to agent work when the Gateway stops, restarts, crashes, or fails to update"
read_when:
  - You want to know what happens to agent work when the Gateway restarts
  - A restart interrupted an agent, sub-agent, or background process
  - You are checking shutdown or post-update behavior
title: "Restart recovery"
---

When the Gateway stops or restarts, it interrupts running agents. At the next start, each
interrupted conversation gets one message that asks the agent to check the current state and
continue. The agent does not replay its earlier steps, but it can repeat an action that had
already finished. Check important external actions after a restart.

Resumed work runs as the person who started it, with their current access. If that person's
sign-in is gone or was not saved, the conversation shows a refusal. Send a new message to
continue.

If the Gateway cannot check that access yet, for example while OpenClaw ID is still connecting,
the interrupted work stays saved and continues when the check succeeds. Until then, new messages
from the app return an "unavailable" error; send them again later, or use Stop in the app to end
the interrupted work. Stop does not cancel messages that were queued before the restart. They
still run afterwards, in order. Messages from connected channels, including `/stop`, wait until
the check succeeds.

## What survives a restart

| Work                                              | After the restart                                                                                                          |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Conversations and history                         | Kept                                                                                                                       |
| A running conversation, after a restart or crash  | Continues once                                                                                                             |
| Messages waiting in the queue                     | Run in order, after the interrupted work continues                                                                         |
| A running sub-agent                               | Continues, then reports to its parent once                                                                                 |
| A sub-agent still waiting for a free slot         | Starts with its task after a graceful restart, then reports to its parent once                                             |
| A sub-agent that cannot continue                  | Stops, and its parent is told that it was interrupted                                                                      |
| A conversation waiting for a sub-agent or command | Keeps waiting if that work can still finish. Otherwise the agent is asked to continue.                                     |
| Background commands                               | End. The conversation gets a notice. See [lost background commands](/gateway/background-process#lost-background-commands). |
| Replies that were ready to send                   | Stay in the delivery queue                                                                                                 |
| Scheduled jobs                                    | Follow their own schedule and catch-up rules                                                                               |
| ACP and external harness sessions                 | Follow the harness's own restart rules                                                                                     |
| Update results                                    | Shown in the conversation that started the update                                                                          |
| Operator terminals                                | End                                                                                                                        |

Queued `openclaw agent` messages can also resume with their original options, including `--model`, if the sender still has access. If the Gateway logs `was not sent after restart`, send the message again. This happens with `--deliver`, a channel or recipient option, attachments, or messages queued by older versions.

### Crash recovery

After a crash or `SIGKILL`, the Gateway continues work it had accepted but not finished.
Files and external systems may already have changed, so the agent checks them first.

Three unclean starts within five minutes trip the crash-loop protection. While it is active,
interrupted conversations get a notice instead of continuing. Work interrupted by a normal
stop still continues.

### Startup order and logging

The Gateway can be ready before all conversations have resumed. New messages to a resuming
conversation wait their turn.

Look for `restart-resume` in the logs. Each entry says whether a session was resumed, skipped
with a reason, or parked because it is still waiting. `waiting-for-access` means the person's
access cannot be checked yet. "Resumed" means the agent was asked to
continue, not that it finished. `resume deferred: agent database unavailable` names an agent
whose database could not be opened; other agents are not affected.

### Resume scope

To stop work from resuming across a boundary, such as a new deployment, set
`OPENCLAW_GATEWAY_RESTART_RESUME_SCOPE` to a different token for each deployment. The Gateway
resumes only work that started under the same token. Other work ends and is logged as
`scope-changed`, and people with queued messages see that the Gateway restarted before their
message ran. Work from before you first set a token also ends.

### Upgrade from legacy recovery

- **From a version with legacy main-session recovery:** a conversation continues only if it was interrupted within the last six hours. Otherwise send a new message.
- **From 2026.10.9 or earlier:** startup and `openclaw doctor --fix` repair sessions left by the old recovery system. They back up the database first. Replies that were waiting to be sent are not sent again; their text stays in the backup. If Doctor names a session it cannot match, compare it with the transcript before you repair it.
- **With a `restart-sentinel.json` file from an old version:** run `openclaw doctor --fix`. Doctor archives the file.

## Automatic resume

- The resume message is in the agent's transcript but hidden in the Control UI chat. The answer appears as a new turn.
- If a conversation was running and also had a background command, the agent can reply twice.
- Pending approvals and browser connections are not restored.
- Stop, archive, and reset work as usual during a resumed turn.
- If a session cannot resume, it shows a notice. Fix the reported error, then send a new message. Archived and deleted sessions are skipped.
- Queued messages that cannot run end with `restart-unrecoverable` (sign-in not saved) or `revoked` (access removed).
- A plain-text message sent on your behalf by an authorized agent keeps your original sign-in and the sender’s tool limits. After restart, OpenClaw checks that the sending chat still exists and has not been reset, that the agent may still send on your behalf, and that you still have access. Unread messages keep their original IDs and order. A refusal leaves the text saved and adds a visible notice in the sending chat. Messages already read are not replayed. If delivery was uncertain, check what ran before resending.
- A message one chat sent another with `sessions_send` and that was still waiting runs after the restart if both chats still exist and access permits. Otherwise it is dropped, even after the sender was told `accepted`. Messages to an agent's own sub-agents are always dropped. The agent that sent a dropped message gets one note naming the chat it was for. It reads the note on its next turn and can send the message again if it is still needed. The note is not shown in the chat and does not start a turn. This includes an unread steer withdrawn during a clean restart in the built-in runtime, but not messages already read. If a restart leaves delivery uncertain, the sending agent gets a note to [check with the recipient before resending](/concepts/session-tool#read-the-result). A hard crash can leave no note. If the sending chat was reset or no longer exists, only the Gateway log records the outcome.

### Subagents

A resumed parent can read its sub-agents' transcripts and results, send new instructions, or
start replacements. See [Sub-agent operations](/tools/subagents/operations).

If the person who started a sub-agent lost access, its result is not delivered, and the chat
shows: "OpenClaw did not deliver a background task's result. The access of the person who
started it has ended. Ask them or a Gateway admin to restore that access, then start the task
again." Undelivered results older than seven days are dropped without a notice. If the Gateway had
saved that the parent read a result, it records that result as delivered, without a notice.

### Agent-requested restarts

When an agent restarts or updates the Gateway, the outcome is posted in its conversation. The
agent continues only if it was still running when the Gateway stopped. See
[Update reports](/cli/update#run-history-and-reports).

## What is not resumed

- Work that was not accepted before a crash
- Idle or finished sessions
- Archived or deleted sessions
- Sessions whose requester no longer has access
- Scheduled runs and external harness work, which follow their own rules
- Terminals and background processes
- Live `sessions_send` exchanges between agents: a sender waiting for an answer stops waiting
- Waiting `sessions_send` messages whose chats or access no longer exist, and those to an agent's own sub-agents. See [Automatic resume](#automatic-resume).

The conversation stays available. Send a new message to continue, and check anything the
agent may already have done.

## Unexpected exits

If the last run did not end cleanly, the next start logs
`previous Gateway run ended unexpectedly`. The last ten crash records appear in
`openclaw gateway status`, `health`, `status`, the Control UI Debug page, and `/readyz` for
local or signed-in callers. Doctor shows a **Fix now** warning after any crash in the last
24 hours, or three in the last seven days.

Where possible, the record includes the exit reason from systemd or launchd. Otherwise it says
`cause unknown`. If the Gateway may not read the systemd journal, the warning gives the
invocation ID so you can look it up.

systemd and launchd restart the Gateway. A foreground `openclaw gateway` does not restart
itself. If crashes repeat, see
[Gateway service and process troubleshooting](/gateway/troubleshooting/gateway-service-and-process#unexpected-gateway-exits).

## A wedged main thread

If the Gateway makes no progress for five minutes, it kills itself so that the service manager
can restart it. You cannot change this limit. The service's stderr log contains
`main-thread stall recovery:` with the process ID and time, and often earlier
`main-thread stall in progress:` lines that show what was running. These lines are in the
systemd journal, the launchd stderr log, or the macOS app's Gateway log, and may be missing
from `openclaw logs`.

This is off while a debugger is attached.

<a id="graceful-restarts-drain-first" />

## Graceful shutdown

On a stop or restart, the Gateway refuses new requests and aborts running agents. It does not
wait for a long reply, tool call, or background process to finish. Agents get about two
seconds to send what they have, and the transcript is saved. Clients get a retryable error
and reconnect.

[`gateway.suspend.*`](/gateway/protocol/rpc-system-and-channels#system-and-identity) is
different: you can undo it, and it does not abort running sessions.

### Shutdown logs and exit status

| Result                                 | Meaning                                                    |
| -------------------------------------- | ---------------------------------------------------------- |
| Status `0`, or `SIGTERM` after cleanup | Clean stop                                                 |
| Non-zero status, or `SIGUSR2`          | Cleanup failed. Check the shutdown errors in the log.      |
| `SIGKILL`                              | Shutdown hung. stderr names the steps that did not finish. |

`state custody release is waiting for restart.close.persistence` means the Gateway is still
saving state. Let it finish.

<a id="maintenance-custody-observations" />

Gateway `status` shows running work under `activeWork` and unfinished state writes, such as
migrations and backups, under `writeCustody`.

### Systemd stop deadlines

OpenClaw's units set `TimeoutStopSec=330` and `KillMode=mixed`. The Gateway fits its cleanup
into the time limit of the running unit. `openclaw doctor --fix` and updates refresh the
generated unit, but not your own drop-ins. Check the result:

```bash
systemctl --user cat openclaw-gateway.service
systemctl --user show openclaw-gateway.service -p TimeoutStopUSec
```

Omit `--user` for a system service. See [Linux services](/platforms/linux).

### Launchd stop deadlines

OpenClaw's LaunchAgents set `ExitTimeOut=330`. The loaded job sets the limit, not the plist on
disk. Editing the plist or running `launchctl kickstart -k` does not reload it; reinstall the
service instead. Check the loaded value with `launchctl print`. Doctor updates the old
20-second default but keeps a value you changed. See [macOS Gateway](/platforms/macos).

## Host sleep and process freezes

After the host wakes up, the Gateway notices within about 30 seconds and reconnects its
channels once no work is running. The macOS app and the Linux companion pause a local Gateway
before sleep and resume it afterwards. They do not pause remote Gateways.

## Recovery after a failed update

After a failed interactive update, OpenClaw opens [`openclaw triage`](/cli/triage). It starts
the first coding agent it finds (Claude Code, Codex, OpenCode, then Pi), passes it the error,
and asks it to repair the installation. The agent keeps its normal approval settings.

After a failed update from the Control UI or an unattended update, run triage on the Gateway
host with the same profile and paths:

```bash
openclaw triage
openclaw triage --agent codex
```

`--non-interactive` collects diagnostics without starting an agent, as do updates with
`--json` or `--yes`. `--update-result <path>` adds a saved update failure.

<Warning>
Do not install an older version after a newer one has migrated your configuration or databases. See [Updating and recovery](/install/updating).
</Warning>

### Validation and activation

The new version is tested against a copy of your configuration and data while the old Gateway
keeps running. If a test fails, the new version is discarded. OpenClaw can first try an
[unattended repair](/install/updating#unattended-repair-on-your-own-inference).

After the switch, the updater checks the service, version, plugins, channels, and `/readyz`.
Each step may take up to `--timeout` (1800 seconds by default). Results are in the
[update run report](/cli/update#run-history-and-reports).

### Rollback

If those checks fail, the updater restores the previous version, and the run ends as
`rolled-back`. It can do this only when your configuration and database schema did not change.
Otherwise the new version stays and the updater tries to repair it:

| Reason                       | Meaning                                     |
| ---------------------------- | ------------------------------------------- |
| `state-migrated-no-rollback` | Configuration or data was already migrated. |
| `rollback-state-unverified`  | The database schema could not be compared.  |

A failed update exits non-zero even if the Gateway recovers later. Exit code `79` means the
previous version could not be safely restored, so the Gateway stays stopped. Repair the
installation before you start it. See
[Automatic rollback](/install/updating#automatic-schema-neutral-rollback).

### Platform notes

- **Windows:** the Scheduled Task stays off until the update is verified. If it is still off, check the update report for task errors.
- **macOS:** an interrupted update can leave the LaunchAgent installed but not loaded. `openclaw doctor` reports this. After a repair, `openclaw doctor --fix` starts the Gateway again unless you stopped it with `openclaw gateway stop --disable`. In that case, run `openclaw gateway start`, with the same profile.
- If the update was interrupted, run `openclaw update` again, or use Doctor and triage, before you start the Gateway.

## Safety valves and observability

While the crash-loop protection is active, the Gateway does not start channels automatically.
You can still connect to it. It starts the channels once it has been stable for long enough;
channels you stopped yourself stay stopped.

If the Gateway is reachable but channels stay down, check `openclaw gateway status --deep` and
`openclaw channels status --probe`, and fix the startup error. To start one channel anyway:

```bash
openclaw gateway call channels.start --params '{"channel":"<id>"}'
```

If startup stops with a migration or state error, run `openclaw doctor --fix` with the same
state and configuration.

## Verify recovery after an update

1. Check that the Gateway is ready.
2. Open each conversation that was running. It should show new work or an error you can act on.
3. Check that queued messages ran or show as failed.
4. Check that replies reached their channels. A healthy Gateway does not prove that.
