---
summary: "Verified Codex setup, approval posture, and scheduled app access"
read_when:
  - You are choosing an approval posture
  - Ask OpenClaw cannot verify your Codex executable
  - An automation uses Codex apps
title: "Codex app-server policy"
sidebarTitle: "App-server policy"
---

Which app-server OpenClaw trusts, how native approvals work, and what limits scheduled app access. Part of the [Codex harness](/plugins/codex-harness) guide.

## App-server policy

By default the plugin starts its managed Codex binary over local stdio. After you install or remove Codex on the Gateway host, run `openclaw plugins reload codex` or restart the Gateway. For other binaries and transports, see [App-server transport](/plugins/codex-harness/app-server-transport).

### Verified setup

Setup in Ask OpenClaw verifies that a model answers through the selected Codex.

- It accepts a native Codex executable or the official `@openai/codex` npm launcher. It cannot verify other wrapper scripts or an `app-server proxy`.
- Initial setup and sign-in need local stdio. For a WebSocket or Unix socket app-server, finish sign-in on that host and configure the endpoint first; Ask OpenClaw can then verify the configured model.
- Remote verification trusts the configured service. It does not check the remote executable. A change to the endpoint, credentials, version, or reported Codex home needs a new verification.
- Setup rejects an inherited `NODE_OPTIONS` that can load code, such as `--require` or `--import`, or that it does not recognize. Resource, warning, DNS order, network family, proxy, and CA options are allowed, for example `--dns-result-order=ipv4first --no-network-family-autoselection`. If Codex doesn't need the variable, remove it with `appServer.clearEnv`.

To keep agent workspace files on a remote app-server host too, follow the [split-storage setup](/nodes/file-transfers#split-storage-setup): pair a file node that can access the app-server's workspace and set `appServer.remoteWorkspaceRoot` to the same root. This is different from [paired-device execution](/plugins/codex-harness/placement), which keeps the app-server on the Gateway.

### Approval posture

Local stdio sessions run without approval prompts by default. To have Codex review escalations, set `tools.exec.mode: "auto"`:

```json5
{
  tools: { exec: { mode: "auto" } },
  plugins: { entries: { codex: { enabled: true } } },
}
```

See [Codex approval and sandbox modes](/plugins/codex-harness/approval-and-sandbox) for what each mode sets, and [Permission modes](/tools/permission-modes) for a comparison with host exec and ACPX.

### Native approval audit evidence

With `tools.exec.mode: "ask"` and the `user` reviewer, native command and file prompts go to the OpenClaw operator.

- File prompts offer one-shot and session approval. Command prompts offer only the decisions Codex can keep, which may be allow-once and deny.
- **Allow always** on a command uses session trust when Codex offers it. Otherwise it can ask Codex to save a permanent allow rule; the prompt shows the exact command prefix or network host. Codex saves the rule, and OpenClaw doesn't confirm that it was saved.
- A `CWD:` line appears when the command runs outside the turn's working directory.
- If another Codex client answers first, the pending prompt closes.

When execution identity collection is enabled, [`openclaw audit --run <run-id> --explain`](/cli/audit) reports the outcome: allow-once, allow-always, denial, no-route, expiry, or cancellation. It contains no command text, patch content, or paths. Decisions made by Codex auto-review, full-access policy, or hooks create no operator approval record.

## Auth order

See [Auth and environment isolation](/plugins/codex-harness/auth#auth-and-environment-isolation) for credential selection, usage limits, and API-key handling.

<a id="short-isolated-completions" />

For short system-owned completions such as titles, see [Background text completions](/plugins/codex-harness/runtime-behavior#background-text-completions).

## Scheduled app authority

An automation created from a Codex turn without an explicit `toolsAllow` list saves that turn's callable tools and app policy.

- With a ChatGPT profile, app access stays tied to that profile and account.
- Without one, access is tied to the configured WebSocket app-server. If you sign that endpoint in to another account, later runs use the new account within the saved limits.
- When a tool chooses the account at call time, the strictest combination of account and default policies applies. An approval requirement can block the action even if one account allows it.
- Saved automations, including **Run now**, decline interactive native plugin and hosted-app approval requests. A registered native plugin can proceed when its policy already permits the request. Run the action in a chat for interactive approval. The automation’s activity history records policy refusals.

A run fails before it uses any app if you remove the endpoint, change its connection settings or managed requirements, or lose access to a saved app. The error appears in the automation's run history. Restore the connection, or recreate the automation from a new signed-in owner turn.

Before you roll back to a build without configured-endpoint authority, disable these jobs with `openclaw automations disable <id>` and check them with `openclaw automations list --all`. An older build does not enforce these limits. Keep the jobs disabled until you return to a supporting build, or recreate them. See [Automations](/automation/cron-jobs).

## Environment isolation

See [Auth and environment isolation](/plugins/codex-harness/auth#environment-isolation) for `CODEX_HOME`, `HOME`, and `appServer.clearEnv`. Local Codex processes also use the [agent Git maintenance defaults](/concepts/managed-worktrees).

## Local testing env overrides

See [Environment overrides](/plugins/codex-harness/app-server-transport#environment-overrides).
