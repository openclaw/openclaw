import { expect, it } from "vitest";
import { buildPayloads } from "../agents/embedded-agent-runner/run/payloads.test-helpers.js";
import { makeAssistantMessageFixture } from "../agents/test-helpers/assistant-message-fixtures.js";
import {
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../auto-reply/reply-payload.js";
import { resolveUserPath } from "../utils.js";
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

const file = (name: string) => ({ mediaUrls: [`/tmp/${name}`] });
const orders = "MEDIA:/tmp/orders.png";
it.each([
  {
    source: "one joined reply, without its text or speech",
    payloads: [
      { text: `Reading.\n[[tts:First.]]\n${orders}\nNext.\nMEDIA:/tmp/stock.png\n\nDone.` },
    ],
    followUps: [file("orders.png"), file("stock.png")],
  },
  {
    source: "separate replies, once per file",
    payloads: [
      { text: orders },
      { text: "[[audio_as_voice]]\nMEDIA:/tmp/a.ogg" },
      { text: `${orders}\n${orders}` },
      { text: "Done." },
    ],
    followUps: [file("orders.png"), file("a.ogg")],
  },
  {
    source: "one joined reply that marks some as voice notes, as ordinary files",
    payloads: [
      {
        text: `${orders}\n[[audio_as_voice]]\nMEDIA:/tmp/a.ogg\nNext.\n[[audio_as_voice]]\nMEDIA:/tmp/b.ogg\nMEDIA:/tmp/c.mp4\n\nDone.`,
      },
    ],
    followUps: [file("orders.png"), file("a.ogg"), file("b.ogg"), file("c.mp4")],
  },
  {
    source: "replies that write the path of one file differently",
    payloads: [
      { text: "MEDIA:/tmp/./orders.png" },
      { text: "MEDIA:file:///tmp/orders.png" },
      { text: "MEDIA:./orders.png" },
      { text: "MEDIA:orders.png" },
      { text: orders },
      { text: "Done." },
    ],
    followUps: [file("orders.png")],
  },
  {
    source: "a reply that also shows examples in code",
    payloads: [
      {
        text: `Use \`MEDIA:/tmp/inline.png\`.\n\`\`\`\nMEDIA:/tmp/fenced.png\n\`\`\`\n${orders}\n\nDone.`,
      },
    ],
    followUps: [file("orders.png")],
  },
  {
    source: "nothing but the answer's own file",
    payloads: [{ text: `Reading.\r\n\r\n${orders}\r\nDone.` }],
    answer: `${orders}\nDone.`,
    followUps: [],
  },
  {
    source: "a reply that repeats the answer's file",
    payloads: [{ text: orders }, { text: `Done.\n${orders}` }],
    answer: `Done.\n${orders}`,
    followUps: [file("orders.png")],
  },
  {
    source: "an answer whose file and speech the runner prepared",
    payloads: buildPayloads({
      isCronTrigger: true,
      lastAssistant: makeAssistantMessageFixture({
        stopReason: "stop",
        errorMessage: undefined,
        content: [{ type: "text", text: `Done.\n${orders}` }],
        openclawDelivery: { tts: { tagged: true, text: "First." } },
      }),
    }),
    answer: `[[tts:First.]]Done.\n${orders}`,
    followUps: undefined,
  },
  { source: "narration", payloads: [{ text: "Reading.\n\nDone." }], followUps: [] },
])("keeps earlier files from $source", ({ payloads, answer = "Done.", followUps }) => {
  const result = resolveCronPayloadOutcome({
    ...finalOutput(payloads, answer),
    cwd: "/tmp",
  });
  expect(result.deliveryPayloads).toHaveLength(1);
  expect(result.followUps).toStrictEqual(followUps);
});

it.each([
  ["orders.png", "/jobs/orders/orders.png"],
  ["./out/orders.png", "/jobs/orders/out/orders.png"],
  ["/tmp/orders.png", "/tmp/orders.png"],
  ["file:///tmp/orders.png", "/tmp/orders.png"],
  ["~/orders.png", resolveUserPath("~/orders.png")],
  ["https://example.test/orders.png", "https://example.test/orders.png"],
  ["media://inbound/orders.png", "media://inbound/orders.png"],
  ["../orders.png", undefined],
  ["http://example.test/orders.png", undefined],
])("sends %s as the file the job meant", (source, url) => {
  const result = resolveCronPayloadOutcome({
    ...finalOutput([{ text: `MEDIA:${source}` }, { text: "Done." }], "Done."),
    cwd: "/jobs/orders",
  });
  expect(result.followUps).toStrictEqual(url ? [{ mediaUrls: [url] }] : []);
});

it.each([true, false])(
  "collects earlier files after an exec warning only when final text is preferred: %s",
  (preferFinalAssistantVisibleText) => {
    const warning = setReplyPayloadMetadata<ReplyPayload>(
      { text: "⚠️ Exec failed", isError: true },
      { toolErrorWarning: { toolName: "exec" } },
    );
    const result = resolveCronPayloadOutcome({
      ...finalOutput([{ text: "MEDIA:/tmp/orders.png" }, { text: "Done." }, warning], "Done."),
      preferFinalAssistantVisibleText,
    });
    expect(result.deliveryPayloads).toEqual([{ text: "Done." }]);
    expect(result.followUps).toEqual(
      preferFinalAssistantVisibleText ? [file("orders.png")] : undefined,
    );
  },
);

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
