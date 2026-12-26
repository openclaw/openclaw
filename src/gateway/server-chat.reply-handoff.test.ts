import { expect, it } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../packages/gateway-protocol/src/client-info.js";
import { bindAgentAssistantSource } from "../infra/agent-events.js";
import { MAX_LIVE_CHAT_BUFFER_CHARS } from "./live-chat-projector.js";
import { broadcastFor, createBroadcastPeer } from "./server-broadcast.test-support.js";
import {
  createAgentEventTestHarness,
  widgetResult,
} from "./server-chat.agent-events.test-harness.js";

const runId = "reply";
const sessionKey = "main";
const itemId = "answer";
const answer = "The train departs at noon.";
const content = [{ type: "text", text: answer }];
const saved = {
  role: "assistant",
  content,
  stopReason: "stop",
  idempotencyKey: "saved-answer",
  __openclaw: { runId },
};
const event = { sessionKey, message: saved, assistantItemIds: [itemId] };
const end = { phase: "end", assistantTranscriptIdempotencyKey: saved.idempotencyKey };

async function stream(text = answer) {
  const gateway = createAgentEventTestHarness();
  gateway.register(runId, sessionKey, runId);
  await gateway.emit(runId, "assistant", { itemId, text });
  return gateway;
}

it.each([true, false])(
  "keeps the saved answer visible when publication finishes before lifecycle end: %s",
  async (first) => {
    const gateway = await stream();
    const publication = Promise.withResolvers<boolean>();
    try {
      gateway.handler.retireTranscript(event, publication.promise);
      if (first) {
        publication.resolve(true);
        await publication.promise;
      }
      await gateway.emit(runId, "lifecycle", end, { seq: 2 });
      if (!first) {
        expect(gateway.chat()).toHaveLength(1);
        publication.resolve(true);
        await publication.promise;
      }
      expect(gateway.deltas()).toEqual([answer]);
      const final = gateway.chat().at(-1)?.[1];
      expect(final).toMatchObject({
        state: "final",
        message: { content, __openclaw: { runId, idempotencyKey: saved.idempotencyKey } },
      });
      expect(final.message.openclawDisplayContent ?? final.message.content).toEqual(content);
    } finally {
      publication.resolve(true);
      await gateway.handler.dispose();
    }
  },
);

it.each([true, false])(
  "retains saved text beside a canvas when publication finishes first: %s",
  async (first) => {
    const gateway = createAgentEventTestHarness();
    const publication = Promise.withResolvers<boolean>();
    gateway.register(runId, sessionKey, runId);
    try {
      await gateway.emit(runId, "tool", {
        phase: "result",
        name: "show_widget",
        result: widgetResult("example"),
      });
      await gateway.emit(runId, "assistant", { itemId, text: answer }, { seq: 2 });
      gateway.handler.retireTranscript(event, publication.promise);
      if (first) {
        publication.resolve(true);
        await publication.promise;
      }
      await gateway.emit(runId, "lifecycle", end, { seq: 3 });
      if (!first) {
        publication.resolve(true);
        await publication.promise;
      }
      const final = gateway.chat().at(-1)?.[1];
      expect(final.state).toBe("final");
      const expected = [
        ...content,
        expect.objectContaining({
          type: "canvas",
          preview: expect.objectContaining({ viewId: "example" }),
        }),
      ];
      expect(final.message.content).toEqual(expected);
      expect(final.message.openclawDisplayContent ?? final.message.content).toEqual(expected);
    } finally {
      publication.resolve(true);
      await gateway.handler.dispose();
    }
  },
);

it.each([
  { name: "repeated snapshot", nextId: itemId, text: answer, receipt: saved.idempotencyKey },
  { name: "correction", nextId: itemId, text: "The train departs at one.", receipt: undefined },
  {
    name: "correction with stale receipt",
    nextId: itemId,
    text: "The train departs at one.",
    lifecycle: saved.idempotencyKey,
    receipt: undefined,
  },
  {
    name: "correction with new receipt",
    nextId: itemId,
    text: "The train departs at one.",
    lifecycle: "new-key",
    receipt: "new-key",
  },
  { name: "other occurrence", nextId: "other", text: answer, receipt: undefined },
])("matches the saved receipt after a $name", async ({ nextId, text, receipt, lifecycle }) => {
  const gateway = await stream();
  try {
    gateway.handler.retireTranscript(event);
    await gateway.emit(runId, "assistant", { itemId: nextId, text }, { seq: 2 });
    await gateway.emit(
      runId,
      "lifecycle",
      { phase: "end", assistantTranscriptIdempotencyKey: lifecycle },
      { seq: 3 },
    );
    const final = gateway.chat().at(-1)?.[1];
    expect(final.state).toBe("final");
    expect(final.message.openclawDisplayContent ?? final.message.content).toEqual([
      { type: "text", text },
    ]);
    if (receipt) {
      expect(final.message).toHaveProperty("__openclaw.idempotencyKey", receipt);
    } else {
      expect(final.message).not.toHaveProperty("__openclaw.idempotencyKey");
    }
    if (receipt === saved.idempotencyKey) {
      expect(gateway.deltas()).toEqual([answer]);
    }
  } finally {
    await gateway.handler.dispose();
  }
});

it.each([
  { reason: "different text", message: { content: [{ type: "text", text: "Other." }] } },
  { reason: "partial text", message: { content: [{ type: "text", text: "The train" }] } },
  { reason: "hidden answer", message: { display: false } },
  { reason: "hidden display", message: { openclawDisplayContent: [] } },
  { reason: "hidden inline text", message: { text: answer, openclawDisplayContent: [] } },
  {
    reason: "different display text",
    message: { text: answer, openclawDisplayContent: [{ type: "text", text: "Other." }] },
  },
  { reason: "commentary", message: { phase: "commentary" } },
  { reason: "unfinished turn", message: { endTurn: false } },
  { reason: "tool call", message: { content: [...content, { type: "toolCall", id: "lookup" }] } },
])("still retires $reason", async ({ message }) => {
  const gateway = await stream();
  try {
    gateway.handler.retireTranscript({ ...event, message: { ...saved, ...message } });
    await gateway.end(runId);
    expect(gateway.deltas()).toEqual([answer, ""]);
    expect(gateway.chat().at(-1)?.[1]).toMatchObject({
      state: "final",
      message: { openclawDisplayContent: [] },
    });
  } finally {
    await gateway.handler.dispose();
  }
});

it.each([
  { reason: "silent", data: { terminalReply: { disposition: "silent" } } },
  { reason: "yielded", data: { yielded: true, livenessState: "paused", stopReason: "end_turn" } },
  { reason: "different receipt", data: { assistantTranscriptIdempotencyKey: "other" } },
])("clears a saved answer for a $reason terminal", async ({ data, reason }) => {
  const gateway = await stream();
  try {
    gateway.handler.retireTranscript(event);
    await gateway.emit(runId, "lifecycle", { ...end, ...data }, { seq: 2 });
    expect(gateway.deltas()).toEqual([answer, ""]);
    const final = gateway.chat().at(-1)?.[1];
    if (reason === "silent") {
      expect(final.message).toBeUndefined();
    } else {
      expect(final.message.openclawDisplayContent).toEqual([]);
    }
  } finally {
    await gateway.handler.dispose();
  }
});

it("keeps the live text if publication fails", async () => {
  const gateway = await stream();
  try {
    const publication = Promise.resolve(false);
    gateway.handler.retireTranscript(event, publication);
    await publication;
    await gateway.end(runId);
    const final = gateway.chat().at(-1)?.[1];
    expect(final.message.openclawDisplayContent ?? final.message.content).toEqual(content);
  } finally {
    await gateway.handler.dispose();
  }
});

it("does not promote a matching truncated suffix to a complete answer", async () => {
  const gateway = await stream("a".repeat(MAX_LIVE_CHAT_BUFFER_CHARS + 1));
  try {
    const text = gateway.deltas()[0];
    expect(text).toHaveLength(MAX_LIVE_CHAT_BUFFER_CHARS);
    gateway.handler.retireTranscript({
      ...event,
      message: { ...saved, content: [{ type: "text", text }] },
    });
    await gateway.end(runId);
    expect(gateway.chat().at(-1)?.[1]).toMatchObject({
      state: "final",
      message: { openclawDisplayContent: [] },
    });
  } finally {
    await gateway.handler.dispose();
  }
});

it("does not restore the saved answer over the next occurrence", async () => {
  const gateway = await stream();
  try {
    gateway.handler.retireTranscript(event);
    await gateway.emit(runId, "assistant", { itemId: "next", text: "Second answer." }, { seq: 2 });
    await gateway.end(runId, 3);
    expect(gateway.chat().at(-1)?.[1]).toMatchObject({
      state: "final",
      message: { openclawDisplayContent: [{ type: "text", text: "Second answer." }] },
    });
  } finally {
    await gateway.handler.dispose();
  }
});

it.each([true, false])(
  "does not promote pre-tool text (tool starts before save: %s)",
  async (toolFirst) => {
    const gateway = await stream();
    try {
      if (!toolFirst) {
        gateway.handler.retireTranscript(event);
      }
      await gateway.emit(
        runId,
        "tool",
        { phase: "start", name: "read", toolCallId: "next" },
        { seq: 2 },
      );
      if (toolFirst) {
        gateway.handler.retireTranscript(event);
      }
      expect(gateway.deltas()).toEqual([answer, ""]);
      await gateway.end(runId, 3);
      const final = gateway.chat().at(-1)?.[1];
      expect(final.message.openclawDisplayContent).toEqual([]);
      expect(final.message).not.toHaveProperty("__openclaw.idempotencyKey");
    } finally {
      await gateway.handler.dispose();
    }
  },
);

it.each([true, false])(
  "keeps text from a committed source when publication finishes first: %s",
  async (first) => {
    const gateway = createAgentEventTestHarness();
    gateway.register(runId, sessionKey, runId);
    const source = { itemId, committedMessageSeq: 1 };
    const message = { ...saved };
    bindAgentAssistantSource(message, source);
    const publication = Promise.withResolvers<boolean>();
    try {
      await gateway.handler({
        runId,
        seq: 1,
        ts: 1,
        stream: "assistant",
        data: { itemId, text: answer },
        assistantSource: source,
      });
      gateway.handler.retireTranscript({ sessionKey, message }, publication.promise);
      if (first) {
        publication.resolve(true);
        await publication.promise;
      }
      await gateway.emit(runId, "lifecycle", end, { seq: 2 });
      if (!first) {
        publication.resolve(true);
        await publication.promise;
      }
      const final = gateway.chat().at(-1)?.[1];
      expect(final.state).toBe("final");
      expect(final.message.openclawDisplayContent ?? final.message.content).toEqual(content);
      expect(final.message).toHaveProperty("__openclaw.idempotencyKey", saved.idempotencyKey);
    } finally {
      publication.resolve(true);
      await gateway.handler.dispose();
    }
  },
);

it.each([
  [true, undefined],
  [false, undefined],
  [true, saved.idempotencyKey],
  [false, "partial"],
] as const)(
  "keeps the correction when its save fails (original saved first: %s, lifecycle key: %s)",
  async (first, key) => {
    const gateway = await stream();
    const original = Promise.withResolvers<boolean>();
    const correction = Promise.withResolvers<boolean>();
    const text = "The train departs at one.";
    try {
      gateway.handler.retireTranscript(event, original.promise);
      await gateway.emit(runId, "assistant", { itemId, text }, { seq: 2 });
      gateway.handler.retireTranscript(
        {
          ...event,
          message: {
            ...saved,
            content: [{ type: "text", text: "The train" }],
            idempotencyKey: "partial",
          },
        },
        correction.promise,
      );
      if (first) {
        original.resolve(true);
        await original.promise;
      }
      correction.resolve(false);
      await correction.promise;
      if (!first) {
        original.resolve(true);
        await original.promise;
      }
      await gateway.emit(
        runId,
        "lifecycle",
        { phase: "end", assistantTranscriptIdempotencyKey: key },
        { seq: 3 },
      );
      const final = gateway.chat().at(-1)?.[1];
      expect(final.message.openclawDisplayContent ?? final.message.content).toEqual([
        { type: "text", text },
      ]);
      expect(final.message).not.toHaveProperty("__openclaw.idempotencyKey");
    } finally {
      original.resolve(true);
      correction.resolve(false);
      await gateway.handler.dispose();
    }
  },
);

it.each([
  "before tool",
  "after tool",
  "after correction",
  "after replacement",
  "commentary",
  "source commentary",
])("does not retire a post-tool answer when the old receipt arrives %s", async (order) => {
  const gateway = await stream();
  const publication = Promise.withResolvers<boolean>();
  const prior = order.endsWith("commentary") ? { ...saved, phase: "commentary" } : saved;
  if (order === "source commentary") {
    bindAgentAssistantSource(prior, { itemId, committedMessageSeq: 1 });
  }
  const save = () =>
    gateway.handler.retireTranscript({ ...event, message: prior }, publication.promise);
  const text = "The train departs at one.";
  try {
    if (order === "before tool") {
      save();
    }
    await gateway.emit(
      runId,
      "tool",
      { phase: "start", name: "read", toolCallId: "next" },
      { seq: 2 },
    );
    if (order === "after tool") {
      save();
    }
    await gateway.emit(
      runId,
      "assistant",
      { itemId: order === "after replacement" ? "other" : itemId, text },
      { seq: 3 },
    );
    if (order !== "before tool" && order !== "after tool") {
      save();
    }
    publication.resolve(true);
    await publication.promise;
    await gateway.emit(runId, "lifecycle", end, { seq: 4 });
    const final = gateway.chat().at(-1)?.[1];
    expect(final.message.openclawDisplayContent ?? final.message.content).toEqual([
      { type: "text", text },
    ]);
    expect(final.message).not.toHaveProperty("__openclaw.idempotencyKey");
  } finally {
    publication.resolve(true);
    await gateway.handler.dispose();
  }
});

it.each([true, false])(
  "keeps a saved reply when either publication succeeds (failed first: %s)",
  async (failedFirst) => {
    const gateway = await stream();
    const first = Promise.withResolvers<boolean>();
    const second = Promise.withResolvers<boolean>();
    try {
      gateway.handler.retireTranscript(event, first.promise);
      gateway.handler.retireTranscript(event, second.promise);
      first.resolve(!failedFirst);
      await first.promise;
      second.resolve(failedFirst);
      await second.promise;
      await gateway.emit(runId, "lifecycle", end, { seq: 2 });
      const final = gateway.chat().at(-1)?.[1];
      expect(final.message.openclawDisplayContent ?? final.message.content).toEqual(content);
      expect(final.message).toHaveProperty("__openclaw.idempotencyKey", saved.idempotencyKey);
    } finally {
      first.resolve(true);
      second.resolve(true);
      await gateway.handler.dispose();
    }
  },
);

it("preserves the saved reply key when the lifecycle omits it", async () => {
  const gateway = await stream();
  try {
    gateway.handler.retireTranscript(event);
    await gateway.end(runId);
    expect(gateway.chat().at(-1)?.[1]).toMatchObject({
      state: "final",
      message: { content, __openclaw: { runId, idempotencyKey: saved.idempotencyKey } },
    });
  } finally {
    await gateway.handler.dispose();
  }
});

it.each([
  [true, false],
  [false, false],
  [true, true],
  [false, true],
])(
  "retains both visible paragraphs when only the answer was saved (published first: %s, earlier publication fails: %s)",
  async (first, failedIntro) => {
    const gateway = createAgentEventTestHarness();
    const publication = Promise.withResolvers<boolean>();
    const earlier = Promise.withResolvers<boolean>();
    const intro = "Travel update.";
    gateway.register(runId, sessionKey, runId);
    try {
      await gateway.emit(runId, "assistant", { itemId: "intro", text: intro });
      await gateway.emit(runId, "assistant", { itemId, text: answer }, { seq: 2 });
      gateway.chatRunState.flushPendingText(runId);
      const before = gateway.deltas();
      expect(before.join("")).toContain(intro);
      expect(before.join("")).toContain(answer);
      if (failedIntro) {
        gateway.handler.retireTranscript(
          {
            ...event,
            assistantItemIds: ["intro"],
            message: {
              ...saved,
              phase: "commentary",
              content: [{ type: "text", text: intro }],
              idempotencyKey: "intro-key",
            },
          },
          earlier.promise,
        );
      }
      gateway.handler.retireTranscript(event, publication.promise);
      earlier.resolve(false);
      await earlier.promise;
      if (first) {
        publication.resolve(true);
        await publication.promise;
      }
      await gateway.emit(runId, "lifecycle", end, { seq: 3 });
      if (!first) {
        publication.resolve(true);
        await publication.promise;
      }
      expect(gateway.deltas()).toEqual(before);
      const final = gateway.chat().at(-1)?.[1];
      expect(final.state).toBe("final");
      const displayed = final.message.openclawDisplayContent ?? final.message.content;
      expect(displayed).toEqual([{ type: "text", text: intro + "\n\n" + answer }]);
    } finally {
      earlier.resolve(false);
      publication.resolve(true);
      await gateway.handler.dispose();
    }
  },
);

it.each([true, false])(
  "delivers deferred text on failure and retires it on retry (failed first: %s)",
  async (failedFirst) => {
    const gateway = createAgentEventTestHarness();
    gateway.register(runId, sessionKey, runId);
    const source = { itemId, committedMessageSeq: 1 };
    const message = { ...saved };
    bindAgentAssistantSource(message, source);
    const first = Promise.withResolvers<boolean>();
    try {
      gateway.handler.retireTranscript({ sessionKey, message }, first.promise);
      if (failedFirst) {
        first.resolve(false);
        await first.promise;
      }
      await gateway.handler({
        runId,
        seq: 1,
        ts: 1,
        stream: "assistant",
        data: { itemId, text: answer },
        assistantSource: source,
      });
      if (!failedFirst) {
        expect(gateway.deltas()).toEqual([]);
        first.resolve(false);
        await first.promise;
      }
      expect(gateway.deltas()).toEqual([answer]);
      expect(gateway.inFlight(runId).text).toBe(answer);
      expect(
        gateway.chatRunState.runs.get(runId)?.liveTextEpoch?.transcriptHandoff,
      ).toBeUndefined();
      const retry = Promise.resolve(true);
      gateway.handler.retireTranscript({ sessionKey, message }, retry);
      await retry;
      expect(gateway.inFlight(runId).text).toBe("");
      expect(gateway.deltas()).toEqual([answer, ""]);
      await gateway.end(runId);
      const final = gateway.chat().at(-1)?.[1];
      expect(final.message.openclawDisplayContent ?? final.message.content).toEqual(content);
      expect(final.message).toHaveProperty("__openclaw.idempotencyKey", saved.idempotencyKey);
    } finally {
      first.resolve(false);
      await gateway.handler.dispose();
    }
  },
);

it("keeps the lifecycle key on a whole saved reply for a legacy connection", async () => {
  const legacy = createBroadcastPeer("legacy", true);
  const gateway = createAgentEventTestHarness();
  gateway.register(runId, sessionKey, runId);
  gateway.broadcast.mockImplementation(broadcastFor([legacy]).broadcast);
  try {
    await gateway.emit(runId, "assistant", { itemId, text: answer });
    gateway.handler.retireTranscript(event, Promise.resolve(true));
    await gateway.emit(runId, "lifecycle", end, { seq: 2 });
    const final = legacy.frames.at(-1)?.payload;
    expect(final).toMatchObject({
      state: "final",
      message: { content, __openclaw: { runId, idempotencyKey: saved.idempotencyKey } },
    });
    expect(final).not.toHaveProperty("message.__openclaw.receiptStart");
  } finally {
    await gateway.handler.dispose();
  }
});

it.each(["keyed", "unkeyed", "silent"] as const)(
  "keeps a partial receipt off a legacy connection sharing the same final (%s)",
  async (kind) => {
    const current = createBroadcastPeer("current", true, {
      caps: [GATEWAY_CLIENT_CAPS.CHAT_RECEIPT_BOUNDARY],
    });
    const legacy = createBroadcastPeer("legacy", true);
    const unused = (): never => {
      throw new Error("Chat finals do not project session rows");
    };
    const wire = broadcastFor([current, legacy], {
      prepareSessionEventProjection: (name, payload, scope) =>
        scope.prepareSessionProjection?.(name, payload, scope, {
          isCurrentProjection: unused,
          resolveAgentScope: unused,
          forgetAncestors: unused,
          references: unused,
          createRunProjector: unused,
        }),
    });
    const gateway = createAgentEventTestHarness();
    gateway.register(runId, sessionKey, runId);
    gateway.broadcast.mockImplementation(wire.broadcast);
    const intro = "Travel update.";
    try {
      await gateway.emit(runId, "assistant", { itemId: "intro", text: intro });
      await gateway.emit(runId, "assistant", { itemId, text: answer }, { seq: 2 });
      gateway.handler.retireTranscript(event, Promise.resolve(true));
      const terminal =
        kind === "silent"
          ? { ...end, terminalReply: { disposition: "silent" } }
          : kind === "keyed"
            ? end
            : { phase: "end" };
      await gateway.emit(runId, "lifecycle", terminal, { seq: 3 });
      const combined = [{ type: "text", text: intro + "\n\n" + answer }];
      const modern = current.frames.at(-1)?.payload;
      const fallback = legacy.frames.at(-1)?.payload;
      expect(current.frames.map((frame) => frame.seq)).toEqual(
        legacy.frames.map((frame) => frame.seq),
      );
      if (kind === "silent") {
        for (const frame of [modern, fallback]) {
          expect(frame).toMatchObject({ state: "final" });
          expect(frame).not.toHaveProperty("message");
        }
        expect(gateway.nodeChat().at(-1)?.[2]).toMatchObject({
          state: "final",
          message: undefined,
        });
        return;
      }
      expect(modern).toMatchObject({
        state: "final",
        message: {
          content: combined,
          __openclaw: {
            runId,
            idempotencyKey: saved.idempotencyKey,
            receiptStart: intro.length + 2,
          },
        },
      });
      expect(fallback).toMatchObject({
        state: "final",
        message: { content: combined, openclawDisplayContent: [{ type: "text", text: intro }] },
      });
      expect(fallback).not.toHaveProperty("message.__openclaw.idempotencyKey");
    } finally {
      await gateway.handler.dispose();
    }
  },
);

const image = { type: "image", url: "https://example.test/chart.png" };
it("measures the receipt in displayed UTF-16 text after retirement and directive removal", async () => {
  const gateway = createAgentEventTestHarness();
  gateway.register(runId, sessionKey, runId);
  try {
    await gateway.emit(runId, "assistant", { itemId: "prior", text: "Earlier." });
    gateway.handler.retireTranscript({
      ...event,
      assistantItemIds: ["prior"],
      message: {
        ...saved,
        idempotencyKey: "earlier",
        content: [{ type: "text", text: "Earlier." }],
      },
    });
    await gateway.emit(
      runId,
      "assistant",
      { itemId: "intro", text: "[[reply_to_current]]Trip 🚆" },
      { seq: 2 },
    );
    await gateway.emit(runId, "assistant", { itemId, text: answer }, { seq: 3 });
    gateway.handler.retireTranscript(event);
    await gateway.end(runId, 4);
    const prefix = "Trip 🚆\n\n";
    expect(gateway.chat().at(-1)?.[1]).toMatchObject({
      state: "final",
      message: {
        content: [{ type: "text", text: "Earlier.\n\n" + prefix + answer }],
        openclawDisplayContent: [{ type: "text", text: prefix + answer }],
        __openclaw: { runId, idempotencyKey: saved.idempotencyKey, receiptStart: prefix.length },
      },
    });
  } finally {
    await gateway.handler.dispose();
  }
});
it.each([
  { name: "image", fields: { content: [...content, image] } },
  { name: "display image", fields: { openclawDisplayContent: [...content, image] } },
  { name: "media fact", fields: { __openclaw: { runId, media: [image] } } },
])("preserves history recovery for a saved $name beside the caption", async ({ fields }) => {
  const gateway = await stream();
  try {
    gateway.handler.retireTranscript({ ...event, message: { ...saved, ...fields } });
    await gateway.emit(runId, "lifecycle", end, { seq: 2 });
    expect(gateway.chat().at(-1)?.[1]).toMatchObject({
      state: "final",
      message: { openclawDisplayContent: [] },
    });
  } finally {
    await gateway.handler.dispose();
  }
});
