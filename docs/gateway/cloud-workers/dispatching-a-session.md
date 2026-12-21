---
summary: "Eligibility gates, the Control UI Place picker, cloud child sessions, and runtime support"
title: "Dispatching a cloud session"
read_when: "You are starting a session on a cloud profile, or a cloud destination is not offered."
---

How an authorized session reaches a cloud destination, what the Control UI requires before offering one, and which runtimes can use it.

## Dispatching a session

In **New session**, choose a device under **Cloud**. The picker uses **This computer** for the Gateway’s device and **Device size** for a cloud device’s size.

Administrators can run an authorized session on a configured cloud profile, including a fresh workspace without a repository. An operator with `operator.write` can also dispatch a session they created to a profile listed in their current role’s `workerProfiles`. An omitted or empty list grants no additional cloud dispatch access. Session ownership and current role grants are revalidated before placement lifecycle changes commit. Setup scripts and moves to cloud profiles remain administrator-only.

Shared-secret CLI connections have no named role grant. For explicit profile
dispatch, pass `--admin` to `openclaw gateway call sessions.dispatch` to request
`operator.admin`. The Gateway still checks that the connection may hold that scope.
See [Gateway calls](/cli/gateway/query#gateway-call-%3Cmethod%3E).

Fresh workspaces can be created and dispatched concurrently. Creating another session's workspace does not invalidate a dispatch already in preparation; changes to the selected session's own workspace binding or archive status still prevent stale dispatch.

Your queued first message and read-status updates can overlap cloud setup without canceling it.

If the session already has an active turn, `sessions.dispatch` returns a busy error without interrupting the turn or starting worker provisioning. Wait for the turn to finish and retry dispatch.

In the Control UI, open **New session** and choose a **Cloud** destination. A cloud destination is available when these eligibility gates pass:

1. The connected operator has `operator.write` scope and either administrator access or an explicit role grant.
2. `environments.list` advertises at least one configured profile in `dispatchableProfileIds`.
3. The selected agent runtime advertises cloud placement support.

Without an explicitly selected folder, project, or worktree, remote sessions default to **New workspace**: an empty, isolated working directory. You can also choose **New workspace** from the project picker. No repository, initial commit, or Gateway folder is required. OpenClaw uses a private backing repository for each fresh session so workspace snapshots, recovery, and cleanup keep their normal behavior; sessions do not share Git remotes or history. Existing local files are not copied into the new workspace.

With a repository selected, the branch picker shows **From main** (or the selected branch); before a ref is selected, it shows **Starting branch**. With a GitHub repository selected, it lets you choose the source ref without cloning on the Gateway. With a Gateway folder selected, cloud selection enables its managed worktree and still requires that folder to be a usable Git checkout. Selecting a destination does not discard an explicit source while Git discovery is pending; choose **New workspace** to start empty instead. The Gateway creates the session and records its cloud destination, then durably queues the first prompt while the device starts. The turn begins when placement becomes active. The server badge in the session sidebar shows the durable placement state. Startup recovery retains the workspace selection along with the destination and first message.

When preparing a Gateway folder on a node, OpenClaw preserves its credential-free HTTP, HTTPS, or Git transport `origin` if the node checkout has none. Existing node origins remain unchanged. Origins with embedded credentials, query strings, fragments, or other schemes are not forwarded. Full workspace replacement retains the existing [Git metadata recovery limits](/gateway/cloud-workers/session-lifecycle#accept-a-completed-turn).

If the origin cannot supply the selected local commit, OpenClaw discards the incomplete clone and transfers the Gateway's exact workspace snapshot, including its Git base. Unpublished local commits do not need to exist on the origin.

If the Gateway restarts during provisioning, the pending first message waits for recovery and continues automatically when its worker is ready. Temporary startup or suspension errors do not cancel setup. The first message stays before later recovery notices in the chat, including after reconnecting.

If the Gateway cannot find the new session, the Control UI keeps your unsent prompt and shows **Retry**. A session lookup that overlaps setup waits for the existing dispatch to finish before reporting a missing session.

If startup recovery times out, the notice distinguishes setup still in progress from a Gateway that could not confirm completion, and confirms that the first message has not been sent. **Retry** checks the existing worker first. It checks delivery of an already submitted prompt using the same message identity. A prompt not yet submitted enters the Gateway queue once its destination is recorded. A replacement is requested only when the placement permits a new dispatch; a failed worker that still needs cleanup must be stopped first. Reconnecting alone never requests a replacement.

Choosing **Stop cloud device…** while the new session is still provisioning pauses its initial message before requesting teardown. A late dispatch response cannot send that message. The draft stays visible for **Retry** and is not resubmitted automatically. Regular session drafts survive reconnects and page reloads; incognito drafts remain only in the current page. If the first message was already sent, uncertain delivery remains **Check delivery** rather than starting another turn.

While a placement is active, OpenClaw automatically samples available space on the remote workspace volume. Low-space warnings appear in the selected chat and on the session's cloud badge. They are advisory, clear automatically after space recovers, and do not stop or reclaim the worker.

### Cloud child sessions

When an OpenClaw worker uses `sessions_spawn`, the Gateway creates a visible child session, provisions a worker with the parent's profile, and submits the initial task before returning acceptance. The call does not wait for the child task to finish. Managed-workspace sessions give each child a separate managed worktree. A session in an [existing device folder](/nodes/session-hosting#work-in-an-existing-device-folder) instead keeps its children in that same folder on the same device, including when `agentId` selects another allowed agent. These children share files in place; no Git checkout is required.

Put the complete assignment in `task`. The Gateway submits that literal text as the child's first message. `label` only names the run in the UI. The placed-worker interface accepts only `task`, `label`, `agentId`, `model`, and `runTimeoutSeconds`. It cannot fork the parent conversation, attach files, or select a working directory. Include the background, expected output, and any small source excerpts in `task`. Otherwise, point the child to files you have verified are available in its workspace. A path in the task text does not select a different folder. See the [sub-agent tool reference](/tools/subagents/tool-reference).

The spawn receipt identifies the child run and says that a completion message is expected. Wait for that completion. Acceptance is not the child's answer. If you need to inspect the answer afterward and the tool and session access permit it, call `sessions_history` with the returned `childSessionKey`. For example, `{"sessionKey": "<childSessionKey>", "limit": 1}` reads the latest session message. The latest message may belong to a later task or have no text after message-tool delivery. Read a larger history window or page backward to match the intended task with its assistant reply before quoting it. Check `truncated`, `contentTruncated`, and `droppedMessages` before relying on exact text. These flags describe the returned content and do not identify its task. History has size limits and cannot guarantee recovery of a complete truncated reply. See [sub-agent announce](/tools/subagents/announce#why-prefer-sessions_history).

While `sessions_spawn` is waiting, the parent remains an active turn under its existing run timeout. Quiet provisioning alone does not let a queued message take over the parent or make recovery abort it early. Worker progress does not extend the timeout, and the **Stop** control on **Chat** or `/stop` can still cancel the turn. Use **Stop cloud device…** separately to reconcile the workspace and release the cloud device.

### Runtime support

- **OpenClaw** uses `remote-exec` placement. The Gateway runs each turn with the native runner, including model inference, and sends commands and file tools to the remote host through the `node` sandbox backend on an enrolled node or paired device, or the `ssh` sandbox backend on an SSH-backed provider. A paired-device profile with `settings.inference: "worker"` refuses OpenClaw turns; set it to `"gateway"`.
- **Codex** uses `remote-exec` placement on the same bundled Crabbox cloud profile, an eligible paired device, or a provider that advertises an SSH-backed execution carrier. The Gateway keeps the Codex app-server and authentication local; an enrolled cloud node runs only the explicitly authorized Codex exec-server and does not start an OpenClaw worker child.

The Control UI checks each cloud destination's advertised execution modes in both New Session and Move Session. One Crabbox **Cloud · profile** row is selectable for OpenClaw and Codex, while a provider that doesn't advertise `remote-exec` stays disabled for both. An incompatible move is rejected before the active source starts draining or changes its durable placement.

Other runtimes remain unavailable unless their harness explicitly declares a cloud placement mode. Cloud targets are not offered for external CLI session catalogs. Remote-exec refuses execution if the selected provider or placement sandbox is unavailable; it never falls back to running the operation on the Gateway host.
