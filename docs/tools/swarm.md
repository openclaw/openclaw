---
summary: "Orchestrate concurrent sub-agents from Code Mode scripts with structured results, bounded fan-out, and live progress"
title: "Swarm"
sidebarTitle: "Swarm"
read_when:
  - You want a Code Mode script to fan out work across several agents
  - You need structured child results, decision gates, or first-completion pipelines
  - You are disabling Swarm or tuning tools.swarm limits
  - You want to observe collector children in chat
---

Swarm orchestrates many sub-agents from a [Code Mode](/tools/code-mode) script. You
write normal JavaScript control flow such as `Promise.all`, `while`, and `if`; there is
no graph DSL or workflow format. Swarm is enabled by default.

## When to use Swarm

Use ordinary `sessions_spawn` runs for one or a few children. Use Swarm for large
parallel fan-out: about five or more similar children. Collector children
(`collect: true`) send no completion notification, cannot be steered, and their results
must be collected explicitly. Use `outputSchema` for structured results and `groupId` to
group a batch.

## Enable Swarm

Omitting `tools.swarm`, or setting only limits, leaves Swarm enabled. Code Mode is
separately opt-in, and normal tool policy still applies. Existing Codex sessions can keep
an older tool catalog; see [other harnesses](/tools/swarm#use-swarm-from-other-harnesses).

To opt out, use **Settings → Agent Defaults → Tools** or `openclaw.json`:

```json5
{
  tools: {
    swarm: false,
  },
}
```

`swarm: { enabled: false }` does the same and keeps configured limits. Set `swarm: true` or
`swarm: { enabled: true }` to re-enable it. Use object form to tune limits:

```json5
{
  tools: {
    swarm: {
      maxConcurrent: 32,
      maxChildrenPerGroup: 50,
      maxTotalPerGroup: 200,
      waitTimeoutSecondsMax: 600,
      defaultAgentId: "",
    },
  },
}
```

| Field                   | Default | Range        | Description                                                                                                      |
| ----------------------- | ------- | ------------ | ---------------------------------------------------------------------------------------------------------------- |
| `enabled`               | `true`  |              | Collector features, subject to tool policy.                                                                      |
| `maxConcurrent`         | `32`    | `1`–`1000`   | Collector children running at once in one group. Extra accepted children queue FIFO.                             |
| `maxChildrenPerGroup`   | `50`    | `1`–`10000`  | Live collector children in one group.                                                                            |
| `maxTotalPerGroup`      | `200`   | `1`–`100000` | Collector children a group may spawn over its lifetime. This is the runaway-spawn backstop.                      |
| `waitTimeoutSecondsMax` | `600`   | `1`–`86400`  | Maximum timeout for one `agents_wait` call. The call default is 30 seconds.                                      |
| `defaultAgentId`        | `""`    |              | Target agent when a spawn omits `agentId`. Empty uses the requesting agent. Existing sub-agent allowlists apply. |

Budget for one model stream and one Code Mode worker isolate per running child.

Override Swarm for one agent with `agents.entries.*.tools.swarm`. Per-agent values merge
over the top-level setting. `true` or `{ enabled: true }` enables it even if globally
disabled; a limits-only object inherits global enablement.

## Requirements

To use the `agents.run`, `phase`, and `log` guest globals, enable OpenClaw Code Mode and
leave Swarm enabled:

```json5
{
  tools: {
    codeMode: true,
  },
}
```

The globals and `API.read("agents.d.ts")` appear only when the catalog contains the native
OpenClaw `sessions_spawn` tool and the run's allowlist permits it. An MCP tool with the same
name does not qualify. If the Swarm API is absent, check
[Code Mode activation](/tools/code-mode/configuration#activation) and
[Sub-agents](/tools/subagents).

`agents.run()` does not need the standalone `agents_wait` tool to be allowed. The
[low-level tool flow](/tools/swarm#use-swarm-from-other-harnesses) needs both
`sessions_spawn` and `agents_wait`. Enabling Swarm never grants tools or bypasses policy.

`defaultAgentId` and per-run `agentId` values must name a configured target permitted by the
requester's `subagents.allowAgents` policy. Other targets are rejected without fallback.

## Write a Swarm script

Code Mode exposes this guest API:

```typescript
type AgentRunOptions = {
  label?: string;
  model?: string;
  thinking?: string;
  fastMode?: boolean | "auto";
  agentId?: string;
  schema?: Record<string, unknown>;
  phase?: string;
};

agents.run(prompt: string, options?: AgentRunOptions & { schema?: undefined }): Promise<string>;
agents.run<T>(prompt: string, options: AgentRunOptions & { schema: Record<string, unknown> }): Promise<T>;
phase(title: string): void;
log(message: string): void;
```

- Without `schema`, `agents.run()` resolves to the child's final text. With a JSON Schema, it resolves to the value the child submits through its `structured_output` tool.
- A failed, killed, timed-out, or schema-invalid child rejects with an error whose `name` is `"SwarmAgentError"` and whose `runId`, `status`, and `message` describe the outcome. There is no global `SwarmAgentError` constructor. Spawn or bridge failures can reject with other errors.
- `label` names the child in session transcripts. The `phase` option publishes a phase just before that child starts; call `phase()` when several children share a stage. `log()` publishes a short note. Progress calls are fire-and-forget.

Read the exact declarations and short idioms from `API.read("agents.d.ts")` inside Code Mode.

### Fan out in parallel with structured results

This example launches one researcher per topic, keeps failed lanes in the result, and asks a
final child to synthesize the successful reports:

```javascript
const reportSchema = {
  type: "object",
  properties: {
    finding: { type: "string" },
    evidence: { type: "array", items: { type: "string" } },
    confidence: { type: "number" },
  },
  required: ["finding", "evidence", "confidence"],
  additionalProperties: false,
};

const topics = ["authentication", "storage", "recovery"];
phase("Independent review");

const settled = await Promise.allSettled(
  topics.map((topic) =>
    agents.run(`Review the ${topic} path. Return one finding with evidence.`, {
      label: `review-${topic}`,
      thinking: "high",
      fastMode: "auto",
      schema: reportSchema,
    }),
  ),
);

const reports = [];
const failures = [];
for (const [index, outcome] of settled.entries()) {
  if (outcome.status === "fulfilled") {
    reports.push({ topic: topics[index], report: outcome.value });
  } else {
    failures.push({ topic: topics[index], error: String(outcome.reason) });
  }
}

if (reports.length === 0) return { reports, failures };

phase("Synthesis");
log(`Collected ${reports.length} reports; ${failures.length} lanes failed.`);

try {
  const synthesis = await agents.run(
    `Reconcile these reports, explain disagreements, and disclose failed lanes:\n${JSON.stringify({ reports, failures })}`,
    { label: "synthesis" },
  );
  return { synthesis, reports, failures };
} catch (error) {
  return { reports, failures, synthesisError: String(error) };
}
```

`Promise.all` rejects on the first failure and does not collect the remaining outcomes. Keep
completed work and report failed lanes. Do not respawn the batch automatically.

`tools.codeMode.maxPendingToolCalls` (default `16`, maximum `128`) separately bounds concurrent
guest bridge calls; Swarm calls queue when the slots are full. Ordinary tool calls and timers have a 128-request waiting quota; exceeding it fails before any
new calls are dispatched, so await smaller batches. See
[Code Mode](/tools/code-mode/internals#nested-tool-execution).

### Loop on a decision gate

Use a bounded `while` loop when each pass decides whether another is needed:

```javascript
const gateSchema = {
  type: "object",
  properties: {
    ready: { type: "boolean" },
    reason: { type: "string" },
    nextAction: { type: "string" },
  },
  required: ["ready", "reason", "nextAction"],
  additionalProperties: false,
};

let pass = 0;
let decision = { ready: false, reason: "Not checked", nextAction: "Review" };

while (!decision.ready && pass < 4) {
  pass += 1;
  decision = await agents.run(
    `Check whether the release evidence is complete. Previous decision: ${JSON.stringify(decision)}`,
    { label: `release-gate-${pass}`, schema: gateSchema },
  );
  log(decision.reason);
}

if (!decision.ready) throw new Error(`Gate still closed: ${decision.nextAction}`);
return decision;
```

Always bound decision loops. `maxTotalPerGroup` is a backstop, not a stopping condition.

### Process the first child that finishes

Use `Promise.race` on `agents.run()` promises. Harnesses that call the lower-level tools use
`agents_wait`, which returns as soon as one requested run completes or its timeout expires. See
[Use Swarm from other harnesses](#use-swarm-from-other-harnesses) for the drain loop.

## How collector children behave

Collector children are isolated sub-agent sessions that write a durable result for the parent to
collect with `agents_wait` or an awaited `agents.run()`. Do not use `sessions_yield` to wait for them.

- **Result size:** the result is the child's complete final answer, bounded at 100 KB. A longer answer keeps its first 100 KB and ends with a `[truncated: frozen completion output exceeded 100KB ...]` notice. If the complete answer is no longer available, you get a 4,096-character preview with a `[truncated: the complete child answer is unavailable ...]` notice. Both set `resultTruncated: true`. For larger reports, have the child write a file and return its path.
- **One-shot:** a `sessions_send` to a collector fails. To continue the work, start a new child with the context it needs, with a larger `runTimeoutSeconds` if the previous one timed out. Omit `collect` if the work needs follow-up turns.
- **Approvals:** a child never opens an operator approval prompt. An action that needs approval is denied, and the child can report the denial.
- **Restart:** if OpenClaw cannot recover the requester for a queued collector after a restart, it records a failed launch and asks you to submit the task again.
- **Structured output:** a valid `structured_output` call ends the child's run, so the child writes no closing text. The child's payload is validated against your JSON Schema. A string `result` that fails is decoded once as JSON and accepted if the decoded value matches. An invalid payload gets one corrective nudge. If none validates, the completion keeps the raw text, leaves `structured` unset, and includes `schemaError`; later `structured_output` calls return `reason: "retry_budget_exhausted"`.

The target agent is `agentId` on the call, then `tools.swarm.defaultAgentId`, then the requesting agent.

A dedicated worker agent is useful when collectors need a smaller tool surface, cheaper model, or
tighter sandbox. OpenClaw ships no built-in `worker` agent id, so configure one first. Set
`tools.swarm: false` on it so it cannot start swarms from its own top-level sessions:

```json5
{
  tools: { swarm: { enabled: true, defaultAgentId: "worker" } },
  agents: {
    ownership: "explicit",
    defaults: {
      systemAgent: { agentId: "main" },
    },
    entries: {
      main: {
        workspace: "~/.openclaw/workspace",
        subagents: { allowAgents: ["worker"] },
      },
      worker: { tools: { swarm: false } },
    },
  },
  talk: { agentId: "main" },
}
```

### Keep collector groups flat

Collector children can delegate, but group caps and observability assume flat groups. Return work to
the parent instead:

```javascript
const plan = await agents.run("Plan this job as independent tasks.", {
  schema: {
    type: "object",
    properties: { tasks: { type: "array", items: { type: "string" } } },
    required: ["tasks"],
    additionalProperties: false,
  },
});
return await Promise.all(plan.tasks.map((task) => agents.run(task)));
```

Set `agents.defaults.subagents.maxSpawnDepth: 1` to enforce a flat shape.

Collector and ordinary children use separate limits. `agents.defaults.subagents.maxChildrenPerAgent` and
`agents.defaults.subagents.maxConcurrent` do not count collectors. When an ordinary spawn hits
`maxChildrenPerAgent` and the agent can call `agents_wait`, the error suggests collectors instead:

| Limit      | Collectors                                   | Ordinary children                   |
| ---------- | -------------------------------------------- | ----------------------------------- |
| Admission  | `maxChildrenPerGroup` and `maxTotalPerGroup` | `maxChildrenPerAgent` (default `5`) |
| Concurrent | `maxConcurrent` (default `32`)               | `maxConcurrent` (default `8`)       |

The spawn depth guard applies to both. A collector spawn over a group cap is rejected with the relevant
config key in the error.

## Observe a Swarm

- **Control UI:** open **Subagents** from the parent chat's side panel and select a worker to open its transcript. The parent turn keeps the launch and collector results after worker sessions expire.
- **iPhone:** tap the group name above the composer to see its latest log and workers by phase. Tap a worker to open its chat.
- **Android, iPad, and macOS:** the chat shows a grid with up to 256 status markers per phase and an overflow count.

Native clients show killed and timed-out workers as failed, and a group disappears when none of its
workers are queued or running. Collectors have no session-sidebar rows, but their activity and unread
failures still affect the parent's sidebar ring.

Delete-mode collectors can clean up their child sessions right after completion while their results stay
collectable until the group is archived, after every member reaches its retention deadline.

Resetting a child session fails if its completion is still settling. Collector results keep their normal
retention.

## Stop a Swarm

Use **Stop** in the parent chat. Stopping a parent run also cancels its collector children and their
descendants, including queued ones, but not work from unrelated parent turns.

If Stop times out or reports incomplete descendant cancellation, inspect the remaining work with
`subagents` using `action: "list"` and retry cancellation for those children. A stopped parent alone does
not confirm that every child stopped.

Accepted children keep running when the parent completes normally, yields, or times out. Cancel them
directly if the parent is no longer active. See [Sub-agent stopping](/tools/subagents#stopping).

## Use Swarm from other harnesses

Without OpenClaw Code Mode, start collectors with `sessions_spawn({ collect: true })` and drain them with
bounded `agents_wait` calls. The effective tool policy must allow both tools.

Codex Code Mode exposes eligible OpenClaw tools under `tools.*`. It does not need `tools.codeMode`, but
`tools.swarm` must be enabled. Codex harness `agents_wait` calls support the full 600-second timeout.

Codex records its tool catalog when a native thread starts, so a thread created without `agents_wait`
cannot gain it later. In an ordinary chat, use `/new` or `/reset`. For a
[supervised, model-locked Chat](/plugins/codex-supervision#branch-from-a-local-session), where those and
parent-linked **New chat** are blocked, open the Control UI's global **New Session** page and select a
concrete Codex-backed model.

On Codex, parse each tool result from JSON text before reading fields. Codex also serializes dynamic tool
calls, so launch collectors in a bounded loop instead of `Promise.all`:

```javascript
function parseToolResult(value) {
  if (typeof value !== "string") return value;
  return JSON.parse(value);
}

const tasks = [
  "Check the authentication path.",
  "Check the storage path.",
  "Check the recovery path.",
];
const launches = [];
const failures = [];

for (const [index, task] of tasks.entries()) {
  const launch = parseToolResult(
    await tools.sessions_spawn({
      task,
      collect: true,
      label: `review-${index + 1}`,
    }),
  );
  if (launch.status !== "accepted") {
    failures.push({ task, error: launch.error ?? "Collector spawn was not accepted." });
    continue;
  }
  launches.push(launch);
}

const pending = new Set(launches.map((launch) => launch.runId));
const completed = [];

while (pending.size > 0) {
  const ids = [...pending].slice(0, 1000);
  const batch = parseToolResult(
    await tools.agents_wait({
      ids,
      timeoutSeconds: 30,
    }),
  );

  // Rotate this bounded window behind ids that have not been checked yet.
  for (const runId of ids) {
    if (pending.delete(runId)) pending.add(runId);
  }

  for (const item of batch.completed) {
    pending.delete(item.runId);
    if (item.status !== "done") {
      failures.push(item);
    } else {
      completed.push(item); // Process each result as soon as it finishes.
    }
  }

  for (const failure of batch.errors ?? []) {
    pending.delete(failure.runId);
    failures.push(failure);
  }
}

return { completed, failures };
```

Keep the returned run IDs for recovery. Do not repeat successful launches or automatically rerun failed
work.

`agents_wait` accepts 1–1000 run ids in `ids`: the `runId` values from the spawn results, not a `groupId`.
It returns when a requested child is already complete, when one completes, when no valid pending ids remain,
or when its timeout expires. Passing a completed run id again returns the same saved result. Only the
spawning session or its authorized parent chain can wait on a collector.

Use `awaitResults: true` to wait until **all** authorized requested collectors settle. Add `timeoutSeconds`
to bound that wait; it then returns the completed results and the pending ids.

```typescript
type AgentsWaitResult = {
  completed: Array<{
    runId: string;
    status: "done" | "failed" | "killed" | "timeout";
    result: string;
    resultTruncated?: true;
    structured?: unknown;
    error?: string;
    schemaError?: string;
    reason?: "yielded_without_result";
    sessionKey: string;
    label?: string;
    usage?: { inputTokens: number; outputTokens: number };
  }>;
  pending: string[];
  errors?: Array<{
    runId: string;
    error: "not_found" | "not_owner";
  }>;
};
```

- `not_found`: no collector run with that ID is visible to the caller. When every requested ID is your own announcing child (started without `collect=true`), the call is rejected as an input error: its result arrives as a completion message, so continue other work or end the turn.
- A completed item can carry partial `structured` data and still have `status: "failed"`. Prefer a nonblank `error`, then `schemaError`, then a nonblank `result`.
- `reason: "yielded_without_result"` marks a collector settled as failed after a yield with no recorded outcome. Branch on it rather than on `error` text.
- `resultTruncated: true`: do not parse the result as complete structured data.
- Failed items do not make the call itself a tool error.

Collector mode supports native OpenClaw sub-agents only, not ACP runtime, thread binding, visible sessions,
or persistent session mode.

<a id="limits-and-roadmap" />

## Limits

There is no stateful multi-turn worker API. Children run on the local Gateway, and spawns have no
cloud-placement option.

## Related

- [Code Mode](/tools/code-mode) for JavaScript executors and activation rules
- [Sub-agents](/tools/subagents) for child policy, isolation, and session behavior
- [Multi-agent sandbox tools](/tools/multi-agent-sandbox-tools) for per-agent restrictions
- [Tools overview](/tools) for tool profiles and policy routing
