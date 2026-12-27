/* @vitest-environment jsdom */

import { createSignal } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSessionGoalFixture } from "../../../../../src/gateway/session-goal.test-support.js";
import { i18n } from "../../../i18n/index.ts";
import { cleanupSolid, mountSolid } from "../../../test-helpers/mount-solid.ts";
import { restorePropertyDescriptor } from "../../../test-helpers/property-descriptor.ts";
import { flush } from "../../../test-helpers/solid-settle.ts";
import { createInitializationContext } from "../chat-application-context.test-support.ts";
import { createRenderTestChatPane } from "../chat-pane.test-support.ts";
import { applySessionApprovalEvent } from "../session-approval-projection.ts";
import type { ChatActivityPillsProps } from "./chat-activity-pills-types.ts";
import { ChatActivityPills } from "./chat-activity-pills.tsx";
import { publication } from "./chat-pull-requests.test-support.ts";

const goal = createSessionGoalFixture("release-goal", "Verify the release");
const fontsDescriptor = Object.getOwnPropertyDescriptor(document, "fonts");

beforeEach(async () => {
  await i18n.setLocale("en");
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: Object.assign(new EventTarget(), { ready: Promise.resolve() }),
  });
});

afterEach(() => {
  cleanupSolid();
  restorePropertyDescriptor(document, "fonts", fontsDescriptor);
});

function mountPills(initial: Partial<ChatActivityPillsProps>) {
  let publish: (next: Partial<ChatActivityPillsProps>) => void;
  const view = mountSolid(() => {
    const [props, setProps] = createSignal<ChatActivityPillsProps>({
      presented: true,
      approvalPending: false,
      ...initial,
    });
    publish = (next) => setProps((current) => ({ ...current, ...next }));
    return <ChatActivityPills {...props()} />;
  });
  flush();
  return {
    ...view,
    button: (name: string | RegExp) => view.getByRole<HTMLButtonElement>("button", { name }),
    update(next: Partial<ChatActivityPillsProps>) {
      publish(next);
      flush();
    },
  };
}

it("follows live goal state across a yield and opens the same goal", () => {
  const onOpen = vi.fn();
  const initial = { value: goal, onOpen };
  const view = mountPills({ goal: { ...initial, goalRunState: "continuing" } });
  const button = view.button("Continuing: Verify the release");
  expect(button.querySelector(".text-shimmer")).not.toBeNull();
  button.click();
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(button);
  const goalContext = {
    selectedSession: { key: "main", kind: "direct" as const, updatedAt: 1, goal },
    waitingApproval: true,
  };
  view.update({ goal: { ...initial, goalRunState: "continuing", goalContext } });
  expect(
    view.button("Waiting for approval: Verify the release").querySelector(".text-shimmer"),
  ).toBeNull();
  view.update({ goal: { ...initial, goalRunState: "waiting" } });
  expect(view.button("Waiting: Verify the release").querySelector(".text-shimmer")).toBeNull();
  view.update({ goal: { ...initial, goalRunState: "idle" } });
  expect(view.button("Paused until next reply: Verify the release")).toBeTruthy();
});

it("tracks the goal's own plugin approval behind an older child card until resolution", () => {
  const pane = createRenderTestChatPane();
  pane.sessionKey = "agent:main:parent";
  const state = pane.initialize(createInitializationContext());
  const request = { command: "Review notes", sessionKey: state.sessionKey };
  const own = { id: "own", kind: "plugin" as const, request, createdAtMs: 2, expiresAtMs: 10_000 };
  const child = {
    ...own,
    id: "child",
    createdAtMs: 1,
    sourceSessionKey: "agent:main:subagent:child",
  };
  const selectedSession = { key: state.sessionKey, kind: "direct" as const, updatedAt: 1, goal };
  const view = mountPills({});
  const update = () => {
    pane.render();
    expect(pane.chatProps?.inlineApproval?.id).toBe(child.id);
    const goalContext = { ...pane.chatProps, selectedSession };
    view.update({
      goal: { value: goal, onOpen: vi.fn(), goalRunState: "continuing", goalContext },
    });
  };
  state.chatSessionApprovalQueue = [child, own];
  update();
  expect(
    view.button("Waiting for approval: Verify the release").querySelector(".text-shimmer"),
  ).toBeNull();
  state.chatSessionApprovalQueue = [child];
  update();
  expect(
    view.button("Continuing: Verify the release").querySelector(".text-shimmer"),
  ).not.toBeNull();
});

it("tracks the participant's creator approval until settlement or expiry", async () => {
  vi.useFakeTimers();
  try {
    const pane = createRenderTestChatPane();
    pane.sessionKey = "agent:main:parent";
    const context = createInitializationContext();
    context.gateway.snapshot.selfUser = { id: "pat", name: "Pat" };
    const state = pane.initialize(context);
    state.connected = true;
    const sessionKey = state.sessionKey;
    const event = {
      phase: "participant",
      sessionKey,
      approvalId: "approval",
      participantId: "pat",
      runId: "run",
      updatedAtMs: Date.now(),
      expiresAtMs: Date.now() + 5_000,
      status: "pending",
    };
    const view = mountPills({});
    const show = (patch: Partial<typeof event>, children = 0) => {
      applySessionApprovalEvent(state, { ...event, ...patch });
      pane.render();
      const selectedSession = {
        key: sessionKey,
        kind: "direct" as const,
        updatedAt: 1,
        goal,
        goalWaitingChildren: children,
      };
      view.update({
        goal: {
          value: goal,
          onOpen: vi.fn(),
          goalRunState: children ? "waiting" : "continuing",
          goalContext: { ...pane.chatProps, selectedSession },
        },
      });
    };
    show({ sessionKey: "agent:main:elsewhere" });
    expect(view.button(/Continuing/)).toBeDefined();
    show({});
    expect(view.button(/Waiting for approval/).querySelector(".text-shimmer")).toBeNull();
    show({ status: "terminal" });
    expect(view.button(/Continuing/)).toBeDefined();
    show({ approvalId: "next" }, 3);
    expect(view.button(/Waiting for approval/)).toBeDefined();
    await vi.advanceTimersByTimeAsync(5_000);
    flush();
    expect(view.button(/Waiting for 3 subagents/)).toBeDefined();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a pending goal resume openable", () => {
  const onOpen = vi.fn();
  const view = mountPills({
    goal: {
      value: goal,
      pending: { goalId: goal.id, action: "resume" },
      onOpen,
    },
  });
  const button = view.button("Resuming goal…: Verify the release");
  button.click();
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(button);
});

it("opens a retained pull request when the update fails", () => {
  const pr = {
    number: 42,
    owner: "example",
    repo: "test",
    branch: "release",
    title: "Verify the release",
    url: "https://github.com/example/test/pull/42",
    state: "open" as const,
  };
  const onOpen = vi.fn();
  const view = mountPills({ pullRequests: { items: [pr], status: "unavailable", onOpen } });
  const button = view.button(
    /example\/test #42, Verify the release, .*showing the last known details because the update failed/,
  );
  button.click();
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(pr, button);
});

it("preserves Markdown-only progress refresh outcomes and clears them after recovery", () => {
  const onOpen = vi.fn();
  const progress: NonNullable<ChatActivityPillsProps["progress"]> = {
    card: {
      sessionKey: "agent:main:test",
      revision: 1,
      updatedAt: 1,
      markdown: "Release notes preserved",
    },
    pane: { selectedSession: { key: "agent:main:test", kind: "direct" } },
    hasActiveRun: false,
    onOpen,
  };
  const view = mountPills({ progress });
  expect(view.button("Task progress")).toBeTruthy();
  for (const refresh of ["pending", "failed", "timeout"] as const) {
    view.update({ progress: { ...progress, refresh } });
    const status =
      refresh === "pending"
        ? "Updating saved progress"
        : "Couldn’t update progress. Your last plan is saved. Try again.";
    expect(view.button(`Task progress, ${status}`)).toBeTruthy();
  }
  view.update({ progress });
  const button = view.button("Task progress");
  expect(view.queryByRole("button", { name: /Couldn’t update progress/ })).toBeNull();
  button.click();
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(button);
});

it("keeps saved step status in the progress pill during later work", () => {
  const progress: NonNullable<ChatActivityPillsProps["progress"]> = {
    card: {
      sessionKey: "agent:main:progress",
      revision: 1,
      updatedAt: 100,
      steps: [{ step: "Compare inputs", status: "pending" }],
    },
    pane: {
      connected: true,
      selectedSession: {
        key: "agent:main:progress",
        kind: "direct",
        status: "running",
        startedAt: 200,
        hasActiveRun: true,
      },
    },
    hasActiveRun: true,
    onOpen: vi.fn(),
  };
  const view = mountPills({ progress, navigate: false });
  for (const [status, sessionStatus, hasActiveSubagentRun, label, spinning] of [
    ["pending", "running", false, "Pending", false],
    ["completed", "running", false, "Completed", false],
    ["in_progress", "running", false, "Running", true],
    ["in_progress", "queued", false, "Queued", false],
    ["in_progress", "queued", true, "Running", true],
  ] as const) {
    view.update({
      progress: {
        ...progress,
        card: { ...progress.card, steps: [{ step: "Compare inputs", status }] },
        pane: {
          ...progress.pane,
          subagentParentKey: progress.pane.selectedSession!.key,
          subagentSessionsHydrated: true,
          subagentSessionsPending: false,
          subagentSessions: hasActiveSubagentRun
            ? [
                {
                  key: "agent:main:subagent:comparison",
                  kind: "direct",
                  spawnedBy: progress.pane.selectedSession!.key,
                  status: "running",
                  hasActiveRun: true,
                },
              ]
            : [],
          selectedSession: {
            ...progress.pane.selectedSession!,
            status: sessionStatus,
            hasActiveSubagentRun,
          },
        },
      },
    });
    const button = view.button(/Compare inputs/);
    expect(button.getAttribute("aria-label")).toContain(label);
    expect(button.getAttribute("title")).toContain(label);
    expect(button.querySelector(".activity-pill__spinner") !== null).toBe(spinning);
    expect(button.querySelector(".activity-pill__spinner--running") !== null).toBe(spinning);
  }
});

it("shimmers only while a counted subagent is running or waiting", () => {
  const view = mountPills({});
  const onOpen = vi.fn();
  for (const [status, shimmer] of [
    ["paused", false],
    ["running", true],
    ["queued", false],
    ["waiting", true],
  ] as const) {
    view.update({ subagents: { rows: [{ key: "agent:main:subagent:review", status }], onOpen } });
    expect(Boolean(view.button("1 subagent").querySelector(".text-shimmer")), status).toBe(shimmer);
  }
});

it("shows the swarm artwork only from ten working subagents on", () => {
  const view = mountPills({});
  const onOpen = vi.fn();
  for (const [working, artwork] of [
    [1, false],
    [9, false],
    [10, true],
  ] as const) {
    const rows = Array.from({ length: 10 }, (_, index) => ({
      key: "agent:main:subagent:" + index,
      status: index < working ? ("running" as const) : ("queued" as const),
    }));
    view.update({ subagents: { rows, onOpen } });
    const button = view.button("10 subagents");
    expect(Boolean(button.querySelector(".activity-pill__flow")), String(working)).toBe(artwork);
  }
});

it("retains the goal action while approval hides subagent activity, then restores it", () => {
  const onGoal = vi.fn();
  const onSubagents = vi.fn();
  const view = mountPills({
    goal: { value: goal, onOpen: onGoal },
    subagents: {
      rows: [{ key: "agent:main:subagent:review", status: "running" }],
      onOpen: onSubagents,
    },
  });
  expect(view.button("1 subagent")).toBeTruthy();
  view.update({ approvalPending: true });
  expect(view.queryByRole("button", { name: "1 subagent" })).toBeNull();
  const goalButton = view.button("Goal active: Verify the release");
  goalButton.click();
  expect(onGoal).toHaveBeenCalledExactlyOnceWith(goalButton);
  expect(onSubagents).not.toHaveBeenCalled();

  view.update({ approvalPending: false });
  const subagentButton = view.button("1 subagent");
  subagentButton.click();
  expect(onSubagents).toHaveBeenCalledExactlyOnceWith(subagentButton);
});

it("names a failed publication options read in the pill’s accessible badge", () => {
  const view = mountPills({
    publication: {
      view: publication({
        error: "Options response unavailable",
        optionsUnavailable: true,
        selection: null,
        onPublish: undefined,
      }),
      onOpen: vi.fn(),
    },
  });
  const button = view.button("Publication unavailable, Couldn’t load publishing options");
  expect(button.textContent?.trim()).toBe("Publication unavailable");
});

it("names the last known PR details when an update fails", () => {
  const view = mountPills({
    pullRequests: {
      items: [
        {
          owner: "example",
          repo: "project",
          number: 42,
          branch: "change-42",
          title: "Review change",
          url: "https://github.com/example/project/pull/42",
          state: "open",
        },
      ],
      status: "unavailable",
      onOpen: vi.fn(),
    },
  });
  const name =
    "example/project #42, Review change, open, showing the last known details because the update failed";
  const button = view.button(name);
  expect(button.title).toBe(name);
  expect(button.textContent?.trim()).toBe("#42");
});

it("follows the current pill order after pull requests move or leave the strip", () => {
  const pullRequest = (
    number: number,
  ): NonNullable<ChatActivityPillsProps["pullRequests"]>["items"][number] => ({
    number,
    owner: "example",
    repo: "project",
    branch: `change-${number}`,
    title: `Review change ${number}`,
    url: `https://github.com/example/project/pull/${number}`,
    state: "open",
  });
  const first = pullRequest(1);
  const second = pullRequest(2);
  const third = pullRequest(3);
  const fourth = pullRequest(4);
  const onOpen = vi.fn();
  const pullRequests = (items: NonNullable<ChatActivityPillsProps["pullRequests"]>["items"]) => ({
    pullRequests: { items, status: "ready" as const, onOpen },
  });
  const view = mountPills(pullRequests([first, second, third]));
  const button = (number: number) => view.button(new RegExp(`Review change ${number}`));
  const press = (key: string, shiftKey = false) => {
    const event = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(event);
    return event;
  };
  const firstButton = button(1);
  const thirdButton = button(3);
  button(2).focus();
  press("ArrowRight");
  expect(document.activeElement).toBe(thirdButton);

  view.update(pullRequests([third, first, second]));
  expect(button(1)).toBe(firstButton);
  expect(button(3)).toBe(thirdButton);
  thirdButton.focus();
  press("ArrowRight");
  expect(document.activeElement).toBe(firstButton);

  view.update(pullRequests([third, second, fourth]));
  button(2).focus();
  press("Home");
  expect(document.activeElement).toBe(thirdButton);
  press("End");
  expect(document.activeElement).toBe(button(4));
  press("ArrowLeft");
  expect(document.activeElement).toBe(button(2));
  expect(press("ArrowLeft", true).defaultPrevented).toBe(false);
  expect(document.activeElement).toBe(button(2));
  button(4).click();
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(fourth, button(4));
});
