import { setImmediate as nextEventLoopTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { publicDelegation } from "./realtime-quicksilver-events.test-support.js";
import { OpenAIQuicksilverTranscript } from "./realtime-quicksilver-transcript.js";
import {
  createDelegationHarness as buildDelegationHarness,
  parseSent,
  publicTranscript,
  type ConsultRunner,
} from "./realtime-quicksilver.test-helpers.js";

const controllers: ReturnType<typeof buildDelegationHarness>["controller"][] = [];
function createDelegationHarness(
  options: Parameters<typeof buildDelegationHarness>[0] = {},
  responseText = "Done",
) {
  const runAgentConsult = vi.fn<ConsultRunner>(async () => ({
    text: responseText,
    runId: "forecast-consult-run",
    messageId: "forecast-answer",
  }));
  const onTranscript = vi.fn(options.onTranscript);
  const harness = buildDelegationHarness({
    model: "gpt-live-1",
    ...options,
    runAgentConsult,
    onTranscript,
  });
  const frame = (event: unknown) =>
    harness.controller.handleFrame(Buffer.from(JSON.stringify(event)), false);
  controllers.push(harness.controller);
  return {
    ...harness,
    frame,
    runAgentConsult,
    onTranscript,
    finals: (role?: "user" | "assistant") =>
      onTranscript.mock.calls.filter((call) => call[2] && (!role || call[0] === role)),
    emitDelta: (text: string, role: "user" | "assistant" = "user") =>
      harness.controller.handleEvent({ kind: "transcript-delta", role, text }),
    emitNotice: (id: string) => harness.controller.handleEvent({ kind: "delegation", id }),
    transcript: (role: "input" | "output", delta: string, start_ms: number, end_ms: number) =>
      frame(publicTranscript(role === "input" ? "user" : "assistant", delta, start_ms, end_ms)),
    delegate: (id: string, offset_ms: number) => frame(publicDelegation(id, offset_ms)),
  };
}
afterEach(() => {
  for (const controller of controllers.splice(0)) {
    controller.stop(new Error("test complete"));
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each(["Sunny.", ""])(
  "keeps a repeat prompt separate after a public readback of %j",
  async (readback) => {
    const onDelegationConsultDelivery = vi.fn();
    const h = createDelegationHarness(
      { handleDelegationInput: () => "consult", onDelegationConsultDelivery },
      "The forecast is sunny.",
    );
    h.transcript("input", "Check the ", 0, 200);
    h.transcript("output", "I can help.", 100, 300);
    h.transcript("input", "forecast.", 200, 400);
    h.delegate("item_public", 500);
    await vi.waitFor(() =>
      expect(parseSent(h.socket)).toContainEqual({
        type: "session.commentary.append",
        delegation_id: "item_public",
        event_id: expect.any(String),
        content: "The forecast is sunny.",
      }),
    );
    expect(h.finals("user")).toEqual([["user", "Check the forecast.", true]]);
    expect(h.onTranscript).toHaveBeenCalledWith("assistant", "I can help.", true);
    const prompt = h.runAgentConsult.mock.calls[0]?.[0].prompt;
    expect(prompt).toContain("<input>Check the forecast.</input>");
    expect(prompt).toContain("assistant: I can help.");
    expect(parseSent(h.socket)).toContainEqual(
      expect.objectContaining({ type: "session.commentary.append", delegation_id: null }),
    );
    await nextEventLoopTurn();
    if (readback) {
      const command = parseSent(h.socket).find((event) => event.delegation_id === "item_public");
      h.frame({
        ...publicTranscript("assistant", readback, 600, 800),
        client_event_id: command?.event_id,
      });
    }
    vi.useFakeTimers();
    h.delegate("item_without_user", 800);
    expect(h.runAgentConsult).toHaveBeenCalledOnce();
    expect(parseSent(h.socket)).not.toContainEqual(
      expect.objectContaining({ delegation_id: "item_without_user" }),
    );
    await vi.advanceTimersByTimeAsync(15_000);
    expect(parseSent(h.socket)).toContainEqual({
      type: "session.commentary.append",
      delegation_id: "item_without_user",
      content: "Ask the user to repeat their request; no user transcript was received.",
    });
    h.transcript("output", "Could you repeat that?", 900, 1000);
    h.controller.flushTranscript();
    expect(h.finals("assistant")).toEqual([
      ["assistant", "I can help.", true],
      ...(readback ? [["assistant", readback, true]] : []),
      ["assistant", "Could you repeat that?", true],
    ]);
    if (readback) {
      expect(onDelegationConsultDelivery).toHaveBeenCalledExactlyOnceWith({
        delegationItemId: "item_public",
        runId: "forecast-consult-run",
        messageId: "forecast-answer",
      });
    } else {
      expect(onDelegationConsultDelivery).not.toHaveBeenCalled();
    }
  },
);

it("keeps late library words bound when a second answer is sent for the same request", async () => {
  const onDelegationConsultDelivery = vi.fn();
  const h = createDelegationHarness({ onDelegationConsultDelivery }, "Library hours");
  h.transcript("input", "Hours?", 0, 100);
  h.delegate("library", 100);
  await nextEventLoopTurn();
  const id = parseSent(h.socket)[0]?.event_id;
  expect(id).toEqual(expect.any(String));
  h.frame({ ...publicTranscript("assistant", "Open", 100, 200), client_event_id: id });
  expect(onDelegationConsultDelivery).toHaveBeenCalledOnce();
  expect(h.runAgentConsult.mock.calls[0]?.[0].requesterFinal?.append("Check back later.")).toBe(
    true,
  );
  h.transcript("output", " ", 200, 210);
  h.frame({ ...publicTranscript("assistant", "on Sundays.", 210, 300), client_event_id: id });
  expect(h.finals("assistant")).toEqual([]);
  h.transcript("output", "Check back later.", 300, 400);
  expect(h.finals("assistant")).toEqual([["assistant", "Open on Sundays.", true]]);
  h.transcript("input", "Holidays?", 400, 500);
  h.delegate("holidays", 500);
  expect(h.runAgentConsult.mock.calls[1]?.[0].prompt).toBe(
    "<realtime_delegation>\n  <input>Holidays?</input>\n  <transcript_delta>assistant: Check back later.\nuser: Holidays?</transcript_delta>\n</realtime_delegation>",
  );
});

it.each([false, true])(
  "settles the old readback at speech handoff and retains a queued retry (ack=%s)",
  (ack) => {
    const transcript = new OpenAIQuicksilverTranscript();
    const events: string[] = [];
    const target = {
      canAppend: () => true,
      onTranscript: (_role: string, text: string, final: boolean) => {
        if (final) {
          events.push(text);
        }
      },
    };
    const queue = (id: string) =>
      transcript.queuePublicReadback({
        eventIds: new Set([id]),
        deliver: () => events.push(id),
      });
    const output = (clientEventId: string, text: string) =>
      transcript.appendPublic(
        { kind: "transcript-delta", role: "assistant", clientEventId, text },
        target,
      );
    queue("original");
    output("original", "Open");
    queue("retry");
    output("retry", " ");
    output("original", " on Sundays.");
    expect(events).toEqual(["original"]);
    if (ack) {
      output("other", "One moment.");
    }
    output("retry", "Doors open.");
    const snapshot = transcript.consume();
    transcript.publish(snapshot.publication, target);
    expect(events).toEqual([
      "original",
      "Open on Sundays.",
      ...(ack ? ["One moment."] : []),
      "retry",
      "Doors open.",
    ]);
    expect(snapshot.context).toEqual(ack ? [{ role: "assistant", text: "One moment." }] : []);
  },
);

const multibyte = "é".repeat(4_000);
const forecastTail = "a".repeat(3_999) + "🌦follow-up";
it.each([
  { label: "multibyte", fragments: [multibyte, "é".repeat(100)], saved: "é".repeat(4_100) },
  { label: "exact-limit", fragments: [multibyte, multibyte], saved: "é".repeat(8_000) },
  {
    label: "overlong",
    fragments: [multibyte, forecastTail],
    saved: "é".repeat(256) + "\n…\n" + "é".repeat(3_731) + forecastTail,
  },
  {
    label: "repeated overflow splitting emoji at both edges",
    fragments: ["a".repeat(255) + "🌦" + "b".repeat(7_743), "c", "🌦" + "d".repeat(7_741)],
    saved: "a".repeat(255) + "\n…\n" + "d".repeat(7_741),
  },
])("keeps one bounded public readback final on hang-up ($label)", async ({ fragments, saved }) => {
  const onDelegationConsultDelivery = vi.fn();
  const h = createDelegationHarness({ onDelegationConsultDelivery });
  h.transcript("input", "Read the forecast.", 0, 100);
  h.delegate("weather", 100);
  await nextEventLoopTurn();
  for (const [index, fragment] of fragments.entries()) {
    h.transcript("output", fragment, 100 * (index + 1), 100 * (index + 2));
  }
  expect(onDelegationConsultDelivery).toHaveBeenCalledOnce();
  expect(
    h.onTranscript.mock.calls
      .filter(([role]) => role === "assistant")
      .map(([, text]) => text)
      .join(""),
  ).toBe(fragments.join(""));
  expect(h.finals("assistant")).toHaveLength(0);
  h.controller.flushTranscript();
  expect(h.finals("assistant")).toEqual([["assistant", saved, true]]);
});

it.each([true, false])(
  "waits for visible command words after leading whitespace (requested acknowledgment=%s)",
  async (requested) => {
    const onDelegationConsultDelivery = vi.fn();
    const h = createDelegationHarness({
      handleDelegationInput: requested ? () => "consult" : undefined,
      onDelegationConsultDelivery,
    });
    h.transcript("input", "Forecast?", 0, 100);
    h.delegate("weather", 100);
    await nextEventLoopTurn();
    const command = parseSent(h.socket).find((event) => event.delegation_id === "weather");
    expect(command?.event_id).toEqual(expect.any(String));
    const answer = (delta: string, time: number) =>
      h.frame({
        ...publicTranscript("assistant", delta, time, time + 10),
        client_event_id: command?.event_id,
      });
    answer(" ", 100);
    h.transcript("output", "Let me", 110, 200);
    h.transcript("output", " ", 200, 210);
    h.transcript("output", "check.", 210, 300);
    answer("\n", 300);
    expect(onDelegationConsultDelivery).not.toHaveBeenCalled();
    answer("Sunny", 310);
    expect(onDelegationConsultDelivery).toHaveBeenCalledOnce();
    answer(" ", 320);
    answer("today.", 330);
    h.transcript("input", "Tomorrow?", 400, 500);
    h.delegate("tomorrow", 500);
    expect(h.finals("assistant")).toEqual([
      ["assistant", "Let me check.", true],
      ["assistant", "Sunny today.", true],
    ]);
    expect(h.runAgentConsult.mock.calls[1]?.[0].prompt).toBe(
      "<realtime_delegation>\n  <input>Tomorrow?</input>\n  <transcript_delta>assistant: Let me check.\nuser: Tomorrow?</transcript_delta>\n</realtime_delegation>",
    );
  },
);

it.each([false, true])(
  "keeps a delayed public acknowledgment standalone after a fast answer (confirmed=%s)",
  async (confirmed) => {
    const onDelegationConsultDelivery = vi.fn();
    const h = createDelegationHarness(
      { handleDelegationInput: () => "consult", onDelegationConsultDelivery },
      "The forecast is sunny.",
    );
    h.transcript("input", "Forecast?", 0, 100);
    h.delegate("weather", 100);
    await nextEventLoopTurn();
    const commands = parseSent(h.socket);
    expect(commands).toEqual([
      {
        type: "session.commentary.append",
        delegation_id: null,
        content: expect.stringContaining("launch acknowledgment"),
      },
      {
        type: "session.commentary.append",
        delegation_id: "weather",
        event_id: expect.any(String),
        content: "The forecast is sunny.",
      },
    ]);
    h.transcript("output", "Let me", 100, 200);
    h.transcript("output", " check.", 200, 300);
    expect(onDelegationConsultDelivery).not.toHaveBeenCalled();
    if (confirmed) {
      h.frame({
        ...publicTranscript("assistant", "Sunny.", 300, 400),
        client_event_id: commands[1]?.event_id,
      });
      expect(onDelegationConsultDelivery).toHaveBeenCalledExactlyOnceWith({
        delegationItemId: "weather",
        runId: "forecast-consult-run",
        messageId: "forecast-answer",
      });
    }
    h.transcript("input", "Tomorrow?", 400, 500);
    h.delegate("tomorrow", 500);
    expect(h.finals("assistant").map((call) => call[1])).toEqual(
      confirmed ? ["Let me check.", "Sunny."] : ["Let me check."],
    );
    expect(h.runAgentConsult.mock.calls[1]?.[0].prompt).toBe(
      "<realtime_delegation>\n  <input>Tomorrow?</input>\n  <transcript_delta>assistant: Let me check.\nuser: Tomorrow?</transcript_delta>\n</realtime_delegation>",
    );
  },
);

it.each(["buffered", "consumed"])(
  "keeps a %s acknowledgement standalone when it continues after the answer is sent",
  async (state) => {
    const onDelegationConsultDelivery = vi.fn();
    const h = createDelegationHarness({ onDelegationConsultDelivery }, "Sunny.");
    h.transcript("input", "Check the forecast.", 0, 100);
    if (state === "buffered") {
      h.delegate("weather", 100);
    }
    h.transcript("output", "Let me", 100, 200);
    if (state === "consumed") {
      h.delegate("weather", 200);
    }
    await nextEventLoopTurn();
    expect(parseSent(h.socket)).toContainEqual({
      type: "session.commentary.append",
      delegation_id: "weather",
      event_id: expect.any(String),
      content: "Sunny.",
    });
    h.transcript("output", " ", 200, 210);
    h.transcript("input", " ", 210, 220);
    h.transcript("output", "check.", 220, 300);
    h.transcript("input", "Tomorrow?", 300, 400);
    expect(onDelegationConsultDelivery).not.toHaveBeenCalled();
    expect(h.finals("assistant").map((call) => call[1])).toEqual(
      state === "buffered" ? ["Let me check."] : ["Let me", " check."],
    );
    h.delegate("tomorrow", 400);
    expect(h.runAgentConsult.mock.calls[1]?.[0].prompt).toContain(
      state === "buffered" ? "assistant: Let me check." : "assistant: check.",
    );
    await nextEventLoopTurn();
    h.transcript("output", "Another sunny day.", 400, 500);
    expect(onDelegationConsultDelivery).toHaveBeenCalledExactlyOnceWith({
      delegationItemId: "tomorrow",
      runId: "forecast-consult-run",
      messageId: "forecast-answer",
    });
  },
);

it("publishes the bound readback but keeps only surrounding speech in the next prompt", async () => {
  const onDelegationConsultDelivery = vi.fn();
  const h = createDelegationHarness({ onDelegationConsultDelivery });
  h.transcript("input", "Check the forecast.", 0, 100);
  h.delegate("weather", 100);
  h.transcript("output", "Let me check.", 100, 200);
  await nextEventLoopTurn();
  const command = parseSent(h.socket).find((event) => event.delegation_id === "weather");
  expect(command?.event_id).toEqual(expect.any(String));
  expect(onDelegationConsultDelivery).not.toHaveBeenCalled();
  h.frame({
    ...publicTranscript("assistant", "It's ", 300, 400),
    client_event_id: command?.event_id,
  });
  expect(onDelegationConsultDelivery).toHaveBeenCalledOnce();
  expect(h.onTranscript).toHaveBeenCalledWith("assistant", "Let me check.", true);
  expect(h.onTranscript.mock.invocationCallOrder.at(-2)).toBeLessThan(
    onDelegationConsultDelivery.mock.invocationCallOrder[0]!,
  );
  expect(h.onTranscript.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
    onDelegationConsultDelivery.mock.invocationCallOrder[0]!,
  );
  h.transcript("output", "sunny.", 400, 500);
  h.transcript("input", "Tomorrow?", 500, 600);
  h.transcript("output", "Checking tomorrow.", 600, 700);
  h.delegate("tomorrow", 700);
  expect(h.finals("assistant")).toEqual([
    ["assistant", "Let me check.", true],
    ["assistant", "It's sunny.", true],
    ["assistant", "Checking tomorrow.", true],
  ]);
  expect(h.runAgentConsult.mock.calls[1]?.[0].prompt).toBe(
    "<realtime_delegation>\n  <input>Tomorrow?</input>\n  <transcript_delta>assistant: Let me check.\nuser: Tomorrow?\nassistant: Checking tomorrow.</transcript_delta>\n</realtime_delegation>",
  );
});

it.each(["buffered", "delayed"])(
  "only binds the current answer's command IDs across public commentary chunks (%s speech)",
  async (timing) => {
    const onDelegationConsultDelivery = vi.fn();
    const h = createDelegationHarness({ onDelegationConsultDelivery }, "a".repeat(501));
    h.transcript("input", "More?", 0, 100);
    h.delegate("more", 100);
    if (timing === "buffered") {
      h.transcript("output", "I", 100, 200);
    }
    await nextEventLoopTurn();
    const ids = parseSent(h.socket).map((command) => command.event_id);
    expect(ids).toEqual([expect.any(String), expect.any(String)]);
    expect(ids[0]).not.toBe(ids[1]);
    const output = (delta: string, start: number, client_event_id: unknown) =>
      h.frame({ ...publicTranscript("assistant", delta, start, start + 100), client_event_id });
    output(timing === "buffered" ? " see." : "I see.", 200, "other");
    expect(onDelegationConsultDelivery).not.toHaveBeenCalled();
    output("More", 300, ids[0]);
    output(" news.", 400, ids[1]);
    output("Still here.", 500, "other");
    h.transcript("input", "Next?", 600, 700);
    h.delegate("next", 700);
    expect(onDelegationConsultDelivery).toHaveBeenCalledOnce();
    expect(h.finals("assistant")).toEqual([
      ["assistant", "I see.", true],
      ["assistant", "More news.", true],
      ["assistant", "Still here.", true],
    ]);
    expect(h.runAgentConsult.mock.calls[1]?.[0].prompt).toContain(
      "assistant: I see.\nassistant: Still here.\nuser: Next?",
    );
  },
);

it("keeps a readback across blank microphone fragments and preserves spaces within speech", async () => {
  const onDelegationConsultDelivery = vi.fn();
  const h = createDelegationHarness({ onDelegationConsultDelivery });
  h.transcript("input", "What are the hours?", 0, 100);
  h.delegate("hours", 100);
  await nextEventLoopTurn();
  h.transcript("output", "\t", 100, 110);
  expect(onDelegationConsultDelivery).not.toHaveBeenCalled();
  h.transcript("output", "Open", 110, 200);
  expect(onDelegationConsultDelivery).toHaveBeenCalledOnce();
  h.transcript("input", " ", 200, 210);
  h.transcript("output", " on Sundays.", 210, 300);
  expect(h.finals("assistant")).toEqual([]);
  h.transcript("input", "What about", 300, 400);
  expect(h.finals("assistant")).toEqual([["assistant", "Open on Sundays.", true]]);
  h.transcript("input", " ", 400, 420);
  h.transcript("input", "Monday?", 420, 500);
  h.delegate("monday", 500);
  expect(h.finals("user").at(-1)).toEqual(["user", "What about Monday?", true]);
  expect(h.runAgentConsult.mock.calls[1]?.[0].prompt).toContain(
    "<input>What about Monday?</input>",
  );
});

it("retains identical spoken words without a saved answer binding", async () => {
  const onDelegationConsultDelivery = vi.fn();
  const h = createDelegationHarness({ onDelegationConsultDelivery });
  h.runAgentConsult.mockResolvedValueOnce({ text: "It's sunny.", runId: "unsaved" });
  h.transcript("input", "Check the forecast.", 0, 100);
  h.delegate("weather", 100);
  await nextEventLoopTurn();
  expect(onDelegationConsultDelivery).not.toHaveBeenCalled();
  h.transcript("output", "It's sunny.", 200, 300);
  h.transcript("input", "Tomorrow?", 300, 400);
  h.delegate("tomorrow", 400);
  expect(h.finals("assistant")).toEqual([["assistant", "It's sunny.", true]]);
  expect(h.runAgentConsult.mock.calls[1]?.[0].prompt).toContain("assistant: It's sunny.");
});

it.each(["abort", "drain-abort", "overflow"] as const)(
  "revokes pending public notices on %s before transcript drain or timeout",
  async (boundary) => {
    vi.useFakeTimers();
    const h = createDelegationHarness();
    if (boundary === "overflow") {
      for (let index = 0; index <= 32; index++) {
        h.emitNotice(`pending-${index}`);
      }
      expect(h.onFatalError).toHaveBeenCalledExactlyOnceWith(
        new Error("GPT-Live delegation notice limit exceeded"),
      );
    } else {
      h.emitNotice("pending");
      if (boundary === "abort") {
        h.sessionController.abort();
      } else {
        h.controller.beginTranscriptDrain("abort");
      }
    }
    h.emitDelta("Late request.");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.runAgentConsult).not.toHaveBeenCalled();
    expect(parseSent(h.socket)).toEqual([]);
  },
);

it("preserves context after a handled control without reusing that control as the next question", async () => {
  const handleDelegationInput = vi.fn((input: string) =>
    input === "status" ? ("control" as const) : ("consult" as const),
  );
  const { emitDelta, emitNotice, runAgentConsult, finals } = createDelegationHarness({
    handleDelegationInput,
  });
  emitDelta("status");
  emitNotice("item_status");
  expect(finals()).toEqual([]);
  emitDelta("Check my flight.");
  emitNotice("item_flight");
  await vi.waitFor(() => expect(runAgentConsult).toHaveBeenCalledOnce());
  expect(handleDelegationInput).toHaveBeenLastCalledWith("Check my flight.", expect.any(Function));
  expect(runAgentConsult.mock.calls[0]?.[0].prompt).toContain("status");
});

it.each(["delta", "classify", "snapshot"] as const)(
  "revokes work when a %s callback closes the session",
  (phase) => {
    const order: string[] = [];
    const stop = () => h.controller.stop(new Error("closed by consumer"));
    const h = createDelegationHarness({
      handleDelegationInput:
        phase === "classify"
          ? () => {
              order.push("classify");
              stop();
              return "consult";
            }
          : undefined,
      onTranscript: (_role, _text, final) => {
        if (final) {
          order.push("snapshot");
        }
        if (phase === "delta" || (phase === "snapshot" && final)) {
          stop();
        }
      },
    });
    if (phase === "delta") {
      h.emitNotice("pending");
    }
    h.emitDelta("Check the forecast.");
    if (phase === "snapshot") {
      h.emitDelta("I can help.", "assistant");
    }
    if (phase !== "delta") {
      h.emitNotice("item_reentrant");
    }
    if (phase === "snapshot") {
      expect(h.finals()).toEqual([
        ["user", "Check the forecast.", true],
        ["assistant", "I can help.", true],
      ]);
    }
    if (phase === "classify") {
      expect(order).toEqual(["classify", "snapshot"]);
    }
    expect(h.runAgentConsult).not.toHaveBeenCalled();
  },
);
