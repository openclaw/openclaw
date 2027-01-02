/* @vitest-environment jsdom */
import { expect, it, onTestFinished, vi } from "vitest";
import type { OpenClawCanvasWidgetView } from "../../../components/canvas-widget-view.tsx";
import { createApplicationContextProvider } from "../../../test-helpers/application-context.ts";
import { mountSolid } from "../../../test-helpers/solid-render.tsx";
import { waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { createInitializationContext } from "../chat-application-context.test-support.ts";
import { queued } from "../chat-thread-fixtures.test-support.ts";
import { createTestTranscript } from "../chat-view.test-helpers.ts";
import { render, renderChatThread } from "../test-helpers/chat-transcript-native.tsx";
import { agentEvent, createHost, useToolStreamFakeTimers } from "../tool-stream.test-helpers.ts";
import { handleAgentEvent } from "../tool-stream.ts";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";
import { settleToolBridges } from "./chat-tool-render.test-support.ts";
import { threadProps, useTranscriptDom } from "./chat-transcript.test-support.ts";
import { ChatWorkingIndicator } from "./chat-working-indicator.tsx";

useTranscriptDom();

function mountThread(id: string, overrides: Partial<ChatThreadProps> = {}) {
  const container = document.body.appendChild(
    overrides.applicationContext
      ? createApplicationContextProvider(overrides.applicationContext)
      : document.createElement("div"),
  );
  const transcript = createTestTranscript();
  onTestFinished(() => {
    render(null, container);
    transcript.dispose();
    container.remove();
  });
  const props: ChatThreadProps = {
    ...threadProps(id, "agent:main:main", [{ role: "user", content: "Check this", timestamp: 1 }]),
    chatBubbleMode: true,
    runActive: true,
    runWorking: true,
    runId: "bubble-run",
    stream: "Here is the first part",
    streamStartedAt: 2,
    ...overrides,
  };
  const draw = () => {
    render(renderChatThread(props, transcript), container);
    transcript.update();
  };
  render(renderChatThread(props, transcript), container);
  transcript.start();
  transcript.update();
  const find = (selector: string) => container.querySelector(selector);
  return { container, props, draw, find };
}

it("switches between bubble disclosure and inline work without losing the status", () => {
  const options = { bubbleMode: true, startupLabel: "Starting model", outputTokens: 42 };
  const part = { kind: "reading-indicator" as const, key: "status", startedAt: 1 };
  const view = mountSolid(ChatWorkingIndicator, {
    part,
    options,
  });
  onTestFinished(view.dispose);
  const query = (selector: string) => view.container.querySelector(selector);
  expect(query("details.chat-bubble-activity")).not.toBeNull();
  view.update({ part, options: { ...options, bubbleMode: false } });
  expect(query(".chat-bubble-activity")).toBeNull();
  expect(query(".chat-working-indicator")?.textContent).toContain("Starting model");
});

it("keeps approval actionable instead of quiet bubble dots", () => {
  const { container, dispose } = mountSolid(ChatWorkingIndicator, {
    part: { kind: "reading-indicator", key: "approval", startedAt: 1 },
    options: { bubbleMode: true, waitingApproval: true },
  });
  onTestFinished(dispose);
  expect(container.querySelector("summary")?.textContent).toContain("Waiting for approval");
  expect(container.querySelector("summary .chat-bubble-dots")).toBeNull();
  expect(container.querySelector("svg")).toBeNull();
});

it("renders unfinished widget input through the transcript with tool details hidden", async () => {
  const applicationContext = createInitializationContext();
  const host = createHost({ chatRunId: "bubble-run" });
  const receive = (seq: number, data: Record<string, unknown>) => {
    useToolStreamFakeTimers();
    handleAgentEvent(
      host,
      agentEvent("bubble-run", seq, "tool", {
        name: "show_widget",
        toolCallId: "survey",
        ...data,
      }),
    );
    vi.advanceTimersByTime(100);
    vi.useRealTimers();
  };
  const first = { title: "Survey", html: "<h2>Survey</h2>" };
  receive(1, { phase: "widget_preview", preview: first });
  const { container, props, draw, find } = mountThread("widget-input", {
    sessionKey: "main",
    applicationContext,
    stream: null,
    showToolCalls: false,
    toolMessages: host.chatToolMessages,
  });
  const widget = () =>
    container.querySelector<OpenClawCanvasWidgetView>("openclaw-canvas-widget-view");
  await settleToolBridges(container);
  await waitForSolid(() => expect(widget()?.inputPreview).toEqual(first));
  const original = widget();
  const next = { title: "Survey", html: "<h2>Survey</h2><p>24 sites</p>" };
  receive(2, { phase: "widget_preview", preview: next });
  props.toolMessages = host.chatToolMessages;
  draw();
  await waitForSolid(() => expect(widget()?.inputPreview).toEqual(next));
  expect(widget()).toBe(original);
  expect(find("[data-widget-actions]")).toBeNull();
  props.mediaReadAllowed = false;
  draw();
  await waitForSolid(() => expect(widget()).toBeNull());
  expect(find('[data-content-kind="widget-input"]')).not.toBeNull();
  props.mediaReadAllowed = true;
  receive(3, {
    phase: "result",
    isError: true,
    result: { content: [{ type: "text", text: "Invalid script" }] },
  });
  props.toolMessages = host.chatToolMessages;
  draw();
  await waitForSolid(() => expect(find('[data-content-kind="widget-input"]')).toBeNull());
});

it.each(["run-b", undefined])(
  "keeps live tool status separate from a pending interrupt (%s)",
  async (sendRunId) => {
    const host = createHost({ chatRunId: "run-a" });
    useToolStreamFakeTimers();
    handleAgentEvent(
      host,
      agentEvent("run-a", 1, "tool", {
        phase: "start",
        name: "read",
        toolCallId: "read-a",
      }),
    );
    vi.advanceTimersByTime(100);
    vi.useRealTimers();

    const { container, props, draw, find } = mountThread("bubble-interrupt", {
      sessionKey: "main",
      runId: "run-a",
      stream: null,
      showToolCalls: true,
      toolMessages: host.chatToolMessages,
    });
    const dots = () => find(".chat-activity-group--working .chat-bubble-dots--working");
    const disclosure = () => find("details.chat-bubble-activity--working");
    await settleToolBridges(container);
    expect(dots()).not.toBeNull();
    expect(disclosure()).toBeNull();

    props.queue = [
      queued("interrupt-b", "New user input", Date.now(), "sending", {
        sendRunId,
        sendAttempts: 1,
        queueMode: "interrupt",
      }),
    ];
    draw();
    await settleToolBridges(container);
    const input = Array.from(container.querySelectorAll(".chat-text")).find(
      (node) => node.textContent?.trim() === "New user input",
    );
    expect(input).toBeDefined();
    expect(dots()).not.toBeNull();
    expect(disclosure()).not.toBeNull();
    expect(dots()!.compareDocumentPosition(input!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(
      input!.compareDocumentPosition(disclosure()!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    props.runId = "run-b";
    props.queue = [];
    draw();
    await settleToolBridges(container);
    expect(find(".chat-activity-group--working")).toBeNull();
    expect(disclosure()).not.toBeNull();

    props.runActive = false;
    props.runWorking = false;
    draw();
    await settleToolBridges(container);
    expect(dots()).toBeNull();
    expect(disclosure()).toBeNull();
  },
);
