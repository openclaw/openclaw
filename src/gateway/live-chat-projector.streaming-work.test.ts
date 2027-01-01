import { beforeEach, expect, it, vi } from "vitest";

const parserWork = vi.hoisted(() => ({
  directives: { calls: 0, characters: 0 },
  media: { calls: 0, characters: 0 },
  runtime: { calls: 0, characters: 0 },
}));

vi.mock("../utils/directive-tags-batch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../utils/directive-tags-batch.js")>();
  return {
    ...actual,
    stripInlineDirectiveTagsForDisplay: (text: string) => {
      parserWork.directives.calls += 1;
      parserWork.directives.characters += text.length;
      return actual.stripInlineDirectiveTagsForDisplay(text);
    },
  };
});

vi.mock("../agents/internal-runtime-context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/internal-runtime-context.js")>();
  return {
    ...actual,
    stripInternalRuntimeContext: (
      text: string,
      options?: Parameters<typeof actual.stripInternalRuntimeContext>[1],
    ) => {
      parserWork.runtime.calls += 1;
      parserWork.runtime.characters += text.length;
      return actual.stripInternalRuntimeContext(text, options);
    },
  };
});

vi.mock("./chat-display-projection.helpers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./chat-display-projection.helpers.js")>();
  return {
    ...actual,
    stripAssistantMediaDirectivesForDisplay: (
      text: string,
      managedMediaUrls: readonly string[],
    ) => {
      parserWork.media.calls += 1;
      parserWork.media.characters += text.length;
      return actual.stripAssistantMediaDirectivesForDisplay(text, managedMediaUrls);
    },
  };
});

import {
  INTERNAL_RUNTIME_CONTEXT_BEGIN,
  INTERNAL_RUNTIME_CONTEXT_END,
  INTERNAL_RUNTIME_CONTEXT_EVENT_PREFIX,
  stripInternalRuntimeContext,
} from "../agents/internal-runtime-context.js";
import { RUNTIME_CONTEXT_FOOTER, RUNTIME_CONTEXT_HEADER } from "../llm/types.js";
import { stripInlineDirectiveTagsForDisplay } from "../utils/directive-tags-batch.js";
import { stripAssistantMediaDirectivesForDisplay } from "./chat-display-projection.helpers.js";
import {
  createLiveAssistantTextProjection,
  MAX_LIVE_CHAT_BUFFER_CHARS,
  normalizeLiveAssistantBufferedText,
} from "./live-chat-projector.js";
import { bufferVisibleText } from "./server-chat-buffer.js";
import { createChatRunState } from "./server-chat-state.js";

const body = Array.from(
  { length: 190 },
  (_, index) => `Paragraph ${index + 1} keeps ordinary prose streaming after the directive.\n\n`,
).join("");
const markdownBody = Array.from(
  { length: 190 },
  (_, index) =>
    `Paragraph ${index + 1} keeps \`inline code\` and [links](https://example.test/${index}) streaming.\n\n`,
).join("");

function resetParserWork() {
  for (const work of Object.values(parserWork)) {
    work.calls = 0;
    work.characters = 0;
  }
}

beforeEach(() => {
  resetParserWork();
});

function stream(source: string, options?: { managedMediaUrls?: readonly string[] }, chunkSize = 4) {
  const projection = createLiveAssistantTextProjection(options);
  let result = { text: "", suppress: true, delta: null as string | null };
  for (let offset = 0; offset < source.length; offset += chunkSize) {
    result = projection.append(source.slice(offset, offset + chunkSize));
  }
  return result;
}

function expectPrefixParity(
  source: string,
  options?: { managedMediaUrls?: readonly string[] },
  chunkSizes: readonly number[] = [1, 4, 17],
) {
  for (const chunkSize of chunkSizes) {
    const projection = createLiveAssistantTextProjection(options);
    let previousEnd = 0;
    for (let end = chunkSize; end <= source.length + chunkSize - 1; end += chunkSize) {
      const length = Math.min(end, source.length);
      const result = projection.append(source.slice(previousEnd, length));
      previousEnd = length;
      expect(result.text, `chunk size ${chunkSize}, prefix ${length}`).toBe(
        normalizeLiveAssistantBufferedText(source.slice(0, length), {
          ...options,
          streaming: true,
        }),
      );
    }
  }
}

it.each([
  {
    name: "settled audio with inline code and a link title",
    source:
      '[[audio_as_voice]]\n\nIntro with `code` and [label](https://example.com "title").\n\nTail',
  },
  {
    name: "audio activated after Markdown has started",
    source: "Intro with `code`\n\n[[audio_as_voice]]\n\n![alt](image.png)\n\nDone",
  },
  {
    name: "managed media with non-monotonic trailing whitespace",
    source: "Intro.\n\nMEDIA:chart.png\n\n\nNext",
    managedMediaUrls: ["chart.png"],
  },
  {
    name: "managed media across CRLF",
    source: "Intro\r\nMEDIA:chart.png\r\n\r\nNext",
    managedMediaUrls: ["chart.png"],
  },
  {
    name: "unmanaged absolute media after managed media has activated",
    source: "Intro\nMEDIA:chart.png\nDone\nMEDIA:/tmp/a.png",
    managedMediaUrls: ["chart.png"],
  },
  {
    name: "managed media followed by Markdown links and inline code",
    source: `Intro.\n\nMEDIA:chart.png\n\n${markdownBody.slice(0, 2_000)}`,
    managedMediaUrls: ["chart.png"],
  },
  {
    name: "managed media below an inline code span closed later in the paragraph",
    source: "Intro `x\nMEDIA:chart.png\nx`",
    managedMediaUrls: ["chart.png"],
  },
  {
    name: "managed media below an inline code span closed after prose",
    source: "Intro `x\nMEDIA:chart.png\nprose ` close",
    managedMediaUrls: ["chart.png"],
  },
  {
    name: "managed media hold released when a blank line ends the paragraph",
    source: "Intro `x\nMEDIA:chart.png\n\n`",
    managedMediaUrls: ["chart.png"],
  },
  {
    name: "managed media hold across a paragraph boundary before another media line",
    source: "Intro.\nMEDIA:chart.png\n\nMEDIA:chart.png\nNext",
    managedMediaUrls: ["chart.png"],
  },
  {
    name: "completed protected runtime context",
    source: `Before.\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\nsecret\n${INTERNAL_RUNTIME_CONTEXT_END}\nAfter.`,
  },
  {
    name: "unterminated protected runtime context",
    source: `Visible.\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\nsecret\ncontinued`,
  },
  {
    name: "current runtime context carrier",
    source: `${RUNTIME_CONTEXT_HEADER}\nsecret\n${RUNTIME_CONTEXT_FOOTER}\n\nVisible.`,
  },
  {
    name: "legacy internal event context",
    source: `${INTERNAL_RUNTIME_CONTEXT_EVENT_PREFIX}\nsecret event body\n\nVisible.`,
  },
  {
    name: "multiple current runtime context carriers",
    source: `First\n\n${RUNTIME_CONTEXT_HEADER}\nsecret one\n${RUNTIME_CONTEXT_FOOTER}\n\nMiddle\n\n${RUNTIME_CONTEXT_HEADER}\nsecret two\n${RUNTIME_CONTEXT_FOOTER}\n\nLast`,
  },
  {
    name: "whitespace-tolerant runtime notice",
    source:
      "OpenClaw runtime event.\nThis context is runtime-generated, not user-authored. Keep internal details private.\n\nVisible reply.",
  },
  {
    name: "ordinary current-context phrase",
    source: "The phrase OpenClaw runtime context: is ordinary text.",
  },
  {
    name: "inline protected delimiter mention",
    source: `The marker ${INTERNAL_RUNTIME_CONTEXT_BEGIN} is ordinary text. ${body.slice(0, 160)}`,
  },
] as const)("matches the canonical live projection for $name", ({ source, managedMediaUrls }) => {
  const expected = normalizeLiveAssistantBufferedText(source, {
    managedMediaUrls,
  });
  for (const chunkSize of [1, 4, 17, source.length]) {
    expect(stream(source, { managedMediaUrls }, chunkSize).text, `chunk size ${chunkSize}`).toBe(
      expected,
    );
  }
});

it("keeps the visible baseline when managed media activates after identity appends", () => {
  const projection = createLiveAssistantTextProjection({ managedMediaUrls: ["chart.png"] });

  expect(projection.append("Intro.\n\n").delta).toBe("Intro.\n\n");
  const result = projection.append("MEDIA:chart.png\nTail");

  expect(result.text).toBe("Intro.\n\nTail");
  expect(result.delta).toBe("Tail");
});

it("does not republish sanitized runtime context while withholding a partial delimiter", () => {
  const privateBlock = `Before.\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\nsecret\n${INTERNAL_RUNTIME_CONTEXT_END}\nAfter.`;
  const projection = createLiveAssistantTextProjection();

  expect(projection.replace(privateBlock).text).not.toContain("secret");
  const result = projection.append("\n<");

  expect(result.text).not.toContain("secret");
  expect(result.text).toBe(
    normalizeLiveAssistantBufferedText(`${privateBlock}\n<`, { streaming: true }),
  );
});

it("rechecks a protected opener when continuation proves it is ordinary text", () => {
  const opening = `Before.\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}`;
  const continuation = " is a literal example.\nMore text";
  const projection = createLiveAssistantTextProjection();

  expect(projection.append(opening).text).toBe("Before.");
  expect(projection.append(continuation).text).toBe(
    normalizeLiveAssistantBufferedText(`${opening}${continuation}`, { streaming: true }),
  );
});

it("rechecks a current-context header when continuation proves it is ordinary text", () => {
  const opening = `Before.\n${RUNTIME_CONTEXT_HEADER}`;
  const continuation = " is a literal example.\nMore text";
  const projection = createLiveAssistantTextProjection();

  expect(projection.append(opening).text).toBe("Before.");
  expect(projection.append(continuation).text).toBe(
    normalizeLiveAssistantBufferedText(`${opening}${continuation}`, { streaming: true }),
  );
});

it("does not wait for a footer owned by an already removed protected block", () => {
  const source = [
    INTERNAL_RUNTIME_CONTEXT_BEGIN,
    RUNTIME_CONTEXT_HEADER,
    "secret",
    INTERNAL_RUNTIME_CONTEXT_END,
    "Visible.",
  ].join("\n");
  const projection = createLiveAssistantTextProjection();

  expect(projection.append(source).text).toBe("Visible.");
  expect(projection.append(" More text").text).toBe(
    normalizeLiveAssistantBufferedText(`${source} More text`, { streaming: true }),
  );
});

it("keeps canonical carrier whitespace normalization on settled appends", () => {
  const preface = [
    "OpenClaw runtime event.",
    "This context is runtime-generated, not user-authored. Keep internal details private.",
    "Before.",
  ].join("\n");
  const projection = createLiveAssistantTextProjection();

  expect(projection.append(preface).text).toBe("Before.");
  expect(projection.append("\n\n\nAfter.").text).toBe(
    normalizeLiveAssistantBufferedText(`${preface}\n\n\nAfter.`, { streaming: true }),
  );
});

it("does not wait for a current header inside a completed legacy event", () => {
  const source = [
    INTERNAL_RUNTIME_CONTEXT_EVENT_PREFIX,
    RUNTIME_CONTEXT_HEADER,
    "secret",
    "",
    "Visible.",
  ].join("\n");
  const projection = createLiveAssistantTextProjection();

  expect(projection.append(source).text).toBe("Visible.");
  expect(projection.append(" More text").text).toBe(
    normalizeLiveAssistantBufferedText(`${source} More text`, { streaming: true }),
  );
});

it("does not wait for a current header inside an unfinished legacy event", () => {
  const opening = [INTERNAL_RUNTIME_CONTEXT_EVENT_PREFIX, RUNTIME_CONTEXT_HEADER, "secret"].join(
    "\n",
  );
  const projection = createLiveAssistantTextProjection();

  expect(projection.append(opening).text).toBe("");
  expect(projection.append("\n\nVisible.").text).toBe(
    normalizeLiveAssistantBufferedText(`${opening}\n\nVisible.`, { streaming: true }),
  );
});

it("primes the carrier probe across a replacement snapshot", () => {
  const preface = ["OpenClaw runtime event.", "This context is runtime-"].join("\n");
  const continuation = "generated, not user-authored. Keep internal details private.\nVisible.";
  const projection = createLiveAssistantTextProjection();

  projection.replace(preface);
  expect(projection.append(continuation).text).toBe(
    normalizeLiveAssistantBufferedText(`${preface}${continuation}`, { streaming: true }),
  );
});

it("normalizes a newline run split after two published newlines", () => {
  const preface = [
    "OpenClaw runtime event.",
    "This context is runtime-generated, not user-authored. Keep internal details private.",
    "Before.",
  ].join("\n");
  const projection = createLiveAssistantTextProjection();

  projection.append(preface);
  projection.append("\n\n");
  const appended = projection.append("\nAfter.");
  expect(appended.text).toBe(
    normalizeLiveAssistantBufferedText(`${preface}\n\n\nAfter.`, { streaming: true }),
  );
});

it("preserves an audio marker when code ownership changes", () => {
  const source = "Intro `[[audio_as_voice]]`";
  const projection = createLiveAssistantTextProjection();

  projection.append("Intro ");
  projection.append("`[[audio_as_voice]]");
  expect(projection.append("`").text).toBe(
    normalizeLiveAssistantBufferedText(source, { streaming: true }),
  );
});

it("uses terminal runtime filtering for final projections", () => {
  const projection = createLiveAssistantTextProjection({ final: true });
  const currentContext = `${RUNTIME_CONTEXT_HEADER}\nsecret\n${RUNTIME_CONTEXT_FOOTER}\n\nVisible.`;

  expect(projection.replace("Visible\n<").text).toBe("Visible\n<");
  expect(projection.replace(currentContext).text).toBe("Visible.");
});

it.each([
  {
    name: "audio directive and Markdown",
    source: 'Intro `code` and [link](https://example.test "title")\n\n[[audio_as_voice]]\n\nDone',
  },
  {
    name: "managed media and trailing blank lines",
    source: "Intro.\r\nMEDIA:chart.png\r\n\r\nNext",
    managedMediaUrls: ["chart.png"],
  },
  {
    name: "managed media below an inline code span closed later",
    source: "Intro `x\nMEDIA:chart.png\nx`",
    managedMediaUrls: ["chart.png"],
  },
  {
    name: "managed media below an inline code span closed after prose",
    source: "Intro `x\nMEDIA:chart.png\nprose ` close",
    managedMediaUrls: ["chart.png"],
  },
  {
    name: "managed media hold released when a blank line ends the paragraph",
    source: "Intro `x\nMEDIA:chart.png\n\n`",
    managedMediaUrls: ["chart.png"],
  },
  {
    name: "managed media hold across a paragraph boundary before another media line",
    source: "Intro.\nMEDIA:chart.png\n\nMEDIA:chart.png\nNext",
    managedMediaUrls: ["chart.png"],
  },
  {
    name: "completed runtime context",
    source: `Before.\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\nsecret\n${INTERNAL_RUNTIME_CONTEXT_END}\nAfter.`,
  },
] as const)("matches the canonical live projection at every prefix for $name", (testCase) => {
  expectPrefixParity(testCase.source, { managedMediaUrls: testCase.managedMediaUrls });
});

it("keeps buffered single-letter prose while withholding unfinished relative media", () => {
  expect(normalizeLiveAssistantBufferedText("O")).toBe("O");
  expect(normalizeLiveAssistantBufferedText("N")).toBe("N");
  expect(normalizeLiveAssistantBufferedText("Nice")).toBe("Nice");
  expect(normalizeLiveAssistantBufferedText("Intro.\nMEDIA:chart.png")).toBe("Intro.\n");
});

it.each([
  "` MEDIA:chart.png `",
  "``  MEDIA:chart.png  ``",
  "  ` MEDIA:chart.png `  ",
  "``` MEDIA:chart.png ```",
] as const)("matches canonical backtick-wrapped media during appends: %s", (line) => {
  expectPrefixParity(`Intro.\n${line}\nAfter.`, { managedMediaUrls: ["chart.png"] });
});

it("restores managed media when a later delta closes an inline code span", () => {
  const source = "Intro `x\nMEDIA:chart.png\nx`";
  const managedMediaUrls = ["chart.png"];
  const projection = createLiveAssistantTextProjection({ managedMediaUrls });

  expect(projection.append("Intro `x\nMEDIA:chart.png\nx").text).toBe("Intro `x\nx");
  const closed = projection.append("`");
  expect(closed.text).toBe(
    normalizeLiveAssistantBufferedText(source, { managedMediaUrls, streaming: true }),
  );
  expect(closed.text).toBe(stripAssistantMediaDirectivesForDisplay(source, managedMediaUrls));
  expect(closed.text).toContain("MEDIA:chart.png");
  expect(projection.append("\nAfter.").text).toBe(
    normalizeLiveAssistantBufferedText(`${source}\nAfter.`, {
      managedMediaUrls,
      streaming: true,
    }),
  );
});

it("clears pending media removal when an ownership rebuild restores the line", () => {
  const projection = createLiveAssistantTextProjection({ managedMediaUrls: ["chart.png"] });

  expect(projection.append("Intro `x\nMEDIA:chart.png\n").text).toBe("Intro `x");
  expect(projection.append("`").text).toBe("Intro `x\nMEDIA:chart.png\n`");
  expect(projection.append(" ").text).toBe("Intro `x\nMEDIA:chart.png\n` ");
});

it("keeps an earlier at-risk managed media line when a later media line completes in one delta", () => {
  const managedMediaUrls = ["chart.png"];
  const source = "Intro `x\nMEDIA:chart.png\nMEDIA:/tmp/other.png\nx`";
  const projection = createLiveAssistantTextProjection({ managedMediaUrls });

  expect(projection.append("Intro `x\nMEDIA:chart.png\nMEDIA:/tmp/other.png\n").text).toBe(
    "Intro `x\nMEDIA:/tmp/other.png",
  );
  const closed = projection.append("x`");
  expect(closed.text).toBe(
    normalizeLiveAssistantBufferedText(source, { managedMediaUrls, streaming: true }),
  );
  expect(closed.text).toContain("MEDIA:chart.png");
  expect(closed.text).toContain("MEDIA:/tmp/other.png");
});

it("releases the trailing media hold when a blank line ends the paragraph", () => {
  const source = "Intro `x\nMEDIA:chart.png\n\n`";
  const managedMediaUrls = ["chart.png"];
  const projection = createLiveAssistantTextProjection({ managedMediaUrls });

  expect(projection.append("Intro `x\nMEDIA:chart.png\n\n").text).toBe("Intro `x");
  const closed = projection.append("`");
  expect(closed.text).toBe("Intro `x\n\n`");
  expect(closed.text).toBe(
    normalizeLiveAssistantBufferedText(source, { managedMediaUrls, streaming: true }),
  );
  expect(closed.text).toBe(stripAssistantMediaDirectivesForDisplay(source, managedMediaUrls));
  expect(
    createLiveAssistantTextProjection({ managedMediaUrls, final: true }).replace(source).text,
  ).toBe(closed.text);
  expect(projection.append("\nAfter.").text).toBe(
    normalizeLiveAssistantBufferedText(`${source}\nAfter.`, { managedMediaUrls, streaming: true }),
  );
});

it("keeps the trailing media hold before a blank line ends the paragraph", () => {
  const projection = createLiveAssistantTextProjection({ managedMediaUrls: ["chart.png"] });

  expect(projection.append("Intro.\nMEDIA:chart.png\n").text).toBe("Intro.");
  expect(projection.append("`").text).toBe("Intro.");
  expect(projection.append("plain`").text).toBe(
    normalizeLiveAssistantBufferedText("Intro.\nMEDIA:chart.png\n`plain`", {
      managedMediaUrls: ["chart.png"],
      streaming: true,
    }),
  );
});

it("finds a long interior whitespace run without rescanning the reply", () => {
  const projection = createLiveAssistantTextProjection({ managedMediaUrls: ["chart.png"] });
  expect(projection.append("MEDIA:chart.png\n").text).toBe("");
  const appended = `${" ".repeat(128_000)}After.`;
  const startedAt = performance.now();
  const result = projection.append(appended);
  expect(result.text).toBe(appended);
  expect(performance.now() - startedAt).toBeLessThan(1000);
});

it("bounds all directive stages through the Gateway chat state entry point", () => {
  const source = [
    "[[audio_as_voice]]",
    "",
    INTERNAL_RUNTIME_CONTEXT_BEGIN,
    "private runtime context",
    INTERNAL_RUNTIME_CONTEXT_END,
    "",
    "Intro.",
    "MEDIA:chart.png",
    "",
    body,
  ].join("\n");
  const managedMediaUrls = ["chart.png"];
  const expected = normalizeLiveAssistantBufferedText(source, { managedMediaUrls });
  resetParserWork();

  const state = createChatRunState();
  for (let offset = 0; offset < source.length; offset += 4) {
    state.updateBuffer("reply", { delta: source.slice(offset, offset + 4), managedMediaUrls });
    state.resolveBuffer("reply");
  }

  expect(state.resolveBuffer("reply").text).toBe(expected);
  for (const work of Object.values(parserWork)) {
    expect(work.calls).toBeLessThanOrEqual(64);
    expect(work.characters).toBeLessThanOrEqual(source.length * 2);
  }
});

it("bounds directive parsing after a settled audio directive", () => {
  const source = `[[audio_as_voice]]\n\n${markdownBody}`;
  const expected = stripInlineDirectiveTagsForDisplay(source).text;
  resetParserWork();

  const result = stream(source);

  expect(result.text).toBe(expected);
  expect(parserWork.directives.calls).toBeLessThanOrEqual(64);
  expect(parserWork.directives.characters).toBeLessThanOrEqual(source.length * 2);
});

it("bounds runtime-context scrubbing after a completed private block", () => {
  const source = [
    "Before.",
    INTERNAL_RUNTIME_CONTEXT_BEGIN,
    "private runtime context",
    INTERNAL_RUNTIME_CONTEXT_END,
    "",
    body,
  ].join("\n");
  const expected = stripInternalRuntimeContext(source);
  resetParserWork();

  const result = stream(source);

  expect(result.text).toBe(expected);
  expect(parserWork.runtime.calls).toBeLessThanOrEqual(64);
  expect(parserWork.runtime.characters).toBeLessThanOrEqual(source.length * 2);
});

it("bounds legacy event scrubbing after its complete prefix", () => {
  const source = [
    INTERNAL_RUNTIME_CONTEXT_EVENT_PREFIX,
    "private event body ".repeat(1_500),
    "",
    "Visible.",
  ].join("\n");
  const expected = stripInternalRuntimeContext(source);
  resetParserWork();

  const result = stream(source);

  expect(result.text).toBe(expected);
  expect(parserWork.runtime.calls).toBeLessThanOrEqual(32);
  expect(parserWork.runtime.characters).toBeLessThanOrEqual(source.length * 3);
});

it("bounds runtime-context work in a live continuation before rollover", () => {
  const state = createChatRunState();
  const runId = "tail-work";
  state.updateBuffer(runId, { itemId: "saved", text: `Saved.${"R".repeat(2_000)}` });
  state.retireBuffer(runId, ["saved"]);
  state.updateBuffer(runId, { itemId: "tail", text: "Visible.\n" });
  state.resolveBuffer(runId);

  state.updateBuffer(runId, {
    delta: `Before.\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\nsecret\n${INTERNAL_RUNTIME_CONTEXT_END}\nAfter.\n`,
  });
  const activated = state.resolveBuffer(runId).text;
  expect(activated).toContain("Before.");
  expect(activated).toContain("After.");
  expect(activated).not.toContain("secret");
  resetParserWork();

  for (let step = 0; step < 40; step += 1) {
    state.updateBuffer(runId, { delta: `Paragraph ${step} ${"x".repeat(2_000)}\n\n` });
    const live = state.resolveBuffer(runId);
    expect(live.text).not.toContain("secret");
    expect(live.text).toContain("Visible.");
  }

  const record = state.runs.get(runId)!;
  expect(record.rawOffset ?? 0).toBe(0);
  expect(bufferVisibleText(record)).not.toBe(record.rawBuffer);
  expect(parserWork.runtime.calls).toBeLessThanOrEqual(12);
  expect(parserWork.runtime.characters).toBeLessThanOrEqual(250_000);
});

it("bounds managed-media parsing after a completed directive line", () => {
  const source = `Intro.\n\nMEDIA:chart.png\n\n${markdownBody}`;
  const managedMediaUrls = ["chart.png"];
  const expected = stripAssistantMediaDirectivesForDisplay(source, managedMediaUrls);
  resetParserWork();

  const result = stream(source, { managedMediaUrls });

  expect(result.text).toBe(expected);
  expect(parserWork.media.calls).toBeLessThanOrEqual(64);
  expect(parserWork.media.characters).toBeLessThanOrEqual(source.length * 2);
});

it("bounds managed-media parsing with spaced blank lines between paragraphs", () => {
  const paragraphs = Array.from(
    { length: 64 },
    (_, index) => `Paragraph ${index} ${"x".repeat(200)}`,
  );
  const source = `Intro.\n\nMEDIA:chart.png\n\n${paragraphs.join("\n \n")}`;
  const managedMediaUrls = ["chart.png"];
  const expected = stripAssistantMediaDirectivesForDisplay(source, managedMediaUrls);
  resetParserWork();

  const result = stream(source, { managedMediaUrls });

  expect(result.text).toBe(expected);
  expect(parserWork.media.calls).toBeLessThanOrEqual(64);
  expect(parserWork.media.characters).toBeLessThanOrEqual(source.length * 2);
});

it("preserves a Markdown hard break after a managed media line across deltas", () => {
  const source = "MEDIA:chart.png\nFirst  \nSecond";
  const managedMediaUrls = ["chart.png"];
  const projection = createLiveAssistantTextProjection({ managedMediaUrls });

  expect(projection.append("MEDIA:chart.png\nFirst").text).toBe("First");
  const result = projection.append("  \nSecond");

  expect(result.text).toBe("First  \nSecond");
  expect(result.text).toBe(
    normalizeLiveAssistantBufferedText(source, { managedMediaUrls, streaming: true }),
  );
});

it("preserves a hard break when the spaces and newline arrive before the next word", () => {
  const source = "MEDIA:chart.png\nFirst  \nSecond";
  const managedMediaUrls = ["chart.png"];
  const projection = createLiveAssistantTextProjection({ managedMediaUrls });

  expect(projection.append("MEDIA:chart.png\nFirst").text).toBe("First");
  expect(projection.append("  \n").text).toBe("First");
  const result = projection.append("Second");

  expect(result.text).toBe("First  \nSecond");
  expect(result.text).toBe(
    normalizeLiveAssistantBufferedText(source, { managedMediaUrls, streaming: true }),
  );
});

it.each(["\u00a0", "\u2003", " \u00a0 "])(
  "matches batch blank-line normalization for %j after managed media",
  (blank) => {
    const source = `MEDIA:chart.png\nFirst\n${blank}\nSecond`;
    const managedMediaUrls = ["chart.png"];
    const projection = createLiveAssistantTextProjection({ managedMediaUrls });
    let text = "";
    for (const char of source) {
      text = projection.append(char).text;
    }

    expect(text).toBe("First\n\nSecond");
    expect(text).toBe(
      normalizeLiveAssistantBufferedText(source, { managedMediaUrls, streaming: true }),
    );
    expect(text).toBe(stripAssistantMediaDirectivesForDisplay(source, managedMediaUrls));
  },
);

it("bounds runtime-context work through nested protected rollover and resume", () => {
  const depth = 64;
  const openers = Array<string>(depth).fill(INTERNAL_RUNTIME_CONTEXT_BEGIN).join("\n");
  const head = `Before.\n${openers}\n`;
  const source = head + "S".repeat(MAX_LIVE_CHAT_BUFFER_CHARS + 3_000 - head.length);
  const state = createChatRunState();
  const runId = "nested-protected-work";
  state.updateBuffer(runId, { delta: source });
  state.resolveBuffer(runId);
  resetParserWork();

  for (let step = 0; step < 24; step += 1) {
    state.updateBuffer(runId, { delta: "x" });
    expect(state.resolveBuffer(runId).text).toBe("");
  }

  const record = state.runs.get(runId)!;
  expect(record.evictionState?.runtimeContextDepth).toBe(depth);
  expect(record.evictionCarry?.length ?? 0).toBeLessThanOrEqual(160);
  expect(parserWork.runtime.calls).toBeLessThanOrEqual(48);
  expect(parserWork.runtime.characters).toBeLessThan(20_000);

  for (let index = 0; index < depth; index += 1) {
    state.updateBuffer(runId, { delta: `\n${INTERNAL_RUNTIME_CONTEXT_END}` });
    expect(state.resolveBuffer(runId).text).toBe("");
  }
  state.updateBuffer(runId, { delta: "\nAfter." });

  expect(state.resolveBuffer(runId).text).toBe("After.");
  expect(state.resolveBuffer(runId, { final: true }).text).toBe("After.");
});

it("keeps protected depth stable when trailing whitespace extends a delimiter line", () => {
  const source = `A\n${INTERNAL_RUNTIME_CONTEXT_BEGIN} \nsecret\n${INTERNAL_RUNTIME_CONTEXT_END}\nAfter.`;
  for (const chunks of [
    [
      `A\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}`,
      " ",
      `\nsecret\n${INTERNAL_RUNTIME_CONTEXT_END}`,
      "\nAfter.",
    ],
    Array.from(source),
  ]) {
    const projection = createLiveAssistantTextProjection();
    let text = "";
    for (const chunk of chunks) {
      text = projection.append(chunk).text;
    }
    expect(text).toBe(stripInternalRuntimeContext(source));
  }
});

it("shows visible text between closed and reopened protected blocks in one delta", () => {
  const source = `Before.\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\nsecret one\n${INTERNAL_RUNTIME_CONTEXT_END}\nVisible between.\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\nsecret two`;
  const projection = createLiveAssistantTextProjection();
  let text = "";
  for (const chunk of [
    `Before.\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\nsecret one\n`,
    `${INTERNAL_RUNTIME_CONTEXT_END}\nVisible between.\n${INTERNAL_RUNTIME_CONTEXT_BEGIN}\nsecret two`,
  ]) {
    text = projection.append(chunk).text;
  }

  expect(text).toBe(stripInternalRuntimeContext(source));
  expect(text).toBe("Before.\n\nVisible between.");
});

it.each(["\u00a0", " "])("keeps a %j blank line inside an open inline code span", (blank) => {
  const source = `Intro \`x\nMEDIA:chart.png\n${blank}\nx\` close`;
  const managedMediaUrls = ["chart.png"];
  const projection = createLiveAssistantTextProjection({ managedMediaUrls });
  let live = "";
  for (const char of source) {
    live = projection.append(char).text;
  }
  const final = createLiveAssistantTextProjection({
    managedMediaUrls,
    final: true,
  }).replace(source).text;
  const expected = stripAssistantMediaDirectivesForDisplay(source, managedMediaUrls);

  expect(live).toBe(expected);
  expect(final).toBe(expected);
  expect(live).toBe(
    normalizeLiveAssistantBufferedText(source, { managedMediaUrls, streaming: true }),
  );
});
