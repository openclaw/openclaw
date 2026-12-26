import { expect, it } from "vitest";
import {
  bindAgentAssistantSource,
  type AgentAssistantSourceReceipt,
} from "../infra/agent-events.js";
import { createAgentEventTestHarness } from "./server-chat.agent-events.test-harness.js";

const runId = "reply";
const sessionKey = "main";
const itemId = "answer";
const answer = "The train departs at noon.";
const saved = {
  role: "assistant",
  content: [{ type: "text", text: answer }],
  stopReason: "stop",
  idempotencyKey: "saved-answer",
  __openclaw: { runId },
};

it.each([
  { reuse: false, hidden: false },
  { reuse: false, hidden: true },
  { reuse: true, hidden: false },
  { reuse: true, hidden: true },
])(
  "retires the current transformed source (reused: $reuse, hidden: $hidden)",
  async ({ reuse, hidden }) => {
    const gateway = createAgentEventTestHarness();
    gateway.register(runId, sessionKey, runId);
    const previous: AgentAssistantSourceReceipt = { itemId };
    const current: AgentAssistantSourceReceipt = reuse ? previous : { itemId };
    try {
      await gateway.handler({
        runId,
        seq: 1,
        ts: 1,
        stream: "assistant",
        data: { itemId, text: answer },
        assistantSource: previous,
      });
      Object.assign(previous, { committedMessageId: "previous-row", committedMessageSeq: 1 });
      const prior = { ...saved };
      bindAgentAssistantSource(prior, previous);
      gateway.handler.retireTranscript({
        sessionKey,
        message: prior,
        messageId: "previous-row",
        messageSeq: 1,
      });
      await gateway.emit(
        runId,
        "tool",
        { phase: "start", name: "read", toolCallId: "next" },
        { seq: 2 },
      );
      await gateway.handler({
        runId,
        seq: 3,
        ts: 3,
        stream: "assistant",
        data: { itemId, text: "Corrected wording." },
        assistantSource: current,
      });
      Object.assign(current, { committedMessageId: "current-row", committedMessageSeq: 3 });
      const message = {
        ...saved,
        idempotencyKey: "current-key",
        display: !hidden,
        content: [{ type: "text", text: "Persisted wording." }],
      };
      bindAgentAssistantSource(message, current);
      gateway.handler.retireTranscript({
        sessionKey,
        message,
        messageId: "current-row",
        messageSeq: 3,
      });
      await gateway.emit(
        runId,
        "lifecycle",
        { phase: "end", assistantTranscriptIdempotencyKey: "current-key" },
        { seq: 4 },
      );
      const final = gateway.chat().at(-1)?.[1];
      expect(final.state).toBe("final");
      expect(final.message.openclawDisplayContent).toEqual([]);
      expect(final.message).toHaveProperty("__openclaw.idempotencyKey", "current-key");
    } finally {
      await gateway.handler.dispose();
    }
  },
);

it.each(["Correction.", "Updated again.", answer])(
  "keeps the latest snapshot when its source still identifies the old commit: %s",
  async (text) => {
    const gateway = createAgentEventTestHarness();
    gateway.register(runId, sessionKey, runId);
    const source: AgentAssistantSourceReceipt = { itemId };
    const publication = Promise.withResolvers<boolean>();
    const send = (seq: number, snapshot: string) =>
      gateway.handler({
        runId,
        seq,
        ts: seq,
        stream: "assistant",
        data: { itemId, text: snapshot },
        assistantSource: source,
      });
    try {
      await send(1, answer);
      Object.assign(source, { committedMessageId: "previous-row", committedMessageSeq: 1 });
      const message = { ...saved };
      bindAgentAssistantSource(message, source);
      const event = { sessionKey, message, messageId: "previous-row", messageSeq: 1 };
      gateway.handler.retireTranscript(event, publication.promise);
      await gateway.emit(
        runId,
        "tool",
        { phase: "start", name: "read", toolCallId: "next" },
        { seq: 2 },
      );
      await send(3, "Correction.");
      await send(4, text);
      gateway.handler.retireTranscript(event, publication.promise);
      await gateway.emit(
        runId,
        "lifecycle",
        { phase: "end", assistantTranscriptIdempotencyKey: saved.idempotencyKey },
        { seq: 5 },
      );
      expect(gateway.chat().at(-1)?.[1].state).not.toBe("final");
      publication.resolve(true);
      await publication.promise;
      const final = gateway.chat().at(-1)?.[1];
      expect(final.state).toBe("final");
      expect(final.message.openclawDisplayContent ?? final.message.content).toEqual([
        { type: "text", text },
      ]);
      expect(final.message).not.toHaveProperty("__openclaw.idempotencyKey");
    } finally {
      publication.resolve(true);
      await gateway.handler.dispose();
    }
  },
);

const correction = "The train departs at one.";
const currentRow = { committedMessageId: "current-row", committedMessageSeq: 3 };
const previousRow = { committedMessageId: "previous-row", committedMessageSeq: 1 };

const compactedAnchor = {
  agentId: "main",
  sessionId: "session",
  sessionKey,
  storePath: "sessions.db",
  generation: "generation",
  entryId: "current-row",
  rawSeq: 4,
  effectiveParentId: "compaction",
  activeMessagePosition: 2,
  displaySeq: 4,
};

function receiptRun() {
  const gateway = createAgentEventTestHarness();
  gateway.register(runId, sessionKey, runId);
  let seq = 0;
  return {
    send(source: AgentAssistantSourceReceipt, text: string) {
      return gateway.handler({
        runId,
        seq: ++seq,
        ts: seq,
        stream: "assistant",
        data: { itemId, text },
        assistantSource: source,
      });
    },
    async publish(
      source: AgentAssistantSourceReceipt,
      text: string,
      key: string,
      display = true,
      anchor?: typeof compactedAnchor,
    ) {
      const message = { ...saved, content: [{ type: "text", text }], idempotencyKey: key, display };
      bindAgentAssistantSource(message, source);
      const publication = Promise.resolve(true);
      gateway.handler.retireTranscript(
        {
          sessionKey,
          message,
          messageId: source.committedMessageId,
          anchor,
          messageSeq: anchor?.displaySeq ?? source.committedMessageSeq ?? undefined,
        },
        publication,
      );
      await publication;
    },
    tool() {
      return gateway.emit(
        runId,
        "tool",
        { phase: "start", name: "read", toolCallId: "next" },
        { seq: ++seq },
      );
    },
    async finish(assistantTranscriptIdempotencyKey?: string) {
      await gateway.emit(
        runId,
        "lifecycle",
        { phase: "end", assistantTranscriptIdempotencyKey },
        { seq: ++seq },
      );
      const final = gateway.chat().at(-1)?.[1];
      expect(final.state).toBe("final");
      return final.message;
    },
    dispose: () => gateway.handler.dispose(),
  };
}

it("keeps a fresh correction when the original's first receipt arrives late", async () => {
  const run = receiptRun();
  const previous = { itemId };
  try {
    await run.send(previous, answer);
    await run.send({ itemId }, correction);
    await run.publish(Object.assign(previous, previousRow), answer, saved.idempotencyKey);
    const final = await run.finish(saved.idempotencyKey);
    expect(final.openclawDisplayContent ?? final.content).toEqual([
      { type: "text", text: correction },
    ]);
    expect(final).not.toHaveProperty("__openclaw.idempotencyKey");
  } finally {
    await run.dispose();
  }
});

it.each([
  { name: "transformed", text: "Persisted wording.", display: true },
  { name: "hidden", text: correction, display: false },
  {
    name: "transformed after compaction",
    text: "Stored wording.",
    display: true,
    anchor: compactedAnchor,
  },
])(
  "retires a $name correction committed before its assistant event",
  async ({ text, display, anchor }) => {
    const run = receiptRun();
    const previous = { itemId };
    const current = { itemId, ...currentRow };
    try {
      await run.send(previous, answer);
      await run.publish(Object.assign(previous, previousRow), answer, saved.idempotencyKey);
      await run.tool();
      await run.send(current, correction);
      await run.publish(current, text, "current-key", display, anchor);
      const final = await run.finish("current-key");
      expect(final.openclawDisplayContent).toEqual([]);
      expect(final).toHaveProperty("__openclaw.idempotencyKey", "current-key");
    } finally {
      await run.dispose();
    }
  },
);

it.each([true, false])(
  "resolves identical post-tool wording by source (replay: %s)",
  async (replay) => {
    const run = receiptRun();
    const previous = { itemId };
    try {
      await run.send(previous, answer);
      await run.publish(Object.assign(previous, previousRow), answer, saved.idempotencyKey);
      await run.tool();
      const current = replay ? previous : { itemId };
      await run.send(current, answer);
      if (replay) {
        await run.publish(previous, answer, saved.idempotencyKey);
        const final = await run.finish(saved.idempotencyKey);
        expect(final.openclawDisplayContent).toEqual([]);
        expect(final).not.toHaveProperty("__openclaw.idempotencyKey");
      } else {
        await run.publish(Object.assign(current, currentRow), answer, "current-key");
        const final = await run.finish();
        expect(final.openclawDisplayContent ?? final.content).toEqual(saved.content);
        expect(final).toHaveProperty("__openclaw.idempotencyKey", "current-key");
      }
    } finally {
      await run.dispose();
    }
  },
);

it.each([
  { name: "matching", stored: answer, display: true, expected: saved.content },
  { name: "transformed", stored: correction, display: true, expected: [] },
  { name: "hidden", stored: answer, display: false, expected: [] },
])(
  "reconciles a $name receipt notified before deferred text",
  async ({ stored, display, expected }) => {
    const run = receiptRun();
    const source = { ...currentRow };
    try {
      await run.publish(source, stored, "current-key", display);
      await run.send(source, answer);
      const final = await run.finish();
      expect(final.openclawDisplayContent ?? final.content).toEqual(expected);
      if (display && stored === answer) {
        expect(final).toHaveProperty("__openclaw.idempotencyKey", "current-key");
      }
    } finally {
      await run.dispose();
    }
  },
);

it.each(["Done.", "Stored wording."])(
  "retires post-tool CLI text for a key-only final row: %s",
  async (stored) => {
    const gateway = createAgentEventTestHarness();
    gateway.register(runId, sessionKey, runId);
    const key = "cli-assistant:reply";
    const source = { itemId: key };
    const send = (seq: number, text: string) =>
      gateway.handler({
        runId,
        seq,
        ts: seq,
        stream: "assistant",
        data: { itemId: key, text },
        assistantSource: source,
      });
    try {
      await send(1, "Checking.");
      await gateway.emit(
        runId,
        "tool",
        { phase: "start", name: "read", toolCallId: "next" },
        { seq: 2 },
      );
      await send(3, "Checking.\n\nDone.");
      const publication = Promise.resolve(true);
      gateway.handler.retireTranscript(
        {
          sessionKey,
          message: { ...saved, idempotencyKey: key, content: [{ type: "text", text: stored }] },
        },
        publication,
      );
      await publication;
      await gateway.emit(
        runId,
        "lifecycle",
        { phase: "end", assistantTranscriptIdempotencyKey: key },
        { seq: 4 },
      );
      const final = gateway.chat().at(-1)?.[1];
      expect(final.state).toBe("final");
      expect(final.message.openclawDisplayContent).toEqual([]);
      expect(final.message).toHaveProperty("__openclaw.idempotencyKey", key);
    } finally {
      await gateway.handler.dispose();
    }
  },
);

it.each([true, false])(
  "accepts a reused source restamped before delivery (hidden: %s)",
  async (hidden) => {
    const run = receiptRun();
    const source = { itemId };
    try {
      await run.send(source, answer);
      await run.publish(Object.assign(source, previousRow), answer, saved.idempotencyKey);
      await run.tool();
      Object.assign(source, currentRow);
      await run.send(source, correction);
      await run.publish(source, hidden ? correction : "Rewritten.", "current-key", !hidden);
      const final = await run.finish("current-key");
      expect(final.openclawDisplayContent).toEqual([]);
      expect(final).toHaveProperty("__openclaw.idempotencyKey", "current-key");
    } finally {
      await run.dispose();
    }
  },
);

it("keeps the saved reply when the lifecycle names an earlier occurrence published late", async () => {
  const run = receiptRun();
  const earlier = { itemId: "introduction" };
  const current = { itemId };
  try {
    await run.send(earlier, "Checking.");
    await run.send(current, answer);
    await run.publish(Object.assign(current, currentRow), answer, "current-key");
    await run.publish(Object.assign(earlier, previousRow), "Checking.", "earlier-key");
    const final = await run.finish("earlier-key");
    expect(final.openclawDisplayContent ?? final.content).toEqual(saved.content);
    expect(final).toHaveProperty("__openclaw.idempotencyKey", "current-key");
  } finally {
    await run.dispose();
  }
});
