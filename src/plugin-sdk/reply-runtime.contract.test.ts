import type { PluginHookReplyDispatchEvent } from "openclaw/plugin-sdk/core";
import { expect, expectTypeOf, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import {
  bindReplyDispatcherSilentProgress,
  readReplyDispatcherSilentProgress,
} from "../auto-reply/dispatch-dispatcher.js";
import { PLUGIN_COMMAND_DISPATCH } from "../plugins/plugin-command-dispatch-contract.js";
import type { PluginRuntimeChannel } from "../plugins/runtime/types-channel.js";
import {
  createReplyDispatcher,
  dispatchInboundMessage,
  isSilentReplyText,
  type FinalizedMsgContext,
  type GetReplyOptions as Options,
  type MsgContext,
  type PreparedAgentRunStart,
} from "./reply-runtime.js";

type AsyncVisibility = (() => Promise<boolean>) | undefined;
type PublicReplyKey =
  | "adoptSilentProgressDraft"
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
  expectTypeOf<"releaseInputLane">().not.toExtend<
    keyof Present<Options["turnAdoptionLifecycle"]>
  >();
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
  expectTypeOf<Extract<keyof Options, PublicReplyKey>>().toEqualTypeOf<never>();
  expectTypeOf<Extract<keyof DispatchOptions, PublicReplyKey>>().toEqualTypeOf<never>();
  expectTypeOf<Extract<keyof RuntimeOptions, PublicReplyKey>>().toEqualTypeOf<never>();
  expectTypeOf<Extract<keyof ResolverOptions, PublicReplyKey>>().toEqualTypeOf<never>();
  expectTypeOf<"onSessionPrepared">().toExtend<keyof DispatchOptions>();
  expectTypeOf<"onSessionPrepared">().toExtend<keyof ResolverOptions>();
});

it("rejects plugin-supplied event custody while retaining public reply options", async ({
  onTestFinished,
}) => {
  const callback = vi.fn();
  const forbidden = vi.fn();
  const options = {
    adoptSilentProgressDraft: forbidden,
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
  const hostAdopter = vi.fn(async () => false);
  onTestFinished(bindReplyDispatcherSilentProgress(dispatcher, hostAdopter));
  await dispatchInboundMessage({
    ctx: { Body: "hello", SessionKey: "agent:main:sdk-reply", CommandAuthorized: false },
    cfg: {},
    dispatcher,
    replyOptions: options,
    dispatchReplyFromConfig: async ({ replyOptions, dispatcher: received }) => {
      expect(replyOptions).not.toHaveProperty("adoptSilentProgressDraft");
      expect(await readReplyDispatcherSilentProgress(received)?.(() => false)).toBe(false);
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
  expect(hostAdopter).toHaveBeenCalledOnce();
  expect(forbidden).not.toHaveBeenCalled();
  expect(options.adoptSilentProgressDraft).toBe(forbidden);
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
