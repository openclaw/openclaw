import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { prepareAgentRunTerminalReply } from "../agents/agent-run-terminal-reply.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
} from "../agents/run-termination.js";
import * as outcome from "../channels/turn/agent-run-terminal-outcome.js";
import { dispatchAssembledChannelTurn } from "../channels/turn/lifecycle.js";
import { createChannelPartialDeliveryError } from "../channels/turn/partial-delivery-error.js";
import {
  createCtx,
  expectDispatched,
} from "../channels/turn/run-channel-turn.delivery.test-helpers.js";
import type { OpenClawConfig as Config } from "../config/types.openclaw.js";
import {
  onInternalDiagnosticEvent,
  waitForDiagnosticEventsDrained,
  type PublicDiagnosticEventPayload,
} from "../infra/diagnostic-events.js";
import {
  OutboundDeliveryError,
  PlatformMessageNotDispatchedError,
} from "../infra/outbound/deliver-types.js";
import * as payloads from "../infra/outbound/payloads.js";
import * as bindings from "../infra/outbound/session-binding-service.js";
import type { PluginHookReplyPayloadSendingEvent } from "../plugins/hook-types.js";
import { withAgentDatabasePreparationContext } from "../state/agent-database-preparation-context.js";
import { dispatchInboundMessage } from "./dispatch.js";
import { resolveGroupThreadConfig } from "./group-thread-config.js";
import { buildThreadingToolContext } from "./reply/agent-runner-utils.js";
import { createReplyTurnLedger } from "./reply/dispatch-from-config.turn-ledger.js";
import type {
  DispatchFromConfigParams as Turn,
  DispatchFromConfigResult as Result,
} from "./reply/dispatch-from-config.types.js";
import {
  withDispatchProcessedOutcomeSink,
  noteDispatchProcessedOutcome,
  readDispatchProcessedOutcome,
} from "./reply/dispatch-processed-outcome.js";
import { createReplyDispatcher } from "./reply/reply-dispatcher.js";
import type {
  ReplyDispatchRuntimeInfo,
  ReplyDispatcherOptions,
} from "./reply/reply-dispatcher.types.js";
import { prepareReplySourceInput } from "./reply/reply-source-binding.js";
import { resolveRoutedDeliveryThreadId } from "./reply/routed-delivery-thread.js";
import { ReplySessionInitConflictError } from "./reply/session-init-conflict-retry.js";
import * as sourceIds from "./reply/source-turn-id.js";
import type { MsgContext } from "./templating.js";
import type { ReplyPayload } from "./types.js";

vi.mock("./reply/dispatch-from-config.js", () => ({
  dispatchReplyFromConfig: () => {
    throw new Error("The fixture must provide its participant reply resolver");
  },
}));

const replyHooks = vi.hoisted<{
  enabled: boolean;
  events: PluginHookReplyPayloadSendingEvent[];
  rewriteText?: string;
}>(() => ({ enabled: false, events: [] }));
afterEach(() => {
  replyHooks.enabled = false;
  replyHooks.rewriteText = undefined;
  replyHooks.events.length = 0;
});

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: () => ({
    hasHooks: (name: string) => replyHooks.enabled && name === "reply_payload_sending",
    runReplyPayloadSending: async (event: PluginHookReplyPayloadSendingEvent) => {
      replyHooks.events.push(event);
      return replyHooks.rewriteText === undefined
        ? undefined
        : { payload: { ...event.payload, text: replyHooks.rewriteText } };
    },
  }),
}));

const roster: Config["agents"] = {
  entries: {
    alice: { identity: { name: "Alice", emoji: "🦉" } },
    bob: { identity: { name: "Bob" } },
    carol: { identity: { name: `${"C".repeat(79)}🥐` } },
  },
};

function config(entry: NonNullable<Config["broadcast"]>[string] = ["alice", "bob"]): Config {
  return { agents: roster, broadcast: { "telegram:-100123": entry } };
}

const continuationConfig = () => config({ agents: ["alice", "bob"], maxRounds: 2, maxTurns: 4 });
const routedSession = "agent:routed:telegram:group:-100123";
const acpSession = "agent:routed:acp:bound";

function bindAcpConversation() {
  const binding: bindings.SessionBindingRecord = {
    bindingId: "group-thread-acp-binding",
    targetSessionKey: acpSession,
    targetKind: "session",
    conversation: { channel: "telegram", accountId: "default", conversationId: "-100123" },
    status: "active",
    boundAt: 1,
  };
  const adapter: bindings.SessionBindingAdapter = {
    channel: "telegram",
    accountId: "default",
    listBySession: (key) => (key === acpSession ? [binding] : []),
    resolveByConversation: (ref) => (ref.conversationId === "-100123" ? binding : null),
  };
  bindings.registerSessionBindingAdapter(adapter);
  return {
    [Symbol.dispose]: () =>
      bindings.unregisterSessionBindingAdapter({
        channel: "telegram",
        accountId: "default",
        adapter,
      }),
  };
}

function dispatch(
  params: {
    cfg?: Config;
    enableHooks?: boolean;
    prepared?: boolean;
    deliver?: ReplyDispatcherOptions["deliver"];
    text?: string;
    context?: Partial<MsgContext>;
    replyOptions?: Turn["replyOptions"];
    reply?: (turn: Turn, index: number) => string[] | Promise<string[]>;
    result?: (turn: Turn, result: Result) => Result;
  } = {},
) {
  const turns: Turn[] = [];
  const delivered: {
    text: string | undefined;
    participant: ReplyDispatchRuntimeInfo["participant"];
  }[] = [];
  const deliveredPayloads: ReplyPayload[] = [];
  const deliver = async (payload: ReplyPayload, info: ReplyDispatchRuntimeInfo) => {
    delivered.push({ text: payload.text, participant: info.participant });
    deliveredPayloads.push(payload);
    return params.deliver?.(payload, info);
  };
  const dispatcher = createReplyDispatcher({
    deliver: async (payload, info) => {
      const [plan] = payloads.createOutboundPayloadPlan([payload]);
      return plan ? deliver(plan.payload, info) : { visibleReplySent: false };
    },
    deliverPrepared: (plan, info) => deliver(plan.payload, info),
  });
  const text = params.text ?? "Discuss the proposal.";
  const done = dispatchInboundMessage({
    cfg: params.cfg ?? config(),
    ctx: {
      Body: text,
      BodyForAgent: text,
      CommandBody: text,
      CommandSource: "text",
      ChatType: "group",
      SessionKey: routedSession,
      AgentId: "routed",
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      OriginatingTo: "telegram:-100123",
      NativeChannelId: "-100123",
      From: "telegram:group:-100123",
      To: "telegram:-100123",
      MessageSid: "physical-1",
      ...params.context,
    },
    dispatcher,
    outboundHooks: params.enableHooks ? "enabled" : "disabled",
    replyOptions: params.replyOptions,
    dispatchReplyFromConfig: async (turn) => {
      const index = turns.push(turn) - 1;
      const replies = await (params.reply?.(turn, index) ?? ["A useful answer."]);
      const ledger = createReplyTurnLedger(turn.dispatcher);
      let final = 0;
      for (const replyText of replies) {
        const payload = { text: prepareAgentRunTerminalReply({ rawText: replyText }).text };
        if (!payload.text) {
          continue;
        }
        const delivery = params.prepared
          ? ledger.sendPreparedQueued(
              "final",
              expectDefined(
                payloads.createStructuredOutboundPayloadPlan([payload])[0],
                "expected reply plan",
              ),
            )
          : ledger.sendQueued("final", payload);
        final += Number(delivery.queued);
      }
      const result = { queuedFinal: final > 0, counts: { tool: 0, block: 0, final } };
      return params.result?.(turn, result) ?? result;
    },
  });
  return { done, turns, delivered, deliveredPayloads };
}

async function completed(params: Parameters<typeof dispatch>[0]) {
  const run = dispatch(params);
  await run.done;
  return run;
}

async function held(
  params: NonNullable<Parameters<typeof dispatch>[0]> & { initialTurns?: number },
  inspect?: (run: ReturnType<typeof dispatch>) => void | Promise<void>,
) {
  const gate = createDeferred();
  const run = dispatch({
    ...params,
    reply: async (turn, index) => {
      const replies = await (params.reply?.(turn, index) ?? ["Done."]);
      await gate.promise;
      return replies;
    },
  });
  try {
    await vi.waitFor(() => expect(run.turns).toHaveLength(params.initialTurns ?? 2));
    await inspect?.(run);
  } finally {
    gate.resolve();
    await run.done;
  }
  return run;
}

describe("agent group thread dispatch", () => {
  it.each([false, true])("shares settled post-hook finals (prepared: %s)", async (prepared) => {
    replyHooks.enabled = true;
    const publicFinal = "Bob, final. [[reply_to:999]]";
    replyHooks.rewriteText = publicFinal;
    const deliveryFinalization = createDeferred<{ visibleReplySent: true }>();
    const run = dispatch({
      cfg: continuationConfig(),
      enableHooks: true,
      prepared,
      deliver: async () => ({
        visibleReplySent: false,
        finalization: deliveryFinalization.promise,
      }),
      reply: (_turn, index) => (index === 0 ? ["Bob, draft."] : ["NO_REPLY"]),
    });
    try {
      await vi.waitFor(() => expect(run.deliveredPayloads).toHaveLength(1));
      expect(run.turns).toHaveLength(2);
      expect(run.deliveredPayloads[0]?.text).toBe(prepared ? publicFinal : "Bob, final.");
      expect(run.deliveredPayloads[0]?.replyToId).toBe(prepared ? undefined : "999");
      deliveryFinalization.resolve({ visibleReplySent: true });
      await run.done;
      expect(run.turns).toHaveLength(4);
      const continuation = expectDefined(run.turns[3], "expected Bob's continuation");
      expect(continuation.ctx.BodyForAgent).toContain(publicFinal);
      expect(continuation.ctx.BodyForAgent).not.toContain("draft");
    } finally {
      deliveryFinalization.resolve({ visibleReplySent: true });
      await run.done;
    }
  });

  it.each<[string, Parameters<typeof dispatch>[0], string[], boolean]>([
    ["operator UI", { context: { Provider: "webchat", Surface: "webchat" } }, ["routed"], false],
    ["internal event", { context: { InternalTurnSource: "heartbeat" } }, ["routed"], false],
    ["single mention", { text: "@Bob, review this." }, ["bob"], true],
    ["two mentions", { text: "@Alice and @Bob, review this." }, ["alice", "bob"], true],
    [
      "mention gating disabled",
      { cfg: config({ agents: ["alice", "bob"], mentionGating: false }), text: "@Bob" },
      ["alice", "bob"],
      true,
    ],
    ["single participant", { cfg: config(["bob"]) }, ["bob"], false],
  ])("routes and labels %s", async (_name, params, agents, labeled) => {
    const run = await completed(params);
    expect(run.turns.map(({ ctx }) => ctx.AgentId)).toEqual(agents);
    const expected = agents.map((agentId) => ({
      text: "A useful answer.",
      participant: labeled ? { agentId, name: agentId === "alice" ? "Alice" : "Bob" } : undefined,
    }));
    if (labeled) {
      expect(run.delivered).toMatchObject(expected);
    } else {
      expect(run.delivered).toEqual(expected);
    }
  });

  it.each(["group", "direct"] as const)("isolates %s account/topic namespaces", async (kind) => {
    const keys = new Set<string>();
    for (const accountId of ["work", "personal"]) {
      for (const peerId of kind === "group" ? [7, 8] : ["42", "43"]) {
        const sessionSuffix =
          kind === "group"
            ? `telegram:group:-100123:thread:telegram-account-${accountId}:thread:${peerId}`
            : `telegram:${accountId}:direct:${peerId}:thread:${peerId}:7`;
        const run = await completed(
          kind === "group"
            ? { context: { AccountId: accountId, MessageThreadId: peerId } }
            : {
                cfg: { agents: roster, broadcast: { [`telegram:${peerId}`]: ["alice", "bob"] } },
                context: {
                  ChatType: "direct",
                  DmScope: "main",
                  AccountId: accountId,
                  NativeChannelId: String(peerId),
                  MessageThreadId: 7,
                  SessionKey: `agent:routed:${sessionSuffix}`,
                },
              },
        );
        for (const { ctx } of run.turns) {
          expect(ctx.SessionKey).toBe(`agent:${ctx.AgentId}:${sessionSuffix}`);
          if (kind === "direct") {
            expect(ctx.RuntimePolicySessionKey).toBe(ctx.SessionKey);
          }
          keys.add(expectDefined(ctx.SessionKey, "expected participant session"));
        }
      }
    }
    expect(keys.size).toBe(8);
  });

  it.each<[string, Partial<MsgContext>, string | undefined]>([
    ["no thread for a top-level group message", {}, undefined],
    ["the existing group thread", { MessageThreadId: "1735000000.000001" }, "1735000000.000001"],
    [
      "the thread in a direct session key",
      {
        ChatType: "direct",
        NativeChannelId: "D1",
        SessionKey: "agent:routed:slack:work:direct:u1:thread:1735000000.000001",
      },
      "1735000000.000001",
    ],
  ])("routes a second account to %s", async (_name, context, expected) => {
    const threads: unknown[] = [];
    await completed({
      cfg: {
        agents: roster,
        broadcast: { "slack:C1": ["alice", "bob"], "slack:D1": ["alice", "bob"] },
      },
      context: {
        Provider: "slack",
        Surface: "slack",
        OriginatingChannel: "slack",
        OriginatingTo: "channel:C1",
        NativeChannelId: "C1",
        AccountId: "work",
        ...context,
      },
      reply: ({ ctx }) => {
        threads.push(resolveRoutedDeliveryThreadId({ ctx, sessionKey: ctx.SessionKey }));
        return ["A useful answer."];
      },
    });
    expect(threads).toEqual([expected, expected]);
  });

  it("preserves shared main DM sessions", async () => {
    const shared = await completed({
      context: { ChatType: "direct", DmScope: "main", SessionKey: "agent:routed:main" },
    });
    expect(shared.turns.map(({ ctx }) => ctx.SessionKey)).toEqual([
      "agent:alice:main",
      "agent:bob:main",
    ]);
  });

  it("continues from delivered streamed answers without sharing supplemental blocks", async () => {
    const answer = `Bob, the streamed answer is ready.${"a".repeat(3_965)}🥐`;
    const run = await completed({
      cfg: config({ agents: ["carol", "bob"], maxRounds: 2, maxTurns: 4 }),
      reply: (turn, index) => {
        if (index === 0) {
          turn.dispatcher.sendBlockReply({ text: "Private reasoning", isReasoning: true });
          turn.dispatcher.sendBlockReply({ text: "Working on it", isCommentary: true });
          turn.dispatcher.sendBlockReply({ text: answer });
        }
        return [];
      },
    });
    expect(run.turns).toHaveLength(4);
    const digest = run.turns[3]?.ctx.BodyForAgent;
    expect(digest).toContain(`${"C".repeat(79)} (carol):\n${answer.slice(0, -2)}`);
    expect(digest).toMatch(/a$/);
    expect(digest).not.toContain("Private reasoning");
    expect(digest).not.toContain("Working on it");
  });

  it("keeps continuation reply targets physical and transcript identities distinct", async () => {
    const context: Partial<MsgContext> = {
      AccountId: "work",
      MessageThreadId: 7,
      MessageSidFull: undefined,
      MessageSidFirst: "physical-first",
      MessageSidLast: "physical-last",
    };
    const originalSourceId = sourceIds.buildChannelSourceTurnId({
      provider: "telegram",
      accountId: "work",
      conversationId: "telegram:-100123",
      messageId: "physical-1",
    });
    sourceIds.setChannelSourceTurnId(context, originalSourceId);
    const run = await completed({ cfg: continuationConfig(), context });
    const continuations = run.turns.slice(2).map((turn) => turn.ctx);
    expect(continuations).toHaveLength(2);
    for (const ctx of continuations) {
      const threading = buildThreadingToolContext({
        sessionCtx: ctx,
        config: undefined,
        hasRepliedRef: undefined,
      });
      expect(threading.currentMessageId).toBe("physical-1");
      expect(ctx.MessageSid).not.toBe("physical-1");
      expect(ctx).toMatchObject({
        MessageSidFirst: "physical-first",
        MessageSidLast: "physical-last",
      });
    }
    expect(new Set(continuations.map((ctx) => ctx.MessageSid)).size).toBe(2);
    const ids = continuations.map(sourceIds.readChannelSourceTurnId);
    expect(ids.every(Boolean)).toBe(true);
    expect(ids).not.toContain(originalSourceId);
    expect(new Set(ids).size).toBe(2);
  });

  it.each([2, 4])("reserves maxTurns=%i before parallel launch", async (maxTurns) => {
    const run = await held({
      initialTurns: Math.min(3, maxTurns),
      cfg: config({ agents: ["alice", "bob", "carol"], maxRounds: 4, maxTurns }),
      reply: () => ["First delivery.", "Second delivery."],
    });
    expect(run.turns).toHaveLength(maxTurns);
    expect(run.delivered).toHaveLength(maxTurns * 2);
  });

  it.each([
    { beforeStart: true, source: "ordinary" },
    { beforeStart: false, source: "ordinary" },
    { beforeStart: true, source: "lifecycle" },
    { beforeStart: false, source: "lifecycle" },
  ])("$source cancellation (before start: $beforeStart)", async ({ beforeStart, source }) => {
    const controller = new AbortController();
    if (beforeStart) {
      controller.abort();
    }
    const cfg = config({ agents: ["alice", "bob"], maxRounds: 4, maxTurns: 8 });
    cfg.broadcast = { ...cfg.broadcast, strategy: "sequential" };
    const abortSignal = controller.signal;
    const lifecycle = { abortSignal, onAdopted: async () => {} };
    const participantSignals: (AbortSignal | undefined)[] = [];
    const { result: run, processedOutcome } = await withDispatchProcessedOutcomeSink(() =>
      completed({
        cfg,
        replyOptions:
          source === "ordinary" ? { abortSignal } : { turnAdoptionLifecycle: lifecycle },
        reply: ({ replyOptions }) => {
          participantSignals.push(replyOptions?.abortSignal);
          controller.abort();
          return ["This turn completed."];
        },
      }),
    );
    expect(run.delivered.map(({ text }) => text)).toEqual(
      beforeStart ? [] : ["This turn completed."],
    );
    expect(processedOutcome?.outcome).toBe(beforeStart ? "skipped" : "completed");
    expect(run.turns).toHaveLength(beforeStart ? 0 : 1);
    expect(participantSignals.every((signal) => signal?.aborted)).toBe(true);
  });

  it("adopts the inbound once before participants and settles once after all participants", async () => {
    const events: string[] = [];
    await completed({
      replyOptions: {
        turnAdoptionLifecycle: {
          onAdopted: async () => void events.push("adopted"),
          onSettled: () => void events.push("settled"),
        },
      },
      reply: async ({ ctx }) => {
        events.push(`${ctx.AgentId}:started`);
        await Promise.resolve();
        events.push(`${ctx.AgentId}:completed`);
        return ["Done."];
      },
    });
    expect(events[0]).toBe("adopted");
    expect(events.at(-1)).toBe("settled");
    expect(events.filter((event) => event === "adopted")).toHaveLength(1);
    expect(events.filter((event) => event === "settled")).toHaveLength(1);
    const finished = events.filter((event) => event.endsWith(":completed"));
    expect(finished).toEqual(["alice:completed", "bob:completed"]);
  });

  it("shares an in-flight root budget across equivalent thread ids, while isolating accounts and other threads", async () => {
    const first = await held({ context: { AccountId: "work", MessageThreadId: 7 } }, async () => {
      const duplicate = withDispatchProcessedOutcomeSink(() =>
        completed({ context: { AccountId: "work", MessageThreadId: "7" } }),
      );
      const otherAccount = dispatch({ context: { AccountId: "personal", MessageThreadId: 7 } });
      const otherThread = dispatch({ context: { AccountId: "work", MessageThreadId: 8 } });
      const [{ result, processedOutcome }] = await Promise.all([
        duplicate,
        otherAccount.done,
        otherThread.done,
      ]);
      expect(result.turns).toHaveLength(0);
      expect(result.delivered).toHaveLength(0);
      expect(processedOutcome?.outcome).toBe("skipped");
      expect(otherAccount.delivered).toHaveLength(2);
      expect(otherThread.delivered).toHaveLength(2);
      expect(otherAccount.turns).toHaveLength(2);
      expect(otherThread.turns).toHaveLength(2);
    });
    expect(first.turns).toHaveLength(2);
  });

  it.each<[string, Partial<MsgContext>]>([
    ["session", { SessionKey: acpSession }],
    [
      "native command",
      { CommandSource: "native", CommandTargetSessionKey: acpSession, CommandBody: "/status" },
    ],
    ["conversation binding", {}],
  ])("keeps an ACP %s exclusive", async (source, context) => {
    using _ = source === "conversation binding" ? bindAcpConversation() : undefined;
    const run = await completed({ context });
    expect(run.turns).toHaveLength(1);
    expect(run.turns[0]?.ctx).toMatchObject({
      AgentId: "routed",
      SessionKey: context.SessionKey ?? routedSession,
      ...(source === "native command" ? { CommandTargetSessionKey: acpSession } : {}),
    });
    expect(expectDefined(run.delivered[0], "expected ACP reply").participant).toBeUndefined();
  });

  it("attributes parallel reply hooks to each participant's own run and session", async () => {
    replyHooks.enabled = true;
    await held({
      enableHooks: true,
      reply: ({ ctx, replyOptions }) => {
        replyOptions?.onAgentRunStart?.(`run-${ctx.AgentId}`);
        return [`Answer from ${ctx.AgentId}.`];
      },
    });
    expect(replyHooks.events).toMatchObject(
      ["alice", "bob"].map((id) => ({
        payload: { text: `Answer from ${id}.` },
        runId: `run-${id}`,
        sessionKey: `agent:${id}:telegram:group:-100123`,
      })),
    );
  });

  it("preserves message-tool-only silence without follow-up rounds", async () => {
    const run = dispatch({
      cfg: config({ agents: ["alice", "bob"], maxRounds: 4, maxTurns: 8 }),
      reply: () => ["NO_REPLY"],
      result: (_turn, result) => ({
        ...result,
        sourceReplyDeliveryMode: "message_tool_only",
        deliberateSilentTerminalReply: true,
      }),
    });
    expect(await run.done).toMatchObject({
      queuedFinal: false,
      sourceReplyDeliveryMode: "message_tool_only",
      deliberateSilentTerminalReply: true,
    });
    expect(run.turns).toHaveLength(2);
    expect(run.delivered).toHaveLength(0);
  });

  it.each(["deliver", "finalization"] as const)(
    "keeps a participant's partial delivery from %s",
    async (phase) => {
      const partial = createChannelPartialDeliveryError(new Error("second part failed"), {
        visibleReplySent: true,
      });
      const { processedOutcome, result } = await withDispatchProcessedOutcomeSink(
        () =>
          dispatch({
            cfg: config(["alice"]),
            deliver: async () => {
              if (phase === "deliver") {
                throw partial;
              }
              return { finalization: Promise.reject(partial) };
            },
          }).done,
      );
      expect(result.settledReceipt?.counts.final.failedAfterSend).toBe(1);
      expect(processedOutcome).toEqual({
        outcome: "error",
        agentId: "alice",
        errorType: "CHANNEL_PARTIAL_DELIVERY",
      });
    },
  );

  it.each(["confirmed", "identityless", "other-payload"] as const)(
    "uses only the failed payload's confirmed chunks: %s",
    async (evidence) => {
      const cause = new Error("second chunk failed");
      const prefix = { channel: "telegram", messageId: "confirmed-prefix" };
      const failure = new OutboundDeliveryError(cause.message, {
        cause,
        stage: "platform_send",
        results: evidence === "identityless" ? [] : [prefix],
        payloadOutcomes: [
          {
            index: 1,
            status: "failed",
            stage: "platform_send",
            error: cause,
            sentBeforeError: evidence !== "other-payload",
            results: evidence === "confirmed" ? [prefix] : [],
          },
        ],
      });
      const { processedOutcome, result } = await withDispatchProcessedOutcomeSink(
        () =>
          dispatch({
            cfg: config(["alice"]),
            deliver: async () => {
              throw failure;
            },
          }).done,
      );
      expect(result.settledReceipt?.counts.final.failedAfterSend).toBe(1);
      expect(processedOutcome?.errorType).toBe(
        evidence === "confirmed" ? "CHANNEL_PARTIAL_DELIVERY" : "CHANNEL_DELIVERY_FAILED",
      );
    },
  );

  it("reports a group send held for recovery without retrying it", async () => {
    const error = new OutboundDeliveryError("queued for retry", {
      cause: new PlatformMessageNotDispatchedError("offline", { cause: new Error("offline") }),
    });
    error.queueCustody = "held";
    const deliver = vi.fn(async () => {
      throw error;
    });
    const { result, processedOutcome } = await withDispatchProcessedOutcomeSink(
      () => dispatch({ cfg: config(["alice"]), deliver }).done,
    );
    expect(deliver).toHaveBeenCalledOnce();
    expect(result.settledReceipt).toMatchObject({
      hasPendingDelivery: true,
      counts: { final: { failedBeforeSend: 1, delivered: 0 } },
    });
    expect(processedOutcome).toEqual({
      outcome: "error",
      agentId: "alice",
      errorType: "CHANNEL_DELIVERY_FAILED",
    });
  });

  it.each([
    [["sent"], ["ok"], "alice", "REPLY_SETTLEMENT_FAILED"],
    [["processing"], ["sent"], "bob", "REPLY_SETTLEMENT_FAILED"],
    [["sent"], ["processing"], "alice", "REPLY_SETTLEMENT_FAILED"],
    [["sent"], ["failed"], "bob", "CHANNEL_DELIVERY_FAILED"],
    [["failed"], ["sent"], "alice", "CHANNEL_DELIVERY_FAILED"],
    [["sent", "failed"], ["ok"], "alice", "CHANNEL_DELIVERY_FAILED"],
    [["failed", "sent"], ["ok"], "alice", "CHANNEL_DELIVERY_FAILED"],
    [["sent"], ["partial"], "bob", "CHANNEL_PARTIAL_DELIVERY"],
  ] as const)("classifies settled group sends %j / %j", async (alice, bob, agentId, errorType) => {
    const cfg = config();
    cfg.broadcast = { ...cfg.broadcast, strategy: "sequential" };
    let processed: ReturnType<typeof readDispatchProcessedOutcome>;
    const sent: string[] = [];
    const observerError = new Error("could not record a sent reply");
    const turn = await dispatchAssembledChannelTurn({
      cfg,
      agentId: "routed",
      channel: "telegram",
      routeSessionKey: routedSession,
      storePath: "unused",
      ctxPayload: createCtx({ SessionKey: routedSession }),
      recordInboundSession: async () => {},
      dispatchReplyWithBufferedBlockDispatcher: async ({ dispatcherOptions }) => {
        const result = await dispatch({
          cfg,
          deliver: dispatcherOptions.deliver,
          reply: ({ ctx }) => {
            const replies = ctx.AgentId === "alice" ? alice : bob;
            if (replies[0] === "processing") {
              throw new Error("participant preparation failed");
            }
            return [...replies];
          },
        }).done;
        processed = readDispatchProcessedOutcome();
        return result;
      },
      delivery: {
        deliver: async ({ text }) => {
          if (text === "failed") {
            throw new Error("adapter failed");
          }
          if (text === "partial") {
            throw createChannelPartialDeliveryError(new Error("second part failed"), {
              visibleReplySent: true,
            });
          }
          sent.push(expectDefined(text, "expected outbound text"));
          return { visibleReplySent: true };
        },
        onDelivered: async ({ text }) => {
          if (text === "sent") {
            throw observerError;
          }
        },
      },
    });
    expectDispatched(turn);
    expect(observerError).toMatchObject({ deliveredInFull: true });
    const replies = [...alice, ...bob].filter((text) => text !== "processing");
    expect(sent).toEqual(replies.filter((text) => text === "sent" || text === "ok"));
    expect(turn.dispatchResult.settledReceipt?.counts.final).toMatchObject({
      failedAfterSend: replies.filter((text) => text !== "ok").length,
      delivered: replies.filter((text) => text === "ok").length,
    });
    expect(processed).toEqual({ outcome: "error", agentId, errorType });
  });

  it.each(["alice", "bob"])("keeps an unreported completion when %s skips", async (skipped) => {
    const cfg = config();
    cfg.broadcast = { ...cfg.broadcast, strategy: "sequential" };
    const { result, processedOutcome } = await withDispatchProcessedOutcomeSink(
      () =>
        dispatch({
          cfg,
          reply: ({ ctx }) => {
            if (ctx.AgentId === skipped) {
              noteDispatchProcessedOutcome({ outcome: "skipped", reason: "duplicate" });
              return [];
            }
            return ["Done."];
          },
        }).done,
    );
    expect(result.settledReceipt?.counts.final.delivered).toBe(1);
    expect(processedOutcome).toEqual({ outcome: "completed" });
  });

  it.each([
    ["reset", createAgentRunDirectAbortError("reset")],
    ["restart", createAgentRunRestartAbortError()],
  ] as const)(
    "reports a typed %s during participant source preparation as skipped",
    async (_kind, reason) => {
      const events: PublicDiagnosticEventPayload[] = [];
      const unsubscribe = onInternalDiagnosticEvent((event) => {
        if (event.type === "message.processed") {
          events.push(event);
        }
      });
      const controller = new AbortController();
      try {
        const { result, processedOutcome } = await withDispatchProcessedOutcomeSink(
          () =>
            dispatch({
              cfg: config(["alice"]),
              replyOptions: { abortSignal: controller.signal },
              reply: async ({ ctx, cfg, replyOptions }) => {
                await withAgentDatabasePreparationContext(
                  () => ({
                    hasPendingAgents: true,
                    registerInputRecovery: () => {},
                    isAgentInputRecoveryPending: () => false,
                    waitForAgentPreparation: async () => {
                      controller.abort(reason);
                    },
                  }),
                  () => prepareReplySourceInput(ctx, cfg, replyOptions),
                );
                return ["Unexpected completion."];
              },
            }).done,
        );
        expect(result.queuedFinal).toBe(false);
        expect(outcome.readAgentRunTerminalOutcome(result)).toBe("failed");
        await waitForDiagnosticEventsDrained();
        const expected = {
          agentId: "alice",
          outcome: "skipped",
          reason: "reply_operation_aborted",
        };
        expect.soft(events).toMatchObject([expected]);
        expect(processedOutcome).toEqual(expected);
      } finally {
        unsubscribe();
      }
    },
  );

  it("contains an exhausted session-init conflict while delivering its sibling's reply", async () => {
    const run = dispatch({
      reply: ({ ctx }) => {
        if (ctx.AgentId === "alice") {
          throw new ReplySessionInitConflictError(
            expectDefined(ctx.SessionKey, "participant missing a session key"),
          );
        }
        return ["Bob completed the review."];
      },
      result: ({ ctx }, result) =>
        outcome.recordAgentRunTerminalOutcome(
          result,
          ctx.AgentId === "alice" ? "failed" : "completed",
        ),
    });
    const result = await run.done;
    expect(outcome.readAgentRunTerminalOutcome(result)).toBe("failed");
    expect(result.queuedFinal).toBe(true);
    expect(run.turns).toHaveLength(2);
    expect(run.delivered).toEqual([
      { text: "Bob completed the review.", participant: { agentId: "bob", name: "Bob" } },
    ]);
  });
});
describe("group thread entry compatibility", () => {
  it("prefers a qualified WhatsApp entry and keeps unqualified arrays single-pass and WhatsApp-only", () => {
    const legacy: Config = { agents: roster, broadcast: { "1203@g.us": ["alice", "bob"] } };
    const cfg: Config = {
      ...legacy,
      broadcast: {
        ...legacy.broadcast,
        "whatsapp:1203@g.us": { agents: ["carol"], maxRounds: 3, maxTurns: 8 },
      },
    };
    const resolve = (value: Config, channel = "whatsapp") =>
      resolveGroupThreadConfig({ cfg: value, channel, peerId: "1203@g.us" });
    const qualified = { agents: ["carol"], qualified: true, maxRounds: 3, maxTurns: 8 };
    const singlePass = { qualified: false, mentionGating: false, maxRounds: 1, maxTurns: 2 };
    expect(resolve(cfg)).toMatchObject(qualified);
    expect(resolve(legacy)).toMatchObject({ agents: ["alice", "bob"], ...singlePass });
    expect(resolve(legacy, "telegram")).toBeUndefined();
  });
});
