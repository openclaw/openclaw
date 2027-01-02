---
summary: "How OpenClaw picks a harness after provider and model resolution, and why most harnesses also register a provider"
read_when:
  - You need to know when `auto` selects a plugin harness
  - A surprising harness was selected and you are debugging it
  - You are pairing a harness with a provider plugin
title: "Agent harness selection policy"
sidebarTitle: "Selection policy"
---

How OpenClaw chooses a harness, how failures affect model fallback, and why a harness normally ships with a provider plugin. Part of the [Agent harness plugins](/plugins/sdk-agent-harness) reference.

## Selection policy

OpenClaw chooses a harness after provider/model resolution:

1. Model-scoped runtime policy wins.
2. Provider-scoped runtime policy comes next.
3. `auto` asks registered harnesses if they support the resolved effective
   route. Provider/model prefixes alone never select a harness.
4. If no registered harness matches, OpenClaw uses its embedded runtime.

A plugin harness failure fails the run. Once a harness has claimed a turn, OpenClaw does
not repeat it through another runtime, because that could duplicate side effects.

### Refuse before work starts

If the harness fails before it starts any model work, throw `AgentHarnessPreflightError`
from `openclaw/plugin-sdk/agent-harness-runtime`:

| Option                 | Effect                                                                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Default                | Stops the whole model-fallback chain.                                                                                                                                                                              |
| `{ scope: "harness" }` | Skips later fallback models that use the same harness and tries the others. Use it only when every model on this harness would fail the same way, and never after a request or tool action may have had an effect. |

If another run still holds the native thread and you sent no native turn, set the error's `code`
property to `"NATIVE_THREAD_BUSY"`. It is not a constructor option, so set it in a subclass. OpenClaw
retries for up to 10 minutes, then ends with a resend notice. Leave `code` unset for any refusal that
can follow native work or that a retry would not clear.

### Disabled in Models settings

Set `disabledInModels: true` on an `AgentHarnessSupport` result with `supported: false` only if enabling the agent in Models settings would make the route usable.
First check route ownership or provider approval, the requested runtime, endpoint overrides, and auth and transport compatibility.
If another check fails, omit the flag so chat doesn't suggest a fix that won't work.

For an explicit runtime, OpenClaw uses the flag only with a model ID and a matching or provider-approved harness.
OpenClaw checks that `harness.id === provider` or that `modelProvider.runtimePolicy.compatibleIds` includes `harness.id`.
CLI runtime aliases and declared `fallbackRuntime: "openclaw"` take precedence. Otherwise, unrelated providers and unapproved custom endpoints produce the usual unsupported-harness error.
In `auto`, OpenClaw uses the flag only when model lookup finds no model and the candidate's `harness.id` matches the provider.

When the flag applies, OpenClaw internally throws a `FailoverError` with `reason: "model_not_found"`.
The message names the agent by `harness.label` and tells the user to enable it in Models settings or choose another model.
OpenClaw tries the next eligible model in the fallback chain. If the requested model is the only candidate, the turn fails with that message and OpenClaw doesn't switch that model to the embedded runtime or another provider route.

### Debug a surprising choice

Enable `agents/harness` debug logging and inspect the `agent harness selected` record. It
shows the harness id, selection reason, fallback policy, and, in `auto` mode, each
candidate's support result.

## Provider plus harness pairing

Most harnesses should also register a provider. The provider makes model refs,
auth status, model metadata, and `/model` selection visible to the rest of
OpenClaw. The harness then claims that provider in `supports(...)`.

The bundled Codex plugin follows this pattern:

- preferred user model refs: `openai/gpt-6-astra`
- compatibility refs: legacy `codex/gpt-*` refs are accepted, but do not use them in new
  configs
- harness id: `codex`
- app-server request: OpenClaw sends the bare model id to Codex

With runtime policy unset or `auto`, OpenAI uses Codex only on an official HTTPS Platform
Responses or ChatGPT Responses route with no request override. Custom endpoints,
Completions adapters, and request overrides stay on OpenClaw. Plaintext official HTTP
endpoints are rejected. See
[OpenAI implicit agent runtime](/providers/openai/runtimes#implicit-agent-runtime).

For setup, model prefixes, and the minimum app-server version, see
[Codex Harness](/plugins/codex-harness).
