import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { clearAgentHarnesses, registerAgentHarness } from "../../agents/harness/registry.js";
import type { GetReplyOptions } from "../types.js";
import * as fixture from "./dispatch-from-config.shared.test-harness.js";
import * as dispatch from "./dispatch-from-config.test-support.js";
import { buildTestCtx } from "./test-ctx.js";

beforeAll(dispatch.globalBeforeAll0);
beforeEach(() => {
  dispatch.describe0BeforeEach0();
  dispatch.setNoAbort();
});
afterEach(() => {
  clearAgentHarnesses();
});
function registerGroupingHarness(groupedToolProgress: boolean) {
  registerAgentHarness({
    id: "codex",
    label: "Codex",
    deliveryDefaults: { visibleReplies: "message_tool", groupedToolProgress },
    supports: () => ({ supported: true, priority: 100 }),
    runAttempt: vi.fn(async () => ({}) as never),
  });
}
const preamble = (itemId: string, progressText: string, phase?: "update" | "end") => ({
  kind: "preamble",
  itemId,
  progressText,
  ...(phase ? { phase } : {}),
});

it.each(["message_tool_only", "automatic"] as const)(
  "uses plain commentary only for explicit grouped replies (%s)",
  async (sourceReplyDeliveryMode) => {
    registerGroupingHarness(true);
    fixture.sessionStoreMocks.currentEntry = { verboseLevel: "on", agentHarnessId: "codex" };
    const dispatcher = fixture.createDispatcher();
    const visible: string[] = [];
    dispatcher.appendBeforeDeliver?.((payload, info) => {
      if (info.kind === "tool" && payload.text) {
        visible.push(payload.text);
      }
      return payload;
    });
    const previews: string[] = [];
    await dispatch.dispatchReplyFromConfig({
      ctx: buildTestCtx({
        Provider: "matrix",
        Surface: "matrix",
        SessionKey: "agent:main:matrix:direct:U1",
      }),
      cfg: fixture.emptyConfig,
      dispatcher,
      replyOptions: {
        groupedToolProgress: true,
        sourceReplyDeliveryMode,
        allowProgressCallbacksWhenSourceDeliverySuppressed: true,
        onItemEvent: (item) => {
          if (!item.suppressChannelProgress && item.progressText) {
            previews.push(item.progressText);
          }
        },
      },
      replyResolver: async (_ctx, options) => {
        await options?.onItemEvent?.(preamble("first", "Checking the status.", "end"));
        await options?.onItemEvent?.({
          ...preamble("draft", "Draft only.", "end"),
          suppressDurableProgress: true,
        });
        await options?.onItemEvent?.(preamble("second", "💬 An intentional icon.", "end"));
        return { text: "Done." };
      },
    });
    const prefix = sourceReplyDeliveryMode === "message_tool_only" ? "" : "💬 ";
    expect(visible).toEqual([prefix + "Checking the status.", prefix + "💬 An intentional icon."]);
    expect(previews).toEqual(
      sourceReplyDeliveryMode === "message_tool_only"
        ? ["Draft only."]
        : ["Checking the status.", "Draft only.", "💬 An intentional icon."],
    );
  },
);

it("drains overlapping preambles before admitting the explicit final", async () => {
  registerGroupingHarness(true);
  fixture.sessionStoreMocks.currentEntry = { verboseLevel: "on", agentHarnessId: "codex" };
  const dispatcher = fixture.createDispatcher();
  const order: string[] = [];
  dispatcher.appendBeforeDeliver?.((payload, info) => {
    if (info.kind === "tool" && payload.text) {
      order.push(payload.text);
    }
    return payload;
  });
  await dispatch.dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: "matrix",
      Surface: "matrix",
      SessionKey: "agent:main:matrix:direct:U1",
    }),
    cfg: fixture.emptyConfig,
    dispatcher,
    replyOptions: {
      groupedToolProgress: true,
      sourceReplyDeliveryMode: "message_tool_only",
      acquireSourceReplySendSlot: async () => {
        order.push("Final");
        return () => {};
      },
    },
    replyResolver: async (_ctx, options) => {
      await options?.onItemEvent?.(preamble("first", "First.", "end"));
      const second = options?.onItemEvent?.(preamble("second", "Second.", "end"));
      const release = await options?.acquireSourceReplySendSlot?.();
      release?.(true);
      await second;
      return { text: "Private." };
    },
  });
  expect(order).toEqual(["First.", "Second.", "Final"]);
});

it.each(["message_tool_only", "automatic"] as const)(
  "keeps the channel commentary prefix when the selected runtime has no grouped progress (%s)",
  async (sourceReplyDeliveryMode) => {
    registerGroupingHarness(false);
    fixture.sessionStoreMocks.currentEntry = { verboseLevel: "on", agentHarnessId: "codex" };
    const dispatcher = fixture.createDispatcher();
    const visible: string[] = [];
    dispatcher.appendBeforeDeliver?.((payload, info) => {
      if (info.kind === "tool" && payload.text) {
        visible.push(payload.text);
      }
      return payload;
    });
    let seenGrouped: boolean | undefined;
    await dispatch.dispatchReplyFromConfig({
      ctx: buildTestCtx({
        Provider: "matrix",
        Surface: "matrix",
        SessionKey: "agent:main:matrix:direct:U1",
      }),
      cfg: fixture.emptyConfig,
      dispatcher,
      replyOptions: { groupedToolProgress: true, sourceReplyDeliveryMode },
      replyResolver: async (_ctx, options) => {
        seenGrouped = options?.groupedToolProgress;
        await options?.onItemEvent?.(preamble("first", "Checking the status.", "end"));
        return { text: "Done." };
      },
    });
    expect(seenGrouped).toBe(false);
    expect(visible).toEqual(["💬 Checking the status."]);
  },
);

it.each([
  { surface: "webchat", verbose: "off" },
  { surface: "telegram", verbose: "on" },
  { surface: "discord", verbose: "on" },
  { surface: "slack", verbose: "on" },
  { surface: "telegram", verbose: "off" },
] as const)("delivers $surface progress with verbose $verbose", async ({ surface, verbose }) => {
  const webchat = surface === "webchat";
  fixture.sessionStoreMocks.currentEntry = { verboseLevel: verbose };
  const dispatcher = fixture.createDispatcher();
  const onItemEvent = vi.fn(async () => true);
  const visible: string[] = [];
  if (!webchat) {
    dispatcher.appendBeforeDeliver?.((payload, info) => {
      visible.push(`${info.kind}:${payload.text}`);
      return payload;
    });
  }
  let callbacks: GetReplyOptions | undefined;
  await dispatch.dispatchReplyFromConfig({
    ctx: buildTestCtx({
      Provider: surface,
      Surface: surface,
      SessionKey: webchat ? "agent:main:main" : `agent:main:${surface}:direct:U1`,
    }),
    cfg: fixture.emptyConfig,
    dispatcher,
    replyOptions: webchat
      ? {
          progressRequiresReply: true,
          suppressDefaultToolProgressMessages: true,
          onItemEvent,
        }
      : {
          preserveProgressCallbackStartOrder: true,
          onToolStart: async () => false,
          onPartialReply: () => {
            visible.push("preview:Done.");
          },
        },
    replyResolver: async (_ctx, options) => {
      callbacks = options;
      if (webchat) {
        await options?.onItemEvent?.({ kind: "tool", name: "read", status: "running" });
      } else {
        await options?.onItemEvent?.(preamble("inspect", "Inspecting files.", "update"));
        await options?.onToolStart?.({ name: "read", phase: "start" });
        await options?.onItemEvent?.(preamble("inspect", "Inspecting files.", "end"));
        const tool = options?.onToolResult?.({ text: "Read" });
        await options?.onItemEvent?.(preamble("summary", "Writing the answer.", "end"));
        await options?.onPartialReply?.({ text: "Done." });
        await tool;
      }
      return { text: "Done." };
    },
  });
  if (webchat) {
    expect(onItemEvent).toHaveBeenCalledExactlyOnceWith({
      kind: "tool",
      name: "read",
      status: "running",
    });
    expect(dispatcher.sendFinalReply).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Done." }),
    );
    return;
  }
  expect(visible.filter((entry) => entry.startsWith("tool:")).toSorted()).toEqual(
    verbose === "on"
      ? ["tool:Read", "tool:💬 Inspecting files.", "tool:💬 Writing the answer."].toSorted()
      : [],
  );
  expect(visible.slice(-2)).toEqual(["preview:Done.", "final:Done."]);
  await callbacks?.onItemEvent?.(preamble("late", "Too late."));
  await callbacks?.onToolResult?.({ text: "Late tool summary" });
  await dispatcher.waitForIdle();
  expect(visible.slice(-2)).toEqual(["preview:Done.", "final:Done."]);
});
