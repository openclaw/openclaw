---
summary: "Plugin hooks: intercept agent, tool, message, session, and Gateway lifecycle events"
title: "Plugin hooks"
doc-schema-version: 1
read_when:
  - You are building a plugin that needs before_tool_call, before_agent_reply, message hooks, or lifecycle hooks
  - You need to block, rewrite, or require approval for tool calls from a plugin
  - You are deciding between internal hooks and plugin hooks
  - You are projecting OpenClaw cron wakes into an external host scheduler
---

Plugin hooks let a native OpenClaw plugin observe or change agent runs, tool
calls, message delivery, and lifecycle events. Register a typed handler with
`api.on("hook_name", handler)` and return the result documented for that hook.

There are three different hook systems:

| You want to…                                                                        | Use                                                                                                             |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Change prompts, gate tools, customize replies, or integrate plugin lifecycle        | Typed plugin hooks on this page: `api.on("before_tool_call", ...)`                                              |
| Run an operator-installed script for `/new`, `/reset`, `/stop`, or bootstrap events | [Internal hooks](/automation/hooks): `HOOK.md` and colon event names such as `command:new` or `agent:bootstrap` |
| Trigger an agent from an external service over HTTP                                 | [Webhooks](/automation/cron-jobs#webhooks): Gateway HTTP endpoints                                              |

Plugins can also register internal hooks with `api.registerHook(...)`. That is
not the typed API: registering an underscore name such as `before_tool_call`
there produces a warning, and the typed runner never invokes that registration.
Use `api.on(...)` for every hook in the [hook
catalog](/plugins/hooks/reference#hook-catalog).

## Quick start

This example replies to a user message containing `hook-demo-check` without
calling the model.
It assumes you already have a working Gateway and can send it a normal chat
message. For package metadata, publishing, and install options, see
[Building plugins](/plugins/building-plugins) and [Plugin manifest](/plugins/manifest).

Create a local `hook-demo` directory with these files:

```json package.json
{
  "name": "hook-demo",
  "version": "1.0.0",
  "type": "module",
  "openclaw": { "extensions": ["./index.ts"] }
}
```

```json openclaw.plugin.json
{
  "id": "hook-demo",
  "name": "Hook Demo",
  "activation": { "onStartup": true },
  "configSchema": { "type": "object", "additionalProperties": false }
}
```

```typescript index.ts
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

export default definePluginEntry({
  id: "hook-demo",
  name: "Hook Demo",
  description: "Reply to a hook check without a model call.",
  register(api) {
    api.on(
      "before_agent_reply",
      (event) => {
        if (event.cleanedBody.includes("hook-demo-check")) {
          return { handled: true, reply: { text: "Hook is working." } };
        }
      },
      { eligibleTriggers: ["user"] },
    );
  },
});
```

Review local plugin code before loading it: native plugins run in the Gateway
process. Link and enable the directory (`--force` acknowledges installing from
a local source):

```bash
openclaw plugins install --link ./hook-demo --force
openclaw plugins enable hook-demo
```

Grant this plugin access to conversation hooks in `openclaw.json`:

```json
{
  "plugins": {
    "entries": {
      "hook-demo": {
        "enabled": true,
        "hooks": { "allowConversationAccess": true }
      }
    }
  }
}
```

Merge that entry into your existing config, then let the default hybrid reload
mode apply it and inspect:

```bash
openclaw plugins inspect hook-demo --runtime --json
```

Send `hook-demo-check` as a normal chat message. Expect `Hook is working.`; other
messages continue through the normal agent path. If the hook does not run,
see [Troubleshooting](/plugins/hooks#troubleshooting).

Despite its name, `cleanedBody` is the prepared run prompt and can contain
channel context, not only the sender's text.

### Permissions and scope

The plugin must be loaded and enabled; `plugins.enabled`, `plugins.allow`, and
`plugins.deny` still apply. Run `openclaw plugins reload <id>` after changing plugin
code. In the default hybrid reload mode, changes to `hooks` settings apply without a
restart.

- Non-bundled plugins need conversation access for
  `before_model_resolve`, `agent_turn_prepare`, `before_prompt_build`, `before_model_request`,
  `before_agent_reply`, `llm_input`, `llm_output`, `before_agent_finalize`,
  `agent_end`, `before_agent_run`, and `before_channel_ingress`: either an
  installed plugin declares [`contracts.conversationAccess: ["read"]`](/plugins/manifest/capabilities)
  and you approve its capabilities, or you set
  `plugins.entries.<id>.hooks.allowConversationAccess: true`. Bundled plugins
  are allowed unless this option is explicitly `false`.
- `session_end`, `before_compaction`, and `before_reset` work without that grant,
  but `session_end`'s `ctx.endedTranscript` reader and the `messages` field of the
  other two need it; see the [session lifecycle contract](/plugins/hooks/reference#hook-catalog).
- `allowPromptModification: false` blocks `agent_turn_prepare`,
  `before_prompt_build`, `before_model_request`, `heartbeat_prompt_contribution`,
  and durable next-turn injections. It defaults to allowed, but does not grant
  conversation access. The first three hooks therefore need both permissions.
- `before_model_request` is off by default for every plugin, bundled ones
  included. It also needs `plugins.entries.<id>.hooks.allowModelRequest: true`;
  without it the registration is ignored and the plugin reports a warning
  naming that key.
- These settings are not a sandbox, and other hooks can still see message data.
  Install only plugins you trust.

Incognito sessions do not send `llm_input` or `llm_output`. Their `agent_end` hooks
receive run identity, success, and duration, but empty `messages`, no `error` text, and
no `skillsUsed` or `modelIterations`. Other hooks stay active.

A typed handler receives `(event, ctx)`. The event describes the operation;
the second argument carries hook-specific context. Fields such as
`ctx.agentId`, `ctx.sessionKey`, and `ctx.runId` are optional on many hooks. A handler
runs for every agent and session: check the context when you need only one.

<a id="conversation-history" />

### Conversation history

OpenClaw sends chat history in `messages` for `agent_turn_prepare`,
`before_prompt_build`, `before_agent_finalize`, `agent_end`, `before_compaction`,
and `before_reset`. The `llm_input` hook uses `historyMessages`.

Using these arrays as the entire chat is deprecated. The arrays remain available
for the current event. OpenClaw warns once per plugin per process when a handler
reads one of these fields. For stored history, use `ctx.history.readPage()` while
the handler runs. Read only as far back as you need. An array’s length can
stop growing, so don’t use it to track which messages you’ve saved. If you
need to check a capture opt-out, never treat missing history as consent.

Each hook keeps its usual history when it fits within 10,000 messages and 16 MiB.
This can be the prompt’s context or just the current turn. On larger inputs,
OpenClaw sends up to 100 recent messages and 5 MiB of history. It keeps a leading
compaction summary and the newest available message even if they exceed that
size. For `agent_end`, the whole current turn is extra, including steering and
late attachments.

When OpenClaw shortens the history for `before_prompt_build`, the event can
include `contextStartTimestamp` in milliseconds since the Unix epoch. It marks
the start of the original prompt context, including any leading compaction summary.

On a Gateway reset, `before_reset` keeps transcript positions and can include
a placeholder for an oversized message. On a command reset, OpenClaw keeps
the newest message even if it exceeds the 8 MiB fallback page size.

To read older messages, check `ctx.history?.available` while your handler runs.
The reader needs conversation access and a stored chat. Incognito sessions,
`before_reset`, and the native Codex Stop hook don’t offer it.

After a reset, check `ctx.endedTranscript?.available` in `session_end`.
Its `readTail()` method returns up to 10,000 recent messages and 8 MiB.
If `truncated` is true, you can't page back to the missing messages.
For full exports or early opt-outs, read the history while the chat is active.

```ts
api.on("before_compaction", async (_event, ctx) => {
  if (!ctx.history?.available) return;
  let before: number | undefined = 0;
  while (before !== undefined) {
    const page = await ctx.history.readPage({ before, maxMessages: 500, maxBytes: 4_000_000 });
    before = page.nextBefore;
  }
});
```

Start with `before: 0` for the newest page. Pass `nextBefore` back unchanged
until it’s undefined. Each page lists messages oldest first. The pages and
`totalMessages` cover only the active branch since the last clear reset, even
when the session ID stays the same. New messages won’t shift earlier pages.
Restart the read if the chat resets or changes branches.

Each page accepts up to 10,000 messages and 8 MiB. Private fields can push a
message to the next page. The reader skips a message and sets
`skippedOversized: true` if its visible content exceeds `maxBytes` or its stored
event exceeds the 64 MiB read limit.

Read your plugin's settings from `api.pluginConfig` inside `register`. Typed hooks do
not receive `event.context.pluginConfig`. In hybrid reload mode, editing
`plugins.entries.<id>.config` runs `register` again with the new settings.

### Choose a hook

| Task                                               | Hook                                                                        |
| -------------------------------------------------- | --------------------------------------------------------------------------- |
| Reply without a model call                         | `before_agent_reply` → `{ handled: true, reply }`; omit `reply` for silence |
| Sanitize a channel event before durable ingress    | `before_channel_ingress` → `{ event }`                                      |
| Add context or narrow tools for a turn             | `before_prompt_build`                                                       |
| Gate model input on a supported runner             | `before_agent_run` → `{ outcome: "block", reason, message? }`               |
| Rewrite or withhold the final provider request     | `before_model_request` → `{ payload }`                                      |
| Block a tool or request approval                   | `before_tool_call`                                                          |
| Rewrite the full outgoing reply, including media   | `reply_payload_sending`                                                     |
| Rewrite outgoing text or cancel a send             | `message_sending`                                                           |
| Collect model timing without raw conversation text | `model_call_started` / `model_call_ended`                                   |
| Flush state after a turn or at shutdown            | `agent_end` / `gateway_stop`                                                |

Not every runtime emits every hook. `before_agent_run` runs in the embedded and CLI
runners and for OpenClaw worker turns.

On worker turns, `systemPrompt` comes from the worker, so do not treat it as proof of
what the worker did. Older workers omit it. If your policy needs the system prompt,
reject the run when it is absent.

Do not rely on `before_agent_run` to gate input for Codex or Copilot. Their tool,
transcript, and compaction hooks also differ. See
[Codex hook boundaries](/plugins/codex-harness/hooks#hook-boundaries) and
[Agent harness plugins](/plugins/sdk-agent-harness).

### Before durable channel ingress

Check `api.runtime.capabilities?.includes("channel-ingress-transform-v1")`
before registering `before_channel_ingress`. If your plugin must remove private data
before it is stored, refuse hosts without this capability. Then check that
`openclaw plugins inspect <id> --runtime --json` lists the hook under `typedHooks`: a
missing or blocked handler protects nothing.

The handler receives `{ event }` and `{ channelId, accountId, signal }`. `event` is the
provider's raw value, not a normalized chat message, so validate its shape. Return
`{ event: replacement }`, or nothing to keep the current value. Each handler sees the
previous handler's replacement. Pass `signal` into your I/O.

Discord emits this hook. Other channel plugins can opt in through the
[ingress monitor preparation contract](/plugins/sdk-channel-outbound#durable-ingress-monitors).
If a handler fails or times out (15 seconds by default), the message is refused and the
original is not stored.

The hook runs before `inbound_claim`, `message_received`, and transcript hooks. It does
not change messages that are already stored.

## Troubleshooting

| Symptom                                    | Check                                                                                                                                                                                                                                                          |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plugin loads but the handler never runs    | Use `api.on` for typed names, inspect `openclaw plugins inspect <id> --runtime --json`, and check diagnostics for blocked registrations. Runtime inspection loads the plugin in the inspecting process; use `openclaw plugins reload <id>` after code changes. |
| Conversation hook is blocked               | Set `plugins.entries.<id>.hooks.allowConversationAccess: true`; for prompt hooks, also check that `allowPromptModification` is not `false`. These keys belong under `hooks`, not the plugin's `config`.                                                        |
| `before_model_request` never runs          | Set `plugins.entries.<id>.hooks.allowModelRequest: true` in addition to the conversation and prompt permissions. The hook is off by default.                                                                                                                   |
| Hook works for one runtime or trigger only | Check the runtime boundary and `eligibleTriggers`. Missing context fields are not proof of a different sender, agent, or authorization state.                                                                                                                  |
| Persistence rewrite has no effect          | Return `{ message }` synchronously. An `async` handler's result is ignored.                                                                                                                                                                                    |
| A timed-out hook still performs work       | Timeout ends the host's await, not plugin work. Pass available abort signals through I/O and bound plugin-owned work yourself.                                                                                                                                 |
| One plugin's rewrite disappears            | Check the hook's merge rule and priority. `message_sending` uses the last returned content; `reply_payload_sending` passes each updated payload onward.                                                                                                        |

## Upcoming deprecations

These surfaces are deprecated but still supported. See the
[removal timeline](/plugins/sdk-migration/removal-timeline) for dates and the full list.

- **Whole chat arrays** in `event.messages` and `event.historyMessages`. Use
  [paged conversation history](#conversation-history) for older messages.
- **Plaintext channel envelopes** in `inbound_claim` and `message_received`
  handlers. Prefer typed fields instead of parsing flat envelope text:
  `inbound_claim` exposes `event.bodyForAgent`; `message_received` exposes
  `event.content` and structured metadata, not a `BodyForAgent` field. See
  [Plaintext channel envelopes → BodyForAgent](/plugins/sdk-migration#removal-timeline).
- **`api.registerSessionExtension` / `api.enqueueNextTurnInjection`**. Use
  `api.session.state.registerSessionExtension(...)` and
  `api.session.workflow.enqueueNextTurnInjection(...)`.

<a id="where-each-section-moved" />

## More hook pages

### Hook reference

[Hook reference](/plugins/hooks/reference) — Registration rules, execution contracts, per-handler budgets, and the complete typed hook catalog.

- <a id="registration-and-execution"></a>[Registration and execution](/plugins/hooks/reference#registration-and-execution)
- <a id="hook-catalog"></a>[Hook catalog](/plugins/hooks/reference#hook-catalog)
- <a id="skill-lifecycle-and-evaluation"></a>[Skill lifecycle](/plugins/hooks/reference#skill-lifecycle)
- <a id="channel-pairing-requests"></a>[Channel pairing requests](/plugins/hooks/reference#channel-pairing-requests)

### Tool call policy hooks

[Tool call policy hooks](/plugins/hooks/tool-policy) — Parameter rewrites, blocks, approvals, exec environment contributions, and transcript persistence.

- <a id="tool-call-policy"></a>[Tool call policy](/plugins/hooks/tool-policy#tool-call-policy)
- <a id="sender-aware-policy-in-one-file"></a>[Sender-aware policy in one file](/plugins/hooks/tool-policy#sender-aware-policy-in-one-file)
- <a id="exec-environment-hook"></a>[Exec environment hook](/plugins/hooks/tool-policy#exec-environment-hook)
- <a id="tool-result-persistence"></a>[Tool result persistence](/plugins/hooks/tool-policy#tool-result-persistence)

### Prompt and session hooks

[Prompt and session hooks](/plugins/hooks/prompt-and-session) — Model resolution, prompt construction, finalization, and durable plugin-owned session state.

- <a id="debug-runtime-hooks"></a>[Debug runtime hooks](/plugins/hooks/prompt-and-session#debug-runtime-hooks)
- <a id="prompt-and-model-hooks"></a>[Prompt and model hooks](/plugins/hooks/prompt-and-session#prompt-and-model-hooks)
- <a id="authorized-prompt-enrichment"></a>[Authorized prompt enrichment](/plugins/hooks/prompt-and-session#authorized-prompt-enrichment)
- <a id="final-model-request-policy"></a>[Final model request policy](/plugins/hooks/prompt-and-session#final-model-request-policy)
- <a id="session-extensions-and-next-turn-injections"></a>[Session extensions and next-turn injections](/plugins/hooks/prompt-and-session#session-extensions-and-next-turn-injections)

### Message and delivery hooks

[Message and delivery hooks](/plugins/hooks/messages) — Inbound interception, reply takeover, and outbound delivery policy.

- <a id="message-hooks"></a>[Message hooks](/plugins/hooks/messages#message-hooks)

### Gateway and install lifecycle hooks

[Gateway and install lifecycle hooks](/plugins/hooks/lifecycle) — Install-time checks, Gateway service lifecycle, and safe external cron projection.

- <a id="install-hooks"></a>[Install hooks](/plugins/hooks/lifecycle#install-hooks)
- <a id="gateway-lifecycle"></a>[Gateway lifecycle](/plugins/hooks/lifecycle#gateway-lifecycle)
- <a id="safe-external-cron-projection"></a>[Safe external cron projection](/plugins/hooks/lifecycle#safe-external-cron-projection)

## Related

- [Plugin SDK migration](/plugins/sdk-migration) - active deprecations and removal timeline
- [Building plugins](/plugins/building-plugins)
- [Plugin SDK overview](/plugins/sdk-overview)
- [Plugin entry points](/plugins/sdk-entrypoints)
- [Internal hooks](/automation/hooks)
- [Webhooks](/automation/cron-jobs#webhooks)
- [Plugin architecture internals](/plugins/architecture-internals)
