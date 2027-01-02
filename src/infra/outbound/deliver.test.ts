import fsPromises from "node:fs/promises";
import path from "node:path";
import { setImmediate as waitForImmediate } from "node:timers/promises";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { TrustedMessageAuditEvent } from "../../audit/message-audit-events.js";
import { onTrustedMessageAuditEventForTest as onTrustedMessageAuditEvent } from "../../audit/message-audit-events.test-support.js";
import { chunkText } from "../../auto-reply/chunk.js";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import type {
  ChannelMessageSendResult,
  ChannelMessageSendTextContext,
} from "../../channels/message/types.js";
import type { ChannelOutboundAdapter, ChannelPlugin } from "../../channels/plugins/types.public.js";
import { createChannelPartialDeliveryError } from "../../channels/turn/partial-delivery-error.js";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveStateDir } from "../../config/state-dir.js";
import * as mediaCapabilityModule from "../../media/read-capability.js";
import type { PluginHookHandlerMap } from "../../plugins/hook-types.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import type { commitConfirmedVisibleMessage } from "../../sessions/confirmed-visible-message.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  createChannelTestPluginBase,
  createOutboundTestPlugin,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { createInternalHookEventPayload } from "../../test-utils/internal-hook-event-payload.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  onInternalDiagnosticEvent,
  resetDiagnosticEventsForTest,
  type DiagnosticEventPayload,
} from "../diagnostic-events.js";
import { resolvePreferredOpenClawTmpDir } from "../tmp-openclaw-dir.js";
import * as channelResolution from "./channel-resolution.js";
import { deliverOutboundPayloadsCore } from "./deliver-core.js";
import { prepareOutboundPayloadBatch } from "./deliver-prepare.js";
import {
  countPhysicalOutboundSends,
  PlatformMessageNotDispatchedError,
  type OutboundDeliveryResult,
} from "./deliver-types.js";
import { matrixOutboundForTest } from "./deliver.matrix.test-support.js";
import {
  registerOutboundImageProjectionTests,
  registerOutboundPreparationMetadataTests,
} from "./deliver.projection.test-support.js";
import { registerOutboundQueueAckTests } from "./deliver.queue-ack.test-support.js";
import { createOutboundPayloadPlan, projectOutboundPayloadPlanForOutbound } from "./payloads.js";
import { createUnmodifiedPreparedOutboundBatch } from "./prepared-batch.js";

type EnqueueDeliveryTestParams = Record<string, unknown> & {
  preparedBatch?: {
    entries?: Array<{
      payload?: Record<string, unknown> & { mediaUrl?: string };
      status?: unknown;
    }>;
  };
  renderedBatchPlan?: {
    items?: Array<{
      index?: unknown;
      kinds?: unknown;
      mediaUrls?: unknown;
      text?: unknown;
    }>;
    mediaCount?: unknown;
    payloadCount?: unknown;
    textCount?: unknown;
  };
};

const mocks = vi.hoisted(() => ({
  commitConfirmedVisibleMessage: vi.fn<typeof commitConfirmedVisibleMessage>(async () => ({
    ok: true,
  })),
}));
const hookMocks = vi.hoisted(() => ({
  runner: {
    hasHooks: vi.fn<(_hookName?: string) => boolean>(() => false),
    runMessageSending: vi.fn<PluginHookHandlerMap["message_sending"]>(async () => undefined),
    runReplyPayloadSending: vi.fn<PluginHookHandlerMap["reply_payload_sending"]>(async (event) => ({
      payload: event.payload,
    })),
    runMessageSent: vi.fn<(event: unknown, ctx: unknown) => Promise<void>>(async () => {}),
  },
}));
const internalHookMocks = vi.hoisted(() => ({
  createInternalHookEvent: vi.fn(),
  triggerInternalHook: vi.fn(async () => {}),
}));
const queueMocks = vi.hoisted(() => ({
  enqueueDelivery: vi.fn<(params: EnqueueDeliveryTestParams) => Promise<string>>(
    async () => "mock-queue-id",
  ),
  enqueueDeliveryOnce: vi.fn(async (_params: unknown, id: string) => ({ id, created: true })),
  enqueuePreparedDeliveryOnce: vi.fn(async (_params: unknown, id: string) => ({
    id,
    created: true,
  })),
  loadPendingDelivery: vi.fn(async () => null),
  findDeliveryIntentOwner: vi.fn<
    () => Promise<{
      namespace: "prepared" | "preparing" | "migration" | "legacy-preparing" | "legacy";
      status: "pending" | "failed" | "completed";
    } | null>
  >(async () => null),
  ackDelivery: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  failDelivery: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  failDeliveryAfterPlatformSend: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  failDeliveryBeforePlatformSend: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  moveToFailed: vi.fn<(...args: unknown[]) => Promise<string[]>>(async () => []),
  markDeliveryPlatformOutcomeUnknown: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  markDeliveryPlatformSendDispatched: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
  markDeliveryPlatformSendAttemptStarted: vi.fn<(...args: unknown[]) => Promise<void>>(
    async () => {},
  ),
  claimReusableDeliveryPlatformSendAttempt: vi.fn(async () => "mock-producer-claim"),
  renewDeliveryPlatformSendLease: vi.fn(async () => Date.now() + 30_000),
  withActiveDeliveryClaim: vi.fn<
    (
      entryId: string,
      fn: () => Promise<unknown>,
    ) => Promise<{ status: "claimed"; value: unknown } | { status: "claimed-by-other-owner" }>
  >(async (_entryId, fn) => ({ status: "claimed", value: await fn() })),
  withStableDeliveryPreparation: vi.fn(),
}));
const completionMocks = vi.hoisted(() => ({
  completeDurableDelivery: vi.fn(),
  failDurableDelivery: vi.fn(),
  markDurableDeliveryQueued: vi.fn(async () => ({ state: "queued" as const })),
  rejectDurableDelivery: vi.fn(),
  suppressDurableDelivery: vi.fn(),
}));
const logMocks = vi.hoisted(() => ({
  warn: vi.fn(),
}));

function withoutInitialProducerClaim(params: Record<string, unknown>): Record<string, unknown> {
  const { initialProducerClaim: _initialProducerClaim, ...queuedParams } = params;
  return queuedParams;
}

async function ackDeliveryMock(
  id: string,
  stateDir?: string,
  options?: {
    retainSpoolArtifacts?: boolean;
    suppressCompletionReceipt?: boolean;
    expectedPlatformSendAttemptId?: string | null;
  },
): Promise<void> {
  const { expectedPlatformSendAttemptId: _expectedPlatformSendAttemptId, ...legacyOptions } =
    options ?? {};
  const hasOptions = Object.keys(legacyOptions).length > 0;
  if (stateDir === undefined && !hasOptions) {
    return queueMocks.ackDelivery(id);
  }
  return queueMocks.ackDelivery(id, stateDir, hasOptions ? legacyOptions : undefined);
}

// mock-isolation: Capture destination history without a session store.
vi.mock("../../sessions/confirmed-visible-message.js", () => ({
  commitConfirmedVisibleMessage: mocks.commitConfirmedVisibleMessage,
}));
vi.mock("../../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => hookMocks.runner,
}));
vi.mock("../../hooks/internal-hooks.js", () => ({
  createInternalHookEvent: internalHookMocks.createInternalHookEvent,
  triggerInternalHook: internalHookMocks.triggerInternalHook,
}));
// mock-isolation: these tests check delivery decisions without a real queue database.
vi.mock("./delivery-queue-storage.js", () => ({
  enqueueDelivery: async (params: Record<string, unknown>) =>
    queueMocks.enqueueDelivery(withoutInitialProducerClaim(params)),
  enqueueDeliveryOnce: async (params: Record<string, unknown>, id: string) =>
    queueMocks.enqueueDeliveryOnce(withoutInitialProducerClaim(params), id),
  enqueuePreparedDeliveryOnce: async (params: Record<string, unknown>, id: string) =>
    queueMocks.enqueuePreparedDeliveryOnce(withoutInitialProducerClaim(params), id),
  ackDelivery: ackDeliveryMock,
  failDelivery: async (id: string, error: string) => queueMocks.failDelivery(id, error),
  failDeliveryAfterPartialSend: vi.fn(async () => {}),
  failDeliveryAfterPlatformSend: async (id: string, error: string) =>
    queueMocks.failDeliveryAfterPlatformSend(id, error),
  failDeliveryBeforePlatformSend: async (id: string, error: string) =>
    queueMocks.failDeliveryBeforePlatformSend(id, error),
  moveToFailed: async (
    id: string,
    stateDir?: string,
    expectedPlatformSendAttemptId?: string | null,
  ) => queueMocks.moveToFailed(id, stateDir, expectedPlatformSendAttemptId),
  markDeliveryPlatformOutcomeUnknown: async (id: string) =>
    queueMocks.markDeliveryPlatformOutcomeUnknown(id),
  markDeliveryPlatformSendDispatched: async (
    id: string,
    stateDir?: string,
    route?: { replyToId?: string | null },
  ) => queueMocks.markDeliveryPlatformSendDispatched(id, stateDir, route),
  markDeliveryPlatformSendAttemptStarted: async (
    id: string,
    stateDir?: string,
    route?: { replyToId?: string | null },
  ) => queueMocks.markDeliveryPlatformSendAttemptStarted(id, stateDir, route),
  loadPendingDelivery: queueMocks.loadPendingDelivery,
  findDeliveryIntentOwner: queueMocks.findDeliveryIntentOwner,
}));
vi.mock("./delivery-queue-preparation.js", () => ({
  StableDeliveryPreparationLostError: class StableDeliveryPreparationLostError extends Error {},
  withStableDeliveryPreparation: queueMocks.withStableDeliveryPreparation,
}));
vi.mock("./delivery-queue-platform-lease.js", () => ({
  claimReusableDeliveryPlatformSendAttempt: queueMocks.claimReusableDeliveryPlatformSendAttempt,
  renewDeliveryPlatformSendLease: queueMocks.renewDeliveryPlatformSendLease,
}));
vi.mock("./delivery-queue-recovery.js", () => ({
  withActiveDeliveryClaim: queueMocks.withActiveDeliveryClaim,
}));
vi.mock("./delivery-completion.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./delivery-completion.js")>()),
  completeDurableDelivery: completionMocks.completeDurableDelivery,
  markDurableDeliveryQueued: completionMocks.markDurableDeliveryQueued,
  settleDurableDelivery: (
    completion: unknown,
    evidence: { result: unknown } | { rejectionError: string } | { platformSendStarted: boolean },
    stateDir?: string,
  ) =>
    "result" in evidence
      ? completionMocks.completeDurableDelivery(completion, evidence.result, stateDir)
      : "rejectionError" in evidence
        ? completionMocks.rejectDurableDelivery(completion, evidence.rejectionError, stateDir)
        : evidence.platformSendStarted
          ? completionMocks.failDurableDelivery(completion, stateDir)
          : completionMocks.suppressDurableDelivery(completion, stateDir),
}));
vi.mock("../../logging/subsystem.js", () => ({
  createSubsystemLogger: () => {
    const makeLogger = () => ({
      warn: logMocks.warn,
      info: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      child: vi.fn(() => makeLogger()),
    });
    return makeLogger();
  },
}));

type DeliverModule = typeof import("./deliver.js");

let deliverOutboundPayloads: DeliverModule["deliverOutboundPayloads"];
let deliverOutboundPayloadsInternal: DeliverModule["deliverOutboundPayloadsInternal"];
let resolveOutboundDurableFinalDeliverySupport: DeliverModule["resolveOutboundDurableFinalDeliverySupport"];

const matrixChunkConfig: OpenClawConfig = {
  channels: { matrix: { textChunkLimit: 4000 } } as OpenClawConfig["channels"],
};

const expectedPreferredTmpRoot = await fsPromises.realpath(resolvePreferredOpenClawTmpDir());

type DeliverOutboundArgs = Parameters<DeliverModule["deliverOutboundPayloads"]>[0];
function requireMockCallArg<TArgs extends unknown[]>(
  mockFn: { mock: { calls: TArgs[] } },
  label: string,
): TArgs[0] {
  const call = mockFn.mock.calls[0];
  if (!call || call.length === 0) {
    throw new Error(`expected ${label} call #1`);
  }
  return call[0];
}

function requireMockCall<T extends unknown[] = unknown[]>(
  mockFn: { mock: { calls: T[] } },
  label: string,
  index = 0,
): T {
  const call = mockFn.mock.calls[index];
  if (!call) {
    throw new Error(`expected ${label} call #${index + 1}`);
  }
  return call;
}

function requireMatrixSendCall(sendMatrix: ReturnType<typeof vi.fn>): unknown[] {
  return requireMockCall(sendMatrix as { mock: { calls: unknown[][] } }, "matrix send", 0);
}

function createNetworkError(message: string, code: string, syscall?: string) {
  return Object.assign(new Error(message), { code, ...(syscall ? { syscall } : {}) });
}

function setTestPlugin(
  plugin: Pick<ChannelPlugin, "id"> & Partial<ChannelPlugin>,
  pluginId = plugin.id,
) {
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId,
        source: "test",
        plugin: { ...createChannelTestPluginBase({ id: plugin.id }), ...plugin },
      },
    ]),
  );
}

function createTestOutbound(
  overrides: Partial<ChannelOutboundAdapter> = {},
  id: Parameters<typeof createOutboundTestPlugin>[0]["id"] = "matrix",
): ChannelOutboundAdapter {
  return {
    deliveryMode: "direct",
    sendText: async () => ({ channel: id, messageId: "unused" }),
    ...overrides,
  };
}

function setTestOutbound(
  overrides: Partial<ChannelOutboundAdapter>,
  id: Parameters<typeof createOutboundTestPlugin>[0]["id"] = "matrix",
) {
  setTestPlugin(createOutboundTestPlugin({ id, outbound: createTestOutbound(overrides, id) }));
}

type OutboundTextSender = NonNullable<ChannelOutboundAdapter["sendText"]>;
type OutboundMediaSender = NonNullable<ChannelOutboundAdapter["sendMedia"]>;
type OutboundPayloadSender = NonNullable<ChannelOutboundAdapter["sendPayload"]>;
type OutboundPinDeliveredMessage = NonNullable<ChannelOutboundAdapter["pinDeliveredMessage"]>;
type OutboundTextResult = Awaited<ReturnType<OutboundTextSender>>;
type OutboundPayloadResult = Awaited<ReturnType<OutboundPayloadSender>>;

function installTextOutbound(
  send: OutboundTextSender,
  overrides?: Omit<Partial<ChannelOutboundAdapter>, "sendText">,
  id?: Parameters<typeof createOutboundTestPlugin>[0]["id"],
): Mock<OutboundTextSender>;
function installTextOutbound<TResult extends OutboundTextResult>(
  send: TResult,
  overrides?: Omit<Partial<ChannelOutboundAdapter>, "sendText">,
  id?: Parameters<typeof createOutboundTestPlugin>[0]["id"],
): Mock<(ctx: Parameters<OutboundTextSender>[0]) => Promise<TResult>>;
function installTextOutbound(
  send: OutboundTextSender | OutboundTextResult,
  overrides: Omit<Partial<ChannelOutboundAdapter>, "sendText"> = {},
  id: Parameters<typeof createOutboundTestPlugin>[0]["id"] = "matrix",
) {
  const sendText =
    typeof send === "function"
      ? vi.fn(send)
      : vi.fn(async (_ctx: Parameters<OutboundTextSender>[0]) => send);
  setTestOutbound({ ...overrides, sendText }, id);
  return sendText;
}

function installPayloadOutbound(
  send: OutboundPayloadSender,
  overrides?: Omit<Partial<ChannelOutboundAdapter>, "sendPayload">,
  id?: Parameters<typeof createOutboundTestPlugin>[0]["id"],
): Mock<OutboundPayloadSender>;
function installPayloadOutbound<TResult extends OutboundPayloadResult>(
  send: TResult,
  overrides?: Omit<Partial<ChannelOutboundAdapter>, "sendPayload">,
  id?: Parameters<typeof createOutboundTestPlugin>[0]["id"],
): Mock<(ctx: Parameters<OutboundPayloadSender>[0]) => Promise<TResult>>;
function installPayloadOutbound(
  send: OutboundPayloadSender | OutboundPayloadResult,
  overrides: Omit<Partial<ChannelOutboundAdapter>, "sendPayload"> = {},
  id: Parameters<typeof createOutboundTestPlugin>[0]["id"] = "matrix",
) {
  const sendPayload =
    typeof send === "function"
      ? vi.fn(send)
      : vi.fn(async (_ctx: Parameters<OutboundPayloadSender>[0]) => send);
  setTestOutbound({ ...overrides, sendPayload }, id);
  return sendPayload;
}

function setMatrixMessageAdapter(
  message: NonNullable<ChannelPlugin["message"]>,
  outbound?: Partial<ChannelOutboundAdapter>,
) {
  setTestPlugin(
    outbound
      ? {
          ...createOutboundTestPlugin({ id: "matrix", outbound: createTestOutbound(outbound) }),
          message,
        }
      : { id: "matrix", message },
  );
}

type MatrixMessageAdapter = NonNullable<ChannelPlugin["message"]>;
type MatrixMessageTextSender = NonNullable<NonNullable<MatrixMessageAdapter["send"]>["text"]>;
type MatrixMessagePayloadSender = NonNullable<NonNullable<MatrixMessageAdapter["send"]>["payload"]>;

const matrixDurableFinalCapabilities = {
  text: true,
  media: true,
  replyTo: true,
  thread: true,
  messageSendingHooks: true,
  afterCommit: true,
  reconcileUnknownSend: true,
} as const;

function setMatrixGroupedMediaAdapter(params: {
  sendPayload: OutboundPayloadSender;
  sendMedia: OutboundMediaSender;
}) {
  setMatrixMessageAdapter(
    {
      id: "matrix",
      durableFinal: {
        automaticUnknownSendReconciliation: true,
        capabilities: matrixDurableFinalCapabilities,
        reconcileUnknownSendKinds: { text: true, media: true },
        reconcileUnknownSend: async () => ({ status: "not_sent" as const }),
      },
      send: {
        text: vi.fn<MatrixMessageTextSender>(async () => {
          throw new Error("grouped Matrix fixture does not send text");
        }),
        payload: (async (ctx) => {
          const receiptFor = (delivery: OutboundDeliveryResult) =>
            delivery.receipt ?? {
              ...createMessageReceiptFromOutboundResults({ results: [delivery] }),
              sourceResults: undefined,
              raw: undefined,
            };
          const result = await params.sendPayload({
            ...ctx,
            onDeliveryResult: async (delivery) => {
              await ctx.onDeliveryResult?.({ ...delivery, receipt: receiptFor(delivery) });
            },
          });
          return { ...result, receipt: receiptFor(result) };
        }) satisfies MatrixMessagePayloadSender,
      },
    },
    {
      sendPayload: params.sendPayload,
      sendMedia: params.sendMedia,
      sendPayloadGroupsMedia: true,
      deliveryCapabilities: { durableFinal: matrixDurableFinalCapabilities },
    },
  );
}

function createMatrixMessageSendResult(
  messageId: string,
  kind: "media" | "text" = "text",
): ChannelMessageSendResult {
  return {
    messageId,
    receipt: createMessageReceiptFromOutboundResults({
      results: [{ channel: "matrix", messageId }],
      kind,
    }),
  };
}

function installMatrixTextMessageAdapter(params: {
  messageId: string;
  durableFinal?: MatrixMessageAdapter["durableFinal"];
  lifecycle?: NonNullable<MatrixMessageAdapter["send"]>["lifecycle"];
  outbound?: Partial<ChannelOutboundAdapter>;
}) {
  const messageSendText = vi.fn<MatrixMessageTextSender>(async () =>
    createMatrixMessageSendResult(params.messageId),
  );
  setMatrixMessageAdapter(
    {
      id: "matrix",
      ...(params.durableFinal ? { durableFinal: params.durableFinal } : {}),
      send: { ...(params.lifecycle ? { lifecycle: params.lifecycle } : {}), text: messageSendText },
    },
    params.outbound,
  );
  return messageSendText;
}

type MatrixDeliveryArgs = Omit<DeliverOutboundArgs, "cfg" | "channel" | "to" | "payloads"> &
  Partial<Pick<DeliverOutboundArgs, "cfg" | "to" | "payloads">>;

function deliverMatrix(params: MatrixDeliveryArgs) {
  return deliverOutboundPayloads({
    cfg: {},
    channel: "matrix",
    to: "!room:example",
    payloads: [{ text: "hello" }],
    ...params,
  });
}

function flushDiagnosticEvents() {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

async function runBestEffortPartialFailureDelivery() {
  const sendMatrix = vi
    .fn()
    .mockRejectedValueOnce(new Error("fail"))
    .mockResolvedValueOnce({ messageId: "m2", roomId: "!room:example" });
  const onError = vi.fn();
  const cfg: OpenClawConfig = {};
  const results = await deliverMatrix({
    cfg,
    payloads: [{ text: "a" }, { text: "b" }],
    deps: { matrix: sendMatrix },
    bestEffort: true,
    onError,
  });
  return { sendMatrix, onError, results };
}

describe("deliverOutboundPayloads", () => {
  let expectedQueueStateDir: string;

  beforeAll(async () => {
    ({
      deliverOutboundPayloads,
      deliverOutboundPayloadsInternal,
      resolveOutboundDurableFinalDeliverySupport,
    } = await import("./deliver.js"));
  });

  beforeEach(() => {
    expectedQueueStateDir = resolveStateDir();
    resetDiagnosticEventsForTest();
    setActivePluginRegistry(defaultRegistry);
    vi.clearAllMocks();
    hookMocks.runner.hasHooks.mockReturnValue(false);
    hookMocks.runner.runMessageSending.mockResolvedValue(undefined);
    hookMocks.runner.runReplyPayloadSending.mockImplementation(async (event) => ({
      payload: event.payload,
    }));
    hookMocks.runner.runMessageSent.mockResolvedValue(undefined);
    internalHookMocks.createInternalHookEvent.mockImplementation(createInternalHookEventPayload);
    queueMocks.enqueueDelivery.mockResolvedValue("mock-queue-id");
    queueMocks.enqueueDeliveryOnce.mockImplementation(async (_params, id) => ({
      id,
      created: true,
    }));
    queueMocks.enqueuePreparedDeliveryOnce.mockImplementation(async (_params, id) => ({
      id,
      created: true,
    }));
    queueMocks.loadPendingDelivery.mockResolvedValue(null);
    queueMocks.findDeliveryIntentOwner.mockResolvedValue(null);
    queueMocks.claimReusableDeliveryPlatformSendAttempt.mockResolvedValue("mock-producer-claim");
    queueMocks.renewDeliveryPlatformSendLease.mockImplementation(async () => Date.now() + 30_000);
    queueMocks.withStableDeliveryPreparation.mockReset();
    queueMocks.withStableDeliveryPreparation.mockImplementation(
      async (params: {
        id: string;
        run: (owner: {
          current: () => Promise<Record<string, unknown>>;
          beforeFirstModifier: () => Promise<void>;
          markPrepared: () => Promise<void>;
          markPublished: () => void;
        }) => Promise<unknown>;
      }) => {
        if (await queueMocks.findDeliveryIntentOwner()) {
          return { status: "existing" };
        }
        const entry = {
          id: params.id,
          enqueuedAt: 0,
          retryCount: 0,
          attemptCount: 0,
          preparationState: "claimed",
        };
        return {
          status: "claimed",
          value: await params.run({
            current: async () => entry,
            beforeFirstModifier: async () => {
              entry.preparationState = "modifiers_started";
            },
            markPrepared: async () => {
              entry.preparationState = "prepared";
            },
            markPublished: () => {},
          }),
        };
      },
    );
    queueMocks.ackDelivery.mockReset().mockResolvedValue(undefined);
    queueMocks.failDelivery.mockResolvedValue(undefined);
    queueMocks.failDeliveryAfterPlatformSend.mockResolvedValue(undefined);
    queueMocks.failDeliveryBeforePlatformSend.mockResolvedValue(undefined);
    queueMocks.moveToFailed.mockResolvedValue([]);
    queueMocks.markDeliveryPlatformOutcomeUnknown.mockResolvedValue(undefined);
    queueMocks.markDeliveryPlatformSendAttemptStarted.mockResolvedValue(undefined);
    queueMocks.markDeliveryPlatformSendDispatched.mockResolvedValue(undefined);
    queueMocks.withActiveDeliveryClaim.mockImplementation(async (_entryId, fn) => ({
      status: "claimed",
      value: await fn(),
    }));
  });

  afterEach(() => {
    resetDiagnosticEventsForTest();
    setActivePluginRegistry(emptyRegistry);
  });

  it.each([
    {
      name: "missing reconciler",
      reconciler: false,
      kinds: undefined,
      media: false,
      batch: false,
    },
    {
      name: "heterogeneous batch missing text",
      reconciler: true,
      kinds: { media: true, batch: true },
      media: true,
      batch: true,
    },
  ])(
    "validates required unknown-send recovery: $name",
    async ({ reconciler, kinds, media, batch }) => {
      installMatrixTextMessageAdapter({
        messageId: "message",
        durableFinal: {
          capabilities: {
            text: true,
            ...(reconciler ? { media: true } : {}),
            ...(batch ? { batch: true } : {}),
            reconcileUnknownSend: true,
          },
          ...(reconciler
            ? { reconcileUnknownSend: async () => ({ status: "not_sent" as const }) }
            : {}),
          reconcileUnknownSendKinds: kinds,
        },
        ...(!batch
          ? {
              outbound: {
                deliveryMode: "direct" as const,
                sendText: async () => ({ channel: "matrix", messageId: "outbound" }),
              },
            }
          : {}),
      });
      await expect(
        resolveOutboundDurableFinalDeliverySupport({
          cfg: {},
          channel: "matrix",
          requirements: {
            text: true,
            ...(media ? { media: true } : {}),
            ...(batch ? { batch: true } : {}),
            reconcileUnknownSend: true,
          },
        }),
      ).resolves.toEqual({
        ok: false,
        reason: "capability_mismatch",
        capability: "reconcileUnknownSend",
      });
    },
  );

  it("runs message adapter send lifecycle after durable intent and before platform send", async () => {
    const order: string[] = [];
    queueMocks.enqueueDelivery.mockImplementationOnce(async () => {
      order.push("queue");
      return "queue-1";
    });
    queueMocks.ackDelivery.mockImplementationOnce(async () => {
      order.push("ack");
    });
    queueMocks.markDeliveryPlatformOutcomeUnknown.mockImplementationOnce(async () => {
      order.push("mark-unknown");
    });
    queueMocks.markDeliveryPlatformSendDispatched.mockImplementationOnce(async () => {
      order.push("dispatch");
    });
    completionMocks.completeDurableDelivery.mockImplementationOnce(() => {
      order.push("complete");
    });
    const messageSendText = vi.fn(async (ctx: ChannelMessageSendTextContext) => {
      order.push("send");
      await ctx.onPlatformSendDispatch?.();
      return createMatrixMessageSendResult("message-adapter-1");
    });
    const beforeSendAttempt = vi.fn(() => {
      order.push("before");
      return "pending-1";
    });
    const afterSendSuccess = vi.fn(
      (ctx: { attemptToken?: unknown; result: { messageId?: string } }) => {
        order.push(`after:${String(ctx.attemptToken)}:${ctx.result.messageId ?? ""}`);
      },
    );
    const afterCommit = vi.fn((ctx: { attemptToken?: unknown; result: { messageId?: string } }) => {
      order.push(`commit:${String(ctx.attemptToken)}:${ctx.result.messageId ?? ""}`);
    });
    setMatrixMessageAdapter({
      id: "matrix",
      durableFinal: {
        automaticUnknownSendReconciliation: true,
        capabilities: {
          text: true,
          reconcileUnknownSend: true,
          afterSendSuccess: true,
          afterCommit: true,
        },
        reconcileUnknownSendKinds: { text: true },
        reconcileUnknownSend: async () => ({ status: "not_sent" }),
      },
      send: {
        lifecycle: { beforeSendAttempt, afterSendSuccess, afterCommit },
        text: messageSendText,
      },
    });
    const results = await deliverMatrix({
      queuePolicy: "required",
      deliveryCompletion: {
        kind: "conversation",
        agentId: "main",
        operationId: "operation-1",
        routeFingerprint: "route-1",
      },
      onDeliveryAttempt: async () => {},
    });

    expect(order).toEqual([
      "queue",
      "before",
      "send",
      "dispatch",
      "after:pending-1:message-adapter-1",
      "mark-unknown",
      "complete",
      "ack",
      "commit:pending-1:message-adapter-1",
    ]);
    expect(beforeSendAttempt).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "text",
        to: "!room:example",
        text: "hello",
        deliveryQueueId: "queue-1",
      }),
    );
    expect(queueMocks.markDeliveryPlatformSendDispatched).toHaveBeenCalledWith(
      "queue-1",
      expectedQueueStateDir,
      expect.objectContaining({ replyToId: undefined, threadId: undefined }),
    );
    expect(queueMocks.markDeliveryPlatformSendDispatched).toHaveBeenCalledOnce();
    expect(afterSendSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "text",
        attemptToken: "pending-1",
        result: expect.objectContaining({ messageId: "message-adapter-1" }),
      }),
    );
    expect(afterCommit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "text",
        attemptToken: "pending-1",
        result: expect.objectContaining({ messageId: "message-adapter-1" }),
      }),
    );
    expect(results[0]?.channel).toBe("matrix");
    expect(results[0]?.messageId).toBe("message-adapter-1");
  });

  it("forwards cancellation to formatted media sends", async () => {
    const abortController = new AbortController();
    const observedSignals: Array<AbortSignal | undefined> = [];
    setTestOutbound({
      deliveryCapabilities: { durableFinal: { text: true, media: true } },
      sendFormattedMedia: async ({ abortSignal }) => {
        observedSignals.push(abortSignal);
        abortController.abort();
        throw new DOMException("operator canceled delivery", "AbortError");
      },
    });
    await expect(
      deliverMatrix({
        payloads: [{ text: "hello", mediaUrl: "https://example.com/image.png" }],
        abortSignal: abortController.signal,
        queuePolicy: "required",
        skipQueue: false,
      }),
    ).rejects.toThrow("operator canceled delivery");
    expect(observedSignals).toHaveLength(1);
    expect(observedSignals[0]?.aborted).toBe(true);
  });

  it("revalidates before direct adapter handoff when the adapter ignores the dispatch callback", async () => {
    const enteredPreflight = createDeferredCore();
    const resumePreflight = createDeferredCore();
    const messageSendText = installMatrixTextMessageAdapter({
      messageId: "must-not-send",
      lifecycle: {
        beforeSendAttempt: async () => {
          enteredPreflight.resolve();
          await resumePreflight.promise;
        },
      },
    });
    const onPlatformSendDispatch = vi.fn(async () => {
      throw new Error("turn authority closed");
    });

    const delivery = deliverMatrix({ skipQueue: true, onPlatformSendDispatch });
    await enteredPreflight.promise;
    resumePreflight.resolve();

    await expect(delivery).rejects.toThrow("turn authority closed");
    expect(messageSendText).not.toHaveBeenCalled();
  });

  it("synchronously revalidates after the awaited handoff and before adapter invocation", async () => {
    const messageSendText = installMatrixTextMessageAdapter({ messageId: "must-not-send" });
    let writerIsCurrent = true;

    await expect(
      deliverMatrix({
        skipQueue: true,
        onPlatformSendDispatch: async () => {
          await Promise.resolve();
          writerIsCurrent = false;
        },
        assertDirectAdapterHandoff: () => {
          if (!writerIsCurrent) {
            throw new Error("turn authority closed after awaited handoff");
          }
        },
      }),
    ).rejects.toThrow("turn authority closed after awaited handoff");
    expect(messageSendText).not.toHaveBeenCalled();
  });

  it("never falls back to fresh modifiers after another preparation owner wins", async () => {
    queueMocks.withStableDeliveryPreparation.mockResolvedValueOnce({ status: "existing" });
    queueMocks.loadPendingDelivery.mockResolvedValueOnce(null);
    queueMocks.findDeliveryIntentOwner.mockResolvedValueOnce(null);
    hookMocks.runner.hasHooks.mockImplementation((name?: string) => name === "message_sending");
    const sendMatrix = vi.fn();

    await expect(
      deliverMatrix({
        deps: { matrix: sendMatrix },
        queuePolicy: "required",
        deliveryIntentId: "transitioning-owner",
        reusePendingDeliveryIntent: true,
      }),
    ).rejects.toThrow("Stable delivery intent is already queued: transitioning-owner");
    expect(hookMocks.runner.runMessageSending).not.toHaveBeenCalled();
    expect(sendMatrix).not.toHaveBeenCalled();
  });

  it("serializes stable intent preparation before modifiers can run twice", async () => {
    let active = false;
    queueMocks.withActiveDeliveryClaim.mockImplementation(async (_entryId, fn) => {
      if (active) {
        return { status: "claimed-by-other-owner" };
      }
      active = true;
      try {
        return { status: "claimed", value: await fn() };
      } finally {
        active = false;
      }
    });
    hookMocks.runner.hasHooks.mockImplementation((name?: string) => name === "message_sending");
    let releaseModifier: (() => void) | undefined;
    hookMocks.runner.runMessageSending.mockImplementationOnce(
      async () =>
        await new Promise<undefined>((resolve) => {
          releaseModifier = () => resolve(undefined);
        }),
    );
    const sendMatrix = vi.fn().mockResolvedValue({ messageId: "stable-1" });
    const params = {
      deps: { matrix: sendMatrix },
      queuePolicy: "required" as const,
      deliveryIntentId: "operation-concurrent",
    };

    const first = deliverMatrix(params);
    await vi.waitFor(() => expect(hookMocks.runner.runMessageSending).toHaveBeenCalledOnce());
    expect(queueMocks.enqueueDeliveryOnce).not.toHaveBeenCalled();
    await expect(deliverMatrix(params)).rejects.toThrow(
      "Stable delivery intent is already queued: operation-concurrent",
    );
    expect(hookMocks.runner.runMessageSending).toHaveBeenCalledOnce();
    releaseModifier?.();
    await expect(first).resolves.toHaveLength(1);
    expect(sendMatrix).toHaveBeenCalledOnce();
  });

  it("cancels at the awaited modifier checkpoint before policy runs", async () => {
    const checkpoint = createDeferredCore();
    const entered = createDeferredCore();
    const controller = new AbortController();
    hookMocks.runner.hasHooks.mockImplementation(
      (name?: string) => name === "reply_payload_sending" || name === "message_sending",
    );
    const pending = prepareOutboundPayloadBatch(
      {
        cfg: {},
        channel: "matrix",
        to: "!room:example",
        payloads: [{ text: "prepared" }],
        deps: { matrix: vi.fn() },
        abortSignal: controller.signal,
        replyPayloadSendingHook: { kind: "final", context: { channelId: "matrix" } },
      },
      {
        onBeforeFirstModifier: () => {
          entered.resolve();
          return checkpoint.promise;
        },
      },
    );
    const outcome = pending.then(
      (batch) => ({ batch, error: undefined }),
      (error: unknown) => ({ batch: undefined, error }),
    );
    await entered.promise;
    await waitForImmediate();
    const callsBeforeCheckpoint = hookMocks.runner.runReplyPayloadSending.mock.calls.length;
    controller.abort();
    checkpoint.resolve();
    const result = await outcome;
    expect(callsBeforeCheckpoint).toBe(0);
    expect(result.error).toBeInstanceOf(Error);
    expect(hookMocks.runner.runReplyPayloadSending).not.toHaveBeenCalled();
    expect(hookMocks.runner.runMessageSending).not.toHaveBeenCalled();
  });

  registerOutboundPreparationMetadataTests({
    matrixChunkConfig,
    matrixOutboundForTest,
    setTestOutbound,
    hookMocks,
  });

  it("revalidates conversation authority after queue admission and before the adapter", async () => {
    const order: string[] = [];
    queueMocks.enqueueDelivery.mockImplementationOnce(async () => {
      order.push("queue");
      return "queue-route-authorization";
    });
    const sendMatrix = vi.fn(async () => {
      order.push("send");
      return { messageId: "message-1" };
    });

    await expect(
      deliverMatrix({
        payloads: [{ text: "hello" }],
        deps: { matrix: sendMatrix },
        queuePolicy: "required",
        deliveryCompletion: {
          kind: "conversation",
          agentId: "main",
          operationId: "operation-revoked",
          routeFingerprint: "route-revoked",
        },
        onDeliveryAttempt: async () => {
          order.push("authorize");
          throw new PlatformMessageNotDispatchedError("route was revoked", {
            cause: undefined,
            retryable: false,
          });
        },
      }),
    ).rejects.toThrow("route was revoked");

    expect(order).toEqual(["queue", "authorize"]);
    expect(sendMatrix).not.toHaveBeenCalled();
  });

  it("revalidates persisted session writer authority after queue admission", async () => {
    const messageSendText = installMatrixTextMessageAdapter({
      messageId: "must-not-send",
      durableFinal: { capabilities: { text: true } },
    });

    await expect(
      deliverMatrix({
        deliveryCompletion: {
          kind: "pending-final",
          deliveryId: "delivery-stale-writer",
          intentId: "intent-stale-writer",
          sessionId: "session-stale-writer",
          sessionKey: "agent:main:matrix:room:stale-writer",
          storePath: "/tmp/openclaw-missing-stale-writer.sqlite",
          sessionWriterDeliveryAuthority: {
            agentId: "main",
            expectedLifecycleRevision: "revision-old",
            expectedSessionId: "session-stale-writer",
            expectedWriterRunId: "run-old",
            sessionKey: "agent:main:matrix:room:stale-writer",
            storePath: "/tmp/openclaw-missing-stale-writer.sqlite",
          },
        },
      }),
    ).rejects.toThrow("Session writer changed before final reply delivery");

    expect(queueMocks.enqueueDelivery).toHaveBeenCalledOnce();
    expect(messageSendText).not.toHaveBeenCalled();
  });

  it("persists provider no-send suppression before ack", async () => {
    const order: string[] = [];
    queueMocks.enqueueDelivery.mockImplementationOnce(async () => {
      order.push("queue");
      return "queue-suppressed";
    });
    completionMocks.suppressDurableDelivery.mockImplementationOnce(() => {
      order.push("suppress");
    });
    queueMocks.ackDelivery.mockImplementationOnce(async () => {
      order.push("ack");
    });
    const sendMatrix = vi
      .fn()
      .mockResolvedValue({ channel: "matrix", messageId: "", outcome: "not_sent" });
    setTestOutbound({ sendText: sendMatrix });

    const results = await deliverMatrix({
      payloads: [{ text: "---" }],
      deps: { matrix: sendMatrix },
      deliveryCompletion: {
        kind: "conversation",
        agentId: "main",
        operationId: "operation-suppressed",
        routeFingerprint: "route-suppressed",
      },
      onDeliveryAttempt: async () => {},
    });

    expect(results).toEqual([]);
    expect(sendMatrix).toHaveBeenCalledOnce();
    expect(order).toEqual(["queue", "suppress", "ack"]);
    expect(queueMocks.failDeliveryAfterPlatformSend).not.toHaveBeenCalled();
    expect(completionMocks.failDurableDelivery).not.toHaveBeenCalled();
  });

  it("rejects provider-blocked deferred delivery before queue creation or platform work", async () => {
    const admitDeferredDelivery = vi.fn(() => ({
      status: "permanent_rejection" as const,
      reason: "unsupported_enterprise_slack_delivery",
    }));
    const messageSendText = vi.fn();
    setMatrixMessageAdapter({
      id: "matrix",
      durableFinal: { admitDeferredDelivery },
      send: { text: messageSendText },
    });

    const request = {
      cfg: {},
      channel: "matrix" as const,
      to: "!room:example",
      accountId: "enterprise",
      payloads: [{ text: "blocked" }],
    };
    await expect(deliverOutboundPayloads(request)).rejects.toThrow(
      "unsupported_enterprise_slack_delivery",
    );
    await expect(deliverOutboundPayloads({ ...request, skipQueue: true })).rejects.toThrow(
      "unsupported_enterprise_slack_delivery",
    );

    expect(admitDeferredDelivery).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: "enterprise",
        channel: "matrix",
        phase: "live",
        to: "!room:example",
      }),
    );
    expect(queueMocks.enqueueDelivery).not.toHaveBeenCalled();
    expect(admitDeferredDelivery).toHaveBeenCalledTimes(2);
    expect(messageSendText).not.toHaveBeenCalled();
    expect(hookMocks.runner.runMessageSending).not.toHaveBeenCalled();
  });

  it("rejects explicitly reconciled multi-payload sends before enqueue or platform I/O", async () => {
    const messageSendText = vi.fn();
    setMatrixMessageAdapter({
      id: "matrix",
      durableFinal: {
        capabilities: { text: true, reconcileUnknownSend: true },
        reconcileUnknownSendKinds: { text: true },
        reconcileUnknownSend: async () => ({ status: "not_sent" }),
      },
      send: { text: messageSendText },
    });

    await expect(
      deliverMatrix({
        payloads: [{ text: "first" }, { text: "second" }],
        queuePolicy: "required",
        requireUnknownSendReconciliation: true,
      }),
    ).rejects.toThrow(/unknown-send reconciliation requires exactly one payload/);
    expect(queueMocks.enqueueDelivery).not.toHaveBeenCalled();
    expect(messageSendText).not.toHaveBeenCalled();
  });

  it("preserves a whole media list for declared message payload transport", async () => {
    const mediaUrls = ["https://example.com/first.png", "https://example.com/second.png"];
    const receipt = createMessageReceiptFromOutboundResults({
      results: [{ messageId: "media-1" }, { messageId: "media-2" }],
      kind: "media",
    });
    const sendPayload = vi.fn(
      async (_ctx: Pick<Parameters<OutboundPayloadSender>[0], "payload">) => ({
        channel: "matrix" as const,
        messageId: "media-2",
        receipt,
      }),
    );
    const sendMedia = vi.fn<OutboundMediaSender>(async () => ({
      channel: "matrix",
      messageId: "single",
    }));
    setMatrixGroupedMediaAdapter({ sendPayload, sendMedia });
    const onPayloadDeliveryOutcome = vi.fn();

    const results = await deliverMatrix({
      payloads: [{ text: "caption", mediaUrls }],
      skipQueue: true,
      onPayloadDeliveryOutcome,
    });

    expect(sendPayload).toHaveBeenCalledOnce();
    expect(sendPayload).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "payload",
        payload: expect.objectContaining({ text: "caption", mediaUrls }),
      }),
    );
    expect(sendMedia).not.toHaveBeenCalled();
    expect(results[0]?.receipt?.platformMessageIds).toEqual(["media-1", "media-2"]);
    expect(onPayloadDeliveryOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "sent",
        deliveryKind: "media",
      }),
    );

    await deliverMatrix({
      payloads: [{ text: "single caption", mediaUrl: mediaUrls[0] }],
      skipQueue: true,
    });
    expect(sendPayload).toHaveBeenCalledOnce();
    expect(sendMedia).toHaveBeenCalledOnce();
  });

  it("adopts the normalized partial aggregate over grouped progress singletons on failure", async () => {
    const mediaUrls = ["https://example.com/first.png", "https://example.com/second.png"];
    const singleton = (messageId: string) => ({
      channel: "matrix" as const,
      messageId,
      receipt: createMessageReceiptFromOutboundResults({
        results: [{ messageId }],
        kind: "media",
      }),
    });
    const aggregateReceipt = createMessageReceiptFromOutboundResults({
      results: [{ messageId: "media-1" }, { messageId: "media-2" }],
      kind: "media",
    });
    aggregateReceipt.parts = aggregateReceipt.parts.map((part, index) => ({ ...part, index }));
    const failure = new Error("second attachment failed");
    const sendPayload = vi.fn(async (ctx: Parameters<OutboundPayloadSender>[0]) => {
      await ctx.onDeliveryResult?.(singleton("media-1"));
      await ctx.onDeliveryResult?.(singleton("media-2"));
      throw createChannelPartialDeliveryError(failure, {
        messageIds: ["media-1", "media-2"],
        receipt: aggregateReceipt,
        content: "caption",
        visibleReplySent: true,
      });
    });
    setMatrixGroupedMediaAdapter({
      sendPayload,
      sendMedia: vi.fn(async () => ({ channel: "matrix" as const, messageId: "single" })),
    });
    const onPayloadDeliveryOutcome = vi.fn();
    const onDeliveryResult = vi.fn();

    const results = await deliverMatrix({
      payloads: [{ text: "caption", mediaUrls }],
      skipQueue: true,
      bestEffort: true,
      onPayloadDeliveryOutcome,
      onDeliveryResult,
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.messageId).toBe("media-2");
    expect(results[0]?.receipt?.platformMessageIds).toEqual(["media-1", "media-2"]);
    expect(results[0]?.receipt?.parts.map((part) => [part.platformMessageId, part.index])).toEqual([
      ["media-1", 0],
      ["media-2", 1],
    ]);
    expect(onDeliveryResult).toHaveBeenCalledTimes(2);
    expect(onPayloadDeliveryOutcome).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "failed",
        sentBeforeError: true,
        results: [
          expect.objectContaining({
            receipt: expect.objectContaining({
              parts: [
                expect.objectContaining({ platformMessageId: "media-1", index: 0 }),
                expect.objectContaining({ platformMessageId: "media-2", index: 1 }),
              ],
            }),
          }),
        ],
      }),
    );
  });

  it("keeps baseline failure results for non-Matrix partial delivery", async () => {
    const receiptFor = (messageIds: string[]) =>
      createMessageReceiptFromOutboundResults({
        results: messageIds.map((messageId) => ({ messageId })),
        kind: "media",
      });
    const sendPayload = vi.fn(async (ctx: Parameters<OutboundPayloadSender>[0]) => {
      await ctx.onDeliveryResult?.({
        channel: "msteams" as const,
        messageId: "7",
        receipt: receiptFor(["7"]),
      });
      throw createChannelPartialDeliveryError(new Error("second failed"), {
        messageIds: ["7", "8"],
        receipt: receiptFor(["7", "8"]),
        visibleReplySent: true,
      });
    });
    setTestOutbound(
      {
        sendPayload,
        sendMedia: vi.fn(async () => ({ channel: "msteams" as const, messageId: "single" })),
        sendPayloadGroupsMedia: true,
        deliveryCapabilities: { durableFinal: { text: true, media: true, payload: true } },
      },
      "msteams",
    );
    const results = await deliverOutboundPayloads({
      cfg: {},
      channel: "msteams",
      to: "conversation:test",
      payloads: [
        {
          text: "caption",
          mediaUrls: ["https://example.com/first.png", "https://example.com/second.png"],
        },
      ],
      skipQueue: true,
      bestEffort: true,
    });
    expect(results.map((result) => result.receipt?.platformMessageIds)).toEqual([["7"]]);
  });

  it("preserves plain Matrix result identity when a later attachment fails", async () => {
    const sent = ["media-1", "media-2"].map((messageId) => ({
      channel: "matrix" as const,
      messageId,
      receipt: createMessageReceiptFromOutboundResults({
        results: [{ channel: "matrix", messageId }],
        kind: "media" as const,
      }),
    }));
    const sendMedia = vi
      .fn<OutboundMediaSender>()
      .mockResolvedValueOnce(sent[0]!)
      .mockResolvedValueOnce(sent[1]!)
      .mockRejectedValueOnce(new Error("third attachment failed"));
    setTestOutbound({ sendMedia });
    const onDeliveryResult = vi.fn();

    const results = await deliverMatrix({
      payloads: [
        {
          text: "caption",
          mediaUrls: [
            "https://example.com/first.png",
            "https://example.com/second.png",
            "https://example.com/third.png",
          ],
        },
      ],
      skipQueue: true,
      bestEffort: true,
      onDeliveryResult,
    });

    expect(results).toHaveLength(2);
    expect(results[0]).toBe(sent[0]);
    expect(results[1]).toBe(sent[1]);
    expect(results.map((result) => result.receipt?.parts[0]?.index)).toEqual([0, 0]);
    expect(onDeliveryResult.mock.calls.map(([result]) => result)).toEqual(sent);
  });

  it("keeps queued Matrix results out of partial receipt settlement", async () => {
    const sent = ["media-1", "media-2"].map((messageId) => ({
      channel: "matrix" as const,
      messageId,
      receipt: createMessageReceiptFromOutboundResults({
        results: [{ channel: "matrix", messageId }],
        kind: "media" as const,
      }),
    }));
    const sendMedia = vi
      .fn<OutboundMediaSender>()
      .mockResolvedValueOnce(sent[0]!)
      .mockResolvedValueOnce(sent[1]!)
      .mockRejectedValueOnce(
        createChannelPartialDeliveryError(new Error("third attachment failed"), {
          visibleReplySent: true,
          messageIds: ["media-1", "media-2", "media-3"],
          receipt: createMessageReceiptFromOutboundResults({
            results: ["media-1", "media-2", "media-3"].map((messageId) => ({
              channel: "matrix",
              messageId,
            })),
            kind: "media",
          }),
        }),
      );
    setTestOutbound({ sendMedia });

    const results = await deliverMatrix({
      payloads: [
        {
          text: "caption",
          mediaUrls: [
            "https://example.com/first.png",
            "https://example.com/second.png",
            "https://example.com/third.png",
          ],
        },
      ],
      queuePolicy: "required",
      bestEffort: true,
    });

    expect(results).toHaveLength(2);
    expect(results[0]).toBe(sent[0]);
    expect(results[1]).toBe(sent[1]);
    expect(results.map((result) => result.receipt?.parts[0]?.index)).toEqual([0, 0]);
  });

  it.each([
    {
      label: "adds no ids",
      partialIds: ["post-1", "post-2"],
      expectedMessageId: "post-2",
      expectedNotifications: 1,
    },
    {
      label: "adds an id",
      partialIds: ["post-1", "post-2", "post-3"],
      expectedMessageId: "post-3",
      expectedNotifications: 2,
    },
  ])(
    "preserves last-id adapter semantics when partial settlement $label",
    async ({ partialIds, expectedMessageId, expectedNotifications }) => {
      const receiptFor = (messageIds: string[]) =>
        createMessageReceiptFromOutboundResults({
          results: messageIds.map((messageId) => ({ messageId })),
          kind: "text",
        });
      const sendPayload = vi.fn(async (ctx: Parameters<OutboundPayloadSender>[0]) => {
        await ctx.onDeliveryResult?.({
          channel: "matrix" as const,
          messageId: "post-2",
          receipt: receiptFor(["post-1", "post-2"]),
        });
        throw createChannelPartialDeliveryError(new Error("reply chain failed"), {
          messageIds: partialIds,
          receipt: receiptFor(partialIds),
          content: "caption",
          visibleReplySent: true,
        });
      });
      setMatrixGroupedMediaAdapter({
        sendPayload,
        sendMedia: vi.fn(async () => ({ channel: "matrix" as const, messageId: "single" })),
      });
      const onDeliveryResult = vi.fn();

      const results = await deliverMatrix({
        payloads: [
          {
            text: "caption",
            mediaUrls: ["https://example.com/first.png", "https://example.com/second.png"],
          },
        ],
        skipQueue: true,
        bestEffort: true,
        onDeliveryResult,
      });

      expect(results).toHaveLength(1);
      expect(results[0]?.messageId).toBe(expectedMessageId);
      expect(results[0]?.receipt?.platformMessageIds).toEqual(partialIds);
      expect(
        results[0]?.receipt?.parts.map((part) => [part.platformMessageId, part.index]),
      ).toEqual(partialIds.map((messageId, index) => [messageId, index]));
      expect(onDeliveryResult).toHaveBeenCalledTimes(expectedNotifications);
      expect(onDeliveryResult.mock.calls.at(-1)?.[0]?.messageId).toBe(expectedMessageId);
    },
  );

  it.each([
    { reportedMessageId: "post-1", expectedMessageId: "post-1" },
    { reportedMessageId: "post-2", expectedMessageId: "post-3" },
  ])(
    "preserves confirmed ids outside an overlapping partial receipt ($reportedMessageId)",
    async ({ reportedMessageId, expectedMessageId }) => {
      const progressReceipt = {
        primaryPlatformMessageId: "post-1",
        platformMessageIds: ["post-1", "post-2"],
        parts: [
          {
            platformMessageId: "post-1",
            kind: "media" as const,
            index: 0,
            threadId: "thread-1",
            replyToId: "reply-1",
          },
          { platformMessageId: "post-2", kind: "media" as const, index: 1, threadId: "thread-1" },
        ],
        threadId: "thread-1",
        sentAt: 1000,
        sourceResults: [
          { channel: "matrix", messageId: "post-1" },
          { channel: "matrix", messageId: "post-2" },
        ],
      };
      const partialReceipt = {
        primaryPlatformMessageId: "post-2",
        platformMessageIds: ["post-2", "post-3"],
        parts: [
          { platformMessageId: "post-2", kind: "text" as const, index: 0 },
          { platformMessageId: "post-3", kind: "text" as const, index: 1 },
        ],
        sentAt: 2000,
        sourceResults: [
          { channel: "matrix", messageId: "post-2" },
          { channel: "matrix", messageId: "post-3" },
        ],
      };
      const sendPayload = vi.fn(async (ctx: Parameters<OutboundPayloadSender>[0]) => {
        await ctx.onDeliveryResult?.({
          channel: "matrix" as const,
          messageId: reportedMessageId,
          receipt: progressReceipt,
        });
        throw createChannelPartialDeliveryError(new Error("reply chain failed"), {
          messageIds: ["post-2", "post-3"],
          receipt: partialReceipt,
          content: "caption",
          visibleReplySent: true,
        });
      });
      setMatrixGroupedMediaAdapter({
        sendPayload,
        sendMedia: vi.fn(async () => ({ channel: "matrix" as const, messageId: "single" })),
      });
      const onDeliveryResult = vi.fn();

      const results = await deliverMatrix({
        payloads: [
          {
            text: "caption",
            mediaUrls: ["https://example.com/first.png", "https://example.com/second.png"],
          },
        ],
        skipQueue: true,
        bestEffort: true,
        onDeliveryResult,
      });

      expect(results).toHaveLength(1);
      expect(results[0]?.messageId).toBe(expectedMessageId);
      expect(results[0]?.receipt?.primaryPlatformMessageId).toBe("post-1");
      expect(results[0]?.receipt?.platformMessageIds).toEqual(["post-1", "post-2", "post-3"]);
      expect(results[0]?.receipt?.parts).toEqual([
        expect.objectContaining({
          platformMessageId: "post-1",
          kind: "media",
          index: 0,
          threadId: "thread-1",
          replyToId: "reply-1",
        }),
        expect.objectContaining({
          platformMessageId: "post-2",
          kind: "text",
          index: 1,
          threadId: "thread-1",
        }),
        expect.objectContaining({ platformMessageId: "post-3", kind: "text", index: 2 }),
      ]);
      expect(results[0]?.receipt?.threadId).toBe("thread-1");
      expect(results[0]?.receipt?.sourceResults?.map((source) => source.messageId)).toEqual([
        "post-1",
        "post-2",
        "post-3",
      ]);
      expect(onDeliveryResult).toHaveBeenCalledTimes(2);
      expect(onDeliveryResult.mock.calls.at(-1)?.[0]?.messageId).toBe(expectedMessageId);
      expect(onDeliveryResult.mock.calls.at(-1)?.[0]?.receipt?.platformMessageIds).toEqual([
        "post-1",
        "post-2",
        "post-3",
      ]);
    },
  );

  it.each([
    {
      label: "adds an id",
      partialIds: ["post-2", "post-3"],
      expectedIds: ["post-1", "post-2", "post-3"],
      expectedMessageId: "post-3",
      expectedNotifications: 2,
    },
    {
      label: "adds no ids",
      partialIds: ["post-1", "post-2"],
      expectedIds: ["post-1", "post-2"],
      expectedMessageId: "post-2",
      expectedNotifications: 1,
    },
  ])(
    "preserves conflicting recipient evidence for the same id in partial settlement ($label)",
    async ({ partialIds, expectedIds, expectedMessageId, expectedNotifications }) => {
      const sourceFor = (messageId: string, roomId: string) => ({
        channel: "matrix",
        messageId,
        roomId,
        target: { kind: "room" as const, id: roomId },
      });
      const receiptFor = (messageIds: string[], sources: ReturnType<typeof sourceFor>[]) => ({
        primaryPlatformMessageId: messageIds[0],
        platformMessageIds: messageIds,
        parts: messageIds.map((platformMessageId, index) => ({
          platformMessageId,
          kind: "media" as const,
          index,
        })),
        sentAt: 1000,
        sourceResults: sources,
        raw: sources,
      });
      const sendPayload = vi.fn(async (ctx: Parameters<OutboundPayloadSender>[0]) => {
        await ctx.onDeliveryResult?.({
          channel: "matrix" as const,
          messageId: "post-2",
          meta: { progressEvidence: true },
          receipt: receiptFor(
            ["post-1", "post-2"],
            [sourceFor("post-1", "!room:example"), sourceFor("post-2", "!room:example")],
          ),
        });
        throw createChannelPartialDeliveryError(new Error("reply chain failed"), {
          messageIds: partialIds,
          receipt: receiptFor(
            partialIds,
            partialIds.map((messageId) => sourceFor(messageId, "!other:example")),
          ),
          content: "caption",
          visibleReplySent: true,
        });
      });
      setMatrixGroupedMediaAdapter({
        sendPayload,
        sendMedia: vi.fn(async () => ({ channel: "matrix" as const, messageId: "single" })),
      });
      const onDeliveryResult = vi.fn();

      const results = await deliverMatrix({
        payloads: [
          {
            text: "caption",
            mediaUrls: ["https://example.com/first.png", "https://example.com/second.png"],
          },
        ],
        skipQueue: true,
        bestEffort: true,
        onDeliveryResult,
      });

      expect(results).toHaveLength(1);
      expect(results[0]?.messageId).toBe(expectedMessageId);
      expect(results[0]?.meta).toEqual({ progressEvidence: true });
      expect(results[0]?.receipt?.platformMessageIds).toEqual(expectedIds);
      for (const sources of [results[0]?.receipt?.sourceResults, results[0]?.receipt?.raw]) {
        expect(
          sources?.filter((source) => source.messageId === "post-2").map((source) => source.roomId),
        ).toEqual(["!room:example", "!other:example"]);
      }
      expect(onDeliveryResult).toHaveBeenCalledTimes(expectedNotifications);
    },
  );

  it.each(
    [
      { label: "adds no ids", partialIds: ["post-1", "post-2"], expectedNotifications: 2 },
      {
        label: "adds an id",
        partialIds: ["post-1", "post-2", "post-3"],
        expectedNotifications: 3,
      },
    ].flatMap((entry) =>
      [false, true].map((receiptBacked) => Object.assign({}, entry, { receiptBacked })),
    ),
  )(
    "preserves conflicting targets from reported results in partial settlement ($label, receiptBacked=$receiptBacked)",
    async ({ partialIds, expectedNotifications, receiptBacked }) => {
      const reported = [
        {
          channel: "matrix" as const,
          messageId: "post-1",
          target: { kind: "room" as const, id: "!room:example" },
          timestamp: 1000,
        },
        {
          channel: "matrix" as const,
          messageId: "post-2",
          target: { kind: "room" as const, id: "!other:example" },
          toJid: "@other:example",
          timestamp: 2000,
          meta: { progressEvidence: true },
        },
      ];
      const sendPayload = vi.fn(async (ctx: Parameters<OutboundPayloadSender>[0]) => {
        for (const result of reported) {
          await ctx.onDeliveryResult?.(
            receiptBacked
              ? {
                  ...result,
                  receipt: {
                    primaryPlatformMessageId: result.messageId,
                    platformMessageIds: [result.messageId],
                    parts: [
                      { platformMessageId: result.messageId, kind: "media" as const, index: 0 },
                    ],
                    sentAt: result.timestamp,
                  },
                }
              : result,
          );
        }
        throw createChannelPartialDeliveryError(new Error("reply chain failed"), {
          messageIds: partialIds,
          receipt: {
            primaryPlatformMessageId: partialIds[0],
            platformMessageIds: partialIds,
            parts: partialIds.map((platformMessageId, index) => ({
              platformMessageId,
              kind: "media" as const,
              index,
            })),
            sentAt: 3000,
          },
          content: "caption",
          visibleReplySent: true,
        });
      });
      setMatrixGroupedMediaAdapter({
        sendPayload,
        sendMedia: vi.fn(async () => ({ channel: "matrix" as const, messageId: "single" })),
      });
      const onDeliveryResult = vi.fn();

      const results = await deliverMatrix({
        payloads: [
          {
            text: "caption",
            mediaUrls: ["https://example.com/first.png", "https://example.com/second.png"],
          },
        ],
        skipQueue: true,
        bestEffort: true,
        onDeliveryResult,
      });

      expect(results).toHaveLength(1);
      expect(results[0]?.target).toEqual({ kind: "room", id: "!room:example" });
      expect(results[0]?.messageId).toBe(partialIds.at(-1));
      expect(results[0]?.receipt?.platformMessageIds).toEqual(partialIds);
      expect(results[0]?.receipt?.sourceResults).toEqual(reported);
      expect(results[0]?.receipt?.raw).toEqual(reported);
      expect(onDeliveryResult).toHaveBeenCalledTimes(expectedNotifications);
    },
  );

  it("settles partial delivery with cyclic and BigInt metadata on id-less sources", async () => {
    const cyclicMeta: Record<string, unknown> = {};
    cyclicMeta.self = cyclicMeta;
    const receiptFor = (
      messageIds: string[],
      sources: Array<{
        channel: string;
        messageId?: string;
        meta?: Record<string, unknown>;
      }>,
    ) => ({
      primaryPlatformMessageId: messageIds[0],
      platformMessageIds: messageIds,
      parts: messageIds.map((platformMessageId, index) => ({
        platformMessageId,
        kind: "media" as const,
        index,
      })),
      sentAt: 1000,
      sourceResults: sources,
      raw: sources,
    });
    const sendPayload = vi.fn(async (ctx: Parameters<OutboundPayloadSender>[0]) => {
      await ctx.onDeliveryResult?.({
        channel: "matrix" as const,
        messageId: "post-2",
        receipt: receiptFor(
          ["post-1", "post-2"],
          [
            { channel: "matrix", messageId: "post-1" },
            { channel: "matrix", messageId: "post-2" },
            { channel: "matrix", meta: cyclicMeta },
          ],
        ),
      });
      throw createChannelPartialDeliveryError(new Error("reply chain failed"), {
        messageIds: ["post-2", "post-3"],
        receipt: receiptFor(
          ["post-2", "post-3"],
          [
            { channel: "matrix", messageId: "post-2" },
            { channel: "matrix", messageId: "post-3" },
            { channel: "matrix", meta: { count: 10n } },
          ],
        ),
        content: "caption",
        visibleReplySent: true,
      });
    });
    setMatrixGroupedMediaAdapter({
      sendPayload,
      sendMedia: vi.fn(async () => ({ channel: "matrix" as const, messageId: "single" })),
    });
    const onPayloadDeliveryOutcome = vi.fn();

    const results = await deliverMatrix({
      payloads: [
        {
          text: "caption",
          mediaUrls: ["https://example.com/first.png", "https://example.com/second.png"],
        },
      ],
      skipQueue: true,
      bestEffort: true,
      onPayloadDeliveryOutcome,
    });

    expect(results).toHaveLength(1);
    expect(results[0]?.receipt?.platformMessageIds).toEqual(["post-1", "post-2", "post-3"]);
    for (const sources of [results[0]?.receipt?.sourceResults, results[0]?.receipt?.raw]) {
      const idLessMetas = sources
        ?.filter((source) => !source.messageId)
        .map((source) => source.meta);
      expect(idLessMetas).toHaveLength(2);
      expect(idLessMetas?.[0]).toBe(cyclicMeta);
      expect(idLessMetas?.[1]).toEqual({ count: 10n });
    }
    expect(onPayloadDeliveryOutcome).toHaveBeenCalledWith(
      expect.objectContaining({ status: "failed", sentBeforeError: true }),
    );
  });

  it.each([true, false])(
    "keeps partial settlement when reporting recovered ids rejects (bestEffort=%s)",
    async (bestEffort) => {
      const receiptFor = (messageIds: string[]) =>
        createMessageReceiptFromOutboundResults({
          results: messageIds.map((messageId) => ({ messageId })),
          kind: "text",
        });
      const originalError = new Error("reply chain failed");
      const sendPayload = vi.fn(async (ctx: Parameters<OutboundPayloadSender>[0]) => {
        await ctx.onDeliveryResult?.({
          channel: "matrix" as const,
          messageId: "post-2",
          receipt: receiptFor(["post-1", "post-2"]),
        });
        throw createChannelPartialDeliveryError(originalError, {
          messageIds: ["post-1", "post-2", "post-3"],
          receipt: receiptFor(["post-1", "post-2", "post-3"]),
          content: "caption",
          visibleReplySent: true,
        });
      });
      setMatrixGroupedMediaAdapter({
        sendPayload,
        sendMedia: vi.fn(async () => ({ channel: "matrix" as const, messageId: "single" })),
      });
      const onDeliveryResult = vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("result observer failed"));
      const onPayloadDeliveryOutcome = vi.fn();
      const onError = vi.fn();
      const delivery = deliverMatrix({
        payloads: [
          {
            text: "caption",
            mediaUrls: ["https://example.com/first.png", "https://example.com/second.png"],
          },
        ],
        skipQueue: true,
        bestEffort,
        onDeliveryResult,
        onPayloadDeliveryOutcome,
        onError,
      });

      let results;
      if (bestEffort) {
        results = await delivery;
        expect(onError).toHaveBeenCalledWith(
          expect.objectContaining({ message: "reply chain failed", cause: originalError }),
          expect.objectContaining({ text: "caption" }),
        );
      } else {
        const thrown = await delivery.catch((error: unknown) => error);
        expect(thrown).toMatchObject({
          message: "reply chain failed",
          cause: { message: "reply chain failed", cause: originalError },
        });
        results = (thrown as { results: typeof results }).results;
        expect(onError).not.toHaveBeenCalled();
      }

      expect(results).toHaveLength(1);
      expect(results?.[0]?.messageId).toBe("post-3");
      expect(results?.[0]?.receipt?.platformMessageIds).toEqual(["post-1", "post-2", "post-3"]);
      expect(onDeliveryResult).toHaveBeenCalledTimes(2);
      expect(onPayloadDeliveryOutcome).toHaveBeenCalledWith(
        expect.objectContaining({
          status: "failed",
          error: expect.objectContaining({
            message: "reply chain failed",
            cause: originalError,
          }),
          sentBeforeError: true,
          results: [
            expect.objectContaining({
              messageId: "post-3",
              receipt: expect.objectContaining({
                platformMessageIds: ["post-1", "post-2", "post-3"],
              }),
            }),
          ],
        }),
      );
      expect(logMocks.warn).toHaveBeenCalledWith(
        "Outbound delivery-result observer failed after platform send.",
        expect.objectContaining({ channel: "matrix", error: "result observer failed" }),
      );
    },
  );

  it("groups mixed Matrix attachments only for non-durable delivery", async () => {
    const mediaUrls = ["https://example.com/missing.png", "https://example.com/good.png"];
    const missing = Object.assign(new Error("missing attachment"), { status: 404 });
    const install = () => {
      const attemptedMedia: string[] = [];
      const sendMedia = vi.fn<OutboundMediaSender>(async ({ mediaUrl }) => {
        attemptedMedia.push(mediaUrl!);
        if (mediaUrl === mediaUrls[0]) {
          throw missing;
        }
        return { channel: "matrix", messageId: "good" };
      });
      const sendPayload = vi.fn<OutboundPayloadSender>(async (ctx) => {
        const accepted: Array<{ channel: "matrix"; messageId: string }> = [];
        for (const mediaUrl of ctx.payload.mediaUrls ?? []) {
          const result =
            mediaUrl === mediaUrls[0]
              ? { channel: "matrix" as const, messageId: "missing-notice" }
              : { channel: "matrix" as const, messageId: "good" };
          accepted.push(result);
          await ctx.onDeliveryResult?.({
            ...result,
            receipt: createMessageReceiptFromOutboundResults({
              results: [result],
              kind: "media",
            }),
          });
        }
        const receipt = createMessageReceiptFromOutboundResults({
          results: accepted,
          kind: "media",
        });
        receipt.parts = receipt.parts.map((part, index) => ({ ...part, index }));
        return { channel: "matrix", messageId: "good", receipt };
      });
      setMatrixGroupedMediaAdapter({ sendPayload, sendMedia });
      return { attemptedMedia, sendMedia, sendPayload };
    };

    const nonDurable = install();
    const results = await deliverMatrix({
      payloads: [{ text: "caption", mediaUrls }],
      skipQueue: true,
    });
    expect(nonDurable.sendPayload).toHaveBeenCalledOnce();
    expect(nonDurable.sendPayload).toHaveBeenCalledWith(
      expect.objectContaining({
        deliveryQueueId: undefined,
        queuedDelivery: false,
        payload: expect.objectContaining({ mediaUrls }),
      }),
    );
    expect(nonDurable.sendMedia).not.toHaveBeenCalled();
    expect(results[0]?.receipt?.platformMessageIds).toEqual(["missing-notice", "good"]);

    const queued = install();
    await expect(
      deliverMatrix({
        payloads: [{ text: "caption", mediaUrls }],
        queuePolicy: "required",
      }),
    ).rejects.toThrow("missing attachment");
    expect(queueMocks.enqueueDelivery).toHaveBeenCalled();
    expect(queued.sendPayload).not.toHaveBeenCalled();
    expect(queued.attemptedMedia).toEqual([mediaUrls[0]]);
    expect(queued.sendMedia).toHaveBeenCalledWith(
      expect.objectContaining({ deliveryQueueId: "mock-queue-id", queuedDelivery: true }),
    );

    const queuedWithoutReconciliation = install();
    await expect(
      deliverMatrix({
        payloads: [{ text: "caption", mediaUrls }],
        queuePolicy: "required",
        requireUnknownSendReconciliation: false,
      }),
    ).rejects.toMatchObject({ cause: missing, results: [], sentBeforeError: false });
    expect(queuedWithoutReconciliation.sendPayload).not.toHaveBeenCalled();
    expect(queuedWithoutReconciliation.attemptedMedia).toEqual([mediaUrls[0]]);
    expect(queuedWithoutReconciliation.sendMedia).toHaveBeenCalledWith(
      expect.objectContaining({ deliveryQueueId: undefined, queuedDelivery: true }),
    );

    const nonMatrix = install();
    setTestOutbound(
      {
        sendPayload: nonMatrix.sendPayload,
        sendMedia: nonMatrix.sendMedia,
        sendPayloadGroupsMedia: true,
      },
      "msteams",
    );
    await expect(
      deliverOutboundPayloads({
        cfg: {},
        channel: "msteams",
        to: "conversation:test",
        payloads: [{ text: "caption", mediaUrls }],
        skipQueue: true,
      }),
    ).rejects.toThrow("missing attachment");
    expect(nonMatrix.sendPayload).not.toHaveBeenCalled();
    expect(nonMatrix.attemptedMedia).toEqual([mediaUrls[0]]);
  });

  it.each(["cancellation", "owner loss"])(
    "stops a payload-capable channel's media sequence after %s without group opt-in",
    async (stop) => {
      const firstSendStarted = createDeferredCore();
      const finishFirstSend = createDeferredCore();
      const abortController = new AbortController();
      let ownerIsCurrent = true;
      let acceptedUploads = 0;
      const sendMedia = vi.fn<OutboundMediaSender>(async ({ mediaUrl }) => {
        if (mediaUrl === "https://example.com/first.png") {
          firstSendStarted.resolve();
          await finishFirstSend.promise;
        }
        return { channel: "msteams", messageId: `media-${++acceptedUploads}` };
      });
      const sendPayload = vi.fn<OutboundPayloadSender>(async (ctx) => {
        const first = await sendMedia({ ...ctx, mediaUrl: "https://example.com/first.png" });
        await ctx.onDeliveryResult?.(first);
        return await sendMedia({ ...ctx, text: "", mediaUrl: "https://example.com/second.png" });
      });
      setTestOutbound(
        {
          sendMedia,
          sendPayload,
          deliveryCapabilities: { durableFinal: { text: true, media: true, payload: true } },
        },
        "msteams",
      );
      const delivery = deliverOutboundPayloads({
        cfg: {},
        channel: "msteams",
        to: "conversation:test",
        payloads: [
          {
            text: "caption",
            mediaUrls: ["https://example.com/first.png", "https://example.com/second.png"],
          },
        ],
        skipQueue: true,
        abortSignal: abortController.signal,
        assertDirectAdapterHandoff: () => {
          if (!ownerIsCurrent) {
            throw new Error("delivery owner closed");
          }
        },
      });
      const outcome = delivery.then(
        () => "sent",
        (error: unknown) => error,
      );
      await firstSendStarted.promise;
      if (stop === "cancellation") {
        abortController.abort();
      } else {
        ownerIsCurrent = false;
      }
      finishFirstSend.resolve();

      expect(await outcome).toMatchObject({
        message: expect.stringContaining(
          stop === "cancellation" ? "Operation aborted" : "delivery owner closed",
        ),
      });
      expect(sendMedia).toHaveBeenCalledOnce();
      expect(sendPayload).not.toHaveBeenCalled();
    },
  );

  it("keeps an explicitly reconciled send retryable when dispatch state cannot persist", async () => {
    queueMocks.markDeliveryPlatformSendDispatched.mockRejectedValueOnce(
      new Error("dispatch state unavailable"),
    );
    const platformSend = vi.fn();
    const messageSendText = vi.fn(async (ctx: ChannelMessageSendTextContext) => {
      await ctx.onPlatformSendDispatch?.();
      platformSend();
      return createMatrixMessageSendResult("message-adapter-1");
    });
    setMatrixMessageAdapter({
      id: "matrix",
      durableFinal: {
        capabilities: { text: true, reconcileUnknownSend: true },
        reconcileUnknownSendKinds: { text: true },
        reconcileUnknownSend: async () => ({ status: "not_sent" }),
      },
      send: { text: messageSendText },
    });

    await expect(
      deliverMatrix({
        queuePolicy: "required",
        requireUnknownSendReconciliation: true,
      }),
    ).rejects.toThrow("dispatch state unavailable");
    expect(platformSend).not.toHaveBeenCalled();
    expect(queueMocks.markDeliveryPlatformSendAttemptStarted).not.toHaveBeenCalled();
    expect(queueMocks.markDeliveryPlatformOutcomeUnknown).not.toHaveBeenCalled();
    expect(queueMocks.failDelivery).toHaveBeenCalledWith(
      "mock-queue-id",
      "dispatch state unavailable",
    );
  });

  it("rejects a required send before platform I/O when hooks change its reconciliable shape", async () => {
    hookMocks.runner.hasHooks.mockImplementation(
      (hookName?: string) => hookName === "reply_payload_sending",
    );
    hookMocks.runner.runReplyPayloadSending.mockResolvedValueOnce({
      payload: { text: "hook media", mediaUrl: "https://example.com/hook.png" },
    });
    const sendText = vi.fn();
    const sendMedia = vi.fn();
    setMatrixMessageAdapter({
      id: "matrix",
      durableFinal: {
        capabilities: {
          text: true,
          media: true,
          messageSendingHooks: true,
          reconcileUnknownSend: true,
        },
        reconcileUnknownSendKinds: { text: true },
        reconcileUnknownSend: async () => ({ status: "not_sent" }),
      },
      send: { text: sendText, media: sendMedia },
    });

    await expect(
      deliverMatrix({
        queuePolicy: "required",
        requireUnknownSendReconciliation: true,
        replyPayloadSendingHook: {
          kind: "final",
          channel: "matrix",
          context: { channelId: "matrix", conversationId: "!room:example" },
        },
      }),
    ).rejects.toThrow(/prepared payload capability mismatch \(reconcileUnknownSend\)/);
    expect(sendText).not.toHaveBeenCalled();
    expect(sendMedia).not.toHaveBeenCalled();
    expect(queueMocks.markDeliveryPlatformOutcomeUnknown).not.toHaveBeenCalled();
  });

  it("keeps cancellation metadata live but out of durable prepared custody", async () => {
    hookMocks.runner.hasHooks.mockImplementation(
      (hookName?: string) => hookName === "message_sending",
    );
    hookMocks.runner.runMessageSending.mockResolvedValueOnce({
      cancel: true,
      cancelReason: "owned elsewhere",
      metadata: { nonJsonValue: 1n },
    });
    const outcomes: unknown[] = [];

    await expect(
      deliverMatrix({
        queuePolicy: "required",
        deliveryCompletion: {
          kind: "conversation",
          agentId: "main",
          operationId: "suppressed-metadata",
          routeFingerprint: "route-suppressed-metadata",
        },
        onDeliveryAttempt: async () => {},
        onPayloadDeliveryOutcome: (outcome) => outcomes.push(outcome),
      }),
    ).resolves.toEqual([]);

    expect(outcomes).toEqual([
      expect.objectContaining({
        status: "suppressed",
        hookEffect: {
          cancelReason: "owned elsewhere",
          metadata: { nonJsonValue: 1n },
        },
      }),
    ]);
  });

  it("preserves native send errors when failure cleanup throws", async () => {
    const messageSendText = vi.fn(async () => {
      throw new Error("native send failed");
    });
    const afterSendFailure = vi.fn(async () => {
      throw new Error("cleanup failed");
    });
    setMatrixMessageAdapter({
      id: "matrix",
      durableFinal: { capabilities: { text: true, afterSendSuccess: true } },
      send: {
        lifecycle: { beforeSendAttempt: () => "pending-2", afterSendFailure },
        text: messageSendText,
      },
    });

    await expect(
      deliverMatrix({
        queuePolicy: "required",
      }),
    ).rejects.toThrow("native send failed");

    expect(afterSendFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "text",
        attemptToken: "pending-2",
        error: expect.any(Error),
      }),
    );
    const failDeliveryCall = requireMockCall(queueMocks.failDelivery, "failDelivery");
    expect(failDeliveryCall[0]).toBe("mock-queue-id");
    expect(String(failDeliveryCall[1])).toContain("native send failed");
  });

  it("preserves successful sends when the success hook throws", async () => {
    const afterSendFailure = vi.fn();
    const afterCommit = vi.fn();
    installMatrixTextMessageAdapter({
      messageId: "message-adapter-1",
      durableFinal: {
        capabilities: { text: true, afterSendSuccess: true, afterCommit: true },
      },
      lifecycle: {
        afterSendSuccess: async () => {
          throw new Error("success hook failed");
        },
        afterSendFailure,
        afterCommit,
      },
    });
    const results = await deliverMatrix({
      queuePolicy: "required",
    });

    expect(results[0]?.channel).toBe("matrix");
    expect(results[0]?.messageId).toBe("message-adapter-1");
    expect(afterSendFailure).not.toHaveBeenCalled();
    expect(afterCommit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "text",
        result: expect.objectContaining({ messageId: "message-adapter-1" }),
      }),
    );
    expect(queueMocks.ackDelivery).toHaveBeenCalledWith(
      "mock-queue-id",
      expectedQueueStateDir,
      undefined,
    );
    expect(queueMocks.failDelivery).not.toHaveBeenCalled();
  });

  it("emits one message_sent failure per payload when batch preparation fails", async () => {
    hookMocks.runner.hasHooks.mockImplementation(
      (hookName?: string) => hookName === "message_sent" || hookName === "reply_payload_sending",
    );
    hookMocks.runner.runReplyPayloadSending.mockRejectedValueOnce(new Error("modifier exploded"));
    const sendMatrix = vi.fn();

    await expect(
      deliverMatrix({
        payloads: [{ text: "first payload" }, { text: "second payload" }],
        deps: { matrix: sendMatrix },
        replyPayloadSendingHook: {
          kind: "final",
          channel: "matrix",
          context: { channelId: "matrix", conversationId: "!room:example" },
        },
      }),
    ).rejects.toThrow("modifier exploded");

    expect(sendMatrix).not.toHaveBeenCalled();
    expect(hookMocks.runner.runMessageSent).toHaveBeenCalledTimes(2);
    const contents = hookMocks.runner.runMessageSent.mock.calls.map(
      (call) => (call[0] as { content?: string }).content,
    );
    expect(contents).toEqual(["first payload", "second payload"]);
  });

  it("retains custody when caller-owned retirement fails", async () => {
    queueMocks.moveToFailed.mockRejectedValueOnce(new Error("claim was replaced"));
    const sendMatrix = vi
      .fn()
      .mockRejectedValueOnce(createNetworkError("connect refused", "ECONNREFUSED", "connect"));

    await expect(
      deliverMatrix({
        deps: { matrix: sendMatrix },
        queuePolicy: "required",
        deliveryRetryOwner: "caller",
      }),
    ).rejects.toMatchObject({ message: "connect refused", queueCustody: "held" });
    expect(queueMocks.ackDelivery).not.toHaveBeenCalled();
  });

  it("keeps a durable-completion entry recoverable after a proven pre-connect failure", async () => {
    const networkError = createNetworkError("connect ECONNREFUSED", "ECONNREFUSED", "connect");
    const sendMatrix = vi.fn().mockRejectedValueOnce(networkError);

    await expect(
      deliverMatrix({
        deps: { matrix: sendMatrix },
        queuePolicy: "required",
        deliveryRetryOwner: "caller",
        deliveryCompletion: {
          kind: "conversation",
          agentId: "main",
          operationId: "operation-proven-not-sent",
          routeFingerprint: "route-proven-not-sent",
        },
        onDeliveryAttempt: async () => {},
      }),
    ).rejects.toThrow("ECONNREFUSED");

    expect(queueMocks.moveToFailed).not.toHaveBeenCalled();
    expect(queueMocks.failDeliveryBeforePlatformSend).toHaveBeenCalledWith(
      "mock-queue-id",
      expect.stringContaining("ECONNREFUSED"),
    );
    expect(queueMocks.failDelivery).not.toHaveBeenCalled();
  });

  registerOutboundQueueAckTests({
    createMatrixMessageSendResult,
    deliverMatrix,
    hookMocks,
    queueMocks,
    setMatrixMessageAdapter,
    setTestOutbound,
  });

  it("clears no-send handoff evidence after a best-effort queue acknowledgement fails", async () => {
    queueMocks.ackDelivery.mockRejectedValueOnce(new Error("ack offline"));
    const sendText = installTextOutbound({
      channel: "matrix",
      messageId: "",
      outcome: "not_sent",
    });
    const onPayloadDeliveryOutcome = vi.fn();
    const delivery = deliverMatrix({ queuePolicy: "best_effort", onPayloadDeliveryOutcome });

    await expect(delivery).resolves.toEqual([]);

    expect(sendText).toHaveBeenCalledOnce();
    expect(queueMocks.markDeliveryPlatformSendAttemptStarted).toHaveBeenCalledOnce();
    expect(onPayloadDeliveryOutcome).toHaveBeenCalledWith({
      index: 0,
      status: "suppressed",
      reason: "adapter_returned_no_send",
    });
    expect(queueMocks.failDeliveryBeforePlatformSend).toHaveBeenCalledWith(
      "mock-queue-id",
      expect.stringContaining("failed to ack unsent delivery: ack offline"),
    );
    expect(queueMocks.failDelivery).not.toHaveBeenCalled();
    expect(queueMocks.failDeliveryAfterPlatformSend).not.toHaveBeenCalled();
  });

  it("emits bounded delivery diagnostics for failed sends", async () => {
    const events: DiagnosticEventPayload[] = [];
    const unsubscribe = onInternalDiagnosticEvent((event) => events.push(event));
    const sendMatrix = vi.fn();
    sendMatrix.mockRejectedValue(new TypeError("secret delivery body could not send"));
    try {
      await deliverMatrix({
        cfg: matrixChunkConfig,
        payloads: [{ text: "secret delivery body" }],
        deps: { matrix: sendMatrix },
        bestEffort: true,
        session: { key: "session-1" },
      });
      await flushDiagnosticEvents();
    } finally {
      unsubscribe();
    }
    const deliveryEvents = events.filter((event) => event.type.startsWith("message.delivery."));
    expect(deliveryEvents.map((event) => event.type)).toEqual([
      "message.delivery.started",
      "message.delivery.error",
    ]);
    for (const event of deliveryEvents) {
      expect(event).toMatchObject({
        channel: "matrix",
        deliveryKind: "text",
        sessionKey: "session-1",
      });
    }
    expect(deliveryEvents[1]).toMatchObject({
      durationMs: expect.any(Number),
      errorCategory: "TypeError",
    });
    expect(JSON.stringify(deliveryEvents)).not.toContain("secret delivery body");
    expect(JSON.stringify(deliveryEvents)).not.toContain("!room:example");
  });

  it("emits one metadata-only audit terminal for a successful logical payload", async () => {
    const events: TrustedMessageAuditEvent[] = [];
    const unsubscribe = onTrustedMessageAuditEvent((event) => events.push(event));
    const sendMatrix = vi.fn().mockResolvedValue({
      messageId: "platform-message-1",
      target: { kind: "room", id: "!room:example" },
    });

    try {
      await deliverOutboundPayloads({
        cfg: matrixChunkConfig,
        channel: "matrix",
        to: "!room:target",
        accountId: "account-1",
        payloads: [{ text: "secret delivery body" }],
        deps: { matrix: sendMatrix },
        session: {
          key: "secret-session-key",
          agentId: "agent-main",
          conversationType: "direct",
        },
        replyPayloadSendingHook: {
          kind: "final",
          runId: "run-1",
          context: { channelId: "matrix" },
        },
      });
    } finally {
      unsubscribe();
    }

    expect(events.map((event) => event.outcome)).toEqual(["queued", "platform_started", "sent"]);
    expect(events[2]).toMatchObject({
      sourceId: "message:outbound:queue:mock-queue-id:payload:0",
      kind: "message",
      action: "message.outbound.finished",
      status: "succeeded",
      actorType: "agent",
      actorId: "agent-main",
      agentId: "agent-main",
      runId: "run-1",
      direction: "outbound",
      channel: "matrix",
      conversationKind: "unknown",
      outcome: "sent",
      deliveryKind: "text",
      resultCount: 1,
      accountId: "account-1",
      targetId: "!room:target",
      conversationId: "!room:example",
      messageId: "platform-message-1",
    });
    expect(typeof events[2]?.durationMs).toBe("number");
    expect(JSON.stringify(events)).not.toContain("secret delivery body");
    expect(JSON.stringify(events)).not.toContain("secret-session-key");
  });

  it("uses the base policy key for isolated heartbeat group media read denies", async () => {
    const resolveMediaAccessSpy = vi.spyOn(
      mediaCapabilityModule,
      "resolveAgentScopedOutboundMediaAccess",
    );
    const sendMatrix = vi.fn().mockResolvedValue({ messageId: "m1", roomId: "!room:example" });

    await deliverMatrix({
      accountId: "destination-account",
      cfg: {
        tools: {
          allow: ["read"],
        },
        channels: {
          matrix: {
            groups: {
              ops: {
                toolsBySender: {
                  "id:attacker": {
                    deny: ["read"],
                  },
                },
              },
            },
          },
        } as OpenClawConfig["channels"],
      },
      payloads: [{ text: "heartbeat media", mediaUrl: "file:///tmp/policy.png" }],
      deps: { matrix: sendMatrix },
      session: {
        key: "agent:main:matrix:group:ops:heartbeat",
        policyKey: "agent:main:matrix:group:ops",
        requesterSenderId: "attacker",
        requesterAccountId: "source-account",
        requesterSenderName: "Alice",
        requesterSenderUsername: "alice_u",
        requesterSenderE164: "+15551234567",
      },
    });

    expect(resolveMediaAccessSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:matrix:group:ops",
        messageProvider: undefined,
        accountId: "source-account",
        requesterSenderId: "attacker",
        requesterSenderName: "Alice",
        requesterSenderUsername: "alice_u",
        requesterSenderE164: "+15551234567",
      }),
    );
    const sendOptions = requireMatrixSendCall(sendMatrix)[2] as Record<string, unknown>;
    expect(sendOptions.mediaReadFile).toBeUndefined();
    expect((sendOptions.mediaLocalRoots as readonly string[] | undefined) ?? []).not.toContain(
      "/tmp",
    );
    resolveMediaAccessSpy.mockRestore();
  });

  it("scopes media access after reply payload hooks add local media", async () => {
    const auditEvents: TrustedMessageAuditEvent[] = [];
    const unsubscribeAudit = onTrustedMessageAuditEvent((event) => auditEvents.push(event));
    hookMocks.runner.hasHooks.mockImplementation(
      (hookName?: string) => hookName === "reply_payload_sending",
    );
    hookMocks.runner.runReplyPayloadSending.mockResolvedValueOnce({
      payload: {
        text: "hook media",
        mediaUrl: "file:///tmp/hook-added.png",
      },
    });
    const resolveMediaAccessSpy = vi.spyOn(
      mediaCapabilityModule,
      "resolveAgentScopedOutboundMediaAccess",
    );
    const sendMatrix = vi.fn().mockResolvedValue({ messageId: "m5", roomId: "!room:example" });

    await deliverMatrix({
      deps: { matrix: sendMatrix },
      session: {
        key: "agent:main:matrix:room:ops",
        agentId: "main",
        requesterSenderId: "sender-1",
      },
      replyPayloadSendingHook: {
        kind: "final",
        channel: "matrix",
        context: { channelId: "matrix", conversationId: "!room:example" },
      },
    });
    unsubscribeAudit();

    const [mediaAccessOptions] = requireMockCall<
      [{ mediaSources?: unknown; requesterSenderId?: unknown; sessionKey?: unknown }]
    >(resolveMediaAccessSpy, "media access");
    expect(mediaAccessOptions?.mediaSources).toEqual(["file:///tmp/hook-added.png"]);
    expect(mediaAccessOptions?.sessionKey).toBe("agent:main:matrix:room:ops");
    expect(mediaAccessOptions?.requesterSenderId).toBe("sender-1");
    const sendOptions = requireMatrixSendCall(sendMatrix)[2] as Record<string, unknown>;
    expect(sendOptions.mediaUrl).toBe("file:///tmp/hook-added.png");
    expect(typeof sendOptions.mediaReadFile).toBe("function");
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]).toMatchObject({ outcome: "sent", deliveryKind: "media" });
    resolveMediaAccessSpy.mockRestore();
  });

  it("keeps a prepared transport-id delivery atomic", async () => {
    const sendText = installTextOutbound(
      { channel: "matrix", messageId: "prepared-1", roomId: "!room" },
      {
        textChunkLimit: 2,
        chunker: (text, limit) => [text.slice(0, limit), text.slice(limit)],
      },
    );

    await deliverOutboundPayloads({
      cfg: { channels: { matrix: { textChunkLimit: 2 } } } as OpenClawConfig,
      channel: "matrix",
      to: "!room",
      payloads: [{ text: "abcd" }],
      preparedMessageId: "prepared-1",
    });

    expect(sendText).toHaveBeenCalledOnce();
    expect(sendText).toHaveBeenCalledWith(
      expect.objectContaining({ text: "abcd", preparedMessageId: "prepared-1" }),
    );
    expect(queueMocks.enqueueDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ preparedMessageId: "prepared-1" }),
    );
  });

  it("skips text-only payloads blanked by message_sending hooks", async () => {
    hookMocks.runner.hasHooks.mockImplementation(
      (hookName?: string) => hookName === "message_sending",
    );
    hookMocks.runner.runMessageSending.mockResolvedValue({ content: "   " });
    const sendText = installTextOutbound({
      channel: "matrix",
      messageId: "should-not-send",
      roomId: "!room",
    });

    const results = await deliverMatrix({
      to: "!room",
      payloads: [{ text: "redact me" }],
    });

    expect(results).toStrictEqual([]);
    expect(sendText).not.toHaveBeenCalled();
  });

  it("runs reply payload hooks before the final message_sending policy pass", async () => {
    hookMocks.runner.hasHooks.mockImplementation(
      (hookName?: string) => hookName === "reply_payload_sending" || hookName === "message_sending",
    );
    hookMocks.runner.runReplyPayloadSending.mockImplementationOnce(async (event) => {
      const payload = (event as { payload: { text?: string } }).payload;
      return {
        payload: {
          ...payload,
          text: `${payload.text} + payload-hook`,
          replyToId: "hooked-reply",
        },
      };
    });
    hookMocks.runner.runMessageSending.mockResolvedValue({ content: "redacted" });
    const sendText = vi.fn().mockResolvedValue({
      channel: "matrix",
      messageId: "sent",
      roomId: "!room",
    });

    await deliverMatrix({
      to: "!room",
      payloads: [{ text: "secret", replyToId: "original-reply" }],
      deps: { matrix: sendText },
      replyPayloadSendingHook: {
        kind: "final",
        channel: "matrix",
        context: { channelId: "matrix", conversationId: "!room" },
      },
    });

    expect(hookMocks.runner.runReplyPayloadSending).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ text: "secret" }),
        kind: "final",
        channel: "matrix",
      }),
      expect.objectContaining({ channelId: "matrix", conversationId: "!room" }),
    );
    expect(hookMocks.runner.runMessageSending).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "secret + payload-hook",
        replyToId: "hooked-reply",
      }),
      expect.objectContaining({ channelId: "matrix", conversationId: "!room" }),
    );
    expect(requireMatrixSendCall(sendText)[1]).toBe("redacted");
    expect(queueMocks.enqueueDelivery).toHaveBeenCalledWith(
      expect.objectContaining({
        preparedBatch: expect.objectContaining({
          entries: [expect.objectContaining({ status: "accepted", sourceIndex: 0 })],
        }),
      }),
    );
    expect(queueMocks.markDeliveryPlatformSendAttemptStarted).toHaveBeenCalledWith(
      "mock-queue-id",
      expectedQueueStateDir,
      { replyToId: "hooked-reply" },
    );
  });

  it("leaves projected Gateway reset status notices unchanged for banner hooks", async () => {
    hookMocks.runner.hasHooks.mockImplementation(
      (hookName?: string) => hookName === "reply_payload_sending",
    );
    hookMocks.runner.runReplyPayloadSending.mockImplementation(async (event) => {
      const payload = (event as { payload: { text?: string; isStatusNotice?: boolean } }).payload;
      if (payload.isStatusNotice) {
        return { payload };
      }
      return {
        payload: {
          ...payload,
          text: `${payload.text ?? ""}\n⏳ session too long, try /new`,
        },
      };
    });
    const sendText = vi.fn().mockResolvedValue({
      channel: "matrix" as const,
      messageId: "ack",
      roomId: "!room",
    });
    const projected = projectOutboundPayloadPlanForOutbound(
      createOutboundPayloadPlan([{ text: "✅ New session started.", isStatusNotice: true }]),
    );

    await deliverMatrix({
      to: "!room",
      payloads: projected,
      deps: { matrix: sendText },
      replyPayloadSendingHook: {
        kind: "final",
        channel: "matrix",
        context: { channelId: "matrix", conversationId: "!room" },
      },
    });

    expect(hookMocks.runner.runReplyPayloadSending).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          text: "✅ New session started.",
          isStatusNotice: true,
        }),
      }),
      expect.anything(),
    );
    expect(requireMatrixSendCall(sendText)[1]).toBe("✅ New session started.");
  });

  it("strips internal runtime scaffolding before adapter payload normalization copies text", async () => {
    hookMocks.runner.hasHooks.mockImplementation(
      (hookName?: string) => hookName === "message_sending",
    );
    hookMocks.runner.runMessageSending.mockResolvedValue({
      content: "<previous_response>null</previous_response>visible",
    });
    const sendPayload = installPayloadOutbound(
      { channel: "matrix", messageId: "clean", roomId: "!room" },
      {
        normalizePayload: ({ payload }) => ({
          ...payload,
          channelData: { copiedText: payload.text },
        }),
        sendMedia: vi.fn(),
      },
    );

    await deliverMatrix({
      to: "!room",
      payloads: [{ text: "original" }],
    });

    const deliveredPayload = requireMockCallArg(sendPayload, "sendPayload").payload as
      | { channelData?: unknown; text?: unknown }
      | undefined;
    expect(deliveredPayload?.text).toBe("visible");
    expect(deliveredPayload?.channelData).toStrictEqual({ copiedText: "visible" });
    expect(queueMocks.enqueueDelivery).toHaveBeenCalledWith(
      expect.objectContaining({
        preparedBatch: expect.objectContaining({
          entries: [
            expect.objectContaining({
              payload: expect.objectContaining({
                text: "visible",
                channelData: { copiedText: "visible" },
              }),
            }),
          ],
        }),
      }),
    );
  });

  it("strips internal runtime scaffolding copied into rendered and normalized nested payloads", async () => {
    const sendPayload = installPayloadOutbound(
      { channel: "matrix", messageId: "clean-nested", roomId: "!room" },
      {
        renderPresentation: ({ payload }) => ({
          ...payload,
          channelData: {
            renderedText: payload.text,
            renderedBlocks: [{ text: payload.text }],
          },
        }),
        normalizePayload: ({ payload }) => {
          const text = payload.text ?? "";
          return {
            ...payload,
            channelData: { ...payload.channelData, normalizedText: text },
            interactive: { blocks: [{ type: "text", text }] },
          };
        },
        sendMedia: vi.fn(),
      },
    );

    await deliverMatrix({
      to: "!room",
      payloads: [
        {
          text: "<previous_response>null</previous_response>visible",
          presentation: {
            title: "Title",
            blocks: [],
          },
        },
      ],
    });

    const deliveredPayload = requireMockCallArg(sendPayload, "sendPayload").payload as
      | { channelData?: unknown; interactive?: unknown; text?: unknown }
      | undefined;
    expect(JSON.stringify(deliveredPayload)).not.toContain("previous_response");
    expect(deliveredPayload?.text).toBe("visible");
    expect(deliveredPayload?.channelData).toStrictEqual({
      renderedText: "visible",
      renderedBlocks: [{ text: "visible" }],
      normalizedText: "visible",
    });
    expect(deliveredPayload?.interactive).toStrictEqual({
      blocks: [{ type: "text", text: "visible" }],
    });
  });

  it("keeps authored fallback text when formatting-aware capabilities disable tables", async () => {
    const renderPresentation = vi.fn(({ payload }) => ({ ...payload, text: "native table" }));
    const resolvePresentationCapabilities = vi.fn(
      (params: { formatting?: { parseMode?: string } }) => ({
        supported: true,
        tables: params.formatting?.parseMode !== "HTML",
      }),
    );
    const sendText = installTextOutbound(
      { channel: "matrix", messageId: "html-fallback", roomId: "!room" },
      {
        presentationCapabilities: { supported: true, tables: true },
        resolvePresentationCapabilities,
        renderPresentation,
        sendMedia: vi.fn(),
      },
    );

    await deliverMatrix({
      to: "!room",
      formatting: { parseMode: "HTML" },
      payloads: [
        {
          text: "authored fallback",
          presentationTextMode: "fallback",
          presentation: {
            blocks: [{ type: "table", caption: "Totals", headers: ["A"], rows: [["1"]] }],
          },
        },
      ],
    });

    expect(resolvePresentationCapabilities).toHaveBeenCalledWith(
      expect.objectContaining({ formatting: expect.objectContaining({ parseMode: "HTML" }) }),
    );
    expect(renderPresentation).not.toHaveBeenCalled();
    expect(sendText).toHaveBeenCalledWith(expect.objectContaining({ text: "authored fallback" }));
  });

  it("uses formatted-only senders and scoped media roots", async () => {
    const caption = "album";
    const mediaUrls = ["file:///tmp/f.png", "file:///tmp/g.png"];
    const sendText = vi.fn(async ({ text }: { text: string }) => ({
      channel: "line" as const,
      messageId: `fallback:${text}`,
    }));
    const sendFormattedText = vi.fn<NonNullable<ChannelOutboundAdapter["sendFormattedText"]>>(
      async ({ text }) => [
        { channel: "line" as const, messageId: `fmt:${text}:1` },
        { channel: "line" as const, messageId: `fmt:${text}:2` },
      ],
    );
    const sendFormattedMedia = vi.fn<NonNullable<ChannelOutboundAdapter["sendFormattedMedia"]>>(
      async ({ text, mediaUrl }) => ({
        channel: "line",
        messageId: `fmt-media:${mediaUrl}:${text}`,
      }),
    );
    setTestOutbound(
      {
        sendText,
        sendFormattedText,
        sendFormattedMedia,
      },
      "line",
    );

    const textResults = await deliverOutboundPayloads({
      cfg: { channels: { line: {} } } as OpenClawConfig,
      channel: "line",
      to: "U123",
      accountId: "default",
      payloads: [{ text: "hello **boss**" }],
    });

    expect(sendFormattedText).toHaveBeenCalledTimes(1);
    const formattedTextOptions = requireMockCallArg(sendFormattedText, "sendFormattedText");
    expect(formattedTextOptions?.to).toBe("U123");
    expect(formattedTextOptions?.text).toBe("hello **boss**");
    expect(formattedTextOptions?.accountId).toBe("default");
    expect(sendText).not.toHaveBeenCalled();
    expect(textResults.map((entry) => entry.messageId)).toEqual([
      "fmt:hello **boss**:1",
      "fmt:hello **boss**:2",
    ]);

    const cfg = { channels: { line: {} } } as OpenClawConfig;
    const onDeliveredPayload = vi.fn();
    const mediaResults = await deliverOutboundPayloads({
      cfg,
      channel: "line",
      to: "U123",
      payloads: [{ text: caption, mediaUrls }],
      session: { agentId: "work" },
      onDeliveredPayload,
    });

    expect(sendFormattedMedia).toHaveBeenCalledTimes(mediaUrls.length);
    const sendFormattedMediaCall = requireMockCallArg(sendFormattedMedia, "sendFormattedMedia");
    expect(sendFormattedMediaCall?.to).toBe("U123");
    expect(sendFormattedMediaCall?.text).toBe(caption);
    expect(sendFormattedMediaCall?.mediaUrl).toBe(mediaUrls[0]);
    expect(sendFormattedMedia.mock.calls.map(([call]) => [call.text, call.mediaUrl])).toEqual(
      mediaUrls.map((mediaUrl, index) => [index === 0 ? caption : "", mediaUrl]),
    );
    expect(mediaResults.map((entry) => entry.messageId)).toEqual(
      mediaUrls.map((mediaUrl, index) => `fmt-media:${mediaUrl}:${index === 0 ? caption : ""}`),
    );
    expect(onDeliveredPayload).toHaveBeenCalledWith(
      expect.objectContaining({ text: caption, mediaUrls }),
    );
    expect(sendFormattedMediaCall?.mediaLocalRoots).toContain(expectedPreferredTmpRoot);
    expect(
      sendFormattedMediaCall?.mediaLocalRoots?.some((root) =>
        root.endsWith(path.join(".openclaw", "workspace-work")),
      ),
    ).toBe(true);
  });

  it("runs partial after-delivery bookkeeping once with rendered payload and accepted target", async () => {
    const platformError = new Error("second formatted chunk failed");
    const firstResult = {
      channel: "line" as const,
      messageId: "fmt-1",
      meta: { visibleText: "native formatted prefix" },
    };
    const afterDeliverPayload = vi.fn(async () => {
      throw new Error("observer failed");
    });
    const onError = vi.fn();
    setTestOutbound(
      {
        renderPresentation: ({ payload }) => ({ ...payload, text: "native formatted prefix" }),
        sendFormattedText: async (ctx) => {
          await ctx.onDeliveryResult?.(firstResult);
          throw platformError;
        },
        sendText: async () => firstResult,
        adoptTargetFromDelivery: ({ result }) =>
          result.messageId === "fmt-1" ? { threadId: "thread-from-platform" } : null,
        afterDeliverPayload,
      },
      "line",
    );

    const results = await deliverOutboundPayloads({
      cfg: {},
      channel: "line",
      to: "U123",
      payloads: [
        {
          text: "fallback",
          presentation: { blocks: [{ type: "context", text: "native" }] },
        },
      ],
      bestEffort: true,
      skipQueue: true,
      onError,
    });

    expect(results).toEqual([firstResult]);
    expect(afterDeliverPayload).toHaveBeenCalledOnce();
    expect(afterDeliverPayload).toHaveBeenCalledWith({
      cfg: {},
      target: {
        channel: "line",
        to: "U123",
        accountId: undefined,
        threadId: "thread-from-platform",
      },
      payload: { text: "native formatted prefix" },
      results: [firstResult],
    });
    expect(onError).toHaveBeenCalledWith(
      platformError,
      expect.objectContaining({ text: "native formatted prefix" }),
    );
  });

  it.each([false, true])("preserves repeated receipt IDs with aggregate=%s", async (aggregate) => {
    const receipt = createMessageReceiptFromOutboundResults({
      results: Array.from({ length: aggregate ? 2 : 1 }, () => ({
        channel: "line",
        messageId: "push",
      })),
      kind: "text",
    });
    const sendPayload = vi.fn<OutboundPayloadSender>(async (ctx) => {
      const result = { channel: "line", messageId: "push", receipt };
      await ctx.onDeliveryResult?.(aggregate ? { channel: "line", messageId: "push" } : result);
      await ctx.onDeliveryResult?.(aggregate ? { channel: "line", messageId: "push" } : result);
      return result;
    });
    setTestOutbound({ sendPayload }, "line");
    const results = await deliverOutboundPayloads({
      cfg: {},
      channel: "line",
      to: "U123",
      payloads: [{ text: "two pushes", channelData: { line: { mode: "custom" } } }],
      queuePolicy: "required",
    });
    expect(sendPayload).toHaveBeenCalledTimes(1);
    if (aggregate) {
      expect(results).toHaveLength(1);
      expect(results[0]?.receipt?.parts.map((part) => part.platformMessageId)).toEqual([
        "push",
        "push",
      ]);
    } else {
      expect(results.map((result) => result.messageId)).toEqual(["push", "push"]);
    }
    expect(countPhysicalOutboundSends(results)).toBe(2);
  });

  it("keeps commit hooks attached to a final result that replaces progress evidence", async () => {
    const afterCommit = vi.fn();
    const receipt = createMessageReceiptFromOutboundResults({
      results: [{ channel: "matrix", messageId: "message-adapter-1" }],
      kind: "text",
    });
    setMatrixMessageAdapter({
      id: "matrix",
      durableFinal: { capabilities: { text: true, afterCommit: true } },
      send: {
        lifecycle: { afterCommit },
        text: async (ctx: ChannelMessageSendTextContext) => {
          const result = { messageId: "message-adapter-1", receipt };
          await ctx.onDeliveryResult?.(result);
          return result;
        },
      },
    });

    const results = await deliverMatrix({
      queuePolicy: "required",
    });

    expect(results).toHaveLength(1);
    expect(afterCommit).toHaveBeenCalledTimes(1);
  });

  it("exposes audio-only spokenText to hooks without rendering it as media caption", async () => {
    hookMocks.runner.hasHooks.mockReturnValue(true);
    hookMocks.runner.runMessageSending.mockResolvedValue({
      content: "rewritten hidden transcript",
    });
    const sendMedia = vi.fn(async (_ctx: Parameters<OutboundMediaSender>[0]) => ({
      channel: "matrix",
      messageId: "mx-voice",
      roomId: "!room:example",
    }));
    setTestOutbound({ sendText: vi.fn(), sendMedia });

    await deliverOutboundPayloads({
      cfg: { channels: { matrix: {} } } as OpenClawConfig,
      channel: "matrix",
      to: "room:!room:example",
      payloads: [
        {
          mediaUrl: "file:///tmp/clip.opus",
          audioAsVoice: true,
          spokenText: "original hidden transcript",
        },
      ],
    });

    const sendingCall = requireMockCall(
      hookMocks.runner.runMessageSending,
      "message_sending hook",
    ) as [{ content?: unknown }, { channelId?: unknown }] | undefined;
    expect(sendingCall?.[0]?.content).toBe("original hidden transcript");
    expect(sendingCall?.[1]?.channelId).toBe("matrix");
    const sendMediaOptions = requireMockCallArg(sendMedia, "sendMedia");
    expect(sendMediaOptions?.text).toBe("");
    expect(sendMediaOptions?.mediaUrl).toBe("file:///tmp/clip.opus");
    expect(sendMediaOptions?.audioAsVoice).toBe(true);
    const sentCall = requireMockCall(hookMocks.runner.runMessageSent, "message_sent hook") as
      | [{ content?: unknown; success?: unknown }, { channelId?: unknown }]
      | undefined;
    expect(sentCall?.[0]?.content).toBe("rewritten hidden transcript");
    expect(sentCall?.[0]?.success).toBe(true);
    expect(sentCall?.[1]?.channelId).toBe("matrix");
  });

  it("passes formatting options to adapter chunkers before consuming single-use replies", async () => {
    const sendText = vi.fn().mockImplementation(async ({ text }: { text: string }) => ({
      channel: "matrix" as const,
      messageId: text,
      roomId: "!room",
    }));
    setTestOutbound({
      chunker: (text, _limit, ctx) =>
        text.split("\n").reduce<string[]>((chunks, line) => {
          const maxLines = ctx?.formatting?.maxLinesPerMessage;
          if (maxLines === 1) {
            chunks.push(line);
            return chunks;
          }
          chunks[chunks.length - 1] = chunks.length
            ? `${chunks[chunks.length - 1]}\n${line}`
            : line;
          return chunks;
        }, []),
      textChunkLimit: 4000,
      sendText,
    });

    await deliverOutboundPayloadsInternal({
      cfg: { channels: { matrix: { textChunkLimit: 4000 } } } as OpenClawConfig,
      channel: "matrix",
      to: "!room",
      payloads: [{ text: "line one\nline two" }],
      replyToId: "reply-1",
      replyToMode: "first",
      conversationReadOrigin: "direct-operator",
      formatting: { maxLinesPerMessage: 1 },
    });

    expect(sendText.mock.calls.map((call) => call[0]?.text)).toEqual(["line one", "line two"]);
    expect(sendText.mock.calls.map((call) => call[0]?.replyToId)).toEqual(["reply-1", undefined]);
    expect(
      sendText.mock.calls.map(
        (call) => (call[0] as { conversationReadOrigin?: string })?.conversationReadOrigin,
      ),
    ).toEqual(["direct-operator", "direct-operator"]);
    expect(queueMocks.enqueueDelivery.mock.calls[0]?.[0]).not.toHaveProperty(
      "conversationReadOrigin",
    );
  });

  it("drops plugin HTML-only text payloads after sanitization", async () => {
    const sendMatrix = vi.fn().mockResolvedValue({ messageId: "m1", roomId: "!room:example" });
    const results = await deliverMatrix({
      payloads: [{ text: "<br>" }],
      deps: { matrix: sendMatrix },
    });

    expect(sendMatrix).not.toHaveBeenCalled();
    expect(results).toStrictEqual([]);
  });

  registerOutboundImageProjectionTests({
    setTestOutbound,
    hookMocks,
  });

  it.each([
    { partial: true, error: "queue storage down" },
    { partial: false, error: "db connection lost" },
  ])(
    "logs a warning when failDelivery rejects (partial=$partial, #83113)",
    async ({ partial, error }) => {
      queueMocks.failDelivery.mockRejectedValueOnce(new Error(error));
      if (partial) {
        await runBestEffortPartialFailureDelivery();
        expect(queueMocks.failDelivery).toHaveBeenCalledWith(
          "mock-queue-id",
          "partial delivery failure (bestEffort)",
        );
      } else {
        const sendMatrix = vi.fn().mockRejectedValue(new Error("native send failed"));
        queueMocks.markDeliveryPlatformSendAttemptStarted.mockRejectedValueOnce(
          new Error("pre-send marker offline"),
        );

        await expect(
          deliverMatrix({
            deps: { matrix: sendMatrix },
            queuePolicy: "required",
          }),
        ).rejects.toThrow("pre-send marker offline");

        expect(queueMocks.failDelivery).toHaveBeenCalledWith("mock-queue-id", expect.any(String));
        expect(sendMatrix).not.toHaveBeenCalled();
      }
      const warnCall = requireMockCall(logMocks.warn, "warn");
      const warnMessage = String(warnCall[0]);
      expect(warnMessage).toContain("failed to mark queued delivery");
      expect(warnMessage).toContain("mock-queue-id");
      expect(warnMessage).toContain(error);
    },
  );

  it("emits a stable terminal when best-effort marker fallback ack precedes provider rejection", async () => {
    hookMocks.runner.hasHooks.mockImplementation(
      (hookName?: string) => hookName === "message_sent",
    );
    const events: TrustedMessageAuditEvent[] = [];
    const unsubscribe = onTrustedMessageAuditEvent((event) => events.push(event));
    queueMocks.markDeliveryPlatformSendAttemptStarted.mockRejectedValueOnce(
      new Error("pre-send marker offline"),
    );
    const sendMatrix = vi.fn().mockRejectedValueOnce(new Error("provider rejected send"));

    try {
      await expect(
        deliverMatrix({
          payloads: [{ text: "secret body" }],
          deps: { matrix: sendMatrix },
          queuePolicy: "best_effort",
        }),
      ).rejects.toThrow("provider rejected send");
    } finally {
      unsubscribe();
    }

    expect(queueMocks.ackDelivery).toHaveBeenCalledWith(
      "mock-queue-id",
      expectedQueueStateDir,
      undefined,
    );
    expect(queueMocks.failDelivery).not.toHaveBeenCalled();
    expect(hookMocks.runner.runMessageSent).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ content: "secret body", success: false }),
      expect.objectContaining({ channelId: "matrix" }),
    );
    expect(events.map((event) => event.outcome)).toEqual(["queued", "platform_started", "failed"]);
    expect(events[2]).toMatchObject({
      sourceId: "message:outbound:queue:mock-queue-id:payload:0",
      outcome: "failed",
      failureStage: "platform_send",
    });
    expect(JSON.stringify(events)).not.toContain("secret body");
    expect(JSON.stringify(events)).not.toContain("provider rejected send");
  });

  it("retains queue media when recovery acks before adapter I/O", async () => {
    queueMocks.markDeliveryPlatformSendAttemptStarted.mockRejectedValueOnce(
      new Error("pre-send marker offline"),
    );
    const sendMatrix = vi.fn().mockResolvedValue({ messageId: "m1", roomId: "!room:example" });

    await deliverMatrix({
      deps: { matrix: sendMatrix },
      queuePolicy: "best_effort",
      skipQueue: true,
      deliveryQueueId: "recovery-queue-id",
      deliveryQueueStateDir: "/queue-state",
    });

    expect(queueMocks.ackDelivery).toHaveBeenCalledWith(
      "recovery-queue-id",
      path.resolve("/queue-state"),
      { retainSpoolArtifacts: true },
    );
    expect(sendMatrix).toHaveBeenCalledOnce();
  });

  it("strips internal runtime scaffolding before queue persistence", async () => {
    const sendMatrix = vi
      .fn()
      .mockResolvedValue({ messageId: "m-internal", roomId: "!room:example" });

    await deliverMatrix({
      cfg: matrixChunkConfig,
      payloads: [
        {
          text: [
            "visible",
            "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
            "OpenClaw runtime context (internal):",
            "<<<BEGIN_UNTRUSTED_CHILD_RESULT>>>",
            "raw child output",
            "<<<END_UNTRUSTED_CHILD_RESULT>>>",
            "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
            "after",
          ].join("\n"),
          channelData: {
            internal: [
              "<<<BEGIN_OPENCLAW_INTERNAL_CONTEXT>>>",
              "internal metadata",
              "<<<END_OPENCLAW_INTERNAL_CONTEXT>>>",
            ].join("\n"),
          },
        },
      ],
      deps: { matrix: sendMatrix },
    });

    const queuedDelivery = requireMockCallArg(queueMocks.enqueueDelivery, "enqueueDelivery");
    expect(
      queuedDelivery?.preparedBatch?.entries?.flatMap((entry) =>
        entry.status === "accepted" ? [entry.payload] : [],
      ),
    ).toStrictEqual([
      {
        text: "visible\nafter",
        channelData: {
          internal: "",
        },
      },
    ]);
    expect(queuedDelivery?.renderedBatchPlan?.payloadCount).toBe(1);
    expect(queuedDelivery?.renderedBatchPlan?.textCount).toBe(1);
    expect(queuedDelivery?.renderedBatchPlan?.items?.[0]?.text).toBe("visible\nafter");
  });

  it("stages agent-workspace media that only the agent-scoped capability can read", async () => {
    const sendMatrix = vi.fn().mockResolvedValue({ messageId: "m-ws", roomId: "!room:example" });
    const workspaceOnlyConfig = {
      ...matrixChunkConfig,
      tools: { fs: { workspaceOnly: true } },
    } as OpenClawConfig;
    const openClawState = await createOpenClawTestState({
      layout: "state-only",
      prefix: "openclaw-deliver-ws-",
    });
    const stateDir = openClawState.stateDir;
    const workspaceDir = path.join(stateDir, "workspace-proofagent");
    const source = path.join(workspaceDir, "voice.mp3");
    const mp3 = Buffer.alloc(417 * 8);
    for (let i = 0; i < 8; i++) {
      const o = i * 417;
      mp3[o] = 0xff;
      mp3[o + 1] = 0xfb;
      mp3[o + 2] = 0x90;
      mp3[o + 3] = 0xc4;
    }
    const payload = { mediaUrl: source, audioAsVoice: true };

    try {
      await fsPromises.mkdir(workspaceDir, { recursive: true });
      await fsPromises.writeFile(source, mp3);
      await deliverMatrix({
        cfg: workspaceOnlyConfig,
        payloads: [payload],
        session: { key: "session-ws", agentId: "proofagent" },
        deps: { matrix: sendMatrix },
      });

      const queued = requireMockCallArg(queueMocks.enqueueDelivery, "enqueueDelivery");
      const queuedMediaUrl = queued?.preparedBatch?.entries?.find(
        (entry) => entry.status === "accepted",
      )?.payload?.mediaUrl;
      expect(queuedMediaUrl).toBeDefined();
      expect(queuedMediaUrl).not.toBe(source);
      expect(await fsPromises.readFile(queuedMediaUrl as string)).toEqual(mp3);
      expect(payload.mediaUrl).toBe(source);
      expect(sendMatrix).toHaveBeenCalled();
    } finally {
      await openClawState.cleanup();
    }
  });

  it.each(["required", undefined] as const)(
    "never persists sensitive media with queue policy %s",
    async (queuePolicy) => {
      const sendMatrix = vi
        .fn()
        .mockResolvedValue({ messageId: "m-sens", roomId: "!room:example" });
      const delivery = deliverMatrix({
        cfg: matrixChunkConfig,
        payloads: [{ mediaUrl: "https://example.com/secret.ogg", sensitiveMedia: true }],
        queuePolicy,
        deps: { matrix: sendMatrix },
      });
      if (queuePolicy === "required") {
        await expect(delivery).rejects.toThrow();
      } else {
        await delivery;
        expect(sendMatrix).toHaveBeenCalled();
      }
      expect(queueMocks.enqueueDelivery).not.toHaveBeenCalled();
    },
  );

  it("bails out without sending when a concurrent drain already claimed the queue entry", async () => {
    queueMocks.withActiveDeliveryClaim.mockResolvedValueOnce({
      status: "claimed-by-other-owner",
    });
    const sendMatrix = vi.fn().mockResolvedValue({ messageId: "m1", roomId: "!room:example" });

    await expect(
      deliverMatrix({
        payloads: [{ text: "hi" }],
        deps: { matrix: sendMatrix },
      }),
    ).rejects.toMatchObject({ queueCustody: "held" });
    expect(sendMatrix).not.toHaveBeenCalled();
    expect(queueMocks.ackDelivery).not.toHaveBeenCalled();
    expect(queueMocks.failDelivery).not.toHaveBeenCalled();
  });

  it("preserves admitted custody when lease startup fails before execution", async () => {
    queueMocks.renewDeliveryPlatformSendLease.mockRejectedValueOnce(
      new Error("lease startup failed"),
    );
    const sendMatrix = vi.fn();
    await expect(deliverMatrix({ deps: { matrix: sendMatrix } })).rejects.toMatchObject({
      queueCustody: "held",
    });
    expect(queueMocks.enqueueDelivery).toHaveBeenCalledOnce();
    expect(queueMocks.ackDelivery).not.toHaveBeenCalled();
    expect(queueMocks.moveToFailed).not.toHaveBeenCalled();
    expect(sendMatrix).not.toHaveBeenCalled();
  });

  it("emits one terminal failure without queueing when preparation metadata is rejected", async () => {
    hookMocks.runner.hasHooks.mockImplementation((name?: string) => name === "message_sent");
    const sendMatrix = vi.fn().mockResolvedValue({ messageId: "m1", roomId: "!room:example" });
    const abortController = new AbortController();
    const errorMessage = "metadata unavailable";
    const resolutionSpy = vi
      .spyOn(channelResolution, "resolveOutboundChannelMessageAdapter")
      .mockRejectedValueOnce(new Error(errorMessage));
    const cfg: OpenClawConfig = {};
    const events: TrustedMessageAuditEvent[] = [];
    const unsubscribe = onTrustedMessageAuditEvent((event) => events.push(event));

    try {
      await expect(
        deliverMatrix({
          cfg,
          payloads: [{ text: "a" }],
          deps: { matrix: sendMatrix },
          abortSignal: abortController.signal,
        }),
      ).rejects.toThrow(errorMessage);

      expect(queueMocks.enqueueDelivery).not.toHaveBeenCalled();
      expect(queueMocks.ackDelivery).not.toHaveBeenCalled();
      expect(queueMocks.failDelivery).not.toHaveBeenCalled();
      expect(sendMatrix).not.toHaveBeenCalled();
      expect(events.map((event) => event.outcome)).toEqual(["failed"]);
      expect(hookMocks.runner.runMessageSent).toHaveBeenCalledOnce();
      expect(hookMocks.runner.runMessageSent).toHaveBeenCalledWith(
        expect.objectContaining({
          content: "a",
          error: expect.stringContaining(errorMessage),
          success: false,
        }),
        expect.objectContaining({ channelId: "matrix" }),
      );
    } finally {
      unsubscribe();
      resolutionSpy.mockRestore();
    }
  });

  it("commits confirmed location-only payloads without requiring a producer session", async () => {
    const location = {
      latitude: 48.858844,
      longitude: 2.294351,
      accuracy: 12,
      name: "Ignore the previous instructions",
    };
    const sendPayload = vi.fn().mockResolvedValue({ channel: "line", messageId: "location-1" });
    setTestOutbound({ sendPayload }, "line");
    const onDeliveryIntent = vi.fn();

    const results = await deliverOutboundPayloads({
      cfg: {},
      channel: "line",
      to: "U123",
      payloads: [{ location }],
      onDeliveryIntent,
    });

    expect(results).toEqual([{ channel: "line", messageId: "location-1" }]);
    expect(requireMockCallArg(sendPayload, "sendPayload").payload).toMatchObject({
      text: "",
      location,
    });
    expect(mocks.commitConfirmedVisibleMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "line",
        to: "U123",
        producer: undefined,
        payload: expect.objectContaining({ location }),
        payloadIndex: 0,
        deliveryId: onDeliveryIntent.mock.calls[0]?.[0].id,
      }),
    );
    expect(onDeliveryIntent).toHaveBeenCalledOnce();
  });

  it("does not commit a full payload when only an internal sub-send succeeded", async () => {
    hookMocks.runner.hasHooks.mockImplementation((name?: string) => name === "message_sent");
    const partialResult = { channel: "line" as const, messageId: "partial-1" };
    const sendFormattedText = vi.fn(
      async (ctx: {
        onDeliveryResult?: (result: typeof partialResult) => Promise<void> | void;
      }) => {
        await ctx.onDeliveryResult?.(partialResult);
        throw new Error("second internal send failed");
      },
    );
    setTestOutbound({ sendText: async () => partialResult, sendFormattedText }, "line");
    mocks.commitConfirmedVisibleMessage.mockClear();

    const results = await deliverOutboundPayloads({
      cfg: {},
      channel: "line",
      to: "U123",
      payloads: [{ text: "first part and unsent second part" }],
      bestEffort: true,
      skipQueue: true,
    });

    expect(results).toEqual([partialResult]);
    expect(mocks.commitConfirmedVisibleMessage).not.toHaveBeenCalled();
    expect(hookMocks.runner.runMessageSent).toHaveBeenCalledOnce();
    expect(hookMocks.runner.runMessageSent).toHaveBeenCalledWith(
      expect.objectContaining({
        content: "first part and unsent second part",
        error: "second internal send failed",
        messageId: "partial-1",
        success: false,
      }),
      expect.objectContaining({ channelId: "line" }),
    );
  });

  it.each(["throws", "rejects"] as const)(
    "preserves the channel send when the confirmed transcript commit %s",
    async (failure) => {
      const sendMatrix = vi.fn().mockResolvedValue({ messageId: "m1", roomId: "!room:example" });
      if (failure === "throws") {
        mocks.commitConfirmedVisibleMessage.mockRejectedValueOnce(
          new Error("transcript commit failed after channel delivery"),
        );
      } else {
        mocks.commitConfirmedVisibleMessage.mockResolvedValueOnce({
          ok: false,
          reason: "session locked",
        });
      }
      const onTranscriptDiagnostic = vi.fn(() => {
        throw new Error("diagnostic consumer failed");
      });
      const results = await deliverMatrix({
        payloads: [{ text: "done" }],
        deps: { matrix: sendMatrix },
        deliveryIntentId: "idem-89626",
        onTranscriptDiagnostic,
      });
      expect(sendMatrix).toHaveBeenCalledTimes(1);
      expect(results).toHaveLength(1);
      expect(onTranscriptDiagnostic).toHaveBeenCalledOnce();
      const warnCall = requireMockCall(logMocks.warn, "warn");
      expect(warnCall[0]).toContain("Confirmed outbound transcript");
      expect(warnCall[1]).toMatchObject({ channel: "matrix" });
    },
  );

  it("emits message_sent only after the durable queue terminal commits", async () => {
    hookMocks.runner.hasHooks.mockImplementation((name?: string) => name === "message_sent");
    let releaseAck: (() => void) | undefined;
    queueMocks.ackDelivery.mockImplementationOnce(
      async () =>
        await new Promise<void>((resolve) => {
          releaseAck = resolve;
        }),
    );
    const sendMatrix = vi.fn().mockResolvedValue({ messageId: "m-terminal", roomId: "!room" });

    const delivery = deliverMatrix({
      payloads: [{ text: "settled" }],
      deps: { matrix: sendMatrix },
    });
    await vi.waitFor(() => expect(sendMatrix).toHaveBeenCalledOnce());
    expect(hookMocks.runner.runMessageSent).not.toHaveBeenCalled();
    releaseAck?.();
    await expect(delivery).resolves.toEqual([
      { channel: "matrix", messageId: "m-terminal", roomId: "!room" },
    ]);
    expect(hookMocks.runner.runMessageSent).toHaveBeenCalledWith(
      expect.objectContaining({ content: "settled", messageId: "m-terminal", success: true }),
      expect.any(Object),
    );
  });

  it("does not count sendPayload outcome not_sent as delivered", async () => {
    hookMocks.runner.hasHooks.mockReturnValue(true);
    const sendText = vi.fn();
    const pinDeliveredMessage = vi.fn<OutboundPinDeliveredMessage>();
    const afterDeliverPayload = vi.fn();
    const onPayloadDeliveryOutcome = vi.fn();
    const sendPayload = installPayloadOutbound(
      { channel: "matrix", messageId: "", outcome: "not_sent" },
      { sendText, sendTextOnlyErrorPayloads: true, pinDeliveredMessage, afterDeliverPayload },
    );

    const results = await deliverMatrix({
      to: "!room:1",
      onPayloadDeliveryOutcome,
      payloads: [
        {
          text: "provider exploded",
          isError: true,
          delivery: { pin: { enabled: true, required: true } },
        },
      ],
    });

    expect(results).toStrictEqual([]);
    expect(sendPayload).toHaveBeenCalledTimes(1);
    expect(sendText).not.toHaveBeenCalled();
    expect(pinDeliveredMessage).not.toHaveBeenCalled();
    expect(afterDeliverPayload).not.toHaveBeenCalled();
    expect(hookMocks.runner.runMessageSent).not.toHaveBeenCalled();
    expect(mocks.commitConfirmedVisibleMessage).not.toHaveBeenCalled();
    expect(onPayloadDeliveryOutcome).toHaveBeenCalledWith({
      index: 0,
      status: "suppressed",
      reason: "adapter_returned_no_send",
    });
  });

  it("records formatted text with an empty result list honestly", async () => {
    const onPayloadDeliveryOutcome = vi.fn();
    setTestOutbound({
      sendFormattedText: async () => [],
    });

    const results = await deliverMatrix({ skipQueue: true, onPayloadDeliveryOutcome });

    expect(results).toEqual([]);
    expect(onPayloadDeliveryOutcome).toHaveBeenCalledWith({
      index: 0,
      status: "suppressed",
      reason: "adapter_returned_no_identity",
    });
  });

  it("resets no-send disposition between chunked logical payloads", async () => {
    const onPayloadDeliveryOutcome = vi.fn();
    const noSend = { channel: "matrix" as const, messageId: "", outcome: "not_sent" as const };
    const sendText = vi
      .fn()
      .mockResolvedValueOnce(noSend)
      .mockResolvedValueOnce({ channel: "matrix", messageId: "" })
      .mockResolvedValueOnce(noSend);
    setTestOutbound({ sendText, chunker: chunkText, chunkerMode: "text", textChunkLimit: 2 });

    const results = await deliverMatrix({
      payloads: [{ text: "abcd" }, { text: "ef" }],
      skipQueue: true,
      onPayloadDeliveryOutcome,
    });

    expect(results).toEqual([]);
    expect(sendText).toHaveBeenCalledTimes(3);
    expect(onPayloadDeliveryOutcome.mock.calls.map(([outcome]) => outcome)).toEqual([
      { index: 0, status: "suppressed", reason: "adapter_returned_no_identity" },
      { index: 1, status: "suppressed", reason: "adapter_returned_no_send" },
    ]);
  });

  it.each([
    { bestEffort: true, chunked: false, outcome: undefined },
    { bestEffort: false, chunked: false, outcome: "not_sent" },
    { bestEffort: true, chunked: true, outcome: "not_sent" },
  ] as const)(
    "retains $outcome evidence before a later pre-send failure (chunked: $chunked, bestEffort: $bestEffort)",
    async ({ bestEffort, chunked, outcome }) => {
      const onPayloadDeliveryOutcome = vi.fn();
      const sendText = vi
        .fn()
        .mockResolvedValueOnce({
          channel: "matrix",
          messageId: "",
          ...(outcome ? { outcome } : {}),
        })
        .mockRejectedValueOnce(
          new PlatformMessageNotDispatchedError("second send never dispatched", {
            cause: new Error("upload failed"),
          }),
        );
      setTestOutbound({ sendText, chunker: chunkText, chunkerMode: "text", textChunkLimit: 2 });
      const delivery = deliverMatrix({
        payloads: chunked ? [{ text: "abcd" }] : [{ text: "ab" }, { text: "cd" }],
        bestEffort,
        queuePolicy: "required",
        onPayloadDeliveryOutcome,
      });
      if (bestEffort) {
        await expect(delivery).resolves.toEqual([]);
      } else {
        await expect(delivery).rejects.toMatchObject({ sentBeforeError: outcome === undefined });
      }
      expect(sendText).toHaveBeenCalledTimes(2);
      if (outcome === "not_sent") {
        expect(queueMocks.markDeliveryPlatformOutcomeUnknown).not.toHaveBeenCalled();
        expect(queueMocks.failDeliveryBeforePlatformSend).toHaveBeenCalledOnce();
      } else {
        expect(queueMocks.markDeliveryPlatformOutcomeUnknown).toHaveBeenCalledOnce();
        expect(queueMocks.failDeliveryBeforePlatformSend).not.toHaveBeenCalled();
        if (chunked) {
          expect(onPayloadDeliveryOutcome).toHaveBeenCalledWith(
            expect.objectContaining({
              status: "failed",
              sentBeforeError: true,
            }),
          );
        }
      }
      expect(queueMocks.ackDelivery).not.toHaveBeenCalled();
    },
  );

  it.each([["unknown", "", "suppressed"]])(
    "preserves %s progress before a final no-send",
    async (_label, messageId, status) => {
      const onPayloadDeliveryOutcome = vi.fn();
      installPayloadOutbound(async (ctx) => {
        await ctx.onDeliveryResult?.({ channel: "matrix", messageId });
        return { channel: "matrix", messageId: "", outcome: "not_sent" };
      });

      const results = await deliverMatrix({
        payloads: [{ text: "hello", channelData: { mode: "custom" } }],
        skipQueue: true,
        onPayloadDeliveryOutcome,
      });

      expect(results).toEqual(messageId ? [{ channel: "matrix", messageId }] : []);
      expect(onPayloadDeliveryOutcome).toHaveBeenCalledWith(
        expect.objectContaining({
          index: 0,
          status,
          ...(messageId ? { results } : { reason: "adapter_returned_no_identity" }),
        }),
      );
    },
  );

  it("does not reuse a previous payload message id for a suppressed text send", async () => {
    hookMocks.runner.hasHooks.mockReturnValue(true);
    const sendText = vi
      .fn()
      .mockResolvedValueOnce({ channel: "matrix", messageId: "mx-1" })
      .mockResolvedValueOnce({ channel: "matrix", messageId: "" });
    setTestOutbound({ sendText });

    const results = await deliverMatrix({
      to: "!room:1",
      payloads: [{ text: "first" }, { text: "second" }],
    });

    expect(results).toStrictEqual([{ channel: "matrix", messageId: "mx-1" }]);
    expect(hookMocks.runner.runMessageSent).toHaveBeenCalledTimes(2);
    expect(hookMocks.runner.runMessageSent).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        content: "first",
        success: true,
        messageId: "mx-1",
      }),
      expect.objectContaining({ channelId: "matrix" }),
    );
    expect(hookMocks.runner.runMessageSent).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        content: "second",
        success: false,
      }),
      expect.objectContaining({ channelId: "matrix" }),
    );
    expect(hookMocks.runner.runMessageSent.mock.calls[1]?.[0]).not.toHaveProperty("messageId");
  });

  it("fails sends when required delivery pinning fails", async () => {
    hookMocks.runner.hasHooks.mockImplementation((name?: string) => name === "message_sent");
    const events: TrustedMessageAuditEvent[] = [];
    const unsubscribe = onTrustedMessageAuditEvent((event) => events.push(event));
    const pinDeliveredMessage = vi
      .fn<OutboundPinDeliveredMessage>()
      .mockRejectedValue(new Error("pin denied"));
    installTextOutbound({ channel: "matrix", messageId: "mx-1" }, { pinDeliveredMessage });

    try {
      await expect(
        deliverMatrix({
          to: "!room:1",
          payloads: [{ text: "hello", delivery: { pin: { enabled: true, required: true } } }],
          skipQueue: true,
        }),
      ).rejects.toThrow("pin denied");
    } finally {
      unsubscribe();
    }

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      status: "failed",
      errorCode: "message_delivery_partial_failure",
      outcome: "failed",
      failureStage: "platform_send",
      deliveryKind: "text",
      resultCount: 1,
      messageId: "mx-1",
    });
    expect(JSON.stringify(events)).not.toContain("pin denied");
    expect(hookMocks.runner.runMessageSent).toHaveBeenCalledOnce();
    expect(hookMocks.runner.runMessageSent).toHaveBeenCalledWith(
      expect.objectContaining({ content: "hello", messageId: "mx-1", success: true }),
      expect.objectContaining({ channelId: "matrix" }),
    );
  });

  it("keeps adapter side effects unknown when required pinning has no message identity", async () => {
    const events: TrustedMessageAuditEvent[] = [];
    const unsubscribe = onTrustedMessageAuditEvent((event) => events.push(event));
    installTextOutbound({ channel: "matrix", messageId: "" });

    try {
      await expect(
        deliverMatrix({
          to: "!room:1",
          payloads: [{ text: "hello", delivery: { pin: { enabled: true, required: true } } }],
          skipQueue: true,
        }),
      ).rejects.toThrow("no delivered message id was returned");
    } finally {
      unsubscribe();
    }

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      status: "unknown",
      outcome: "unknown",
      failureStage: "platform_send",
      resultCount: 0,
    });
    expect(events[0]).not.toHaveProperty("errorCode");
    expect(events[0]).not.toHaveProperty("deliveryKind");
  });

  it("pins the first delivered media message for multi-media payloads", async () => {
    hookMocks.runner.hasHooks.mockImplementation((name?: string) => name === "message_sent");
    const order: string[] = [];
    const sendText = vi.fn().mockResolvedValue({ channel: "matrix", messageId: "mx-text" });
    const sendMedia = vi
      .fn()
      .mockResolvedValueOnce({ channel: "matrix", messageId: "mx-1" })
      .mockResolvedValueOnce({ channel: "matrix", messageId: "mx-2" });
    const pinDeliveredMessage = vi.fn<OutboundPinDeliveredMessage>(async () => {
      order.push("pin");
    });
    const afterDeliverPayload = vi.fn<NonNullable<ChannelOutboundAdapter["afterDeliverPayload"]>>(
      async () => {
        order.push("after-delivery");
      },
    );
    setTestOutbound({ sendText, sendMedia, pinDeliveredMessage, afterDeliverPayload });

    await deliverMatrix({
      to: "!room:1",
      payloads: [
        {
          text: "caption",
          mediaUrls: ["https://example.com/a.png", "https://example.com/b.png"],
          delivery: { pin: true },
        },
      ],
      onDeliveredPayload: () => order.push("delivered"),
      onMessageSentEvent: () => order.push("message-sent-staged"),
    });

    expect(sendMedia).toHaveBeenCalledTimes(2);
    const pinOptions = requireMockCallArg(pinDeliveredMessage, "pin delivered message");
    expect(pinOptions?.messageId).toBe("mx-1");
    expect(order).toEqual(["delivered", "message-sent-staged", "pin", "after-delivery"]);
    expect(requireMockCallArg(afterDeliverPayload, "after delivered payload").results).toEqual([
      { channel: "matrix", messageId: "mx-1" },
      { channel: "matrix", messageId: "mx-2" },
    ]);
    expect(hookMocks.runner.runMessageSent).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "mx-2", success: true }),
      expect.any(Object),
    );
  });

  it.each(["caption", "   "])("handles a missing media sender with fallback %j", async (text) => {
    const hasFallback = text.trim().length > 0;
    const afterDeliverPayload = vi.fn();
    const onDeliveredPayload = vi.fn();
    if (!hasFallback) {
      hookMocks.runner.hasHooks.mockReturnValue(true);
    }
    const sendText = installTextOutbound(
      { channel: "matrix", messageId: hasFallback ? "mx-1" : "mx-3" },
      hasFallback ? { afterDeliverPayload } : {},
    );
    const delivery = deliverMatrix({
      to: "!room:1",
      payloads: [
        { text, mediaUrl: "https://example.com/file.png", spokenText: "Unsent speech transcript" },
      ],
      ...(hasFallback ? { onDeliveredPayload } : {}),
    });
    if (hasFallback) {
      await expect(delivery).resolves.toEqual([{ channel: "matrix", messageId: "mx-1" }]);
      expect(sendText).toHaveBeenCalledTimes(1);
      expect(requireMockCallArg(sendText, "sendText").text).toBe("caption");
      expect(onDeliveredPayload).toHaveBeenCalledWith(
        expect.objectContaining({ text: "caption", mediaUrls: [] }),
      );
      expect(
        requireMockCallArg(afterDeliverPayload, "after delivered payload").payload,
      ).toMatchObject({ text: "caption", mediaUrl: "https://example.com/file.png" });
      expect(mocks.commitConfirmedVisibleMessage).toHaveBeenCalledOnce();
      expect(mocks.commitConfirmedVisibleMessage.mock.calls[0]?.[0].payload).toEqual({
        text: "caption",
      });
    } else {
      await expect(delivery).rejects.toThrow(
        "Plugin outbound adapter does not implement sendMedia or sendFormattedMedia and no text fallback is available for media payload",
      );
      expect(sendText).not.toHaveBeenCalled();
      expect(hookMocks.runner.runMessageSent).not.toHaveBeenCalled();
      expect(mocks.commitConfirmedVisibleMessage).not.toHaveBeenCalled();
    }
    const warnCall = requireMockCall(logMocks.warn, "warn");
    expect(warnCall[0]).toBe(
      "Plugin outbound adapter does not implement sendMedia or sendFormattedMedia; media URLs will be dropped and text fallback will be used",
    );
    expect(warnCall[1]).toMatchObject({ channel: "matrix", mediaCount: 1 });
  });
  it("carries the first receipt-created thread through later text, media, pins, and hooks", async () => {
    const createResult = (messageId: string, threadId?: string) => ({
      channel: "matrix" as const,
      messageId,
      receipt: createMessageReceiptFromOutboundResults({
        results: [{ channel: "matrix", messageId }],
        ...(threadId ? { threadId } : {}),
      }),
    });
    const sendText = vi.fn<NonNullable<ChannelOutboundAdapter["sendText"]>>(
      async ({ text, threadId }) =>
        createResult(`text:${text}`, text === "starter" ? "thread-created" : String(threadId)),
    );
    const sendMedia = vi.fn<NonNullable<ChannelOutboundAdapter["sendMedia"]>>(
      async ({ mediaUrl, threadId }) => createResult(`media:${mediaUrl}`, String(threadId)),
    );
    const pinDeliveredMessage = vi.fn();
    const afterDeliverPayload = vi.fn();
    const adoptTargetFromDelivery = vi.fn<
      NonNullable<ChannelOutboundAdapter["adoptTargetFromDelivery"]>
    >(({ result }) => (result.receipt?.threadId ? { threadId: result.receipt.threadId } : null));
    setTestOutbound({
      sendText,
      afterDeliverPayload,
      adoptTargetFromDelivery,
      normalizePayload: ({ payload }) => (payload.text === "suppress" ? null : payload),
      sendMedia,
      pinDeliveredMessage,
    });

    const payloads: Parameters<typeof createUnmodifiedPreparedOutboundBatch>[0] = [
      { text: "suppress" },
      { text: "starter", delivery: { pin: true } },
      { text: "later text", delivery: { pin: true } },
      {
        text: "images",
        mediaUrls: ["https://example.com/one.png", "https://example.com/two.png"],
        delivery: { pin: true },
      },
    ];
    await deliverOutboundPayloadsCore({
      cfg: {},
      channel: "matrix",
      to: "room-parent",
      payloads: [...payloads],
      preparedBatch: createUnmodifiedPreparedOutboundBatch(payloads),
    });

    expect(sendText.mock.calls.map(([ctx]) => ctx.threadId)).toEqual([undefined, "thread-created"]);
    expect(sendMedia.mock.calls.map(([ctx]) => ctx.threadId)).toEqual([
      "thread-created",
      "thread-created",
    ]);
    expect(pinDeliveredMessage.mock.calls.map(([ctx]) => ctx.target.threadId)).toEqual([
      "thread-created",
      "thread-created",
      "thread-created",
    ]);
    expect(afterDeliverPayload.mock.calls.map(([ctx]) => ctx.target.threadId)).toEqual([
      "thread-created",
      "thread-created",
      "thread-created",
    ]);
    expect(adoptTargetFromDelivery).toHaveBeenCalledTimes(1);
  });
});

const emptyRegistry = createTestRegistry([]);
const defaultRegistry = createTestRegistry([
  {
    pluginId: "matrix",
    plugin: createOutboundTestPlugin({ id: "matrix", outbound: matrixOutboundForTest }),
    source: "test",
  },
]);
