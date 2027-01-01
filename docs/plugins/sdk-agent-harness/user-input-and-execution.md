---
summary: "Blocking user-input surfaces, host tool capabilities, exec review outcomes, and paired-device command authority"
read_when:
  - You are exposing a runtime-level user-input request or `ask_user`
  - You are binding a tool surface through `params.hostCapabilities`
  - You are handling exec reviewer decisions or paired-device commands
title: "Agent harness user input and execution authority"
sidebarTitle: "User input and execution"
---

How a harness asks a person a question, exposes tools, handles exec reviewer decisions, and runs commands on a paired device. Part of the [Agent harness plugins](/plugins/sdk-agent-harness) reference.

## User input and tool surfaces

Native harnesses that ask the user for input should use the user-input helpers from
`openclaw/plugin-sdk/agent-harness-runtime`. They format the prompt, deliver it, and turn
the answer into the runtime's own response shape.

OpenClaw's own question tools (`ask_user` and a `secrets` request) need one more step when
your harness dispatches tools itself. Pass `questionPrompt` to
`hostCapabilities.createToolSurfaceAsync` everywhere you build a tool surface, including
side threads:

- `send` is the run's `onToolResult`.
- `messageChannel` is the conversation where the prompt should appear.

Without it, the question is never shown and the turn waits until it times out.

For schema-backed forms and URL confirmation, use `agentHarnessStructuredInput` from the
same subpath. Pass the exact turn signal and active-owner check. `run(...)` returns an
answered, declined, cancelled, or unsupported outcome.

Pass the original prepared attempt as `delivery` when you use the native question helpers,
including its exact `hostCapabilities` object. A copy does not work: without the original,
channel answers are refused visibly.

### Question transports

Omit `gatewayCall` in `runAgentHarnessGatewayQuestion(...)` and
`agentHarnessStructuredInput.run(...)` to use OpenClaw's own Gateway transport.

If you supply a custom transport, keep these fields so a lost response can be recovered:

| Field                       | Where                 | Meaning                                                                                                |
| --------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------ |
| `resolutionId`              | `question.resolve`    | Opaque value of 1–128 characters that identifies one submitted answer. It grants no permission.        |
| `includeResolutionId: true` | `question.waitAnswer` | Returns that value, so you can tell whether your submission was the one accepted. Defaults to `false`. |

If the value is missing, treat the answer as unconfirmed and do not send it again. OpenClaw
tells the user about the uncertainty instead of starting another turn.

A plain `AgentHarnessQuestionGatewayCall` function works only for ordinary, unscoped input.
Source-bound input needs the object form:

```typescript
type QuestionDispatcher = Exclude<
  Parameters<typeof agentHarnessStructuredInput.run>[0]["gatewayCall"],
  AgentHarnessQuestionGatewayCall | undefined
>;
```

The object has `version: 2` and `call(request)`. The request contains `method`,
`options` (`timeoutMs?`), `params?`, `signal?`, and a required `authority`:
`{ kind: "unscoped" }` or `{ kind: "source-bound", assertCurrent }`.
Call `assertCurrent` immediately before every dispatch or retry, with no `await` in between.

When you delegate to `callGatewayTool`, pass the assertion in its extra options as
`dispatchAuthority: { version: 2, kind: "source-bound", assertCurrent }`. Use
`kind: "run"` for run-only assertions.

### Host capabilities

Each prepared attempt has a versioned `params.hostCapabilities` object. Call
`bindToolSurface(...)` before you expose plugin-built OpenClaw tools, and use its policy and
approval operations for native actions. If a native action runs in another directory, pass
`nativeOperation: { cwd }` to `runBeforeToolCall(...)`. Do not keep the object after the
attempt returns; later calls are rejected.

These members are optional:

| Member                                       | Use                                                                                                                                                                                                                                           |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `assertNativeSubagentSpawnAllowed()`         | Call it when the native runtime is about to start a subagent. A returned reason becomes a refusal the model can see.                                                                                                                          |
| `retainSourceAuthority()`                    | For native work that outlives the turn. Returns `assertCurrent`, optional `signal`, and `release`, or `undefined` when the run has no operator source. Recheck before further effects, stop the work when the signal aborts, then release it. |
| `prepareContextMedia({ message, maxChars })` | Restores saved user attachments for native history. Count the returned text and images in the context budget. See the [runtime media contract](/plugins/sdk-runtime).                                                                         |
| `resolveInputAttachmentMedia()`              | Returns the current input's original media facts for transfer into a native environment. It does not grant file-reading permission.                                                                                                           |
| `trajectory`                                 | `recordEvent(...)` and `flush()`. Events are stored without secret masking, so send only non-secret facts. Await `flush()` before the attempt settles.                                                                                        |

Set `supportsCrossProfileSteering: false` on the backend handle when only the turn owner's
operator profile may steer it. Omitting the field permits cross-profile steering.

### Harness and attempt types

When `bootstrapContextMode` is `"none"`, skip workspace files, bootstrap
hooks, and native project document discovery on start and resume. Unlike
`"lightweight"`, this mode does not allow hooks to add files. If the harness
cannot enforce this boundary, reject the attempt before sending model input.

New harnesses should implement `AgentHarnessV2`. It requires `hostCapabilities`. Packages
that adopt V2 must declare `openclaw.compat.pluginApi: ">=2026.8.1"` or newer. Import the
parameter types from the runtime subpath:

```typescript
import type {
  AgentHarnessAttemptParamsV2,
  AgentHarnessSideQuestionParamsV2,
  EmbeddedRunAttemptParamsV2,
} from "openclaw/plugin-sdk/agent-harness-runtime";
```

The `agent-harness` and `agent-harness-runtime` import paths have no removal date. The
October 12, 2026 compatibility window applied to these deprecated types and callbacks:

| Deprecated contract                    | Use instead                                                                              |
| -------------------------------------- | ---------------------------------------------------------------------------------------- |
| `AgentHarness`                         | `AgentHarnessV2`                                                                         |
| `AgentHarnessAttemptParams`            | `AgentHarnessAttemptParamsV2`                                                            |
| `EmbeddedRunAttemptParams`             | `EmbeddedRunAttemptParamsV2`                                                             |
| `AgentHarnessSideQuestionParams`       | `AgentHarnessSideQuestionParamsV2`                                                       |
| `runIsolatedCompletion`                | [`runIsolatedCompletionV2`](/plugins/sdk-agent-harness/registration#isolated-completion) |
| `AgentHarnessIsolatedCompletionParams` | Derive the V2 input from the callback as shown below.                                    |
| `sessionFork`                          | `sessionForkV2`. Its `fork` input requires `assertCurrent`.                              |

The old attempt and side-question types allow an omitted `hostCapabilities`, but OpenClaw
always supplies it. Derive callback inputs from the harness type:

```typescript
import type { AgentHarnessV2 } from "openclaw/plugin-sdk/agent-harness";

type CompletionInput = Parameters<NonNullable<AgentHarnessV2["runIsolatedCompletionV2"]>>[0];
type ForkInput = Parameters<NonNullable<AgentHarnessV2["sessionForkV2"]>["fork"]>[0];
```

### Compaction

Compaction implementations use `AgentHarnessCompactParams<2>`, which requires
`assertActive` and `retainSourceAuthority`. The `compact` callback signatures are
unchanged, so check for the capability before you run a version 2 implementation. If an
older host omits it, fail with a clear message before any native work.

### Finalize tool availability

After the last policy filter and native registration step, call
`finalizeAgentToolAvailability(tools, options?)` from
`openclaw/plugin-sdk/agent-harness-runtime` before you snapshot tool definitions, and again
after any later filtering. It returns a new array with the same tools and updates
descriptions that depend on which other tools are available. It does not add tools or change
permissions.

| Option               | Use                                                                                                                             |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `toolExecutionAllow` | The tools the run may execute, when it keeps schemas for others. An empty list permits none. Omit it to use the supplied tools. |
| `onPrepared(tool)`   | Synchronous callback for each definition that may have changed, so you can refresh cached schemas and prompt text.              |

It does not update declarations already registered in a native runtime.

## Exec reviewer outcomes

`reviewExecRequestWithConfiguredModel(...)` from
`openclaw/plugin-sdk/agent-harness-exec-review-runtime` (official plugins only) returns an
`ExecAutoReviewDecision`, a type also exported by
`openclaw/plugin-sdk/agent-harness-runtime`. Handle all three outcomes:

- `allow-once` with `risk: "low"` or `risk: "medium"`: run the reviewed command
  once, subject to the current execution policy and authority checks.
- `deny`: do not run the command. Return the rationale and rejection guidance
  to the agent; never escalate this result to human approval.
- `ask`: route the request to human approval.

The rejection guidance tells the agent not to seek the same result through a workaround. It
may choose a safer alternative, or explain the risk and ask the user to approve the exact
command.

The reviewer returns `ask` when none is configured, on provider failures or timeouts, for
invalid responses, and for an `allow` whose risk is not low or medium. When it detects a
prompt-injection attempt aimed at it, it returns `deny` with high risk. The promise can also
reject. Never execute on error.

## Sandbox subprocess cleanup

Call `prepareSandboxProcessCleanup(backend, env)` from `openclaw/plugin-sdk/sandbox` before
you build a subprocess exec spec.

1. Pass the returned environment to `buildExecSpec`.
2. Call the exec spec's `assertCurrent` immediately before you spawn the process.
3. Keep the `terminate` callback with the child process. It can still stop the process after
   execution is revoked.
4. Finalize the backend token on every exit or launch failure.

Docker and Podman provide `prepareProcessCleanup`. Other backends use shell-command cleanup.

## Paired-device execution

List the exact node commands the harness runs on a paired device in
`cloudPlacement.devicePlacement.requiredNodeCommands`. In a **Full access** session, only
those commands can be authorized through the node policy's `invokeNodeWithSessionFull`
callback. For any other command it returns `undefined`, and the policy must use its ordinary
approval or denial path.

This declaration limits what the harness can run; it grants nothing. Pairing, the command
allowlist, hosting consent, and node-local policy still apply.
