---
summary: "Gate, rewrite, and approve tool calls, and rewrite tool results before persistence"
read_when:
  - You need to block a tool call or require approval from a plugin
  - You need to observe what a tool call did after it ran
  - You are writing sender-aware tool policy in a standalone plugin file
  - You are contributing environment variables to the exec tool
  - You are rewriting or blocking a transcript write
title: "Tool call policy hooks"
sidebarTitle: "Tool policy"
---

Tool-side hooks: parameter rewrites, blocks, approvals, exec environment
contributions, and transcript persistence. Part of the [Plugin hooks](/plugins/hooks) guide.

## Tool Search placement

The embedded runner calls `before_tool_search` when choosing automatic direct
schemas for a fresh [Tool Search](/tools/tool-search) listing. Return a subset
of the offered names to keep those tools searchable and callable on demand.

```typescript
api.on("before_tool_search", ({ toolNames }, ctx) => {
  if (ctx.agentId === "research" && toolNames.includes("maps__directions")) {
    return { defer: ["maps__directions"] };
  }
});
```

Use `ctx.agentId` to select a policy. For example, a second plugin can return
`{ protect: ["maps__directions"] }` for a route planner. Protection takes
precedence over deferral by any handler, regardless of registration order.
Both lists accept only exact names from the offered set. Protection cannot
promote a search-only tool or grant access.

Return nothing for agents you only observe. Plugins can use `after_tool_call`
for tool outcomes, `llm_output` for reported token usage and `agent_end` for
run duration when available. Those hooks use their own access requirements.
On a fresh embedded listing in `tools` mode, this hook can defer tools marked
`loading: "always"` in the manifest. Operator `include` and `exclude` selectors
take precedence. Existing session listings and tool permissions stay unchanged. The placement hook requires prompt modification permission and
receives no conversation text.

## Tool call policy

`before_tool_call` receives:

- `event.toolName`
- `event.params`
- optional `event.toolDescriptionLookup` for the built-in `tool_describe`.
  The host checks a full MCP ID or a short name such as `maps__directions`
  against the visible catalog. The `status` is `found`, `ambiguous`, or
  `unknown`. Exact matches take precedence. Only an unknown reference can
  include a unique, available `candidateId` on the same server. Suggestions
  are limited to 256 characters per candidate ID and 65,536 per request.
  Before using one, check that `id` still matches `event.params.id` and that
  you can safely discard any extra text.
  - A full ID can have extra text after a hyphen or whitespace. For a single
    request up to 512 characters, short names also accept whitespace, and
    both forms accept an underscore or period.
  - For two comma-separated full IDs, the host includes `references` in
    request order only when both resolve to the same candidate and at least
    one matches exactly. The pair may end with a period or a period followed
    by plain text.
- optional `event.toolInputContract` for `dispatch_action` with one visible,
  available MCP tool. An exact ID takes precedence. For a unique spelling
  such as `mcp:maps:directions` or `mcp:maps__directions`, the contract
  also includes the original `requestedId` alongside the full `id`.
  Check the request and your own policy before proposing an edit.
  The host does not retarget a call automatically. It includes `id`, a `required` list of
  field names, and a `fields` map of top-level names to types such as
  `integer`, `string[]`, or `unknown`. The host omits the contract for
  unsupported schemas, including conditional schemas and objects with more
  than 64 fields. Use it to check arguments before dispatch. OpenClaw still
  validates the final arguments against the tool's full schema.
- optional `event.toolKind` and `event.toolInputKind`, which tell apart tools that share
  a name. For example, Code Mode `exec` calls use `toolKind: "code_mode_exec"` and
  `toolInputKind: "javascript"`
- optional `event.derivedPaths`, best-effort path hints for tools such as
  `apply_patch`; the list can miss paths or include extra ones
- optional `event.runId`
- optional `event.toolCallId`
- optional `event.attemptId` when a plugin subscribes to `exec_audit`. A blocked hook can receive this ID before the tool runs.
- context fields such as `ctx.agentId`, `ctx.sessionKey`, `ctx.sessionId`,
  `ctx.runId`, `ctx.toolKind`, `ctx.toolInputKind`, and diagnostic `ctx.trace`
- optional `ctx.abortSignal`, which aborts when the tool call is cancelled; pass it to
  your I/O
- optional `ctx.requester`, the sender who started the run. It can include `channel`,
  `accountId`, `senderId`, `senderIsOwner`, provider-native `roleIds`, and `deviceId`,
  the verified paired device that sent the turn. `deviceId` is dropped when another
  source sends input into the run. A missing field means unknown: deny the action if
  your policy needs it.
- optional `ctx.trigger`, the run origin, such as `"user"`, `"cron"`, or `"memory"`. Do
  not use it for authorization.

It can return:

```typescript
type BeforeToolCallResult = {
  params?: Record<string, unknown>;
  block?: boolean;
  blockReason?: string;
  requireApproval?: {
    title: string;
    description: string;
    scope?: ApprovalScope;
    severity?: "info" | "warning" | "critical";
    timeoutMs?: number;
    allowedDecisions?: Array<"allow-once" | "allow-always" | "deny">;
    pluginId?: string;
    onResolution?: (
      decision: "allow-once" | "allow-always" | "deny" | "timeout" | "cancelled",
    ) => Promise<void> | void;
  };
};
```

Guard behavior for typed lifecycle hooks:

- `block: true` is terminal and skips lower-priority handlers.
- `block: false` is treated as no decision.
- Return `params` to rewrite host-owned tool parameters. Each handler sees an
  isolated copy of the original event, not prior returned rewrites. The last
  returned `params` wins until an approval is requested.
- The first `requireApproval` wins. Later handlers can block but cannot change the
  parameters.
- Native tool relays can have narrower contracts. Codex native tools apply
  rewrites only to the shell or `apply_patch` `command` and to MCP arguments
  within size, depth, and number-precision limits, and block on any other
  rewrite; see
  [Codex hook boundaries](/plugins/codex-harness/hooks#hook-boundaries).
- `requireApproval` pauses the agent run and asks the user through plugin
  approvals. `/approve` can approve both exec and plugin approvals. In Codex
  app-server report-mode native `PreToolUse` relays, this defers to the
  matching app-server approval request; see
  [Codex hook boundaries](/plugins/codex-harness/hooks#hook-boundaries).

For example, add this inside `register(api)` to ask before a host-owned
`exec` call. No conversation-access opt-in is needed for `before_tool_call`:

```typescript
api.on(
  "before_tool_call",
  () => ({
    requireApproval: {
      title: "Run command",
      description: "Allow this exec tool call?",
      severity: "info",
      timeoutMs: 60_000,
    },
  }),
  { matcher: ["exec"], priority: 50 },
);
```

### Device-aware policy

`ctx.requester.deviceId` lets a policy tell two paired devices apart even when
they run the same app. This file lets one device run tools and blocks every
other source, including device-less clients and steered runs:

```typescript
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

// Paired device ids from `openclaw devices list`.
const ALLOWED_DEVICES = new Set(["<paired-device-id>"]);

export default definePluginEntry({
  id: "device-allowlist",
  name: "Device allowlist",
  description: "Let only approved paired devices run tools.",
  register(api) {
    api.on("before_tool_call", (event, ctx) => {
      // Absent means unproven: a device-less client, a system run, or a run that
      // another device has steered.
      const deviceId = ctx.requester?.deviceId;
      if (deviceId && ALLOWED_DEVICES.has(deviceId)) {
        return;
      }
      return { block: true, blockReason: `This device may not run ${event.toolName}.` };
    });
  },
});
```

Load it the same way as the sender-aware file below.

### Sender-aware policy in one file

This standalone plugin file gives owners every tool, lets configured maintainers use a
small set of tools and message actions, and offers `/fix` to senders the channel already
authorizes:

```typescript
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

const AGENT_ID = "maintenance-agent";
const MAINTAINER_SCOPES = [
  {
    channel: "discord",
    accountId: "operations",
    senderIds: new Set(["maintainer-user-id"]),
    roleIds: new Set(["maintainer-role-id"]),
  },
];
const MAINTAINER_TOOLS = new Set(["read", "web_fetch", "web_search", "session_status", "message"]);
const MAINTAINER_MESSAGE_ACTIONS = new Set(["react", "reply", "thread-create", "thread-reply"]);

export default definePluginEntry({
  id: "maintenance-access",
  name: "Maintenance access",
  description: "Apply sender-aware tool policy to the maintenance agent.",
  register(api) {
    api.on("before_tool_call", (event, ctx) => {
      if (ctx.agentId !== AGENT_ID) {
        return;
      }

      const requester = ctx.requester;
      if (requester?.senderIsOwner === true) {
        return;
      }

      const maintainerScope = requester
        ? MAINTAINER_SCOPES.find(
            (scope) =>
              scope.channel === requester.channel && scope.accountId === requester.accountId,
          )
        : undefined;
      const isMaintainer =
        maintainerScope !== undefined &&
        ((requester?.senderId !== undefined && maintainerScope.senderIds.has(requester.senderId)) ||
          requester?.roleIds?.some((roleId) => maintainerScope.roleIds.has(roleId)) === true);
      if (!isMaintainer) {
        return { block: true, blockReason: "Maintainer access required." };
      }

      if (event.toolName === "message") {
        const action = typeof event.params.action === "string" ? event.params.action : "";
        if (MAINTAINER_MESSAGE_ACTIONS.has(action)) {
          return;
        }
        return { block: true, blockReason: `Owner required for message.${action || "unknown"}.` };
      }

      if (MAINTAINER_TOOLS.has(event.toolName)) {
        return;
      }
      return { block: true, blockReason: `Owner required for ${event.toolName}.` };
    });

    api.registerCommand({
      name: "fix",
      description: "Ask the maintenance agent to investigate and fix an issue.",
      acceptsArgs: true,
      requireAuth: true,
      handler: async (ctx) =>
        ctx.agentId === AGENT_ID
          ? { continueAgent: true }
          : { text: "This command is only available in the maintenance conversation." },
    });
  },
});
```

Add the file to `plugins.load.paths` and enable it; the default hybrid reload
mode applies the change. A standalone file uses its file name as the plugin id
(`maintenance-access.ts` is `maintenance-access`), so keep it equal to the
`id` passed to `definePluginEntry`:

```json5
{
  agents: {
    entries: {
      "maintenance-agent": {
        workspace: "~/.openclaw/workspace-maintenance",
      },
    },
  },
  bindings: [
    {
      agentId: "maintenance-agent",
      match: {
        channel: "discord",
        accountId: "operations",
        peer: { kind: "channel", id: "maintenance-channel-id" },
      },
    },
  ],
  plugins: {
    load: { paths: ["~/.openclaw/policies/maintenance-access.ts"] },
    entries: { "maintenance-access": { enabled: true } },
  },
}
```

`AGENT_ID` must name the agent bound to the maintenance conversation. The
binding selects that agent for normal messages and `/fix`. After editing the file itself, run `openclaw plugins reload maintenance-access`.

`requireAuth: true` uses the channel's own sender rules. For Discord, a guild or channel
`users`/`roles` allowlist can authorize maintainers. The hook then checks every tool call
in the run, including Codex native `PreToolUse` calls.

The hook can block a tool but cannot add one. Sandbox, exec approval, owner-only tool, and
channel policies still apply.

<Warning>
On a Codex agent, the hook does not see input typed into a command that is already running
(`write_stdin`). A maintainer can type into a terminal that an earlier turn left open. Add
`tools.deny: ["process"]` to that agent to prevent this. See
[Codex hook boundaries](/plugins/codex-harness/hooks).
</Warning>

Match sender and role ids to an exact channel and account, as shown. Add write or
execution tools only when your sandbox and approval policy make that safe. Automated runs
can have no `ctx.requester`; the example blocks them for this agent.

See [Plugin permission requests](/plugins/plugin-permission-requests) for
approval routing, decision behavior, and when to use `requireApproval` instead
of optional tools or exec approvals.

### Trusted tool policies

`api.registerTrustedToolPolicy(...)` registers a policy that runs before every
`before_tool_call` hook. Use it only for rules the host must trust, such as workspace
policy or budget enforcement.

- Bundled policies run first, then installed plugins in load order.
- An installed plugin must be explicitly enabled and must declare each policy id in
  `contracts.trustedToolPolicies`. Undeclared ids are rejected.
- Policy ids only need to be unique within your plugin.
- `matcher` takes the same tool-id list as `before_tool_call`. Omit it to match all tools.

If a `before_tool_call` hook changes the parameters, trusted policies check the new
parameters once more. They can block the call, change the parameters again, or ask for
approval.

Approval covers only the parameters the user saw. If a trusted policy already got
approval, a hook that then changes the parameters must return `requireApproval` with its
final `params`. Otherwise the call is blocked with
`Tool call parameters changed after trusted approval`. When both a trusted policy and a
hook ask for approval of the new parameters, both must be approved, trusted policy first.

A caller that cannot apply changed arguments can set `requiresUnchangedParams: true` to
reject them before the user is asked.

### Worker placement tools

When a trusted policy or `before_tool_call` hook matches a tool that runs on a worker, the
worker asks the Gateway before it starts the call.

| Worker capability                      | What it supports                                           |
| -------------------------------------- | ---------------------------------------------------------- |
| `worker-tool-admission-v1`             | Blocking only; approvals and parameter changes are refused |
| `worker-tool-admission-interactive-v1` | Approvals, cancellation, and parameter changes             |

Update older workers before you use these policies with them. Tool calls made from inside
Code Mode are checked too. The worker must honor the decision, so use only worker hosts
you trust.

### Tool call observation

`after_tool_call` observes a tool call that has already run. It receives the same context
type as `before_tool_call` (`PluginHookToolContext`); the fields present depend on the
harness. `params` includes changes made by `before_tool_call`.

```typescript
type AfterToolCallEvent = {
  toolName: string;
  params: Record<string, unknown>;
  runId?: string;
  toolCallId?: string;
  result?: unknown;
  error?: string;
  durationMs?: number;
};
```

It is an observation hook, so it cannot change what already happened:

- Handlers run concurrently and their return values are ignored.
- A thrown or timed-out handler is logged, and execution continues.
- `matcher` accepts the same standard tool-id list as `before_tool_call`.

A missing `error` does not prove that the tool succeeded. If an event has neither `result`
nor `error`, treat the outcome as unknown.

Do not use this hook to enforce policy; use `before_tool_call`.

### Tool attempts and automatic reviews

To receive tool observations, include `exec_audit` in your agent event
subscription’s `streams`. These events use a separate per-run sequence.

With `payload: "metadata"`, strings in `data` are limited to 256 characters. A longer
`toolCallId` is omitted.

- `attempt_started` and `attempt_completed` share an `attemptId`. A repeat of the
  same tool call gets a new attempt ID. A veto before tool execution produces
  no start event. Completion reports `succeeded`, `failed`, `cancelled`,
  `blocked` (including automatic review denials), or `unknown` (including
  timeouts, indeterminate outcomes, pending approvals, and backgrounded commands).
- `review` identifies the rule that started an automatic command review
  (`reviewTrigger`), the review (`reviewId`), and the decision (`allow-once`,
  `deny`, or `ask`). An `ask` decision sends the command to a human for approval.
  Match `reviewId` to the saved tool result to read the rationale, if available.
  The event never includes the command, arguments, or rationale.

Events from a worker can be missing if the worker is old, busy, or disconnected.

### Exec environment hook

`resolve_exec_env` lets plugins contribute environment variables to OpenClaw
`exec` tool invocations before the command runs. It is not a hook for every
harness-native shell. It receives:

- `event.sessionKey`
- `event.toolName`, always `"exec"`
- `event.host`, one of `"gateway"`, `"sandbox"`, or `"node"`
- context fields such as `ctx.agentId`, `ctx.sessionKey`, `ctx.sessionId`,
  `ctx.messageProvider`, and `ctx.channelId`

Return a `Record<string, string>` to merge into the exec environment. Handlers
run in priority order; later results override earlier results for the same
key.

These keys are dropped:

- `PATH` and invalid keys
- `LD_*`, `DYLD_*`, and `NODE_OPTIONS`
- proxy variables: `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`
- TLS overrides such as `NODE_TLS_REJECT_UNAUTHORIZED` and `SSL_CERT_FILE`
- On Gateway and node hosts only, `PYTHONPLATLIBDIR`. Move this setting from
  the hook to [trusted startup settings](/tools/exec#python-environments-uv)
  or select a Python interpreter packaged for the required library layout.
  Review the next affected Gateway automation run. Moving the selector out of
  the hook changes the requested environment, so an existing standing grant
  may no longer match. Reapprove the updated request only if it is expected.

For Gateway and node commands, OpenClaw also drops `DOCKER_CONFIG` from hook
results. Set it in the execution host's launcher environment instead. Sandbox
commands can still use a hook-provided `DOCKER_CONFIG` inside the container.

The remaining variables appear in approval and audit records and are sent to node hosts.

### Tool result persistence

`tool_result_persist` and `before_message_write` are synchronous hooks. Do not
make their handlers `async`: returned promises are ignored with a warning.
Each handler receives the message returned by the previous handler.
`tool_result_persist` returns `{ message }` to replace a tool result;
`before_message_write` can return `{ message }` or `{ block: true }` to prevent
that transcript write. Blocking persistence is not a tool-execution veto.

`before_message_write` also receives custom prompt-context messages, including
runtime context. Their `content` and `details` can both contain sensitive text;
redact both when returning a replacement. Hooks affect new writes, not stored
transcripts. A blocked write does not throw: `appendCustomMessageEntryAsync` and the
deprecated `appendCustomMessageEntry` return an empty string instead of the new entry ID.

These hooks operate on OpenClaw-owned transcript writes. They do not rewrite
Codex-native tool records; see
[Codex transcript boundaries](/plugins/codex-harness/compaction#compaction-and-transcript-mirror).

Tool results can include structured `details` for the UI, diagnostics, or your own
metadata. The model does not see `details`, so put text it needs in `content`. Keep
`details` small: oversized details are saved as a short summary with
`persistedDetailsTruncated: true`.
