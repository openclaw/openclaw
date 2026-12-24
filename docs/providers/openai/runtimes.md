---
summary: "Choose an OpenAI runtime and understand native Codex auth"
doc-schema-version: 1
read_when:
  - You need to know whether a turn runs on OpenClaw or the native Codex harness
  - You are mapping the openai, codex, and agentRuntime names to layers
  - You are debugging native Codex app-server account selection
title: "OpenAI runtimes and Codex auth"
sidebarTitle: "Runtimes and Codex auth"
---

## Naming map

| Name you see                            | Layer             | Meaning                                                                  |
| --------------------------------------- | ----------------- | ------------------------------------------------------------------------ |
| `openai`                                | Provider prefix   | OpenAI model refs. Does not select a runtime.                            |
| `codex` plugin                          | Plugin            | Bundled plugin with the native Codex runtime and `/codex` chat controls. |
| provider/model `agentRuntime.id: codex` | Agent runtime     | Always use the native Codex runtime.                                     |
| `/codex ...`                            | Chat command set  | Control Codex threads from a conversation.                               |
| `runtime: "acp", agentId: "codex"`      | ACP session route | Runs Codex through ACP/acpx.                                             |

## Implicit agent runtime

When `agentRuntime` is unset or `auto`, OpenClaw chooses the runtime from your endpoint
and settings:

| Your configuration                                                   | Runtime               |
| -------------------------------------------------------------------- | --------------------- |
| Official OpenAI or ChatGPT HTTPS endpoint, with no request overrides | Codex may be selected |
| `api: "openai-completions"`                                          | OpenClaw              |
| Custom endpoint                                                      | OpenClaw              |
| Request overrides on the provider or model                           | OpenClaw              |
| Official endpoint over plain HTTP                                    | Rejected              |

`params.fastMode` and `params.thinking` do not count as request overrides. See
[Runtime selection](/concepts/agent-runtimes#runtime-selection) for the ones that do.

To choose the runtime yourself, set `agentRuntime.id` to `"openclaw"` or `"codex"`. With
`"codex"`, a route or sign-in that Codex does not support is rejected. A request
override can still make the turn run on OpenClaw.

The runtime does not decide who pays. If you have both a subscription and an API key,
OpenClaw prefers the subscription. If you choose the OpenClaw runtime, it prefers the
API key. To set the order yourself, use `auth.order.openai`.

Run `openclaw doctor --fix` to change older `codex/*` and `openai-codex/*` refs, auth
profiles, and auth order to `openai`. Doctor tells you if this changes how a model is
billed.

Adding or refreshing OpenAI sign-in keeps your current default model unless you use
`models auth login --set-default` or `models set`.

## Native Codex app-server auth

The native Codex runtime chooses an account in this order:

1. OpenAI auth profiles for the agent, in the order set by `auth.order.openai`.
2. Your own Codex login, only if you set `appServer.homeScope: "user"` and no OpenClaw
   account is selected.
3. `CODEX_API_KEY`, then `OPENAI_API_KEY`, only for a local app-server that has no
   account.

Without `homeScope: "user"`, OpenClaw does not use a Codex login on the same machine.
Sign in with `openclaw models auth login --provider openai` and select that profile.

OpenClaw does not read credentials that you copy or mount into the agent's
`codex-home/auth.json`. Import them first:

```bash
openclaw migrate plan codex --from <codex-home> --agent <agent-id> --include-secrets --item auth:openai
openclaw migrate apply codex --from <codex-home> --agent <agent-id> --include-secrets --item auth:openai --yes
```

If you sign in with a subscription, `OPENAI_API_KEY` in the Gateway environment does not
replace it.

If the subscription reaches a Codex usage limit, OpenClaw uses your next `openai:*`
profile until the limit resets. The model and runtime stay the same. Purchased credits
on the same account can cover exhausted usage; other quota limits and spending caps
still apply.

Chat `/status` shows which authentication the session uses.
