---
summary: "Build a plugin that registers a local AI CLI backend"
title: "Building CLI backend plugins"
sidebarTitle: "CLI backend plugins"
read_when:
  - You are building a local AI CLI backend plugin
  - You want to register a backend for model refs such as acme-cli/model
  - You need to map a third-party CLI into OpenClaw's text fallback runner
---

CLI backend plugins let OpenClaw call a local AI CLI as a text inference
backend. The backend appears as a provider prefix in model refs, such as
`acme-cli/acme-large`.

Use one when the upstream integration is already a local command, when the CLI
owns local login state, or as a fallback when API providers are unavailable.

<Info>
  If the upstream service exposes a normal HTTP model API, write a
  [provider plugin](/plugins/sdk-provider-plugins) instead. If the upstream
  runtime owns complete agent sessions, tool events, compaction, or background
  task state, use an [agent harness](/plugins/sdk-agent-harness).
</Info>

## What the plugin owns

| Contract             | File                   | Purpose                                                   |
| -------------------- | ---------------------- | --------------------------------------------------------- |
| Package entry        | `package.json`         | Points OpenClaw at the plugin runtime module              |
| Manifest ownership   | `openclaw.plugin.json` | Declares the backend id before runtime loads              |
| Runtime registration | `index.ts`             | Calls `api.registerCliBackend(...)` with command defaults |

## Minimal backend plugin

<Steps>
  <Step title="Create package metadata">
    ```json package.json
    {
      "name": "@acme/openclaw-acme-cli",
      "version": "1.0.0",
      "type": "module",
      "openclaw": {
        "extensions": ["./index.ts"],
        "compat": {
          "pluginApi": ">=2026.3.24-beta.2",
          "minGatewayVersion": "2026.3.24-beta.2"
        },
        "build": {
          "openclawVersion": "2026.3.24-beta.2",
          "pluginSdkVersion": "2026.3.24-beta.2"
        }
      },
      "dependencies": {
        "openclaw": "^2026.3.24"
      },
      "devDependencies": {
        "typescript": "^5.9.0"
      }
    }
    ```

    Published packages must ship built JavaScript runtime files. If your source
    entry is `./src/index.ts`, add `openclaw.runtimeExtensions` pointing at the
    built JavaScript peer. See [Entry points](/plugins/sdk-entrypoints).

  </Step>

  <Step title="Declare backend ownership">
    ```json openclaw.plugin.json
    {
      "id": "acme-cli",
      "name": "Acme CLI",
      "description": "Run Acme's local AI CLI through OpenClaw",
      "cliBackends": ["acme-cli"],
      "setup": {
        "cliBackends": ["acme-cli"],
        "requiresRuntime": false
      },
      "activation": {
        "onStartup": false
      },
      "configSchema": {
        "type": "object",
        "additionalProperties": false
      }
    }
    ```

    `cliBackends` lets OpenClaw auto-load the plugin when model selection or
    `agentRuntime.id` mentions `acme-cli`. Add `setup.cliBackends` when model
    discovery, onboarding, or status should recognize the backend without
    loading plugin runtime. Use `requiresRuntime: false` only when those static
    descriptors are enough for setup.

  </Step>

  <Step title="Register the backend">
    ```typescript index.ts
    import { definePluginEntry, type OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";

    function buildAcmeCliBackend(): Parameters<OpenClawPluginApi["registerCliBackend"]>[0] {
      return {
        id: "acme-cli",
        modelProvider: "acme-cli",
        liveTest: {
          defaultModelRef: "acme-cli/acme-large",
          defaultImageProbe: false,
          defaultMcpProbe: false,
          docker: {
            npmPackage: "@acme/acme-cli",
            binaryName: "acme",
          },
        },
        config: {
          command: "acme",
          args: ["chat", "--output-format", "stream-json", "--prompt", "{prompt}"],
          resumeArgs: [
            "chat",
            "--resume",
            "{sessionId}",
            "--output-format",
            "stream-json",
            "--prompt",
            "{prompt}",
          ],
          output: "jsonl",
          resumeOutput: "jsonl",
          jsonlDialect: "gemini-stream-json",
          input: "arg",
          modelArg: "--model",
          modelAliases: {
            large: "acme-large-2026",
            fast: "acme-fast-2026",
          },
          sessionArgs: ["--session", "{sessionId}"],
          sessionMode: "existing",
          sessionIdFields: ["session_id", "conversation_id"],
          systemPromptFileArg: "--system-file",
          systemPromptWhen: "first",
          imageArg: "--image",
          imageMode: "repeat",
          imagePathScope: "workspace",
          serialize: true,
        },
      };
    }

    export default definePluginEntry({
      id: "acme-cli",
      name: "Acme CLI",
      description: "Run Acme's local AI CLI through OpenClaw",
      register(api) {
        api.registerCliBackend(buildAcmeCliBackend());
      },
    });
    ```

    The backend id must match the manifest `cliBackends` entry. OpenClaw config
    selects the backend but does not rewrite its command contract.

    Set `modelProvider` to the canonical model provider whose models the CLI
    executes. It can match the backend id or name a separate provider. If it is
    omitted or blank, registration warns and no provider-to-runtime binding is
    created; direct CLI references still work.

  </Step>
</Steps>

## Config shape

`CliBackendConfig` describes how OpenClaw launches and parses the CLI. Prefer the
smallest static config that matches it.

| Field                                                     | Use                                                                                                    |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `command`                                                 | Binary name or absolute command path                                                                   |
| `args`                                                    | Base argv for fresh runs                                                                               |
| `resumeArgs`                                              | Alternate argv for resumed sessions; supports `{sessionId}`                                            |
| `output` / `resumeOutput`                                 | Parser: `json`, `jsonl`, or `text`                                                                     |
| `jsonlDialect`                                            | JSONL event dialect: `claude-stream-json` or `gemini-stream-json`                                      |
| `liveSession`                                             | Long-lived CLI process mode (`claude-stdio`)                                                           |
| `input`                                                   | Prompt transport: `arg` or `stdin`                                                                     |
| `maxPromptArgChars`                                       | Max prompt length for `arg` mode before falling back to stdin                                          |
| `env` / `clearEnv`                                        | Extra env vars to inject, or names to strip before launch                                              |
| `modelArg`                                                | Flag used before the model id                                                                          |
| `modelAliases`                                            | Map OpenClaw model ids to CLI-native ids                                                               |
| `sessionArgs`                                             | How to pass a session id using `{sessionId}`                                                           |
| `sessionMode`                                             | `always`, `existing`, or `none`                                                                        |
| `sessionIdFields`                                         | JSON fields OpenClaw reads from CLI output                                                             |
| `systemPromptArg` / `systemPromptFileArg`                 | System prompt transport                                                                                |
| `systemPromptFileConfigArg` / `systemPromptFileConfigKey` | Config-override transport for a system prompt file (for example `-c`)                                  |
| `systemPromptMode`                                        | `append` or `replace`                                                                                  |
| `systemPromptWhen`                                        | `first`, `always`, or `never`                                                                          |
| `imageArg` / `imageMode`                                  | Image path flag and how to pass multiple images (`repeat` or `list`)                                   |
| `imagePathScope`                                          | Where staged image files live before handoff: `temp` or `workspace`                                    |
| `serialize`                                               | Keep same-backend runs ordered                                                                         |
| `reseedFromRawTranscriptWhenUncompacted`                  | Allow bounded raw-transcript reseed before compaction for safe resets and single-use sessions          |
| `freshSessionRecovery`                                    | Fresh recovery policy after a recoverable resumed-session failure                                      |
| `reliability.watchdog`                                    | No-output timeout tuning, separate for fresh vs resumed runs. Omit it to inherit the standard profiles |

Use `claude-stream-json` only when the backend's `result` records carry Claude
Code's `terminal_reason` semantics. A reply-less `result` with `hook_stopped`,
`stop_hook_prevented`, `aborted_tools`, `aborted_streaming`, `budget_exhausted`,
or `max_turns` is reported to the user and is not replayed on a fallback model.

`freshSessionRecovery` depends on the CLI's session contract:

- Undefined or `"replace-binding"`: clear the persisted binding and retry with a
  fresh session when the failure is eligible for recovery.
- `"invalidated-only"`: replace the session only when it is proven dead
  (`session_expired`). Bundled Anthropic and Google backends use this.

Recovery retries stay inside the operator-configured `timeoutMs`.

## Advanced backend hooks

`CliBackendPlugin` can also define:

| Hook                               | Use                                                                               |
| ---------------------------------- | --------------------------------------------------------------------------------- |
| `normalizeConfig(config, context)` | Normalize the registered static adapter with runtime context                      |
| `resolveExecutionArgs(ctx)`        | Add request-scoped flags such as thinking effort or side-question isolation       |
| `prepareExecution(ctx)`            | Create temporary auth, config, or environment bridges before launch               |
| `transformSystemPrompt(ctx)`       | Apply a final CLI-specific system prompt transform                                |
| `textTransforms`                   | Bidirectional prompt/output replacements                                          |
| `defaultAuthProfileId`             | Prefer a specific OpenClaw auth profile                                           |
| `authEpochMode`                    | Decide how auth changes invalidate stored CLI sessions                            |
| `nativeToolMode`                   | Declare whether native tools are absent, always on, or host-selectable            |
| `toolAvailabilityEnforcement`      | Declare whether exact tool caps are enforced in argv or execution staging         |
| `projectNativeToolAuthority`       | Map the observed native tool list to standard OpenClaw capabilities for cron caps |
| `sideQuestionToolMode`             | Declare disabled native tools for side-question calls                             |
| `bundleMcp` / `bundleMcpMode`      | Opt into OpenClaw's loopback MCP tool bridge                                      |
| `ownsNativeCompaction`             | Backend owns its own automatic compaction; OpenClaw defers                        |
| `manualCompaction`                 | Atomic command, transport, and positive-acknowledgement contract                  |
| `subscriptionAuthDispatch`         | Opted-in embedded runs on subscription credentials execute via this backend       |
| `runtimeArtifact`                  | Bound a script launcher to its complete bundled package tree                      |

Context fields for `prepareExecution(ctx)` and `resolveExecutionArgs(ctx)`:

| Field                    | Available in           | Meaning                                                                                                                                 |
| ------------------------ | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.contextTokenBudget` | `prepareExecution`     | Effective token limit for the run; map it into the CLI's launch contract if it owns compaction.                                         |
| `ctx.thinkingLevel`      | both                   | Optional effective level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `adaptive`, or `max`.                                     |
| `ctx.fastMode`           | `resolveExecutionArgs` | Optional effective boolean for this invocation, never raw `"auto"`. Map it to native arguments or ignore it.                            |
| `ctx.executionMode`      | both                   | `"agent"` for normal turns, `"side-question"` for one-shot calls that may need to disable native tools, session persistence, or resume. |

### Transports: `executeV2`

`prepareExecution(ctx)` may return an `executeV2` transport when the backend owns
the CLI's protocol or SDK integration. Implement `CliBackendExecuteV2` with
`CliBackendExecuteContextV2`. It receives the prepared command, arguments,
optional `argv0`, environment, prompt, session, and tool availability, and yields
the backend's structured stream records. Preserve the prepared command, `argv0`,
and interpreter or script prefix in `args`.

The older `execute` method, `CliBackendExecute`, and `CliBackendExecuteContext`
are deprecated and still run; no removal release has been assigned. `executeV2`
wins when both are present. Paired-node execution and manual compaction use the
host-managed process path.

- **Private context:** optional `promptContext.prependContext` and
  `promptContext.appendContext` are separate from `prompt` and may repeat on
  resumed turns. Send them through the native private context mechanism; never
  record them as operator-authored input.
- **Prompt origin:** `promptOrigin: "host"` marks input OpenClaw generated or
  forwarded, such as a cron run or subagent completion. Mark it with the native
  runtime's non-user input marker, if it has one.
- **Tool permission:** native tool actions must use the provided
  `requestToolPermission` callback rather than creating their own approvals.
- **Worktrees:** pass the native request's repository and name to
  `worktrees.create`, use its returned path, and pass that path to
  `worktrees.remove`. Before each inherited OpenClaw MCP tool call, pass the native
  working directory and tool input to `worktrees.bindMcpToolCall` and forward the
  returned input unchanged; refuse the call if binding fails. Expected refusals use
  `CliBackendWorktreeRefusalError` from `openclaw/plugin-sdk/cli-backend`; its
  `message` is safe to return. Use a generic fallback for other errors, and do not
  forward raw Git output.
- **Reusable sessions:** before creating an initial or replacement process, await
  `liveSession.restart()` unless the current process is reusable. Waiting for the
  child exit alone is insufficient. `register()` refuses replacement while cleanup
  is unresolved.

For a bundled or official plugin's bidirectional process, use the shared
[`createOwnedStdioProcess` owner](/plugins/sdk-overview/infrastructure#owned-stdio-processes)
with the prepared command, arguments, `argv0`, and `exactEnv: true`. On POSIX,
`terminateOnHostLoss: true` stops the process tree when the Gateway dies, so an
unanswered permission hook cannot continue. Await `closeOwnedStdioProcess` before
releasing the live-session registration.

### Turn controls

A transport can register these optional capabilities, which last for the run:

| Registration                               | Purpose                                                                                                                                                                                                                                           |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctx.registerMessageInjection`             | Accept user input into a turn already in flight instead of queueing a new turn.                                                                                                                                                                   |
| `ctx.registerTurnInterrupt({ interrupt })` | `interrupt(reason)` ends the current turn without closing the session. `"yield"` follows a completed `sessions_yield`; `"source_reply"` follows a confirmed final `message` reply. The stream must finish normally and the session stay reusable. |
| `ctx.registerTurnStatus({ capture })`      | Read-only check before the watchdog recovers a silent model attempt.                                                                                                                                                                              |

**Message injection.** The sink answers `isAvailable()` and resolves
`queueMessage(text, withCurrent, options)` only after the runtime acknowledges
consumption, not after writing to stdin. Pass the synchronous native write to
`await withCurrent(submit)` and recheck availability inside `submit`. Reject when
the input never started, so the host replays it as an ordinary queued turn. Do not
write started input to the session transcript yourself; return
`{ cliSessionId, externalId }` if the runtime records its own. `options.promptOrigin`
and `options.promptContext` belong to the queued input, not the running turn. Set
`acceptsImages: true` when the runtime can deliver `options.images` (base64 data
and MIME type); otherwise input with images waits for the next turn.

If the runtime reads new input only between tool calls, call `options.onInputWritten`
once the native write succeeds, before waiting for consumption. The host then lets
the next message through instead of holding it until this one is read. For a
person's message it also ends the run's interruptible OpenClaw tool waits, such as
a foreground command, until the message is read, without stopping the work. See
[Runtime boundary](/concepts/queue-steering#runtime-boundary). A sink that never
calls it keeps later messages and those waits as they are.

**Turn status.** `capture()` returns `{ isCurrent, assess }` for the exact native
input, or `undefined`. `assess({ signal })` returns only `closed` facts or
`unknown` (`process_present`, `status_unsupported`, `busy`, or `transient_error`)
and is bounded by 10 seconds. `isCurrent()` must become false after input
replacement, completion, or authority revocation. Neither callback may submit a
prompt, restart the backend, or change hooks.

### Verified setup artifacts

A backend without `runtimeArtifact` cannot mint verified CLI setup authority;
normal runs do not need it. A `bundled-package-tree` declaration names the exact
`package.json` owner and requires the package entrypoint to be the command.
OpenClaw hashes the complete installed package tree and rejects redirecting
symlinks, launchers outside the package, required external dependency
declarations, oversized trees, and unknown scripts. Declare it only when that tree
contains the complete inference implementation. If the backend also ships a
self-contained native executable, list its basenames in `nativeExecutableNames`.

On Windows, supported JavaScript entrypoints run through the verified Node
executable from `PATH`. Explicit script paths do not need their suffix in
`PATHEXT`.

### Restricting native tools

If a backend is `nativeToolMode: "always-on"` but its side-question argv reliably
disables native tools, also set `sideQuestionToolMode: "disabled"`. Otherwise
OpenClaw refuses calls that require a no-tools run. `/btw` and Side chat fork the
chat instead and use a CLI backend only when it declares `subscriptionAuthDispatch`.

Set `nativeToolMode: "selectable"` only when the backend can disable every native
tool for an individual run. `ctx.toolAvailability.native` is then the exact
backend-native list, and `ctx.toolAvailability.openClaw` the exact list of
OpenClaw tool names. Declare how the backend enforces it:

- `toolAvailabilityEnforcement: "execution-args"` requires
  `resolveExecutionArgs`. The hook must replace conflicting tool flags, disable
  customization surfaces that can execute outside the selected tools, and return
  enforcing argv for fresh and resumed runs.
- `toolAvailabilityEnforcement: "prepare-execution"` requires `prepareExecution`.
  The hook must stage an exact per-run policy and return
  `toolAvailabilityEnforced: true`; otherwise launch is blocked.
  Return `singleUseSession: true` if cleanup deletes the native session.

Runtime caps such as cron `toolsAllow` disable native tools. A backend without a
complete declared enforcement path fails before execution.

`projectNativeToolAuthority(nativeTools)` lets automations created from the
backend's sessions keep the creator's native capabilities. Return only standard
names (`read`, `write`, `edit`, `apply_patch`, `exec`, `process`, `web_search`,
`web_fetch`), each derived from an enforced native tool with equivalent
capability; any other name fails the turn. For example, Claude's `Glob` does not
grant `read`, and `NotebookEdit` does not grant `edit`. For Claude stream-JSON, the
input is the turn's `system/init.tools` list, and tool calls reject until
initialization supplies it. Codex native code mode projects only `read` and
`exec`.

Automations saved earlier with empty tool caps stay restricted. Recreate the job
or edit its tools from an authorized creator turn.

### `parseJsonlEvent`: provider-specific JSONL streams

Set `parseJsonlEvent` when a backend emits line-delimited JSON that does not
match the built-in Claude, Codex, or Gemini dialects. The hook receives one raw
line plus the resolved backend id and config, and returns one normalized event,
multiple events, or `null` to let the built-in parser try the line.

Supported events are incremental assistant text, incremental thinking, native
tool start/result display, session ids, and terminal results (final text, usage,
an error, and a successor session id). Report a native tool's result with the same
call ID as its start; a running tool gets bounded quiet time. These events are
display only, not host tool execution or message-delivery evidence.

### `classifyErrorCode`: backend-native failure details

Set `classifyErrorCode(message)` to attach a diagnostic code to a structured
terminal error or failed process exit. Return `undefined` for unrecognized errors.
It does not change failover or retry policy, and host-owned codes take precedence.
For example, `refresh_contention` selects the sign-in-in-progress message instead
of treating a refresh lock as an expired login.

### `parseJsonlLifecycleEvent`: provider-native lifecycle records

Set `parseJsonlLifecycleEvent` for JSONL records about native compaction start and
end. It receives the same input as `parseJsonlEvent` and runs first. Returning an
event consumes the line; `null` passes it on. An end record includes `completed` so
channels can distinguish successful and incomplete compaction.

### `ownsNativeCompaction`: opting out of OpenClaw compaction

Set `ownsNativeCompaction: true` if your backend compacts its **own** transcript,
so OpenClaw's automatic CLI compaction defers to it. `claude-cli` declares it, along
with `manualCompaction` so `/compact` resumes the bound session and runs its native
`/compact`.

**Only declare it when all of the following hold**, or an over-budget session can
stay over budget or go stale:

- the backend reliably compacts or bounds its own transcript as it nears its
  window;
- it persists a resumable session so the compacted state survives turns
  (for example `--resume` / `--session-id`);
- it is not a native-harness compaction session; matching `agentHarnessId`
  sessions, such as Codex, route to the harness endpoint instead.

If the backend supports an in-place manual command, declare it too:

```typescript
manualCompaction: {
  buildPrompt: (instructions) =>
    instructions ? `/compact ${instructions}` : "/compact",
  input: "arg",
  validateOutput: (rawOutput) =>
    rawOutput.includes('"type":"compaction_complete"')
      ? { ok: true }
      : { ok: false, reason: "CLI did not confirm compaction." },
},
```

The validator must require a positive acknowledgement; a zero exit alone is not
proof. Do not declare this for a command that creates a separate session or needs
an ordinary model turn.

A JSONL backend can implement `createJsonlValidator()` to read records beyond the
raw capture limit. OpenClaw calls `observeLine(line)` for each complete line and
`finish()` for the result:

| Result                             | Meaning                                                                                                                             |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `{ ok: true, resumeCheckpointId }` | A new transcript row can anchor a fork. Omit the checkpoint to keep the stored value; return `null` when compaction invalidates it. |
| `{ ok: true, compacted: false }`   | The command skipped compaction. An optional `reason` is shown in chat.                                                              |

## MCP tool bridge

CLI backends do not receive OpenClaw tools by default. If the CLI can consume
an MCP configuration, opt in explicitly:

```typescript
return {
  id: "acme-cli",
  bundleMcp: true,
  bundleMcpMode: "codex-config-overrides",
  config: {
    command: "acme",
    args: ["chat", "--json"],
    output: "json",
  },
};
```

| Mode                     | Use                                                              |
| ------------------------ | ---------------------------------------------------------------- |
| `claude-config-file`     | CLIs that accept an MCP config file                              |
| `codex-config-overrides` | CLIs that accept config overrides on argv                        |
| `gemini-system-settings` | CLIs that read MCP settings from their system settings directory |

If the CLI has a built-in tool layer that cannot be disabled, set `nativeToolMode:
"always-on"`. See [Restricting native tools](#restricting-native-tools).

## Selecting the backend

Users select a standalone backend through its model-ref prefix. A backend that
declares a standard `modelProvider` can instead be selected through that provider
model's `agentRuntime.id`.

```json5
{
  agents: {
    defaults: {
      model: {
        primary: "openai/gpt-6-astra",
        fallbacks: ["acme-cli/large"],
      },
    },
  },
}
```

Put credentials in OpenClaw auth profiles or plugin-owned config. The registered
command must be on the gateway service's `PATH`; for a different path or argv,
change or wrap the plugin registration.

## Verification

For bundled plugins, add a focused test around the builder and setup
registration, then run `pnpm test extensions/acme-cli`.

For local or installed plugins, verify discovery and one real model run:

```bash
openclaw plugins inspect acme-cli --runtime --json
openclaw agent --message "reply exactly: backend ok" --model acme-cli/acme-large
```

Prove prompt, image, MCP, and session-resume behavior with the real CLI, not
static inspection.

## Checklist

<Check>`package.json` has `openclaw.extensions` and built runtime entries for published packages</Check>
<Check>`openclaw.plugin.json` declares `cliBackends` and intentional `activation.onStartup`</Check>
<Check>`setup.cliBackends` is present when setup/model discovery should see the backend cold</Check>
<Check>`api.registerCliBackend(...)` uses the same backend id as the manifest</Check>
<Check>Session, system prompt, image, and output parser settings match the real CLI contract</Check>
<Check>Targeted tests and at least one live CLI smoke prove the backend path</Check>

## Related

- [CLI backends](/gateway/cli-backends) - runtime selection and behavior
- [Building plugins](/plugins/building-plugins) - package and manifest basics
- [Plugin SDK overview](/plugins/sdk-overview) - registration API reference
- [Plugin manifest](/plugins/manifest) - `cliBackends` and setup descriptors
- [Agent harness](/plugins/sdk-agent-harness) - full external agent runtimes
