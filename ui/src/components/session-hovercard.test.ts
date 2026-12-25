/* @vitest-environment jsdom */

import type { ProgressCard } from "@openclaw/gateway-protocol";
import { createComponent, createSignal } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  ControlUiSessionPullRequest,
  ControlUiSessionPullRequestSnapshot,
} from "../../../src/gateway/control-ui-contract.js";
import { mountSolid } from "../test-helpers/mount-solid.ts";
import { flush } from "../test-helpers/solid-settle.ts";
import type { SidebarRecentSession } from "./app-sidebar-session-types.ts";
import { SessionHovercard, type SessionHovercardInput } from "./session-hovercard-solid.tsx";

function row(overrides: Partial<SidebarRecentSession> = {}): SidebarRecentSession {
  return {
    key: "agent:main:work",
    hasActiveRun: true,
    createdActor: {
      type: "human",
      id: "alice",
      identity: { type: "profile", id: "alice" },
      label: "Alice Baker",
    },
    workContext: {
      kind: "project",
      name: "openclaw",
      path: "/repo/openclaw",
      cwd: "/work/openclaw",
      branch: "feature/session-hovercard",
    },
    children: [],
    ...overrides,
  } as SidebarRecentSession;
}

function snapshot(
  overrides: Partial<ControlUiSessionPullRequestSnapshot> = {},
): ControlUiSessionPullRequestSnapshot {
  return { status: "ready", pullRequests: [], rateLimited: false, ...overrides };
}

function progressCard(): ProgressCard {
  return {
    sessionKey: "agent:main:work",
    revision: 1,
    updatedAt: Date.now(),
    markdown: "**Release** is ready.",
    steps: [{ step: "Verify", status: "in_progress" }],
  };
}

const updateCards = new WeakMap<HTMLElement, (input: SessionHovercardInput) => void>();

function renderCard(input: SessionHovercardInput, container = document.createElement("div")) {
  const update = updateCards.get(container);
  if (update) {
    update(input);
  } else {
    mountSolid(
      () => {
        const [current, setCurrent] = createSignal(input);
        updateCards.set(container, (next) => setCurrent(next));
        return createComponent(SessionHovercard, {
          get connected() {
            return current().connected;
          },
          get row() {
            return current().row;
          },
          get title() {
            return current().title;
          },
          get selfUserId() {
            return current().selfUserId;
          },
          get avatarAuth() {
            return current().avatarAuth;
          },
          get personActivity() {
            return current().personActivity;
          },
          get pullRequests() {
            return current().pullRequests;
          },
          get progressCard() {
            return current().progressCard;
          },
        });
      },
      { container },
    );
  }
  flush();
  return container;
}

function attributionSummary(container: ParentNode): string {
  return [
    container.querySelector(".session-hovercard__attribution-name")?.textContent,
    container.querySelector(".session-hovercard__attribution-others")?.textContent,
  ]
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
}

describe("session hovercard", () => {
  it("shows the fetched name without requiring a sidebar row", () => {
    const container = renderCard({ title: "Current name" });
    expect(container.querySelector(".session-hovercard__title")?.textContent).toBe("Current name");
    renderCard({}, container);
    expect(container.querySelector(".session-hovercard")).toBeNull();
  });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-17T12:00:00Z"));
  });

  afterEach(() => {
    document.body.replaceChildren();
    vi.useRealTimers();
  });

  it.each([
    { authReady: true, authTokens: ["device-token", "saved-token"], suffix: "agent%3Amain%3Awork" },
    { authReady: false, authTokens: [], suffix: "pending" },
  ])(
    "renders channel avatars with auth ready: $authReady",
    async ({ authReady, authTokens, suffix }) => {
      const container = document.createElement("div");
      if (!authReady) {
        document.body.appendChild(container);
      }
      const channelAvatarUrl = `/__openclaw__/channel-avatar/${suffix}`;
      renderCard(
        { row: row({ channelAvatarUrl }), avatarAuth: { authTokens, authReady } },
        container,
      );

      const avatar = container.querySelector<
        HTMLElement & {
          routeUrl: string;
          authTokens: readonly string[];
          authReady: boolean;
          updateComplete: Promise<boolean>;
        }
      >("openclaw-channel-avatar.session-hovercard__creator-avatar");
      expect(avatar).not.toBeNull();
      expect(avatar?.routeUrl).toBe(channelAvatarUrl);
      expect(avatar?.authTokens).toEqual(authTokens);
      expect(avatar?.authReady).toBe(authReady);
      expect(container.querySelector("openclaw-viewer-avatar")).toBeNull();
      if (!authReady) {
        await customElements.whenDefined("openclaw-channel-avatar");
        await avatar?.updateComplete;
        await vi.waitFor(() => {
          expect(
            avatar?.querySelector(".session-hovercard__creator-avatar-fallback")?.textContent,
          ).toBe("AB");
        });
        expect(avatar?.querySelector("img.channel-avatar")).toBeNull();
        renderCard(
          {
            row: row({
              channelAvatarUrl,
              createdActor: {
                type: "human",
                id: "charlie",
                identity: { type: "profile", id: "charlie" },
                label: "Charlie Delta",
              },
            }),
            avatarAuth: { authTokens, authReady },
          },
          container,
        );
        await avatar?.updateComplete;
        expect(container.querySelector("openclaw-channel-avatar")).toBe(avatar);
        expect(
          avatar?.querySelector(".session-hovercard__creator-avatar-fallback")?.textContent,
        ).toBe("CD");
      }
    },
  );

  it("shows task publications without claiming unknown GitHub state", () => {
    const branch = {
      owner: "example",
      repo: "project",
      branch: "coordination",
      createUrl: "https://github.com/example/project/pull/new/coordination",
    };
    const task = {
      owner: "example",
      repo: "project",
      branch: "fix/child",
      url: "https://github.com/example/project/pull/417",
      number: 417,
      title: "Child publication",
      sourceSessionKey: "agent:main:child",
      sourceAgentId: "main",
    };
    const container = renderCard({
      pullRequests: snapshot({ branch, taskPullRequests: [task], taskPullRequestCount: 1 }),
    });
    const link = container.querySelector<HTMLAnchorElement>(".session-hovercard__pr-row");
    expect(link?.href).toBe(task.url);
    expect(link?.dataset.state).toBeUndefined();
    expect(link?.getAttribute("aria-label")).toContain("Status unavailable");
    expect(link?.getAttribute("aria-label")).toContain("Task branch: fix/child");
    renderCard(
      {
        pullRequests: snapshot({
          taskPullRequests: [task],
          taskPullRequestCount: 30,
          pullRequestCount: 31,
          pullRequests: [
            {
              ...task,
              number: 418,
              url: "https://github.com/example/project/pull/418",
              state: "open",
            },
          ],
        }),
      },
      container,
    );
    expect(container.querySelector(".session-hovercard__pr-count")?.textContent).toBe("31");
    expect(container.querySelector(".session-hovercard__more")?.textContent).toContain("29 more");
    renderCard(
      {
        pullRequests: snapshot({
          taskPullRequests: [task],
          taskPullRequestCount: 30,
          pullRequestCount: 30,
          pullRequests: [
            {
              ...task,
              number: 418,
              url: "https://github.com/example/project/pull/418",
              state: "open",
            },
          ],
        }),
      },
      container,
    );
    expect(container.querySelector(".session-hovercard__pr-count")?.textContent).toBe("30");
    expect(container.querySelectorAll(".session-hovercard__pr-row")).toHaveLength(2);
    expect(container.querySelector(".session-hovercard__more")?.textContent).toContain("28 more");
    const known = { ...task, state: "merged" as const };
    renderCard(
      {
        pullRequests: snapshot({
          pullRequests: [known],
          taskPullRequests: [{ ...task, pullRequest: known }],
        }),
      },
      container,
    );
    expect(container.querySelectorAll(".session-hovercard__pr-row")).toHaveLength(1);
    expect(container.querySelector(".session-hovercard__pr-row")?.getAttribute("data-state")).toBe(
      "merged",
    );
  });

  it("orders active PRs first and preserves accessible external links", () => {
    const requests = (["merged", "draft", "open"] as const).map((state, index) => ({
      number: index + 1,
      owner: "example",
      repo: "project",
      branch: "feature",
      title: `${state} request`,
      url: `https://github.com/example/project/pull/${index + 1}`,
      state,
      additions: 7,
      checks: { state: "passing" as const, passed: 2, failed: 0, skipped: 0, running: 0 },
    }));
    const container = renderCard({ pullRequests: snapshot({ pullRequests: requests }) });
    const links = [...container.querySelectorAll<HTMLAnchorElement>(".session-hovercard__pr-row")];
    expect(links.map((link) => link.dataset.state)).toEqual(["open", "draft", "merged"]);
    expect(links[0]?.href).toBe(requests[2]?.url);
    expect(links[0]?.target).toBe("_blank");
    expect(links[0]?.rel).toContain("noopener");
    expect(links[0]?.querySelector(".session-hovercard__pr-title")?.textContent).toBe(
      "open request",
    );
    expect(
      links[0]?.querySelector(".session-hovercard__pr-state-icon")?.getAttribute("title"),
    ).toBe("Open · CI checks passing");
    expect(links[0]?.getAttribute("aria-label")).toContain("example/project#3");
    expect(links[0]?.getAttribute("aria-label")).toContain("CI checks passing");
    expect(links[0]?.getAttribute("aria-label")).toContain("+7");
  });

  it("swaps the PR number for failing and pending check signals, up to ten rows", () => {
    const request = (number: number, checks?: ControlUiSessionPullRequest["checks"]) =>
      ({
        number,
        owner: "openclaw",
        repo: "openclaw",
        branch: "feature",
        title: `Request ${number}`,
        url: `https://github.com/openclaw/openclaw/pull/${number}`,
        state: "open",
        checks,
      }) satisfies ControlUiSessionPullRequest;
    const pullRequests = [
      request(1, { state: "failing", passed: 1, failed: 5, skipped: 0, running: 0 }),
      request(2, { state: "pending", passed: 0, failed: 0, skipped: 0, running: 2 }),
      ...Array.from({ length: 10 }, (_, index) => request(index + 3)),
    ];
    const container = renderCard({ pullRequests: snapshot({ pullRequests }) });
    const links = [...container.querySelectorAll(".session-hovercard__pr-row")];
    expect(links).toHaveLength(10);
    expect(links[0]?.querySelector(".session-hovercard__pr-checks")?.textContent).toBe("5 failing");
    expect(links[0]?.querySelector(".session-hovercard__pr-number")).toBeNull();
    expect(links[1]?.querySelector(".session-run-spinner")).not.toBeNull();
    expect(links[1]?.querySelector(".session-hovercard__pr-number")).toBeNull();
    expect(links[2]?.querySelector(".session-hovercard__pr-number")?.textContent).toBe("#3");
    expect(container.querySelector(".session-hovercard__pr-count")?.textContent).toBe("12");
    expect(container.querySelector(".session-hovercard__more")?.textContent).toBe("2 more");

    renderCard({ pullRequests: snapshot({ pullRequests: pullRequests.slice(0, 10) }) }, container);
    expect(container.querySelectorAll(".session-hovercard__pr-row")).toHaveLength(10);
    expect(container.querySelector(".session-hovercard__more")).toBeNull();
  });

  it.each(["rate-limited", "unavailable"] as const)(
    "explains %s GitHub lookups with or without retained work and clears the warning after recovery",
    (status) => {
      const container = document.createElement("div");
      const branch = { owner: "openclaw", repo: "openclaw", branch: "feature" };
      const pullRequest = {
        ...branch,
        number: 101,
        title: "Retained pull request",
        url: "https://github.com/openclaw/openclaw/pull/101",
        state: "open" as const,
      };
      for (const work of [{}, { branch }, { pullRequests: [pullRequest] }]) {
        renderCard(
          {
            pullRequests: snapshot({ ...work, status, rateLimited: status === "rate-limited" }),
          },
          container,
        );
        const notice = container.querySelector('[role="status"]');
        expect(notice?.textContent).toContain(
          status === "rate-limited"
            ? "GitHub is limiting requests. Pull request status may be out of date until the limit resets."
            : "Couldn’t refresh pull request status. If you have a pull request link, check GitHub for the latest.",
        );
        if (status === "unavailable") {
          expect(notice?.textContent).not.toContain("rate limit");
        }
      }
      expect(container.querySelector<HTMLAnchorElement>(".session-hovercard__pr-row")?.href).toBe(
        pullRequest.url,
      );
      renderCard({ pullRequests: snapshot({ pullRequests: [pullRequest] }) }, container);
      expect(container.querySelector('[role="status"]')).toBeNull();
      expect(container.textContent).toContain(pullRequest.title);
    },
  );

  it.each([
    {
      branch: "feature",
      changedFiles: 3,
      additions: 12,
      deletions: 4,
      createUrl: "https://github.com/openclaw/openclaw/pull/new/feature",
    },
    { branch: "local-only", changedFiles: 2, additions: 18, deletions: 1, createUrl: undefined },
  ])("keeps branch changes on the location row without a create action: $branch", (branch) => {
    const container = renderCard({
      row: branch.createUrl
        ? row({ workSession: true, subtitle: "openclaw/openclaw · feature" })
        : undefined,
      pullRequests: snapshot({ branch: { owner: "openclaw", repo: "openclaw", ...branch } }),
    });
    expect(container.querySelector(".session-hovercard__additions")?.textContent).toBe(
      `+${branch.additions}`,
    );
    expect(container.querySelector(".session-hovercard__deletions")?.textContent).toBe(
      `−${branch.deletions}`,
    );
    expect(container.querySelector(".session-hovercard__section--prs")).toBeNull();
    expect(container.textContent).not.toContain("Create PR");
    expect(
      container.querySelector(".session-hovercard__context-row .session-hovercard__diff"),
    ).not.toBeNull();
  });

  it("reserves the task area for progress reports, never the latest message", () => {
    const latestMessage = "Land";
    const container = renderCard({
      row: row({ lastMessagePreview: latestMessage }),
    });

    expect(container.textContent).not.toContain(latestMessage);
    expect(container.querySelector(".session-hovercard__task")).toBeNull();
  });

  it.each([
    { hasActiveRun: true, updateOffset: -1, status: "running", expectedActive: true },
    { hasActiveRun: false, updateOffset: 1, status: "running", expectedActive: false },
    { hasActiveRun: true, updateOffset: -1, status: "done", expectedActive: true },
    { hasActiveRun: true, updateOffset: -1, status: "queued", expectedActive: false },
  ] satisfies {
    hasActiveRun: boolean;
    updateOffset: number;
    status: SidebarRecentSession["status"];
    expectedActive: boolean;
  }[])(
    "uses session activity for unfinished progress with run state %j",
    ({ hasActiveRun, updateOffset, status, expectedActive }) => {
      const startedAt = Date.now();
      const container = renderCard({
        row: row({ startedAt, status, hasActiveRun }),
        progressCard: { ...progressCard(), updatedAt: startedAt + updateOffset },
      });

      const plan = container.querySelector(".session-hovercard__plan-row");
      expect(plan?.getAttribute("aria-label")).toBe(
        expectedActive ? "Verify, in progress" : "Verify, paused",
      );
      expect(plan?.querySelector(".session-run-spinner") !== null).toBe(expectedActive);
      expect(plan?.querySelector("polyline") !== null).toBe(!expectedActive);
    },
  );

  it("keeps running helper activity when the parent queues without a separate runtime line", () => {
    const card = { ...progressCard(), updatedAt: 99 };
    const session = row({
      startedAt: 100,
      endedAt: 110,
      status: "done",
      hasActiveRun: false,
      hasActiveSubagentRun: true,
    });
    const container = renderCard({ row: session, progressCard: card, connected: true });
    expect(container.querySelector(".session-progress-card__runtime")).toBeNull();
    expect(
      container.querySelector(".session-hovercard__plan-row")?.getAttribute("aria-label"),
    ).toBe("Verify, in progress");
    expect(container.querySelector(".session-run-spinner")).not.toBeNull();
    renderCard(
      {
        row: { ...session, status: "queued", startedAt: 120, hasActiveRun: true },
        progressCard: card,
        connected: true,
      },
      container,
    );
    expect(
      container.querySelector(".session-hovercard__plan-row")?.getAttribute("aria-label"),
    ).toBe("Verify, in progress");
    renderCard({ row: session, progressCard: card, connected: false }, container);
    expect(container.querySelector(".session-progress-card__runtime")).toBeNull();
    expect(container.querySelector(".session-run-spinner")).toBeNull();
    expect(
      container.querySelector(".session-hovercard__plan-row")?.getAttribute("aria-label"),
    ).toBe("Verify, paused");
  });

  it.each([
    { steps: ["completed", "pending", "in_progress", "pending"], step: "Step 2", count: "1/4" },
    { steps: ["completed", "pending", "pending"], step: "Step 1", count: "1/3" },
    { steps: ["completed"], step: null, count: null },
    { steps: ["completed"], step: null, count: null, markdown: "Release ready." },
    { steps: [], step: null, count: null, markdown: "Release ready." },
  ] satisfies {
    steps: NonNullable<ProgressCard["steps"]>[number]["status"][];
    step: string | null;
    count: string | null;
    markdown?: string;
  }[])("selects unfinished progress from $steps", ({ steps, step, count, markdown }) => {
    const container = renderCard({ row: row(), progressCard: progressCard() });
    renderCard(
      {
        row: row(),
        progressCard: {
          ...progressCard(),
          markdown,
          steps: steps.map((status, index) => ({ step: `Step ${index}`, status })),
        },
      },
      container,
    );
    expect(Boolean(container.querySelector(".session-hovercard__plan-row"))).toBe(Boolean(step));
    expect(Boolean(container.querySelector(".session-hovercard__notepad"))).toBe(
      Boolean(step || markdown),
    );
    expect(container.querySelector(".session-hovercard__plan-step")?.textContent ?? null).toBe(
      step,
    );
    expect(container.querySelector(".session-hovercard__plan-count")?.textContent ?? null).toBe(
      count,
    );
    expect(container.querySelector(".session-hovercard__notepad-title")?.textContent ?? null).toBe(
      step || markdown ? "Task progress" : null,
    );
    expect(Boolean(container.querySelector(".session-hovercard__commentary"))).toBe(
      Boolean(markdown),
    );
  });

  it.each([
    { hasCreator: true, participantCount: 7, summary: "Alice Baker & 5 others" },
    { hasCreator: false, participantCount: 5, summary: "Mira & 3 others" },
  ])(
    "deduplicates attribution identities with creator: $hasCreator",
    ({ hasCreator, participantCount, summary }) => {
      const session = row();
      const participants: NonNullable<SidebarRecentSession["participants"]> = [
        { identity: { type: "profile", id: "self" }, label: "You" },
        { identity: { type: "profile", id: "mira" }, label: "Mira" },
        { identity: { type: "profile", id: "riley" }, label: "Riley" },
      ];
      if (hasCreator) {
        participants.unshift({ identity: { type: "profile", id: "alice" }, label: "Alice Baker" });
        participants.push({ identity: { type: "profile", id: "mira" }, label: "Mira duplicate" });
      }
      const container = renderCard({
        selfUserId: "self",
        row: row({
          createdActor: hasCreator ? session.createdActor : undefined,
          participants,
          participantCount,
        }),
      });
      expect(attributionSummary(container)).toBe(summary);
      if (hasCreator) {
        expect(
          container.querySelector(".session-hovercard__attribution")?.getAttribute("aria-label"),
        ).toBe("Alice Baker, 5 more participants");
      }
    },
  );

  it.each([true, false])(
    "renders authoritative participant projections (expanded: %s)",
    async (expanded) => {
      const container = document.body.appendChild(document.createElement("div"));
      const navigate = vi.fn();
      const participants: NonNullable<SidebarRecentSession["participants"]> = [
        { identity: { type: "profile", id: "mira" }, label: "Mira" },
        { identity: { type: "profile", id: "riley" }, label: "Riley" },
        { identity: { type: "profile", id: "sam" }, label: "Sam" },
        { identity: { type: "profile", id: "lee" }, label: "Lee" },
      ];
      const self: (typeof participants)[number] = {
        identity: { type: "profile", id: "self" },
        label: "You",
      };
      renderCard(
        {
          selfUserId: "self",
          row: row({
            participants: expanded ? [self, ...participants.slice(0, 3)] : participants,
            expandedParticipants: expanded ? [self, ...participants] : undefined,
            participantCount: 5,
          }),
          personActivity: expanded ? { basePath: "", navigate } : undefined,
        },
        container,
      );

      const facepile = container.querySelector<HTMLElement & { updateComplete: Promise<boolean> }>(
        "openclaw-viewer-facepile",
      );
      await facepile?.updateComplete;
      if (!expanded) {
        expect(
          facepile?.querySelectorAll(".viewer-avatar:not(.viewer-avatar--overflow)"),
        ).toHaveLength(4);
        expect(facepile?.querySelector(".viewer-avatar--overflow")?.textContent).toBe("+1");
        return;
      }
      expect(attributionSummary(container)).toBe("Alice Baker & 4 others");
      const participantLinks = [
        ...container.querySelectorAll<HTMLAnchorElement>("openclaw-viewer-facepile a"),
      ];
      expect(participantLinks.map((link) => link.getAttribute("href"))).toEqual([
        "/activity/mira",
        "/activity/riley",
        "/activity/sam",
        "/activity/lee",
      ]);

      const participantsTooltip = container.querySelector<
        HTMLElement & { updateComplete: Promise<boolean> }
      >("openclaw-tooltip.session-hovercard__participants-tooltip");
      await participantsTooltip?.updateComplete;
      expect(participantsTooltip?.hasAttribute("open-on-click")).toBe(true);
      const participantTrigger = participantsTooltip?.querySelector<HTMLButtonElement>(
        ".session-hovercard__attribution-others",
      );
      const touchDown = new MouseEvent("pointerdown", { bubbles: true });
      Object.defineProperty(touchDown, "pointerType", { value: "touch" });
      participantTrigger?.dispatchEvent(touchDown);
      participantTrigger?.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
      participantTrigger?.click();
      await participantsTooltip?.updateComplete;
      expect(participantsTooltip?.hasAttribute("open")).toBe(true);
      expect(participantTrigger?.textContent).toContain("4 others");
      expect(
        [
          ...(participantsTooltip?.querySelectorAll<HTMLAnchorElement>(
            ".session-hovercard__participant-link",
          ) ?? []),
        ].map((link) => link.getAttribute("href")),
      ).toEqual(["/activity/mira", "/activity/riley", "/activity/sam", "/activity/lee"]);

      participantLinks[1]?.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true }),
      );
      expect(navigate).toHaveBeenCalledWith("riley", "Riley");

      participantsTooltip
        ?.querySelector<HTMLAnchorElement>('.session-hovercard__participant-link[href$="lee"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      expect(navigate).toHaveBeenLastCalledWith("lee", "Lee");
    },
  );

  it("retains an open participant menu and focused attribution while progress and PR facts refresh", async () => {
    const container = document.body.appendChild(document.createElement("div"));
    const input: SessionHovercardInput = {
      row: row({
        participants: [{ identity: { type: "profile", id: "mira" }, label: "Mira" }],
        participantCount: 1,
      }),
      personActivity: { basePath: "", navigate: vi.fn() },
      progressCard: progressCard(),
    };
    renderCard(input, container);
    const tooltip = container.querySelector<HTMLElement & { updateComplete: Promise<boolean> }>(
      "openclaw-tooltip.session-hovercard__participants-tooltip",
    )!;
    await tooltip.updateComplete;
    const trigger = tooltip.querySelector<HTMLButtonElement>(
      ".session-hovercard__attribution-others",
    )!;
    const pointer = new MouseEvent("pointerdown", { bubbles: true });
    Object.defineProperty(pointer, "pointerType", { value: "touch" });
    trigger.dispatchEvent(pointer);
    trigger.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
    trigger.click();
    await tooltip.updateComplete;
    expect(tooltip.hasAttribute("open")).toBe(true);
    const name = container.querySelector<HTMLAnchorElement>(
      ".session-hovercard__attribution-name",
    )!;
    const markdown = container.querySelector(".session-progress-card__markdown")!;
    trigger.focus();

    renderCard(
      {
        ...input,
        row: { ...input.row!, label: "Refreshed session" },
        progressCard: { ...progressCard(), markdown: "**Updated** release notes." },
        pullRequests: snapshot({ status: "unavailable" }),
      },
      container,
    );
    await tooltip.updateComplete;
    expect(container.querySelector(".session-hovercard__participants-tooltip")).toBe(tooltip);
    expect(tooltip.querySelector(".session-hovercard__attribution-others")).toBe(trigger);
    expect(tooltip.hasAttribute("open")).toBe(true);
    expect(container.querySelector(".session-hovercard__attribution-name")).toBe(name);
    expect(document.activeElement).toBe(trigger);
    expect(container.querySelector(".session-progress-card__markdown")).toBe(markdown);
    expect(container.querySelector(".session-hovercard__title")?.textContent).toBe(
      "Refreshed session",
    );
    renderCard({}, container);
    expect(container.childElementCount).toBe(0);
  });
});
