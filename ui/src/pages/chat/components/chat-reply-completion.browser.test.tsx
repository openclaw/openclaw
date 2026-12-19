import { expect, it, vi } from "vitest";
import { loadStreamingMarkdown } from "../../../components/markdown-live-loader.ts";
import { mountSolid } from "../../../test-helpers/solid-render.tsx";
import type { AgentRunFrameRenderItem } from "../chat-agent-run-grouping.ts";
import { AgentRunFrame } from "./chat-agent-run-frame.tsx";
import {
  createTranscriptMessageElements,
  TranscriptMessageElementsContext,
} from "./chat-transcript-message-elements.ts";

const source = "| Name | Qty |\n|---|---|\n| **Apples** | 2 |";
const largePlainText = "Apples".padEnd(40_001, "a");
it.each([
  { name: "the same table", live: source, content: source, selector: "strong" },
  {
    name: "the same oversized text",
    live: largePlainText,
    content: largePlainText,
    selector: ".markdown-plain-text-source",
  },
  { name: "a correction", live: source, content: "Corrected **answer**", selector: "strong" },
])("finishes a live reply with $name", async ({ live, content, selector }) => {
  await loadStreamingMarkdown();
  const elements = createTranscriptMessageElements(() => undefined);
  const onReply = vi.fn();
  const initial: AgentRunFrameRenderItem = {
    kind: "agent-run-frame",
    key: "frame",
    runId: "run",
    boundaryId: "turn",
    outcome: { kind: "active" },
    parts: [
      {
        kind: "stream-run",
        key: "stream",
        runId: "run",
        parts: [
          {
            kind: "stream",
            key: "live",
            runId: "run",
            text: live,
            startedAt: 1,
            isStreaming: true,
          },
        ],
      },
    ],
  };
  const view = mountSolid(
    (props: { frame: AgentRunFrameRenderItem }) => (
      <TranscriptMessageElementsContext value={elements}>
        <AgentRunFrame
          frame={props.frame}
          options={{
            streamOptions: {},
            partDependencies: (part) => [part],
            renderGroupOptions: () => ({ showReasoning: false, onReply }),
            isWorkExpanded: () => false,
            onToggleWork: () => {},
          }}
        />
      </TranscriptMessageElementsContext>
    ),
    { frame: initial },
    document.body.appendChild(document.createElement("div")),
  );
  try {
    const bubble = view.container.querySelector(".chat-bubble.streaming")!;
    const selected = bubble.querySelector(selector)!;
    const text = [...selected.childNodes].find((node) => node instanceof Text)!;
    const selection = window.getSelection()!;
    selection.setBaseAndExtent(text, 0, text, "Apples".length);
    expect(selection.toString()).toBe("Apples");
    const stream = initial.parts[0];
    if (stream?.kind !== "stream-run") {
      throw new Error("Expected a live reply");
    }
    const working = {
      ...initial,
      parts: [
        {
          ...stream,
          parts: [
            ...stream.parts,
            { kind: "reading-indicator" as const, key: "live", startedAt: 1, runId: "run" },
          ],
        },
      ],
    };
    view.update({ frame: working });
    expect(view.container.querySelectorAll(".chat-bubble")).toHaveLength(2);
    expect(view.container.querySelectorAll(selector)).toHaveLength(1);
    expect(selection.toString()).toBe("Apples");
    view.update({ frame: initial });
    expect(view.container.querySelector(".chat-bubble.streaming")).toBe(bubble);
    expect(selection.toString()).toBe("Apples");
    view.update({ frame: working });
    const item = {
      key: "final",
      hasVisibleContent: true,
      message: {
        role: "assistant",
        content,
        timestamp: 2,
        __openclaw: { id: "answer", runId: "run" },
      },
    };
    const completed: AgentRunFrameRenderItem = {
      ...initial,
      outcome: { kind: "completed", actionOwner: item },
      parts: [
        {
          kind: "group",
          role: "assistant",
          key: "answer-group",
          runId: "run",
          isStreaming: false,
          visibleContent: "text",
          timestamp: 2,
          messages: [item],
        },
      ],
    };
    // The Gateway can publish the saved row before the chat final event.
    view.update({ frame: { ...completed, outcome: initial.outcome } });
    if (content === live) {
      expect(view.container.querySelector('.chat-bubble[data-message-id="final"]')).toBe(bubble);
      expect(selection.toString()).toBe("Apples");
    }
    view.update({ frame: completed });
    const final = view.container.querySelector('.chat-bubble[data-message-id="final"]')!;
    expect(final.classList.contains("streaming")).toBe(false);
    expect(elements.elements.has("live")).toBe(false);
    expect(elements.elements.get("final")).toBe(final);
    if (content === live) {
      expect(final).toBe(bubble);
      expect(final.querySelector(selector)).toBe(selected);
      expect(selection.toString()).toBe("Apples");
    } else {
      expect(final.textContent).toContain("Corrected answer");
      expect(final.querySelector("table")).toBeNull();
    }
    view.container
      .querySelector<HTMLButtonElement>('button[aria-label="Reply to message"]')!
      .click();
    expect(onReply.mock.calls[0]?.[0]).toMatchObject({
      sourceMessageId: "answer",
      text: content.slice(0, 500),
    });
    const group = completed.parts[0]!;
    if (group.kind !== "group") {
      throw new Error("Expected an answer group");
    }
    const extra = {
      ...item,
      key: "next",
      message: { role: "assistant", content: "Another message" },
    };
    view.update({ frame: { ...completed, parts: [{ ...group, messages: [item, extra] }] } });
    expect(view.container.querySelectorAll(".chat-bubble")).toHaveLength(2);
    expect(elements.elements.get("next")?.textContent).toContain("Another message");
  } finally {
    view.dispose();
    view.container.remove();
    expect(elements.elements.size).toBe(0);
  }
});
