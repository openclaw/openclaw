---
summary: "Who can start a cloud session, repository choices, child sessions, and supported runtimes"
title: "Dispatching a cloud session"
read_when: "You are starting a session on a cloud profile, or a cloud destination is not offered."
---

Start a session on a cloud worker, and find out why a cloud destination may be missing.

## Dispatching a session

Open **New session** and choose a device under **Cloud**. A cloud destination appears when:

1. You have `operator.write`, plus administrator access or a role that lists the profile in `workerProfiles`.
2. At least one cloud profile is configured and allows dispatch.
3. The selected agent runtime [supports cloud placement](#runtime-support).

Without administrator access, you can dispatch only sessions you created. Setup scripts and moves to cloud profiles always need an administrator.

From the CLI, a shared-secret connection must ask for admin access: pass `--admin` to `openclaw gateway call sessions.dispatch`. See [Gateway calls](/cli/gateway/query#gateway-call-%3Cmethod%3E).

### Choose what the session works on

| Choice                | Result                                                                                    |
| --------------------- | ----------------------------------------------------------------------------------------- |
| **New workspace**     | An empty working directory. This is the default. Local files are not copied.              |
| **GitHub repository** | The worker fetches the branch you pick. Nothing is cloned on the Gateway.                 |
| **Gateway folder**    | Must be a Git checkout. The worker gets a managed worktree with your unpublished commits. |

### While the worker starts

Your first message is queued and sent when the worker is ready. It survives a Gateway restart.

- If you choose **Stop cloud device…** during setup, the message is not sent. Choose **Retry** to send it.
- If startup fails or times out, the notice tells you whether the message was sent. **Retry** checks the existing worker first.
- If a failed worker still needs cleanup, stop it before you start another.
- `sessions.dispatch` returns a busy error while the session has an active turn. Wait, then retry.
- A cloud badge warns when the worker is low on disk space.

### Cloud child sessions

When an OpenClaw session on a worker uses `sessions_spawn`, the child runs on its own worker with the same profile. In an [existing device folder](/nodes/session-hosting#work-in-an-existing-device-folder), children share the folder and device instead.

- Put the whole assignment in `task`: background, expected output, and small excerpts. The child does not see the parent conversation.
- Only `task`, `label`, `agentId`, `model`, and `runTimeoutSeconds` are accepted. You cannot attach files or choose a folder.
- Acceptance is not the answer. Wait for the completion message.
- To read the child's answer later, call `sessions_history` with the returned `childSessionKey`. Check `truncated`, `contentTruncated`, and `droppedMessages` before you rely on exact text.

See the [sub-agent tool reference](/tools/subagents/tool-reference) and [sub-agent announce](/tools/subagents/announce#why-prefer-sessions_history).

### Runtime support

| Runtime  | Cloud workers and paired devices                                                                                              |
| -------- | ----------------------------------------------------------------------------------------------------------------------------- |
| OpenClaw | Supported. A device profile with `settings.inference: "worker"` is refused; set it to `"gateway"`.                            |
| Codex    | Supported when you [allow its node command](/gateway/cloud-workers/placement-and-machine-selection#codex-on-a-paired-device). |
| Others   | Not offered unless the runtime declares cloud support.                                                                        |

The model always runs on the Gateway. Only commands and file tools run on the worker. If the worker is unavailable, those commands fail; they never run on the Gateway host instead.

## Related

- [Placement and machine selection](/gateway/cloud-workers/placement-and-machine-selection)
- [Session lifecycle](/gateway/cloud-workers/session-lifecycle)
- [Troubleshooting](/gateway/cloud-workers/troubleshooting)
