---
summary: "Register an AgentHarnessV2, plus the optional isolated-completion and delegated-execution capabilities"
read_when:
  - You are writing the plugin entry that calls `api.registerAgentHarness`
  - You are implementing `runIsolatedCompletionV2`
  - You need to let a trusted plugin execute a session your harness owns
title: "Register an agent harness"
sidebarTitle: "Registration"
---

How to register a harness, plus two optional capabilities: a single tool-free inference call, and consent for a trusted plugin to run an existing model-locked session. Part of the [Agent harness plugins](/plugins/sdk-agent-harness) reference.

## Register a harness

**Import:** `openclaw/plugin-sdk/agent-harness`

```typescript
import type { AgentHarnessV2 } from "openclaw/plugin-sdk/agent-harness";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

const myHarness: AgentHarnessV2 = {
  id: "my-harness",
  label: "My native agent harness",

  supports(ctx) {
    const routeSupportsHarness =
      ctx.modelProvider?.runtimePolicy?.compatibleIds.includes("my-harness") === true;
    const canReproduceRequest = ctx.modelProvider?.requestTransportOverrides !== "present";
    return ctx.provider === "my-provider" && routeSupportsHarness && canReproduceRequest
      ? { supported: true, priority: 100 }
      : { supported: false, reason: "effective route is not harness-compatible" };
  },

  async runAttempt(params) {
    // Start or resume your native thread.
    // Use params.prompt, params.tools, params.images, params.onPartialReply,
    // params.onAgentEvent, and the other prepared attempt fields.
    return await runMyNativeTurn(params);
  },
};

export default definePluginEntry({
  id: "my-native-agent",
  name: "My Native Agent",
  description: "Runs selected models through a native agent daemon.",
  register(api) {
    api.registerAgentHarness(myHarness);
  },
});
```

Add `authBootstrap: "harness"` only when the harness meets the
[harness-owned auth bootstrap contract](/plugins/sdk-agent-harness/core-ownership#harness-owned-auth-bootstrap).

### Side questions

For a `/btw` answer, a native `runSideQuestion` hook can fork its own thread. A harness
without a native fork can call `params.prepareIsolatedSideQuestion()`, which runs the
question in an OpenClaw fork of the session. When it returns `kind: "handled"`, return its
`result`. Do not save it in the parent conversation or reuse the preparer after the hook
returns.

### Native-aware attempt contract (V3)

A native harness that owns model selection and authentication can use `AgentHarnessV3`
with `attemptContractVersion: 3`. `api.registerAgentHarness` accepts V1, V2, and V3.

V3 differs from V2 in one case. When the session owns both the model and native
authentication, `thinkLevel` carries what the user asked for and may be absent. Absence
means keep the native runtime's own default; it does not mean `"off"`. Do not derive a
replacement from the outer provider or model.

Type `runAttempt`, `classify`, and `finalizeSettledTurn` against the V3 input. Callbacks
that accept only V2 input are rejected.

<a id="executor-controller-plugins" />

### Hosted workspaces and executor lifecycle

A harness with a provider-managed workspace may declare
`workspaceEnvironment: { kind: "provider-hosted", label: "Provider workspace" }`. The
Control UI uses it to label hosted workspaces. Declare it only while the hosted
configuration is active. It grants nothing else.

If `reset` cannot finish required native cleanup, throw
`AgentHarnessSessionCleanupError` from `openclaw/plugin-sdk/agent-harness-runtime`.
OpenClaw then rejects the reset and keeps the local session. Other reset errors do not
stop the reset.

`api.registerAgentExecutorController` has been removed, and
`resolveAgentExecutorController(pluginId)` reports that. The `AgentExecutorController`,
`AgentExecutorBinding`, and `AgentExecutorContext` types remain for compatibility. For
Agents API self-hosted execution, configure an
[external lifecycle owner](/plugins/agentsapi#self-hosted-execution).

<Warning>
Before you upgrade from a version that used a controller plugin, retire its sessions with
the old OpenClaw version and original plugin, verify that their executors stopped, then
remove the `executorController` configuration. OpenClaw refuses the saved sessions until
you do.
</Warning>

### Isolated completion

The optional `runIsolatedCompletionV2(params)` runs one fresh prompt-only inference call
with no tools the model can call. Core passes provider and model ids, prompts, deadline
controls, and one `authorization`:

- `owner: "host"` contains the exact transport `model` and resolved `auth`.
- `owner: "harness"` contains the runtime auth plan and credentials for one profile. Core
  handles fallback and calls the harness once per candidate.

The harness must:

- use the supplied model, route, and credential without substitution, or its native
  account when the plan leaves auth to the harness
- not reuse a native thread, attach tools, run agent lifecycle hooks, or deliver output
- turn off its native built-in tools for the call, even when OpenClaw sends an empty tool list
- call `params.assertCurrent()`, when supplied, immediately before each credential
  handoff, inference request, or process start, including retries. If it throws, stop; do
  not retry with another profile
- honor `abortSignal`

If the harness cannot do this, omit the capability. Callers that need isolated completion
then fail before inference; OpenClaw does not try another runtime.

<Warning>
Agents API is an exception. It creates a fresh session without an executor, supplied
functions, web search, vaults, or subagents, but the service may keep built-in helpers that
act during inference. If you need a guarantee of zero tools, use another runtime.
</Warning>

Return `{ assistant: AssistantMessage }`. Core accepts only text and thinking content with
a `stop` or `length` stop reason, and rejects tool calls, failed stops, and empty output.

| Optional field                       | Behavior                                                                                                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onRequestComplete(durationMs)`      | Report the time from inference dispatch to result, including a failed request. Exclude preparation and cleanup.                                                           |
| `streamParamsMode: "preferred"`      | Set by callers to mark sampling limits as optional. Codex on ChatGPT sign-in then drops token and temperature limits it does not support; without it, Codex rejects them. |
| `outputTextPolicy: "strict-visible"` | Set for title requests. Keep reasoning separate and never return it as visible text. An empty visible result is valid.                                                    |

To show the right runtime in utility-model settings, add
`resolveIsolatedCompletionRuntime({ authorizationOwner })`, where the owner is `"host"` or
`"harness"`. Return `"openclaw"` when that case uses OpenClaw's shared completion helper, or
`"self"` when the harness runs the call. Keep it synchronous and free of side effects.

`outputSchema`, when present, is an advisory JSON Schema for the final output. It is
forwarded only when its JSON encoding fits within 1 KiB. Use it when your transport supports
structured output. Do not mutate it. Callers must still validate the returned value.

Plugins request isolated execution through
`api.runtime.llm.complete({ execution: { mode: "isolated-agent-runtime" } })`, not through
the harness callback.

The deprecated `runIsolatedCompletion(params)` accepts only host authentication. Migrate to
`runIsolatedCompletionV2` and read `params.authorization`.

OpenClaw's audit log cannot record side effects that happen wholly inside a native runtime.
They are reported as `unsupported` unless your adapter calls an OpenClaw callback before the
action.

### Delegated execution

Set `delegatedExecutionPluginIds` to the ids of trusted plugins that need to run an existing
model-locked session, such as a voice plugin continuing a Codex-backed conversation. Keep the
list narrow.

Delegates can only run turns. The stored session key, store path, and session id must match
exactly, along with `modelSelectionLocked: true` and the `agentHarnessId` and
`agentHarnessRuntimeOverride` values. Creating, patching, resetting, deleting, and archiving
sessions stay with the harness owner.
