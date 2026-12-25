---
doc-schema-version: 1
summary: "Codex on a paired device, either harness on a cloud profile, and per-session operating system and machine class"
title: "Placement and machine selection"
read_when: "You are choosing where a session runs, or overriding its operating system or machine size."
---

Choose the machine a session runs on: a paired device or a cloud profile, and for cloud profiles the operating system and machine size.

## A deployment-required OpenClaw destination

An operator can set [`cloudWorkers.requiredProfile`](/gateway/config-cloud-workers#required-worker-profile) so that every session uses one profile. The Control UI then shows that destination without a picker, and requests for another target are rejected. Users do not need dispatch permission.

If preparation fails, your first message stays unsent. Choose **Retry** or **Stop**. The session never falls back to the Gateway host.

Sessions that require sandboxing cannot use a paired-device profile, because a device's workspace does not confine its OS account. Use a cloud worker profile for them.

The rest of this page applies when no profile is required.

## Codex on a paired device

1. Install and enable the `codex` plugin in both the Gateway's config and the node's own config. If either uses `plugins.allow`, include `codex`.
2. Allow `codex.exec-server.stdio.v1` in `gateway.nodes.commands.allow`.
3. Approve the node's updated pairing if asked.
4. Choose the device in the Control UI **Place** picker, or dispatch from the CLI:

   ```bash
   openclaw gateway call sessions.dispatch \
     --timeout 1500000 \
     --params '{"key":"agent:main:device-work","deviceId":"<paired-device-id>"}'
   ```

5. Approve the launch when prompted. If you deny it, nothing starts.

<Warning>
Approving the launch does not override [Codex's native execution permissions](/plugins/codex-harness/placement#native-execution-permissions). The workspace is not an OS sandbox. Use a separate low-privilege node account to limit what the exec-server itself can access.
</Warning>

Limits:

- Requests that carry credentials are blocked before they reach the device. Run them on the Gateway.
- `/btw` side questions do not work.

See [Run Codex on a paired device](/plugins/codex-harness/placement#run-codex-on-a-paired-device) for configuration examples.

## Codex or OpenClaw on a cloud profile

One Crabbox profile can host both. Select a model, then select the profile under **Cloud**. Codex needs the same command allowlist and approval as on a paired device.

To do this over RPC, create the session, dispatch it, then send the first message. Dispatch needs `operator.admin`, or a role that grants the profile.

```bash
openclaw gateway call sessions.create \
  --params '{"key":"agent:main:big-refactor","repository":{"url":"https://github.com/example/project.git","ref":"main"}}'

openclaw gateway call sessions.dispatch \
  --timeout 1500000 \
  --params '{"key":"agent:main:big-refactor","profileId":"aws"}'
```

- `ref` can be a branch, tag, or commit. Omit it for the default branch. The session keeps the commit it first used, even if the branch moves.
- Do not combine `repository` with `cwd`, `projectId`, `projectGitUrl`, `worktree`, or worktree names. Do not include a first message in this call.
- To use a Gateway checkout instead, create the session with `{"worktree":true,"cwd":"/path/to/repo","worktreeName":"big-refactor"}`.

### Private repositories

Private repositories are fetched with the shared [`tools.github`](/gateway/config-tools#tools-github) identity. Seeing a repository in the Control UI picker does not prove that this identity can read it, and personal accounts are never used for checkout. If the identity cannot be read, dispatch stops. Reconnect it in Settings, then retry.

GitHub credentials are not stored on the worker during checkout. Later turns can use your [GitHub identity](/gateway/config-tools/github-identity).

Repository setup (`.openclaw/worktree-setup.sh`) runs only when an administrator creates and dispatches the session. Files listed in `.worktreeinclude` are not copied, because there is no Gateway checkout.

<a id="provider-identity-in-the-picker" />
<a id="choose-a-machine-class-per-session" />

## Choose an operating system and machine class per session

`settings.target` and `settings.class` set a profile's defaults. The default target is Linux.

In **New Session**, hover over a profile under **Cloud** to see its **Operating system** and **Machine** options. Only systems the backend supports appear. Dispatch, Move, and Restart offer the same choices.

Over RPC, pass `os` and `machineClass` with `profileId`. Omit either to use the profile's default. They are not valid with `deviceId` or `autoDevice`.

```bash
openclaw gateway call sessions.dispatch \
  --timeout 1500000 \
  --params '{"key":"agent:main:big-refactor","profileId":"aws","os":"linux","machineClass":"tiny"}'
```

- Use `windows/normal` for native Windows and `windows/wsl2` for Linux inside Windows. See [Windows prerequisites](/gateway/cloud-workers/setup-and-bundle-installation#native-windows-prerequisites).
- A profile with `settings.setup` cannot switch between native Windows and the other systems, because the setup script would not run. Create a separate Windows profile.
- vCPU and RAM appear only when the provider reports them. If no machine list appears, the profile's default still works.
- Listed machines are not a promise of available capacity.
- If your Crabbox config sets a provider-native size, that size wins over the class you pick.

See the [Crabbox machine catalog](/gateway/config-cloud-workers#crabbox-machine-catalog) for how choices are listed.

## Related

- [Dispatching a cloud session](/gateway/cloud-workers/dispatching-a-session)
- [Session lifecycle](/gateway/cloud-workers/session-lifecycle)
- [Cloud worker configuration](/gateway/config-cloud-workers)
