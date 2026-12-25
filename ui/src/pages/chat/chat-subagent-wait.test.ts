import { createComponent, createSignal } from "solid-js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { GatewaySessionRow } from "../../api/types.ts";
import { mountSolid } from "../../test-helpers/mount-solid.ts";
import { flush } from "../../test-helpers/solid-settle.ts";
import { projectProgressCardRuntime } from "./chat-progress-card-runtime.ts";
import {
  handoffSessionLinks,
  listResumedHandoffSessions,
  listSubagents,
  projectSubagentStatus,
} from "./chat-subagent-wait.ts";
import { ChatActivityPills } from "./components/chat-activity-pills.tsx";
import { projectDetailsSubagents } from "./components/chat-details-subagent-projection.ts";
import { ChatDetailsSubagents } from "./components/chat-details-subagents.tsx";
import { ChatHandoffResume } from "./components/chat-handoff-sessions.tsx";
import {
  SubagentActivity,
  type SubagentActivityProps,
} from "./components/chat-subagent-activity.tsx";
import { ChatWorkingIndicator } from "./components/chat-working-indicator.tsx";

type ChatWorkingIndicatorOptions = Parameters<typeof ChatWorkingIndicator>[0]["options"];

function status(
  input: Partial<Parameters<typeof projectSubagentStatus>[0]> = {},
  searching = false,
) {
  return projectSubagentStatus(
    {
      selectedSession: parent,
      messages,
      subagentSessions: [child],
      subagentSessionsHydrated: true,
      ...input,
    },
    searching,
  );
}

const activity = (rows: GatewaySessionRow[]) =>
  listSubagents({
    selectedSession: parent,
    subagentSessions: rows,
    subagentSessionsHydrated: true,
  });

function mountWorkingIndicator(
  container: HTMLElement,
  part: Parameters<typeof ChatWorkingIndicator>[0]["part"],
  initial: ChatWorkingIndicatorOptions = {},
) {
  const [options, setOptions] = createSignal(initial);
  const view = mountSolid(
    () =>
      createComponent(ChatWorkingIndicator, {
        part,
        get options() {
          return options();
        },
      }),
    { container },
  );
  onTestFinished(view.unmount);
  flush();
  return (next: ChatWorkingIndicatorOptions) => {
    setOptions(next);
    flush();
  };
}

const parent: GatewaySessionRow = {
  key: "agent:main:parent",
  kind: "direct",
  hasActiveRun: false,
  hasActiveSubagentRun: true,
  yieldWaitReasons: ["children"],
  startedAt: 1_000,
  endedAt: 2_000,
};
const child: GatewaySessionRow = {
  key: "agent:main:subagent:child",
  kind: "direct",
  spawnedBy: parent.key,
  label: "Backend implementation",
  hasActiveRun: true,
};
const messages = [
  {
    role: "assistant",
    runId: "parent-run",
    timestamp: 2_000,
    content: [{ type: "toolCall", id: "yield", name: "sessions_yield", arguments: {} }],
  },
  {
    role: "toolResult",
    runId: "parent-run",
    toolCallId: "yield",
    toolName: "sessions_yield",
    timestamp: 2_001,
    content: [{ type: "text", text: '{"status":"yielded"}' }],
  },
];

describe("chat waiting on subagents", () => {
  const idleChild: GatewaySessionRow = {
    ...child,
    hasActiveRun: false,
    subagentRunState: "paused",
  };
  const queuedChild: GatewaySessionRow = {
    ...idleChild,
    status: "queued",
    hasActiveRun: true,
    hasActiveSubagentRun: true,
    backgroundProcessCount: 1,
  };
  const commandChild = { ...idleChild, backgroundProcessCount: 1 };
  const attention = {
    ...child,
    agentStatus: { note: "Pick one", attention: "hand" as const, expiresAt: 9e15 },
  };
  it.each([
    [
      "running and paused",
      [child, idleChild],
      "Subagents: 1 running · 1 paused",
      "2 subagents",
      ["Running", "Paused"],
    ],
    [
      "all unfinished states",
      [queuedChild, idleChild, commandChild, child],
      "Subagents: 1 running · 1 waiting · 1 queued · 1 paused",
      "4 subagents",
      ["Running", "Waiting", "Queued", "Paused"],
    ],
    ["running only", [child, child], "2 subagents running", "2 subagents", ["Running", "Running"]],
    ["background command", [commandChild], "Subagents: 1 waiting", "1 subagent", ["Waiting"]],
    [
      "own running child",
      [{ ...idleChild, hasActiveSubagentRun: true }],
      "Subagents: 1 waiting",
      "1 subagent",
      ["Waiting"],
    ],
    ["paused only", [idleChild], "Subagents: 1 paused", "1 subagent", ["Paused"]],
    ["queued only", [queuedChild], "Subagents: 1 queued", "1 subagent", ["Queued"]],
    ["needs input", [attention], "1 subagent running", "1 subagent", ["Running"]],
    [
      "finished with a command left",
      [{ ...commandChild, status: "done", subagentRunState: "historical" }],
      null,
      null,
      ["Done"],
    ],
    ["settled parent", [child, commandChild], null, null, []],
    [
      "approval pending",
      [child, idleChild],
      "Subagents: 1 running · 1 paused",
      null,
      ["Running", "Paused"],
    ],
  ] as const)("shows the same subagents: %s", (name, children, line, button, words) => {
    const input = {
      selectedSession: {
        ...parent,
        hasActiveRun: true,
        hasActiveSubagentRun: name !== "settled parent",
      },
      subagentSessionsHydrated: true,
      subagentSessions: children.map((row, i) => ({ ...row, key: child.key + i })),
    };
    const rows = listSubagents(input);
    const projection = status(input);
    if (name === "needs input") {
      const sessions = listResumedHandoffSessions(parent.key, input, {
        yieldedAt: 1000,
        resumedAt: 3000,
      });
      const handoff = mountSolid(() =>
        createComponent(ChatHandoffResume, {
          handoff: { yieldedAt: 1000, resumedAt: 3000 },
          sessions,
        }),
      );
      onTestFinished(handoff.unmount);
      handoff.getByRole<HTMLButtonElement>("button").click();
      flush();
      expect(sessions).toMatchObject([{ status: "running", note: "Pick one" }]);
      expect(handoff.container.querySelector(".chat-handoff-sessions__status")?.textContent).toBe(
        "Running · Needs your input",
      );
    }
    const approvalPending = name === "approval pending";
    const container = document.createElement("div");
    mountWorkingIndicator(
      container,
      { kind: "reading-indicator", key: "work", startedAt: 1000 },
      { subagentLine: projection.line, waitingApproval: approvalPending },
    );
    const pills = mountSolid(() =>
      createComponent(ChatActivityPills, {
        presented: true,
        approvalPending,
        subagents: { activities: rows, onOpen: vi.fn() },
      }),
    );
    const details = mountSolid(() =>
      createComponent(ChatDetailsSubagents, {
        rows,
        mobile: false,
        onOpenSubagent: vi.fn(),
        onOpenSubagents: vi.fn(),
      }),
    );
    onTestFinished(pills.unmount);
    onTestFinished(details.unmount);
    flush();
    const pill = pills.container.querySelector("button");
    expect({
      line: container.querySelector(".chat-working-indicator__subagents")?.textContent ?? null,
      button: pill?.getAttribute("aria-label") ?? pill?.textContent?.trim() ?? null,
      animated: Boolean(pill?.querySelector(".text-shimmer")),
      avatarsRunning:
        pill?.querySelector(".activity-pill__avatars")?.getAttribute("data-running") ?? null,
      words: Array.from(
        details.container.querySelectorAll(".chat-details-subagents__status"),
        (el) => el.textContent,
      ),
      counts: projectDetailsSubagents(rows).counts,
    }).toEqual({
      line,
      button,
      animated: Boolean(button) && words.some((word) => word === "Running"),
      avatarsRunning: button ? String(words.some((word) => word === "Running")) : null,
      words,
      counts: [...new Set<string>(words)].map((word) => ({
        status: word.toLowerCase(),
        count: words.filter((w) => w === word).length,
      })),
    });
  });
  it("keeps Details activity scoped to current runs and independent of transcript search", () => {
    const active = {
      ...child,
      activeRunIds: ["backend-run"],
      createdAt: 1,
      observerDigest: {
        runId: "backend-run",
        headline: "Checking the API response",
        health: "on-track" as const,
        revision: 1,
        updatedAt: 3_000,
      },
    };
    const queued = {
      ...child,
      key: "agent:main:subagent:queued",
      label: "UI regression tests",
      createdAt: 2,
      status: "queued" as const,
      hasActiveRun: false,
    };
    const delegated = {
      ...child,
      key: "agent:main:subagent:review",
      label: "Review accessibility",
      createdAt: 3,
      hasActiveRun: false,
      hasActiveSubagentRun: true,
    };
    const initial = status({ subagentSessions: [delegated, queued, active] });
    const initialRows = activity([delegated, queued, active]);
    const updatedSessions = [
      {
        ...active,
        observerDigest: {
          ...active.observerDigest,
          headline: "Running the backend tests",
          revision: 2,
        },
      },
      queued,
      delegated,
    ];
    const updated = status({ subagentSessions: updatedSessions });
    expect([updated.statusKey, updated.rowsKey]).toEqual([initial.statusKey, initial.rowsKey]);
    const updatedRows = activity(updatedSessions);
    expect(initialRows.map((row) => row.status)).toEqual(["running", "queued", "waiting"]);
    expect(
      activity([{ ...active, activeRunIds: ["replacement-run"] }])[0]?.activity,
    ).toBeUndefined();
    expect(activity([{ ...active, status: "done", hasActiveRun: false }])).toMatchObject([
      { status: "done", activity: undefined },
    ]);
    expect(status({ subagentSessions: [active] }, true).placedWait).toBeUndefined();

    const onOpenSubagent = vi.fn();
    const onOpenSession = vi.fn();
    let update!: (props: SubagentActivityProps) => void;
    const view = mountSolid(() => {
      const [props, setProps] = createSignal<SubagentActivityProps>({
        rows: initialRows,
        onOpenSubagent,
        onOpenSession,
      });
      update = (value) => setProps(value);
      return createComponent(SubagentActivity, {
        get rows() {
          return props().rows;
        },
        get onOpenSubagent() {
          return props().onOpenSubagent;
        },
        get onOpenSession() {
          return props().onOpenSession;
        },
      });
    });
    const container = view.container;
    for (const text of [
      child.label,
      active.observerDigest.headline,
      queued.label,
      "Queued",
      delegated.label,
      "Waiting",
    ]) {
      expect(container.textContent).toContain(text);
    }
    container.querySelector("button")?.click();
    expect(onOpenSubagent).toHaveBeenCalledWith(child.key);
    const acp = [{ ...initialRows[0]!, key: "agent:main:acp:coder", listed: false }];
    update({ rows: acp, onOpenSubagent, onOpenSession });
    flush();
    container.querySelector("button")?.click();
    expect(onOpenSession).toHaveBeenCalledWith("agent:main:acp:coder");
    update({ rows: updatedRows });
    flush();
    expect(container.textContent).toContain("Running the backend tests");
    expect(container.textContent).not.toContain("Checking the API response");
    expect(container.querySelector("button")).toBeNull();
  });

  it.each<[string, GatewaySessionRow, boolean, boolean]>([
    ["idle parent", parent, false, true],
    ["local run", parent, true, false],
    ["row's own run", { ...parent, hasActiveRun: true }, false, false],
    ["busy children without a yield", { ...parent, yieldWaitReasons: undefined }, false, false],
    [
      "settled children",
      { ...parent, hasActiveSubagentRun: false, yieldWaitReasons: undefined },
      false,
      false,
    ],
    ["yielded parent", { ...parent, status: "running", activeRunIds: [] }, false, true],
  ])("%s", (_name, session, ownRunActive, waiting) => {
    const result = status({ selectedSession: session, runActive: ownRunActive }).wait;
    expect(result !== null).toBe(waiting);
    if (waiting) {
      expect(result).toEqual({
        startedAt: 2_000,
        runId: "parent-run",
        sessions: [{ key: child.key, label: "Backend implementation", status: "running" }],
      });
    }
  });

  it("waits for roster hydration and counts only unfinished direct subagents", () => {
    const derive = (childRows?: GatewaySessionRow[]) =>
      status({ subagentSessions: childRows, subagentSessionsHydrated: childRows !== undefined })
        .wait;
    expect(derive()).toMatchObject({ sessions: [] });
    const summarize = (childRows: GatewaySessionRow[]) =>
      activity(childRows).filter((row) =>
        ["running", "waiting", "queued", "paused"].includes(row.status),
      ).length;
    expect(summarize([child, { ...child, key: "agent:main:subagent:other" }])).toBe(2);
    const delegating = { ...child, key: "agent:main:subagent:yielded", hasActiveRun: false };
    expect(summarize([child, { ...delegating, hasActiveSubagentRun: true }])).toBe(2);
    expect(summarize([{ ...child, spawnedBy: "agent:main:other" }])).toBe(0);
    expect(summarize([{ ...child, hasActiveRun: false }])).toBe(0);
    expect(
      summarize([child, { ...child, key: "agent:main:grandchild", spawnedBy: child.key }]),
    ).toBe(1);
    const done = { ...child, hasActiveRun: false, status: "done" as const, endedAt: 1_500 };
    const paused = [{ ...done, subagentRunState: "paused" as const }];
    const settled = { ...parent, hasActiveSubagentRun: false };
    const idle = (subagentSessions: GatewaySessionRow[], subagentSessionsPending = false) =>
      status({ selectedSession: settled, subagentSessions, subagentSessionsPending }).wait;
    expect([idle(paused)?.pausedOnly, idle(paused)?.pausedNote]).toEqual([true, undefined]);
    const agentStatus = { note: "Pick one", attention: "hand" as const, expiresAt: 9e15 };
    expect(idle([{ ...paused[0]!, agentStatus }])?.pausedOnly).toBe(true);
    const mixed = status({ subagentSessions: [...paused, { ...child, agentStatus }] }).wait;
    expect(mixed?.sessions).toMatchObject([
      { status: "running", note: "Pick one" },
      { status: "paused" },
    ]);
    expect(mixed?.pausedOnly).toBeUndefined();
    const resumed = { ...settled, yieldWaitReasons: undefined, startedAt: 3_000, endedAt: 4_000 };
    expect(status({ selectedSession: resumed, subagentSessions: paused }).wait).toBeNull();
    expect(idle([done])).not.toBeNull();
    expect(idle(paused, true)).toMatchObject({ sessions: [] });
  });

  it.each([2_500, 1_500])("uses lifecycle end %i, not a later transcript timestamp", (endedAt) => {
    expect(status({ selectedSession: { ...parent, endedAt } }).wait?.startedAt).toBe(endedAt);
  });

  it("keeps lifecycle wait timing after an announcement resumes and settles the parent", () => {
    const dashboardChild = { ...child, key: "agent:main:dashboard:worker" };
    const project = (
      session: GatewaySessionRow,
      history: unknown[],
      descendants = [dashboardChild],
    ) => status({ selectedSession: session, messages: history, subagentSessions: descendants });
    expect(project({ ...parent, endedAt: 2_500 }, messages).wait?.startedAt).toBe(2_500);
    const resumed = { ...parent, startedAt: 3_000, endedAt: undefined, hasActiveRun: true };
    expect(project(resumed, messages).wait).toBeNull();
    const settled = {
      ...resumed,
      hasActiveRun: false,
      yieldWaitReasons: undefined,
      endedAt: 4_000,
    };
    const history = [
      ...messages,
      { role: "assistant", runId: "announcement", timestamp: 3_900, content: "Worker continues." },
    ];
    for (const loaded of [history, []]) {
      const projection = project(settled, loaded);
      expect(projection.wait).toBeNull();
      expect(projection.placedWait).toBeUndefined();
    }
    expect(project(settled, history, []).wait).toBeNull();
  });

  it.each([
    [undefined, undefined],
    [1_000, undefined],
    [3_000, 2_000],
  ])("keeps child activity without inventing a wait (start=%s, end=%s)", (startedAt, endedAt) => {
    const projection = status({ selectedSession: { ...parent, startedAt, endedAt } });
    expect(projection.wait).toBeNull();
    expect(projection.line).toBe("1 subagent running");
  });

  it.each([{ history: [] }, { history: messages }])(
    "shows the Gateway wait without placing it in an absent or earlier handoff: %j",
    ({ history }) => {
      const now = Date.UTC(2026, 9, 12, 20, 48);
      const wait = status({
        selectedSession: { ...parent, startedAt: now - 100_000, endedAt: now - 65_000 },
        messages: history,
        subagentSessionsHydrated: false,
      });
      expect(wait.wait).toMatchObject({ startedAt: now - 65_000 });
      expect(wait.placedWait).toBeUndefined();
    },
  );

  it("keeps an active parent's running count while a covering child read is pending", () => {
    const input = {
      selectedSession: { ...parent, hasActiveRun: true },
      subagentSessions: [child],
      subagentSessionsHydrated: true,
      subagentSessionsPending: true,
      messages,
    };
    expect(projectSubagentStatus(input, false)).toMatchObject({
      wait: null,
      line: "1 subagent running",
    });
  });

  it("leads to the Subagents panel only when it lists every subagent the line mentions", () => {
    const listed = (subagentSessions: GatewaySessionRow[], working = true) =>
      status({
        selectedSession: working ? { ...parent, hasActiveRun: true } : parent,
        subagentSessions,
        runWorking: working,
        messages: working ? [] : messages,
      }).line;
    expect(listed([child])).toBe("1 subagent running");
    expect(listed([child], false)).toBe("1 subagent running");
    const worker = { ...child, key: "agent:main:subagent:worker", swarmGroupId: "audit" };
    expect(listed([child, worker])).toBe("2 subagents running");
    for (const key of ["agent:main:acp:coder", "agent:main:worker:unknown"]) {
      const unlisted = { ...child, key };
      expect(listed([unlisted], false)).toBeUndefined();
      expect(listed([child, unlisted], false)).toBe("1 subagent running");
    }
    expect(listed([child, { ...child, key: "agent:main:dashboard:opened" }])).toBe(
      "1 subagent running",
    );
    expect(listed([{ ...child, hasActiveRun: false }])).toBeUndefined();
  });

  it.each([false, true])(
    "shows only the parent wait, with child details kept out of the transcript (bubble mode: %s)",
    (bubbleMode) => {
      const now = 66_500;
      vi.spyOn(Date, "now").mockReturnValue(now);
      onTestFinished(() => {
        vi.restoreAllMocks();
      });
      const container = document.createElement("div");
      const onOpenSessionLink = vi.fn();
      const wait = {
        startedAt: 1_500,
        sessions: [{ key: child.key, label: "Backend implementation", status: "running" as const }],
      };
      mountWorkingIndicator(
        container,
        { kind: "reading-indicator", key: "parent-wait", startedAt: 5_000 },
        {
          bubbleMode,
          waitingSubagents: wait,
          subagentLine: "1 subagent running",
          sessionLinks: handoffSessionLinks({ subagentSessions: [child], onOpenSessionLink }),
          outputTokens: 4_700,
          workingPhrases: ["Building"],
        },
      );
      expect(
        container.querySelector(".chat-reading-indicator, .chat-bubble-dots--working"),
      ).toBeNull();
      expect(
        container.querySelector("openclaw-working-phrase, details, .chat-subagent-activity"),
      ).toBeNull();
      expect(container.textContent?.trim()).toBe("Waiting for subagents");
      expect(container.querySelector("a, openclaw-elapsed-time")).toBeNull();
      expect(onOpenSessionLink).not.toHaveBeenCalled();
    },
  );

  it("names and links no child until the pane's own child query is complete", () => {
    const sibling = { ...child, key: "agent:main:subagent:sibling", label: "Sibling" };
    const onOpenSessionLink = vi.fn();
    const handoff = { yieldedAt: 2_000, resumedAt: 3_000 };
    for (const roster of [
      { subagentSessions: [child], subagentSessionsHydrated: false },
      { subagentSessions: [child], subagentSessionsHydrated: true, subagentSessionsPending: true },
    ]) {
      const projection = status(roster);
      expect(projection.wait).toMatchObject({ sessions: [] });
      expect(listResumedHandoffSessions(parent.key, roster, handoff)).toEqual([]);
      const container = document.createElement("div");
      mountWorkingIndicator(
        container,
        { kind: "reading-indicator", key: "parent-wait", startedAt: 5_000 },
        {
          waitingSubagents: projection.wait!,
          sessionLinks: handoffSessionLinks({ ...roster, onOpenSessionLink }),
        },
      );
      expect(container.querySelector(".chat-subagent-wait, a")).toBeNull();
      expect(container.textContent).not.toContain(child.label);
    }
    const complete = { subagentSessions: [child, sibling], subagentSessionsHydrated: true };
    expect(status(complete).wait?.sessions.map((session) => session.key)).toEqual([
      child.key,
      sibling.key,
    ]);
    const finished = { hasActiveRun: false, status: "done" as const, endedAt: 2_500 };
    expect(
      listResumedHandoffSessions(
        parent.key,
        {
          subagentSessions: [
            { ...child, ...finished },
            { ...sibling, ...finished },
          ],
          subagentSessionsHydrated: true,
        },
        handoff,
      ).map((session) => session.key),
    ).toEqual([child.key, sibling.key]);
  });

  it("lists a resumed handoff's children from runs that overlapped it", () => {
    const roster = (rows: GatewaySessionRow[]) => ({
      subagentSessions: rows,
      subagentSessionsHydrated: true,
    });
    const handoff = { yieldedAt: 2_000, resumedAt: 3_000 };
    const finished = { hasActiveRun: false, status: "done" as const };
    const during = { ...child, ...finished, createdAt: 1_000, startedAt: 1_000, endedAt: 2_500 };
    const before = { ...during, key: "agent:main:subagent:before", endedAt: 1_500 };
    const restarted = {
      ...child,
      key: "agent:main:subagent:restarted",
      createdAt: 1_000,
      startedAt: 4_000,
      hasActiveRun: true,
    };
    expect(
      listResumedHandoffSessions(parent.key, roster([during, before, restarted]), handoff).map(
        (session) => session.key,
      ),
    ).toEqual([during.key]);
  });

  it("links child names only to sessions this pane loaded and can open", () => {
    const onOpenSessionLink = vi.fn();
    const dashboard = {
      ...child,
      key: "agent:main:dashboard:docs",
      label: "Docs",
      boardFace: "dashboard" as const,
    };
    const links = handoffSessionLinks({
      subagentSessions: [child, dashboard],
      basePath: "/ui",
      onOpenSessionLink,
    });
    expect(links?.(child.key)?.href).toBe("/ui/chat/main/subagent/child");
    expect(links?.(dashboard.key)?.href).toBe("/ui/dashboard/main/dashboard/docs");
    links?.(dashboard.key)?.open();
    expect(onOpenSessionLink).toHaveBeenCalledWith(
      expect.objectContaining({
        namespace: "dashboard",
        pathname: "/ui/dashboard/main/dashboard/docs",
      }),
    );
    expect(links?.("agent:main:subagent:unloaded")).toBeUndefined();
    expect(handoffSessionLinks({ subagentSessions: [child] })).toBeUndefined();

    const container = document.createElement("div");
    const wait = {
      startedAt: 1_500,
      sessions: [
        { key: child.key, label: "Backend implementation", status: "running" as const },
        { key: "agent:main:subagent:unloaded", label: "Unloaded", status: "done" as const },
      ],
    };
    const view = mountSolid(
      () =>
        createComponent(ChatHandoffResume, {
          handoff: { runId: "parent-run", yieldedAt: 1_000, resumedAt: 2_000 },
          sessions: wait.sessions,
          links,
        }),
      { container },
    );
    onTestFinished(view.unmount);
    flush();
    container.querySelector<HTMLButtonElement>("button")!.click();
    flush();
    const [linked, plain] = container.querySelectorAll("li");
    const anchor = linked?.querySelector<HTMLAnchorElement>("a");
    expect(anchor?.getAttribute("href")).toBe("/ui/chat/main/subagent/child");
    expect(plain?.querySelector("a")).toBeNull();
    expect(plain?.querySelector("span")?.textContent).toBe("Unloaded");
    onOpenSessionLink.mockClear();
    for (const init of [{ metaKey: true }, { ctrlKey: true }, { button: 1 }]) {
      const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
      anchor?.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(onOpenSessionLink).not.toHaveBeenCalled();
    const plainClick = new MouseEvent("click", { bubbles: true, cancelable: true });
    anchor?.dispatchEvent(plainClick);
    expect(plainClick.defaultPrevented).toBe(true);
    expect(onOpenSessionLink).toHaveBeenCalledWith(
      expect.objectContaining({ namespace: "chat", pathname: "/ui/chat/main/subagent/child" }),
    );
  });

  it("keeps child status facts available to Details independently of the generic wait", () => {
    const now = 66_500;
    vi.spyOn(Date, "now").mockReturnValue(now);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const ended = (key: string, label: string, endedAt: number, row = {}): GatewaySessionRow => {
      const facts = { key: `agent:main:${key}`, label, hasActiveRun: false, endedAt };
      return { ...child, ...facts, status: "done", ...row };
    };
    const rows: GatewaySessionRow[] = [
      { ...child, createdAt: 10 },
      ended("subagent:review", "Review", 3_000, {
        createdAt: 20,
        agentStatus: { note: "Pick a merge method", attention: "hand", expiresAt: now + 60_000 },
      }),
      ended("dashboard:docs", "Docs", 4_000, { createdAt: 30 }),
      ended("subagent:audit", "Audit", 1_200, { subagentRunState: "paused" }),
      ended("subagent:earlier", "Earlier", 1_500),
    ];
    const wait = status({ subagentSessions: rows }).wait;
    expect(wait?.sessions).toEqual([
      {
        key: "agent:main:subagent:review",
        label: "Review",
        status: "done",
        note: "Pick a merge method",
      },
      { key: "agent:main:subagent:audit", label: "Audit", status: "paused" },
      { key: child.key, label: "Backend implementation", status: "running" },
      { key: "agent:main:dashboard:docs", label: "Docs", status: "done" },
    ]);
  });
});

it("counts only hydrated direct children and keeps current failures separate from saved progress", () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(4000);
  onTestFinished(() => now.mockRestore());
  const rows: GatewaySessionRow[] = [
    child,
    { ...child, key: "agent:main:queued", hasActiveRun: false, status: "queued" },
    {
      ...child,
      key: "agent:main:waiting",
      hasActiveRun: false,
      hasActiveSubagentRun: true,
      status: "done",
    },
    {
      ...child,
      key: "agent:main:failed",
      hasActiveRun: false,
      status: "failed",
      endedAt: 3000,
      lastRunError: "Access denied",
    },
    { ...child, key: "agent:main:stopped", hasActiveRun: false, status: "killed", endedAt: 3000 },
    { ...child, key: "agent:main:old", hasActiveRun: false, status: "failed", endedAt: 1000 },
    { ...child, key: "agent:main:unrelated", spawnedBy: "agent:main:other" },
  ];
  const roster = { subagentSessions: rows, subagentSessionsHydrated: true };
  expect(projectProgressCardRuntime(parent, roster, 2000)).toMatchObject({
    hasActiveSubagentRun: true,
    children: { running: 1, queued: 1, waiting: 1, failed: 1, stopped: 1 },
    waitingOn: "Backend implementation",
    childError: "Backend implementation: Access denied",
  });
  expect(
    projectProgressCardRuntime(parent, { ...roster, subagentSessionsPending: true }, 2000).children,
  ).toBeUndefined();
  expect(
    projectProgressCardRuntime(parent, { ...roster, subagentSessionsHydrated: false }, 2000)
      .children,
  ).toBeUndefined();
});

it("counts an interrupted child as stopped only for its current progress snapshot", () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(4000);
  onTestFinished(() => now.mockRestore());
  const session = { ...parent, hasActiveSubagentRun: false };
  const roster = {
    subagentSessions: [
      { ...child, status: "interrupted" as const, hasActiveRun: false, endedAt: 3000 },
    ],
    subagentSessionsHydrated: true,
  };
  expect(projectProgressCardRuntime(session, roster, 2000)).toMatchObject({
    hasActiveSubagentRun: false,
    children: { running: 0, queued: 0, waiting: 0, failed: 0, stopped: 1 },
  });
  expect(projectProgressCardRuntime(session, roster, 3001).children?.stopped).toBe(0);
  expect(
    projectProgressCardRuntime({ ...session, startedAt: 3500 }, roster, 2000).children?.stopped,
  ).toBe(0);
  now.mockReturnValue(3000 + 30 * 60 * 60_000);
  expect(projectProgressCardRuntime(session, roster, 2000).children?.stopped).toBe(0);
});
