import {
  deliveryTraceScenarios,
  expectDeliveryTraceMatchesGolden,
  runDeliveryTraceScenario,
  type DeliveryTraceInStep,
  type DeliveryTraceScenario,
  type WireRecorder,
} from "openclaw/plugin-sdk/channel-contract-testing";
import { resolveMarkdownTableMode } from "openclaw/plugin-sdk/markdown-table-runtime";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { beforeAll, describe, it, vi } from "vitest";
import {
  createRecordingMatrixClient,
  installMatrixDeliveryTraceRuntime,
} from "./delivery-trace.test-support.js";
import {
  createMatrixHandlerTestHarness,
  createMatrixTextMessageEvent,
} from "./matrix/monitor/handler.test-helpers.js";

const ROOM_ID = "!room:example.org";
const INBOUND_EVENT_ID = "$inbound-1";

beforeAll(installMatrixDeliveryTraceRuntime);

type MatrixTraceDeliver = (payload: ReplyPayload, info: { kind: string }) => Promise<void>;

type MatrixTraceReplyOptions = {
  onPartialReply?: (payload: { text: string }) => void;
  onBlockReplyQueued?: (
    payload: { text?: string },
    context?: { assistantMessageIndex?: number },
  ) => Promise<void> | void;
  onAssistantMessageStart?: () => void;
};

async function setupMatrixTrace(recorder: WireRecorder) {
  let capturedDeliver: MatrixTraceDeliver | undefined;
  let capturedOnReplyStart: (() => Promise<void> | void) | undefined;
  let capturedOnIdle: (() => void) | undefined;
  let capturedReplyOptions: MatrixTraceReplyOptions | undefined;
  const { promise: captured, resolve: resolveCaptured } = Promise.withResolvers<void>();
  const notifyCaptured = () => {
    if (capturedDeliver && capturedReplyOptions) {
      resolveCaptured?.();
    }
  };

  type DispatchResult = { queuedFinal: boolean; counts: { final: number; block: number } };
  const { promise: runGate, resolve: releaseRun } = Promise.withResolvers<DispatchResult>();

  const { handler } = createMatrixHandlerTestHarness({
    streaming: "partial",
    blockStreamingEnabled: true,
    client: createRecordingMatrixClient(recorder),
    resolveMarkdownTableMode: () => resolveMarkdownTableMode({ cfg: {}, channel: "matrix" }),
    createReplyDispatcherWithTyping: (options: Record<string, unknown> | undefined) => {
      capturedDeliver = options?.deliver as MatrixTraceDeliver | undefined;
      capturedOnReplyStart = options?.onReplyStart as typeof capturedOnReplyStart;
      capturedOnIdle = options?.onIdle as typeof capturedOnIdle;
      notifyCaptured();
      return {
        dispatcher: { markComplete: () => {}, waitForIdle: async () => {} },
        replyOptions: {},
        markDispatchIdle: () => {},
        markRunComplete: () => {},
      };
    },
    dispatchInboundMessage: (async (args: { replyOptions?: MatrixTraceReplyOptions }) => {
      capturedReplyOptions = args?.replyOptions;
      notifyCaptured();
      const result = await runGate;
      return { queuedFinal: result.queuedFinal, counts: { ...result.counts, tool: 0 } };
    }) as never,
  });

  const handlerDone = handler(
    ROOM_ID,
    createMatrixTextMessageEvent({
      eventId: INBOUND_EVENT_ID,
      body: "deploy status?",
      originServerTs: Date.now(),
    }),
  );
  await Promise.race([
    captured,
    handlerDone.then(() => {
      throw new Error("matrix handler settled before capturing dispatcher wiring");
    }),
  ]);
  await vi.advanceTimersByTimeAsync(0);

  let assistantMessageIndex = 0;
  const startAssistantMessage = () => {
    assistantMessageIndex += 1;
    capturedReplyOptions?.onAssistantMessageStart?.();
  };

  return async (step: DeliveryTraceInStep) => {
    switch (step.kind) {
      case "reply-start":
        await capturedOnReplyStart?.();
        startAssistantMessage();
        break;
      case "partial":
        capturedReplyOptions?.onPartialReply?.({ text: step.text });
        break;
      case "block-final":
        await capturedReplyOptions?.onBlockReplyQueued?.(
          { text: step.text },
          { assistantMessageIndex },
        );
        await capturedDeliver?.({ text: step.text }, { kind: "block" });
        break;
      case "tool-progress":
        if (step.phase === "result") {
          startAssistantMessage();
        }
        break;
      case "final":
        await capturedDeliver?.(
          {
            ...(step.text !== undefined ? { text: step.text } : {}),
            ...(step.mediaUrls ? { mediaUrls: step.mediaUrls } : {}),
            ...(step.isError ? { isError: true } : {}),
          },
          { kind: "final" },
        );
        releaseRun?.({ queuedFinal: true, counts: { final: 1, block: 0 } });
        await handlerDone;
        break;
      case "cancel":
        releaseRun?.({ queuedFinal: false, counts: { final: 0, block: 0 } });
        await handlerDone;
        break;
      case "idle":
        capturedOnIdle?.();
        break;
      case "wire-fault":
        throw new Error("matrix trace scenarios do not script wire faults");
    }
  };
}

const GEN_ONE_PARTIAL = "Build check:";
const GEN_ONE_BLOCK = "Build check: all suites green.";
const GEN_TWO_PARTIAL = "Deploying to production now.";
const GEN_TWO_PREVIEW = "Deploying to production now. Watching health checks.";
const GEN_TWO_FINAL = "Deploying to production now. Health checks green.";
const IN_PLACE_PARTIAL = "Ship checklist complete.";
const IN_PLACE_FINAL = "Ship checklist complete. Tagging the release.";
const MENTION_PARTIAL = "Paging @oncall:example.org";
const MENTION_FINAL = "Paging @oncall:example.org for the deploy review.";

const MATRIX_TRACE_SCENARIOS: readonly DeliveryTraceScenario[] = [
  {
    name: "streaming-happy-multi-generation",
    steps: [
      { kind: "reply-start" },
      { kind: "partial", text: GEN_ONE_PARTIAL },
      { kind: "advance", ms: 400 },
      { kind: "partial", text: GEN_ONE_BLOCK },
      { kind: "advance", ms: 700 },
      { kind: "block-final", text: GEN_ONE_BLOCK },
      { kind: "tool-progress", name: "deploy", phase: "start" },
      { kind: "tool-progress", name: "deploy", phase: "result" },
      { kind: "partial", text: GEN_TWO_PARTIAL },
      { kind: "advance", ms: 400 },
      { kind: "partial", text: GEN_TWO_PREVIEW },
      { kind: "advance", ms: 700 },
      { kind: "final", text: GEN_TWO_FINAL },
      { kind: "idle" },
    ],
  },
  {
    name: "final-in-place",
    steps: [
      { kind: "reply-start" },
      { kind: "partial", text: IN_PLACE_PARTIAL },
      { kind: "advance", ms: 400 },
      { kind: "partial", text: IN_PLACE_FINAL },
      { kind: "advance", ms: 700 },
      { kind: "final", text: IN_PLACE_FINAL },
      { kind: "idle" },
    ],
  },
  {
    name: "final-mentions-fresh",
    steps: [
      { kind: "reply-start" },
      { kind: "partial", text: MENTION_PARTIAL },
      { kind: "advance", ms: 400 },
      { kind: "partial", text: MENTION_FINAL },
      { kind: "advance", ms: 700 },
      { kind: "final", text: MENTION_FINAL },
      { kind: "idle" },
    ],
  },
  deliveryTraceScenarios["cancel-mid-stream"],
];

describe("matrix delivery trace goldens", () => {
  for (const scenario of MATRIX_TRACE_SCENARIOS) {
    it(`records ${scenario.name}`, async () => {
      const events = await runDeliveryTraceScenario({
        scenario,
        setup: setupMatrixTrace,
      });
      expectDeliveryTraceMatchesGolden({
        goldenUrl: new URL(`./__traces__/${scenario.name}.trace.jsonl`, import.meta.url),
        events,
      });
    });
  }
});
