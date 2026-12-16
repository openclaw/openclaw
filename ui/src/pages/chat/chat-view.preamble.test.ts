/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { ChatStreamSegment } from "../../lib/chat/chat-types.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createComposerContainer } from "./chat-composer.test-support.ts";
import { message, nativeMessage, queued, signedText } from "./chat-thread-fixtures.test-support.ts";
import * as chatThread from "./chat-thread.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { createTestTranscript, renderChatInto, waitForElement } from "./chat-view.test-helpers.ts";
import { createMessageGroup } from "./components/chat-message.test-support.ts";
import {
  flushDeferredRowPrune,
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";

beforeEach(installTranscriptDomMocks);
afterEach(() => {
  resetChatViewState();
  resetTranscriptTestDom();
});

const runId = "run-preamble";
const activeTool = message("toolResult", "Read complete.", undefined, {
  toolName: "read",
  toolCallId: "active-read",
  runId,
});
const user = nativeMessage("user", "Check the workspace.", 1, {
  id: "user-preamble",
  idempotencyKey: runId + ":user",
});
const preamble = (text: string, timestamp: number, itemId: string, owner = runId) =>
  message("assistant", text, timestamp, {
    runId: owner,
    openclawStreamFallback: { source: "segment", itemId, runId: owner, replacementText: text },
  });
const draw = (container: HTMLElement, overrides: Parameters<typeof renderChatInto>[1]) =>
  renderChatInto(container, { runActive: true, runId, streamStartedAt: 1, ...overrides });
const narration = (container: HTMLElement) =>
  container.querySelectorAll(".chat-group.assistant .chat-text");
const content = (container: HTMLElement) =>
  Array.from(narration(container), (element) => element.textContent?.trim());

it("keeps successive commentary inline and formatted across the live-to-history handoff", async () => {
  const container = createComposerContainer();
  const earlier = preamble("Reading the files.", 2, "read");
  const detail = "Checking the caller and its lifecycle. ".repeat(25);
  const text = "**Checking** tests.\n\n" + detail + "End of the explanation.";
  const messages = [user, earlier];
  draw(container, {
    messages,
    streamSegments: [{ text, ts: 3, runId, itemId: "test" }],
  });
  await waitForSolid(() =>
    expect(content(container)).toEqual(["Reading the files.", expect.stringContaining(detail)]),
  );
  expect(narration(container)[1]?.querySelector("strong")?.textContent).toBe("Checking");
  expect(narration(container)[1]?.textContent).toContain("End of the explanation.");
  expect(container.querySelector(".chat-working-indicator")?.textContent).not.toContain("Checking");

  draw(container, {
    messages: [...messages, preamble(text, 3, "test")],
    streamSegments: [{ text: "Reviewing the result.", ts: 4, runId, itemId: "review" }],
  });
  expect(content(container)).toEqual([
    "Reading the files.",
    expect.stringContaining(detail),
    "Reviewing the result.",
  ]);
  expect(container.textContent?.match(/End of the explanation\./g)).toHaveLength(1);
  expect(container.querySelector(".chat-working-indicator")?.textContent).not.toContain(
    "Reviewing",
  );
});

it.each(["explicit", "segment", "tool", "cached"] as const)(
  "keeps only active durable commentary with %s run identity when retention is off",
  async (source) => {
    const container = createComposerContainer();
    const props = {
      runId: source === "explicit" ? runId : null,
      stream: source === "explicit" ? null : "Still checking.",
      persistCommentary: false,
      messages: [
        preamble("Older run's commentary.", 0, "old", "old-run"),
        user,
        preamble("Checking the result.", 2, "check"),
      ],
      queue: [
        queued("future-send", "Run this next.", 10, "waiting-reconnect", {
          sendRunId: "future-run",
          sendSubmittedAtMs: 1,
          sendAttempts: 1,
        }),
      ],
    };
    const segment: ChatStreamSegment = { text: "", ts: 1, runId };
    if (source === "cached") {
      draw(container, { ...props, messages: [user], streamSegments: [segment] });
      await flushDeferredRowPrune();
    }
    draw(container, {
      ...props,
      streamSegments: source === "segment" ? [segment] : [],
      toolMessages: source === "tool" ? [activeTool] : [],
    });
    await flushDeferredRowPrune();
    expect(content(container)).toContain("Checking the result.");
    expect(container.textContent).not.toContain("Older run's commentary.");
    draw(container, { ...props, runActive: false, runId: null, stream: null });
    await flushDeferredRowPrune();
    expect(container.textContent).not.toContain("Checking the result.");
  },
);

it("leaves unphased answers and mixed-phase narration and final text in the transcript", async () => {
  const container = createComposerContainer();
  renderChatInto(container, {
    runActive: true,
    runId,
    messages: [
      user,
      { role: "assistant", content: "Unphased answer.", timestamp: 2, runId },
      message(
        "assistant",
        [
          signedText("Checking once more.", "commentary", "check"),
          signedText("The result is ready.", "final_answer", "answer"),
        ],
        3,
        { phase: "commentary", runId },
      ),
    ],
  });
  await waitForSolid(() => {
    const text = content(container).join("\n");
    expect(text).toContain("Unphased answer.");
    expect(text).toContain("The result is ready.");
    expect(text).toContain("Checking once more.");
    expect(container.textContent?.match(/Checking once more\./g)).toHaveLength(1);
  });
});

it("announces a run preamble and its later terminal answer separately", async () => {
  const builder = vi.spyOn(chatThread, "buildCachedChatItems");
  onTestFinished(() => builder.mockRestore());
  const transcript = createTestTranscript();
  const container = createComposerContainer();
  const announcementRun = "run-announcement";
  const initialUser = createMessageGroup(
    {
      role: "user",
      content: "Start",
      __openclaw: { id: "user:announcement", idempotencyKey: "run-announcement:user" },
    },
    "user",
    { key: "group:user:announcement", timestamp: 1 },
  );
  const reading = (key: string, startedAt: number) => ({
    kind: "reading-indicator" as const,
    key,
    startedAt,
    runId: announcementRun,
    boundaryId: "send:run-announcement",
  });
  const renderItems = (items: ReturnType<typeof chatThread.buildCachedChatItems>) => {
    vi.mocked(chatThread.buildCachedChatItems).mockReturnValue(items);
    renderChatInto(container, { transcript, messages: items });
  };

  renderItems([initialUser]);
  await waitForElement(container, ".chat-virtual-row");
  const stream = {
    kind: "stream" as const,
    key: "stream:announcement",
    text: "Latest streamed narration",
    startedAt: 2,
    isStreaming: true,
    runId: announcementRun,
    boundaryId: "send:run-announcement",
  };
  renderItems([initialUser, stream, reading("reading:announcement", 2)]);

  expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe(
    "Latest streamed narration",
  );

  renderItems([
    initialUser,
    createMessageGroup(
      {
        role: "assistant",
        content: "Persisted narration while the run continues",
        runId: announcementRun,
      },
      "assistant",
      { key: "group:assistant:persisted-announcement", timestamp: 3, runId: announcementRun },
    ),
    reading("reading:persisted-announcement", 4),
  ]);

  expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe(
    "Persisted narration while the run continues",
  );

  renderItems([
    initialUser,
    { ...stream, isStreaming: false },
    createMessageGroup(
      {
        role: "toolResult",
        content: "Tool output",
        runId: announcementRun,
      },
      "tool",
      { key: "group:tool:announcement", timestamp: 3, runId: announcementRun },
    ),
    createMessageGroup(
      {
        role: "assistant",
        phase: "final_answer",
        content: "Terminal answer",
        runId: announcementRun,
      },
      "assistant",
      { key: "group:assistant:announcement", timestamp: 4, runId: announcementRun },
    ),
  ]);

  expect(container.querySelector(".chat-transcript-announcement")?.textContent).toBe(
    "Terminal answer",
  );
});

it("announces a stream's prose once it follows a media-only first snapshot", async () => {
  const builder = vi.spyOn(chatThread, "buildCachedChatItems");
  onTestFinished(() => builder.mockRestore());
  const transcript = createTestTranscript();
  const container = createComposerContainer();
  const mediaRun = "run-media-stream";
  const earlier = createMessageGroup(
    { role: "assistant", content: "Earlier answer.", runId: "run-earlier" },
    "assistant",
    { key: "group:assistant:earlier", timestamp: 1, runId: "run-earlier" },
  );
  const ask = createMessageGroup(
    {
      role: "user",
      content: "Send the report",
      __openclaw: { id: "user:media-stream", idempotencyKey: "run-media-stream:user" },
    },
    "user",
    { key: "group:user:media-stream", timestamp: 2 },
  );
  const renderItems = (items: ReturnType<typeof chatThread.buildCachedChatItems>) => {
    vi.mocked(chatThread.buildCachedChatItems).mockReturnValue(items);
    renderChatInto(container, { transcript, messages: items });
  };
  const stream = (text: string) => ({
    kind: "stream" as const,
    key: "stream:media",
    text,
    startedAt: 3,
    isStreaming: true,
    runId: mediaRun,
    boundaryId: "send:run-media-stream",
  });
  const reading = {
    kind: "reading-indicator" as const,
    key: "reading:media",
    startedAt: 3,
    runId: mediaRun,
    boundaryId: "send:run-media-stream",
  };
  const region = () => container.querySelector(".chat-transcript-announcement")?.textContent;

  renderItems([earlier, ask]);
  await waitForElement(container, ".chat-virtual-row");
  renderItems([earlier, ask, stream("MEDIA:/tmp/report.png"), reading]);
  expect(region()).toBe("");
  renderItems([earlier, ask, stream("MEDIA:/tmp/report.png\nYour report is ready."), reading]);
  expect(region()).toBe("Your report is ready.");
});

it("baselines saved history when chat opens during a media-only stream", async () => {
  const builder = vi.spyOn(chatThread, "buildCachedChatItems");
  onTestFinished(() => builder.mockRestore());
  const earlier = createMessageGroup(
    { role: "assistant", content: "Earlier answer.", runId: "run-earlier" },
    "assistant",
    { key: "group:assistant:opened-earlier", timestamp: 1, runId: "run-earlier" },
  );
  const ask = createMessageGroup(
    {
      role: "user",
      content: "Send the report",
      __openclaw: { id: "user:opened-stream", idempotencyKey: "run-opened-stream:user" },
    },
    "user",
    { key: "group:user:opened-stream", timestamp: 2 },
  );
  const stream = (text: string) => ({
    kind: "stream" as const,
    key: "stream:opened",
    text,
    startedAt: 3,
    isStreaming: true,
    runId: "run-opened-stream",
    boundaryId: "send:run-opened-stream",
  });
  const reading = {
    kind: "reading-indicator" as const,
    key: "reading:opened",
    startedAt: 3,
    runId: "run-opened-stream",
    boundaryId: "send:run-opened-stream",
  };
  const open = async () => {
    const transcript = createTestTranscript();
    const container = createComposerContainer();
    const renderItems = (items: ReturnType<typeof chatThread.buildCachedChatItems>) => {
      vi.mocked(chatThread.buildCachedChatItems).mockReturnValue(items);
      renderChatInto(container, { transcript, messages: items });
    };
    renderItems([earlier, ask, stream("MEDIA:/tmp/report.png"), reading]);
    await waitForElement(container, ".chat-virtual-row");
    const region = () => container.querySelector(".chat-transcript-announcement")?.textContent;
    return { renderItems, region };
  };

  const ended = await open();
  ended.renderItems([earlier, ask]);
  expect(ended.region()).toBe("");

  const continued = await open();
  continued.renderItems([
    earlier,
    ask,
    stream("MEDIA:/tmp/report.png\nYour report is ready."),
    reading,
  ]);
  expect(continued.region()).toBe("Your report is ready.");
});
