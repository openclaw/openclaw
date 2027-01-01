---
summary: "Place Codex native execution on a paired device or a cloud worker"
read_when:
  - You want Codex commands to run on another machine
  - You are approving the Codex node exec-server command
  - You are placing a Codex session on a cloud worker
title: "Run Codex on another machine"
sidebarTitle: "Remote placement"
---

Run Codex's commands and file access on a paired device or cloud worker. The app-server, model connection, provider login, and transcript stay on the Gateway. Part of the [Codex harness](/plugins/codex-harness) guide.

## Run Codex on a paired device

This moves the whole session (`remote-exec` placement). It is different from `node_exec` and `tools.exec.host: "node"`, which run single commands.

<Warning>
Launch approval lets the exec-server start. It does not override Codex permissions or managed requirements. The workspace itself is not an OS sandbox. Pair only trusted devices and use a separate low-privilege node account.
</Warning>

1. Install and enable the Codex plugin on both the Gateway and the node. If either uses `plugins.allow`, add `codex` there.
2. On the Gateway, allow the node command:

   ```json5
   {
     gateway: { nodes: { commands: { allow: ["codex.exec-server.stdio.v1"] } } },
     plugins: { entries: { codex: { enabled: true } } },
   }
   ```

3. Enable session hosting on the node and reconnect it. It must offer the `codex.exec-server` capability. If its commands changed, find the request with `openclaw nodes pending` and approve it with `openclaw nodes approve <requestId>`.
4. Choose the device in the Control UI **Place** picker, or move an existing managed-worktree session:

   ```bash
   openclaw gateway call sessions.dispatch \
     --params '{"key":"agent:main:device-work","deviceId":"<paired-device-id>"}'
   ```

5. Approve the launch when asked.

### Launch approval

| Choice           | Effect                                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Allow once**   | One launch                                                                                                                                                                                       |
| **Allow always** | Later launches for the same session, node, and workspace. Ends after 30 days, when the Gateway restarts, or when you move the session, pair again, or change the environment. Not always offered |
| **Deny**         | Nothing starts                                                                                                                                                                                   |

Session **Full access** skips the prompt only when the node's own `tools.exec` policy and exec approvals also allow full access. A local deny always blocks, and a local ask or allowlist needs a person. If Full access is refused, use a normal permission mode, or change the node's policy and reconnect it. The Gateway and node must both support this check.

If an approval expires or is denied, retry the action and approve the new request. Signing in again doesn't help.

### Native execution permissions

On paired devices and enrolled cloud nodes, Codex uses the configured permissions when it starts or resumes a thread. In `read-only` mode, native commands cannot write files. In `workspace-write` mode, they can write in the admitted workspace and any temporary directories Codex permits, not anywhere the node account can write. Both modes restrict command network access. When you configure `appServer.networkProxy`, the selected Codex profile supplies the filesystem and network rules instead. If the node cannot enforce its policy, execution can fail even after you approve the launch.

If a workflow stops working after an upgrade, check its write locations and network dependencies against the session policy. A previous turn or launch approval is not a grant for the next turn.

### Limits

- **Network:** the Gateway blocks HTTP requests that carry authorization, cookies, API keys, or other credentials. Run those on the Gateway. Messages are limited to 64 MiB.
- **Credentials:** the device gets no provider, cloud, or GitHub credentials. Codex uses a temporary `HOME` and `CODEX_HOME` there.
- **Files:** finished changes come back to the Gateway worktree, or to a saved checkpoint for repository-only sessions.
- **Disconnects:** a lost connection or cancelled turn ends the attempt and its remote process. Start a new attempt after you reconnect.
- **Side questions:** `/btw` isn't available.
- **Logging:** commands inherit the exec-server's `RUST_LOG`. Set it in the command to change it.

Codex doesn't use an OpenClaw worker slot, so a device with no free slots can still run it. See [Cloud workers and paired-device placement](/gateway/cloud-workers) and [Node command policy](/nodes/command-policy#command-policy).

## Run Codex on a cloud worker

A Crabbox cloud-worker profile works for both OpenClaw and Codex sessions. You need `operator.admin`.

1. Enable the Codex plugin and allow `codex.exec-server.stdio.v1` on the Gateway, as [above](#run-codex-on-a-paired-device).
2. In the profile, install only what the machine needs: a supported Node.js release, npm, and your project tools. OpenClaw installs itself and the Codex plugin. See [Bundle installation](/gateway/cloud-workers#bundle-installation) for build and registry access.
3. Select a Codex model, then choose **Cloud · profile** in New Session or Move Session. Start from a GitHub repository URL and optional ref, or from a managed-worktree session. Repository sessions need a managed node; SSH-only providers can't create them.

The approval rules and limits above also apply here. A failed attempt never falls back to the Gateway or SSH. See [Cloud workers](/gateway/cloud-workers) for profiles and cleanup.
