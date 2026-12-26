---
summary: "Run sessions on paired devices or throwaway cloud machines while the Gateway keeps the transcript, workspace, and credentials"
title: "Cloud Sessions"
sidebarTitle: "Cloud Sessions"
read_when: "You want sessions to run somewhere other than the Gateway host, or you are choosing between paired devices, cloud workers, automatic placement, and idle suspension."
status: active
doc-schema-version: 1
---

A cloud session is an ordinary session whose commands and file edits run on another machine. It appears in the sidebar and in chat like any other session. The model, transcript, and provider credentials stay on the Gateway.

Choose where a session runs in the **New session** place picker:

| Destination       | The machine                                                                       | Best for                                                    | Scope to dispatch                 |
| ----------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------- | --------------------------------- |
| Gateway (default) | The host running `openclaw gateway`, shown as **This computer**                   | Everyday sessions                                           | —                                 |
| Paired device     | Your own hardware, connected once with `openclaw connect`                         | Spare Macs, build boxes, servers you already own            | `operator.write`                  |
| Cloud worker      | A throwaway machine leased through [Crabbox](https://github.com/openclaw/crabbox) | Burst capacity, long jobs, isolation from your own machines | `operator.admin`, or a role grant |

OpenClaw and Codex sessions can use every destination.

## Start without a Gateway checkout

In **New session**, select a GitHub repository, then a paired device or cloud profile. Set the source ref under **Remote checkout** if you need one. The remote machine fetches the repository and creates the session branch; nothing is cloned on the Gateway. This does not work with providers that offer only SSH.

If you select a Gateway folder instead, OpenClaw uses a [managed worktree](/concepts/managed-worktrees) that includes your local changes and unpublished commits.

The session keeps using the commit it started from. To bring it back later, choose **Move session… → Gateway**. That needs access to the same commit. See [Dispatching a session](/gateway/cloud-workers/dispatching-a-session) for the API calls.

## Images and attachments

Attach images and PDFs in chat as usual, on any turn.

Attached files are kept under `media/inbound/openclaw-staged-<id>/` in the workspace and are ignored by Git. To publish one with your project, copy it to an ordinary project path.

Messages you send during a turn steer it, as in a local session. See [queue steering](/concepts/queue-steering#runtime-boundary).

## Paired devices: your own hardware as session hosts

Pair a machine and let it host sessions with one command:

```bash
openclaw connect <join-url> --service --session-host
```

- If the picker says a device needs an update, run `openclaw update` on it and reconnect.
- Windows devices cannot host OpenClaw sessions.
- If a device goes offline, its session waits for it to reconnect.

See [Nodes](/nodes) for pairing, capacity, and isolation, and [Connect](/cli/connect) for the CLI.

## Cloud workers: rented machines through Crabbox

Configure a profile under `cloudWorkers.profiles`. The bundled Crabbox plugin then creates machines on demand on AWS, Hetzner, and other backends, and removes them when the session stops. The machines hold no permanent credentials.

See [Cloud Workers](/gateway/cloud-workers) for profiles, requirements, and security.

## Viewing the session desktop

Open **Desktop** from a session to see the machine it runs on. The view follows the session when it moves. If you pick another source in the Desktop picker, the panel keeps your choice.

The machine must support desktop viewing. For cloud workers, turn on the [desktop lab and profile setting](/gateway/cloud-workers/desktop). Desktop opens view-only.

To paste text from your own clipboard, take control, choose **Keyboard**, then press **Command+V** (macOS) or **Ctrl+V** (Windows and Linux).

## Desktop and computer control

The agent's `computer` tool uses the same desktop you see in the Desktop panel. To enable it:

1. Turn on the **Cloud device desktop** lab.
2. Set `settings.desktop: true` on the Crabbox profile.
3. Use a vision-capable model and a tool profile that permits `computer`. For the `coding` profile, add `computer` to `tools.alsoAllow`.

A session on a paired device uses that device's Computer Control instead.

When you take control of a cloud desktop, the agent's input pauses. Ask the agent to resume and it takes control back; your viewer returns to view-only. You can take control again at any time. Interrupted input is not repeated.

The agent can control only the machine its session runs on. Screenshots stay in the transcript. See [Computer use](/nodes/computer-use) for supported actions.

If desktop cleanup fails after a turn, the reply is kept with a warning. Fix the reported problem before you retry.

## Automatic load balancing across devices

Choose **Auto** in the place picker, or dispatch with `autoDevice: true`, to let OpenClaw pick a paired session host. If no host qualifies, the error says why, for example that every host is disconnected, full, or needs an update.

See [Nodes](/nodes/session-hosting#host-openclaw-sessions) for the selection rules.

## Sleeping and waking: idle suspension and warm images

Two profile settings reduce cost and startup time:

- `suspendAfter: "2h"` saves the workspace and releases the machine after the session has been idle that long. You then pay only for stored snapshots. The next message starts a replacement. Sessions with active or queued work are not suspended.
- `settings.warmImage` saves a prepared repository as a snapshot, so later sessions start faster. It works on Linux and is on by default when the machine class is known. Set it to `false` to always start fresh.

See [Warm images](/gateway/cloud-workers/warm-images) and the [configuration reference](/gateway/config-cloud-workers).

## What stays with the Gateway

The Gateway keeps the transcript, the last saved workspace files, and every provider credential. If a machine is stopped, suspended, or lost, send another message to continue on a replacement.

- Changes made since the last save can be lost if the machine disappears. A normal stop saves first.
- Gateway updates keep the cloud machine and update OpenClaw on it. The machine must reconnect to finish. See [troubleshooting](/gateway/cloud-workers/troubleshooting).
- A Gateway restart interrupts the current turn. The turn is not repeated; send a message to continue.
- **Continue on Gateway…** works while a paired device is offline, but discards changes the device has not sent.
- After Stop, a session without a Gateway checkout can still show previews of changed files. Editing and full diffs need a running machine.
- Resetting a session keeps its repository and saved changes, but cancels unfinished publication. Publish again after the reset.

See [session lifecycle](/gateway/cloud-workers/session-lifecycle) for recovery steps.

## Related

- [Cloud Workers](/gateway/cloud-workers) — profiles, dispatch, moves, security model
- [Nodes](/nodes) — pairing, session hosting, capacity, container isolation
- [Control UI](/web/control-ui) — the place picker and session badges
- [Connect](/cli/connect) — one-command device onboarding
- [Managed worktrees](/concepts/managed-worktrees) — isolation for sessions sourced from a Gateway checkout
- [Sandboxing](/gateway/sandboxing) — limiting the damage local execution can cause instead
