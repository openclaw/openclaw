import { expect, it } from "vitest";
import { assertColdRecallOutcome } from "../../scripts/e2e/lib/openai-chat-tools/cold-recall-outcome.mjs";

const runId = "recall-run";
const sessionId = "recall-session";
const nonce = "private-test-nonce";
const ack = "private-seeded-acknowledgment";
const prompt = "private-recall-prompt";
const stored = (seq: number, id: string, message: object) => ({
  seq,
  created_at: seq,
  event_json: JSON.stringify({ type: "message", id, message }),
});
const receipt = (text: string, id: string, owner?: string) => ({
  role: "assistant",
  content: [{ type: "text", text }],
  __openclaw: { id, runId: owner },
});
const seed = receipt(ack, "seed");
const rows = [stored(1, "seed-user", { role: "user", content: nonce }), stored(2, "seed", seed)];
const fixture = { nonce, rows, sessionId };
const ownInput = stored(3, "own-input", { role: "user", content: prompt });
const runFinal = (text: string) => receipt(text, "live-final", runId);
const completion = { runId };

type RecallOutcomeFixture = {
  fixture: typeof fixture;
  runId: string;
  completed: {
    runId: string;
    terminalReceipt?: {
      runId: string;
      sessionId: string;
      assistantTranscriptIdempotencyKey: string;
    };
    terminalReply?: { disposition: string; text: string };
  };
  beforeHistory: typeof rows;
  history: { sessionId: string; messages: ReturnType<typeof receipt>[] };
  afterHistory: typeof rows;
};

function failure(input: RecallOutcomeFixture, assertion: string) {
  try {
    assertColdRecallOutcome(input);
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    expect(error.message).toContain(assertion + ": {");
    for (const secret of [nonce, ack, prompt, "private-provider-payload"]) {
      expect(String(error.stack)).not.toContain(secret);
    }
    return JSON.parse(error.message.slice(error.message.indexOf("{")));
  }
  throw new Error("Expected cold recall to fail");
}

it("reports a seeded history selection with no run-owned final before or after history", () => {
  const tail = [
    ...rows,
    ownInput,
    stored(4, "other-final", receipt(ack, "other-final", "other-run")),
  ];
  const result = failure(
    {
      fixture,
      runId,
      completed: completion,
      beforeHistory: tail,
      history: { sessionId, messages: [seed] },
      afterHistory: tail,
    },
    "The model must recall the code from cold history",
  );
  expect(result).toMatchObject({
    atWaitReturn: { matchesRun: true, receipt: "absent" },
    beforeHistory: { lastRunOwnedFinal: null, lastAssistantFinal: { ownedByRun: false } },
    history: { selectedSeed: true, selectedText: "seeded-ack" },
    afterHistory: { lastRunOwnedFinal: null },
  });
});

it("distinguishes a fresh run-owned echo from the seeded history row", () => {
  const final = runFinal(ack);
  const tail = [...rows, ownInput, stored(4, "live-final", final)];
  const result = failure(
    {
      fixture,
      runId,
      completed: {
        ...completion,
        terminalReceipt: {
          runId,
          sessionId,
          assistantTranscriptIdempotencyKey: "owned-occurrence",
        },
        terminalReply: { disposition: "visible", text: "private-provider-payload" },
      },
      beforeHistory: tail,
      history: { sessionId, messages: [seed, final] },
      afterHistory: tail,
    },
    "The model must recall the code from cold history",
  );
  expect(result).toMatchObject({
    atWaitReturn: { receipt: "matching", hasAssistantAppendKey: true, visibleReply: "other" },
    beforeHistory: { lastRunOwnedFinal: { seq: 4, selectedByHistory: true, text: "seeded-ack" } },
    history: { selectedSeed: false, selectedRun: true, selectedText: "seeded-ack" },
  });
});

it("reports a nonce final already durable before history selected the seeded row", () => {
  const tail = [...rows, ownInput, stored(4, "live-final", runFinal(nonce))];
  const result = failure(
    {
      fixture,
      runId,
      completed: completion,
      beforeHistory: tail,
      history: { sessionId, messages: [seed] },
      afterHistory: tail,
    },
    "The model must recall the code from cold history",
  );
  expect(result).toMatchObject({
    beforeHistory: { lastRunOwnedFinal: { seq: 4, selectedByHistory: false, text: "nonce" } },
    history: { selectedSeed: true, selectedText: "seeded-ack" },
    afterHistory: { lastRunOwnedFinal: { seq: 4, text: "nonce" } },
  });
});

it("shows a late nonce final without treating a tool preamble as the durable final or passing stale history", () => {
  const tool = { ...runFinal(ack), stopReason: "toolUse" };
  const before = [...rows, ownInput, stored(4, "tool", tool)];
  const after = [...before, stored(5, "live-final", runFinal(nonce))];
  const result = failure(
    {
      fixture,
      runId,
      completed: completion,
      beforeHistory: before,
      history: { sessionId, messages: [seed] },
      afterHistory: after,
    },
    "The model must recall the code from cold history",
  );
  expect(result).toMatchObject({
    beforeHistory: { assistantFinalCount: 0, lastRunOwnedFinal: null },
    history: { selectedSeed: true },
    afterHistory: { lastRunOwnedFinal: { seq: 5, selectedByHistory: false, text: "nonce" } },
  });
});

it("still requires an unchanged restored prefix, an append, the matching wait, and the exact nonce", () => {
  const final = runFinal(nonce);
  const tail = [...rows, ownInput, stored(4, "live-final", final)];
  const input = {
    fixture,
    runId,
    completed: completion,
    beforeHistory: tail,
    history: { sessionId, messages: [seed, final] },
    afterHistory: tail,
  };
  expect(() => assertColdRecallOutcome(input)).not.toThrow();
  failure(
    { ...input, afterHistory: rows },
    "The completed turn must append to the restored transcript",
  );
  failure(
    { ...input, afterHistory: tail.slice(1) },
    "The restored transcript prefix must be unchanged",
  );
  failure({ ...input, completed: { runId: "other-run" } }, "agent.wait must report the recall run");
});
