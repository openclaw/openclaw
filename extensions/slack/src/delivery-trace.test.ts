import type { WebClient } from "@slack/web-api";
import { ChatStreamer } from "@slack/web-api/dist/chat-stream.js";
import { projectAgentToolActivity } from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  expectDeliveryTraceMatchesGolden,
  runDeliveryTraceScenario,
  type DeliveryTraceInStep,
  type DeliveryTraceStep,
  type TraceEvent,
} from "openclaw/plugin-sdk/channel-contract-testing";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { ReplyDispatchKind, ReplyPayload } from "openclaw/plugin-sdk/reply-runtime";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mergeSlackAccountConfig } from "./accounts.js";
import {
  BLOCKS_FINAL_PRESENTATION,
  BLOCKS_FINAL_TEXT,
  SHORT_FINAL_TEXT,
  assertSlackSteeringTransportTrace,
  collectSlackWireTexts,
  createSlackHttpRecorder,
  createSlackTsNormalizer,
  assertSlackProgressMentionHttpTrace,
} from "./delivery-trace.test-support.js";
import { noteSlackDraftConversationMessage } from "./draft-message-boundaries.js";
import { registerSlackMessageEvents } from "./monitor/events/messages.js";
import { createSlackSystemEventTestHarness } from "./monitor/events/system-event-test-harness.js";
import { createSlackMessageHandler } from "./monitor/message-handler.js";
import {
  createInboundSlackTestContext,
  createSlackSessionStoreFixture,
} from "./monitor/message-handler/prepare.test-helpers.js";
import type { PreparedSlackMessage } from "./monitor/message-handler/types.js";
import { setSlackSessionStatus } from "./session-status.js";
import { markSlackStreamsStopped } from "./streaming.js";

type RecordedWireCall = {
  method: string;
  target?: string;
  payload?: unknown;
  result?: unknown;
};

type CapturedTurn = Parameters<
  typeof import("openclaw/plugin-sdk/channel-inbound").dispatchChannelInboundTurn
>[0];
type TurnCounts = Record<ReplyDispatchKind, number>;
type TurnOutcome = { queuedFinal: boolean; counts: TurnCounts };

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void };

type SlackTraceState = {
  recordWireCall: (call: RecordedWireCall) => void;
  client: Record<string, unknown> | null;
  turn: CapturedTurn | null;
  turnStarted: Deferred<void> | null;
  turnOutcome: Deferred<TurnOutcome> | null;
  scriptTurn?: (turn: CapturedTurn) => Promise<TurnOutcome>;
  dispatchDone: Promise<void> | null;
  tsCounter: number;
  rejectStartStreamCode: string | undefined;
  rejectStreamCode?: string;
};

const traceRuntimeError = vi.fn();

const traceState = vi.hoisted((): SlackTraceState => ({
  recordWireCall: () => {},
  client: null,
  turn: null,
  turnStarted: null,
  turnOutcome: null,
  dispatchDone: null,
  tsCounter: 0,
  rejectStartStreamCode: undefined,
}));

vi.mock("openclaw/plugin-sdk/channel-inbound", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/channel-inbound")>();
  return {
    ...actual,
    dispatchChannelInboundTurn: async (params: CapturedTurn) => {
      traceState.turn = params;
      traceState.turnStarted?.resolve();
      const outcome = traceState.scriptTurn?.(params) ?? traceState.turnOutcome?.promise;
      if (!outcome) {
        throw new Error("trace turn outcome gate not initialized");
      }
      return {
        admission: { kind: "dispatch" },
        dispatched: true,
        ctxPayload: params.ctxPayload,
        routeSessionKey: params.route.sessionKey,
        dispatchResult: await outcome,
      };
    },
  };
});

vi.mock("./client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./client.js")>();
  const traceClient = () => {
    if (!traceState.client) {
      throw new Error("trace Slack client not initialized");
    }
    return traceState.client as never;
  };
  return {
    ...actual,
    createSlackReadClient: traceClient,
    createSlackWebClient: traceClient,
    createSlackWriteClient: traceClient,
    getSlackWriteClient: traceClient,
    getSlackListenerWriteClient: traceClient,
  };
});

import { dispatchPreparedSlackMessage } from "./monitor/message-handler/dispatch.js";

afterAll(() => {
  vi.doUnmock("openclaw/plugin-sdk/channel-inbound");
  vi.doUnmock("./client.js");
  vi.resetModules();
});

afterEach(async () => {
  traceState.turnOutcome?.resolve({ queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } });
  await traceState.dispatchDone?.catch(() => {});
  traceState.client = null;
  traceState.turn = null;
  traceState.turnStarted = null;
  traceState.turnOutcome = null;
  traceState.scriptTurn = undefined;
  traceState.dispatchDone = null;
  traceState.rejectStartStreamCode = undefined;
  traceState.rejectStreamCode = undefined;
});

const CHANNEL_ID = "C0TRACE";
const USER_ID = "U0TRACE";
const TEAM_ID = "T0TRACE";
const INBOUND_TS = "1767225600.000100";

type SlackTraceScenarioName =
  | "streaming-happy-native"
  | "short-final-native-rejection"
  | "final-blocks-and-text"
  | "cancel-mid-stream"
  | "progress-compact-commentary"
  | "progress-session-card"
  | "progress-native-unified"
  | "native-prose-then-exec-failed"
  | "preview-exec-failed-then-prose";

const NATIVE_SCENARIOS = new Set<SlackTraceScenarioName>([
  "streaming-happy-native",
  "short-final-native-rejection",
  "final-blocks-and-text",
  "native-prose-then-exec-failed",
]);

const NATIVE_PROGRESS_NARRATION =
  "I’m checking the native Slack stream before applying the focused patch.";
const NATIVE_PROGRESS_NARRATION_UPDATED = `${NATIVE_PROGRESS_NARRATION} I’m applying it now.`;

const EXEC_FAILED_TRACE = "⚠️ 🛠️ Exec failed: ";
const EXEC_FAILED_PROSE = "The directory is missing.";
const COMPACT_COMMENTARY_TEXT = "Checking the current Slack behavior.";
const COMPACT_COMMENTARY_TEXT_UPDATED =
  "Checking the current Slack behavior and preparing the focused fix.";
const COMPACT_FINAL_TEXT = "Compact Slack progress is ready.";

function turnSteps(...steps: DeliveryTraceStep[]): DeliveryTraceStep[] {
  return [{ kind: "reply-start" }, ...steps, { kind: "idle" }];
}

const slackTraceScenarios: Record<
  Exclude<SlackTraceScenarioName, "streaming-happy-native">,
  readonly DeliveryTraceStep[]
> = {
  "short-final-native-rejection": turnSteps(
    { kind: "partial", text: "All checks passed." },
    { kind: "advance", ms: 300 },
    { kind: "final", text: SHORT_FINAL_TEXT },
  ),
  "final-blocks-and-text": turnSteps({ kind: "final", text: BLOCKS_FINAL_TEXT }),
  "cancel-mid-stream": turnSteps(
    { kind: "partial", text: "Working on the fix" },
    { kind: "advance", ms: 300 },
    { kind: "partial", text: "Working on the fix: patching now." },
    { kind: "advance", ms: 1100 },
    { kind: "cancel" },
  ),
  "progress-compact-commentary": turnSteps(
    { kind: "partial", text: COMPACT_COMMENTARY_TEXT },
    { kind: "advance", ms: 2000 },
    { kind: "tool-progress", name: "read", phase: "start" },
    { kind: "partial", text: COMPACT_COMMENTARY_TEXT_UPDATED },
    { kind: "advance", ms: 2000 },
    { kind: "final", text: COMPACT_FINAL_TEXT },
  ),
  "progress-session-card": turnSteps(
    { kind: "tool-progress", name: "read", phase: "start" },
    { kind: "advance", ms: 2000 },
    { kind: "tool-progress", name: "read", phase: "result" },
    { kind: "final", text: "The session card is complete." },
  ),
  "progress-native-unified": turnSteps(
    { kind: "partial", text: NATIVE_PROGRESS_NARRATION },
    { kind: "tool-progress", name: "write", phase: "start" },
    { kind: "advance", ms: 2000 },
    { kind: "partial", text: NATIVE_PROGRESS_NARRATION_UPDATED },
    { kind: "tool-progress", name: "write", phase: "result" },
    { kind: "final", text: "The unified native Slack turn is complete." },
  ),
  "native-prose-then-exec-failed": turnSteps(
    { kind: "final", text: EXEC_FAILED_PROSE },
    { kind: "final", text: EXEC_FAILED_TRACE },
  ),
  "preview-exec-failed-then-prose": turnSteps(
    { kind: "partial", text: EXEC_FAILED_TRACE },
    { kind: "advance", ms: 1100 },
    { kind: "partial", text: EXEC_FAILED_PROSE },
    { kind: "advance", ms: 1100 },
    { kind: "final", text: EXEC_FAILED_PROSE },
  ),
};

function nextSlackTs(): string {
  traceState.tsCounter += 1;
  return `1767225601.${String(traceState.tsCounter).padStart(6, "0")}`;
}

function nativeCardConfig(toolProgress: boolean, label?: string) {
  return (prepared: PreparedSlackMessage) => {
    prepared.account.config.streaming = {
      mode: "progress",
      progress: { style: "card", nativeTaskCards: true, toolProgress, label },
    };
  };
}

function stopNativeCard(ts: string | undefined) {
  if (!ts) {
    throw new Error("Missing Slack stream timestamp");
  }
  markSlackStreamsStopped(traceState.client as unknown as WebClient, CHANNEL_ID, [ts]);
}

function noteHumanThreadReply() {
  noteSlackDraftConversationMessage({
    accountId: "default",
    channelId: CHANNEL_ID,
    threadTs: INBOUND_TS,
    messageTs: nextSlackTs(),
    userId: "U_SECOND",
    botUserId: "UBOT",
  });
}

function asWireString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function stripToken(args: Record<string, unknown>): Record<string, unknown> {
  const { token: _token, ...rest } = args;
  return rest;
}

function createRecordingSlackClient(): Record<string, unknown> {
  const record = (
    method: string,
    args: Record<string, unknown>,
    target: unknown,
    result?: unknown,
  ) => {
    traceState.recordWireCall({
      method,
      target: asWireString(target),
      payload: stripToken(args),
      result,
    });
  };
  const unexpected = (method: string) => async () => {
    throw new Error(`unexpected Slack wire call: ${method}`);
  };
  const acknowledge =
    (method: string, includeChannel = false) =>
    async (args: Record<string, unknown>) => {
      const error = method === "chat.update" ? undefined : traceState.rejectStreamCode;
      if (error) {
        record(method, args, args.ts, { ok: false, error });
        throw Object.assign(new Error(`An API error occurred: ${error}`), {
          data: { ok: false, error },
        });
      }
      record(method, args, args.ts, { ok: true });
      return { ok: true, ts: args.ts, ...(includeChannel ? { channel: args.channel } : {}) };
    };
  const client: Record<string, unknown> = {
    chat: {
      postMessage: async (args: Record<string, unknown>) => {
        const ts = nextSlackTs();
        record("chat.postMessage", args, args.channel, { ts });
        return {
          ok: true,
          channel: args.channel,
          ts,
          message: { ts, ...(args.thread_ts ? { thread_ts: args.thread_ts } : {}) },
        };
      },
      update: acknowledge("chat.update", true),
      delete: async (args: Record<string, unknown>) => {
        record("chat.delete", args, args.ts, { ok: true });
        return { ok: true };
      },
      startStream: async (args: Record<string, unknown>) => {
        const rejectCode = traceState.rejectStartStreamCode;
        if (rejectCode) {
          traceState.rejectStartStreamCode = undefined;
          record("chat.startStream", args, args.channel, { ok: false, error: rejectCode });
          const err = new Error(`An API error occurred: ${rejectCode}`);
          (err as Error & { data?: unknown }).data = { ok: false, error: rejectCode };
          throw err;
        }
        const ts = nextSlackTs();
        record("chat.startStream", args, args.channel, { ts });
        return { ok: true, ts };
      },
      appendStream: acknowledge("chat.appendStream"),
      stopStream: acknowledge("chat.stopStream"),
    },
    users: {
      info: async (args: Record<string, unknown>) => {
        record("users.info", args, args.user, { team_id: TEAM_ID });
        return { ok: true, user: { team_id: TEAM_ID } };
      },
    },
    apiCall: async (method: string, args: Record<string, unknown>) => {
      record(method, args, `${asWireString(args.channel_id)}/${asWireString(args.thread_ts)}`, {
        ok: true,
      });
      return { ok: true };
    },
    conversations: { open: unexpected("conversations.open") },
    reactions: Object.fromEntries(
      ["add", "remove"].map((action) => [
        action,
        async (args: Record<string, unknown>) => {
          traceState.recordWireCall({ method: `reactions.${action}`, payload: stripToken(args) });
          return { ok: true };
        },
      ]),
    ),
  };
  client.chatStream = (args: unknown) =>
    new ChatStreamer(client as never, { debug: () => {} } as never, args as never, {});
  return client;
}

function createPreparedTraceMessage(scenario: SlackTraceScenarioName): PreparedSlackMessage {
  const progressCard = scenario === "progress-session-card";
  const nativeProgress = scenario === "progress-native-unified";
  const progressModes = {
    "progress-compact-commentary": {
      mode: "progress",
      nativeTransport: true,
      progress: {
        style: "compact",
        nativeTaskCards: true,
        label: false,
        commentary: true,
        toolProgress: false,
      },
    },
    "progress-session-card": { progress: { nativeTaskCards: false, toolProgress: true } },
    "progress-native-unified": { mode: "progress", progress: { toolProgress: true } },
  } satisfies Partial<
    Record<
      SlackTraceScenarioName,
      NonNullable<PreparedSlackMessage["account"]["config"]["streaming"]>
    >
  >;
  const streaming =
    scenario === "progress-compact-commentary" || progressCard || nativeProgress
      ? progressModes[scenario]
      : { mode: "partial", nativeTransport: NATIVE_SCENARIOS.has(scenario) };
  const cfg: OpenClawConfig = { channels: { slack: { enabled: true } } };
  if (progressCard || nativeProgress) {
    cfg.gateway = {
      publicOrigin: "https://team.openclaw.ai",
      controlUi: { basePath: "/openclaw" },
    };
  }
  const client = traceState.client;
  if (!client) {
    throw new Error("trace Slack client not initialized");
  }
  const prepared = {
    ctx: {
      cfg,
      runtime: { log: () => {}, error: traceRuntimeError },
      botToken: "xoxb-trace",
      app: { client },
      teamId: TEAM_ID,
      botUserId: "UBOT",
      botId: "BBOT",
      textLimit: 4000,
      typingReaction: "",
      allowFrom: [],
      setSlackSessionStatus: ((p) =>
        setSlackSessionStatus({ ...p, client: client as unknown as WebClient }).then(
          ({ ok }) => ok,
        )) satisfies PreparedSlackMessage["ctx"]["setSlackSessionStatus"],
    },
    account: {
      accountId: "default",
      config: { streaming },
    },
    message: {
      type: "message",
      channel: CHANNEL_ID,
      channel_type: "channel",
      user: USER_ID,
      ts: INBOUND_TS,
      event_ts: INBOUND_TS,
      text: "trace inbound",
    },
    route: {
      agentId: "trace-agent",
      accountId: "default",
      sessionKey: "slack:channel:c0trace",
      mainSessionKey: "main",
      lastRoutePolicy: "session",
    },
    channelConfig: null,
    replyTarget: `channel:${CHANNEL_ID}`,
    ctxPayload: { SessionKey: "slack:channel:c0trace", ChatType: "channel" },
    turn: { record: {} },
    replyToMode: "all",
    isDirectMessage: false,
    isRoomish: true,
    ackReactionValue: "eyes",
    ackReactionPromise: null,
  };
  return prepared as unknown as PreparedSlackMessage;
}

async function setupSlackTrace(
  recorder: { recordWireCall: (call: RecordedWireCall) => void },
  scenario: SlackTraceScenarioName,
  configure?: (prepared: PreparedSlackMessage) => void,
  httpClient?: WebClient,
) {
  traceState.recordWireCall = recorder.recordWireCall;
  traceState.tsCounter = 0;
  traceRuntimeError.mockClear();
  const counts: TurnCounts = { tool: 0, block: 0, final: 0 };
  traceState.turn = null;
  traceState.turnStarted = createDeferred<void>();
  traceState.turnOutcome = createDeferred<{ queuedFinal: boolean; counts: TurnCounts }>();
  traceState.rejectStartStreamCode =
    scenario === "short-final-native-rejection"
      ? "method_not_supported_for_channel_type"
      : undefined;
  traceState.client = httpClient
    ? (httpClient as unknown as Record<string, unknown>)
    : createRecordingSlackClient();

  const prepared = createPreparedTraceMessage(scenario);
  configure?.(prepared);
  const dispatchDone = dispatchPreparedSlackMessage(prepared);
  traceState.dispatchDone = dispatchDone;
  await traceState.turnStarted.promise;
  const turn = traceState.turn as SlackTraceState["turn"];
  if (!turn) {
    throw new Error("trace turn wiring was not captured");
  }
  const { dispatcherOptions: options, delivery, replyOptions = {} } = turn;

  const deliver = async (payload: ReplyPayload, kind: ReplyDispatchKind) => {
    const transformed = options?.transformReplyPayload
      ? options.transformReplyPayload(payload)
      : payload;
    if (!transformed) {
      return;
    }
    try {
      await delivery.deliver(transformed, { kind });
      counts[kind] += 1;
    } catch (err) {
      delivery.onError?.(err, { kind });
    }
  };

  return async (step: DeliveryTraceInStep) => {
    switch (step.kind) {
      case "reply-start":
        await options?.typingCallbacks?.onReplyStart?.();
        break;
      case "partial":
        if (scenario === "progress-compact-commentary" || scenario === "progress-native-unified") {
          await replyOptions.onItemEvent?.({
            kind: "preamble",
            itemId: "preamble-1",
            progressText: step.text,
          });
          if (scenario === "progress-native-unified") {
            await deliver({ text: step.text, isCommentary: true }, "block");
          }
        } else {
          await replyOptions.onPartialReply?.({ text: step.text });
        }
        break;
      case "tool-progress": {
        const activity = {
          toolCallId: `${step.name}-call-1`,
          name: step.name,
          phase: step.phase,
          args:
            scenario === "progress-native-unified"
              ? { path: "src/native-card.ts", content: "const unified = true;\n" }
              : undefined,
        };
        await replyOptions.onItemEvent?.(
          projectAgentToolActivity({
            ...activity,
            ...(step.phase === "result" ? { status: "completed" as const } : {}),
          }),
        );
        if (step.phase === "start") {
          await replyOptions.onToolStart?.(activity);
        }
        if (replyOptions.suppressDefaultToolProgressMessages !== true) {
          await deliver({ text: `Using tool: ${step.name} (${step.phase})` }, "tool");
        }
        break;
      }
      case "final":
        await deliver(
          {
            ...(step.text !== undefined ? { text: step.text } : {}),
            ...(step.mediaUrls ? { mediaUrls: step.mediaUrls } : {}),
            ...(step.isError ? { isError: true } : {}),
            ...(scenario === "final-blocks-and-text"
              ? { presentation: BLOCKS_FINAL_PRESENTATION }
              : {}),
          } as ReplyPayload,
          "final",
        );
        break;
      case "cancel":
        break;
      case "idle": {
        options?.typingCallbacks?.onIdle?.();
        options?.typingCallbacks?.onCleanup?.();
        await vi.advanceTimersByTimeAsync(0);
        traceState.turnOutcome?.resolve({
          queuedFinal: counts.final > 0,
          counts: { ...counts },
        });
        await traceState.dispatchDone;
        break;
      }
      case "block-final":
        throw new Error("slack trace scenarios do not script block-final steps");
      case "wire-fault":
        throw new Error("slack trace scenarios script wire faults via the recording client");
    }
  };
}

function runSlackTrace(
  scenario: keyof typeof slackTraceScenarios,
  options: {
    name?: string;
    steps?: readonly DeliveryTraceStep[];
    configure?: Parameters<typeof setupSlackTrace>[2];
    record?: (call: RecordedWireCall) => void;
    beforeStep?: (step: DeliveryTraceInStep) => void | Promise<void>;
    normalize?: boolean;
  } = {},
) {
  const {
    name = scenario,
    steps = slackTraceScenarios[scenario],
    configure,
    record,
    beforeStep,
    normalize,
  } = options;
  return runDeliveryTraceScenario({
    scenario: { name, steps },
    setup: async (recorder) => {
      const dispatch = await setupSlackTrace(
        {
          recordWireCall(call) {
            record?.(call);
            recorder.recordWireCall(call);
          },
        },
        scenario,
        configure,
      );
      if (!beforeStep) {
        return dispatch;
      }
      return async (step) => {
        await beforeStep(step);
        await dispatch(step);
      };
    },
    normalize: normalize ? createSlackTsNormalizer() : undefined,
  });
}

function wirePayloads(events: readonly TraceEvent[], method: string) {
  return events
    .filter((event) => event.kind === method)
    .map((event) => (event.data as { payload?: unknown } | undefined)?.payload);
}

describe("slack delivery trace goldens", () => {
  const store = createSlackSessionStoreFixture("slack-progress-clarification-");
  it("keeps the human opener when first handling a long group DM thread", async () => {
    const channel = "G0OPENER";
    const root = {
      type: "message",
      user: "U0OPENERHUMAN",
      text:
        "The opening post contains the decision for this discussion. ".repeat(3) +
        "MPIM-OPENER-C7A92",
      ts: "1767225600.000001",
    };
    const replies = Array.from({ length: 21 }, (_, index) => ({
      type: "message",
      user: USER_ID,
      text: `Discussion reply ${index + 1}`,
      ts: `1767225601.${String(index + 1).padStart(6, "0")}`,
      thread_ts: root.ts,
    }));
    const { client } = createSlackHttpRecorder();
    traceState.client = client as unknown as Record<string, unknown>;
    vi.spyOn(client.conversations, "replies").mockImplementation(async (params) => ({
      ok: true,
      messages: params.limit === 1 ? [root] : [root, ...replies],
      has_more: false,
      response_metadata: { next_cursor: "" },
    }));
    const ingress = createSlackSystemEventTestHarness();
    const ctx = createInboundSlackTestContext({
      app: Object.assign(ingress.ctx.app, { client }),
      cfg: {
        session: { store: store.makeTmpStorePath().storePath },
        messages: { ackReactionScope: "off", inbound: { debounceMs: 0 } },
        channels: { slack: { dm: { groupEnabled: true, groupChannels: [channel] } } },
      },
    });
    ctx.historyLimit = 50;
    ctx.botUserId = "U0OPENERBOT";
    ctx.botId = "B0OPENERBOT";
    ctx.readRuntimeContext = async () => ctx;
    ctx.isRuntimePolicyCurrent = () => true;
    ctx.resolveChannelName = async () => ({ name: "opener-test", type: "mpim" });
    ctx.resolveUserName = async (id) => ({ name: id });
    const handle = createSlackMessageHandler({ ctx });
    registerSlackMessageEvents({
      ctx,
      handleSlackMessage: (event, opts) => handle(event, { ...opts, awaitDispatch: true }),
    });
    traceState.scriptTurn = async (turn) => {
      await turn.replyOptions?.turnAdoptionLifecycle?.onAdopted();
      return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
    };
    const send = (event: typeof root & { thread_ts?: string }) =>
      ingress.getHandler("message")!({
        body: { api_app_id: "A1", team_id: "T1" },
        event: { channel, channel_type: "mpim", ...event },
      });
    await send({
      type: "message",
      user: USER_ID,
      text: "<@U0OPENERBOT> What code ends the opening post?",
      ts: "1767225602.000001",
      thread_ts: root.ts,
    });
    const context = traceState.turn?.ctxPayload;
    expect(context?.ChatType).toBe("group");
    expect(context?.ThreadHistoryBody).toContain(root.text);
    expect(context?.ThreadHistoryBody?.match(/MPIM-OPENER-C7A92/g)).toHaveLength(1);
    expect(context?.ThreadHistoryBody).toContain(`${root.user} (user)`);
    expect(context?.ThreadHistoryBody?.match(/Discussion reply \d+/g)).toHaveLength(20);
    for (const reply of replies.slice(1)) {
      expect(context?.ThreadHistoryBody).toContain(reply.text);
    }
  });

  it.each(["thread", "request"] as const)(
    "accepts a plain reply only during an unanswered channel %s turn",
    async (kind) => {
      const channel = kind === "thread" ? "CSLACKPARTICIPATION" : "CSLACKREQUEST";
      const threadTs = kind === "thread" ? "1767225599.000001" : INBOUND_TS;
      const { client, requests } = createSlackHttpRecorder();
      traceState.client = client as unknown as Record<string, unknown>;
      const ingress = createSlackSystemEventTestHarness();
      const ctx = createInboundSlackTestContext({
        app: Object.assign(ingress.ctx.app, { client }),
        defaultRequireMention: true,
        cfg: {
          session: { store: store.makeTmpStorePath().storePath },
          messages: { ackReactionScope: "off", inbound: { debounceMs: 0 } },
          channels: {
            slack: {
              requireMention: true,
              replyToMode: kind === "thread" ? "all" : "off",
              implicitMentions: { replyToBot: false, threadParticipation: true },
              streaming: { mode: "off" },
            },
          },
        },
      });
      ctx.readRuntimeContext = async () => ctx;
      ctx.isRuntimePolicyCurrent = () => true;
      ctx.resolveChannelName = async () => ({ name: "participation-test", type: "channel" });
      ctx.resolveUserName = async (id) => ({ name: id });
      ctx.runtime.error = traceRuntimeError.mockClear();
      const handle = createSlackMessageHandler({ ctx });
      registerSlackMessageEvents({
        ctx,
        handleSlackMessage: (event, opts) => handle(event, { ...opts, awaitDispatch: true }),
      });
      const send = (text: string, ts: string, root?: string) =>
        ingress.getHandler("message")!({
          body: { api_app_id: "A1", team_id: "T1" },
          event: {
            type: "message",
            channel,
            channel_type: "channel",
            user: USER_ID,
            text,
            ts,
            thread_ts: root,
            parent_user_id: root ? USER_ID : undefined,
          },
        });
      const turns: CapturedTurn["ctxPayload"][] = [];
      traceState.scriptTurn = async (turn) => {
        turns.push(turn.ctxPayload);
        if (turns.length === 1) {
          await turn.replyOptions?.turnAdoptionLifecycle?.onAdopted();
          await send("Plain correction", "1767225601.000001", threadTs);
          expect(turns).toHaveLength(2);
          expect(turns[1]).toMatchObject({
            SessionKey: turns[0]?.SessionKey,
            ImplicitMentionKinds: ["bot_thread_participant"],
          });
          expect(requests.filter((request) => request.method.startsWith("chat."))).toEqual([]);
        }
        return { queuedFinal: false, counts: { tool: 0, block: 0, final: 0 } };
      };
      await send("<@B1> Start work", INBOUND_TS, kind === "thread" ? threadTs : undefined);
      expect(traceRuntimeError).not.toHaveBeenCalled();
      expect(turns).toHaveLength(2);
      await send("Too late", "1767225602.000001", threadTs);
      expect(turns).toHaveLength(2);
      expect(requests.filter((request) => request.method.startsWith("chat."))).toEqual([]);
    },
  );

  const cases = [
    { channelType: "channel", progress: { style: "compact" }, replyToMode: "off" },
    { channelType: "channel", progress: { style: "card", toolProgress: true }, replyToMode: "off" },
    { channelType: "mpim", progress: { style: "compact" }, replyToMode: "off" },
    { channelType: "mpim", progress: { style: "compact" }, replyToMode: "all" },
  ] as const;

  it.each(cases)("keeps replies under $progress.style ($channelType/$replyToMode)", async (c) => {
    const { channelType, progress, replyToMode } = c;
    const channel =
      channelType === "mpim" ? `G${replyToMode.toUpperCase()}` : `C${progress.style.toUpperCase()}`;
    const { client, requests } = createSlackHttpRecorder();
    traceState.client = client as unknown as Record<string, unknown>;
    const ingress = createSlackSystemEventTestHarness();
    const ctx = createInboundSlackTestContext({
      app: Object.assign(ingress.ctx.app, { client }),
      cfg: {
        session: { store: store.makeTmpStorePath().storePath },
        messages: { ackReactionScope: "off", inbound: { debounceMs: 0 } },
        channels: {
          slack: {
            dm: { groupEnabled: true, groupChannels: [channel] },
            replyToMode: "off",
            replyToModeByChatType: { group: replyToMode },
            streaming: { mode: "progress", progress },
          },
        },
      },
    });
    ctx.readRuntimeContext = async () => ctx;
    ctx.isRuntimePolicyCurrent = () => true;
    ctx.resolveChannelName = async () => ({ name: "progress-test", type: channelType });
    ctx.resolveUserName = async (id) => ({ name: id });
    ctx.runtime.error = traceRuntimeError.mockClear();
    const handle = createSlackMessageHandler({ ctx });
    registerSlackMessageEvents({
      ctx,
      handleSlackMessage: (event, opts) => handle(event, { ...opts, awaitDispatch: true }),
    });
    const send = (text: string, ts: string, threadTs?: string) =>
      ingress.getHandler("message")!({
        body: { api_app_id: "A1", team_id: "T1" },
        event: {
          type: "message",
          channel,
          channel_type: threadTs && replyToMode === "all" ? undefined : channelType,
          user: USER_ID,
          text: threadTs === INBOUND_TS ? text : `<@B1> ${text}`,
          ts,
          thread_ts: threadTs,
        },
      });
    const sessions: Array<string | undefined> = [];
    let rootTs: string | undefined;
    traceState.scriptTurn = async (turn) => {
      await turn.replyOptions?.turnAdoptionLifecycle?.onAdopted();
      sessions.push(turn.ctxPayload.SessionKey);
      const original = sessions.length === 1;
      if (original) {
        if (replyToMode === "off") {
          await send("Correction under my request", "1767225601.000002", INBOUND_TS);
        }
        await turn.replyOptions?.onItemEvent?.({
          kind: "preamble",
          itemId: "progress",
          phase: "end",
          progressText: COMPACT_COMMENTARY_TEXT,
        });
        await turn.replyOptions?.onItemEvent?.(
          projectAgentToolActivity({ name: "read", toolCallId: "read-1", phase: "start" }),
        );
        await vi.advanceTimersByTimeAsync(2000);
        const root = requests.find(
          (r) =>
            r.method === "chat.postMessage" &&
            r.body.get("text")?.includes(COMPACT_COMMENTARY_TEXT),
        );
        expect(root, "the held turn must post its progress before the clarification").toBeDefined();
        const replyThread = root!.body.get("thread_ts");
        expect(replyThread).toBe(replyToMode === "all" ? INBOUND_TS : null);
        rootTs = replyThread ?? root!.ts;
        await send("One clarification", "1767225602.000001", rootTs);
        await turn.delivery.deliver({ text: COMPACT_FINAL_TEXT }, { kind: "final" });
      }
      return { queuedFinal: original, counts: { tool: 0, block: 0, final: Number(original) } };
    };
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    try {
      await send("Start work", INBOUND_TS);
      await send("After the task", "1767225603.000001", INBOUND_TS);
    } finally {
      vi.useRealTimers();
    }
    expect(traceRuntimeError).not.toHaveBeenCalled();
    const peer = channelType === "mpim" ? "group" : "channel";
    const channelSession = `agent:main:slack:${peer}:${channel.toLowerCase()}`;
    expect
      .soft(sessions)
      .toEqual([
        channelSession,
        channelSession,
        ...(replyToMode === "off" ? [channelSession] : []),
        ...(channelType === "mpim" ? [`${channelSession}:thread:${INBOUND_TS}`] : []),
      ]);
    expect
      .soft(requests.some((r) => r.method === "chat.delete" && r.body.get("ts") === rootTs))
      .toBe(false);
    const final = requests.find(
      (r) => r.method === "chat.postMessage" && r.body.get("text") === COMPACT_FINAL_TEXT,
    );
    expect(final?.body.get("thread_ts")).toBe(replyToMode === "all" ? INBOUND_TS : null);
  });

  it.each(["compact", "inferred-compact", "partial", "card"] as const)(
    "keeps native mention policy through serialized %s posts and edits",
    async (mode) => {
      await assertSlackProgressMentionHttpTrace({
        mode,
        setup: (recorder, client) =>
          setupSlackTrace(
            recorder,
            mode === "partial" ? "cancel-mid-stream" : "progress-compact-commentary",
            (prepared) => {
              if (mode !== "partial") {
                prepared.account.config.streaming = {
                  mode: "progress",
                  progress: {
                    ...(mode === "inferred-compact" ? {} : { style: mode }),
                    nativeTaskCards: false,
                    label: false,
                    maxLineChars: 1000,
                    commentary: true,
                    toolProgress: false,
                  },
                };
              }
            },
            client,
          ),
      });
      expect(traceRuntimeError).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["explicit progress mode", { mode: "progress" }, undefined, "hourglass_flowing_sand"],
    [
      "thread-only native cards",
      { progress: { nativeTaskCards: true } },
      undefined,
      "hourglass_flowing_sand",
    ],
    [
      "empty card with hidden tool activity",
      { progress: { style: "card", nativeTaskCards: false, toolProgress: false } },
      "",
      undefined,
    ],
  ] as const)(
    "leaves only the final answer on a top-level turn with %s",
    async (_name, streaming, typingReaction, emoji) => {
      const events = await runSlackTrace("progress-session-card", {
        name: "quiet-top-level",
        configure: (prepared) => {
          prepared.replyToMode = "off";
          prepared.account.config = { streaming, typingReaction };
          prepared.ctx.typingReaction = typingReaction ?? "";
        },
      });
      const out = events.filter((event) => event.dir === "out");
      expect(out.map((event) => event.kind)).toEqual(
        emoji ? ["reactions.add", "chat.postMessage", "reactions.remove"] : ["chat.postMessage"],
      );
      expect(collectSlackWireTexts(events)).toEqual(["The session card is complete."]);
      for (const reaction of out.filter((event) => event.kind.startsWith("reactions."))) {
        expect(reaction.data).toMatchObject({
          payload: { channel: CHANNEL_ID, timestamp: INBOUND_TS, name: emoji },
        });
      }
      expect(traceRuntimeError).not.toHaveBeenCalled();
    },
  );

  it("shows top-level commentary with only root commentary opted in", async () => {
    const events = await runSlackTrace("progress-compact-commentary", {
      name: "explicit-top-level-commentary",
      configure: (prepared) => {
        prepared.replyToMode = "off";
        prepared.ctx.cfg.channels = {
          slack: {
            streaming: { progress: { commentary: true } },
            accounts: { default: { streaming: { progress: { nativeTaskCards: true } } } },
          },
        };
        prepared.account.config = mergeSlackAccountConfig(prepared.ctx.cfg, "default");
      },
    });
    expect(traceState.turn?.replyOptions).toMatchObject({
      commentaryProgressEnabled: true,
      commentaryPayloadsEnabled: true,
    });
    const wireTexts = collectSlackWireTexts(events);
    expect(wireTexts.some((text) => text.includes(COMPACT_COMMENTARY_TEXT_UPDATED))).toBe(true);
    expect(wireTexts.filter((text) => text === COMPACT_FINAL_TEXT)).toHaveLength(1);
    expect(events.some((event) => event.kind.startsWith("reactions."))).toBe(false);
    expect(traceRuntimeError).not.toHaveBeenCalled();
  });

  it.each([
    { name: "error", isError: true, title: "Failed", label: undefined },
    { name: "explicit title only", isError: false, title: "Review", label: "Review" },
  ])(
    "keeps an explicit top-level card with the $name terminal title",
    async ({ isError, title, label }) => {
      const events = await runSlackTrace("progress-session-card", {
        name: "explicit-top-level-card",
        steps: turnSteps(
          { kind: "tool-progress", name: "read", phase: "start" },
          { kind: "advance", ms: 2000 },
          { kind: "final", text: "The answer.", isError },
        ),
        configure: (prepared) => {
          prepared.replyToMode = "off";
          prepared.account.config = {
            streaming: { progress: { style: "card", toolProgress: true, label } },
          };
        },
      });
      expect(wirePayloads(events, "chat.postMessage")).toMatchObject([
        { text: `${label ? `${label}\n\n` : ""}Read — running\n\n1 tool · 2s` },
        { text: "The answer." },
      ]);
      expect(wirePayloads(events, "chat.update").at(-1)).toMatchObject({
        text: `${title ? `${title}\n\n` : ""}Read — running\n\nOpen in OpenClaw`,
      });
      expect(
        events.some((event) => event.kind === "chat.delete" || event.kind.startsWith("reactions.")),
      ).toBe(false);
    },
  );

  it.each(["native", "card"])(
    "links the dispatched session from the %s surface",
    async (surface) => {
      const events = await runSlackTrace("progress-session-card", {
        name: "dispatched-session-link",
        configure: (prepared) => {
          prepared.message.thread_ts = INBOUND_TS;
          prepared.message.ts = "1767225600.000200";
          prepared.replyToMode = "off";
          prepared.ctxPayload.SessionKey = `agent:trace-agent:slack:channel:c0trace:thread:${INBOUND_TS}`;
          prepared.ctx.cfg.session = { mainKey: "inbox" };
          if (surface === "native") {
            prepared.account.config = {};
          }
        },
      });
      const out = events.filter((event) => event.dir === "out");
      const url =
        "https://team.openclaw.ai/openclaw/chat/trace-agent/slack/channel/c0trace/thread/1767225600%2E000100";
      if (surface === "native") {
        expect(out.some((event) => event.kind === "chat.postMessage")).toBe(false);
        expect(out.filter((event) => event.kind === "chat.startStream")).toHaveLength(1);
        expect(wirePayloads(out, "chat.startStream")[0]).toMatchObject({
          thread_ts: INBOUND_TS,
          task_display_mode: "plan",
        });
        expect(wirePayloads(out, "chat.appendStream")).toContainEqual(
          expect.objectContaining({
            chunks: expect.arrayContaining([
              expect.objectContaining({
                type: "task_update",
                id: "openclaw_summary",
                title: "Completed",
                status: "complete",
                sources: [{ type: "url_source", url, text: "Open in OpenClaw" }],
              }),
            ]),
          }),
        );
        expect(
          collectSlackWireTexts(events).filter((text) =>
            text.includes("The session card is complete."),
          ),
        ).toHaveLength(1);
      } else {
        expect(wirePayloads(out, "chat.update").at(-1)).toMatchObject({
          blocks: expect.arrayContaining([
            expect.objectContaining({
              type: "actions",
              elements: [expect.objectContaining({ type: "button", url })],
            }),
          ]),
        });
      }
    },
  );

  for (const scenarioName of [
    "short-final-native-rejection",
    "final-blocks-and-text",
    "cancel-mid-stream",
    "progress-compact-commentary",
    "progress-native-unified",
    "native-prose-then-exec-failed",
    "preview-exec-failed-then-prose",
  ] as const) {
    it(`records ${scenarioName}`, async () => {
      const events = await runSlackTrace(scenarioName, { normalize: true });
      expectDeliveryTraceMatchesGolden({
        goldenUrl: new URL(`./__traces__/${scenarioName}.trace.jsonl`, import.meta.url),
        events,
      });
      const wireTexts = collectSlackWireTexts(events);
      expect(wireTexts.join("\n")).not.toMatch(/Exec failed/i);
      if (
        scenarioName === "native-prose-then-exec-failed" ||
        scenarioName === "preview-exec-failed-then-prose"
      ) {
        expect(wireTexts.some((text) => text.includes(EXEC_FAILED_PROSE))).toBe(true);
      }
    });
  }

  it("keeps progress editable after native start rejects with message_not_in_streaming_state", async () => {
    const code = "message_not_in_streaming_state";
    const events = await runSlackTrace("progress-native-unified", {
      steps: turnSteps(
        { kind: "partial", text: "Checking the first file." },
        { kind: "tool-progress", name: "read", phase: "start" },
        { kind: "advance", ms: 2000 },
        { kind: "partial", text: "Checking the second file." },
        { kind: "advance", ms: 2000 },
        { kind: "partial", text: "Checking the third file." },
        { kind: "advance", ms: 2000 },
        { kind: "partial", text: "Checking the last file." },
        { kind: "advance", ms: 2000 },
        { kind: "final", text: "All files checked." },
      ),
      beforeStep: async (step) => {
        if (step.kind === "partial" && step.text === "Checking the first file.") {
          traceState.rejectStartStreamCode = code;
        }
      },
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "chat.startStream",
        data: expect.objectContaining({ result: { ok: false, error: code } }),
      }),
    );
    const posts = wirePayloads(events, "chat.postMessage");
    const edits = wirePayloads(events, "chat.update");
    expect(posts).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining("Checking") }),
    );
    expect(edits).toContainEqual(
      expect.objectContaining({ text: expect.stringContaining("Checking the last file.") }),
    );
    expect(posts.at(-1)).toMatchObject({ text: "All files checked." });
    expect(
      collectSlackWireTexts(events).filter((text) => text.includes("All files checked.")),
    ).toHaveLength(1);
    expect(wirePayloads(events, "chat.delete")).toHaveLength(1);
  });

  it.each(["message_not_in_streaming_state", "stream_timeout"] as const)(
    "continues the native card on a new stream after an append rejects with %s",
    async (code) => {
      const events = await runSlackTrace("progress-native-unified", {
        steps: turnSteps(
          { kind: "partial", text: "Checking the first file." },
          { kind: "tool-progress", name: "read", phase: "start" },
          { kind: "advance", ms: 2000 },
          { kind: "partial", text: "Checking the second file." },
          { kind: "advance", ms: 2000 },
          { kind: "partial", text: "Checking the third file." },
          { kind: "advance", ms: 2000 },
          { kind: "final", text: "All files checked." },
        ),
        beforeStep: async (step) => {
          if (step.kind !== "partial") {
            return;
          }
          if (step.text === "Checking the second file.") {
            await traceState.turn?.replyOptions?.onReasoningStream?.({
              text: "Waiting for checks.",
            });
            traceState.rejectStreamCode = code;
          }
          if (step.text === "Checking the third file.") {
            traceState.rejectStreamCode = undefined;
          }
        },
      });
      const methods = events.map((event) => event.kind);
      const rejected = events.findIndex(
        (event) =>
          event.kind === "chat.appendStream" &&
          JSON.stringify(event.data).includes(`"error":"${code}"`),
      );
      expect(rejected).toBeGreaterThan(-1);
      const reopened = methods.indexOf("chat.startStream", rejected);
      expect(reopened).toBeGreaterThan(rejected);
      expect(methods.slice(rejected, reopened)).not.toContain("chat.stopStream");
      expect(events[reopened]).toMatchObject({
        data: expect.objectContaining({
          payload: expect.objectContaining({
            chunks: expect.arrayContaining([
              expect.objectContaining({ title: "🧠 Waiting for checks." }),
            ]),
          }),
        }),
      });
      expect(wirePayloads(events, "chat.update")).toEqual([]);
      expect(
        collectSlackWireTexts(events).filter((text) => text.includes("All files checked.")),
      ).toHaveLength(1);
      expect(wirePayloads(events.slice(reopened), "chat.appendStream")).toContainEqual(
        expect.objectContaining({
          chunks: expect.arrayContaining([
            expect.objectContaining({ title: "🧠 Waiting for checks.", status: "complete" }),
          ]),
        }),
      );
      expect(methods.slice(reopened)).toContain("chat.stopStream");
    },
  );

  it.each([false, true])(
    "does not publish a rejected update on Stop (tool rows: %s)",
    async (toolProgress) => {
      const events = await runSlackTrace("progress-native-unified", {
        configure: nativeCardConfig(toolProgress),
        steps: turnSteps(
          { kind: "tool-progress", name: "write", phase: "start" },
          { kind: "advance", ms: 2000 },
          toolProgress
            ? { kind: "tool-progress", name: "read", phase: "start" }
            : { kind: "partial", text: "Checking the build." },
          { kind: "advance", ms: 2000 },
          { kind: "cancel" },
        ),
        beforeStep: (step) => {
          if (step.kind === "partial" || (step.kind === "tool-progress" && step.name === "read")) {
            traceState.rejectStreamCode = "internal_error";
          }
        },
        record: (call) => {
          if (call.method === "chat.appendStream" && traceState.rejectStreamCode) {
            traceState.rejectStreamCode = undefined;
            stopNativeCard(call.target);
          }
        },
      });
      expect(wirePayloads(events, "chat.appendStream")).toMatchObject([
        {
          chunks: expect.arrayContaining([
            expect.objectContaining({ title: toolProgress ? "Read" : "Checking the build." }),
          ]),
        },
      ]);
      expect(wirePayloads(events, "chat.stopStream")).toMatchObject([
        {
          chunks: [
            { type: "plan_update", title: "Stopped" },
            { type: "task_update", title: toolProgress ? "Write" : "Stopped", status: "complete" },
          ],
        },
      ]);
    },
  );

  it.each([
    { title: "Completed", status: "complete", when: "during", rejected: false },
    { title: "Failed", status: "error", when: "during", rejected: false },
    { title: "Completed", status: "complete", when: "after", rejected: false },
    { title: "Failed", status: "error", when: "after", rejected: false },
    { title: "Completed", status: "complete", when: "during", rejected: true },
  ])(
    "uses the last accepted summary on Slack Stop $when a $title append (rejected: $rejected)",
    async ({ title, status, when, rejected }) => {
      let completion: RecordedWireCall | undefined;
      const events = await runSlackTrace("progress-native-unified", {
        configure: nativeCardConfig(false),
        steps: turnSteps(
          { kind: "tool-progress", name: "write", phase: "start" },
          { kind: "advance", ms: 2000 },
          { kind: "final", text: "Final result.", isError: status === "error" },
        ),
        beforeStep: (step) => {
          if (rejected && step.kind === "final") {
            traceState.rejectStreamCode = "internal_error";
          }
          if (when === "after" && step.kind === "idle") {
            stopNativeCard(completion?.target);
          }
        },
        record: (call) => {
          if (call.method === "chat.appendStream" && !completion) {
            traceState.rejectStreamCode = undefined;
            completion = call;
            if (when === "during") {
              stopNativeCard(call.target);
            }
          }
        },
      });
      expect(completion).toMatchObject({
        result: { ok: !rejected },
        payload: {
          chunks: [
            { type: "plan_update", title },
            { id: "openclaw_summary", title, status },
          ],
        },
      });
      const stopped = { type: "plan_update", title: "Stopped" };
      expect(wirePayloads(events, "chat.stopStream")).toEqual([
        {
          channel: CHANNEL_ID,
          ts: completion?.target,
          chunks: rejected
            ? [
                stopped,
                {
                  type: "task_update",
                  id: "openclaw_summary",
                  title: "Stopped",
                  status: "complete",
                },
              ]
            : [stopped],
        },
      ]);
      if (status === "complete" && when === "during") {
        expect(collectSlackWireTexts(events).join("\n")).not.toContain("Final result.");
      }
    },
  );

  it.each([
    { row: "summary", label: undefined },
    { row: "running", label: undefined },
    { row: "commentary", label: undefined },
    { row: "commentary", label: "Build checks" },
    { row: "replacement", label: undefined },
    { row: "settled", label: "Build checks" },
    { row: "settled", label: "Stopped" },
  ])("ends the card on Slack Stop (row: $row, label: $label)", async ({ row, label }) => {
    let streamTs: string | undefined;
    let firstStreamTs: string | undefined;
    const replacement = row === "replacement";
    const commentary = row === "commentary" || replacement;
    const settled = row === "settled";
    const toolProgress = settled || row === "running";
    const extra: DeliveryTraceStep[] = [];
    if (commentary) {
      extra.push({ kind: "partial", text: "Checking the build." }, { kind: "advance", ms: 2000 });
      if (replacement) {
        extra.push(
          { kind: "tool-progress", name: "read", phase: "start" },
          { kind: "advance", ms: 2000 },
        );
      }
    } else if (settled) {
      extra.push(
        { kind: "tool-progress", name: "write", phase: "result" },
        { kind: "advance", ms: 2000 },
      );
    }
    const events = await runSlackTrace("progress-native-unified", {
      name: "slack-stopped-native-stream",
      configure: nativeCardConfig(toolProgress, label),
      steps: turnSteps(
        { kind: "tool-progress", name: "write", phase: "start" },
        { kind: "advance", ms: 2000 },
        ...extra,
        { kind: "cancel" },
        { kind: "final", text: "Late answer that must not be posted" },
      ),
      record: (call) => {
        if (call.method === "chat.startStream") {
          streamTs = (call.result as { ts?: string })?.ts;
          firstStreamTs ??= streamTs;
        }
      },
      beforeStep: (step) => {
        if (replacement && step.kind === "tool-progress" && step.name === "read") {
          noteHumanThreadReply();
        }
        if (step.kind === "cancel") {
          stopNativeCard(streamTs);
        }
      },
    });
    const outMethods = events.filter((event) => event.dir === "out").map((event) => event.kind);
    const starts = wirePayloads(events, "chat.startStream");
    expect(starts).toHaveLength(replacement ? 2 : 1);
    if (replacement) {
      expect(streamTs).not.toBe(firstStreamTs);
      expect(wirePayloads(events, "chat.appendStream")).not.toContainEqual(
        expect.objectContaining({ ts: streamTs }),
      );
      expect(starts[1]).toMatchObject({
        thread_ts: INBOUND_TS,
        chunks: expect.arrayContaining([
          expect.objectContaining({
            id: "openclaw_summary",
            title: "Checking the build.",
            status: "in_progress",
          }),
        ]),
      });
    }
    if (label) {
      expect(starts[0]).toMatchObject({
        chunks: expect.arrayContaining([{ type: "plan_update", title: label }]),
      });
    }
    if (commentary || settled) {
      expect(wirePayloads(events, "chat.appendStream").at(-1)).toMatchObject({
        chunks: expect.arrayContaining([
          expect.objectContaining(
            commentary
              ? { id: "openclaw_summary", title: "Checking the build." }
              : { title: "Write", status: "complete" },
          ),
        ]),
      });
    }
    expect(wirePayloads(events, "chat.stopStream")).toEqual([
      ...(replacement ? [expect.objectContaining({ ts: firstStreamTs })] : []),
      {
        channel: CHANNEL_ID,
        ts: streamTs,
        chunks: settled
          ? []
          : [
              ...(label ? [] : [{ type: "plan_update", title: "Stopped" }]),
              {
                type: "task_update",
                id: toolProgress ? expect.stringMatching(/^tool_write_/) : "openclaw_summary",
                title: commentary ? "Checking the build." : toolProgress ? "Write" : "Stopped",
                status: "complete",
              },
            ],
      },
    ]);
    if (!commentary && !settled) {
      expect(outMethods).not.toContain("chat.appendStream");
    }
    expect(outMethods).not.toContain("chat.postMessage");
    expect(collectSlackWireTexts(events).join("\n")).not.toContain("Late answer");
    expect(traceRuntimeError).not.toHaveBeenCalled();
  });

  it.each([
    { stoppedBySlack: false, clarificationThreadTs: undefined },
    { stoppedBySlack: true, clarificationThreadTs: undefined },
    { stoppedBySlack: false, clarificationThreadTs: INBOUND_TS },
  ])(
    "keeps top-level native output below later ingress (thread: $clarificationThreadTs, Slack Stop: $stoppedBySlack)",
    async ({ stoppedBySlack, clarificationThreadTs }) =>
      assertSlackSteeringTransportTrace({
        stoppedBySlack,
        clarificationThreadTs,
        nextMessageTs: nextSlackTs,
        channelId: CHANNEL_ID,
        inboundTs: INBOUND_TS,
        setup: (recorder) =>
          setupSlackTrace(
            recorder,
            clarificationThreadTs ? "progress-native-unified" : "streaming-happy-native",
          ),
        getClient: () => traceState.client as unknown as WebClient,
        assertNoRuntimeError: () => expect(traceRuntimeError).not.toHaveBeenCalled(),
      }),
  );

  it("removes a progress card detached by a later human message", async () => {
    let progressEvents = 0;
    const events = await runSlackTrace("progress-session-card", {
      name: "progress-session-card-detached",
      steps: turnSteps(
        { kind: "tool-progress", name: "read", phase: "start" },
        { kind: "advance", ms: 2000 },
        { kind: "tool-progress", name: "write", phase: "start" },
        { kind: "advance", ms: 2000 },
        { kind: "final", text: "The replacement session card is complete." },
      ),
      beforeStep: (step) => {
        if (step.kind === "tool-progress") {
          progressEvents += 1;
          if (progressEvents === 2) {
            noteHumanThreadReply();
          }
        }
      },
      normalize: true,
    });

    const workingPosts = events.filter(
      (event) =>
        event.kind === "chat.postMessage" && JSON.stringify(event.data).includes('"blocks"'),
    );
    expect(workingPosts).toHaveLength(2);
    const firstCardId = (workingPosts[0]?.data as { result?: { ts?: string } } | undefined)?.result
      ?.ts;
    const secondCardId = (workingPosts[1]?.data as { result?: { ts?: string } } | undefined)?.result
      ?.ts;
    expect(firstCardId).toBeTruthy();
    expect(secondCardId).toBeTruthy();
    expect(
      events.some(
        (event) =>
          event.kind === "chat.delete" &&
          (event.data as { target?: string } | undefined)?.target === firstCardId,
      ),
    ).toBe(true);
    expect(
      events.some(
        (event) =>
          event.kind === "chat.update" &&
          (event.data as { target?: string } | undefined)?.target === secondCardId &&
          JSON.stringify(event.data).includes("Open in OpenClaw"),
      ),
    ).toBe(true);
  });
});
