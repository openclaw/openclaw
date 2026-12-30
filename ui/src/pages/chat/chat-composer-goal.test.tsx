/* @vitest-environment jsdom */

import { createSignal } from "solid-js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSessionGoalFixture } from "../../../../src/gateway/session-goal.test-support.js";
import type { SessionGoal } from "../../api/types.ts";
import { i18n } from "../../i18n/index.ts";
import { ContentPresentation } from "../../lib/solid/presentation.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { ChatGoal } from "./components/chat-composer-goal.tsx";

const goal: SessionGoal = createSessionGoalFixture("goal-timing", "Verify the deployment", {
  createdAt: 1_000,
  updatedAt: 61_000,
  tokensUsed: 100,
});

type GoalProps = Parameters<typeof ChatGoal>[0];
function mountGoal(initial: SessionGoal, options: Partial<GoalProps> = {}) {
  const [props, setProps] = createSignal<GoalProps>({
    goal: initial,
    expanded: false,
    canAct: false,
    onExpandedChange: () => {},
    ...options,
  });
  const view = mountSolid(() => <ChatGoal {...props()} />);
  const update = (value: Partial<GoalProps>) => {
    setProps((current) => ({ ...current, ...value }));
    flush();
  };
  flush();
  vi.advanceTimersToNextFrame();
  flush();
  return {
    ...view,
    draw: (value: SessionGoal | undefined) => update({ goal: value }),
    update,
    query: view.container.querySelector.bind(view.container),
    elapsed: () => view.container.querySelector(".agent-chat__goal-elapsed")?.textContent,
  };
}

function advanceTime(milliseconds: number) {
  vi.advanceTimersByTime(milliseconds);
  flush();
}

beforeEach(async () => {
  await i18n.setLocale("en");
  vi.useFakeTimers();
  vi.setSystemTime(121_000);
});

afterEach(() => vi.useRealTimers());

it("shows the current continuation reason without pausing the saved goal", () => {
  const view = mountGoal(goal, { canAct: true, resumeBusy: false, onGoalAction: vi.fn() });
  for (const [goalRunState, label] of [
    ["waiting", "Waiting"],
    ["continuing", "Continuing"],
    ["idle", "Paused until next reply"],
  ] as const) {
    view.update({ goalRunState });
    expect(view.query('[role="status"]')?.textContent).toBe(label);
    expect(view.query('[role="group"]')?.getAttribute("aria-label")).toBe(
      label + " (100 used): Verify the deployment",
    );
  }
  expect(view.query('[aria-label="Resume goal"]')).not.toBeNull();
  expect(view.query('[aria-label="Pause goal"]')).not.toBeNull();
  view.draw({ ...goal, status: "paused" });
  expect(view.query('[role="status"]')?.textContent).toBe("Goal paused");
});

it("stops the goal timer while its chat is hidden and catches up on return", () => {
  const [presented, setPresented] = createSignal(true);
  const view = mountSolid(() => (
    <ContentPresentation value={presented}>
      <ChatGoal goal={goal} expanded={false} canAct={false} onExpandedChange={() => {}} />
    </ContentPresentation>
  ));
  flush();
  const elapsed = () => view.container.querySelector(".agent-chat__goal-elapsed")?.textContent;
  const before = elapsed();
  setPresented(false);
  flush();
  advanceTime(60_000);
  expect(elapsed()).toBe(before);
  setPresented(true);
  flush();
  expect(elapsed()).not.toBe(before);
});

it("shows Resume progress in the goal pill while the request is pending", () => {
  const view = mountGoal(
    { ...goal, status: "paused", lastStatusNote: "Previous pause" },
    { expanded: true, connected: true, canAct: true, onGoalAction: vi.fn(), resuming: true },
  );
  const { query } = view;
  expect(query('[role="status"]')).toMatchObject({ textContent: "Resuming goal…" });
  expect(query('[aria-busy="true"]')).not.toBeNull();
  expect(query(".session-run-spinner")).not.toBeNull();
  expect(view.container.textContent).not.toContain("Previous pause");
  expect(query('[aria-label="Resume goal"]')).toBeNull();
  view.update({ resuming: false });
  expect(query('[aria-busy="true"]')).toBeNull();
  expect(query('[aria-label="Resume goal"]')).not.toBeNull();
});

it("replaces a live tick with the authoritative stop time and resumes ticking", () => {
  const view = mountGoal(goal);
  advanceTime(1_000);
  expect(view.elapsed()).toBe("2m");

  for (const [next, immediate, afterMinute] of [
    [{ ...goal, status: "paused", pausedAt: 46_000 }, "45s", "45s"],
    [goal, "3m", "4m"],
    [{ ...goal, status: "complete", completedAt: 151_000 }, "2m", "2m"],
  ] satisfies [SessionGoal, string, string][]) {
    view.draw(next);
    expect(view.elapsed()).toBe(immediate);
    advanceTime(60_000);
    expect(view.elapsed()).toBe(afterMinute);
  }
});

it.each(["remove", "unmount"])(
  "retires the timer on %s and starts a fresh clock on remount",
  (action) => {
    let view = mountGoal(goal);
    expect(vi.getTimerCount()).toBe(1);
    if (action === "remove") {
      view.draw(undefined);
    } else {
      view.unmount();
    }
    expect(view.container.querySelector(".agent-chat__goal")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    advanceTime(60_000);
    view = mountGoal(goal);
    expect(view.elapsed()).toBe("3m");
    expect(vi.getTimerCount()).toBe(1);
  },
);

it("shows Resume alongside Pause for an idle active goal", () => {
  const onGoalAction = vi.fn();
  const view = mountGoal(goal, { canAct: true, onGoalAction });
  const resume = () => view.query<HTMLButtonElement>('[aria-label="Resume goal"]');

  expect(resume()).toBeNull();
  view.update({ resumeBusy: false });
  expect(view.query('[aria-label="Pause goal"]')).not.toBeNull();
  resume()?.click();
  expect(onGoalAction).toHaveBeenCalledExactlyOnceWith(goal.id, "resume");

  view.update({ resumeBusy: true });
  expect(resume()).toBeNull();
});

it("disables only Resume while the session is busy", () => {
  const onGoalAction = vi.fn();
  const onGoalEdit = vi.fn();
  const view = mountGoal(
    { ...goal, status: "blocked" },
    {
      canAct: true,
      connected: true,
      resumeBusy: true,
      onGoalAction,
      onGoalEdit,
    },
  );
  const resume = view.query<HTMLButtonElement>('[aria-label="Resume goal"]')!;
  expect(resume.disabled).toBe(true);
  expect(view.query<HTMLButtonElement>('[aria-label="Edit goal"]')!.disabled).toBe(false);
  expect(view.query<HTMLButtonElement>('[aria-label="Clear goal"]')!.disabled).toBe(false);
  resume.click();
  expect(onGoalAction).not.toHaveBeenCalled();
  view.update({ resumeBusy: false });
  expect(resume.disabled).toBe(false);
  resume.click();
  expect(onGoalAction).not.toHaveBeenCalled();
});
