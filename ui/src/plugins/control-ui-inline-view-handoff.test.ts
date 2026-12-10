import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createNestedToolActivity } from "../../../src/sessions/nested-tool-activity.js";
import { createInitializationContext } from "../pages/chat/chat-application-context.test-support.ts";
import { attachHistoryActivity } from "../pages/chat/chat-history-snapshot.ts";
import {
  createSessionEventState,
  emitGatewayEvent,
} from "../pages/chat/chat-state.test-support.ts";
import { settleToolBridges } from "../pages/chat/components/chat-tool-render.test-support.ts";
import { threadFixture } from "../pages/chat/components/chat-transcript-fixture.test-support.tsx";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
  threadProps,
} from "../pages/chat/components/chat-transcript.test-support.ts";
import { reconcileChatRunFromSessionRow } from "../pages/chat/run-lifecycle.ts";
import { render } from "../pages/chat/test-helpers/chat-transcript-native.tsx";
import { prepareChatHistoryFixture } from "../test-helpers/chat-activity-fixtures.ts";
import { waitForSolid } from "../test-helpers/solid-settle.ts";
import { createViewRuntime, recordReplacement } from "./control-ui-view.test-support.ts";

beforeEach(installTranscriptDomMocks);
afterEach(resetTranscriptTestDom);

const runId = "connection-run";
const sessionKey = "agent:main:main";
const prompt = {
  role: "user",
  content: "Connect the app",
  timestamp: 1,
  __openclaw: { id: "ask", seq: 1, idempotencyKey: runId + ":user" },
};

function transcriptFixture(showToolCalls: boolean) {
  const { state, request } = createSessionEventState({
    sessionKey,
    chatRunId: runId,
    chatMessages: [prompt],
  });
  // A terminal receipt is not a saved tool result. Deliver history independently.
  const pending = Promise.withResolvers<object>();
  request.mockImplementation((method: string) =>
    method === "chat.history" ? pending.promise : Promise.resolve({}),
  );
  const recording = recordReplacement("workspace", "Connection form", true);
  const { context } = createViewRuntime(recording.view, { key: "review/fixture@1" });
  const registration = context.plugins.selectedReplacement("workspace");
  Object.assign(context.plugins, {
    selectedReplacement: () => undefined,
    isLoading: () => false,
    registrations: (kind: string) => (kind === "inlineViews" ? [registration] : []),
  });
  const props = threadProps("handoff", sessionKey, [], {
    presented: true,
    showToolCalls,
    applicationContext: Object.assign(createInitializationContext(), { plugins: context.plugins }),
  });
  const { transcript, container, rerender } = threadFixture(props);
  onTestFinished(() => {
    render(null, container);
    transcript.dispose();
  });
  const draw = () => {
    Object.assign(props, {
      runId: state.chatRunId,
      runWorking: Boolean(state.chatRunId),
      messages: state.chatMessages,
      toolMessages: state.chatToolMessages,
      stream: state.chatStream,
      streamStartedAt: state.chatStreamStartedAt,
    });
    rerender();
  };
  const emit = (event: Parameters<typeof emitGatewayEvent>[1], payload: object) =>
    emitGatewayEvent(state, event, { sessionKey, runId, ...payload });
  function tool(name: string, index: number, ts = index + 2, nested = showToolCalls) {
    const toolCallId = "call-" + index;
    const args = name === "read" ? { path: "note-" + index + ".md" } : {};
    const pluginView = {
      type: "plugin_view",
      pluginId: "review",
      viewId: "fixture",
      version: 1,
      toolName: name,
      toolCallId,
      summary: "Connection controls",
      payload: {},
    };
    const result = {
      content: [{ type: "text", text: "OK" }],
      details: name === "read" ? {} : { pluginView },
    };
    emit("agent", {
      seq: index * 2 + 1,
      ts,
      stream: "tool",
      data: { phase: "start", name, toolCallId, args },
    });
    emit("agent", {
      seq: index * 2 + 2,
      ts,
      stream: "tool",
      data: { phase: "result", name, toolCallId, result },
    });
    const saved = {
      ...result,
      details:
        name === "read" ? {} : { pluginView: { ...pluginView, payload: { source: "saved" } } },
    };
    const row = nested
      ? createNestedToolActivity({
          runId,
          scopeId: "scope",
          afterEntryId: null,
          startOrder: index,
          toolCallId,
          toolName: name,
          input: args,
          result: saved,
          isError: false,
          startedAt: ts,
          timestamp: ts,
        })
      : { role: "toolResult", toolCallId, toolName: name, timestamp: ts, isError: false, ...saved };
    return { ...row, __openclaw: { id: "saved-" + index, runId, seq: index + 2 } };
  }
  return { ...recording, draw, tool, emit, state, container, transcript, pending };
}

it.each([false, true])(
  "keeps the mounted form and draft through a terminal reply (tool calls visible=%s)",
  async (showToolCalls) => {
    const f = transcriptFixture(showToolCalls);
    const result = f.tool("show_connection", 0);
    f.draw();
    f.transcript.start();
    await waitForSolid(() => expect(f.roots).toHaveLength(1));
    const input = f.roots[0]!.appendChild(document.createElement("input"));
    input.value = "Unsaved draft";
    f.emit("chat", { state: "delta", message: { role: "assistant", content: "Here are" } });
    f.draw();
    expect(input.isConnected, "streamed text").toBe(true);
    if (showToolCalls) {
      // The roster can settle the run before its assistant session.message.
      expect(
        reconcileChatRunFromSessionRow(f.state, {
          key: sessionKey,
          kind: "direct",
          lastRunId: runId,
          hasActiveRun: false,
          status: "done",
          updatedAt: 4,
        }),
      ).toBe(true);
      f.draw();
      await settleToolBridges(f.container);
      expect(input.isConnected, "roster settled while history is pending").toBe(true);
    }
    const reply = {
      role: "assistant",
      content: "Here are your controls.",
      timestamp: 4,
      stopReason: "stop",
      __openclaw: { id: "reply", seq: 3, runId },
    };
    f.emit("session.message", { hasActiveRun: false, message: reply });
    f.draw();
    await waitForSolid(() => expect(f.container.textContent).toContain(reply.content));
    expect(input.isConnected, "terminal reply while history is pending").toBe(true);
    f.pending.resolve({
      ...prepareChatHistoryFixture([prompt, result, reply]),
      sessionId: "selected-session",
    });
    f.emit("chat", { state: "final", message: reply });
    await vi.waitFor(() => expect(f.state.chatToolMessages).toHaveLength(0));
    f.draw();
    await waitForSolid(() =>
      expect(f.contexts.at(-1)?.props).toMatchObject({ payload: { source: "saved" } }),
    );
    expect(f.container.querySelectorAll("[data-plugin-inline-view]")).toHaveLength(1);
    expect(f.container.querySelector("[data-plugin-inline-view] input")).toBe(input);
    expect(input.value).toBe("Unsaved draft");
    expect(f.mount).toHaveBeenCalledOnce();
    expect(f.dispose).not.toHaveBeenCalled();
    expect(f.contexts[0]!.signal.aborted).toBe(false);
  },
);

it.each([false, true])(
  "places each emitting tool above its own view in a card-only turn, live and from history (nested=%s)",
  async (nested) => {
    const f = transcriptFixture(true);
    // Consecutive calls can share a timestamp; their invocation, not the clock, owns the view.
    const parallel = ["show_connection", "show_details"];
    const rows = [
      f.tool("read", 0),
      f.tool("read", 1),
      ...(nested
        ? []
        : [
            {
              role: "assistant",
              timestamp: 4,
              __openclaw: { id: "calls", runId },
              content: parallel.map((name, index) => ({
                type: "toolCall",
                id: "call-" + (index + 2),
                name,
                arguments: {},
              })),
            },
          ]),
      ...parallel.map((name, index) => f.tool(name, index + 2, 4, nested)),
    ];
    f.draw();
    f.transcript.start();
    await waitForSolid(() => expect(f.roots).toHaveLength(2));
    const order = async () => {
      await settleToolBridges(f.container);
      return Array.from(
        f.container.querySelectorAll(
          '.chat-activity-group__summary[aria-expanded="false"], .chat-tool-row__title, [data-plugin-inline-view], .chat-group.assistant .chat-group-footer__meta',
        ),
        (node) =>
          node.getAttribute("data-plugin-inline-view") ??
          (node.matches(".chat-group-footer__meta") ? "footer" : node.textContent?.trim()),
      );
    };
    const live = await order();
    const history = prepareChatHistoryFixture([prompt, ...rows]);
    f.state.chatMessages = attachHistoryActivity(history).messages.slice(0, -1);
    f.emit("chat", { state: "final" });
    f.draw();
    const terminal = await order();
    f.pending.resolve({ ...history, sessionId: "selected-session" });
    await vi.waitFor(() => expect(f.state.chatToolMessages).toHaveLength(0));
    f.draw();
    const expected = ["Read files", "Show Connection", "call-2", "Show Details", "call-3"];
    expect({ live, terminal, saved: await order() }).toEqual({
      live: expected,
      terminal: [...expected, "footer"],
      saved: [...expected, "footer"],
    });
    expect(f.mount).toHaveBeenCalledTimes(2);
    expect(f.dispose).not.toHaveBeenCalled();
  },
);
