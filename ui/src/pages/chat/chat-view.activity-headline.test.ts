/* @vitest-environment jsdom */

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AgentActivityItem } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { createComposerContainer } from "./chat-composer.test-support.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { applyChatPendingInputs } from "./chat-pending-inputs.ts";
import { nativeMessage, queued } from "./chat-thread-fixtures.test-support.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { createTestTranscript, disposeChatView, renderChatInto } from "./chat-view.test-helpers.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import { saveChatSessionScrollPosition } from "./scroll.ts";

let container: ReturnType<typeof createComposerContainer>;
let transcript: ReturnType<typeof createTestTranscript>;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  installTranscriptDomMocks();
  container = createComposerContainer();
  transcript = createTestTranscript();
});
afterEach(() => {
  disposeChatView(container);
  transcript.dispose();
  resetChatViewState();
  resetTranscriptTestDom();
  vi.useRealTimers();
});

const runId = "active-run";
const user = nativeMessage("user", "Read the workspace files.", 1, {
  id: "user-request",
  idempotencyKey: runId + ":user",
});

function tool(
  id: string,
  title: string,
  status: AgentActivityItem["status"] = "running",
  owner = runId,
  timestamp = 2,
) {
  const calls = ["prior-" + id, id];
  return {
    role: "assistant",
    runId: owner,
    timestamp,
    __openclaw: { id: "tool-" + id, runId: owner },
    content: calls.map((callId, index) => ({
      type: "toolCall",
      id: callId,
      name: "read",
      arguments: { path: "/repo/" + (index ? id : "prior") + ".ts" },
    })),
    activity: calls.map((callId, index): AgentActivityItem => ({
      itemId: callId,
      toolCallId: callId,
      kind: "tool",
      name: "read",
      title: index ? title : "Prior file",
      status: index ? status : "completed",
      phase: index && status === "running" ? "start" : "end",
    })),
  };
}

const texts = (selector: string) =>
  Array.from(container.querySelectorAll(selector), (node) => node.textContent);
const labels = () => texts(".chat-activity-group__label");
const expectLabels = (expected: string[]) => expect(labels()).toEqual(expected);
const first = (status: AgentActivityItem["status"] = "running") =>
  tool("first", "Inspect the first file", status);

function draw(messages: unknown[], overrides: Partial<Parameters<typeof renderChatInto>[1]> = {}) {
  renderChatInto(container, {
    transcript,
    messages,
    runActive: true,
    runId,
    streamStartedAt: 1,
    ...overrides,
  });
}

it("inserts tool activity without detaching the working indicator", async () => {
  const intro = nativeMessage("assistant", "Checking files.", 2, { id: "intro", runId });
  draw([user, intro]);
  await waitForSolid(() =>
    expect(container.querySelector(".chat-working-indicator")).not.toBeNull(),
  );
  const indicator = container.querySelector(".chat-working-indicator")!;
  const observer = new MutationObserver(() => {});
  observer.observe(indicator.parentElement!, { childList: true });
  draw([user, intro, tool("next", "Inspect file", "running", runId, 3)]);
  const changes = observer.takeRecords();
  observer.disconnect();
  expect(indicator.previousElementSibling?.classList.contains("chat-activity-group")).toBe(true);
  expect(container.querySelector(".chat-working-indicator")).toBe(indicator);
  for (const change of changes) {
    expect(change.removedNodes).not.toContain(indicator);
  }
});

it("limits live copy to the newest activity group in the active run, not history or another run", async () => {
  transcript = createTestTranscript("activity-headline-history");
  saveChatSessionScrollPosition("activity-headline-history", "main", {
    scrollTop: 0,
    anchorToEnd: false,
  });
  draw(
    [
      tool("history", "Historical file", "completed", "old-run", 0),
      user,
      tool("earlier", "Earlier active file", "completed"),
      {
        role: "assistant",
        content: "Now inspect the next file.",
        phase: "commentary",
        runId,
        timestamp: 3,
        __openclaw: { id: "commentary", runId },
      },
      tool("latest", "Latest active file", "running", runId, 4),
      nativeMessage("user", "A separate request.", 5, {
        id: "peer-user",
        idempotencyKey: "peer-run:user",
      }),
      tool("peer", "Peer run file", "running", "peer-run", 6),
    ],
    { persistCommentary: true },
  );
  await waitForSolid(() =>
    expect(texts(".chat-activity-group__label--live")).toEqual(["Reading latest.ts"]),
  );
  expectLabels(["Read files", "Read files", "Reading latest.ts", "Reading files"]);
});

it.each(["end", "session", "run", "connection"] as const)(
  "does not carry a pending title across a %s scope change",
  async (scope) => {
    draw([user, first()]);
    await waitForSolid(() => expectLabels(["Reading first.ts"]));
    vi.advanceTimersByTime(100);
    const messages = [
      user,
      first("completed"),
      tool("next", "Stale pending file", "running", runId, 3),
    ];
    draw(messages);
    expectLabels(["Read first.ts"]);
    if (scope === "end") {
      draw(messages, { runActive: false, runId: null });
      expect(container.querySelector(".chat-activity-group__label--live")).toBeNull();
      expectLabels(["Reading files"]);
      vi.advanceTimersByTime(3_000);
      expectLabels(["Reading files"]);
      expect(container.textContent).not.toContain("Reading next.ts");
      return;
    }
    const owner = scope === "run" ? "replacement-run" : runId;
    draw(
      [
        { ...user, __openclaw: { ...user["__openclaw"], idempotencyKey: owner + ":user" } },
        tool("first", "Inspect the first file", "completed", owner),
        tool("fresh", "Fresh scope file", "running", owner, 4),
      ],
      {
        runId: owner,
        ...(scope === "session" ? { sessionKey: "agent:main:other" } : {}),
        ...(scope === "connection" ? { connectionEpoch: 2 } : {}),
      },
    );
    await waitForSolid(() => expectLabels(["Reading fresh.ts"]));
    vi.advanceTimersByTime(3_000);
    expectLabels(["Reading fresh.ts"]);
  },
);

it.each(["server", "session", "second session"])(
  "keeps the command mounted across a %s correction receipt before target metadata",
  async (source) => {
    const prior =
      source === "second session"
        ? [
            user,
            nativeMessage("user", "Earlier update", 1, {
              id: "earlier",
              seq: 1,
              idempotencyKey: "earlier:user",
              steerTargetRunId: runId,
            }),
          ]
        : [user];
    const target = "correction";
    const correction = nativeMessage("user", "Focus on search.", 3, {
      id: "pending:correction",
      idempotencyKey: `${target}:user`,
    });
    const call = {
      type: "toolCall",
      id: "check",
      name: "exec",
      arguments: { command: "node check.cjs" },
    };
    const completed = {
      role: "assistant",
      timestamp: 2,
      runId,
      content: [call],
      activity: [
        {
          itemId: call.id,
          toolCallId: call.id,
          name: call.name,
          kind: "tool",
          title: "Run command",
          phase: "end",
          status: "completed",
        },
      ],
      __openclaw: { id: "command", runId, seq: 2 },
    };
    const historyState = makeChatHost({ currentSessionId: "steer-session" });
    applyChatPendingInputs(historyState, {
      total: 1,
      items: [
        {
          id: target,
          runId: target,
          state: "queued",
          acceptedAt: 3,
          message: correction,
          steerNow: { status: "blocked", tools: ["exec"] },
        },
      ],
    });
    if (source !== "server") {
      const queue = [
        queued(target, correction.content, 3, "sending", {
          queueMode: "steer",
          sendRunId: target,
          sendAttempts: 1,
          displayTargetRunId: null,
          waitingForInjection: true,
        }),
      ];
      draw(prior, { runId: null, queue });
      draw([...prior, completed], { queue });
    } else {
      draw([...prior, completed], { historyState });
    }
    const headline = () => container.querySelector(".chat-activity-group__label--live");
    await waitForSolid(() => expect(headline()?.textContent).toContain("node check.cjs"));
    const before = headline();
    const expectProgressAfterCorrection = () => {
      const bubble = Array.from(container.querySelectorAll(".chat-group.user .chat-bubble")).find(
        (element) => element.textContent?.includes(correction.content),
      );
      const progress = container.querySelector(".chat-working-indicator");
      expect(
        bubble &&
          progress &&
          bubble.compareDocumentPosition(progress) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    };
    expectProgressAfterCorrection();
    expect(container.querySelector('.chat-bubble[aria-busy="true"]')?.textContent).toContain(
      "Focus on search.",
    );
    if (source !== "server") {
      const acknowledged = nativeMessage("user", correction.content, 3, {
        kind: "pending-send",
        state: "sending",
        awaitingInjection: true,
        idempotencyKey: `${target}:user`,
      });
      draw([...prior, completed, acknowledged]);
      expectProgressAfterCorrection();
      expect(headline()).toBe(before);
      expect(container.querySelector('.chat-bubble[aria-busy="true"]')?.textContent).toContain(
        correction.content,
      );
    }
    const received = nativeMessage("user", "Focus on search.", 3, {
      id: "received",
      seq: 3,
      idempotencyKey: `${target}:user`,
    });
    draw([...prior, completed, received]);
    await waitForSolid(() =>
      expect(container.querySelector('[data-entry-id="received"]')).not.toBeNull(),
    );
    expectProgressAfterCorrection();
    expect(headline()).toBe(before);
    expect(container.querySelector('[data-entry-id="received"]')?.hasAttribute("aria-busy")).toBe(
      false,
    );
    const saved = {
      ...received,
      __openclaw: { ...received["__openclaw"], steerTargetRunId: runId },
    };
    draw([...prior, completed, saved]);
    expectProgressAfterCorrection();
    expect(headline()).toBe(before);
    expect(headline()?.textContent).toContain("node check.cjs");
  },
);
