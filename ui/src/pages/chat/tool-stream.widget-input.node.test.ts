import { afterEach, expect, it, vi } from "vitest";
import { normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import { createProps } from "./chat-thread.test-support.ts";
import { buildCachedChatItems } from "./chat-thread.ts";
import { agentEvent, createHost, useToolStreamFakeTimers } from "./tool-stream.test-helpers.ts";
import { handleAgentEvent } from "./tool-stream.ts";

afterEach(() => vi.useRealTimers());

it("keeps a live widget after its prose with one key from partial input to document", () => {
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
    buildCachedChatItems({ ...props, stream, toolMessages: host.chatToolMessages }).flatMap(
      (item): string[] =>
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
  emit(1, { phase: "widget_preview", preview: { title: "Chart", html: "<p>3" } });
  const input = transcript("Intro");
  expect(input).toEqual(["Intro", expect.any(String), "input"]);
  emit(2, {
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
  expect(transcript("Intro")).toEqual(["Intro", input[1], "url"]);
  expect(transcript("")).toEqual([input[1], "url"]);
  // The first token of the next paragraph uses the cached stream-onset projection.
  expect(transcript("Next")).toEqual(["Next", input[1], "url"]);
});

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
