import { afterEach, expect, it, vi } from "vitest";
import { normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import { createProps } from "./chat-thread.test-support.ts";
import { buildCachedChatItems } from "./chat-thread.ts";
import { agentEvent, createHost, useToolStreamFakeTimers } from "./tool-stream.test-helpers.ts";
import { handleAgentEvent } from "./tool-stream.ts";

afterEach(() => vi.useRealTimers());

it.each(["text boundary", "commentary item"] as const)(
  "keeps the widget with its %s through the first later token",
  (source) => {
    useToolStreamFakeTimers();
    const host = createHost({ chatRunId: "run" });
    const emit = (seq: number, data: Record<string, unknown>) => {
      handleAgentEvent(
        host,
        agentEvent("run", seq, "tool", { ...data, name: "show_widget", toolCallId: "call" }),
      );
      vi.advanceTimersByTime(100);
    };
    const props = createProps({
      runId: "run",
      runWorking: true,
      streamStartedAt: 1,
      showToolCalls: false,
      messages: [{ role: "user", content: "Show the chart", timestamp: 1 }],
    });
    const transcript = (stream: string) =>
      buildCachedChatItems({
        ...props,
        stream,
        streamSegments: host.chatStreamSegments,
        toolMessages: host.chatToolMessages,
      }).flatMap((item): string[] =>
        item.kind === "stream"
          ? [item.text]
          : item.kind === "group"
            ? item.messages.flatMap((entry) =>
                normalizeMessage(entry.message).content.flatMap((block) =>
                  block.type === "canvas" ? [entry.key, block.preview.render] : [],
                ),
              )
            : [],
      );
    if (source === "commentary item") {
      handleAgentEvent(
        host,
        agentEvent("run", 1, "item", { kind: "preamble", itemId: "intro", progressText: "Intro" }),
      );
    }
    emit(2, { phase: "widget_preview", preview: { title: "Chart", html: "<p>3" } });
    const buffer = source === "text boundary" ? "Intro" : "";
    const input = transcript(buffer);
    expect(input).toEqual(["Intro", expect.any(String), "input"]);
    host.chatStream = buffer;
    emit(3, { phase: "start", ...(buffer ? { textLengthBeforeTool: buffer.length } : {}) });
    emit(4, {
      phase: "result",
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              kind: "canvas",
              view: {
                backend: "canvas",
                id: "cv_chart",
                url: "/__openclaw__/canvas/documents/cv_chart/index.html",
              },
              presentation: { target: "assistant_message" },
            }),
          },
        ],
      },
    });
    expect(transcript(buffer)).toEqual(["Intro", input[1], "url"]);
    expect(transcript("")).toEqual(["Intro", input[1], "url"]);
    expect(transcript("Next")).toEqual(["Intro", input[1], "url", "Next"]);
  },
);

it("uses cumulative run-scoped widget snapshots and retires them on result or cancellation", () => {
  useToolStreamFakeTimers();
  const host = createHost({ chatRunId: "run" });
  const input = (run: string, seq: number, html: string, session = "main") =>
    handleAgentEvent(
      host,
      agentEvent(
        run,
        seq,
        "tool",
        {
          phase: "widget_preview",
          name: "show_widget",
          toolCallId: "call",
          preview: { title: "Survey", html },
        },
        session,
      ),
    );
  input("run", 1, "<p>First");
  input("run", 3, "<p>First complete</p><p>Second"); // A dropped intermediate frame needs no replay.
  input("run", 2, "<p>Stale");
  input("other-run", 1, "<p>Other call");
  input("run", 4, "<p>Wrong session", "different");
  vi.advanceTimersByTime(100);
  expect(host.chatToolMessages.map((message) => message["__openclawWidgetInputPreview"])).toEqual([
    {
      identity: JSON.stringify(["run", "call"]),
      title: "Survey",
      html: "<p>First complete</p><p>Second",
    },
    { identity: JSON.stringify(["other-run", "call"]), title: "Survey", html: "<p>Other call" },
  ]);
  handleAgentEvent(
    host,
    agentEvent("run", 5, "tool", {
      phase: "result",
      name: "show_widget",
      toolCallId: "call",
      isError: true,
      result: { content: [{ type: "text", text: "Invalid script" }] },
    }),
  );
  input("run", 6, "<p>Late input");
  handleAgentEvent(host, agentEvent("other-run", 2, "lifecycle", { phase: "end", aborted: true }));
  input("other-run", 3, "<p>Late cancelled input");
  vi.advanceTimersByTime(100);
  expect(
    host.chatToolMessages.every((message) => message["__openclawWidgetInputPreview"] === undefined),
  ).toBe(true);
});
