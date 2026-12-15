import { setImmediate } from "node:timers/promises";
import { expectDefined } from "@openclaw/normalization-core";
import { Value } from "typebox/value";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  AgentActivityItemSchema,
  type AgentActivityItem,
} from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { createChannelProgressDraftCompositor } from "../channels/progress-draft-compositor.js";
import { projectAgentHistoryActivity } from "../infra/agent-activity-events.js";
import { onAgentEvent as subscribeToAgentEvents } from "../infra/agent-events.js";
import { summarizeAgentActivity } from "./agent-activity-presentation.js";
import { createSubscribedCodeModeHarness } from "./code-mode.bridge.lifecycle.test-support.js";
import { applyCodeModeCatalog } from "./code-mode.js";
import {
  pluginToolWithExecute,
  resetCodeModeTestState,
  resultDetails,
  testing,
  waitUntilCompleted,
} from "./code-mode.test-support.js";
import { buildEmbeddedRunPayloads } from "./embedded-agent-runner/run/payloads.js";
import {
  createSubscribedSessionHarness,
  emitAssistantTextDeltaAndEnd,
} from "./embedded-agent-subscribe.e2e-harness.js";
import { countActiveToolExecutions } from "./embedded-agent-subscribe.handlers.tools.start.js";
import {
  createOpenAiResponsesPartial,
  createOpenAiResponsesTextBlock,
} from "./embedded-agent-subscribe.openai-responses.test-helpers.js";
import type { SubscribeEmbeddedAgentSessionParams } from "./embedded-agent-subscribe.types.js";
import { makeAgentAssistantMessage } from "./test-helpers/agent-message-fixtures.js";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";
import {
  createToolSearchTools,
  registerHeadlessToolSearchCatalog,
  TOOL_CALL_RAW_TOOL_NAME,
} from "./tool-search.js";
import { jsonResult } from "./tools/common.js";

type Params = SubscribeEmbeddedAgentSessionParams;
type Recorder = NonNullable<Params["trajectoryRecorder"]>["recordEvent"];
function harness(params: Omit<Params, "session" | "runId"> = {}) {
  const h = createSubscribedSessionHarness({ runId: "tool-ordering", ...params });
  onTestFinished(() => h.subscription.unsubscribe());
  return {
    ...h,
    start(
      toolName: string,
      toolCallId: string,
      args: Record<string, unknown> = {},
      parentToolCallId?: string,
    ) {
      h.emit({ type: "tool_execution_start", toolName, toolCallId, args, parentToolCallId });
    },
    end(toolName: string, toolCallId: string, result: unknown, isError = false) {
      h.emit({ type: "tool_execution_end", toolName, toolCallId, result, isError });
    },
    async finish(text: string) {
      emitAssistantTextDeltaAndEnd({ emit: h.emit, text });
      h.emit({ type: "agent_end", messages: [], willRetry: false });
      await h.subscription.waitForPendingEvents();
    },
  };
}

function deliveryHarness(params: Omit<Params, "session" | "runId"> = {}) {
  const observers = {
    onToolResult: vi.fn<NonNullable<Params["onToolResult"]>>(),
    onPartialReply: vi.fn<NonNullable<Params["onPartialReply"]>>(),
    onBlockReply: vi.fn<NonNullable<Params["onBlockReply"]>>(),
    onAgentEvent: vi.fn<NonNullable<Params["onAgentEvent"]>>(),
  };
  return { ...observers, ...harness({ ...observers, blockReplyBreak: "message_end", ...params }) };
}

describe("tool result ordering", () => {
  it("retires accepted dispatcher wrappers before the provider turn ends", async () => {
    const h = createSubscribedCodeModeHarness({ name: "spawn-progress" });
    const items: AgentActivityItem[] = [];
    const stop = subscribeToAgentEvents((event) => {
      if (
        event.runId === h.runId &&
        event.stream === "item" &&
        Value.Check(AgentActivityItemSchema, event.data)
      ) {
        items.push(event.data);
      }
    });
    const receipt = jsonResult({
      status: "accepted",
      runId: "00000000-0000-4000-8000-000000002633",
      childSessionKey: "agent:main:subagent:00000000-0000-4000-8000-000000002633",
      expectsCompletionMessage: true,
    });
    registerHeadlessToolSearchCatalog({
      catalogRef: h.catalogRef,
      tools: [{ ...createStubTool("sessions_spawn"), execute: async () => receipt }],
    });
    const dispatcher = expectDefined(
      createToolSearchTools(h).find((tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME),
      "dispatcher",
    );
    const args = { id: "sessions_spawn", args: { label: "Verify fixture" } };
    try {
      const result = await h.subscription.runToolLifecycle({
        toolName: dispatcher.name,
        toolCallId: "outer-spawn",
        args,
        execute: async (started) => {
          started();
          return dispatcher.execute("outer-spawn", args);
        },
      });
      expect(result.details).toMatchObject({ tool: { name: "sessions_spawn" }, result: receipt });
      expect(items).toContainEqual(
        expect.objectContaining({
          name: "sessions_spawn",
          phase: "end",
          status: "completed",
          meta: "Verify fixture …2633",
        }),
      );
      expect(items).toContainEqual(
        expect.objectContaining({
          itemId: "tool:outer-spawn",
          phase: "end",
          hideFromChannelProgress: true,
        }),
      );
      expect(h.subscription.getItemLifecycle()).toEqual({
        startedCount: 2,
        completedCount: 2,
        activeCount: 0,
      });
    } finally {
      stop();
      h.dispose();
    }
  });

  it("shows one pending progress row per dispatched call without collapsing identical sibling calls", async () => {
    const deleteCurrent = vi.fn(async () => {});
    const progress = createChannelProgressDraftCompositor({
      preparedItems: true,
      replaceRunningParentItems: true,
      entry: {
        streaming: {
          mode: "progress",
          progress: { toolProgress: true, maxLines: 12, maxLineChars: 160 },
        },
      },
      mode: "progress",
      active: true,
      seed: "discord:channel",
      toolIcons: true,
      update: () => true,
      deleteCurrent,
    });
    const callbackItems: Array<Record<string, unknown>> = [];
    let chain = Promise.resolve();
    const h = createSubscribedCodeModeHarness({
      name: "pending-dispatch-progress",
      onAgentEvent: (event) => {
        if (event.stream !== "item") {
          return;
        }
        const data = event.data as Record<string, unknown>;
        callbackItems.push(data);
        chain = chain.then(async () => {
          await progress.pushItemEvent({
            itemId: typeof data.itemId === "string" ? data.itemId : undefined,
            toolCallId: typeof data.toolCallId === "string" ? data.toolCallId : undefined,
            kind: typeof data.kind === "string" ? data.kind : undefined,
            name: typeof data.name === "string" ? data.name : undefined,
            title: typeof data.title === "string" ? data.title : undefined,
            phase:
              data.phase === "start" || data.phase === "update" || data.phase === "end"
                ? data.phase
                : undefined,
            status: typeof data.status === "string" ? data.status : undefined,
            meta: typeof data.meta === "string" ? data.meta : undefined,
            progressText: typeof data.progressText === "string" ? data.progressText : undefined,
            replacesItemId:
              typeof data.replacesItemId === "string" ? data.replacesItemId : undefined,
            hideFromChannelProgress: data.hideFromChannelProgress === true ? true : undefined,
            suppressChannelProgress: data.suppressChannelProgress === true ? true : undefined,
            commandBearing: data.commandBearing === true ? true : undefined,
          });
        });
      },
    });
    const broadcastItems: AgentActivityItem[] = [];
    const invalid: unknown[] = [];
    const stop = subscribeToAgentEvents((event) => {
      if (event.runId !== h.runId || event.stream !== "item") {
        return;
      }
      if (!Value.Check(AgentActivityItemSchema, event.data)) {
        invalid.push(event.data);
        return;
      }
      broadcastItems.push(event.data);
    });
    const started = [createDeferred<void>(), createDeferred<void>()];
    const release = [createDeferred<void>(), createDeferred<void>()];
    let invocations = 0;
    registerHeadlessToolSearchCatalog({
      catalogRef: h.catalogRef,
      tools: [
        {
          ...createStubTool("web_search"),
          execute: async () => {
            const index = invocations++;
            started[index]?.resolve();
            await release[index]?.promise;
            return jsonResult({ hits: [] });
          },
        },
      ],
    });
    const dispatcher = expectDefined(
      createToolSearchTools(h).find((tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME),
      "dispatcher",
    );
    const args = { id: "web_search", args: { query: "openclaw progress" } };
    const lineIds = () =>
      progress.getSnapshot().lines.map((line) => (typeof line === "string" ? line : line.id));
    try {
      const first = h.subscription.runToolLifecycle({
        toolName: dispatcher.name,
        toolCallId: "outer-search-1",
        args,
        execute: async (onStart) => {
          onStart();
          return dispatcher.execute("outer-search-1", args);
        },
      });
      await started[0]!.promise;
      await chain;
      expect(lineIds()).toHaveLength(1);
      expect(lineIds()[0]).not.toBe("tool:outer-search-1");
      expect(deleteCurrent).not.toHaveBeenCalled();

      const second = h.subscription.runToolLifecycle({
        toolName: dispatcher.name,
        toolCallId: "outer-search-2",
        args,
        execute: async (onStart) => {
          onStart();
          return dispatcher.execute("outer-search-2", args);
        },
      });
      await started[1]!.promise;
      await chain;
      expect(lineIds()).toHaveLength(2);
      expect(new Set(lineIds()).size).toBe(2);
      expect(lineIds()).not.toContain("tool:outer-search-1");
      expect(lineIds()).not.toContain("tool:outer-search-2");
      expect(
        broadcastItems.some(
          (item) =>
            (item.itemId === "tool:outer-search-1" || item.itemId === "tool:outer-search-2") &&
            item.phase === "update" &&
            item.hideFromChannelProgress === true,
        ),
      ).toBe(false);
      expect(callbackItems).toContainEqual(
        expect.objectContaining({
          name: "web_search",
          phase: "start",
          replacesItemId: "tool:outer-search-1",
        }),
      );
      expect(callbackItems).toContainEqual(
        expect.objectContaining({
          name: "web_search",
          phase: "start",
          replacesItemId: "tool:outer-search-2",
        }),
      );

      release[0]!.resolve();
      release[1]!.resolve();
      await Promise.all([first, second]);
      await chain;
      expect(invalid).toEqual([]);
      expect(lineIds()).toHaveLength(2);
      expect(h.subscription.getItemLifecycle()).toEqual({
        startedCount: 4,
        completedCount: 4,
        activeCount: 0,
      });
    } finally {
      release[0]!.resolve();
      release[1]!.resolve();
      progress.cancel();
      stop();
      h.dispose();
    }
  });

  it("routes public dispatched tool progress to the surviving nested row and suppresses duplicate wrapper updates", async () => {
    const rendered: string[] = [];
    const progress = createChannelProgressDraftCompositor({
      preparedItems: true,
      replaceRunningParentItems: true,
      entry: {
        streaming: {
          mode: "progress",
          progress: { toolProgress: true, maxLines: 12, maxLineChars: 160 },
        },
      },
      mode: "progress",
      active: true,
      seed: "discord:web-fetch-progress",
      toolIcons: true,
      shouldStartNow: () => true,
      update: (text) => {
        rendered.push(text);
        return true;
      },
    });
    const callbackItems: Array<Record<string, unknown>> = [];
    let chain = Promise.resolve();
    const h = createSubscribedCodeModeHarness({
      name: "routed-web-fetch-progress",
      onAgentEvent: (event) => {
        if (event.stream !== "item") {
          return;
        }
        const data = event.data as Record<string, unknown>;
        callbackItems.push(data);
        chain = chain.then(async () => {
          await progress.pushItemEvent({
            itemId: typeof data.itemId === "string" ? data.itemId : undefined,
            toolCallId: typeof data.toolCallId === "string" ? data.toolCallId : undefined,
            kind: typeof data.kind === "string" ? data.kind : undefined,
            name: typeof data.name === "string" ? data.name : undefined,
            title: typeof data.title === "string" ? data.title : undefined,
            phase:
              data.phase === "start" || data.phase === "update" || data.phase === "end"
                ? data.phase
                : undefined,
            status: typeof data.status === "string" ? data.status : undefined,
            meta: typeof data.meta === "string" ? data.meta : undefined,
            progressText: typeof data.progressText === "string" ? data.progressText : undefined,
            replacesItemId:
              typeof data.replacesItemId === "string" ? data.replacesItemId : undefined,
            hideFromChannelProgress: data.hideFromChannelProgress === true ? true : undefined,
            suppressChannelProgress: data.suppressChannelProgress === true ? true : undefined,
            commandBearing: data.commandBearing === true ? true : undefined,
          });
        });
      },
    });
    const invalid: unknown[] = [];
    const stop = subscribeToAgentEvents((event) => {
      if (event.runId === h.runId && event.stream === "item") {
        if (!Value.Check(AgentActivityItemSchema, event.data)) {
          invalid.push(event.data);
        }
      }
    });
    const started = createDeferred<void>();
    const release = createDeferred<void>();
    registerHeadlessToolSearchCatalog({
      catalogRef: h.catalogRef,
      tools: [
        {
          ...createStubTool("web_fetch"),
          execute: async (_id, _args, _signal, onUpdate) => {
            started.resolve();
            onUpdate?.({
              content: [],
              details: undefined,
              progress: {
                text: "Fetching page content...",
                visibility: "channel",
                privacy: "public",
                id: "web_fetch:fetching",
              },
            });
            await release.promise;
            return jsonResult({ ok: true });
          },
        },
      ],
    });
    const dispatcher = expectDefined(
      createToolSearchTools(h).find((tool) => tool.name === TOOL_CALL_RAW_TOOL_NAME),
      "dispatcher",
    );
    const args = { id: "web_fetch", args: { url: "https://example.com" } };
    const lineIds = () =>
      progress.getSnapshot().lines.map((line) => (typeof line === "string" ? line : line.id));
    try {
      const pending = h.subscription.runToolLifecycle({
        toolName: dispatcher.name,
        toolCallId: "outer-fetch",
        args,
        execute: async (onStart) => {
          onStart();
          return dispatcher.execute("outer-fetch", args, undefined, (partialResult) =>
            h.emit({
              type: "tool_execution_update",
              toolName: dispatcher.name,
              toolCallId: "outer-fetch",
              partialResult,
            }),
          );
        },
      });
      await started.promise;
      await chain;

      h.emit({
        type: "tool_execution_update",
        toolName: dispatcher.name,
        toolCallId: "outer-fetch",
        partialResult: { content: [], details: { phase: "internal" } },
      });
      await chain;

      expect(lineIds()).toHaveLength(1);
      const survivingId = lineIds()[0];
      expect(survivingId).toBeDefined();
      expect(survivingId).not.toBe("tool:outer-fetch");
      expect(rendered.at(-1)).toContain("Fetching page content...");
      expect(rendered.at(-1)).not.toContain("dispatch_action");
      expect(rendered.at(-1)).not.toContain("Tool Call");

      expect(callbackItems).toContainEqual(
        expect.objectContaining({
          itemId: survivingId,
          name: "web_fetch",
          phase: "start",
          replacesItemId: "tool:outer-fetch",
        }),
      );
      expect(callbackItems).toContainEqual(
        expect.objectContaining({
          itemId: "tool:outer-fetch",
          phase: "update",
          progressText: "Fetching page content...",
        }),
      );
      const publicWrapperUpdate = callbackItems.find(
        (item) =>
          item.itemId === "tool:outer-fetch" && item.phase === "update" && item.progressText,
      );
      expect(publicWrapperUpdate?.hideFromChannelProgress).toBeFalsy();

      release.resolve();
      await pending;
      await chain;
      expect(invalid).toEqual([]);
      expect(lineIds()).toEqual([survivingId]);
    } finally {
      release.resolve();
      progress.cancel();
      stop();
      h.dispose();
    }
  });

  it.each(["discarded", "rejected"] as const)(
    "settles nested lifecycle accounting when terminal presentation is %s",
    async (outcome) => {
      const onAgentEvent = vi.fn<NonNullable<Params["onAgentEvent"]>>();
      const h = harness({ onAgentEvent });
      let lifecycleAtTerminal: ReturnType<typeof h.subscription.getItemLifecycle> | undefined;
      const failure = new Error("terminal acceptance failed");
      const execution = h.subscription.runToolLifecycle({
        toolName: "read",
        toolCallId: "discarded-terminal",
        args: {},
        execute: async (started) => {
          started();
          return jsonResult({ done: true });
        },
        onTerminal: () => {
          lifecycleAtTerminal = h.subscription.getItemLifecycle();
          if (outcome === "rejected") {
            throw failure;
          }
          return false;
        },
      });
      await expect(execution).resolves.toEqual(jsonResult({ done: true }));
      expect(lifecycleAtTerminal).toEqual({ startedCount: 1, completedCount: 1, activeCount: 0 });
      expect(h.subscription.getItemLifecycle()).toEqual(lifecycleAtTerminal);
      expect(
        onAgentEvent.mock.calls.some(
          ([event]) => event.stream === "item" && event.data.phase === "end",
        ),
      ).toBe(outcome === "rejected");
    },
  );

  it("settles subscribed nested dispatch exactly once across repeated exec and wait turns", async () => {
    const blockReplyFlush = createDeferred();
    const onBlockReplyFlush = vi.fn(() => blockReplyFlush.promise);
    const h = createSubscribedCodeModeHarness({ name: "repeated-lifecycle", onBlockReplyFlush });
    const target = pluginToolWithExecute("finish_stage", "Finish one suspended stage", async () => {
      blockReplyFlush.resolve();
      return jsonResult({ finished: true });
    });
    applyCodeModeCatalog({ ...h, tools: [...h.tools, target] });
    const liveItems: AgentActivityItem[] = [];
    const stopEvents = subscribeToAgentEvents((event) => {
      if (
        event.runId === h.runId &&
        event.stream === "item" &&
        Value.Check(AgentActivityItemSchema, event.data)
      ) {
        liveItems.push(event.data);
      }
    });
    try {
      for (let stage = 0; stage < 2; stage += 1) {
        const toolCallId = `code-call-stage-${stage}`;
        const args = { code: 'await yield_control("pause"); return await finish_stage({});' };
        h.sessionManager.appendMessage(
          makeAgentAssistantMessage({
            content: [{ type: "toolCall", id: toolCallId, name: "exec", arguments: args }],
            stopReason: "toolUse",
          }),
        );
        const result = await h.subscription.runToolLifecycle({
          toolName: "exec",
          toolCallId,
          args,
          execute: async (started) => {
            started();
            return expectDefined(h.tools[0], "Code Mode exec test invariant").execute(
              toolCallId,
              args,
            );
          },
        });
        h.sessionManager.appendMessage({
          role: "toolResult",
          toolCallId,
          toolName: "exec",
          isError: false,
          content: result.content,
          details: result.details,
          timestamp: 0,
        });
        const suspended = resultDetails(result);
        expect(suspended).toMatchObject({ status: "waiting", reason: "yield" });
        const completed = await waitUntilCompleted({
          details: suspended,
          waitTool: expectDefined(h.tools[1], "Code Mode wait test invariant"),
        });
        expect(completed).toMatchObject({ status: "completed", value: { finished: true } });
        expect(countActiveToolExecutions(h.runId)).toBe(0);
      }
      expect(target.execute).toHaveBeenCalledTimes(2);
      expect(onBlockReplyFlush).not.toHaveBeenCalled();
      expect(h.subscription.getItemLifecycle()).toMatchObject({
        startedCount: 4,
        completedCount: 4,
        activeCount: 0,
      });
      expect(summarizeAgentActivity(liveItems).total).toBe(2);
      emitAssistantTextDeltaAndEnd({ emit: h.emit, text: "Both stages finished." });
      h.emit({ type: "agent_end", messages: [], willRetry: false });
      await h.subscription.waitForPendingEvents();
      const retractions = liveItems.filter(
        (item) => item.hideFromChannelProgress && /^tool:code-call-stage-\d$/.test(item.itemId),
      );
      expect(retractions.map((item) => item.itemId)).toEqual([
        "tool:code-call-stage-0",
        "tool:code-call-stage-1",
      ]);
      expect(summarizeAgentActivity(liveItems).total).toBe(2);
      expect(h.subscription.getItemLifecycle()).toEqual({
        startedCount: 4,
        completedCount: 4,
        activeCount: 0,
      });
      const history = projectAgentHistoryActivity(
        h.sessionManager
          .getEntries()
          .flatMap((entry) =>
            entry.type === "message" ? [{ messageId: entry.id, message: entry.message }] : [],
          ),
      );
      expect(summarizeAgentActivity(history.flatMap((entry) => entry.items))).toEqual(
        summarizeAgentActivity(liveItems),
      );
      expect(testing.activeRuns.size).toBe(0);
    } finally {
      stopEvents();
      blockReplyFlush.resolve();
      try {
        h.dispose();
      } finally {
        await resetCodeModeTestState();
      }
    }
  });

  it.each(["execution-failed", "overlapping", "reused-active", "routine-child", "active-child"])(
    "preserves the %s wrapper outcome",
    async (outcome) => {
      const onAgentEvent = vi.fn<NonNullable<Params["onAgentEvent"]>>();
      const h = harness({ onAgentEvent });
      const routine = outcome === "routine-child";
      const active = outcome === "active-child";
      h.start("exec", "outer");
      if (outcome === "overlapping") {
        h.start("exec", "outer");
      }
      if (routine) {
        h.start("progress_card", "child", { plan: [] }, "outer");
        h.end("progress_card", "child", { content: [{ type: "text", text: "Updated" }] });
      } else {
        h.start("read", "child", { path: "missing.txt" }, "outer");
        if (!active) {
          h.end("read", "child", { content: [{ type: "text", text: "Missing file" }] }, true);
        }
      }
      h.end("exec", "outer", {
        content: [{ type: "text", text: "Finished" }],
        ...(outcome === "execution-failed" ? { details: { status: "failed" } } : {}),
      });
      if (outcome === "reused-active") {
        h.start("exec", "outer");
      }
      await h.subscription.waitForPendingEvents();
      const counters = h.subscription.getItemLifecycle();
      await h.finish("Observed the child outcome.");
      const events = onAgentEvent.mock.calls.map(([event]) => event);
      const outer = events.findLast(
        (event) => event.stream === "item" && event.data.toolCallId === "outer",
      );
      expect(outer?.data.hideFromChannelProgress === true).toBe(false);
      if (outcome === "execution-failed") {
        expect(outer?.data.status).toBe("failed");
      }
      expect(
        events.findLast((event) => event.stream === "item" && event.data.toolCallId === "child")
          ?.data,
      ).toMatchObject(
        routine
          ? { status: "completed", hideFromChannelProgress: true }
          : { status: active ? "running" : "failed" },
      );
      expect(h.subscription.getItemLifecycle()).toEqual(counters);
    },
  );

  it("finishes a nested tool without revisiting unrelated completed activities", async () => {
    const h = harness();
    h.start("read", "unrelated", { path: "fixture.txt" });
    h.end("read", "unrelated", jsonResult({ done: true }));
    await h.subscription.waitForPendingEvents();
    const unrelated = h.subscription.toolMetas[0]!;
    const activity = unrelated.activity;
    let reads = 0;
    Object.defineProperty(unrelated, "activity", {
      configurable: true,
      get: () => {
        reads += 1;
        return activity;
      },
    });
    h.start("exec", "outer");
    for (let index = 0; index < 100; index += 1) {
      h.start("read", `child-${index}`, { path: "fixture.txt" }, "outer");
      h.end("read", `child-${index}`, jsonResult({ done: true }));
    }
    h.end("exec", "outer", jsonResult({ done: true }));
    await h.subscription.waitForPendingEvents();
    expect(reads).toBe(0);
  });

  it.each(["completed", "failed", "cancelled", "routine", "parallel"])(
    "preserves nested presentation snapshots for %s tools",
    async (outcome) => {
      const events: AgentActivityItem[] = [];
      const h = harness({
        onAgentEvent: (event) => {
          if (event.stream === "item" && Value.Check(AgentActivityItemSchema, event.data)) {
            events.push(event.data);
          }
        },
      });
      const name = outcome === "routine" ? "progress_card" : "read";
      h.start("exec", "outer");
      h.start("exec", "inner", {}, "outer");
      if (outcome !== "cancelled") {
        h.start(name, "leaf", { path: "fixture.txt" }, "inner");
      }
      if (outcome === "parallel") {
        h.start("read", "sibling", { path: "fixture.txt" }, "inner");
      }
      h.end("exec", "outer", jsonResult({ done: true }));
      h.end("exec", "inner", jsonResult({ done: true }));
      await h.subscription.waitForPendingEvents();
      const before = events.map((event) => ({ ...event }));
      if (outcome === "cancelled") {
        await expect(
          h.subscription.runToolLifecycle({
            toolName: name,
            toolCallId: "leaf",
            parentToolCallId: "inner",
            args: { path: "fixture.txt" },
            execute: async (started) => {
              started();
              throw new DOMException("Cancelled", "AbortError");
            },
          }),
        ).rejects.toThrow("Cancelled");
      } else {
        h.end(name, "leaf", jsonResult({ done: true }), outcome === "failed");
      }
      if (outcome === "parallel") {
        h.end("read", "sibling", jsonResult({ done: true }));
      }
      await h.subscription.waitForPendingEvents();
      expect(events.slice(0, before.length)).toEqual(before);
      const latest = new Map(events.map((event) => [event.toolCallId, event]));
      expect(
        [...latest].map(([id, item]) => [id, item.status, Boolean(item.hideFromChannelProgress)]),
      ).toEqual([
        ["outer", "completed", true],
        ["inner", "completed", outcome !== "routine"],
        [
          "leaf",
          outcome === "failed" || outcome === "cancelled" ? "failed" : "completed",
          outcome === "routine",
        ],
        ...(outcome === "parallel" ? [["sibling", "completed", false]] : []),
      ]);
      const retractions = events.filter(
        (item) => item.hideFromChannelProgress && item.name === "exec",
      );
      expect(retractions.map((item) => item.toolCallId)).toEqual(
        outcome === "routine" ? ["outer"] : ["outer", "inner"],
      );
    },
  );

  it("captures faithful trajectory pairs while tool-start delivery remains blocked", async () => {
    const entered = createDeferred();
    const pending = createDeferred();
    const onBlockReplyFlush = vi.fn(() => {
      entered.resolve();
      return pending.promise;
    });
    const recordEvent = vi.fn<Recorder>();
    const h = harness({
      trajectoryRecorder: { recordEvent, flush: async () => {} },
      onBlockReplyFlush,
    });
    const apiKey = "sk-1234567890abcdefXYZ";
    try {
      h.start("exec", "first-call", { command: "printf fixture", apiKey });
      expect(recordEvent).toHaveBeenCalledExactlyOnceWith("tool.call", {
        toolCallId: "first-call",
        name: "exec",
        args: { command: "printf fixture", apiKey },
      });
      await entered.promise;
      h.end("exec", "first-call", {
        content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
        details: { status: "completed", aggregated: "x".repeat(9_000) },
      });
      h.start("read", "second-call", { path: "/tmp/missing-trajectory-fixture" });
      h.end("read", "second-call", {
        details: { status: "error", error: "Fixture does not exist" },
      });
      expect(onBlockReplyFlush).toHaveBeenCalledOnce();
      expect(recordEvent.mock.calls).toEqual([
        ["tool.call", expect.objectContaining({ toolCallId: "first-call", name: "exec" })],
        [
          "tool.result",
          {
            toolCallId: "first-call",
            name: "exec",
            success: true,
            result: {
              content: [{ type: "image", mimeType: "image/png", bytes: 5, omitted: true }],
              details: {
                status: "completed",
                aggregated: `${"x".repeat(8_000)}\n...(live output truncated)...`,
              },
            },
          },
        ],
        [
          "tool.call",
          {
            toolCallId: "second-call",
            name: "read",
            args: { path: "/tmp/missing-trajectory-fixture" },
          },
        ],
        [
          "tool.result",
          {
            toolCallId: "second-call",
            name: "read",
            success: false,
            result: { details: { status: "error", error: "Fixture does not exist" } },
          },
        ],
      ]);
      pending.resolve();
      await h.subscription.waitForPendingEvents();
      expect(recordEvent).toHaveBeenCalledTimes(4);
    } finally {
      pending.resolve();
      await h.subscription.waitForPendingEvents();
    }
  });

  it("preserves nested failure and capture order when the recorder also throws", async () => {
    const order: string[] = [];
    const recordEvent = vi.fn<Recorder>((type) => {
      order.push(type);
      throw new Error("Trajectory storage failed");
    });
    const onAgentEvent = vi.fn<NonNullable<Params["onAgentEvent"]>>();
    const h = harness({
      trajectoryRecorder: { recordEvent, flush: async () => {} },
      onAgentEvent,
    });
    const toolError = new Error("Nested fixture failed");
    const execution = h.subscription.runToolLifecycle({
      toolName: "read",
      toolCallId: "nested-call",
      args: { path: "/tmp/nested-trajectory-fixture", parentToolCallId: "argument-value" },
      execute: async (started) => {
        started();
        order.push("execute");
        h.emit({
          type: "tool_execution_update",
          toolName: "read",
          toolCallId: "nested-call",
          args: {},
          partialResult: { content: [{ type: "text", text: "Reading fixture" }] },
        });
        await h.subscription.waitForPendingEvents();
        throw toolError;
      },
    });
    await expect(execution).rejects.toBe(toolError);
    expect(order).toEqual(["tool.call", "execute", "tool.result"]);
    expect(
      onAgentEvent.mock.calls
        .map(([event]) => event)
        .filter((event) => event.stream === "tool")
        .map(({ data }) => ({
          phase: data.phase,
          toolCallId: data.toolCallId,
          parentToolCallId: data.parentToolCallId,
        })),
    ).toEqual(
      ["start", "update", "result"].map((phase) => ({
        phase,
        toolCallId: "nested-call",
        parentToolCallId: undefined,
      })),
    );
    expect(recordEvent.mock.calls).toEqual([
      [
        "tool.call",
        {
          toolCallId: "nested-call",
          name: "read",
          args: { path: "/tmp/nested-trajectory-fixture", parentToolCallId: "argument-value" },
        },
      ],
      [
        "tool.result",
        expect.objectContaining({ toolCallId: "nested-call", name: "read", success: false }),
      ],
    ]);
  });

  it.each([
    { delivery: "resolve", flush: false },
    { delivery: "reject", flush: true },
  ] as const)(
    "preserves recovery behind an unavailable notice ($delivery, block flush: $flush)",
    async ({ delivery, flush }) => {
      const entered = createDeferred();
      const notice = createDeferred();
      const order: string[] = [];
      const answer = "I recovered the answer using another tool.";
      const onBlockReplyFlush = vi.fn(async () => {});
      const h = deliveryHarness({
        onBlockReplyFlush: flush ? onBlockReplyFlush : undefined,
        onAssistantMessageStart: () => {
          order.push("assistant start");
        },
      });
      const { onToolResult, onPartialReply, onBlockReply, onAgentEvent } = h;
      onToolResult.mockImplementation(async () => {
        order.push("notice entered");
        entered.resolve();
        try {
          await notice.promise;
        } finally {
          order.push("notice settled");
        }
      });
      onPartialReply.mockImplementation(() => {
        order.push("partial");
      });
      onBlockReply.mockImplementation(() => {
        order.push("block");
      });
      onAgentEvent.mockImplementation(({ stream, data }) => {
        if (stream === "lifecycle" && data.phase === "end") {
          order.push("terminal");
        }
      });
      try {
        h.start("exec", "notice");
        h.end("exec", "notice", {
          details: { status: "approval-unavailable", reason: "no-approval-route" },
        });
        await entered.promise;
        expect(onToolResult).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            channelData: { execApprovalUnavailable: { reason: "no-approval-route" } },
          }),
        );
        onBlockReplyFlush.mockClear();
        h.emit({ type: "message_start", message: { role: "assistant", content: [] } });
        emitAssistantTextDeltaAndEnd({ emit: h.emit, text: answer });
        expect(h.subscription.getCurrentAttemptAssistant()).toMatchObject({
          role: "assistant",
          content: [{ type: "text", text: answer }],
        });
        h.emit({ type: "agent_end", messages: [], willRetry: false });
        const drain = h.subscription.waitForPendingEvents().then(() => {
          order.push("drained");
        });
        await setImmediate();
        expect([...order]).toEqual(["notice entered"]);
        expect(h.subscription.assistantTexts).toEqual([]);
        expect(onAgentEvent.mock.calls.filter(([event]) => event.stream === "assistant")).toEqual(
          [],
        );
        expect(onBlockReplyFlush).not.toHaveBeenCalled();
        expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(false);
        if (delivery === "reject") {
          notice.reject(new Error("notice transport failed"));
        } else {
          notice.resolve();
        }
        await drain;
        expect(order).toEqual([
          "notice entered",
          "notice settled",
          "assistant start",
          "partial",
          "block",
          "terminal",
          "drained",
        ]);
        expect(onPartialReply).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ text: answer, delta: answer }),
        );
        expect(onBlockReply).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ text: answer }),
          { assistantMessageIndex: 1 },
        );
        expect(onBlockReplyFlush.mock.calls).toEqual(
          flush ? [[{ reason: "message_end" }], [{ reason: "terminal" }]] : [],
        );
        expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(false);
        expect(h.subscription.getLastToolError()).toEqual(
          delivery === "reject"
            ? expect.objectContaining({
                error: "Approval prompt delivery failed: notice transport failed",
              })
            : undefined,
        );
        expect(
          buildEmbeddedRunPayloads({
            assistantTexts: h.subscription.assistantTexts,
            lastAssistant: h.subscription.getCurrentAttemptAssistant(),
            lastToolError: h.subscription.getLastToolError(),
            sessionKey: "agent:main:ordering",
            didSendDeterministicApprovalPrompt: h.subscription.didSendDeterministicApprovalPrompt(),
          }),
        ).toEqual([expect.objectContaining({ text: answer })]);
      } finally {
        notice.resolve();
        await h.subscription.waitForPendingEvents();
      }
    },
  );

  it("suppresses live and terminal-only assistant blocks after an approval prompt", async () => {
    const h = deliveryHarness();
    const { onToolResult, onBlockReply, onPartialReply, onAgentEvent } = h;
    const approvalId = "12345678-1234-1234-1234-123456789012";
    const first = createOpenAiResponsesPartial({
      text: "Approval is needed.",
      id: "approval-first",
      signaturePhase: "final_answer",
    });
    const final = {
      ...first,
      content: [
        ...first.content,
        createOpenAiResponsesTextBlock({
          text: "Please approve the command.",
          id: "approval-second",
          phase: "final_answer",
        }),
      ],
    };
    h.start("exec", "approval");
    h.end("exec", "approval", {
      details: {
        status: "approval-pending",
        approvalId,
        approvalSlug: "12345678",
        host: "gateway",
        command: "echo pending",
        expiresAtMs: Date.now() + 60_000,
      },
    });
    await h.subscription.waitForPendingEvents();
    expect(onToolResult).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        channelData: expect.objectContaining({
          execApproval: expect.objectContaining({ approvalId }),
        }),
      }),
    );
    expect(h.subscription.didSendDeterministicApprovalPrompt()).toBe(true);
    h.emit({ type: "message_start", message: first });
    h.emit({
      type: "message_update",
      message: first,
      assistantMessageEvent: {
        type: "text_delta",
        contentIndex: 0,
        delta: "Approval is needed.",
        partial: first,
      },
    });
    await h.subscription.waitForPendingEvents();
    expect(onBlockReply).not.toHaveBeenCalled();
    h.emit({ type: "message_end", message: final });
    h.emit({ type: "agent_end", messages: [final] });
    await h.subscription.waitForPendingEvents();
    expect(onBlockReply).not.toHaveBeenCalled();
    expect(onPartialReply).not.toHaveBeenCalled();
    expect(onAgentEvent.mock.calls.filter(([event]) => event.stream === "assistant")).toEqual([]);
  });
});
