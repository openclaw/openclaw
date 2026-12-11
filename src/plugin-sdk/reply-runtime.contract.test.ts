import type { PluginHookReplyDispatchEvent } from "openclaw/plugin-sdk/core";
import { expect, expectTypeOf, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { buildInboundUserContext } from "../auto-reply/reply/inbound-meta.js";
import { enqueueFollowupRun } from "../auto-reply/reply/queue.js";
import { createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import { clearFollowupQueue } from "../auto-reply/reply/queue/state.js";
import { bindQueuedGroupHistory } from "../auto-reply/reply/queue/types.js";
import { PLUGIN_COMMAND_DISPATCH } from "../plugins/plugin-command-dispatch-contract.js";
import type { PluginRuntimeChannel } from "../plugins/runtime/types-channel.js";
import {
  createReplyDispatcher,
  dispatchInboundMessage,
  dispatchInboundMessageWithBufferedDispatcher,
  dispatchInboundMessageWithDispatcher,
  isSilentReplyText,
  type FinalizedMsgContext,
  type GetReplyOptions as Options,
  type MsgContext,
  type PreparedAgentRunStart,
} from "./reply-runtime.js";

type AsyncVisibility = (() => Promise<boolean>) | undefined;
type PublicReplyKey =
  | "replyExpectation"
  | "assertChannelAuthority"
  | "internalEventExecution"
  | "onReplyOperationAdmitted"
  | "onReplyOperationOwned";
type Present<T> = Exclude<T, undefined>;
type ProgressKey =
  | "onToolResult"
  | "onToolStart"
  | "onItemEvent"
  | "onPlanUpdate"
  | "onApprovalEvent"
  | "onCommandOutput"
  | "onPatchSummary"
  | "onPartialReply"
  | "onReasoningStream"
  | "onReasoningEnd"
  | "onAssistantMessageStart"
  | "onBlockReplyQueued"
  | "onCompactionStart"
  | "onCompactionEnd";

it("accepts optional text in the public silent-reply helper", () => {
  expectTypeOf(isSilentReplyText).parameters.toEqualTypeOf<[text?: string]>();
});
it("retains released lifecycle callback arguments and synchronous completion acknowledgment", () => {
  type Deferral = Present<Present<Options["turnAdoptionLifecycle"]>["onDeferred"]>;
  expectTypeOf<Deferral>().toEqualTypeOf<() => boolean | void>();
  type AgentRunStart = NonNullable<Options["onAgentRunStart"]>;
  type LegacyAgentRunStart = (
    runId: string,
    executionIdentityToken?: Parameters<AgentRunStart>[1],
    options?: Parameters<AgentRunStart>[2],
  ) => unknown;
  expectTypeOf<[string]>().toExtend<Parameters<AgentRunStart>>();
  expectTypeOf<Parameters<LegacyAgentRunStart>>().toExtend<Parameters<AgentRunStart>>();
  expectTypeOf<LegacyAgentRunStart>().toExtend<AgentRunStart>();
  expectTypeOf<AgentRunStart>().toExtend<LegacyAgentRunStart>();
  expectTypeOf<AgentRunStart>().returns.toEqualTypeOf<unknown>();
});

it("requires prepared transcript facts on the modern run-start contract", () => {
  type Callback = NonNullable<Options["onPreparedAgentRunStart"]>;
  expectTypeOf<Parameters<Callback>>().toEqualTypeOf<[PreparedAgentRunStart]>();
  expectTypeOf<{ runId: string }>().not.toExtend<PreparedAgentRunStart>();
  expectTypeOf<Callback>().returns.toEqualTypeOf<unknown>();
});

it("retains released synchronous visibility contracts beside awaited companions", () => {
  expectTypeOf<Options["onVerboseProgressVisibility"]>().toEqualTypeOf<
    ((isActive: () => boolean) => void) | undefined
  >();
  expectTypeOf<Options["onVerboseProgressVisibilityAsync"]>().toEqualTypeOf<
    ((isActive: () => Promise<boolean>) => Promise<void> | void) | undefined
  >();
  type Event = PluginHookReplyDispatchEvent;
  expectTypeOf<Event["shouldSendToolSummaries"]>().toEqualTypeOf<boolean>();
  expectTypeOf<Event["shouldSendFullToolDetails"]>().toEqualTypeOf<boolean>();
  expectTypeOf<Event["shouldSendToolSummariesAsync"]>().toEqualTypeOf<AsyncVisibility>();
  expectTypeOf<Event["shouldSendFullToolDetailsAsync"]>().toEqualTypeOf<AsyncVisibility>();
  expectTypeOf<
    Omit<Event, "shouldSendToolSummariesAsync" | "shouldSendFullToolDetailsAsync">
  >().toExtend<Event>();
});
it("still accepts the deprecated suppressToolErrorWarnings option as a no-op", () => {
  // Removal window: first stable release after 2026.10 (see GetReplyOptions).
  expectTypeOf<Options["suppressToolErrorWarnings"]>().toEqualTypeOf<boolean | undefined>();
});

it("exports acceptance-aware progress callback results", () => {
  type Results = { [K in ProgressKey]: ReturnType<Present<Options[K]>> };
  expectTypeOf<Results>().toEqualTypeOf<
    Record<ProgressKey, boolean | void | Promise<boolean | void>>
  >();
});

it("exports the snapshotted commentary delivery gate", () => {
  expectTypeOf<Options["commentaryPayloadsEnabled"]>().toEqualTypeOf<boolean | undefined>();
  expectTypeOf<
    Present<Options["shouldDeliverCommentaryPayloads"]>
  >().returns.toEqualTypeOf<boolean>();
});
it("exports the channel-dropped queued count for a Stop command", () => {
  expectTypeOf<MsgContext["CommandCancelledQueuedCount"]>().toEqualTypeOf<number | undefined>();
  expectTypeOf<FinalizedMsgContext["CommandCancelledQueuedCount"]>().toEqualTypeOf<
    number | undefined
  >();
});
it("keeps internal event authority out of the public reply option types", () => {
  expectTypeOf<MsgContext>().not.toHaveProperty("RecordedInputProvenance");
  expectTypeOf<FinalizedMsgContext>().not.toHaveProperty("RecordedInputProvenance");
  type DispatchOptions = NonNullable<Parameters<typeof dispatchInboundMessage>[0]["replyOptions"]>;
  type RuntimeOptions = NonNullable<
    Parameters<PluginRuntimeChannel["reply"]["dispatchReplyFromConfig"]>[0]["replyOptions"]
  >;
  type Resolver = NonNullable<Parameters<typeof dispatchInboundMessage>[0]["replyResolver"]>;
  type ResolverOptions = NonNullable<Parameters<Resolver>[1]>;
  expectTypeOf<Extract<keyof DispatchOptions, PublicReplyKey>>().toEqualTypeOf<never>();
  expectTypeOf<Extract<keyof RuntimeOptions, PublicReplyKey>>().toEqualTypeOf<never>();
  expectTypeOf<Extract<keyof ResolverOptions, PublicReplyKey>>().toEqualTypeOf<never>();
  expectTypeOf<"onSessionPrepared">().toExtend<keyof DispatchOptions>();
  expectTypeOf<"onSessionPrepared">().toExtend<keyof ResolverOptions>();
});

it("rejects plugin-supplied event custody while retaining public reply options", async () => {
  const callback = vi.fn();
  const options = {
    disableTools: true,
    replyExpectation: "optional" as const,
    onReplyStart: callback,
    internalEventExecution: { assertCurrent: callback, onStarted: callback },
    onReplyOperationAdmitted: callback,
    onReplyOperationOwned: callback,
    [PLUGIN_COMMAND_DISPATCH]: { kind: "non-plugin" as const },
  };
  const delivered: string[] = [];
  const dispatcher = createReplyDispatcher({
    deliver: async (payload) => {
      delivered.push(payload.text ?? "");
    },
  });
  await dispatchInboundMessage({
    ctx: { Body: "hello", SessionKey: "agent:main:sdk-reply", CommandAuthorized: false },
    cfg: {},
    dispatcher,
    replyOptions: options,
    dispatchReplyFromConfig: async ({ replyOptions }) => {
      expect(replyOptions).not.toHaveProperty("replyExpectation");
      expect(replyOptions).not.toHaveProperty("internalEventExecution");
      expect(replyOptions).not.toHaveProperty("onReplyOperationAdmitted");
      expect(replyOptions).not.toHaveProperty("onReplyOperationOwned");
      expect(replyOptions).toMatchObject({
        disableTools: true,
        onReplyStart: callback,
        [PLUGIN_COMMAND_DISPATCH]: { kind: "non-plugin" },
      });
      dispatcher.sendFinalReply({ text: "public reply" });
      return { queuedFinal: true, counts: { tool: 0, block: 0, final: 1 } };
    },
  });
  expect(delivered).toEqual(["public reply"]);
  expect(options.internalEventExecution.onStarted).toBe(callback);
  expect(options.onReplyOperationAdmitted).toBe(callback);
  expect(options.onReplyOperationOwned).toBe(callback);
});

it("preserves deprecated admission counters after delivery settles", async () => {
  const firstDelivery = createDeferred();
  const dispatcher = createReplyDispatcher({
    beforeDeliver: async (payload) => (payload.text === "cancel" ? null : payload),
    deliver: async (payload) => {
      if (payload.text === "delivered") {
        return firstDelivery.promise;
      }
      throw new Error("transport failed after send started");
    },
  });

  dispatcher.sendToolResult({ text: "delivered" });
  dispatcher.sendBlockReply({ text: "cancel" });
  dispatcher.sendFinalReply({ text: "fail" });

  expect(dispatcher.getQueuedCounts()).toEqual({ tool: 1, block: 1, final: 1 });
  expect(dispatcher.getCancelledCounts?.()).toEqual({ tool: 0, block: 0, final: 0 });
  expect(dispatcher.getFailedCounts()).toEqual({ tool: 0, block: 0, final: 0 });

  firstDelivery.resolve();
  dispatcher.markComplete();
  const receipt = await dispatcher.waitForIdle();
  expect(receipt).toMatchObject({
    anyVisibleDelivered: true,
    counts: {
      tool: { delivered: 1 },
      block: { cancelled: 1 },
      final: { failedAfterSend: 1 },
    },
  });
  expect(dispatcher.getQueuedCounts()).toEqual({ tool: 1, block: 1, final: 1 });
  expect(dispatcher.getCancelledCounts?.()).toEqual({ tool: 0, block: 1, final: 0 });
  expect(dispatcher.getFailedCounts()).toEqual({ tool: 0, block: 0, final: 1 });
});

type NormalDispatch =
  typeof import("../auto-reply/reply/dispatch-from-config.js").dispatchReplyFromConfig;
const normalDispatch = vi.hoisted(() => vi.fn<NormalDispatch>());

vi.mock("../auto-reply/reply/dispatch-from-config.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../auto-reply/reply/dispatch-from-config.js")>();
  return { ...actual, dispatchReplyFromConfig: normalDispatch };
});

it.each([false, true])(
  "keeps ordinary unmentioned SDK edits dispatchable with resolver=%s",
  async (hasResolver) => {
    normalDispatch.mockImplementation(
      async ({ ctx, cfg, replyOptions, replyResolver, dispatcher }) => {
        const reply = await replyResolver?.(ctx, replyOptions, cfg);
        const replies = Array.isArray(reply) ? reply : reply ? [reply] : [];
        for (const payload of replies) {
          dispatcher.sendFinalReply(payload);
        }
        return { queuedFinal: replies.length > 0, counts: dispatcher.getQueuedCounts() };
      },
    );
    const delivered: string[] = [];
    const resolver = vi.fn(async () => ({ text: "ordinary edit reply" }));
    const history: NonNullable<Options["pendingGroupHistory"]> = {
      owner: Symbol("sdk-history"),
      key: "sdk-group",
      limit: 1,
      rowCount: 0,
      senders: new WeakMap(),
      includesSender: () => false,
      ...(hasResolver ? { resolveBody: () => "readable history" } : {}),
    };
    for (const route of ["direct", "buffered", "plain"]) {
      for (const isEdit of [false, true]) {
        const params = {
          ctx: {
            Body: "ordinary plugin message",
            SessionKey: "agent:main:sdk-history-edit-" + route,
            ChatType: "group",
            WasMentioned: false,
            MessageSid: route + (isEdit ? "-edit" : "-message"),
            ...(isEdit ? { ProviderUpdateKind: "edited_message" as const } : {}),
          },
          cfg: {},
          replyOptions: { pendingGroupHistory: history },
          replyResolver: resolver,
        };
        const dispatcherOptions = {
          deliver: async (payload: { text?: string }) => {
            delivered.push(route + ":" + isEdit + ":" + payload.text);
          },
        };
        if (route === "direct") {
          await dispatchInboundMessage({
            ...params,
            dispatcher: createReplyDispatcher(dispatcherOptions),
          });
        } else if (route === "buffered") {
          await dispatchInboundMessageWithBufferedDispatcher({ ...params, dispatcherOptions });
        } else {
          await dispatchInboundMessageWithDispatcher({ ...params, dispatcherOptions });
        }
      }
    }
    expect(delivered).toEqual([
      "direct:false:ordinary edit reply",
      "direct:true:ordinary edit reply",
      "buffered:false:ordinary edit reply",
      "buffered:true:ordinary edit reply",
      "plain:false:ordinary edit reply",
      "plain:true:ordinary edit reply",
    ]);
    expect(resolver).toHaveBeenCalledTimes(6);
  },
);

it("applies explicit SDK quiet corrections without resolving or delivering a reply", async () => {
  const key = "agent:main:sdk-explicit-history";
  const entry = { messageId: "original", sender: "Alice", body: "Thursday" };
  let body = entry.body;
  const failure = new Error("channel edit failed");
  const history: NonNullable<Options["pendingGroupHistory"]> = {
    owner: Symbol("sdk-explicit-history"),
    key,
    limit: 1,
    rowCount: 1,
    senders: new WeakMap([[entry, ["+15550101001"]]]),
    includesSender: () => true,
    resolveBody: (_entry, edit) => {
      if (edit) {
        if (edit.messageId !== entry.messageId || !edit.senderIds.includes("+15550101001")) {
          return undefined;
        }
        if (edit.body === "fail") {
          throw failure;
        }
        body = edit.body;
      }
      return body;
    },
  };
  const context = buildInboundUserContext(
    { ChatType: "group", InboundHistory: [entry] },
    undefined,
    undefined,
    history,
  );
  const run = createQueueTestRun(
    { prompt: "Which day?", currentInboundContext: { text: context.text } },
    { sessionKey: key },
  );
  bindQueuedGroupHistory(run, context.pendingGroupHistory);
  const resolver = vi.fn(async () => ({ text: "unexpected reply" }));
  const deliver = vi.fn(async () => {});
  const correct = (text: string, messageId = "original") =>
    dispatchInboundMessageWithDispatcher({
      dispatchIntent: "quiet-group-history-correction",
      ctx: {
        Body: "must not override the raw edit",
        RawBody: text,
        MessageSid: messageId,
        SenderId: "+15550101001",
        ChatType: "group",
        ProviderUpdateKind: "edited_message",
        WasMentioned: false,
      },
      cfg: {},
      replyOptions: { pendingGroupHistory: history },
      replyResolver: resolver,
      dispatcherOptions: { deliver },
    });
  try {
    expect(
      enqueueFollowupRun(key, run, { mode: "followup", cap: 2, dropPolicy: "old", debounceMs: 0 }),
    ).toBe(true);
    expect(await correct("Friday")).toEqual({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
    });
    expect(run.currentInboundContext?.text).toContain("Alice: Friday");
    await correct("unmatched", "another-message");
    expect(body).toBe("Friday");
    await correct("");
    expect(body).toBe("");
    expect(run.currentInboundContext?.text).not.toContain("Friday");
    await expect(correct("fail")).rejects.toBe(failure);
    expect(resolver).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
  } finally {
    clearFollowupQueue(key, "reset");
  }
});
