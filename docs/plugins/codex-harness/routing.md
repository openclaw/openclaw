---
summary: "Choose which OpenAI routes select Codex and shape the deployment around them"
read_when:
  - You need to know which model refs select the Codex runtime
  - You want to require Codex for execution
  - You are configuring a mixed-provider fleet
title: "Codex routing and deployment"
sidebarTitle: "Routing and deployment"
---

Which OpenAI routes use Codex, and how to require it or mix it with other providers. Part of the [Codex harness](/plugins/codex-harness) guide.

## Routing and model selection

Choose the model with `openai/gpt-*` and the runtime with `agentRuntime.id` on the provider or model. The prefix alone never selects Codex.

| `agentRuntime.id` | Result                                                                                                                        | Check                                   |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Unset or `auto`   | Codex, but only on an exact official HTTPS Platform Responses or ChatGPT Responses route without a provider request override  | `/status` shows `Runtime: OpenAI Codex` |
| `"codex"`         | Codex is required on a compatible route. The turn fails if Codex is missing. It doesn't make an incompatible route compatible | A missing harness fails the turn        |
| `"openclaw"`      | The built-in OpenClaw runtime                                                                                                 | `/status` shows the OpenClaw runtime    |

Headers, request parameters, timeouts, and payload compatibility switches are request overrides. With one, the turn can use the [OpenClaw fallback](/concepts/agent-runtimes#runtime-selection), even with `agentRuntime.id: "codex"`. Fast mode, cutoff, and reasoning settings on a model are not overrides.

- Don't write legacy Codex GPT refs. `openclaw doctor --fix` rewrites them to `openai/gpt-*` and repairs old session routes.
- `openai/gpt-6-astra` uses `medium` reasoning by default. Your own thinking setting wins, and attached native threads keep theirs.
- For `agents.defaults.imageModel`, use `openai/gpt-*`. Use `codex/gpt-*` only to run image understanding through Codex.
- `/codex` controls native Codex conversations; see [Commands](/plugins/codex-harness/commands). ACP/acpx, started with `sessions_spawn({ runtime: "acp" })`, is a separate external harness.

### Operator role model permissions

A role's [model policy](/gateway/operator-scopes#named-operator-roles) applies to every Codex model request, including retries, subagents, reviews, image and search requests, and compaction. If you remove a model, its running requests stop.

Restricted runs work only through a connection that OpenClaw controls. OpenClaw rejects them before they start with:

- external app-servers it doesn't own
- local-model providers and AWS-signed requests
- system-proxy profiles, custom certificate files, and some proxy settings
- a custom provider without an explicit `base_url` (put query fields in `query_params`)
- more than eight provider routes on one connection; start a new managed connection for another

When you add a model policy to a role, work already running on an unsupported connection is cancelled.

<Warning>
Without a model policy, and with native hooks off, Codex can combine messages from several people into one turn. Work from a person whose access you later remove can then continue under another person's authority. Keep native hooks on when you need exact attribution. Visitor Access always needs a model policy.
</Warning>

## Deployment patterns

### Basic Codex deployment

Use the [quickstart config](/plugins/codex-harness#quickstart).

### Mixed provider deployment

This gives you a Claude `main` agent and a Codex agent:

```json5
{
  plugins: { entries: { codex: { enabled: true } } },
  agents: {
    ownership: "explicit",
    defaults: { model: "anthropic/claude-opus-4-6" },
    entries: {
      main: { model: "anthropic/claude-opus-4-6" },
      codex: { name: "Codex", model: "openai/gpt-6-astra" },
    },
  },
}
```

There is no default agent, so target `main` or `codex` with a session, `--agent`, or a binding.

<a id="fail-closed-codex-deployment" />

### Require Codex for deployment

```json5
{
  models: { providers: { openai: { agentRuntime: { id: "codex" } } } },
  agents: { defaults: { model: "openai/gpt-6-astra" } },
  plugins: { entries: { codex: { enabled: true } } },
}
```

OpenClaw then fails early if the plugin is disabled, the app-server is too old or can't start, or the route or login isn't supported. A request override can still use the OpenClaw fallback. After Codex starts, OpenClaw doesn't repeat a failed turn on another runtime.
