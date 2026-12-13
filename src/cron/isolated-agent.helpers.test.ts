import { expect, it } from "vitest";
import {
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../auto-reply/reply-payload.js";
import { resolveCronPayloadOutcome } from "./isolated-agent/helpers.js";
import { resolveCronRunTimeoutOverrideMs } from "./isolated-agent/run-timeout.js";

function finalOutput(payloads: ReplyPayload[], text = "Final report") {
  return {
    payloads,
    finalAssistantVisibleText: text,
    preferFinalAssistantVisibleText: true,
    ttsDirectiveMode: "tagged" as const,
  };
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

it.each([
  "[[tts:text]]Three orders are due today.[[/tts:text]]",
  "[[tts]]Three orders are due today.[[/tts]]",
  "MEDIA:https://example.com/orders.png",
])("keeps %s for delivery before a preferred final message", (directive) => {
  const payloads = [{ text: `${directive}\n\nDone.` }];
  expectOutcome(
    finalOutput([{ text: "Reading back." }, ...payloads], "Done."),
    { summary: "Done.", outputText: "Done.", synthesizedText: "Done." },
    payloads,
  );
});

it.each([true, false])("omits speech when disabled (separate reply: %s)", (separate) => {
  const speech = "[[tts:text]]Three orders are due today.[[/tts:text]]";
  const final = { text: "Done." };
  const replies = separate ? [{ text: speech }, final] : [{ text: `${speech}\n\n${final.text}` }];
  expectOutcome(
    { ...finalOutput(replies, final.text), ttsDirectiveMode: "off" },
    { summary: final.text },
    [final],
  );
});

it("keeps media without exposing disabled speech from the same reply", () => {
  const image = "MEDIA:https://example.com/orders.png";
  const final = { text: "Done." };
  const report = { text: `[[tts:text]]Private.[[/tts:text]]\n${image}` };
  expectOutcome(
    { ...finalOutput([report, final], final.text), ttsDirectiveMode: "off" },
    { summary: final.text },
    [{ text: image }, final],
  );
});

it.each([true, false])(
  "follows destination Markdown image extraction (%s)",
  (extractMarkdownImages) => {
    const final = { text: "Done." };
    const report = { text: `![Orders](https://example.com/orders.png)\n\n${final.text}` };
    expectOutcome(
      {
        ...finalOutput([{ text: "Reading back." }, report], final.text),
        extractMarkdownImages,
        ttsDirectiveMode: "off",
      },
      { summary: final.text },
      [extractMarkdownImages ? report : final],
    );
  },
);

it("keeps authored speech but omits the recovered exec warning on a default route", () => {
  const report = { text: "[[tts:text]]Three orders are due today.[[/tts:text]]\n\nDone." };
  const warning = setReplyPayloadMetadata(
    { text: "Exec failed", isError: true },
    { toolErrorWarning: { toolName: "exec" } },
  );
  expectOutcome(
    {
      payloads: [{ text: "Reading back." }, report, warning],
      finalAssistantVisibleText: "Done.",
      ttsDirectiveMode: "tagged",
    },
    {
      summary: "Done.",
      outputText: "Done.",
      synthesizedText: "Done.",
      hasFatalErrorPayload: false,
    },
    [report],
  );
});

it.each(["[[tts:Three orders are due today.]]", "MEDIA:https://example.com/orders.png"])(
  "keeps a separate %s and the preferred answer without unrelated progress",
  (text) => {
    const directive = { text };
    const final = { text: "Done." };
    const payloads = [{ text: "Reading back." }, directive, final];
    expectOutcome(finalOutput(payloads, final.text), { summary: final.text }, [directive, final]);
    expect(
      resolveCronPayloadOutcome({ payloads, finalAssistantVisibleText: final.text })
        .deliveryPayloads,
    ).toEqual(payloads);
  },
);

it.each([
  ["Reading back.", "Three orders are due today."],
  ["`[[tts:example]]`", "Done."],
  ["Reading back.", "[[tts:Three orders are due today.]]"],
])("only shortens plain progress on routes that prefer final text (%s)", (before, final) => {
  const payloads = [{ text: `${before}\n\n${final}` }];
  expect(resolveCronPayloadOutcome(finalOutput(payloads, final)).deliveryPayloads).toEqual([
    { text: final },
  ]);
  expect(
    resolveCronPayloadOutcome({ payloads, finalAssistantVisibleText: final }).deliveryPayloads,
  ).toEqual(payloads);
});

it("does not restore directives from a recovered warning", () => {
  const warning = setReplyPayloadMetadata(
    { text: "Exec failed: [[tts:diagnostic]]", isError: true },
    { toolErrorWarning: { toolName: "exec" } },
  );
  expectOutcome(
    { payloads: [warning], finalAssistantVisibleText: "Done." },
    { summary: "Done.", hasFatalErrorPayload: false },
    [{ text: "Done." }],
  );
});
