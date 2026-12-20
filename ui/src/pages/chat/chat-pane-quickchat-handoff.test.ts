/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { loadChatHistory } from "./chat-history.ts";
import { createMountedPanes } from "./chat-pane-mounted.test-support.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";

beforeEach(installTranscriptDomMocks);
afterEach(() => {
  vi.restoreAllMocks();
  resetTranscriptTestDom();
});

it.each(["completed", "running", "changed-detail", "changed-session", "ordinary"])(
  "delivers only the explicitly handed-off detached reply: %s",
  async (scenario) => {
    const runId = "quickchat-run";
    const key = "agent:research:main";
    const receipt = {
      runId,
      status: "ok",
      payloads: [
        {
          text: "323",
          ...(scenario === "ordinary" ? {} : { btw: { question: "What is 17 * 19?" } }),
        },
      ],
    };
    const pending = createDeferred<typeof receipt>();
    const wait = vi.fn((_method: string, _params: unknown) =>
      scenario === "completed" ? receipt : pending.promise,
    );
    const { pane } = createMountedPanes(
      [
        {
          key,
          agentId: "research",
          sessionId: "research-transcript",
          kind: "direct",
          updatedAt: 1,
        },
      ],
      "research",
      undefined,
      { "agent.wait": wait },
    );
    Object.assign(pane, { sessionKey: key, routeQuickChatRunId: runId, active: true });
    pane.start();
    pane.commitRender();
    expect(pane.conversationPresented).toBe(true);
    await loadChatHistory(pane.state, { deferBranches: true });
    pane.commitRender();
    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(1));
    expect(wait.mock.calls[0]?.slice(0, 2)).toEqual(["agent.wait", { runId, timeoutMs: 10_000 }]);
    const state = pane.state;
    const replacement = { kind: "markdown" as const, content: "A newer detail" };
    if (scenario === "changed-detail") {
      state.handleOpenSidebar(replacement);
    }
    if (scenario === "changed-session") {
      state.currentSessionId = "replacement-transcript";
    }
    pending.resolve(receipt);
    if (["completed", "running"].includes(scenario)) {
      await vi.waitFor(() =>
        expect(state.sidebarContent).toEqual({
          kind: "markdown",
          content: "> What is 17 * 19?\n\n323",
        }),
      );
    } else {
      await pending.promise;
      await new Promise((resolve) => window.setTimeout(resolve, 0));
      expect(state.sidebarContent).toEqual(scenario === "changed-detail" ? replacement : null);
    }
    expect(state.chatMessages).toEqual([]);
  },
);
