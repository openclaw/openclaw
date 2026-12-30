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

If only a background command holds the native thread, use `"NATIVE_THREAD_HELD"` instead. A person's
message ends with your `userMessage`; a `continue_work` wake stays queued and tries again later.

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
