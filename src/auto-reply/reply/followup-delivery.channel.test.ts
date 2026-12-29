import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import type { ChannelPlugin } from "../../channels/plugins/types.public.js";
import type { ProgressContinuationCapability } from "../../channels/progress-continuation.js";
import { OutboundDeliveryError } from "../../infra/outbound/deliver-types.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { setReplyPayloadMetadata } from "../reply-payload.js";
import type { ReplyPayload } from "../types.js";
import { buildTerminalAgentRunFailureReplyPayload } from "./agent-runner-failure-reply.js";
import { setBlockReplyDelivery } from "./block-reply-delivery.js";
import { resolveFollowupDeliveryPayloads } from "./followup-delivery-payloads.js";
import { deliverFollowupDecision, resolveFollowupDeliveryDecision } from "./followup-delivery.js";
import {
  createAccounting,
  createDefaults,
  createSettledExecution,
  createTurn as createBaseTurn,
} from "./followup-delivery.test-helpers.js";
import type { AdmittedFollowupTurn } from "./reply-turn-admission.types.js";

const { a2aChannelPlugin } = await loadBundledPluginFacade<{ a2aChannelPlugin: ChannelPlugin }>({
  pluginId: "a2a",
  artifactBasename: "channel-plugin-api.js",
});

const channelState = vi.hoisted(() => ({
  outcomes: [] as Array<"delivered" | "failed" | "held" | "ambiguous">,
  deliver: vi.fn(),
  adoptSubagentProgressDraft: vi.fn((..._args: unknown[]) => true),
}));

// mock-isolation: channel custody tests provide the follow-up route without loading model or auth plans.
vi.mock("../../agents/runtime-plan/build.js", () => ({
  buildAgentRuntimeDeliveryPlan: () => ({ resolveFollowupRoute: () => undefined }),
}));

// mock-isolation: the yielding turn's children own its progress draft; the subagent registry is not under test here.
vi.mock("../../agents/subagents/registry/subagent-progress-draft.js", () => ({
  adoptSubagentProgressDraft: (...args: unknown[]) =>
    channelState.adoptSubagentProgressDraft(...args),
}));

vi.mock("../../infra/outbound/deliver.js", () => ({
  deliverOutboundPayloadsInternal: (...args: unknown[]) => channelState.deliver(...args),
}));

const createChannelPlugin = (id: ChannelPlugin["id"]): ChannelPlugin =>
  createChannelTestPluginBase({ id, config: { listAccountIds: () => [] } });

function register(...plugins: ChannelPlugin[]) {
  setActivePluginRegistry(
    createTestRegistry(plugins.map((plugin) => ({ pluginId: plugin.id, plugin, source: "test" }))),
  );
}
const currentReply = {
  text: "Compacting context",
  replyToId: "222.000",
  replyToCurrent: true,
  isCompactionNotice: true,
};
const slackTarget = (text: string) => ({
  tool: "slack",
  provider: "slack",
  to: "channel:C1",
  threadId: "111.000",
  text,
});

function registerCurrentReplyThreading() {
  const slack = createChannelPlugin("slack");
  slack.threading = {
    resolveReplyTransport: (params) => ({
      threadId: null,
      replyToId: params.replyToCurrent ? String(params.threadId) : params.replyToId,
    }),
  };
  register(slack);
}

function createTurn(messageProvider = "discord", originatingChannel = messageProvider) {
  const turn = createBaseTurn({ operation: {} as AdmittedFollowupTurn["operation"] });
  turn.queued.originatingChannel = originatingChannel;
  turn.queued.run.messageProvider = messageProvider;
  return turn;
}

type SendOptions = Partial<
  Pick<
    Parameters<typeof deliverFollowupDecision>[0],
    "defaults" | "kind" | "onObservedReplyDelivery"
  >
>;
function sendToOrigin(
  turn: AdmittedFollowupTurn,
  payloads: ReplyPayload[],
  options: SendOptions = {},
) {
  return deliverFollowupDecision({
    turn,
    decision: { kind: "deliver", payloads },
    defaults: createDefaults(vi.fn(async () => {})),
    runId: "run-1",
    runFollowup: vi.fn(async () => {}),
    ...options,
  });
}

async function deliverBatch(params: {
  messageProvider?: string;
  originatingChannel?: string;
  outcomes: typeof channelState.outcomes;
  payloads: ReplyPayload[];
  fallbackOutcome?: "delivered" | "failed-before-deliver" | "channel-transform" | "recovery-owned";
  fallbackPending?: boolean;
  onObservedReplyDelivery?: () => void;
  correlations?: AdmittedFollowupTurn["queued"]["deliveryCorrelations"];
}) {
  channelState.outcomes = [...params.outcomes];
  const onBlockReply = vi.fn(async (_payload: ReplyPayload) => {
    if (params.fallbackOutcome) {
      setBlockReplyDelivery(
        Promise.resolve({ outcome: params.fallbackOutcome, pending: params.fallbackPending }),
      );
    }
  });
  const turn = createTurn(
    params.messageProvider ?? "discord",
    params.originatingChannel ?? "discord",
  );
  turn.queued.deliveryCorrelations = params.correlations;
  const result = await sendToOrigin(turn, params.payloads, {
    defaults: createDefaults(onBlockReply),
    onObservedReplyDelivery: params.onObservedReplyDelivery,
  });
  return { onBlockReply, result };
}

beforeEach(() => {
  register(...(["discord", "imessage", "slack"] as const).map(createChannelPlugin));
  channelState.outcomes = [];
  channelState.deliver.mockReset();
  channelState.deliver.mockImplementation(async (params: { channel: string }) => {
    const outcome = channelState.outcomes.shift();
    if (outcome === "delivered") {
      return [{ channel: params.channel, messageId: `message-${channelState.outcomes.length}` }];
    }
    if (outcome === "held" || outcome === "ambiguous") {
      const error = new OutboundDeliveryError("delivery still owned by transport", {
        cause: new Error("transport unavailable"),
        sentBeforeError: outcome === "ambiguous",
      });
      error.queueCustody = outcome === "held" ? "held" : "released";
      throw error;
    }
    throw new Error("simulated channel delivery failure");
  });
});

afterEach(() => setActivePluginRegistry(createTestRegistry()));

describe("follow-up delivery channel boundary", () => {
  it.each(["suppressed", "delivered", "failed", "held", "ambiguous"] as const)(
    "records only confirmed origin delivery (%s)",
    async (outcome) => {
      const passive = vi.fn();
      const explicit = vi.fn();
      const suppressed = outcome === "suppressed";
      const { onBlockReply, result } = await deliverBatch({
        messageProvider: "slack",
        originatingChannel: "slack",
        outcomes: [suppressed ? "delivered" : outcome],
        payloads: [{ text: "Request timed out", isError: true }],
        correlations: [
          { begin() {}, shouldSuppressReply: () => true, onReplyDelivered: passive },
          ...(!suppressed
            ? [{ begin() {}, shouldSuppressReply: () => false, onReplyDelivered: explicit }]
            : []),
        ],
      });
      expect(channelState.deliver).toHaveBeenCalledTimes(suppressed ? 0 : 1);
      expect(passive).toHaveBeenCalledTimes(outcome === "delivered" ? 1 : 0);
      if (suppressed) {
        expect(onBlockReply).not.toHaveBeenCalled();
        expect(result.kind).toBe("completed");
      } else {
        expect(explicit).toHaveBeenCalledTimes(outcome === "delivered" ? 1 : 0);
      }
    },
  );

  it.each([
    { route: "held", fallback: "delivered", pending: false },
    { route: "ambiguous", fallback: "delivered", pending: false },
    { route: "failed", fallback: "delivered", pending: true },
    { route: "failed", fallback: "recovery-owned", pending: false },
  ] as const)(
    "retains pending transport ownership for $route / $fallback",
    async ({ route, fallback, pending }) => {
      const observed = vi.fn();
      const { result, onBlockReply } = await deliverBatch({
        outcomes: [route],
        payloads: [{ text: "queued reply" }],
        fallbackOutcome: fallback,
        fallbackPending: pending,
        onObservedReplyDelivery: observed,
      });
      expect(result).toEqual({ kind: "pending", payloads: [] });
      expect(observed).not.toHaveBeenCalled();
      expect(onBlockReply).toHaveBeenCalledTimes(route === "failed" ? 1 : 0);
    },
  );
  it.each([
    { route: "delivered", fallback: "failed-before-deliver", origin: "discord", visible: true },
    { route: "failed", fallback: "failed-before-deliver", origin: "discord", visible: false },
    { route: "failed", fallback: "channel-transform", origin: "discord", visible: false },
    { route: "failed", fallback: "delivered", origin: "discord", visible: true },
    { route: "failed", fallback: "delivered", origin: "slack", visible: false },
  ] as const)(
    "reports settled source visibility for $origin: $route / $fallback",
    async ({ route, fallback, origin, visible }) => {
      const observed = vi.fn();
      await deliverBatch({
        messageProvider: "discord",
        originatingChannel: origin,
        outcomes: [route],
        payloads: [{ text: "queued reply" }],
        fallbackOutcome: fallback,
        onObservedReplyDelivery: observed,
      });
      expect(observed).toHaveBeenCalledTimes(visible ? 1 : 0);
    },
  );
  it.each(["tool", "block", "final"] as const)(
    "reports terminal evidence for routed %s delivery",
    async (kind) => {
      channelState.outcomes = ["delivered"];
      const observed = vi.fn();
      await sendToOrigin(createTurn("slack"), [{ text: "visible" }], {
        kind,
        onObservedReplyDelivery: observed,
      });
      expect(observed).toHaveBeenCalledExactlyOnceWith(kind === "final");
    },
  );
  it.each([
    { offered: "kept", adopted: true },
    { offered: "declined", adopted: false },
    { offered: "not offered", adopted: undefined },
  ] as const)(
    "offers a queued waiting reply's progress draft to the channel before routing it ($offered)",
    async ({ adopted }) => {
      const adopt = vi.fn(() => true);
      const close = vi.fn();
      const waiting = setReplyPayloadMetadata(
        { text: "Started 3 sub-agents; results follow when they finish." },
        { progressContinuation: { adopt, close } },
      );
      const adoptQueuedFollowupProgressDraft = vi.fn(
        async (_payload: ReplyPayload, offer: ProgressContinuationCapability["adopt"]) =>
          adopted === true && offer({ push: () => {}, retire: () => {} }),
      );
      const delivered = vi.fn();
      const observed = vi.fn();
      const turn = createTurn("slack");
      turn.queued.deliveryCorrelations = [{ begin() {}, onReplyDelivered: delivered }];
      channelState.outcomes = ["delivered"];
      const onBlockReply = vi.fn(async () => {});
      const defaults = createDefaults(onBlockReply);

      const result = await sendToOrigin(turn, [waiting], {
        defaults:
          adopted === undefined
            ? defaults
            : { ...defaults, opts: { ...defaults.opts, adoptQueuedFollowupProgressDraft } },
        onObservedReplyDelivery: observed,
      });

      expect(adoptQueuedFollowupProgressDraft).toHaveBeenCalledTimes(adopted === undefined ? 0 : 1);
      if (adopted !== undefined) {
        expect(adoptQueuedFollowupProgressDraft).toHaveBeenCalledWith(waiting, adopt);
      }
      expect(channelState.deliver).toHaveBeenCalledTimes(adopted ? 0 : 1);
      expect(onBlockReply).not.toHaveBeenCalled();
      expect(delivered).toHaveBeenCalledOnce();
      expect(observed).toHaveBeenCalledOnce();
      expect(adopt).toHaveBeenCalledTimes(adopted ? 1 : 0);
      expect(close).not.toHaveBeenCalled();
      expect(result).toEqual({ kind: "completed", payloads: [] });
    },
  );

  it.each([
    { name: "suppressed by every source policy", suppressed: true, routable: true },
    { name: "not routable to its origin", suppressed: false, routable: false },
  ])("does not offer the progress draft for a final $name", async ({ suppressed, routable }) => {
    const adoptQueuedFollowupProgressDraft = vi.fn(async () => true);
    const waiting = setReplyPayloadMetadata(
      { text: "Started 3 sub-agents; results follow when they finish." },
      { progressContinuation: { adopt: () => true, close: () => {} } },
    );
    const turn = createTurn("slack");
    if (!routable) {
      turn.queued.originatingTo = undefined;
    }
    turn.queued.deliveryCorrelations = [{ begin() {}, shouldSuppressReply: () => suppressed }];
    channelState.outcomes = ["delivered"];
    const onBlockReply = vi.fn(async () => {});
    const defaults = createDefaults(onBlockReply);

    await sendToOrigin(turn, [waiting], {
      defaults: { ...defaults, opts: { ...defaults.opts, adoptQueuedFollowupProgressDraft } },
    });

    expect(adoptQueuedFollowupProgressDraft).not.toHaveBeenCalled();
    expect(channelState.deliver).not.toHaveBeenCalled();
    expect(onBlockReply).toHaveBeenCalledTimes(routable ? 0 : 1);
  });

  it("offers queued tool summaries only after origin routing and preserves ordinary delivery", async () => {
    const turn = createTurn();
    let finalDelivered = false;
    const release = vi.fn();
    const render = vi
      .fn()
      .mockResolvedValueOnce("delivered")
      .mockResolvedValueOnce("suppressed")
      .mockResolvedValueOnce(undefined);
    turn.queuedToolProgress = {
      render,
      acquireSourceReplySendSlot: async () => release,
      close: vi.fn(),
      isFinalDelivered: () => finalDelivered,
    };
    const summary = {
      text: "Bash",
      channelData: {
        openclawToolProgressId: "tool:1",
        openclawToolActivity: { name: "Bash", outcome: "running" },
      },
    };
    const diagnostic = {
      text: "Bash: full diagnostic",
      channelData: { openclawToolProgressId: "tool:1" },
    };
    const media = { mediaUrl: "https://example.org/file.png" };
    const prompt = { text: "Approve?", channelData: { execApproval: { id: "ask" } } };
    const observed = vi.fn();
    const options = { kind: "tool" as const, onObservedReplyDelivery: observed };
    turn.queued.deliveryCorrelations = [{ begin() {}, shouldSuppressReply: () => true }];
    await sendToOrigin(turn, [summary], options);
    expect(render).not.toHaveBeenCalled();
    turn.queued.deliveryCorrelations = [];
    await sendToOrigin(turn, [summary, summary], options);
    expect(render).toHaveBeenCalledTimes(2);
    expect(observed).toHaveBeenCalledExactlyOnceWith(false);
    expect(channelState.deliver).not.toHaveBeenCalled();
    channelState.outcomes = ["delivered", "delivered", "delivered", "delivered", "delivered"];
    await sendToOrigin(turn, [{ text: "Checking." }, summary, media, prompt], options);
    await sendToOrigin(turn, [{ text: "Answer." }]);
    expect(render).toHaveBeenCalledTimes(3);
    expect(channelState.deliver).toHaveBeenCalledTimes(5);
    finalDelivered = true;
    render.mockResolvedValueOnce("delivered").mockResolvedValueOnce(undefined);
    await sendToOrigin(turn, [summary, summary], options);
    expect(render).toHaveBeenCalledTimes(5);
    expect(channelState.deliver).toHaveBeenCalledTimes(5);
    await sendToOrigin(turn, [diagnostic], options);
    expect(render).toHaveBeenCalledTimes(5);
    expect(channelState.deliver).toHaveBeenCalledTimes(6);
    render.mockRejectedValueOnce(new Error("Edit failed"));
    await expect(sendToOrigin(turn, [summary], options)).rejects.toThrow("Edit failed");
    expect(release).toHaveBeenCalledTimes(6);
    expect(release).toHaveBeenLastCalledWith(false);
  });

  it("offers the progress draft for finals only", async () => {
    const adoptQueuedFollowupProgressDraft = vi.fn(async () => true);
    const block = setReplyPayloadMetadata(
      { text: "progress block" },
      { progressContinuation: { adopt: () => true, close: () => {} } },
    );
    channelState.outcomes = ["delivered"];
    const defaults = createDefaults(vi.fn(async () => {}));

    await sendToOrigin(createTurn("slack"), [block], {
      kind: "block",
      defaults: { ...defaults, opts: { ...defaults.opts, adoptQueuedFollowupProgressDraft } },
    });

    expect(adoptQueuedFollowupProgressDraft).not.toHaveBeenCalled();
    expect(channelState.deliver).toHaveBeenCalledOnce();
  });

  it("offers a queued yield's waiting reply, with its children's progress draft, to the channel", async () => {
    const spawns = [
      {
        runId: "child-a",
        childSessionKey: "agent:main:subagent:a",
        expectsCompletionMessage: true,
      },
      {
        runId: "child-b",
        childSessionKey: "agent:main:subagent:b",
        expectsCompletionMessage: true,
      },
    ];
    const turn = createBaseTurn();
    turn.queued.originatingChannel = turn.queued.run.messageProvider = "slack";
    turn.queued.run.terminalReplyExpectation = "required";
    const execution = createSettledExecution();
    Object.assign(execution.outcome.result, {
      acceptedSessionSpawns: spawns,
      meta: {
        durationMs: 0,
        yielded: true,
        yieldAcknowledgment: "Two helpers are running; I will report back.",
      },
    });
    const draft = { push: () => {}, retire: () => {} };
    const adoptQueuedFollowupProgressDraft = vi.fn(
      async (_payload: ReplyPayload, adopt: ProgressContinuationCapability["adopt"]) =>
        adopt(draft),
    );
    channelState.adoptSubagentProgressDraft.mockClear();
    const defaults = createDefaults(vi.fn(async () => {}));

    const decision = await resolveFollowupDeliveryDecision({
      turn,
      execution,
      accounting: createAccounting(),
    });
    expect(decision).toMatchObject({
      kind: "deliver",
      payloads: [{ text: "Two helpers are running; I will report back." }],
    });
    await deliverFollowupDecision({
      decision,
      turn,
      defaults: { ...defaults, opts: { ...defaults.opts, adoptQueuedFollowupProgressDraft } },
      runId: "run-1",
      runFollowup: vi.fn(async () => {}),
    });

    expect(adoptQueuedFollowupProgressDraft).toHaveBeenCalledOnce();
    expect(channelState.adoptSubagentProgressDraft).toHaveBeenCalledExactlyOnceWith(spawns, draft);
    expect(channelState.deliver).not.toHaveBeenCalled();
  });

  it.each(["a2a", "slack"])(
    "delivers queued terminal content and keeps host notices specific to human channels: %s",
    async (channel) => {
      register(a2aChannelPlugin, createChannelPlugin("slack"));
      const turn = createTurn(channel);
      turn.queued.originatingTo = channel === "a2a" ? "a2a:hermes" : "channel:C1";
      const payloads = [
        { text: "thinking level clamped", isStatusNotice: true },
        { text: "run failed", isError: true },
        setReplyPayloadMetadata({ text: "Gateway restarting" }, { hostNotice: true }),
        { text: "agent answer" },
      ];
      channelState.outcomes = ["delivered", "delivered", "delivered", "delivered"];
      const onBlockReply = vi.fn(async () => {});

      await sendToOrigin(turn, payloads, { defaults: createDefaults(onBlockReply) });

      expect(channelState.deliver.mock.calls.map(([send]) => send.payloads)).toEqual(
        channel === "a2a" ? [[{ text: "agent answer" }]] : payloads.map((payload) => [payload]),
      );
      expect(onBlockReply).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["optional", "discord", "channel:C1", "NO_REPLY.", true],
    ["optional", "discord", "channel:C1", "NO_REPLY", true],
    ["optional", "discord", undefined, "Rate limit reached. Try again later.", false],
    ["required", "webchat", undefined, "The run failed. Please try again.", true],
  ] as const)(
    "preserves %s rejection on %s to %s: %s (deliver=%s)",
    async (expectation, channel, recipient, text, delivered) => {
      const turn = createTurn();
      turn.queued.run.terminalReplyExpectation = expectation;
      turn.queued.originatingChannel = channel;
      turn.queued.originatingTo = recipient;
      turn.queued.originatingChatType = channel === "webchat" ? "direct" : "group";

      const decision = await resolveFollowupDeliveryDecision({
        turn,
        execution: {
          runId: "run-1",
          outcome: { kind: "rejected", payload: { text, isError: true } },
        },
        opts: {},
      });

      expect(decision).toMatchObject(
        delivered
          ? { kind: "deliver", payloads: [{ isError: true }] }
          : { kind: "suppress", reason: "silent" },
      );
    },
  );
  it("delivers optional group recovery guidance through a callback-only recipient", async () => {
    const turn = createTurn();
    turn.queued.originatingTo = undefined;
    turn.queued.originatingChatType = "group";
    turn.queued.run.terminalReplyExpectation = "optional";
    const onBlockReply = vi.fn(async (_payload: ReplyPayload) => {});
    const defaults = createDefaults(onBlockReply);
    const failure = { text: "Rate limit reached. Try again later.", isError: true };
    const decision = await resolveFollowupDeliveryDecision({
      turn,
      execution: { runId: "run-1", outcome: { kind: "rejected", payload: failure } },
      opts: defaults.opts,
    });

    await deliverFollowupDecision({
      decision,
      turn,
      defaults,
      runId: "run-1",
      runFollowup: vi.fn(async () => {}),
    });

    expect(onBlockReply).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        isError: true,
        text: expect.stringContaining("The AI service needs a short break"),
      }),
    );
  });
  it.each<{
    name: string;
    provenance?: AdmittedFollowupTurn["queued"]["run"]["inputProvenance"];
    origin?: string;
    source?: string;
    sentinelAnchor?: string;
    idChannel?: AdmittedFollowupTurn["queued"]["messageIdChannel"];
    mode?: AdmittedFollowupTurn["queued"]["originatingReplyToMode"];
    policy?: AdmittedFollowupTurn["queued"]["originatingReplyThreading"];
    explicit?: boolean;
    legacyUnknownIdChannel?: boolean;
    expected: string | null;
  }>([
    { name: "queued Telegram message", provenance: { kind: "external_user" }, expected: "11" },
    {
      name: "Tlon group disallows implicit replies",
      origin: "tlon",
      policy: { implicitCurrentMessage: "deny" },
      expected: null,
    },
    {
      name: "Telegram batched turn allows implicit replies",
      mode: "batched",
      policy: { implicitCurrentMessage: "allow" },
      expected: "11",
    },
    {
      name: "explicit Telegram reply with implicit replies denied",
      policy: { implicitCurrentMessage: "deny" },
      explicit: true,
      expected: "11",
    },
    { name: "WebChat message routed to Telegram", idChannel: "webchat", expected: null },
    {
      name: "WebChat current-reply directive routed to Telegram",
      idChannel: "webchat",
      explicit: true,
      expected: null,
    },
    { name: "queued Telegram message without input provenance", expected: "11" },
    {
      name: "old Telegram queue entry with no recorded ID channel",
      legacyUnknownIdChannel: true,
      expected: null,
    },
    { name: "different source channel", source: "discord", expected: null },
    { name: "inter-session announcement", provenance: { kind: "inter_session" }, expected: null },
    {
      name: "restart sentinel with a channel anchor",
      provenance: { kind: "internal_system", sourceTool: "restart-sentinel" },
      sentinelAnchor: "10",
      expected: "10",
    },
    {
      name: "restart sentinel without a channel anchor",
      provenance: { kind: "internal_system", sourceTool: "restart-sentinel" },
      expected: null,
    },
    { name: "channel-owned reply policy", origin: "imessage", expected: "thread-11" },
    {
      name: "old Slack queue entry retains its prepared anchor",
      origin: "slack",
      legacyUnknownIdChannel: true,
      expected: "11",
    },
    {
      name: "old WhatsApp queue entry retains its allowed reply anchor",
      origin: "whatsapp",
      mode: "batched",
      policy: { implicitCurrentMessage: "allow" },
      legacyUnknownIdChannel: true,
      expected: "11",
    },
    {
      name: "channel-owned policy with a foreign ID",
      origin: "imessage",
      source: "discord",
      expected: null,
    },
    {
      name: "channel-owned policy with a synthetic ID",
      origin: "imessage",
      provenance: { kind: "internal_system", sourceTool: "restart-sentinel" },
      expected: null,
    },
  ])("routes the queued final without a live dispatcher: $name", async (testCase) => {
    const owned = createChannelPlugin("imessage");
    owned.threading = {
      resolveReplyTransport: ({ currentMessageId, replyToId }) => ({
        replyToId: replyToId ?? (currentMessageId ? `thread-${currentMessageId}` : null),
      }),
    };
    const slack = createChannelPlugin("slack");
    slack.threading = owned.threading;
    register(
      owned,
      slack,
      createChannelPlugin("telegram"),
      createChannelPlugin("tlon"),
      createChannelPlugin("whatsapp"),
    );
    const channel = testCase.origin ?? "telegram";
    const turn = createTurn(testCase.source ?? channel, channel);
    turn.queued.originatingTo = "123";
    turn.queued.messageId = testCase.idChannel === "webchat" ? "gateway-id" : "11";
    turn.queued.messageIdChannel = testCase.legacyUnknownIdChannel
      ? undefined
      : (testCase.idChannel ?? testCase.source ?? channel);
    turn.queued.originatingChatType = channel === "tlon" ? "group" : "direct";
    turn.queued.originatingReplyToMode = testCase.mode ?? "all";
    turn.queued.originatingReplyThreading = testCase.policy;
    turn.queued.originatingReplyToId = testCase.sentinelAnchor;
    turn.queued.run.inputProvenance = testCase.provenance;
    const text = testCase.explicit ? "[[reply_to_current]] queued answer" : "queued answer";
    const decision = await resolveFollowupDeliveryDecision({
      turn,
      execution: createSettledExecution(text),
      accounting: createAccounting([{ text }]),
    });
    channelState.outcomes = ["delivered"];
    await deliverFollowupDecision({
      turn,
      decision,
      defaults: { ...createDefaults(vi.fn()), opts: undefined },
      runId: turn.runId,
      runFollowup: vi.fn(),
    });
    expect(channelState.deliver).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ channel, to: "123", replyToId: testCase.expected }),
      undefined,
      undefined,
    );
  });

  it("carries current-reply intent through queued status delivery", async () => {
    registerCurrentReplyThreading();
    const turn = createTurn("discord", "slack");
    turn.queued.originatingThreadId = "111.000";
    channelState.outcomes = ["delivered"];
    await sendToOrigin(turn, [currentReply], { kind: "block" });

    expect(channelState.deliver).toHaveBeenCalledWith(
      expect.objectContaining({ replyToId: "111.000" }),
      undefined,
      undefined,
    );
  });

  it("keeps queued compaction notices at the DM root when reply threading is off", async () => {
    const turn = createTurn("slack");
    turn.queued.originatingChatType = "direct";
    turn.queued.originatingTo = "channel:D1";
    turn.queued.originatingReplyToMode = "off";
    turn.queued.messageId = currentReply.replyToId;
    channelState.outcomes = ["delivered"];
    await sendToOrigin(turn, [currentReply], { kind: "block" });
    expect(channelState.deliver).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ replyToId: null, threadId: null }),
      undefined,
      undefined,
    );
  });

  it("dedupes a current-reply status against its actual thread root", () => {
    registerCurrentReplyThreading();
    expect(
      resolveFollowupDeliveryPayloads({
        cfg: {},
        payloads: [currentReply],
        messageProvider: "slack",
        originatingChannel: "slack",
        originatingReplyToMode: "all",
        originatingTo: "channel:C1",
        originatingThreadId: "111.000",
        sentTexts: ["Compacting context"],
        sentTargets: [slackTarget("Compacting context")],
      }),
    ).toEqual([]);
  });

  it.each([
    ["direct", "discord", "operator.read", " [View logs](<https://gateway.example/logs>)"],
    ["group", "discord", "operator.admin", ""],
    ["direct", "slack", "operator.admin", ""],
    ["direct", "discord", "operator.sessions.read", ""],
  ] as const)(
    "uses the queued %s %s reader's %s access at delivery",
    async (chatType, source, scope, action) => {
      channelState.outcomes = ["delivered"];
      const turn = createTurn(source, "discord");
      turn.config.gateway = { publicOrigin: "https://gateway.example" };
      turn.queued.originatingChatType = chatType;
      turn.queued.originatingTo = "123";
      turn.queued.operatorAuthority = createTestOperatorAuthority({
        profileId: "queued",
        canonicalIdentity: { profileId: "queued" },
        scopes: [scope],
        channelRecoverySource: { reference: { version: 1, id: "source" } },
      });
      const payload = buildTerminalAgentRunFailureReplyPayload({
        replyExpectation: "required",
        visibleReplyDelivered: false,
      });
      const decision = await resolveFollowupDeliveryDecision({
        turn,
        execution: { runId: "run-1", outcome: { kind: "rejected", payload } },
      });
      await deliverFollowupDecision({
        turn,
        decision,
        defaults: createDefaults(vi.fn(async () => {})),
        runId: "run-1",
        runFollowup: vi.fn(async () => {}),
      });
      expect(channelState.deliver).toHaveBeenCalledOnce();
      expect(channelState.deliver.mock.calls[0]?.[0]).toMatchObject({
        channel: "discord",
        payloads: [{ text: "OpenClaw couldn’t finish this reply." + action }],
      });
    },
  );

  it("renders post-compaction model failures after queued payload selection", async () => {
    const decision = await resolveFollowupDeliveryDecision({
      turn: createTurn(),
      execution: {
        runId: "run-1",
        outcome: {
          kind: "rejected",
          payload: { text: "⚠️ Provider billing failed.", isError: true },
          postCompactionModelFailure: true,
        },
      },
    });

    expect(decision).toMatchObject({
      kind: "deliver",
      payloads: [
        {
          text: "⚠️ Context compaction succeeded, but the later model request still failed. Provider billing failed.",
          isError: true,
        },
      ],
    });
  });

  it("preserves the batched reply slot when earlier media was already sent", () => {
    const duplicatePayload = { mediaUrl: "/tmp/already-sent.png", replyToId: "parent" };

    expect(
      resolveFollowupDeliveryPayloads({
        cfg: {},
        payloads: [duplicatePayload, { text: "actual answer", replyToId: "parent" }],
        originatingChannel: "discord",
        originatingReplyToMode: "batched",
        sentMediaUrls: ["/tmp/already-sent.png"],
        sentTexts: ["already sent"],
      }),
    ).toEqual([{ text: "actual answer", replyToId: "parent" }]);
  });

  it("dedupes later Slack replies against their actual first-mode transport thread", () => {
    const slack = createChannelPlugin("slack");
    slack.threading = {
      resolveReplyTransport: ({ threadId, replyToId, replyToIsExplicit }) => {
        const inheritedThread = threadId == null ? undefined : String(threadId);
        return {
          threadId: null,
          replyToId:
            replyToIsExplicit === false
              ? (inheritedThread ?? replyToId)
              : (replyToId ?? inheritedThread),
        };
      },
    };
    register(slack);

    expect(
      resolveFollowupDeliveryPayloads({
        cfg: {},
        payloads: [
          { text: "first answer", replyToId: "111.000" },
          { text: "already sent", replyToId: "222.000" },
        ],
        messageProvider: "slack",
        originatingChannel: "slack",
        originatingReplyToMode: "first",
        originatingTo: "channel:C1",
        originatingThreadId: "111.000",
        sentTexts: ["already sent"],
        sentTargets: [slackTarget("already sent")],
      }),
    ).toEqual([{ text: "first answer", replyToId: "111.000" }]);
  });

  const final = { text: "same-channel final" };
  const status = { text: "status", isStatusNotice: true };
  const privateReply = setReplyPayloadMetadata(
    { text: "private terminal reply" },
    { assistantTranscriptOwned: true },
  );
  const tts = {
    mediaUrl: "file:///tmp/terminal.mp3",
    ttsSupplement: { spokenText: final.text, visibleTextAlreadyDelivered: true },
  };
  it.each(["terminal", "tts", "supplements", "same-channel", "alias"] as const)(
    "recovers only undelivered content after %s failure",
    async (scenario) => {
      const payloads = {
        terminal: [status, privateReply],
        tts: [final, tts],
        supplements: [status, { text: "status two", isFallbackNotice: true }],
        "same-channel": [status, final],
        alias: [final],
      }[scenario];
      const sameChannel = scenario === "same-channel" || scenario === "alias";
      const { onBlockReply } = await deliverBatch({
        messageProvider: scenario === "alias" ? "imessage" : sameChannel ? "slack" : "discord",
        originatingChannel: scenario === "alias" ? "imsg" : "slack",
        outcomes:
          scenario === "alias"
            ? ["failed"]
            : scenario === "supplements"
              ? ["failed", "failed"]
              : ["delivered", "failed"],
        payloads,
      });
      if (scenario === "tts") {
        expect(onBlockReply).not.toHaveBeenCalled();
      } else {
        expect(onBlockReply).toHaveBeenCalledOnce();
        if (sameChannel) {
          expect(onBlockReply).toHaveBeenCalledWith(final);
        } else {
          const recovered = onBlockReply.mock.calls[0]?.[0];
          expect(recovered?.text).toContain("could not deliver");
          if (scenario === "terminal") {
            expect(recovered).toMatchObject({ isError: true });
            expect(recovered?.text).not.toContain(privateReply.text);
          }
        }
      }
    },
  );
});
