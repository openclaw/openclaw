import { expect, it } from "vitest";
import {
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../auto-reply/reply-payload.js";
import { prepareCliReplyPayload } from "../auto-reply/reply/cli-reply-payload.js";
import { resolveCronPayloadOutcome } from "./isolated-agent/helpers.js";
import { resolveCronRunTimeoutOverrideMs } from "./isolated-agent/run-timeout.js";

function finalOutput(payloads: ReplyPayload[], text = "Final report") {
  return { payloads, finalAssistantVisibleText: text, preferFinalAssistantVisibleText: true };
}

function expectOutcome(
  params: Parameters<typeof resolveCronPayloadOutcome>[0],
  expected: Partial<ReturnType<typeof resolveCronPayloadOutcome>>,
  deliveryPayloads?: ReplyPayload[],
) {
  const result = resolveCronPayloadOutcome(params);
  expect(result).toMatchObject(expected);
  if (deliveryPayloads) {
    expect(result.deliveryPayloads).toEqual(deliveryPayloads);
  }
  return result;
}

it.each([
  ["bash", undefined, undefined, true, true],
  ["message", "Draft", "Final", true, false],
  ["canvas", "Partial", "Partial", false, true],
  [undefined, "Partial", "Partial", true, true],
] as const)("classifies %s warning recovery", (tool, prior, final, prefer, fatal) => {
  const text = tool ? `⚠️ ${tool} failed` : "⚠️ 🛠️ Exec failed";
  const warning = { text, isError: true };
  if (tool) {
    setReplyPayloadMetadata(warning, { toolErrorWarning: { toolName: tool } });
  }
  const selected = fatal ? text : final;
  expectOutcome(
    {
      payloads: [...(prior ? [{ text: prior }] : []), warning],
      finalAssistantVisibleText: final,
      preferFinalAssistantVisibleText: prefer,
    },
    {
      hasFatalErrorPayload: fatal,
      embeddedRunError: fatal ? text : undefined,
      pendingPresentationWarningError: tool === "message" ? text : undefined,
      summary: selected,
      outputText: selected,
    },
    [fatal ? { text, isError: true } : { text: selected }],
  );
});

it("keeps marked middleware warnings diagnostic after structured cron output", () => {
  const mediaPayload = { mediaUrl: "file:///tmp/cron-report.png" };
  const toolWarning = setReplyPayloadMetadata(
    { text: "⚠️ Exec failed", isError: true },
    { nonTerminalToolErrorWarning: true },
  );
  expectOutcome(
    { payloads: [mediaPayload, toolWarning] },
    {
      hasFatalErrorPayload: false,
      embeddedRunError: undefined,
      summary: undefined,
      outputText: undefined,
      synthesizedText: undefined,
      deliveryPayloadHasStructuredContent: true,
    },
    [mediaPayload],
  );
});

it.each([
  ["rate limit exceeded", ": rate limit exceeded", [{ text: " " }]],
  [
    { kind: "retry_limit", detail: { provider: "example" } },
    ": retry_limit",
    [{ text: "Partial" }],
  ],
  [{ detail: { provider: "example" } }, "", []],
])("synthesizes safe delivery for run-level error %j", (error, suffix, payloads) => {
  const text = `cron isolated run failed${suffix}`;
  expectOutcome(
    { payloads, runLevelError: error },
    { hasFatalErrorPayload: true, embeddedRunError: text, outputText: text },
    [{ text, isError: true }],
  );
});

it("bounds summaries without truncating the selected output", () => {
  const prefix = "a".repeat(1999);
  expectOutcome(
    { payloads: [{ text: `${prefix}🦞` }] },
    { summary: `${prefix}…`, outputText: `${prefix}🦞` },
  );
});

it.each([
  [["Final report"], true, false],
  [["Final report", "Later answer"], false, false],
  [["⚠️ Exec failed"], false, true],
] as const)("keeps speech ownership for %j", (texts, speech, isError) => {
  const finalText = texts[0];
  const tts = { tagged: true as const, text: "Authored spoken report" };
  const payloads = texts.map((text) =>
    setReplyPayloadMetadata<ReplyPayload>(
      { text, ...(isError ? { isError } : {}) },
      {
        tts,
        ...(isError ? { toolErrorWarning: { toolName: "exec" } } : {}),
        sourceReplyTranscriptMirror: { sessionKey: "agent:main:source" },
        pendingFinalDeliveryCompletion: {
          deliveryId: "delivery-1",
          intentId: "intent-1",
          sessionId: "session-1",
          sessionKey: "agent:main:source",
          storePath: "/tmp/cron-speech-test.sqlite",
        },
        deliverDespiteSourceReplySuppression: true,
      },
    ),
  );
  const result = resolveCronPayloadOutcome(finalOutput(payloads, finalText));

  expect(result.deliveryPayloads).toEqual([{ text: finalText }]);
  const metadata = getReplyPayloadMetadata(result.deliveryPayloads[0]!);
  expect(metadata?.tts).toEqual(speech ? tts : undefined);
  expect([
    metadata?.sourceReplyTranscriptMirror,
    metadata?.pendingFinalDeliveryCompletion,
    metadata?.deliverDespiteSourceReplySuppression,
  ]).toEqual([undefined, undefined, undefined]);
});

const presentation = {
  blocks: [{ type: "buttons" as const, buttons: [{ label: "Open", value: "open" }] }],
};
it.each([
  [[{ mediaUrl: "https://example.com/report.png" }, { text: "final text" }], "final text", false],
  [[{ presentation }], undefined, true],
])("preserves structured batch %j rather than final text", (payloads, text, structured) => {
  const expected = payloads.map((payload) => ({ ...payload }));
  const result = expectOutcome(
    finalOutput(payloads),
    {
      outputText: text,
      synthesizedText: text,
      deliveryPayloadHasStructuredContent: structured,
    },
    expected,
  );
  expect(result.deliveryPayload).toEqual(expected.at(-1));
});

it.each([
  ["HEARTBEAT_OK", "Critical deployment failure"],
  ["Checked inbox and calendar.", "HEARTBEAT_OK"],
])("keeps acknowledgement text visible: %s then %s", (...texts) => {
  const payloads = texts.map((text) => ({ text }));
  const result = resolveCronPayloadOutcome({
    payloads,
    finalAssistantVisibleText: texts.at(-1),
  });
  expect(result.deliveryPayloads).toEqual(payloads);
  expect(result.deliveryDisposition).toEqual({ kind: "visible" });
});

it("prefers typed failure signals over denial-token fallback", () => {
  const message = "SYSTEM_RUN_DENIED: approval required";
  const result = resolveCronPayloadOutcome({
    payloads: [{ text: "On it, retrying now." }],
    failureSignal: {
      kind: "execution_denied",
      source: "tool",
      toolName: "exec",
      code: "SYSTEM_RUN_DENIED",
      message,
      fatalForCron: true,
    },
  });

  expect(result).toMatchObject({
    hasFatalErrorPayload: true,
    embeddedRunError: `cron classifier: execution_denied failure from exec (SYSTEM_RUN_DENIED): ${message}`,
    summary: message,
    outputText: message,
    synthesizedText: message,
    deliveryPayloadHasStructuredContent: false,
  });
  expect(result.deliveryPayload).toEqual({ text: message, isError: true });
  expect(result.deliveryPayloads).toEqual([{ text: message, isError: true }]);
});
it("preserves explicit payload timeoutSeconds even when it equals the agent default", () => {
  expect(resolveCronRunTimeoutOverrideMs(300)).toBe(300_000);
});

const ORDERS_FILE = "https://example.com/orders.png";

function announcedAfter(final: string, replies: ReplyPayload[], options = {}) {
  const { deliveryPayloads, earlierFilesAndSpeech, summary } = resolveCronPayloadOutcome({
    ...finalOutput([...replies, { text: final }], final),
    ...options,
  });
  expect(summary).toBe(final);
  expect(deliveryPayloads).toEqual([{ text: final }]);
  return earlierFilesAndSpeech;
}

it.each([
  [
    "a file the answer repeats, for the sender to choose from",
    "Done.\nMEDIA:a.png",
    ["MEDIA:a.png\nMEDIA:b.png"],
    [{ mediaUrls: ["a.png", "b.png"] }],
  ],
  [
    "both copies of a file, for the sender to choose from",
    "Done.",
    ["MEDIA:a.png", "Again.\nMEDIA:a.png"],
    [{ mediaUrls: ["a.png"] }, { text: "Again.", mediaUrls: ["a.png"] }],
  ],
  [
    "a voice file and its reply target",
    "Done.",
    ["[[reply_to:42]][[audio_as_voice]]\nMEDIA:a.ogg"],
    [{ mediaUrls: ["a.ogg"], audioAsVoice: true, replyToId: "42" }],
  ],
  ["an attachment that could not be read", "Done.", ["MEDIA:../../secret.png"], [{}]],
  ["no code example", "Done.", ["`[[tts:example]]`"], []],
])("keeps %s after the answer", (_name, final, replies, expected) => {
  const extras = announcedAfter(
    final,
    replies.map((text) => ({ text })),
  );
  expect(extras).toHaveLength(expected.length);
  expect(extras).toMatchObject(expected);
});

it.each([{ text: "MEDIA:../../secret.png" }, prepareCliReplyPayload("MEDIA:../../secret.png")])(
  "marks a rejected file reference",
  (reply) => {
    const [extra] = announcedAfter("Done.", [reply]) ?? [];
    expect(extra?.text).toBeTruthy();
    expect(extra?.text).not.toContain("../");
    expect(getReplyPayloadMetadata(extra!)?.assistantMediaFailures).toHaveLength(1);
  },
);

it.each([true, false])("follows the channel's Markdown image setting (%s)", (enabled) => {
  const extras = announcedAfter("Done.", [{ text: `![Orders](${ORDERS_FILE})` }], {
    extractMarkdownImages: enabled,
  });
  expect(extras).toMatchObject(enabled ? [{ mediaUrls: [ORDERS_FILE] }] : []);
});

it("keeps voice settings and delivery metadata without changing the source reply", () => {
  const owner = {};
  const text = "[[tts:provider=mock voice=alloy]][[tts:text]]Hello.[[/tts:text]]";
  const reply = setReplyPayloadMetadata({ text }, { channelReplyTransformOwner: owner });
  const speech = announcedAfter("Done.", [reply]);
  expect(getReplyPayloadMetadata(speech![0]!)).toEqual({
    channelReplyTransformOwner: owner,
    earlierSpeech: "audio",
    tts: {
      tagged: true,
      text: "Hello.",
      directives: [{ provider: "mock", values: { voice: "alloy" } }],
    },
  });
  expect(getReplyPayloadMetadata(reply)).toEqual({ channelReplyTransformOwner: owner });
});

it("keeps files but not a recovered warning on a default route", () => {
  const warning = setReplyPayloadMetadata(
    { text: "Exec failed: [[tts:diagnostic]]", isError: true },
    { toolErrorWarning: { toolName: "exec" } },
  );
  const { deliveryPayloads, earlierFilesAndSpeech } = resolveCronPayloadOutcome({
    payloads: [{ text: `MEDIA:${ORDERS_FILE}` }, { text: "Done." }, warning],
    finalAssistantVisibleText: "Done.",
  });
  expect(deliveryPayloads).toEqual([{ text: "Done." }]);
  expect(earlierFilesAndSpeech).toMatchObject([{ mediaUrls: [ORDERS_FILE] }]);
});
