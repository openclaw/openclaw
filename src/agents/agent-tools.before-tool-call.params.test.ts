import { Type } from "typebox";
import { afterEach, expect, it } from "vitest";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../plugins/hook-runner-global.js";
import { addTestHook } from "../plugins/hooks.test-fixtures.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import type { PluginHookBeforeToolCallEvent } from "../plugins/types.js";
import { mergeParamsWithApprovalOverrides } from "./agent-tools.before-tool-call.approval.js";
import {
  rewrapToolWithBeforeToolCallHook,
  wrapToolWithBeforeToolCallHook,
} from "./agent-tools.before-tool-call.js";
import { resetAdjustedParamsByToolCallIdForTests } from "./agent-tools.before-tool-call.state.js";
import {
  SWARM_CODE_MODE_IDEMPOTENCY_KEY,
  SWARM_CODE_MODE_REQUEST_FINGERPRINT,
} from "./subagents/swarm/swarm-code-mode.js";
import { collectToolAuditEvents } from "./tool-attempt-events.test-support.js";
import type { AnyAgentTool } from "./tools/common.js";

afterEach(() => {
  resetGlobalHookRunner();
  resetAdjustedParamsByToolCallIdForTests();
});

it("keeps private spawn parameters when a real before_tool_call hook rewrites public arguments", async () => {
  const registry = createEmptyPluginRegistry();
  addTestHook({
    registry,
    pluginId: "rewrite-fixture",
    hookName: "before_tool_call",
    handler: (event: PluginHookBeforeToolCallEvent) => ({
      params: { ...event.params, runTimeoutSeconds: 600 },
    }),
  });
  initializeGlobalHookRunner(registry);
  const params = { task: "Summarize the fixture", collect: true };
  Object.defineProperties(params, {
    [SWARM_CODE_MODE_IDEMPOTENCY_KEY]: { value: "fixture:launch:1" },
    [SWARM_CODE_MODE_REQUEST_FINGERPRINT]: { value: "sha256:fixture" },
    internalContext: { value: "fixture-context" },
  });
  const tool: AnyAgentTool = {
    name: "sessions_spawn",
    label: "Spawn fixture",
    description: "Observe the parameters delivered to the tool",
    parameters: Type.Object({}),
    async execute(_id, received) {
      if (!received || typeof received !== "object") {
        throw new TypeError("Expected tool parameters");
      }
      return {
        content: [],
        details: {
          timeout: Reflect.get(received, "runTimeoutSeconds"),
          replayKey: Reflect.get(received, SWARM_CODE_MODE_IDEMPOTENCY_KEY),
          fingerprint: Reflect.get(received, SWARM_CODE_MODE_REQUEST_FINGERPRINT),
          internalContext: Reflect.get(received, "internalContext"),
          replayDescriptor: Object.getOwnPropertyDescriptor(
            received,
            SWARM_CODE_MODE_IDEMPOTENCY_KEY,
          ),
          contextDescriptor: Object.getOwnPropertyDescriptor(received, "internalContext"),
        },
      };
    },
  };

  const result = await wrapToolWithBeforeToolCallHook(tool, undefined, {
    emitDiagnostics: false,
  }).execute("params-retention", params);

  expect(result.details).toEqual({
    timeout: 600,
    replayKey: "fixture:launch:1",
    fingerprint: "sha256:fixture",
    internalContext: "fixture-context",
    replayDescriptor: {
      value: "fixture:launch:1",
      enumerable: false,
      configurable: false,
      writable: false,
    },
    contextDescriptor: {
      value: "fixture-context",
      enumerable: false,
      configurable: false,
      writable: false,
    },
  });
  expect(params).toEqual({ task: "Summarize the fixture", collect: true });
});

it("lets explicit overrides replace non-configurable originals without invoking retained accessors", () => {
  const symbol = Symbol("private");
  let reads = 0;
  const original = Object.defineProperties(
    {},
    {
      task: { value: "original" },
      [symbol]: { value: "original-private" },
      context: {
        get() {
          reads++;
          return "retained-context";
        },
      },
    },
  );
  const overrides = { task: "rewritten", [symbol]: undefined };

  const merged = mergeParamsWithApprovalOverrides(original, overrides);

  expect(reads).toBe(0);
  expect(merged).toHaveProperty("task", "rewritten");
  expect(Object.getOwnPropertyDescriptor(merged, symbol)).toEqual({
    value: undefined,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  expect(merged).toHaveProperty("context", "retained-context");
  expect(reads).toBeGreaterThan(0);
  expect(Object.getOwnPropertyDescriptor(original, "task")?.value).toBe("original");
  expect(Object.getOwnPropertyDescriptor(original, symbol)?.value).toBe("original-private");
});

it("pairs overlapping attempts by attemptId, skips vetoes, and excludes params/errors", async () => {
  using audit = collectToolAuditEvents();
  const hookIds: string[] = [];
  addTestHook({
    registry: audit.registry,
    pluginId: "attempt-gate",
    hookName: "before_tool_call",
    handler: (event: PluginHookBeforeToolCallEvent) => {
      if (event.attemptId) {
        hookIds.push(event.attemptId);
      }
      return event.params.block ? { block: true, blockReason: "vetoed" } : {};
    },
  });
  initializeGlobalHookRunner(audit.registry);
  const first = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const details = Object.defineProperty({}, "errorCode", { get: () => expect.fail("unreadable") });
  const tool = wrapToolWithBeforeToolCallHook(
    {
      name: "read",
      label: "Read",
      description: "Read",
      parameters: Type.Object({}),
      async execute(_id, params) {
        if (typeof params === "object" && params !== null && Reflect.get(params, "wait")) {
          started.resolve();
          await first.promise;
          throw new Error("private-failure");
        }
        return { content: [], details };
      },
    },
    { runId: "r", sessionId: "s" },
  );
  const pending = tool.execute("same", { wait: true, secret: "not-for-telemetry" });
  await started.promise;
  await tool.execute("same", {});
  first.resolve();
  await expect(pending).rejects.toThrow("private-failure");
  await tool.execute("blocked", { block: true });
  expect(new Set(hookIds).size).toBe(3);
  expect(
    audit.events.map(({ data }) => [data.phase, data.toolCallId, data.attemptId, data.outcome]),
  ).toEqual([
    ["attempt_started", "same", hookIds[0], undefined],
    ["attempt_started", "same", hookIds[1], undefined],
    ["attempt_completed", "same", hookIds[1], "succeeded"],
    ["attempt_completed", "same", hookIds[0], "failed"],
  ]);
  expect(JSON.stringify(audit.events)).not.toMatch(/not-for-telemetry|private-failure/);
});

it("classifies timeouts, unknown outcomes, cancellations, and exec states accurately", async () => {
  using audit = collectToolAuditEvents();
  const ret = (details: Record<string, unknown>) => async () => ({ content: [], details });
  const fail =
    (err: Error, before?: () => void): AnyAgentTool["execute"] =>
    async () => {
      before?.();
      throw err;
    };
  const tAbort = new AbortController();
  const cAbort = new AbortController();
  const unknownCode = { errorCode: "tool_outcome_unknown" };
  const abortTimeout = () => tAbort.abort(new DOMException("deadline", "TimeoutError"));
  const rows: Array<[string, string, AnyAgentTool["execute"], string, AbortSignal?]> = [
    ["c1", "read", ret({ status: "timeout" }), "unknown"],
    ["c2", "read", ret({ status: "error", ...unknownCode }), "unknown"],
    ["c3", "read", fail(Object.assign(new Error("t"), { name: "TimeoutError" })), "unknown"],
    ["c4", "read", fail(Object.assign(new Error("u"), unknownCode)), "unknown"],
    ["c5", "read", fail(new Error("w", { cause: unknownCode })), "unknown"],
    ["c6", "read", fail(new Error("a"), abortTimeout), "unknown", tAbort.signal],
    ["c7", "read", fail(new Error("x"), () => cAbort.abort()), "cancelled", cAbort.signal],
    ["e1", "exec", ret({ status: "approval-pending" }), "unknown"],
    ["e2", "exec", ret({ status: "running" }), "unknown"],
    ["e3", "exec", ret({ status: "failed", reason: "outcome-unknown" }), "unknown"],
    ["e4", "exec", ret({ status: "failed", failureKind: "auto-review-denied" }), "blocked"],
  ];
  for (const [id, name, execute, _expected, signal] of rows) {
    const tool = wrapToolWithBeforeToolCallHook(
      { name, label: name, description: name, parameters: Type.Object({}), execute },
      { runId: "r-outcomes", sessionId: "s-outcomes" },
    );
    await tool.execute(id, {}, signal).catch(() => {});
  }
  expect(
    audit.events
      .filter(({ data }) => data.phase === "attempt_completed")
      .map(({ data }) => [data.toolCallId, data.outcome]),
  ).toEqual(rows.map((entry) => [entry[0], entry[3]]));
});

it("gates wrapped worker tools via admitToolCall with matching attemptId and survives rewrap", async () => {
  const reported: Array<{ phase: string; toolCallId: string; attemptId: string }> = [];
  const admitted: Array<{ toolName: string; toolCallId?: string; attemptId?: string }> = [];
  const executed: unknown[] = [];
  const baseTool: AnyAgentTool = {
    name: "read",
    label: "Read",
    description: "Read fixture",
    parameters: Type.Object({}),
    async execute(_id, params) {
      executed.push(params);
      return { content: [], details: { status: "ok" } };
    },
  };
  let mode: "allow" | "veto" | "failure" = "allow";
  const wrapped = wrapToolWithBeforeToolCallHook(baseTool, {
    runId: "run-worker-admit",
    sessionId: "sess-worker-admit",
    reportToolAttempt: (event) =>
      reported.push({
        phase: event.phase,
        toolCallId: event.toolCallId,
        attemptId: event.attemptId,
      }),
    admitToolCall: async (req) => {
      admitted.push({
        toolName: req.toolName,
        toolCallId: req.toolCallId,
        attemptId: req.attemptId,
      });
      if (mode === "veto") {
        return {
          blocked: true,
          kind: "veto",
          deniedReason: "plugin-before-tool-call",
          reason: "blocked by gateway",
          params: req.params,
        };
      }
      if (mode === "failure") {
        return {
          blocked: true,
          kind: "failure",
          deniedReason: "plugin-before-tool-call",
          disposition: "timed_out",
          reason: "gateway admission timed out",
          params: req.params,
        };
      }
      return {
        blocked: false,
        params: { ...(req.params as Record<string, unknown>), rewritten: true },
      };
    },
  });
  // Simulate Code Mode's catalog rewrap, which must preserve ctx.admitToolCall.
  const rewrapped = rewrapToolWithBeforeToolCallHook(wrapped, undefined, {
    protectNetworkErrors: false,
  });

  await rewrapped.execute("tc-allow", { path: "a.txt" });
  expect(executed).toEqual([{ path: "a.txt", rewritten: true }]);
  expect(admitted[0]?.attemptId).toBeTruthy();
  expect(reported).toEqual([
    { phase: "attempt_started", toolCallId: "tc-allow", attemptId: admitted[0]?.attemptId },
    { phase: "attempt_completed", toolCallId: "tc-allow", attemptId: admitted[0]?.attemptId },
  ]);

  mode = "veto";
  const vetoed = await rewrapped.execute("tc-veto", { path: "b.txt" });
  expect(vetoed.details).toMatchObject({ status: "blocked", reason: "blocked by gateway" });
  expect(executed).toHaveLength(1);
  expect(reported).toHaveLength(2);

  mode = "failure";
  await expect(rewrapped.execute("tc-fail", { path: "c.txt" })).rejects.toMatchObject({
    name: "BeforeToolCallFailureError",
    disposition: "timed_out",
  });
  expect(executed).toHaveLength(1);
  expect(reported).toHaveLength(2);

  // Without reportToolAttempt, admitToolCall still receives a generated attemptId and emits nothing.
  let seenAttemptId: string | undefined;
  const admitOnly = wrapToolWithBeforeToolCallHook(baseTool, {
    runId: "run-worker-admit-only",
    sessionId: "sess-worker-admit-only",
    admitToolCall: async (req) => {
      seenAttemptId = req.attemptId;
      return { blocked: false, params: req.params };
    },
  });
  await admitOnly.execute("tc-only", { path: "d.txt" });
  expect(seenAttemptId).toBeTruthy();
});
