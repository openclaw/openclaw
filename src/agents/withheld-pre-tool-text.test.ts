import { describe, expect, it, vi } from "vitest";
import { createSubscribedSessionHarness } from "./embedded-agent-subscribe.e2e-harness.js";
import { createEmbeddedAgentSessionEventHandler } from "./embedded-agent-subscribe.handlers.js";
import { createMessageEndContext } from "./embedded-agent-subscribe.handlers.messages.test-helpers.js";
import type { SubscribeEmbeddedAgentSessionParams } from "./embedded-agent-subscribe.types.js";
import type { AgentMessage } from "./runtime/index.js";
import {
  createWithheldPreToolTracker,
  hasEligiblePreToolText,
  WITHHELD_PRE_TOOL_TEXT_NOTICE,
} from "./withheld-pre-tool-text.js";

const TEXT = "Due Friday.";
const has = (m?: AgentMessage) => JSON.stringify(m).includes(WITHHELD_PRE_TOOL_TEXT_NOTICE);
const mkA = (text: string, ids = ["t1"], phased = false, after = false) => {
  const calls = ids.map((id) => ({ type: "toolCall", id, name: "ls", arguments: {} }));
  const t = {
    type: "text",
    text,
    ...(phased ? { textSignature: '{"v":1,"id":"i1","phase":"commentary"}' } : {}),
  };
  return Object.freeze({
    role: "assistant",
    content: after ? [...calls, t] : [t, ...calls],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "m",
    usage: {},
    stopReason: "toolUse",
    timestamp: 1,
  }) as Extract<AgentMessage, { role: "assistant" }>;
};
const mkR = (id: string, text = "ok") =>
  ({
    role: "toolResult",
    toolCallId: id,
    toolName: "ls",
    content: [{ type: "text", text }],
  }) as Extract<AgentMessage, { role: "toolResult" }>;

async function run(
  overrides: Pick<
    SubscribeEmbeddedAgentSessionParams,
    "onCommentaryText" | "onPartialReply" | "onAgentEvent"
  >,
  phased = false,
  delta = false,
) {
  const tracker = createWithheldPreToolTracker({ observationWaitMs: 250 });
  const { emit, subscription } = createSubscribedSessionHarness({
    runId: "r",
    messageChannel: "telegram",
    blockStreamingEnabled: false,
    onBlockReply: vi.fn(),
    withheldPreToolTracker: tracker,
    ...overrides,
  });
  const msg = mkA(TEXT, ["t1"], phased);
  emit({ type: "message_start", message: { ...msg, content: [] } });
  if (delta) {
    const partial = { ...msg, stopReason: "stop" as const };
    emit({
      type: "message_update",
      message: partial,
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: TEXT, partial },
    });
  }
  emit({ type: "message_end", message: msg });
  emit({ type: "tool_execution_start", toolName: "read", toolCallId: "t1", args: {} });
  await subscription.waitForPendingEvents();
  return { msg, tracker };
}

describe("withheld pre-tool text", () => {
  it("handles frozen/parallel/reused IDs, exclusions, and zero stale notice on follow-ups", async () => {
    expect(hasEligiblePreToolText(mkA(TEXT))).toBe(true);
    expect(
      ["NO_REPLY", `${TEXT}\nMEDIA: https://a.test/x.png`, "[[audio_as_voice]]\nHi"].some((s) =>
        hasEligiblePreToolText(mkA(s)),
      ),
    ).toBe(false);
    const tr = createWithheldPreToolTracker();
    const a1 = mkA(TEXT, ["t1", "t2"]);
    tr.registerEligible(tr.openRecord(), a1, ["t1", "t2"]);
    const [r0, r1, r2, r3] = [mkR("t1", "p"), mkR("t1", "1"), mkR("t2", "2"), mkR("t1", "3")];
    const hist: AgentMessage[] = [
      mkA(TEXT),
      r0,
      { role: "user", content: "u", timestamp: 3 },
      a1,
      r1,
      r2,
      mkA(TEXT),
      r3,
    ];
    const out = await tr.annotateOutgoingMessages(hist);
    expect([out[1], has(out[4]), out[5], out[7], r1.content.length, a1.openclawDelivery]).toEqual([
      r0,
      true,
      r2,
      r3,
      1,
      undefined,
    ]);
    tr.clear();
    const next: AgentMessage[] = [...hist, { role: "user", content: "next", timestamp: 4 }];
    expect(await tr.annotateOutgoingMessages(next)).toBe(next);
    expect(await createWithheldPreToolTracker().annotateOutgoingMessages(next)).toBe(next);
  });

  it.each([
    ["one-shot", { messageChannel: "signal" }, false, false, true],
    ["streaming", { blockStreamingEnabled: true }, false, false, false],
    ["deferred", { blockStreamingEnabled: true }, true, false, true],
    ["webchat", { messageChannel: "webchat" }, false, false, false],
    ["tool-only", { sourceReplyDeliveryMode: "message_tool_only" as const }, false, false, false],
    ["silent", { silentExpected: true }, false, false, false],
    ["after-tool", { messageChannel: "signal" }, false, true, false],
  ])("eligibility (%s)", async (_, p, deferred, after, want) => {
    const tr = createWithheldPreToolTracker();
    const ctx = createMessageEndContext({ onBlockReply: vi.fn() });
    Object.assign(ctx.params, {
      withheldPreToolTracker: tr,
      blockStreamingEnabled: false,
      messageChannel: "telegram",
      ...p,
    });
    ctx.state.deferBlockReplyDelivery = deferred;
    const msg = mkA(TEXT, ["t1"], false, after);
    void createEmbeddedAgentSessionEventHandler(ctx)({ type: "message_end", message: msg });
    expect(has((await tr.annotateOutgoingMessages([msg, mkR("t1")]))[1])).toBe(want);
  });

  it.each([
    ["unphased ok", "c", () => Promise.resolve(true), false],
    ["unphased no", "c", () => Promise.resolve(false), true],
    ["unphased err", "c", () => Promise.reject(new Error("x")), true],
    ["phased ok", "p", () => Promise.resolve(true), false],
    ["phased no", "p", () => Promise.resolve(false), true],
    ["partial ok", "r", () => Promise.resolve(true), false],
    ["partial no", "r", () => Promise.resolve(false), true],
  ] as const)("preview (%s)", async (_, s, fn, want) => {
    const cb = vi.fn(fn);
    const opts =
      s === "c"
        ? { onCommentaryText: cb }
        : s === "r"
          ? { onPartialReply: cb }
          : { onCommentaryText: vi.fn(() => true), onAgentEvent: cb };
    const { msg, tracker } = await run(opts, s === "p", s !== "c");
    expect(has((await tracker.annotateOutgoingMessages([msg, mkR("t1")]))[1])).toBe(want);
  });

  it("awaits delayed preview callbacks past message_end", async () => {
    let settle!: (v: boolean) => void;
    const { msg, tracker } = await run({
      onCommentaryText: () =>
        new Promise<boolean>((r) => {
          settle = r;
        }),
    });
    const pending = tracker.annotateOutgoingMessages([msg, mkR("t1")]);
    settle(true);
    expect(has((await pending)[1])).toBe(false);
  });
});
