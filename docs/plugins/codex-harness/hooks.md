---
summary: "Which hook layer owns each Codex turn event, and what the native hook relay can do"
read_when:
  - You are writing a plugin hook that must run on Codex turns
  - You need the native hook relay and approval bridge rules
title: "Codex hook boundaries"
sidebarTitle: "Hook boundaries"
---

Which hooks run on a Codex turn, and what they can change. Part of the [Codex harness](/plugins/codex-harness) guide.

## Hook boundaries

| Layer                                 | Owner                    | Purpose                                                     |
| ------------------------------------- | ------------------------ | ----------------------------------------------------------- |
| OpenClaw plugin hooks                 | OpenClaw                 | Plugins that work on both the OpenClaw and Codex harnesses. |
| Codex app-server extension middleware | OpenClaw bundled plugins | Behavior around OpenClaw dynamic tools.                     |
| Codex native hooks                    | Codex                    | Codex lifecycle and native tool policy from Codex config.   |

OpenClaw connects plugin hooks to Codex's `PreToolUse`, `PostToolUse`, `PermissionRequest`, and `Stop` events for each thread. It doesn't use project or global `hooks.json` files. `SessionStart` and `UserPromptSubmit` stay Codex-only.

### What each hook can do

| Hook                                                               | On Codex turns                                                                                                                             |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `before_tool_call`                                                 | Can block native tools, and can [rewrite](#rewrites) some. Full support for OpenClaw tools.                                                |
| `after_tool_call`                                                  | Observes native tools. Can't change them.                                                                                                  |
| `before_prompt_build`                                              | `systemPrompt` replaces OpenClaw's whole policy. An empty string clears it. See [Changing the system prompt](#changing-the-system-prompt). |
| `before_agent_finalize`                                            | Runs on Codex `Stop`. `revise` asks for one more model pass.                                                                               |
| `before_compaction`, `after_compaction`, `llm_input`, `llm_output` | Observe only. Payloads are not exact copies of Codex's requests.                                                                           |

Hook `messages` can start partway through a long Codex chat, at a saved Codex compaction note:

- `before_prompt_build` starts at the second-newest note saved before the chat's last answered turn, while the chat keeps its Codex thread.
- `before_compaction` and `after_compaction` start at the second-newest note already saved. The compaction that is running doesn't count yet.
- `agent_end` for a turn that fails to start gets the messages that turn read.

With fewer than two such notes, or when an OpenClaw compaction or reset is newer than the note, hooks get the usual history. `before_prompt_build` also gets the usual history when the chat has no Codex thread yet or OpenClaw replaces one that is nearly full.

Codex's own `hook/started` and `hook/completed` notifications appear as `codex_app_server.hook` agent events for debugging. They don't run plugin hooks.

### Tool names

Plugin hooks see `Bash` as `exec`, `write_stdin` as `process`, and `spawn_agent` in the multi-agent V2 namespace (`collaborationspawn_agent` by default) as `spawn_agent`. Any other Codex tool keeps its own name in lowercase.

<Warning>
`before_tool_call` doesn't see input typed into a command that is still running, such as a REPL. Codex runs no `PreToolUse` hook for `write_stdin`, even when your matcher names `process`.
</Warning>

To block that input, set `tools.deny: ["process"]`, globally or for one agent. This also turns off Codex's native shell; shell commands then use OpenClaw's tools, which run `before_tool_call` every time. Placements that need the native shell, such as `remote-exec` or an attached thread, reject the turn.

If OpenClaw doesn't answer a hook in time, `PermissionRequest` and enforced `PreToolUse` calls are denied. Codex itself allows the call if the hook process fails to start or reaches Codex's own timeout.

### Rewrites

`before_tool_call` can replace the `command` of the native shell and `apply_patch`, and the JSON arguments of MCP tools within [these limits](/plugins/codex-harness/v1-support-contract#mcp-rewrite-limits). Codex then applies its normal approval and sandbox policy. OpenClaw denies the call for any other rewrite, such as extra shell fields like `workdir`, other native tools, or a rewrite during an approval.

Another Codex hook from a different config layer can replace OpenClaw's rewrite, and OpenClaw doesn't see it.

### Approvals

If `before_tool_call` returns `requireApproval`, OpenClaw shows the prompt when Codex asks for approval of the same tool use. When Codex approvals are on (`approvalPolicy` is not `"never"`), OpenClaw leaves out the `PermissionRequest` hook, and Codex's reviewer handles escalations first. See [Native permissions](/plugins/codex-harness/permissions).

### Changing the system prompt

A `systemPrompt` replacement applies to the whole conversation, including Codex subagents and compaction. Codex's own `instructions` or `model_instructions_file` and your project instructions stay in effect.

- When the policy changes, OpenClaw unloads the thread and resumes it with the new policy. The history and thread ID stay the same. Older policy text can stay in the history but is marked as replaced.
- Another client that has the same thread open can block the change, and the turn stops before the model runs. Close that client and retry. On a shared app-server, another client can also load the old policy again, so let only OpenClaw use the thread.
- Incognito conversations can't change policy. Restore the previous policy or start a new incognito conversation.

## Remote native hook callbacks

A Codex app-server on another machine can't reach the Gateway's local hook listener. Set `plugins.entries.codex.config.appServer.nativeHookRelay` to use an HTTPS callback:

| Field                 | Value                                                                                                                        |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `url`                 | External base URL that routes to `/__openclaw__/native-hook` on the Gateway                                                  |
| `credentialDirectory` | Private directory on the app-server host, outside the model workspace and file-transfer roots. OpenClaw writes a token there |

- Install trusted CA certificates for the hook processes. TLS checks stay on, and redirects are refused.
- If hook processes reach the Gateway only through an HTTP proxy, set `NODE_USE_ENV_PROXY=1` with `HTTPS_PROXY`, and `NO_PROXY` if needed, in their environment.
- The token allows only hook callbacks, not Gateway operator access. Each tool event is accepted once. A Gateway restart invalidates old tokens.
- The directory doesn't protect against other code running as the same OS user.
- Invalid configuration or a failed delivery stops the turn; there is no fallback. The Gateway logs every callback, and refusals as warnings.
