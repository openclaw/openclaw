import { Type } from "typebox";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import { withPluginRuntimeRegistryScope } from "../../../plugins/runtime/gateway-request-scope.js";
import { readNestedToolActivity } from "../../../sessions/nested-tool-activity.js";
import { createSubscribedSessionHarness } from "../../embedded-agent-subscribe.e2e-harness.js";
import type { AgentToolResult } from "../../runtime/index.js";
import { SessionManager } from "../../sessions/index.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { markToolExecutionRefused } from "../../tool-effect-receipt.js";
import { ToolSearchRuntime } from "../../tool-search-runtime.js";
import {
  clearToolSearchCatalog,
  createToolSearchCatalogRef,
  registerHeadlessToolSearchCatalog,
  resolveToolSearchConfig,
  type ToolSearchCatalogToolExecutor,
} from "../../tool-search.js";
import type { AnyAgentTool } from "../../tools/common.js";
import { readAttemptNestedToolActivity } from "./attempt-nested-tool-activity.js";
import { createSubscribedToolSearchExecutor } from "./attempt-tool-search-executor.js";

afterEach(() => vi.restoreAllMocks());

it.each(["accepted", "rejected", "superseded"] as const)(
  "retains effect evidence and returns the real result for %s activity",
  async (outcome) => {
    const manager = SessionManager.inMemory();
    const append = manager.appendMessageAsync.bind(manager);
    const reachedAppend = Promise.withResolvers<void>();
    const releaseAppend = Promise.withResolvers<void>();
    const persistenceError = new Error("activity persistence failed");
    const rejected = outcome === "rejected";
    vi.spyOn(manager, "appendMessageAsync").mockImplementation(async (...args) => {
      reachedAppend.resolve();
      await releaseAppend.promise;
      if (rejected) {
        throw persistenceError;
      }
      return append(...args);
    });
    const terminalEvents: string[] = [];
    const committed = () =>
      manager
        .getEntries()
        .some(
          (entry) => entry.type === "message" && Boolean(readNestedToolActivity(entry.message)),
        );
    const { subscription } = createSubscribedSessionHarness({
      runId: "nested-commit-" + outcome,
      onAgentEvent: (event) => {
        if (
          (event.stream === "tool" && event.data.phase === "result") ||
          (event.stream === "item" && event.data.phase === "end")
        ) {
          terminalEvents.push(`${event.stream}:${committed()}`);
        }
      },
    });
    const execute = vi.fn(async () => ({
      content: [{ type: "text" as const, text: "Wrote synthetic result" }],
      details: {},
    }));
    const tool: AnyAgentTool = {
      ...createStubTool("write"),
      parameters: Type.Object({ path: Type.String(), content: Type.String() }),
      execute,
    };
    let current = true;
    const nestedToolActivityState = { scopeId: "scope", successfulToolNames: new Set<string>() };
    const executor = createSubscribedToolSearchExecutor({
      attempt: { runId: "nested-commit-" + outcome, sessionKey: "key" },
      runSignal: new AbortController().signal,
      sessionManager: manager,
      subscription,
      isCurrent: () => current,
      isReplaySafeTool: () => false,
      nestedToolActivityState,
    });
    try {
      const completion = executor({
        tool,
        toolName: "write",
        toolId: "openclaw:core:write",
        source: "openclaw",
        sourceName: "core",
        toolCallId: "nested-write",
        parentToolCallId: "outer-code-mode",
        input: { path: "synthetic.txt", content: "result" },
        acceptResultBeforeProjection: async (result) => result,
      });
      const settled = completion.then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      );
      await reachedAppend.promise;
      expect(subscription.getReplayState()).toMatchObject({
        replayInvalid: true,
        hadPotentialSideEffects: true,
      });
      expect(subscription.toolMetas).toMatchObject([
        { toolCallId: "nested-write", parentToolCallId: "outer-code-mode", isError: false },
      ]);
      expect(terminalEvents).toEqual([]);
      if (outcome === "superseded") {
        current = false;
      }
      releaseAppend.resolve();
      // A failed activity row is a recording failure: the tool's result stands.
      expect(await settled).toHaveProperty("result");
      expect(subscription.getReplayState().replayInvalid).toBe(true);
      expect(terminalEvents).toEqual(
        outcome === "accepted"
          ? ["item:true", "tool:true"]
          : rejected
            ? ["item:false", "tool:false"]
            : [],
      );
      expect(await readAttemptNestedToolActivity(manager, nestedToolActivityState)).toMatchObject(
        rejected ? [] : [{ details: { toolCallId: "nested-write", toolName: "write" } }],
      );
      expect([...nestedToolActivityState.successfulToolNames]).toEqual(rejected ? [] : ["write"]);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      releaseAppend.resolve();
      subscription.unsubscribe();
    }
  },
);

it("reads back nested activity that a hidden coordination turn stored without display", async () => {
  const manager = SessionManager.inMemory();
  const append = manager.appendMessageAsync.bind(manager);
  // Child coordination turns persist every run row with display:false.
  vi.spyOn(manager, "appendMessageAsync").mockImplementation(async (message, ...rest) =>
    append({ ...message, display: false } as typeof message, ...rest),
  );
  const { subscription } = createSubscribedSessionHarness({ runId: "hidden-run" });
  const nestedToolActivityState = { scopeId: "scope", successfulToolNames: new Set<string>() };
  const executor = createSubscribedToolSearchExecutor({
    attempt: { runId: "hidden-run", sessionKey: "key" },
    runSignal: new AbortController().signal,
    sessionManager: manager,
    subscription,
    isCurrent: () => true,
    isReplaySafeTool: () => false,
    nestedToolActivityState,
  });
  try {
    await executor({
      tool: {
        ...createStubTool("sessions_send"),
        execute: async () => ({ content: [{ type: "text" as const, text: "sent" }], details: {} }),
      },
      toolName: "sessions_send",
      toolId: "openclaw:core:sessions_send",
      source: "openclaw",
      sourceName: "core",
      toolCallId: "nested-send",
      input: { sessionKey: "agent:main:child", message: "ACK" },
      acceptResultBeforeProjection: async (result) => result,
    });
    expect(await readAttemptNestedToolActivity(manager, nestedToolActivityState)).toMatchObject([
      { details: { toolCallId: "nested-send", toolName: "sessions_send" } },
    ]);
  } finally {
    subscription.unsubscribe();
  }
});

// Some OpenAI-compatible gateways encode thought signatures into the tool-call id (3-8k chars).
const LONG_PROVIDER_CALL_ID = `call_${"x".repeat(4_000)}`;

it("returns a nested tool's real result when the provider's parent call id is long", async () => {
  const manager = SessionManager.inMemory();
  const { subscription } = createSubscribedSessionHarness({ runId: "long-parent-run" });
  const nestedToolActivityState = { scopeId: "scope", successfulToolNames: new Set<string>() };
  const execute = vi.fn(async () => ({
    content: [{ type: "text" as const, text: "sent" }],
    details: {},
  }));
  const executor = createSubscribedToolSearchExecutor({
    attempt: { runId: "long-parent-run", sessionKey: "key" },
    runSignal: new AbortController().signal,
    sessionManager: manager,
    subscription,
    isCurrent: () => true,
    isReplaySafeTool: () => false,
    nestedToolActivityState,
  });
  try {
    const result = await executor({
      tool: { ...createStubTool("sessions_send"), execute },
      toolName: "sessions_send",
      toolId: "openclaw:core:sessions_send",
      source: "openclaw",
      sourceName: "core",
      toolCallId: "nested-send",
      parentToolCallId: LONG_PROVIDER_CALL_ID,
      input: { sessionKey: "agent:main:child", message: "ACK" },
      acceptResultBeforeProjection: async (accepted) => accepted,
    });
    expect(result).toMatchObject({ content: [{ type: "text", text: "sent" }] });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(await readAttemptNestedToolActivity(manager, nestedToolActivityState)).toMatchObject([
      { details: { toolCallId: "nested-send", parentToolCallId: LONG_PROVIDER_CALL_ID } },
    ]);
  } finally {
    subscription.unsubscribe();
  }
});

it("reads back a stored nested activity whose parent call id is long", () => {
  const stored = {
    role: "custom",
    customType: "openclaw.nested-tool.v1",
    display: true,
    excludeFromContext: true,
    content: "",
    details: {
      runId: "run",
      scopeId: "scope",
      afterEntryId: null,
      startOrder: 0,
      parentToolCallId: LONG_PROVIDER_CALL_ID,
      toolCallId: "nested-send",
      toolName: "sessions_send",
      input: {},
      result: { content: [{ type: "text", text: "sent" }] },
      isError: false,
      startedAt: 1,
      timestamp: 2,
    },
    timestamp: 1,
  };
  expect(readNestedToolActivity(stored)?.details.parentToolCallId).toBe(LONG_PROVIDER_CALL_ID);
});

function createReadRuntime(
  tools: AnyAgentTool[],
  wrap: (native: ToolSearchCatalogToolExecutor) => ToolSearchCatalogToolExecutor = (native) =>
    native,
) {
  const runId = "read-evidence";
  const { subscription } = createSubscribedSessionHarness({ runId });
  const catalogRef = createToolSearchCatalogRef();
  onTestFinished(() => {
    subscription.unsubscribe();
    clearToolSearchCatalog({ catalogRef });
  });
  registerHeadlessToolSearchCatalog({ catalogRef, tools });
  const native = createSubscribedToolSearchExecutor({
    attempt: { runId },
    runSignal: new AbortController().signal,
    sessionManager: SessionManager.inMemory(),
    subscription,
    isCurrent: () => true,
    isReplaySafeTool: () => false,
    nestedToolActivityState: { scopeId: "reads", successfulToolNames: new Set() },
  });
  return new ToolSearchRuntime(
    { catalogRef, executeTool: wrap(native) },
    resolveToolSearchConfig(),
  );
}

it("counts only the invocation and result accepted by the subscribed executor", async () => {
  const result = { content: [], details: { state: "read_completed" } };
  const read = { ...createStubTool("read"), execute: async () => result };
  let route: "custom" | "copy-call" | "copy-result" | "native" = "custom";
  const runtime = createReadRuntime([read, createStubTool("write")], (native) => async (call) => {
    if (route === "custom") {
      expect(call).not.toHaveProperty("onReadCompleted");
      return await call.acceptResultBeforeProjection(result);
    }
    const accepted = await native(route === "copy-call" ? { ...call } : call);
    return route === "copy-result" ? { ...accepted } : accepted;
  });
  await runtime.call("write");
  await runtime.call("read");
  for (route of ["copy-call", "copy-result", "native"] as const) {
    await runtime.call("read");
    expect(runtime.completedReadCalls, route).toBe(route === "native" ? 1 : 0);
  }
});

it("rejects unsuccessful or unfinished reads on either side of result middleware", async () => {
  const ok = { content: [], details: { status: "ok" } };
  let raw: AgentToolResult<unknown> = ok;
  let presented: AgentToolResult<unknown> = ok;
  const registry = createEmptyPluginRegistry();
  const handler = () => ({ result: presented });
  registry.agentToolResultMiddlewares.push({
    pluginId: "read-display",
    source: "test",
    runtimes: ["openclaw"],
    handler,
    rawHandler: handler,
  });
  const runtime = createReadRuntime([{ ...createStubTool("read"), execute: async () => raw }]);
  await withPluginRuntimeRegistryScope(registry, async () => {
    for (const excluded of [
      { ...ok, isError: true },
      { ...ok, details: { status: "error" } },
      { ...ok, details: { async: true, status: "started" } },
      { ...ok, details: { status: "unknown" } },
      markToolExecutionRefused({ ...ok }, { kind: "gated", reason: "unavailable" }),
    ]) {
      raw = excluded;
      presented = ok;
      await runtime.call("read");
      raw = ok;
      presented = excluded;
      await runtime.call("read");
      expect(runtime.completedReadCalls).toBe(0);
    }
    raw = ok;
    presented = ok;
    await runtime.call("read");
    expect(runtime.completedReadCalls).toBe(1);
  });
});
