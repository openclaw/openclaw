// oxfmt-ignore
import { channelTurnMocks } from "./run-channel-turn.test-support.js";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createExecutionIdentityAdmissionToken } from "../../audit/execution-identity-admission.js";
import type { DispatchReplyWithBufferedBlockDispatcher } from "../../auto-reply/reply/provider-dispatcher.types.js";
import { dispatchInboundReplyWithBase } from "../../plugin-sdk/inbound-reply-dispatch.js";
import { createSuiteTempRootTracker } from "../../test-helpers/temp-dir.js";
import { dispatchAssembledChannelTurn } from "./lifecycle.js";
import {
  createCtx,
  createDurableSendResult,
  createRecordInboundSession,
} from "./run-channel-turn.delivery.test-helpers.js";
import {
  assembledTurn,
  finalDispatch,
  finalInfo,
  resetTurnState,
} from "./turn-state.test-support.js";

const {
  createMessageSentEmitter,
  resolveOutboundDurableFinalDeliverySupport,
  sendDurableMessageBatch,
} = channelTurnMocks;
const tempDirs = createSuiteTempRootTracker({ prefix: "openclaw-channel-turn-run-id-" });
let storePath: string;

describe("channel turn durable delivery runId propagation", () => {
  beforeAll(async () => {
    await tempDirs.setup();
  });

  afterAll(async () => {
    await tempDirs.cleanup();
  });

  beforeEach(async () => {
    resetTurnState();
    storePath = path.join(await tempDirs.make("turn-"), "sessions.json");
    resolveOutboundDurableFinalDeliverySupport.mockResolvedValue({ ok: true });
    sendDurableMessageBatch.mockResolvedValue(createDurableSendResult(["m-1"]));
  });

  it("propagates agentRun.runId to durable final delivery without executionIdentityToken", async () => {
    const dispatch = vi.fn<DispatchReplyWithBufferedBlockDispatcher>(async (params) => {
      params.replyOptions?.onAgentRunStart?.("run-no-exec-token");
      await params.dispatcherOptions.deliver({ text: "hello" }, finalInfo);
      return finalDispatch();
    });

    await dispatchAssembledChannelTurn(
      assembledTurn(storePath, {
        channel: "matrix",
        accountId: "default",
        routeSessionKey: "agent:main:matrix:channel:!room:example.org",
        ctxPayload: createCtx({
          Surface: "matrix",
          Provider: "matrix",
          OriginatingTo: "room:!room:example.org",
        }),
        recordInboundSession: createRecordInboundSession(),
        dispatchReplyWithBufferedBlockDispatcher: dispatch,
        delivery: { deliver: vi.fn(), durable: { replyToMode: "all" } },
      }),
    );

    expect(sendDurableMessageBatch).toHaveBeenCalledTimes(1);
    expect(sendDurableMessageBatch.mock.calls[0]?.[0]).toMatchObject({
      channel: "matrix",
      accountId: "default",
      runId: "run-no-exec-token",
    });
    expect(sendDurableMessageBatch.mock.calls[0]?.[0]?.executionIdentityToken).toBeUndefined();
  });

  it("propagates prepared run start runId without executionIdentityToken", async () => {
    const dispatch = vi.fn<DispatchReplyWithBufferedBlockDispatcher>(async (params) => {
      params.replyOptions?.onPreparedAgentRunStart?.({
        runId: "run-prepared-no-token",
        transcriptStart: null,
      });
      await params.dispatcherOptions.deliver({ text: "hello" }, finalInfo);
      return finalDispatch();
    });

    await dispatchAssembledChannelTurn(
      assembledTurn(storePath, {
        channel: "matrix",
        accountId: "default",
        routeSessionKey: "agent:main:matrix:channel:!room:example.org",
        ctxPayload: createCtx({
          Surface: "matrix",
          Provider: "matrix",
          OriginatingTo: "room:!room:example.org",
        }),
        recordInboundSession: createRecordInboundSession(),
        dispatchReplyWithBufferedBlockDispatcher: dispatch,
        delivery: { deliver: vi.fn(), durable: { replyToMode: "all" } },
      }),
    );

    expect(sendDurableMessageBatch).toHaveBeenCalledTimes(1);
    expect(sendDurableMessageBatch.mock.calls[0]?.[0]).toMatchObject({
      runId: "run-prepared-no-token",
    });
    expect(sendDurableMessageBatch.mock.calls[0]?.[0]?.executionIdentityToken).toBeUndefined();
  });

  it("falls back to replyOptions.runId when durable delivery runs before onAgentRunStart", async () => {
    const dispatch = vi.fn<DispatchReplyWithBufferedBlockDispatcher>(async (params) => {
      await params.dispatcherOptions.deliver({ text: "early reply" }, finalInfo);
      return finalDispatch();
    });

    await dispatchAssembledChannelTurn(
      assembledTurn(storePath, {
        channel: "slack",
        accountId: "default",
        routeSessionKey: "agent:main:slack:direct:u1",
        ctxPayload: createCtx({
          Surface: "slack",
          Provider: "slack",
          OriginatingTo: "user:u1",
        }),
        recordInboundSession: createRecordInboundSession(),
        dispatchReplyWithBufferedBlockDispatcher: dispatch,
        replyOptions: { runId: "pre-seeded-run-id" },
        delivery: { deliver: vi.fn(), durable: { replyToMode: "all" } },
      }),
    );

    expect(sendDurableMessageBatch).toHaveBeenCalledTimes(1);
    expect(sendDurableMessageBatch.mock.calls[0]?.[0]).toMatchObject({
      runId: "pre-seeded-run-id",
    });
  });

  it("preserves both runId and executionIdentityToken when both are emitted", async () => {
    const token = createExecutionIdentityAdmissionToken("run-with-token");
    const dispatch = vi.fn<DispatchReplyWithBufferedBlockDispatcher>(async (params) => {
      params.replyOptions?.onPreparedAgentRunStart?.({
        runId: "run-with-token",
        executionIdentityToken: token,
        transcriptStart: null,
      });
      await params.dispatcherOptions.deliver({ text: "hello" }, finalInfo);
      return finalDispatch();
    });

    await dispatchAssembledChannelTurn(
      assembledTurn(storePath, {
        channel: "matrix",
        accountId: "default",
        routeSessionKey: "agent:main:matrix:channel:!room:example.org",
        ctxPayload: createCtx({
          Surface: "matrix",
          Provider: "matrix",
          OriginatingTo: "room:!room:example.org",
        }),
        recordInboundSession: createRecordInboundSession(),
        dispatchReplyWithBufferedBlockDispatcher: dispatch,
        delivery: { deliver: vi.fn(), durable: { replyToMode: "all" } },
      }),
    );

    expect(sendDurableMessageBatch).toHaveBeenCalledTimes(1);
    expect(sendDurableMessageBatch.mock.calls[0]?.[0]).toMatchObject({
      runId: "run-with-token",
      executionIdentityToken: token,
    });
  });

  it("clears prior executionIdentityToken and message_sent emitter cache when a subsequent run starts without a token", async () => {
    const firstToken = createExecutionIdentityAdmissionToken("run-first");
    const directDeliver = vi.fn(async () => ({ visibleReplySent: true, messageIds: ["d-1"] }));
    const dispatch = vi.fn<DispatchReplyWithBufferedBlockDispatcher>(async (params) => {
      params.replyOptions?.onPreparedAgentRunStart?.({
        runId: "run-first",
        executionIdentityToken: firstToken,
        transcriptStart: null,
      });
      await params.dispatcherOptions.deliver({ text: "block" }, { kind: "block" });
      params.replyOptions?.onPreparedAgentRunStart?.({
        runId: "run-second",
        transcriptStart: null,
      });
      await params.dispatcherOptions.deliver({ text: "block-2" }, { kind: "block" });
      await params.dispatcherOptions.deliver({ text: "final" }, finalInfo);
      return finalDispatch();
    });

    await dispatchAssembledChannelTurn(
      assembledTurn(storePath, {
        channel: "matrix",
        accountId: "default",
        routeSessionKey: "agent:main:matrix:channel:!room:example.org",
        ctxPayload: createCtx({
          Surface: "matrix",
          Provider: "matrix",
          OriginatingTo: "room:!room:example.org",
        }),
        recordInboundSession: createRecordInboundSession(),
        dispatchReplyWithBufferedBlockDispatcher: dispatch,
        delivery: {
          deliver: directDeliver,
          durable: { replyToMode: "all" },
          observeMessageSent: true,
        },
      }),
    );

    expect(sendDurableMessageBatch).toHaveBeenCalledTimes(1);
    expect(sendDurableMessageBatch.mock.calls[0]?.[0]).toMatchObject({
      runId: "run-second",
    });
    expect(sendDurableMessageBatch.mock.calls[0]?.[0]?.executionIdentityToken).toBeUndefined();
    expect(createMessageSentEmitter).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ runId: "run-first" }),
    );
    expect(createMessageSentEmitter).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ runId: "run-second" }),
    );
  });

  it("does not allow untyped durable options to override core-owned runId or executionIdentityToken", async () => {
    const token = createExecutionIdentityAdmissionToken("run-core");
    const spoofedToken = createExecutionIdentityAdmissionToken("run-spoofed");
    const dispatch = vi.fn<DispatchReplyWithBufferedBlockDispatcher>(async (params) => {
      params.replyOptions?.onPreparedAgentRunStart?.({
        runId: "run-core",
        executionIdentityToken: token,
        transcriptStart: null,
      });
      await params.dispatcherOptions.deliver({ text: "hello" }, finalInfo);
      return finalDispatch();
    });

    const untypedDurable = {
      replyToMode: "all",
      runId: "run-spoofed",
      executionIdentityToken: spoofedToken,
    } as Record<string, unknown>;

    await dispatchAssembledChannelTurn(
      assembledTurn(storePath, {
        channel: "matrix",
        accountId: "default",
        routeSessionKey: "agent:main:matrix:channel:!room:example.org",
        ctxPayload: createCtx({
          Surface: "matrix",
          Provider: "matrix",
          OriginatingTo: "room:!room:example.org",
        }),
        recordInboundSession: createRecordInboundSession(),
        dispatchReplyWithBufferedBlockDispatcher: dispatch,
        delivery: { deliver: vi.fn(), durable: untypedDurable },
      }),
    );

    expect(sendDurableMessageBatch).toHaveBeenCalledTimes(1);
    expect(sendDurableMessageBatch.mock.calls[0]?.[0]).toMatchObject({
      runId: "run-core",
      executionIdentityToken: token,
    });
  });

  it("propagates runId through dispatchInboundReplyWithBase durable delivery and falls back for non-final blocks", async () => {
    const fallbackDeliver = vi.fn(async () => undefined);
    const dispatch = vi.fn<DispatchReplyWithBufferedBlockDispatcher>(async (params) => {
      params.replyOptions?.onAgentRunStart?.("run-from-base");
      await params.dispatcherOptions.deliver({ text: "partial block" }, { kind: "block" });
      await params.dispatcherOptions.deliver({ text: "hello" }, finalInfo);
      return finalDispatch();
    });

    await dispatchInboundReplyWithBase({
      cfg: {},
      channel: "matrix",
      accountId: "default",
      route: { agentId: "main", sessionKey: "agent:main:matrix:peer" },
      storePath,
      ctxPayload: createCtx({
        Surface: "matrix",
        Provider: "matrix",
        OriginatingTo: "room:!room:example.org",
      }),
      core: {
        channel: {
          session: { recordInboundSession: createRecordInboundSession() },
          reply: { dispatchReplyWithBufferedBlockDispatcher: dispatch },
        },
      },
      deliver: fallbackDeliver,
      durable: { replyToMode: "all" },
      onRecordError: vi.fn(),
      onDispatchError: vi.fn(),
    });

    expect(fallbackDeliver).toHaveBeenCalledTimes(1);
    expect(fallbackDeliver).toHaveBeenCalledWith({ text: "partial block" });
    expect(sendDurableMessageBatch).toHaveBeenCalledTimes(1);
    expect(sendDurableMessageBatch.mock.calls[0]?.[0]).toMatchObject({
      runId: "run-from-base",
    });
  });
});
