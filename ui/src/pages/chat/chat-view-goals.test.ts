/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSessionGoalFixture } from "../../../../src/gateway/session-goal.test-support.js";
import type { GatewaySessionRow } from "../../api/types.ts";
import "./components/chat-composer-goal.tsx";
import type { ChatGoalActionHandler } from "../../lib/chat/chat-types.ts";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import {
  createComposerQuestionPrompt,
  createComposerContainer,
} from "./chat-composer.test-support.ts";
import { resetChatViewState } from "./chat-view-state.test-support.ts";
import { renderChatInto as renderNativeChatInto } from "./chat-view.test-helpers.ts";
import {
  installTranscriptDomMocks,
  resetTranscriptTestDom,
} from "./components/chat-transcript.test-support.ts";
import { currentInlineSessionApproval } from "./session-approval-projection.ts";

let container: HTMLElement;
let onGoalAction = vi.fn<ChatGoalActionHandler>();
beforeEach(() => {
  installTranscriptDomMocks();
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  container = createComposerContainer();
  onGoalAction = vi.fn<ChatGoalActionHandler>();
});

afterEach(() => {
  resetChatViewState();
  resetTranscriptTestDom();
});

function renderChat(overrides: Parameters<typeof renderNativeChatInto>[1] = {}) {
  renderNativeChatInto(container, { currentSessionId: "goal-session", onGoalAction, ...overrides });
}

const objective = "Land the web goal UI";
const pauseReason = "Paused after an error. Resume to continue.";
const goalPart = (part: string) => container.querySelector(`.agent-chat__goal-${part}`);
const text = (part: string) => goalPart(part)?.textContent;
const button = (label: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

type Goal = Partial<NonNullable<GatewaySessionRow["goal"]>>;
function renderGoal(goal: Goal = {}, props: Parameters<typeof renderChat>[0] = {}) {
  const selectedSession: GatewaySessionRow = {
    key: "main",
    sessionId: "goal-session",
    kind: "direct",
    updatedAt: 2,
    goalRunState: "continuing",
    goal: createSessionGoalFixture("goal-1", objective, {
      createdAt: Date.now() - 15_000,
      updatedAt: 2,
      tokenStart: 100,
      tokensUsed: 12_400,
      tokenBudget: 50_000,
      ...goal,
    }),
  };
  renderChat({ ...props, selectedSession });
}

describe("active goal hold labels", () => {
  const question = {
    ...createComposerQuestionPrompt("question", "Which checklist?"),
    sessionKey: "main",
  };
  const approval = {
    id: "approval",
    kind: "exec" as const,
    createdAtMs: 1,
    expiresAtMs: Date.now() + 60_000,
    request: { command: "echo check", sessionKey: "main" },
  };
  const review = { id: "review", runId: "review-run", canContinue: true };
  const waiting = {
    key: "main",
    sessionId: "goal-session",
    kind: "direct" as const,
    goal: createSessionGoalFixture("goal-1", objective),
    goalRunState: "waiting" as const,
    goalWaitingChildren: 3,
    yieldWaitReasons: ["background-command", "message"] as const,
  };
  type Props = NonNullable<Parameters<typeof renderChat>[0]>;
  const cases: [Partial<GatewaySessionRow>, Props, string][] = [
    [{}, {}, "Waiting for 3 subagents"],
    [{ goalWaitingChildren: 1 }, {}, "Waiting for 1 subagent"],
    [{ goalWaitingChildren: undefined }, {}, "Waiting for a background command"],
    [
      { goalWaitingChildren: undefined, yieldWaitReasons: ["message"] },
      {},
      "Waiting for a message",
    ],
    [{ goalWaitingChildren: undefined, yieldWaitReasons: [] }, {}, "Waiting"],
    [{ goalRunState: "continuing" }, {}, "Continuing"],
    [
      { goalRunState: "idle", goalWaitingChildren: undefined, yieldWaitReasons: [] },
      {},
      "Paused until next reply",
    ],
    [{ goalRunState: "continuing" }, { waitingApproval: true }, "Waiting for approval"],
    [{ goalRunState: "idle" }, { inlineApproval: approval }, "Waiting for approval"],
    [
      { goalRunState: "continuing" },
      { gatewayQuestionPrompts: [question], inlineApproval: approval },
      "Waiting for your answer",
    ],
    [
      { goalRunState: "idle", providerReview: review },
      { gatewayQuestionPrompts: [question], inlineApproval: approval },
      "Session paused as a precaution",
    ],
    [{ providerReview: { ...review, canContinue: false } }, {}, "Session stopped as a precaution"],
    [
      { goalRunState: "continuing" },
      {
        gatewayQuestionPrompts: [{ ...question, sessionKey: "child" }],
        gatewayQuestionSources: new Map([[question.id, "Helper"]]),
      },
      "Continuing",
    ],
    [
      { goalRunState: "continuing" },
      { inlineApproval: { ...approval, sourceSessionKey: "agent:main:subagent:child" } },
      "Continuing",
    ],
    [
      { key: "global", kind: "global", agentId: "main", goalRunState: "idle" },
      {
        sessionKey: "global",
        currentAgentId: "main",
        inlineApproval: { ...approval, sourceSessionKey: "agent:main:global" },
      },
      "Waiting for approval",
    ],
    [
      { goal: { ...waiting.goal, status: "paused" }, providerReview: review },
      { waitingApproval: true },
      "Goal paused",
    ],
  ];
  it.each(cases)("shows reason row %#", async (row, props, label) => {
    const { inlineApproval, ...rest } = props;
    const selectedSession = { ...waiting, yieldWaitReasons: [...waiting.yieldWaitReasons], ...row };
    renderChat({
      ...rest,
      selectedSession,
      ...currentInlineSessionApproval(
        {
          sessionKey: selectedSession.key,
          client: null,
          connectionEpoch: 1,
          chatSessionApprovalQueue: inlineApproval ? [inlineApproval] : [],
        },
        "main",
        undefined,
        () => false,
      ),
    });
    await waitForSolid(() => expect(text("label")).toBe(label));
    expect(
      container.querySelector('.agent-chat__goal[role="group"]')?.getAttribute("aria-label"),
    ).toContain(label);
  });
});

it.each([true, false])(
  "renders goal details and gates actions when connected=%s",
  async (connected) => {
    renderGoal({}, { connected });
    await waitForSolid(() => expect(goalPart("label")).not.toBeNull());
    const goal = container.querySelector(".agent-chat__goal");
    expect(goalPart("label")).toMatchObject({ textContent: "Continuing" });
    expect(goalPart("objective")).toMatchObject({ textContent: objective });
    expect(goalPart("elapsed")).toMatchObject({ textContent: "15s" });
    expect(goal?.getAttribute("aria-label")).toBe("Continuing (12k/50k): Land the web goal UI");
    expect(goal?.closest(".agent-chat__goal-float")).not.toBeNull();
    expect(button("Resume goal")).toBeNull();
    if (connected) {
      button("Pause goal")?.click();
      button("Clear goal")?.click();
      expect(onGoalAction).toHaveBeenNthCalledWith(1, "goal-1", "pause");
      expect(onGoalAction).toHaveBeenNthCalledWith(2, "goal-1", "clear");
    } else {
      expect(button("Pause goal")).toBeNull();
    }
    expect(goalPart("detail")?.getAttribute("aria-hidden")).toBe("true");
    const toggle = button("Show goal details");
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    toggle?.click();
    renderGoal({ lastStatusNote: "Waiting for CI" }, { connected });
    expect(container.querySelector(".agent-chat__goal")).toBe(goal);
    const detail = goalPart("detail");
    expect(detail?.getAttribute("aria-hidden")).toBe("false");
    expect(text("detail-objective")).toBe(objective);
    expect(text("detail-note")).toBe("Waiting for CI");
    expect(
      Array.from(goalPart("detail-meta")?.querySelectorAll(":scope > span") ?? [], (element) =>
        element.textContent?.trim(),
      ),
    ).toEqual(["12k/50k", "·", "15s"]);
    expect(button("Hide goal details")?.getAttribute("aria-expanded")).toBe("true");
    renderGoal({ id: "goal-2" }, { connected });
    expect(button("Show goal details")?.getAttribute("aria-expanded")).toBe("false");
    if (connected) {
      button("Pause goal")?.click();
      expect(onGoalAction).toHaveBeenLastCalledWith("goal-2", "pause");
    }
  },
);

it("exposes the pause reason in a keyboard-accessible tooltip and freezes elapsed time", async () => {
  const now = Date.now();
  renderGoal({ createdAt: now - 60_000 });
  await waitForSolid(() => expect(goalPart("icon")).not.toBeNull());
  const runningIcon = goalPart("icon")?.innerHTML;

  renderGoal({
    createdAt: now - 60_000,
    status: "paused",
    pausedAt: now - 10_000,
    lastStatusNote: pauseReason,
  });

  const label = goalPart("label");
  expect(label?.textContent).toBe("Goal paused");
  expect(label?.getAttribute("tabindex")).toBe("0");
  expect(label?.closest("openclaw-tooltip")?.content).toBe(pauseReason);
  expect(text("detail-note")).toBe(pauseReason);
  expect(goalPart("icon")?.innerHTML).not.toBe(runningIcon);
  expect(goalPart("icon")?.getAttribute("aria-hidden")).toBe("true");
  expect(text("elapsed")).toBe("50s");
  expect(button("Pause goal")).toBeNull();
  button("Resume goal")?.click();
  expect(onGoalAction).toHaveBeenCalledWith("goal-1", "resume");

  renderGoal({ lastStatusNote: "Continuing after the pause" });
  const runningLabel = goalPart("label");
  expect(runningLabel?.hasAttribute("tabindex")).toBe(false);
  expect(runningLabel?.closest("openclaw-tooltip")?.content).toBe("");
});

it("restores goal actions and expansion after a transient missing session goal", async () => {
  renderGoal({ status: "paused", pausedAt: Date.now() });
  await waitForSolid(() => expect(button("Show goal details")).not.toBeNull());
  button("Show goal details")!.click();

  renderChat({ selectedSession: undefined });
  expect(container.querySelector(".agent-chat__goal")).toBeNull();

  renderGoal({ status: "paused", lastStatusNote: "Ready to resume" });
  await waitForSolid(() => expect(button("Resume goal")).not.toBeNull());
  expect(goalPart("detail")?.getAttribute("aria-hidden")).toBe("false");
  button("Resume goal")!.click();
  expect(onGoalAction).toHaveBeenCalledExactlyOnceWith("goal-1", "resume");
});
