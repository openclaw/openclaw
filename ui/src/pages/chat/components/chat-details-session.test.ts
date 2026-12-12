/* @vitest-environment jsdom */
import { Loading, createComponent, createSignal } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import type { SessionsDiffResult } from "../../../../../packages/gateway-protocol/src/index.js";
import { fnv1aUtf16 } from "../../../../../src/shared/fnv1a.js";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import type { GatewaySessionRow } from "../../../api/types.ts";
import type { ApplicationContext } from "../../../app/context.ts";
import { disposeSidebarContextLifecycles } from "../../../test-helpers/app-sidebar-context-lifecycle.ts";
import { createContext, createSessions } from "../../../test-helpers/app-sidebar.ts";
import { createApplicationGateway } from "../../../test-helpers/application-context-fixtures.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../../test-helpers/gateway-methods.ts";
import { mountSolid } from "../../../test-helpers/mount-solid.ts";
import { restorePropertyDescriptor } from "../../../test-helpers/property-descriptor.ts";
import { createActiveSessionPlacement } from "../../../test-helpers/session-placement.ts";
import { createSolidApplicationContextProvider } from "../../../test-helpers/solid-application-context.tsx";
import { flush, waitForSolid } from "../../../test-helpers/solid-settle.ts";
import { ChatContextPanel } from "./chat-context-panel.tsx";
import { ChatDetailsEnvironmentMobile } from "./chat-details-environment-mobile.tsx";
import { ChatDetailsEnvironment } from "./chat-details-environment.tsx";
import { ChatDetailsSession } from "./chat-details-session.tsx";
import type { ChatDetailsProps } from "./chat-details-types.ts";
import type { ChatPanePlacementProps } from "./chat-pane-placement.tsx";
import { publication, sessionBranch, pullRequest } from "./chat-pull-requests.test-support.ts";

async function mount(overrides: Partial<ChatDetailsProps> = {}, context?: ApplicationContext) {
  const value: ChatDetailsProps = {
    sessionKey: "agent:main:details",
    currentAgentId: "main",
    messages: [],
    selectedSession: { key: "agent:main:details", kind: "direct" },
    ...overrides,
  };
  const view = mountSolid(
    () =>
      createComponent(Loading, {
        get children() {
          return createComponent(ChatDetailsSession, { props: value, presented: true });
        },
      }),
    { wrapper: context ? createSolidApplicationContextProvider(context).wrapper : undefined },
  );
  const element = await waitForSolid(() => {
    const host = view.container.querySelector("openclaw-chat-details-session");
    expect(host).not.toBeNull();
    return host!;
  });
  await element.updateComplete;
  return element;
}
async function updateDetails(element: ChatDetailsSession, patch: Partial<ChatDetailsProps> = {}) {
  element.props = { ...element.props!, ...patch };
  await element.updateComplete;
}
it("hides only the authenticated viewer's complete self-only desktop People section", async () => {
  const self = { identity: { type: "profile", id: "alex" }, label: "Alex" } as const;
  const actor = { type: "human", id: "native-alex", ...self } as const;
  const { gateway, publish } = createApplicationGateway();
  const context = createContext(gateway, createSessions("main", []));
  onTestFinished(disposeSidebarContextLifecycles);
  const element = await mount(
    {
      sessionFactsReady: true,
      desktopPresentation: {
        peopleLabel: "People",
        outputsLabel: "Outputs",
        subagentsWorkingLabel: "Working",
      },
    },
    context,
  );
  element.desktop = true;
  const section = () => element.querySelector('[data-details-group="people"]');
  const select = async (facts: Partial<GatewaySessionRow>, visible: boolean) => {
    await updateDetails(element, {
      selectedSession: { key: "agent:main:details", kind: "direct", ...facts },
    });
    expect(Boolean(section())).toBe(visible);
  };
  const onlySelf = {
    owner: { actor },
    createdActor: actor,
    participants: [self],
    participantCount: 1,
  };
  await select(onlySelf, true);
  publish({
    ...gateway.snapshot,
    selfUser: {
      id: "unrelated-native-id",
      identity: self.identity,
      name: "Different display name",
    },
  });
  await waitForSolid(() => expect(section()).toBeNull());
  // sessions.describe omits the owner from participants and omits empty metadata on the wire.
  await select({ owner: { actor }, createdActor: actor }, false);
  await select({ owner: { actor }, participants: [], participantCount: 0 }, false);
  await select({ ...onlySelf, participantCount: undefined }, false);
  await select({ ...onlySelf, participants: [self, { ...self, label: "Duplicate self" }] }, false);
  const other = { identity: { type: "profile", id: "other" }, label: "Alex" } as const;
  await select(
    { owner: { actor: { type: "human", id: "other", ...other } }, participantCount: 0 },
    true,
  );
  await select({ ...onlySelf, expandedParticipants: [self, other], participantCount: 2 }, true);
  for (const facts of [
    { ...onlySelf, participantCount: 2 },
    { ...onlySelf, owner: { actor: { type: "human" as const, id: "alex", label: "Alex" } } },
    { ...onlySelf, createdActor: { type: "human" as const, id: "alex", label: "Alex" } },
    {
      participantCount: 1,
      participants: [
        {
          identity: {
            type: "remote" as const,
            pluginId: "chat",
            domain: "team",
            idKind: "user",
            id: "alex",
          },
          label: "Alex",
        },
      ],
    },
  ]) {
    await select(facts, true);
  }
  await select(onlySelf, false);
  await updateDetails(element, { sessionFactsReady: false });
  expect(section()).not.toBeNull();
  await updateDetails(element, { sessionFactsReady: true });
  expect(section()).toBeNull();
  publish({ ...gateway.snapshot, selfUser: { id: "alex", name: "Alex" } });
  await waitForSolid(() => expect(section()).not.toBeNull());
  publish({ ...gateway.snapshot, selfUser: undefined });
  await waitForSolid(() => expect(section()).not.toBeNull());
  // The pane projects its account-scoped display profile while hello is pending. A
  // solitary matching profile still isn't proof that the previous People list settled.
  await updateDetails(element, { sessionFactsReady: false, userId: self.identity.id });
  expect(section()).not.toBeNull();
  await updateDetails(element, {
    cachedDetails: {
      locale: "en",
      selfOnlyPeople: true,
      session: { createdActor: actor, participantCount: 0 },
    },
  });
  expect(section()).toBeNull();
  await select({ ...onlySelf, participantCount: 2 }, true);
  await select({ ...onlySelf, createdActor: { type: "human", id: "untyped" } }, true);
  await select({ ...onlySelf, participants: [other] }, true);
  await select(onlySelf, false);
  const sharing: NonNullable<ChatDetailsProps["sharing"]> = {
    loading: false,
    result: {
      sessionKey: "agent:main:details",
      members: [{ identityId: "silent", addedAt: 1 }],
      identities: [{ type: "human", id: "silent" }],
      role: "owner",
      allowedVisibilities: ["shared"],
    },
  };
  await updateDetails(element, { sharing });
  expect(section()).not.toBeNull();
  await updateDetails(element, { sharing: { ...sharing, sessionId: "previous-session" } });
  expect(section()).toBeNull();
  await updateDetails(element, { userId: other.identity.id });
  expect(section()).not.toBeNull();
  await updateDetails(element, { userId: self.identity.id });
  publish({ ...gateway.snapshot, selfUser: null });
  await waitForSolid(() => expect(section()).not.toBeNull());
});
it("previews five ordered pull requests only in desktop Details", async () => {
  const pullRequests = [1, 2, 3, 4, 5, 6].map((number) =>
    pullRequest({
      number,
      state: number === 1 ? "closed" : "open",
      url: `https://github.com/openclaw/openclaw/pull/${number}`,
    }),
  );
  const element = await mount({ pullRequests });
  await vi.dynamicImportSettled();
  const links = () =>
    [...element.querySelectorAll<HTMLAnchorElement>(".chat-pr__link")].map((link) => link.href);
  const preview = pullRequests.slice(1).map((pr) => pr.url);
  const all = [...preview, pullRequests[0]!.url];
  expect(links()).toEqual(all);
  element.desktop = true;
  await element.updateComplete;
  await vi.dynamicImportSettled();
  expect(links()).toEqual(preview);
  const more = element.querySelector<HTMLButtonElement>(".chat-details__more")!;
  expect(more.textContent).toBe("Show 1 more");
  more.click();
  flush();
  expect(links()).toEqual(all);
  expect(more.textContent).toBe("Show less");
  more.click();
  flush();
  expect(links()).toEqual(preview);
  await updateDetails(element, { pullRequests: pullRequests.slice(1) });
  expect(element.querySelector(".chat-details__more")).toBeNull();
});
it("omits empty linked-work disclosures and opens arriving pull requests", async () => {
  const element = await mount();
  const linkedWork = () =>
    element.querySelector(
      '[data-details-group="pull-requests"], [data-details-group="automations"], [data-details-group="subagents"], [data-details-group="processes"]',
    );
  expect(linkedWork()).toBeNull();
  await updateDetails(element, {
    pullRequests: [pullRequest()],
  });
  const group = element.querySelector<HTMLDetailsElement>('[data-details-group="pull-requests"]')!;
  expect(group.open).toBe(true);
  expect(group.querySelector("summary")?.textContent).toContain("Pull requests");
  group.open = false;
  group.dispatchEvent(new Event("toggle"));
  flush();
  await updateDetails(element);
  expect(group.open).toBe(false);
  const pullRequests = element.props!.pullRequests;
  await updateDetails(element, { pullRequests: [] });
  expect(linkedWork()).toBeNull();
  expect(element.querySelector(".chat-details-session > summary")).toBeNull();
  const openChanges = vi.fn();
  await updateDetails(element, { onOpenSessionDiff: openChanges });
  expect(element.querySelector('[data-details-group="pull-requests"]')).toBeNull();
  expect(element.querySelector('[data-details-group="environment"]')).toBeNull();
  expect(openChanges).not.toHaveBeenCalled();
  await updateDetails(element, { onOpenSessionDiff: undefined });
  expect(linkedWork()).toBeNull();
  await updateDetails(element, { pullRequests });
  expect(
    element.querySelector<HTMLDetailsElement>('[data-details-group="pull-requests"]')?.open,
  ).toBe(true);
});
it("keeps compaction busy until the owning request settles and uses the current callback", async () => {
  const pending = createDeferred();
  const compact = vi.fn(() => pending.promise);
  const { gateway, publish } = createApplicationGateway();
  const request = createGatewayRequestMock(() => ({
    sessions: [
      {
        key: "agent:main:details",
        contextWeight: {
          source: "run",
          generatedAt: 1,
          systemPrompt: { chars: 4000, projectContextChars: 0, nonProjectContextChars: 4000 },
          injectedWorkspaceFiles: [],
          skills: { promptChars: 0, entries: [] },
          tools: { listChars: 0, schemaChars: 0, entries: [] },
        },
      },
    ],
  }));
  publish({
    ...gateway.snapshot,
    phase: "connected",
    client: createTestGatewayClient(request),
    hello: gatewayHelloForMethods(["sessions.usage"]),
  });
  const view = mountSolid(() =>
    createComponent(ChatContextPanel, {
      presented: true,
      details: {
        currentAgentId: "main",
        pullRequestsGateway: gateway,
        selectedSession: {
          key: "agent:main:details",
          kind: "direct",
          totalTokens: 50000,
          contextTokens: 100000,
        },
        onCompact: compact,
      },
    }),
  );
  const element = view.container.querySelector("openclaw-chat-context-panel")!;
  await element.updateComplete;
  await waitForSolid(() =>
    expect(element.querySelector<HTMLButtonElement>(".chat-context__compact")?.disabled).toBe(
      false,
    ),
  );
  const button = element.querySelector<HTMLButtonElement>(".chat-context__compact")!;
  try {
    button.click();
    await waitForSolid(() => {
      expect(button.disabled).toBe(true);
      expect(button.textContent).toContain("Compacting");
    });
    expect(compact).toHaveBeenCalledOnce();
    button.click();
    expect(compact).toHaveBeenCalledOnce();
  } finally {
    pending.resolve();
  }
  await waitForSolid(() => expect(button.disabled).toBe(false));
  const replacement = vi.fn(async () => {});
  element.details = { ...element.details!, onCompact: replacement };
  await element.updateComplete;
  button.click();
  await waitForSolid(() => expect(replacement).toHaveBeenCalledOnce());
  expect(compact).toHaveBeenCalledOnce();
});
it("keeps immutable creator, mutable owner and participants distinct without claiming live presence", async () => {
  const element = await mount({
    selectedSession: {
      key: "agent:main:details",
      kind: "direct",
      createdActor: { type: "human", id: "creator", label: "Original creator" },
      owner: { actor: { type: "human", id: "owner", label: "Current owner" } },
      participants: [{ identity: { type: "profile", id: "participant" }, label: "Contributor" }],
      participantCount: 3,
    },
  });
  const creatorText = () => element.querySelector(".chat-details__creator")?.textContent;
  const participants = element.querySelector<HTMLDetailsElement>(".chat-details__participants")!;
  expect(creatorText()).toContain("Original creator");
  expect(creatorText()).not.toContain("Current owner");
  expect(participants.textContent).toContain("Current owner");
  expect(element.textContent).toContain("3 participants");
  expect(element.textContent).toContain("2 more participants");
  expect(element.textContent).not.toMatch(/online|viewers/i);
  expect(participants.open).toBe(false);
  const replaceOwner = async (actor: NonNullable<GatewaySessionRow["owner"]>["actor"]) => {
    await updateDetails(element, {
      selectedSession: { ...element.props!.selectedSession!, owner: { actor } },
    });
  };
  for (const desktop of [false, true]) {
    element.desktop = desktop;
    await updateDetails(element, {
      desktopPresentation: desktop
        ? { peopleLabel: "People", outputsLabel: "Outputs", subagentsWorkingLabel: "Working" }
        : undefined,
      desktopDisclosures: { expanded: { people: true }, onExpandedChange() {} },
    });
    const owners: NonNullable<GatewaySessionRow["owner"]>["actor"][] = [
      { type: "human", id: "replacement", label: "Replacement owner" },
      { type: "agent", id: "fallback-id" },
      { type: "system" },
    ];
    for (const actor of owners) {
      await replaceOwner(actor);
      expect(element.querySelector(".chat-details__person")?.textContent).toBe(
        `Owner${actor.label || actor.id || actor.type}`,
      );
      expect(creatorText()).toContain("Original creator");
    }
  }
  await replaceOwner({
    type: "human",
    id: "projected",
    label: "Projected owner",
    identity: { type: "profile", id: "projected" },
  });
  await vi.dynamicImportSettled();
  await waitForSolid(() =>
    expect(element.querySelector(".chat-details-people")?.textContent).toContain("Projected owner"),
  );
  expect(element.querySelector(".chat-details__person")).toBeNull();
});
it("shows participant controls only while the session has participants", async () => {
  const element = await mount();
  expect(element.querySelector(".chat-details__meta-actions")).toBeNull();
  await updateDetails(element, {
    selectedSession: {
      ...element.props!.selectedSession!,
      participants: [{ identity: { type: "profile", id: "participant" }, label: "Contributor" }],
    },
  });
  expect(element.querySelector(".chat-details__participants")?.textContent).toContain(
    "1 participants",
  );
  await updateDetails(element, {
    selectedSession: { ...element.props!.selectedSession!, participantCount: 0 },
  });
  expect(element.querySelector(".chat-details__meta-actions")).toBeNull();
});
it("uses the current PR renderer and preserves CI session identity and branch dismissal", async () => {
  const element = await mount({
    pullRequestsSessionId: "incarnation-7",
    pullRequests: [
      pullRequest({
        title: "A compact PR title",
        additions: 84,
        deletions: 41,
        checks: undefined,
        checksUrl: undefined,
      }),
    ],
  });
  await waitForSolid(() =>
    expect(element.querySelector(".chat-pr__title")?.textContent).toBe("A compact PR title"),
  );
  const link = element.querySelector(".chat-pr__link")!;
  expect(link.getAttribute("href")).toBe("https://github.com/openclaw/openclaw/pull/103469");
  expect(element.querySelector("openclaw-chat-ci-automation")).toBeNull();
  element.querySelector<HTMLButtonElement>(".chat-pr__actions button")!.click();
  flush();
  const menu = element.querySelector(".chat-pr__actions")!;
  for (const fact of ["openclaw/openclaw", "#103469", "Open", "+84", "−41"]) {
    expect(menu.textContent).toContain(fact);
  }
  await waitForSolid(() =>
    expect(menu.querySelector("button")?.getAttribute("aria-expanded")).toBe("true"),
  );
  menu.querySelector<HTMLButtonElement>('[data-value="monitoring"]')!.click();
  await vi.dynamicImportSettled();
  await waitForSolid(() =>
    expect(
      element.querySelector('openclaw-chat-ci-automation input[type="checkbox"]'),
    ).not.toBeNull(),
  );
  const automation = element.querySelector("openclaw-chat-ci-automation");
  expect(automation).toHaveProperty("sessionId", "incarnation-7");
  expect(automation).toHaveProperty("presented", true);
  menu.querySelector<HTMLButtonElement>("button")!.click();
  await waitForSolid(() => expect(automation).toHaveProperty("presented", false));
  expect(element.querySelector("openclaw-chat-ci-automation")).toBe(automation);
  await updateDetails(element, {
    pullRequests: [],
    pullRequestsBranch: sessionBranch(),
    pullRequestsBranchDismissed: true,
  });
  expect(element.querySelector(".chat-pr")).toBeNull();
});
it.each([false, true])(
  "omits subsessions from Details, including retained snapshots (desktop=%s)",
  async (desktop) => {
    const parent = "agent:main:details";
    const child = (key: string, label: string): GatewaySessionRow => ({
      key,
      label,
      kind: "direct",
      parentSessionKey: parent,
      status: "done",
    });
    const ordinary = child("agent:main:acp:coder", "Ordinary child");
    const native = child("agent:main:subagent:review", "Native review");
    const element = await mount({
      subagentSessions: [ordinary, native],
      subagentSessionsHydrated: true,
      onOpenSubagent: vi.fn(),
      onOpenSubagents: vi.fn(),
      desktopPresentation: {
        peopleLabel: "People",
        outputsLabel: "Outputs",
        subagentsWorkingLabel: "Working",
      },
    });
    element.desktop = desktop;
    await element.updateComplete;
    await waitForSolid(() => expect(element.textContent).toContain("Native review"));
    expect(element.textContent).not.toContain("Ordinary child");
    await updateDetails(element, { subagentSessions: [ordinary] });
    expect(element.querySelector('[data-details-group="subagents"]')).toBeNull();
    await updateDetails(element, {
      subagentSessionsHydrated: false,
      cachedDetails: {
        locale: "en",
        subagents: {
          total: 1,
          rows: [{ key: ordinary.key, label: ordinary.label!, status: "done", listed: false }],
          counts: [{ status: "done", count: 1, listed: false }],
        },
      },
    });
    expect(element.querySelector('[data-details-group="subagents"]')).toBeNull();
  },
);

it("groups every direct subagent with counts, live activity first, and a bounded preview", async () => {
  const parent = "agent:main:details";
  const child = (slug: string, state: Partial<GatewaySessionRow>): GatewaySessionRow => ({
    key: `agent:main:subagent:${slug}`,
    kind: "direct",
    label: slug,
    spawnedBy: parent,
    ...state,
  });
  const active = child("review", {
    hasActiveRun: true,
    activeRunIds: ["run-1"],
    sessionId: "child-1",
    startedAt: Date.now() - 65_000,
    observerDigest: {
      runId: "run-1",
      revision: 1,
      updatedAt: 1,
      headline: "Comparing themes",
      health: "on-track",
    },
  });
  const openSubagents = vi.fn();
  const element = await mount({
    selectedSession: { key: parent, kind: "direct", hasActiveSubagentRun: true },
    subagentSessions: [
      active,
      child("queued", { status: "queued" }),
      child("docs", { status: "done" }),
      child("bench", { status: "timeout" }),
      child("lint", { status: "killed" }),
      child("archived", { status: "done", archived: true }),
      child("other-parent", { status: "done", spawnedBy: "agent:main:elsewhere" }),
    ],
    subagentSessionsHydrated: true,
    onOpenSubagents: openSubagents,
  });
  expect(element.querySelector('[data-details-group="processes"]')).toBeNull();
  const lane = element.querySelector<HTMLDetailsElement>('[data-details-group="subagents"]')!;
  expect(lane.open).toBe(true);
  const summary = lane.querySelector("summary")!;
  expect(summary.querySelector(".chat-details__tally-summary")?.textContent).toBe(
    "1 running · 1 queued · 1 done · 1 failed · 1 stopped",
  );
  // The bar sits in the heading so a collapsed group still shows it.
  expect(
    [...summary.querySelectorAll<HTMLElement>(".chat-details__tally-segment")].map(
      (segment) => segment.dataset.state,
    ),
  ).toEqual(["done", "failed", "stopped", "running", "queued"]);
  // Load the lazy live activity first: a cold CI import can outlast a polling budget.
  await vi.dynamicImportSettled();
  const live = lane.querySelector(".chat-subagent-activity")!;
  expect(live).not.toBeNull();
  expect(live.querySelector(".chat-details__agent-avatar")?.getAttribute("style")).toContain(
    String(fnv1aUtf16(active.key) % 360),
  );
  expect(live.querySelector(".chat-subagent-activity__name")?.textContent).toBe("review");
  const shownKeys = () =>
    [...live.querySelectorAll<HTMLElement>("[data-subagent-session-key]")].map((row) =>
      row.dataset.subagentSessionKey?.replace("agent:main:subagent:", ""),
    );
  expect(shownKeys()).toEqual(["review", "queued", "bench"]);
  const more = lane.querySelector<HTMLButtonElement>(".chat-details__more")!;
  expect(more.textContent).toBe("Show 2 more");
  more.click();
  flush();
  expect(shownKeys()).toEqual(["review", "queued", "bench", "lint", "docs"]);
  expect(more.textContent).toBe("Show less");
  expect(
    live
      .querySelector('[data-subagent-session-key="agent:main:subagent:bench"]')
      ?.querySelector(".chat-subagent-activity__status")?.textContent,
  ).toBe("Failed");
  const review = live.querySelector('[data-subagent-session-key="agent:main:subagent:review"]')!;
  expect(review.querySelector(".chat-subagent-activity__status")?.textContent).toBe(
    "Comparing themes",
  );
  expect(review.querySelector(".chat-subagent-activity__elapsed-compact")?.textContent).not.toBe(
    "",
  );
  lane.querySelector<HTMLButtonElement>(".chat-details__navigation")!.click();
  expect(openSubagents).toHaveBeenCalledOnce();
  element.presented = false;
  await element.updateComplete;
  expect(element.querySelector(".chat-subagent-activity")).toBeNull();
  lane.querySelector<HTMLButtonElement>(".chat-details__navigation")?.click();
  expect(openSubagents).toHaveBeenCalledOnce();
  element.presented = true;
  await updateDetails(element, {
    selectedSession: { key: parent, kind: "direct", hasActiveSubagentRun: false },
    subagentSessions: [child("done", { status: "done" })],
  });
  const finished = element.querySelector('[data-details-group="subagents"]')!;
  await waitForSolid(() =>
    expect(finished.querySelector(".chat-details__tally-summary")?.textContent).toBe("1 done"),
  );
  expect(finished.querySelector(".chat-details__more")).toBeNull();
  await waitForSolid(() =>
    expect(finished.querySelector(".chat-subagent-activity")).not.toBeNull(),
  );
  const completed = finished.querySelector(".chat-subagent-activity")!;
  expect(completed.querySelector(".chat-subagent-activity__status")?.textContent).toBe("Completed");
  await updateDetails(element, { subagentSessionsHydrated: false });
  expect(element.querySelector('[data-details-group="subagents"]')).toBeNull();
});

it("shows live environment facts without duplicating composer context", async () => {
  const element = await mount({
    detailsWorkspace: { label: "project", root: "/workspace/project", branch: "feature/details" },
    selectedSession: {
      key: "agent:main:details",
      kind: "direct",
      execNode: "Design workstation",
      model: "demo-model",
      totalTokens: 64000,
      totalTokensFresh: true,
      contextTokens: 128000,
      inputTokens: 1200,
      outputTokens: 450,
    },
  });
  await vi.dynamicImportSettled();
  const environment = element.querySelector('[data-details-group="environment"]')!;
  await waitForSolid(() => expect(environment.textContent).toContain("feature/details"));
  expect(environment.textContent).not.toContain("Design workstation");
  expect(environment.textContent).not.toContain("/workspace/project");
  expect(environment.querySelector('[aria-label="Copy path"]')).toBeNull();
  expect(element.querySelector(".chat-details__context")).toBeNull();
});

it.each([
  "/home/private-user/.openclaw/workspace/",
  "C:\\Users\\private-user\\.openclaw\\workspace\\",
])("keeps an unlabelled workspace's private parent path out of Details: %s", async (root) => {
  const element = await mount({
    detailsWorkspace: { root, label: null, branch: "feature/details" },
  });
  const environment = element.querySelector('[data-details-group="environment"]')!;
  await waitForSolid(() => expect(environment.textContent).toContain("feature/details"));
  expect(environment.textContent).not.toContain(root);
  expect(environment.textContent).not.toContain("private-user");
  const openProject = vi.fn();
  const view = mountSolid(() =>
    createComponent(ChatDetailsEnvironmentMobile, {
      details: { selectedSession: undefined, detailsWorkspace: { root, label: null } },
      presented: true,
      onOpenProject: openProject,
    }),
  );
  const project = view.container.querySelector<HTMLButtonElement>("button")!;
  expect(project.textContent).toBe("workspace");
  expect(view.container.textContent).not.toContain(root);
  expect(view.container.textContent).not.toContain("private-user");
  for (const metadata of [
    ...environment.querySelectorAll("[title], [aria-label]"),
    ...view.container.querySelectorAll("[title], [aria-label]"),
  ]) {
    expect(metadata.getAttribute("title") ?? "").not.toContain("private-user");
    expect(metadata.getAttribute("aria-label") ?? "").not.toContain("private-user");
  }
  project.click();
  expect(openProject).toHaveBeenCalledOnce();
});

it("demands mobile changes only while presented and retires native navigation callbacks when hidden", () => {
  const request = vi.fn();
  const openMachine = vi.fn();
  const openChanges = vi.fn();
  const [presented, setPresented] = createSignal(true);
  const [session, setSession] = createSignal<GatewaySessionRow>({
    key: "agent:main:details",
    kind: "direct",
    execNode: "Gateway machine",
  });
  const view = mountSolid(() =>
    createComponent(ChatDetailsEnvironmentMobile, {
      details: {
        get selectedSession() {
          return session();
        },
        detailsWorkspace: { root: "/workspace/project", label: null, branch: "feature/details" },
      },
      get presented() {
        return presented();
      },
      onRequestUncommitted: request,
      onOpenMachine: openMachine,
      onOpenUncommitted: openChanges,
      uncommitted: {
        sessionKey: "agent:main:details",
        baseRef: "HEAD",
        branch: "feature/details",
        files: [{ path: "example.ts", status: "modified", additions: 3, deletions: 1 }],
        additions: 3,
        deletions: 1,
      },
    }),
  );
  flush();
  expect(request).toHaveBeenCalledOnce();
  expect(view.container.textContent).not.toContain("Gateway machine");
  setSession({
    key: "agent:main:details",
    kind: "direct",
    placement: createActiveSessionPlacement({
      runner: { kind: "device", status: "available" },
    }),
  });
  flush();
  const buttons = Array.from(view.container.querySelectorAll<HTMLButtonElement>("button"));
  const machine = buttons.find((button) => button.textContent === "worker:device")!;
  const changes = buttons.find((button) => button.textContent?.includes("Changes"))!;
  expect(changes.textContent).toContain("+3");
  expect(changes.textContent).toContain("−1");
  machine.click();
  changes.click();
  expect(openMachine).toHaveBeenCalledOnce();
  expect(openChanges).toHaveBeenCalledOnce();
  setPresented(false);
  flush();
  machine.click();
  changes.click();
  expect(request).toHaveBeenCalledOnce();
  expect(openMachine).toHaveBeenCalledOnce();
  expect(openChanges).toHaveBeenCalledOnce();
  setPresented(true);
  flush();
  expect(request).toHaveBeenCalledTimes(2);
});

it("honors live mobile machine placement overrides without replacing the selected worktree", () => {
  const selectedSession: GatewaySessionRow = {
    key: "agent:main:details",
    kind: "direct",
    placement: createActiveSessionPlacement(),
    worktree: { id: "details", branch: "feature/details", repoRoot: "/workspace/project" },
  };
  const [placement, setPlacement] = createSignal<ChatPanePlacementProps>();
  const view = mountSolid(() =>
    createComponent(ChatDetailsEnvironmentMobile, {
      details: { selectedSession },
      presented: true,
      onOpenMachine: vi.fn(),
      get placement() {
        return placement();
      },
    }),
  );
  expect(view.getByRole("button", { name: "worker:device" })).toBeTruthy();
  setPlacement({
    session: {
      key: selectedSession.key,
      kind: "direct",
      placement: createActiveSessionPlacement({ environmentId: "worker:studio" }),
    },
  });
  flush();
  expect(view.getByRole("button", { name: "worker:studio" })).toBeTruthy();
  setPlacement({ session: undefined, machineName: "Studio" });
  flush();
  expect(view.queryByRole("button")).toBeNull();
  expect(view.getByText("Worktree")).toBeTruthy();
  setPlacement(undefined);
  flush();
  expect(view.getByRole("button", { name: "worker:device" })).toBeTruthy();
});

it.each([false, true])(
  "keeps branch publication on the existing Environment row (desktop=%s)",
  async (desktop) => {
    const branch = sessionBranch({
      branch: "feature/environment-publication",
      additions: 7,
      deletions: 2,
    });
    const onPublish = vi.fn();
    const onOpenSessionDiff = vi.fn();
    const element = await mount({
      detailsWorkspace: { root: "/synthetic/project", label: "project", branch: branch.branch },
      pullRequestsBranch: branch,
      githubPublication: publication({ onPublish }),
      onOpenSessionDiff,
    });
    element.desktop = desktop;
    await element.updateComplete;
    const environment = element.querySelector('[data-details-group="environment"]')!;
    await vi.dynamicImportSettled();
    await waitForSolid(() =>
      expect(environment.querySelector("button.chat-pr__create")?.textContent).toBe("Create PR"),
    );
    const create = environment.querySelector<HTMLButtonElement>("button.chat-pr__create");
    expect(environment.textContent).toContain("+7");
    expect(environment.textContent).toContain("−2");
    expect(
      element.querySelector('[data-details-group="pull-requests"] .chat-pr--unpublished'),
    ).toBeNull();
    create!.click();
    expect(onPublish).toHaveBeenCalledOnce();
    environment.querySelector<HTMLButtonElement>(".chat-pr__diff")!.click();
    expect(onOpenSessionDiff).toHaveBeenCalledOnce();
    await updateDetails(element, {
      pullRequestsBranch: { ...branch, additions: undefined, deletions: undefined },
    });
    expect(environment.querySelector(".chat-pr__diff")).toBeNull();
    expect(environment.querySelector("button.chat-pr__create")?.textContent).toBe("Create PR");
    expect(onOpenSessionDiff).toHaveBeenCalledOnce();
    await updateDetails(element, {
      pullRequestsBranch: undefined,
      githubPublication: undefined,
      pullRequests: [pullRequest()],
    });
    await waitForSolid(() =>
      expect(
        element.querySelector('[data-details-group="pull-requests"] .chat-pr__link'),
      ).not.toBeNull(),
    );
    expect(environment.querySelector(".chat-pr__publication-actions")).toBeNull();
  },
);

it("keeps local Changes after publication and accepts a confirmed clean working tree", async () => {
  const branch = sessionBranch({ branch: "feature/published", additions: 7, deletions: 2 });
  const element = await mount({
    detailsWorkspace: { root: "/synthetic/project", label: "project", branch: branch.branch },
    pullRequestsBranch: branch,
    onOpenSessionDiff: vi.fn(),
    environment: {
      uncommitted: {
        sessionKey: "agent:main:details",
        files: [{ path: "app.ts", status: "modified", additions: 7, deletions: 2 }],
        additions: 7,
        deletions: 2,
      },
    },
    githubPublication: publication({
      result: {
        requestId: "published",
        status: "published",
        publisher: { source: "system-configured", accountId: 1, login: "system-bot" },
        repository: "openclaw/openclaw",
        branch: branch.branch,
        headCommit: "a".repeat(40),
        url: "https://github.com/openclaw/openclaw/pull/44",
      },
    }),
  });
  const environment = element.querySelector('[data-details-group="environment"]')!;
  await waitForSolid(() =>
    expect(environment.querySelector(".chat-pr__diff")?.textContent).toContain("+7"),
  );
  expect(environment.textContent).toContain(branch.branch);
  expect(environment.querySelector(".chat-pr__publication-actions")).toBeNull();
  expect(environment.querySelector(".chat-pr__diff")?.textContent).toContain("+7");
  expect(environment.querySelector(".chat-pr__diff")?.textContent).toContain("−2");
  await updateDetails(element, {
    environment: {
      uncommitted: { sessionKey: "agent:main:details", files: [], additions: 0, deletions: 0 },
    },
  });
  expect(environment.querySelector(".chat-pr__diff")).toBeNull();
  expect(environment.textContent).toContain(branch.branch);
  await waitForSolid(() =>
    expect(
      element.querySelector('[data-details-group="pull-requests"] a[href$="/pull/44"]'),
    ).not.toBeNull(),
  );
});

it("keeps unresolved publication recovery and a different unpublished branch available", async () => {
  const failed = publication({
    result: {
      requestId: "failed",
      status: "failed",
      code: "unavailable",
      message: "Publication failed.",
      nextAction: "Check publication.",
    },
  });
  const element = await mount({
    detailsWorkspace: { root: "/synthetic/project", label: "project", branch: "feature/current" },
    pullRequests: [pullRequest({ branch: "feature/current" })],
    githubPublication: failed,
  });
  const environment = element.querySelector('[data-details-group="environment"]')!;
  expect(environment.querySelector(".chat-pr__publication-actions")).toBeNull();
  await updateDetails(element, {
    githubPublication: publication({
      locked: true,
    }),
  });
  await waitForSolid(() =>
    expect(environment.querySelector(".chat-pr__create")?.textContent).toBe("Check publication"),
  );
  await updateDetails(element, {
    githubPublication: failed,
    pullRequestsBranch: sessionBranch({ branch: "feature/next", additions: 3 }),
  });
  await waitForSolid(() =>
    expect(environment.querySelector(".chat-pr__create")?.textContent).toBe("Retry"),
  );
  expect(environment.querySelector(".chat-pr__diff")?.textContent).toContain("+3");
});

it.each([false, true])(
  "shows only textual Changes facts without binary metadata (mobile=%s)",
  async (mobile) => {
    // jsdom has no Web Animations API; arrival motion has separate browser proof.
    const animate = Object.getOwnPropertyDescriptor(Element.prototype, "animate");
    Object.defineProperty(Element.prototype, "animate", {
      configurable: true,
      value: () => ({ cancel() {} }),
    });
    const [uncommitted, setUncommitted] = createSignal<SessionsDiffResult>();
    const open = vi.fn();
    const details: ChatDetailsProps = {
      sessionKey: "agent:main:details",
      currentAgentId: "main",
      messages: [],
      selectedSession: undefined,
    };
    const view = mountSolid(() =>
      createComponent(mobile ? ChatDetailsEnvironmentMobile : ChatDetailsEnvironment, {
        details,
        presented: true,
        get uncommitted() {
          return uncommitted();
        },
        onOpenUncommitted: open,
      }),
    );
    onTestFinished(() => {
      view.unmount();
      restorePropertyDescriptor(Element.prototype, "animate", animate);
    });
    const row = () =>
      [...view.container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
        button.textContent?.includes("Changes"),
      );
    const result: SessionsDiffResult = {
      sessionKey: details.sessionKey,
      additions: 0,
      deletions: 0,
      files: [],
    };
    const binary = {
      path: "image.png",
      status: "modified" as const,
      additions: 0,
      deletions: 0,
      binary: true,
    };
    const text = { path: "app.ts", status: "modified" as const, additions: 3, deletions: 1 };
    expect(row()).toBeUndefined();
    for (const data of [
      result,
      { ...result, files: [binary] },
      { ...result, files: [binary], truncated: true },
    ]) {
      setUncommitted(data);
      flush();
      expect(row()).toBeUndefined();
      expect(
        view.container.querySelector("[data-details-group=environment], .chat-environment-mobile"),
      ).toBeNull();
    }
    for (const data of [
      { ...result, additions: 3, files: [{ ...text, deletions: 0 }] },
      { ...result, deletions: 1, files: [{ ...text, additions: 0 }] },
      { ...result, additions: 3, deletions: 1, files: [text, binary], truncated: true },
    ]) {
      setUncommitted(data);
      flush();
      await waitForSolid(() => expect(row()).toBeDefined());
      expect(row()?.querySelector('[aria-label="Binary file"]')).toBeNull();
      expect(row()?.textContent).not.toContain("…");
      row()!.click();
    }
    expect(open).toHaveBeenCalledTimes(3);
    setUncommitted({
      ...result,
      additions: 3,
      files: [text],
      unavailableReason: "unknown_session",
    });
    flush();
    expect(row()).toBeUndefined();
  },
);

it("reloads missing branchless facts even when Environment was collapsed", async () => {
  const result: SessionsDiffResult = {
    sessionKey: "agent:main:details",
    additions: 1,
    deletions: 0,
    files: [],
  };
  const [uncommitted, setUncommitted] = createSignal<SessionsDiffResult | undefined>(result);
  const stop = vi.fn();
  const retain = vi.fn(() => stop);
  const view = mountSolid(() =>
    createComponent(ChatDetailsEnvironment, {
      details: {
        sessionKey: result.sessionKey,
        currentAgentId: "main",
        messages: [],
        selectedSession: undefined,
      },
      presented: true,
      expanded: false,
      get uncommitted() {
        return uncommitted();
      },
      onRequestUncommitted: retain,
    }),
  );
  expect(retain).not.toHaveBeenCalled();
  setUncommitted(undefined);
  await waitForSolid(() => expect(retain).toHaveBeenCalledOnce());
  expect(view.container.querySelector('[data-details-group="environment"]')).toBeNull();
  setUncommitted(result);
  await waitForSolid(() => expect(stop).toHaveBeenCalledOnce());
  expect(view.container.querySelector('[data-details-group="environment"]')).not.toBeNull();
});

it("shows two members who have never sent, dedupes contributors, and removes revoked membership immediately", async () => {
  const owner = {
    type: "human",
    id: "owner",
    identity: { type: "profile", id: "owner" },
    label: "Owner Person",
  } as const;
  const member = (id: string) => ({
    type: "human" as const,
    id,
    identity: { type: "profile" as const, id },
    label: id,
  });
  const sharing = {
    sessionKey: "agent:main:details",
    role: "owner" as const,
    allowedVisibilities: [],
    members: ["speaker", "Silent One", "Silent Two"].map((identityId) => ({
      identityId,
      addedAt: 1,
    })),
    identities: [member("speaker"), member("Silent One"), member("Silent Two")],
  };
  const element = await mount({
    selectedSession: {
      key: sharing.sessionKey,
      kind: "direct",
      owner: { actor: owner },
      createdActor: owner,
      participants: [member("speaker")],
      participantCount: 1,
    },
    sharing: { loading: false, result: sharing },
    desktopPresentation: {
      peopleLabel: "People",
      outputsLabel: "Outputs",
      subagentsWorkingLabel: "Working",
    },
    desktopDisclosures: { expanded: { people: true }, onExpandedChange() {} },
  });
  element.desktop = true;
  await updateDetails(element);
  await vi.dynamicImportSettled();
  await waitForSolid(() =>
    expect(element.querySelectorAll(".chat-details-people__row")).toHaveLength(4),
  );
  expect(element.querySelector(".chat-details-people")?.textContent).toContain("Silent One");
  expect(element.querySelector(".chat-details-people")?.textContent).toContain("Silent Two");
  expect(element.querySelector(".chat-details-people")?.textContent).not.toContain("Can send");
  await updateDetails(element, {
    sharing: {
      loading: false,
      result: {
        ...sharing,
        members: sharing.members.filter(({ identityId }) => identityId !== "Silent Two"),
      },
    },
  });
  await waitForSolid(() =>
    expect(element.querySelectorAll(".chat-details-people__row")).toHaveLength(3),
  );
  expect(element.querySelector(".chat-details-people")?.textContent).not.toContain("Silent Two");
});
