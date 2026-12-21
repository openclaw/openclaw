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
Existing session listings, explicit placement and tool permissions stay
unchanged. The placement hook requires prompt modification permission and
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
- optional `event.toolInputContract` for `dispatch_action` with the exact ID
  of one visible, available MCP tool. It includes `id`, a `required` list of
  field names, and a `fields` map of top-level names to types such as
  `integer`, `string[]`, or `unknown`. The host omits the contract for
  unsupported schemas, including conditional schemas and objects with more
  than 64 fields. Use it to check arguments before dispatch. OpenClaw still
  validates the final arguments against the tool's full schema.
- optional `event.toolKind` and `event.toolInputKind`, host-authoritative
  discriminators for tools that intentionally share names; for example, outer
  code-mode `exec` calls use `toolKind: "code_mode_exec"` and include
  `toolInputKind: "javascript"` for accepted Code Mode input
- optional `event.derivedPaths`, best-effort host-derived target path hints
  for well-known tool envelopes such as `apply_patch`; these paths may be
  incomplete or over-approximate what the tool will actually touch (for
  example, with malformed or partial inputs)
- optional `event.runId`
- optional `event.toolCallId`
- optional `event.attemptId` when a plugin subscribes to `exec_audit`. A blocked hook can receive this ID before the tool runs.
- context fields such as `ctx.agentId`, `ctx.sessionKey`, `ctx.sessionId`,
  `ctx.runId`, `ctx.toolKind`, `ctx.toolInputKind`, and diagnostic `ctx.trace`
- optional `ctx.abortSignal`, which aborts when the owning tool call is
  cancelled; handlers should pass it to cancellable I/O and remove any
  listeners they register
- optional `ctx.requester`, the host-derived requester that initiated the current
  message run. It can include `channel`, `accountId`, `senderId`,
  `senderIsOwner`, provider-native `roleIds`, and `deviceId`, the paired device
  of the Gateway connection that sent the turn after the Gateway verified its
  signature (never a request parameter or client name). `deviceId` is dropped
  once another device or a device-less source steers input into the run. Missing
  fields are unproven, not false assurances; deny the action if policy requires
  those fields.
- optional `ctx.trigger`, the run origin when its producer supplies one, such as
  `"user"`, `"cron"`, or `"memory"`. Memory flushes retain the originating turn's
  requester. This field is metadata, not authorization: it never grants owner
  identity or overrides requester checks. It is absent when the producer does
  not supply a trigger; other tool hooks do not gain this field automatically.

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
- The first `requireApproval` wins, and its plugin id is stamped by the host.
  It freezes the selected parameter snapshot: later handlers can block but
  cannot change the approved parameters.
- Native tool relays can have narrower contracts. Codex native tools apply
  rewrites only to the shell or `apply_patch` `command` and to MCP arguments
  within size, depth, and number-precision limits, and block on any other
  rewrite; see
  [Codex hook boundaries](/plugins/codex-harness-runtime#hook-boundaries).
- `requireApproval` pauses the agent run and asks the user through plugin
  approvals. `/approve` can approve both exec and plugin approvals. In Codex
  app-server report-mode native `PreToolUse` relays, this defers to the
  matching app-server approval request; see
  [Codex harness runtime](/plugins/codex-harness-runtime#hook-boundaries).
- A lower-priority `block: true` can still block after a higher-priority hook
  requested approval.
- `onResolution` receives the resolved decision: `allow-once`, `allow-always`,
  `deny`, `timeout`, or `cancelled`.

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

A standalone plugin file can keep deployment-specific policy in code instead
of adding another configuration schema. This example gives owners every tool,
lets configured maintainers use a conservative tool and message-action set,
and exposes `/fix` to senders already authorized by the channel configuration:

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
binding selects that agent for normal messages and `/fix`; the standalone file
remains the single owner of owner-versus-maintainer tool policy.
After editing the file itself, run `openclaw plugins reload maintenance-access`.

`requireAuth: true` reuses each channel's existing sender admission. For
Discord, a guild or channel `users`/`roles` allowlist can authorize the
maintenance audience. Other channels can use stable sender ids. The hook then
applies the finer per-tool decision on every tool call in the run, including
Codex native `PreToolUse` calls. Codex runs no `PreToolUse` for input typed into
a command that is already running (`write_stdin`), so on a Codex agent a
maintainer can type into a terminal an earlier turn left open; add
`tools.deny: ["process"]` to that agent to close it
([Codex hook boundaries](/plugins/codex-harness-runtime#hook-boundaries)). It can veto a tool the model sees, but cannot
add a tool omitted by the host. Existing sandbox, exec approval, owner-only
core-tool, and channel policies still apply; the hook cannot grant past them.

Scope sender and role ids to an exact channel/account pair as shown; both are
provider-local namespaces. Keep the allowlists conservative. Add write or
execution tools only when the deployment's sandbox and approval policy make
that safe. For automated or system runs, decide explicitly whether an absent
`ctx.requester` should pass; the example denies it for the scoped agent.

See [Plugin permission requests](/plugins/plugin-permission-requests) for
approval routing, decision behavior, and when to use `requireApproval` instead
of optional tools or exec approvals.

Plugins that need host-level policy can register trusted tool policies with
`api.registerTrustedToolPolicy(...)`. These run before ordinary
`before_tool_call` hooks and before normal hook decisions. Bundled trusted
policies run first; installed-plugin trusted policies run next in plugin-load
order; ordinary `before_tool_call` hooks run after them. Bundled plugins keep
the existing trusted-policy path. Installed plugins must be explicitly enabled
and declare every policy id in `contracts.trustedToolPolicies`; undeclared ids
are rejected before registration. Policy ids are scoped to the registering
plugin, so different plugins may reuse the same local id. Use this tier only
for host-trusted gates such as workspace policy, budget enforcement, or
reserved workflow safety.

Trusted policies may set `matcher` to the same standard tool-id list accepted
by `before_tool_call`. Omit the matcher to retain match-all behavior.

When an ordinary `before_tool_call` hook rewrites tool parameters, trusted tool
policies re-evaluate the rewritten parameters once before execution (and before
any ordinary-hook approval request). A trusted policy veto on the rewritten
parameters blocks the call; on the allow path, a trusted policy can also require
approval or adjust the rewritten parameters. Unchanged parameters do not trigger
a second trusted-policy pass.

Approval of the original parameters does not satisfy a new trusted approval
request for the replacement. If both policies and ordinary hooks request
approval for the replacement, both must approve, trusted first. Deferred
requests preserve this order. If trusted review blocks the call or changes
the arguments covered by the ordinary request, that request is cancelled and
the call is blocked. Native relays that cannot apply the rewrite skip the
first prompt and refuse the call. Decision-only callers such as the direct Codex
app-server approval bridge set `requiresUnchangedParams: true` to reject
changed arguments before prompting. PreToolUse calls that support updated
input retain their existing behavior.

When trusted-policy approval completes inline, ordinary `before_tool_call`
hooks receive an isolated copy of the approved parameters. Calls with unchanged
parameters remain allowed, subject to ordinary vetoes and later execution
checks. An ordinary hook that transforms those parameters must return
`requireApproval` with its final `params` so the replacement receives separate
approval. Without that approval request, the changed call is blocked with
`Tool call parameters changed after trusted approval`.

When upgrading plugins that combine trusted approval with ordinary parameter
rewrites, update the transforming hook to request separate approval. The first
approval does not authorize the replacement arguments. This inline boundary
does not change the narrower native-relay contracts described above.

### Worker placement tools

When a trusted policy or a `before_tool_call` hook matches a tool that runs
on a worker, the worker asks the Gateway for a decision before starting that
call. The Gateway runs the policy and approval flow for the originating turn.
For an allowed call, the worker uses the arguments the Gateway returns. It
reuses its prepared input only when the arguments stay unchanged. A cancelled
call or a lost connection invalidates its pending admission. The worker cannot
reuse that decision after reconnecting.

Use an updated worker with `worker-tool-admission-v1` (and
`worker-tool-admission-interactive-v1` for interactive approvals, cancellation,
and parameter rewrites) for these turns. When a worker advertises only
`worker-tool-admission-v1`, the Gateway falls back to deny-only mode and
refuses interactive approval requests and parameter rewrites cleanly so rolling
upgrades do not interrupt worker connections. The Gateway checks compatibility
before running prompt hooks so a worker refresh does not repeat those hooks. An
older worker can therefore need an update even if a later prompt restriction
would have removed the matching tool.

This check includes inner placement tool calls invoked from Code Mode. The
outer Code Mode control tools and placement `after_tool_call` behavior remain
unchanged. This check relies on the worker to request and honor the decision;
keep worker hosts inside the trusted execution boundary.

### Tool call observation

`after_tool_call` observes a tool call that has already run. It is the other
half of `before_tool_call` for plugins that record what a gated call did. It
receives the same context type as `before_tool_call` (`PluginHookToolContext`);
available context fields depend on the emitting harness. Its event contains:

- `event.toolName`: the tool name.
- `event.params`: the tool arguments, including adjustments from `before_tool_call`.
- optional `event.runId`: the owning run identifier.
- optional `event.toolCallId`: the tool invocation identifier.
- optional `event.result`: the tool outcome supplied by the harness.
- optional `event.error`: an error message supplied or extracted by the harness.
- optional `event.durationMs`: elapsed milliseconds when the start time is known.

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

Both `result` and `error` are optional, so an event carrying neither is not
evidence that the tool succeeded. A handler that infers success from the
absence of `error` can record a failed call as a successful one; treat an
unreadable outcome as unknown rather than as either result. What `result`
carries for exec and bash-family tools is tracked separately in
[#102961](https://github.com/openclaw/openclaw/issues/102961).

Do not use this hook to enforce policy. As the
[hook reference](/plugins/hooks/reference) puts it, use a gate that blocks the operation on error
rather than assuming an observation or delivery hook will reject the operation
on failure.

### Tool attempts and automatic reviews

To receive tool observations, include `exec_audit` in your agent event
subscription’s `streams`. These events use a separate per-run sequence.

With `payload: "metadata"`, `exec_audit` keeps the original `toolCallId` up to
the worker limit of 256 Unicode code points when the event has no own `data.pluginId`
field. Longer call IDs are omitted. The hook keeps the original ID. All other
strings in `data`, including call IDs on plugin-tagged events, keep the general
limit of 256 UTF-16 code units. Newly generated attempt and review IDs fit that limit.

- `attempt_started` and `attempt_completed` share an `attemptId`. A repeat of the
  same tool call gets a new attempt ID. A veto before tool execution produces
  no start event. Completion reports `succeeded`, `failed`, `cancelled`,
  `blocked` (including automatic review denials), or `unknown` (including
  timeouts, indeterminate outcomes, pending approvals, and backgrounded commands).
- `review` identifies the rule that started an automatic command review
  (`reviewTrigger`), the review (`reviewId`), and the decision (`allow-once`,
  `deny`, or `ask`). An `ask` decision sends the command to a human for approval.
  Match `reviewId` to the saved tool result to read the rationale, if available.
  When observation is enabled as a review starts, repeated calls get distinct
  review IDs. Older workers reuse `guardian:<toolCallId>`, so metadata omits
  their `reviewId` when the call ID exceeds 247 UTF-16 code units. The event
  excludes the command, arguments, and rationale in both payload modes.

The Gateway requests worker attempts only from workers that support this
feature. A busy or disconnected worker can drop observations. Retries inside
the tool or its network client are outside this scope.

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

Hook output is filtered through the host exec environment key policy before
merging. `PATH` is always dropped (command resolution and safe-bin checks
depend on it). Invalid keys and dangerous host override keys such as `LD_*`,
`DYLD_*`, `NODE_OPTIONS`, proxy variables (`HTTP_PROXY`, `HTTPS_PROXY`,
`ALL_PROXY`, `NO_PROXY`), and TLS override variables (`NODE_TLS_REJECT_UNAUTHORIZED`,
`SSL_CERT_FILE`, and similar) are dropped. The filtered plugin env is included
in Gateway approval/audit metadata and forwarded to node-host execution
requests.

### Tool result persistence

`tool_result_persist` and `before_message_write` are synchronous hooks. Do not
make their handlers `async`: returned promises are ignored with a warning.
Each handler receives the message returned by the previous handler.
`tool_result_persist` returns `{ message }` to replace a tool result;
`before_message_write` can return `{ message }` or `{ block: true }` to prevent
that transcript write. Blocking persistence is not a tool-execution veto.

These hooks operate on OpenClaw-owned transcript writes. They do not rewrite
Codex-native tool records; see
[Codex transcript boundaries](/plugins/codex-harness-runtime#compaction-and-transcript-mirror).

Tool results can include structured `details` for UI rendering, diagnostics,
media routing, or plugin-owned metadata. Treat `details` as runtime metadata,
not prompt content:

- OpenClaw strips `toolResult.details` before provider replay and compaction
  input so metadata does not become model context.
- Persisted session entries keep only bounded `details`. Oversized details are
  replaced with a compact summary and `persistedDetailsTruncated: true`.
- `tool_result_persist` and `before_message_write` run before the final
  persistence cap. Keep returned `details` small and avoid placing
  prompt-relevant text only in `details`; put model-visible tool output in
  `content`.
