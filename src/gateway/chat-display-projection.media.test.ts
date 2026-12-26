import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as markdown from "../../packages/markdown-core/src/markdown-code-regions.js";
import { createNoisyPngBuffer } from "../../test/helpers/image-fixtures.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { readTranscriptEventRows } from "../config/sessions/session-accessor.sqlite-read.js";
import {
  resolveSqliteTranscriptReadScope,
  toDatabaseOptions,
} from "../config/sessions/session-accessor.sqlite-scope.js";
import {
  appendAssistantMirrorMessageByIdentity,
  appendSessionTranscriptMessageByIdentity,
} from "../plugin-sdk/session-transcript-runtime.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { projectChatDisplayMessages as project } from "./chat-display-projection.js";
import { CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES } from "./chat-history-budget.js";
import { publicSessionMessageText } from "./control-ui-public-session-message.js";
import { normalizeLiveAssistantBufferedText } from "./live-chat-projector.js";
import { buildAssistantDisplayRewrite } from "./server-methods/chat-transcript-persistence.js";
import { sessionFileAttachmentMessage } from "./session-file-attachment-message.js";
import { SessionHistorySseState } from "./session-history-state.js";
import { projectSessionMessagePayload } from "./session-transcript-message.js";
import { readRecentSessionMessagesWithStatsAsync } from "./session-transcript-readers.js";

const text = (value: string) => ({ type: "text", text: value });
const phased = (value: string, phase: string, id?: string) => ({
  ...text(value),
  textSignature: JSON.stringify({ v: 1, id, phase }),
});
const finalText = (value: string) => phased(value, "final_answer");
const answer = "The train leaves at noon.";
const reply = [text(answer)];
const image = { type: "image", url: "/media/proof.png", mimeType: "image/png" };
const tool = { type: "toolCall", id: "read-proof", name: "read", arguments: {} };
const document = { type: "attachment", attachment: { kind: "document", label: "platform.pdf" } };
const media = [{ path: "media://inbound/timetable", contentType: "image/png" }];
function assistant(fields: Record<string, unknown> = {}) {
  return { role: "assistant", content: reply, __openclaw: { id: "real-answer" }, ...fields };
}
function mirror(fields: Record<string, unknown> = {}) {
  return {
    role: "assistant",
    content: reply,
    provider: "openclaw",
    model: "delivery-mirror",
    idempotencyKey: "channel-delivery-one",
    openclawDeliveryMirror: {
      kind: "channel-final",
      sourceMessageId: "channel-delivery-one",
      sourceAssistantMessageId: "real-answer",
    },
    ...fields,
  };
}
const payloadFor = (message: unknown) =>
  projectSessionMessagePayload({ sessionKey: "agent:main:main", message }).payload;

it.each(["scalar", "block"])("bounds %s preview Markdown before parsing managed media", (shape) => {
  const raw = "MEDIA:./proof.png\n```md\n" + "x".repeat(20_000) + "\n```";
  const source = assistant({
    content: shape === "scalar" ? raw : [text(raw)],
    openclawDelivery: { mediaUrls: ["./proof.png"] },
  });
  const scan = vi.spyOn(markdown, "findMarkdownCodeRegions");
  try {
    const result = project([source], { maxChars: 128 });
    expect(scan).toHaveBeenCalled();
    expect(Math.max(...scan.mock.calls.map(([input]) => input.length))).toBeLessThanOrEqual(146);
    expect(result[0]).toHaveProperty("__openclaw", {
      id: "real-answer",
      truncated: true,
      reason: "display-cap",
    });
    expect(JSON.stringify(result)).toContain("...(truncated)...");
    expect(JSON.stringify(result)).not.toContain("MEDIA:");
    expect(source.content).toEqual(shape === "scalar" ? raw : [text(raw)]);
  } finally {
    scan.mockRestore();
  }
});

it("does not turn a capped blank completion into a visible reply", () => {
  expect(
    project([assistant({ content: " ".repeat(128), stopReason: "stop" })], {
      maxChars: 16,
    }),
  ).toEqual([]);
});

function expectPrepared(source: Record<string, unknown>, content: unknown[]) {
  const before = structuredClone(source);
  const expected = [{ ...source, display: true, content }];
  const projected = project([source]);
  expect(projected).toEqual(expected);
  expect(project(projected)).toEqual(expected);
  expect(source).toEqual(before);
}
const thinking = (value: string) => ({ type: "thinking", thinking: value });
const user = (content: unknown) => ({ role: "user", content });

it("correlates queued deliveries with earlier source rows rather than the adjacent reply", () => {
  const first = assistant();
  const question = user("And the next train?");
  const second = assistant({
    __openclaw: { id: "second-answer" },
    content: [text("The next train leaves at two.")],
  });
  const secondMirror = mirror({
    content: second.content,
    openclawDeliveryMirror: { kind: "channel-final", sourceAssistantMessageId: "second-answer" },
  });
  const expected = [first, question, second];
  expect(project([...expected, mirror(), secondMirror])).toEqual(expected);
});

describe("assistant media replies after commentary", () => {
  const url = "https://example.org/timetable.png";
  const progress = phased("Checking the timetable.", "commentary", "progress");
  const final = (value: string) => phased(value, "final_answer", "answer");
  const before = "Here is the timetable.";
  const after = "Use platform four.";
  const original = final(`${before}\nMEDIA:${url}\n${after}`);
  const mediaBySource = new Map([[url, [image]]]);

  it("keeps both answer fragments in the transcript display and in WebChat", () => {
    const source = assistant({ content: [progress, original], stopReason: "stop" });
    const saved = structuredClone(source);
    const rewritten = buildAssistantDisplayRewrite({
      message: source,
      displayContent: [image],
      retainOriginalText: true,
      mediaBySource,
    });
    const content = [final(before), image, final(after)];
    expect(project([rewritten])).toMatchObject([{ content }]);
    expect(project([rewritten], { includeCommentaryFallbacks: true })).toMatchObject([
      { content: [text(progress.text)] },
      { content },
    ]);
    expect(rewritten.openclawDisplayContent).toEqual([progress, ...content]);
    expect(rewritten.content).toEqual(saved.content);
    expect(source).toEqual(saved);
  });

  const combined = `${before}\n${after}`;
  it.each([false, true])(
    "keeps the final text without a media map (prepared caption=%s)",
    (preparedCaption) => {
      const rewritten = buildAssistantDisplayRewrite({
        message: assistant({ content: [progress, original] }),
        displayContent: preparedCaption ? [text(combined), image] : [image],
        retainOriginalText: true,
      });
      const content = [final(combined), image];
      expect(rewritten.openclawDisplayContent).toEqual([progress, ...content]);
      expect(project([rewritten])).toMatchObject([{ content }]);
    },
  );

  it("keeps the caption when usage is appended", () => {
    const usage = "Usage: 12 in / 3 out";
    const caption = `${answer}\n${usage}`;
    const rewritten = buildAssistantDisplayRewrite({
      message: assistant({ content: [progress, final(answer)] }),
      displayContent: [text(caption), image],
      mediaBySource,
      responseUsageLine: usage,
    });
    expect(project([rewritten])).toMatchObject([{ content: [final(caption), image] }]);
  });

  it.each([false, true])(
    "keeps a leading answer image separate from progress (reused image=%s)",
    (reused) => {
      const draft = reused ? image : { ...image, url: "/media/draft.png" };
      const draftUrl = reused ? url : draft.url;
      const note = phased(`Draft\nMEDIA:${draftUrl}`, "commentary", "progress");
      const rewritten = buildAssistantDisplayRewrite({
        message: assistant({ content: [note, final(`MEDIA:${url}\n${answer}`)] }),
        displayContent: reused ? [image] : [draft, image],
        mediaBySource: new Map([
          [draftUrl, [draft]],
          [url, [image]],
        ]),
        retainOriginalText: true,
      });
      const content = [final(""), image, final(answer)];
      expect(project([rewritten])).toMatchObject([{ content }]);
      expect(project([rewritten], { includeCommentaryFallbacks: true })).toMatchObject([
        { content: [text("Draft"), draft] },
        { content },
      ]);
    },
  );

  it("keeps an image-only answer without a media map out of the progress update", () => {
    const rewritten = buildAssistantDisplayRewrite({
      message: assistant({ content: [progress, final(`MEDIA:${url}`)] }),
      displayContent: [image],
      retainOriginalText: true,
    });
    expect(project([rewritten], { includeCommentaryFallbacks: true })).toMatchObject([
      { content: [text(progress.text)] },
      { content: [final(""), image] },
    ]);
  });

  it("recovers saved final fragments without admitting ambiguous or unmatched text", () => {
    const shared = "One moment.";
    const note = phased(shared, "commentary", "progress");
    const source = assistant({
      content: [note, final(`${shared}\n${original.text}\n${after}`)],
      openclawDisplayContent: [
        note,
        text(shared),
        text(before),
        image,
        text(after),
        text("Other"),
        text(`${before}\n${shared}`),
      ],
    });
    const saved = structuredClone(source);
    expect(project([source])).toMatchObject([{ content: [final(before), image, final(after)] }]);
    expect(source).toEqual(saved);
  });
});

it("caps commentary captions across an intervening image as one message", () => {
  const caption = (letter: string) => phased(letter.repeat(20), "commentary", "progress-caption");
  const source = { role: "assistant", content: [caption("A"), image, caption("B")] };
  expect(project([source], { includeCommentaryFallbacks: true, maxChars: 30 })).toContainEqual(
    expect.objectContaining({
      content: [text("A".repeat(20)), image, text(`${"B".repeat(9)}\n...(truncated)...`)],
      __openclaw: expect.objectContaining({ truncated: true }),
    }),
  );
  expect(source.content[2]).toMatchObject({ text: "B".repeat(20) });
});

it("keeps the delivered reply, not the model's tagged silent final", () => {
  const delivered = mirror({
    openclawDeliveryMirror: {
      kind: "message-tool-source-reply",
      sourceTurnId: "turn",
      final: true,
    },
  });
  const raw = "<think>Already sent.</think><final>NO_REPLY</final>";
  const source = assistant({ content: [text(raw)], __openclaw: { runId: "turn" } });
  expect(project([delivered, source])).toEqual([delivered]);
  expect(payloadFor(source)).toBeUndefined();
  expect(project([assistant({ content: "<final>NO_REPLY</final>" })])).toEqual([]);
  expect(project([{ ...source, display: true }])).toEqual([{ ...source, display: true }]);
  expectPrepared(assistant({ content: [text("<final>NO_REPLY\nREADY</final>")] }), [text("READY")]);
});

it("preserves nontext content beside control-looking text", () => {
  const source = assistant({ content: [text("NO_REPLY"), image] });
  expect(project([source])).toEqual([source]);
});

it.each([
  {
    name: "raw phased prefix",
    raw: [
      phased("Private commentary", "commentary"),
      finalText("NO_"),
      image,
      finalText("REPLY\nNO_REPLY\nREADY"),
    ],
    content: [finalText(""), image, finalText("NO_REPLY\nREADY")],
    fields: {
      stopReason: "stop",
      __openclaw: { id: "raw-prefixed-answer", runId: "native-run", media },
    },
  },
  {
    name: "trailing control line",
    raw: [finalText("First part."), image, finalText("Second part.\n\nNO_"), finalText("REPLY\n")],
    content: [finalText("First part."), image, finalText("Second part."), finalText("")],
    fields: {},
  },
])("prepares $name once across phased text and media", ({ raw, content, fields, name }) => {
  const source = assistant({ phase: "final_answer", content: raw, ...fields });
  expectPrepared(source, content);
  if (name === "trailing control line") {
    expect(payloadFor(source)?.message).toMatchObject({ content });
  }
});

it("prepares raw prefixes before the display cap and preserves prepared or forwarded text", () => {
  const source = assistant({ content: [text("NO_REPLY\nREADY")] });
  expect(project([source], { maxChars: 5 })).toEqual([
    { ...source, display: true, content: [text("READY")] },
  ]);
  for (const fields of [
    { display: true },
    {
      openclawDeliveryMirror: {
        kind: "message-tool-source-reply",
        sourceTurnId: "source-run",
        final: true,
      },
    },
    {
      provenance: {
        kind: "inter_session",
        sourceTool: "sessions_send",
        sourceSessionKey: "agent:peer:main",
      },
    },
  ]) {
    const prepared = assistant({
      ...fields,
      content: [text("NO_REPLY"), text("\nexample")],
    });
    expect(project([prepared])).toEqual([prepared]);
  }
});

describe.each([undefined, "stop", "length"])("commentary group visibility (%s)", (stopReason) => {
  const progress = "Visible progress";
  const keyed = phased(progress, "commentary", "progress");
  const unkeyed = phased("Hidden thought", "commentary");
  const final = phased("Final reply", "final_answer", "final");
  const controls = "ANNOUNCE_SKIP REPLY_SKIP";
  const control = { ...keyed, text: controls };
  const inherited = { ...text(progress), textSignature: "progress" };
  const inheritedContent = [text("Hidden thought"), inherited, image, tool];
  const facts = [{ url: "/media/proof.png", contentType: "image/png" }];
  type Visibility = [string, unknown[], string[], number, number, string?, typeof facts?];
  it.each<Visibility>([
    ["keyed text only", [keyed], [progress], 0, 0],
    ["visible siblings", [control, image, tool, final], [controls, "Final reply"], 1, 1],
    ["media facts", [control], [controls], 0, 0, undefined, facts],
    ["unkeyed media", [text("Image caption"), image], ["Image caption"], 1, 0, "commentary"],
    ["another group's image", [unkeyed, keyed, image], [progress], 1, 0],
    ["inherited phases", inheritedContent, [progress], 1, 1, "commentary"],
  ])("keeps visibility scoped to %s", (_name, content, texts, images, tools, phase, mediaFacts) => {
    const source = assistant({
      ...(stopReason ? { stopReason } : {}),
      ...(phase ? { phase } : {}),
      content,
      __openclaw: { id: "row-identity", ...(mediaFacts ? { media: mediaFacts } : {}) },
    });
    const before = structuredClone(source);
    const projected = project([source], { includeCommentaryFallbacks: true });
    const blocks = projected
      .flatMap((row) => (Array.isArray(row.content) ? row.content : []))
      .map(asOptionalRecord);
    expect(blocks.filter((block) => block?.type === "text").map((block) => block?.text)).toEqual(
      texts,
    );
    expect(blocks.filter((block) => block?.type === "image")).toHaveLength(images);
    expect(blocks.filter((block) => block?.type === "toolCall")).toHaveLength(tools);
    if (mediaFacts) {
      expect(projected).toHaveLength(1);
      expect(projected[0]).toMatchObject({ __openclaw: { media: mediaFacts } });
    }
    expect(source).toEqual(before);
  });
});

it.each(["stop", "length"])(
  "preserves completed commentary visibility authority (%s)",
  (stopReason) => {
    const progress = "Visible progress";
    for (const [final, fields, expected] of [
      ["", {}, [progress]],
      ["NO_REPLY", {}, []],
      ["NO_REPLY", { display: true }, [progress, "NO_REPLY"]],
      ["Final reply", { display: false }, []],
    ] as const) {
      const source = assistant({
        ...fields,
        stopReason,
        content: [phased(progress, "commentary", "progress"), finalText(final)],
      });
      const original = structuredClone(source);
      const projected = project([source], { includeCommentaryFallbacks: true });
      expect(
        projected.flatMap((row) => row.content).map((block) => asOptionalRecord(block)?.text),
      ).toEqual(expected);
      expect(projected).toHaveLength(expected.length);
      expect(project(projected, { includeCommentaryFallbacks: true })).toEqual(projected);
      expect(source).toEqual(original);
    }
  },
);

it("preserves error-turn media after a later reply", () => {
  const question = user("hello");
  const failed = assistant({
    content: [thinking("Internal reasoning")],
    stopReason: "error",
    __openclaw: { runId: "run-retry", media },
  });
  const recovered = assistant({ stopReason: "stop", __openclaw: { runId: "run-retry" } });
  expect(project([question, failed, recovered])).toEqual([
    question,
    { role: "assistant", content: [], __openclaw: { runId: "run-retry", media } },
    recovered,
  ]);
});

const managedUrl = "./attachment-catalog-tiny/demo.jpg";
const delivery = { mediaUrls: [managedUrl] };
it.each(["\u00a0**MEDIA:deliveries/clip.mp4", "`\u00a0MEDIA:deliveries/clip.mp4"])(
  "holds an unfinished wrapped MEDIA path with Unicode whitespace: %s",
  (line) => {
    expect(normalizeLiveAssistantBufferedText(`Video\n${line}`).trimEnd()).toBe("Video");
  },
);

it("hides a managed relative MEDIA line with emphasis before the attachment arrives", () => {
  const source = assistant({
    openclawDelivery: delivery,
    content: [text(`Video\n**MEDIA:${managedUrl}**\nLearned`)],
  });
  expect(payloadFor(source)?.message).toMatchObject({ content: [text("Video\nLearned")] });
});

it("withholds only relative directives from a mixed legacy batch with LF lines", () => {
  const visibleLines = [
    "Prepared the mixed batch.",
    "MEDIA:https://cdn.example.test/legacy.jpg",
    "MEDIA:/media/legacy-audio.mp3",
  ];
  const source = assistant({
    openclawDelivery: delivery,
    content: [text([...visibleLines, `MEDIA:${managedUrl}`].join("\n"))],
  });
  const before = structuredClone(source);
  const payload = payloadFor(source);
  expect(payload?.message).toMatchObject({ content: [text(visibleLines.join("\n"))] });
  expect(JSON.stringify(payload)).not.toContain("attachment-catalog-tiny");
  expect(source).toEqual(before);
});

describe("correlated channel mirrors in Gateway history", () => {
  let state: OpenClawTestState;
  let scope: { agentId: string; sessionId: string; sessionKey: string; storePath: string };
  beforeEach(async () => {
    state = await createOpenClawTestState({ prefix: "openclaw-mirror-history-", applyEnv: false });
    setRuntimeConfigSnapshot({});
    scope = {
      agentId: "main",
      sessionId: "mirror-history-session",
      sessionKey: "agent:main:mirror-history",
      storePath: path.join(state.root, "sessions.json"),
    };
    await upsertSessionEntryCore(scope, { sessionId: scope.sessionId, updatedAt: 10 });
  });
  afterEach(async () => {
    closeOpenClawAgentDatabasesForTest();
    await state.cleanup();
    clearRuntimeConfigSnapshot();
  });
  const append = (eventId: string, message: Record<string, unknown>) =>
    appendSessionTranscriptMessageByIdentity({ ...scope, eventId, message });
  const appendAssistant = (id: string, content: unknown[], timestamp: number) =>
    append(id, { role: "assistant", content, timestamp });
  const appendMirror = (id: string) =>
    appendAssistantMirrorMessageByIdentity({
      ...scope,
      idempotencyKey: id,
      deliveryMirror: { kind: "channel-final", sourceMessageId: id },
      text: answer,
      updateMode: "none",
    });
  const storedRows = () =>
    readTranscriptEventRows(
      openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteTranscriptReadScope(scope))),
      scope.sessionId,
    );

  it("projects stored wrapped media without rewriting the original transcript", async () => {
    const caption = "Playback copy";
    const example = "```md\n**MEDIA:deliveries/example.mp4**\n```";
    const raw = `${caption}\n**MEDIA:deliveries/clip.mp4**\n${example}`;
    await appendAssistant("wrapped", [text(raw)], 1000);
    const before = storedRows();
    const history = await readRecentSessionMessagesWithStatsAsync(scope, { maxMessages: 20 });
    expect(history.messages).toHaveLength(1);
    const message = asOptionalRecord(history.messages[0]);
    expect(message).toBeDefined();
    if (!message) {
      throw new Error("Stored attachment message missing");
    }
    expect(message.content).toEqual([text(raw)]);
    expect(sessionFileAttachmentMessage(message, new Map())?.content).toEqual([
      text("MEDIA:deliveries/clip.mp4"),
    ]);
    expect(publicSessionMessageText(message)).toBe(`${caption}\n${example}`);
    expect(storedRows()).toEqual(before);
  });

  it("hides new correlated mirrors while preserving old bytes and distinct identical turns", async () => {
    const oldThinking = thinking("Checking the old timetable.");
    const currentThinking = thinking("Checking the current timetable.");
    await appendAssistant("old-answer", [oldThinking, ...reply], 9000);
    await append(
      "old-mirror",
      mirror({
        timestamp: 1000,
        idempotencyKey: "old-delivery",
        openclawDeliveryMirror: { kind: "channel-final", sourceMessageId: "old-delivery" },
      }),
    );
    const oldRows = storedRows();
    const progress = phased("I will check the departure.", "commentary", "commentary");
    await appendAssistant(
      "first-new-answer",
      [currentThinking, progress, phased(answer, "final_answer", "final")],
      8000,
    );
    await appendMirror("first-new-delivery");
    await append("second-question", { ...user("Please confirm that again."), timestamp: 500 });
    await appendAssistant("second-new-answer", reply, 400);
    await appendMirror("second-new-delivery");
    const beforeRead = storedRows();
    const history = await readRecentSessionMessagesWithStatsAsync(scope, { maxMessages: 20 });
    const displayed = project(history.messages);
    expect(history.messages).toHaveLength(7);
    expect(displayed).toMatchObject([
      { role: "assistant", __openclaw: { id: "old-answer" } },
      { model: "delivery-mirror", __openclaw: { id: "old-mirror" } },
      {
        role: "assistant",
        __openclaw: { id: "first-new-answer" },
        content: [currentThinking, text(answer)],
      },
      { role: "user", __openclaw: { id: "second-question" } },
      { role: "assistant", __openclaw: { id: "second-new-answer" } },
    ]);
    expect(storedRows()).toEqual(beforeRead);
    expect(storedRows().slice(0, oldRows.length)).toEqual(oldRows);
  });
});

describe("channel mirror display controls", () => {
  const attachedMirror = mirror({ openclawDisplayContent: [...reply, document] });
  const forwarded = {
    role: "user",
    content: answer,
    __openclaw: { id: "real-answer" },
    provenance: {
      kind: "inter_session",
      sourceTool: "sessions_send",
      sourceSessionKey: "agent:helper:main",
    },
  };
  const identity = { mirrorIdentity: "acp-run:assistant" };
  const legacy = assistant({ __openclaw: identity });
  const forwardedReply = { role: "assistant", senderLabel: "Forwarded from helper" };
  const fieldless = mirror({
    openclawDeliveryMirror: { kind: "channel-final", sourceMessageId: "existing-delivery" },
  });
  const withAttachment = { content: expect.arrayContaining([document]) };
  type Control = [string, unknown[], unknown[]];
  it.each<Control>([
    [
      "filtered user turn",
      [assistant(), { role: "user", content: "" }, mirror()],
      [{ role: "assistant" }],
    ],
    ["mirror attachment", [assistant(), attachedMirror], [{}, withAttachment]],
    ["forwarded content", [forwarded, mirror()], [forwardedReply, { model: "delivery-mirror" }]],
    ["legacy identity", [legacy, fieldless], [{ content: reply, __openclaw: identity }]],
  ])("preserves the mirror boundary for %s", (_name, messages, expected) => {
    const displayed = project(messages);
    expect(displayed).toHaveLength(expected.length);
    expect(displayed).toMatchObject(expected);
  });
  it("merges a speech supplement into the retained real reply", () => {
    const audio = {
      type: "attachment",
      attachment: { kind: "audio", label: "reply.mp3", mimeType: "audio/mpeg" },
    };
    const displayed = project([
      assistant({ content: [thinking("Checking the timetable."), ...reply] }),
      mirror(),
      {
        role: "assistant",
        content: [text("Audio reply"), audio],
        openclawTtsSupplement: { spokenText: answer },
      },
    ]);
    expect(displayed).toHaveLength(1);
    expect(displayed[0]).toMatchObject({
      __openclaw: { id: "real-answer" },
      content: expect.arrayContaining([audio, text(answer)]),
    });
  });
});

describe("multimodal display privacy", () => {
  it("keeps text while omitting native image data from display history", () => {
    const png = createNoisyPngBuffer(320, 320);
    const encoded = png.toString("base64");
    const prefix = Object.freeze(text("keep prefix text"));
    const suffix = Object.freeze(text("keep suffix text"));
    const message = user([prefix, { type: "image", mimeType: "image/png", data: encoded }, suffix]);
    const messages = project([message]);
    expect(messages).toMatchObject([
      {
        role: "user",
        content: [prefix, { type: "image", omitted: true, bytes: png.length }, suffix],
      },
    ]);
    expect(JSON.stringify(messages)).not.toContain(encoded);
    expect(Buffer.byteLength(JSON.stringify(messages))).toBeLessThan(
      CHAT_HISTORY_MAX_SINGLE_MESSAGE_BYTES,
    );
  });

  it("keeps sanitized legacy media in projection and incremental SSE", async () => {
    const data = Buffer.from("inline payload").toString("base64");
    const source = (type: string, url: string, fields: Record<string, unknown> = {}) => ({
      type,
      url,
      ...fields,
    });
    const clean = [
      {
        type: "image",
        mimeType: "image/png",
        url: "https://media.example/image.png",
        source: source("base64", "media://inbound/image-claim"),
      },
      {
        type: "audio",
        mimeType: "audio/wav",
        audio_url: "media://inbound/audio-claim",
        source: source("url", "https://media.example/audio.wav", { omitted: true }),
      },
      {
        type: "video",
        mimeType: "video/mp4",
        video_url: "https://media.example/video.mp4",
        source: source("url", "media://inbound/video-claim", { omitted: true }),
      },
    ];
    const privateFields = [
      {
        path: "/tmp/private-image.png",
        url: "https://image-user@media.example/image.png?signature=image-secret#image-fragment",
        source: source("base64", "media://inbound/image-claim", { data, blob: data }),
      },
      {
        data,
        filePath: "C:\\private-audio.wav",
        source: source(
          "url",
          "https://audio-user@media.example/audio.wav?token=audio-secret#audio-fragment",
          { data },
        ),
      },
      {
        blob: data,
        localPath: "\\\\server\\share\\private-video.mp4",
        openclawReasoningReplay: { private: true },
        video_url:
          "https://video-user@media.example/video.mp4?X-Amz-Signature=video-secret#video-fragment",
        source: source("url", "media://inbound/video-claim", { blob: data }),
      },
    ];
    const caption = text("keep mixed media metadata");
    const rawMessage = user([
      caption,
      ...clean.map((block, index) => ({ ...block, ...privateFields[index] })),
    ]);
    const original = structuredClone(rawMessage);
    const state = SessionHistorySseState.fromSnapshot({
      target: { sessionId: "mixed-media", sessionKey: "agent:main:mixed-media" },
      snapshot: {
        history: { items: [], messages: [], hasMore: false },
        rawTranscriptSeq: 0,
        turnBoundaryPending: false,
        assistantErrorPending: false,
      },
    });
    for (const message of [
      project([rawMessage])[0],
      (await state.prepareInlineMessage({ message: rawMessage, messageId: "media-message" }))()
        ?.message,
    ]) {
      expect(JSON.stringify(message)).not.toContain(data);
      expect(JSON.stringify(message)).not.toMatch(
        /private-|-(?:user|secret|fragment)|openclawReasoningReplay/u,
      );
      expect(message).toMatchObject({ role: "user" });
      expect(message?.content).toEqual([
        caption,
        ...clean.map((block) => Object.assign({}, block, { omitted: true, bytes: 14 })),
      ]);
    }
    expect(rawMessage).toEqual(original);
  });

  it("removes private audio payloads and local references while preserving safe refs", () => {
    const privateMarker = "private-audio-reference";
    const privateFiles = Object.fromEntries(
      ["path", "file", "filePath", "localPath"].map((key) => [key, "/private/" + privateMarker]),
    );
    const safeAudio = [
      {
        type: "audio",
        url: "https://example.invalid/audio.wav",
        openUrl: "http://example.invalid/audio.wav",
        audio_url: "media://inbound/audio.wav",
        source: { type: "url", url: "/api/chat/media/outgoing/audio.wav" },
      },
      { type: "audio", url: "/media/audio.wav", openUrl: "/__openclaw__/audio/clip.wav" },
    ];
    const message = user([
      {
        type: "audio",
        data: { rawSecret: privateMarker },
        url: "data:audio/wav;base64," + privateMarker,
        openUrl: "file:///tmp/" + privateMarker + ".wav",
        audio_url: "~/" + privateMarker + ".wav",
        ...privateFiles,
        source: {
          type: "opaque",
          codec: "pcm",
          data: new Uint8Array([111, 112, 113]),
          url: "/tmp/" + privateMarker + "-source.wav",
          ...privateFiles,
        },
      },
      { type: "audio", url: "C:\\a.wav", source: { url: "\\\\s\\a.wav" } },
      ...safeAudio,
    ]);
    const original = structuredClone(message);
    expect(project([message])).toEqual([
      {
        role: "user",
        content: [
          { type: "audio", omitted: true, source: { type: "opaque", codec: "pcm", omitted: true } },
          { type: "audio", omitted: true, source: { omitted: true } },
          ...safeAudio,
        ],
      },
    ]);
    expect(message).toEqual(original);
  });
});
