/* @vitest-environment jsdom */

import { createComponent } from "solid-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../../packages/gateway-protocol/src/schema/user-profile-constants.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { setAvatarGatewayOrigin } from "../../lib/identity-avatar-context.ts";
import type { PresenceViewer } from "../../lib/presence-users.ts";
import { SESSION_NAVIGATION_KEY_PARAM } from "../../lib/sessions/route-navigation.ts";
import { createContext, createGateway, createSessions } from "../../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { cleanupSolid, mountSolid as mountDashboards } from "../../test-helpers/mount-solid.ts";
import { createSolidApplicationContextProvider } from "../../test-helpers/solid-application-context.tsx";
import { waitForSolid } from "../../test-helpers/solid-settle.ts";
import { DashboardsView } from "../dashboards/view.tsx";
import { mountSolid, props, row } from "./session-activity-view.test-harness.ts";
import { renderSessionActivityView } from "./session-activity-view.tsx";
import { ACTIVITY_PHONE_QUERY } from "./session-activity.ts";

const renderSessionActivityViewSolid = mountSolid<ReturnType<typeof props>>(
  renderSessionActivityView,
  (input) => createSolidApplicationContextProvider(input.context).wrapper,
);

function find(selector: string, root: ParentNode = container) {
  return root.querySelector<HTMLElement>(selector);
}
function all<T extends Element = HTMLElement>(selector: string, root: ParentNode = container) {
  return root.querySelectorAll<T>(selector);
}

const text = (selector: string, root: ParentNode | null | undefined = container) =>
  root?.querySelector(selector)?.textContent;
const attr = (selector: string, name: string, root: ParentNode = container) =>
  find(selector, root)?.getAttribute(name);
const sessionSelector = (key: string, selector = "") =>
  `[data-activity-session="${key}"] ${selector}`.trim();

function profile(id: string, overrides: Partial<PresenceViewer> = {}) {
  return {
    id,
    identity: { type: "profile" as const, id },
    name: "Person",
    watchedSessions: [],
    ...overrides,
  };
}
function agentContext(
  agents: NonNullable<ApplicationContext["agents"]["state"]["agentsList"]>["agents"],
) {
  return createContext(
    createGateway(createTestGatewayClient(vi.fn(async () => ({})))),
    createSessions("main", []),
    { defaultId: "main", mainKey: "main", scope: "per-sender", agents },
  );
}

let container: HTMLDivElement;
function show(input: Parameters<typeof props>[0] = {}, target = container) {
  renderSessionActivityViewSolid(props(input), target);
}
beforeEach(() => {
  container = document.createElement("div");
  document.body.replaceChildren(container);
  vi.stubGlobal(
    "IntersectionObserver",
    class extends IntersectionObserver {
      override observe() {}
    },
  );
});

afterEach(() => {
  cleanupSolid();
  container.remove();
  vi.unstubAllGlobals();
});

describe("session activity semantics", () => {
  afterEach(() => {
    setAvatarGatewayOrigin(null);
    vi.restoreAllMocks();
  });

  it("ages a visible session without refreshing its activity", async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    onTestFinished(() => void vi.useRealTimers());
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    const key = "agent:main:quiet";
    show({ rows: [row(key, { id: "online" }, Date.now() - 2 * 60_000)] });
    const label = find(sessionSelector(key, ".session-row__time"));
    expect(label?.textContent).toBe("2m");

    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(label?.textContent).toBe("8m");
  });

  it("reserves the profile above recent sessions until a short link resolves", () => {
    const id = "11223344-abcd-4abc-8def-000000001449";
    const filters = { personId: "11223344abcd", query: "", time: "30d" as const };
    const pending = { filters, result: undefined, loading: true };
    const hue = () => find(".activity-profile")?.style.getPropertyValue("--activity-profile-hue");
    show(pending);
    expect(hue()).toBe("");
    expect(find(".activity-profile__avatar.skeleton")).not.toBeNull();
    expect(find(".activity-profile__toolbar + .activity-feed__loading")).not.toBeNull();
    expect(find(".activity-profile__curve")).toBeNull();
    const search = find(".activity-profile__toolbar input");
    const person = profile(id, { name: "Maya" });
    show({ ...pending, presenceViewers: [person] });
    expect(text(".activity-profile__name")).toBe("Maya");
    expect(hue()).toBe("270");
    expect(find(".activity-profile__toolbar input")).toBe(search);
    expect(find(".activity-profile__toolbar + .activity-feed__loading")).not.toBeNull();
    show({ ...pending, presenceViewers: [person, profile(`${id.slice(0, -1)}0`)] });
    expect(hue()).toBe("");
    expect(container.textContent).not.toContain("Maya");
    const failed = { filters, presenceViewers: [person], result: undefined, error: "Unavailable" };
    show(failed);
    expect(text(".activity-profile__name")).toBe("Maya");
    expect(find(".activity-feed__loading")).toBeNull();
    expect(text('[role="alert"]')).toBe("Unavailable");
    show({ ...failed, denied: true });
    expect(hue()).toBe("");
    expect(container.textContent).not.toContain("Maya");
  });

  it("stops showing a busy profile when there is no active read", () => {
    const filters = { personId: "11223344abcd", query: "", time: "30d" as const };
    show({ filters, result: undefined, reserveProfile: true });
    expect(find(".activity-profile__avatar.skeleton")).not.toBeNull();
    expect(find('.activity-feed__loading [role="status"]')).toBeNull();
    expect(find('.activity-profile [aria-busy="true"]')).toBeNull();
    show({ filters, result: undefined, loading: true });
    expect(find('.activity-profile [aria-busy="true"]')).not.toBeNull();
    const person = profile("11223344-abcd-4abc-8def-000000001449", { name: "Maya" });
    for (const personId of [filters.personId, person.id]) {
      show({ filters: { ...filters, personId }, result: undefined, presenceViewers: [person] });
      expect(find("[data-activity-identity]")).toBeNull();
      expect(find(".activity-profile")?.style.getPropertyValue("--activity-profile-hue")).toBe("");
    }
    expect(find(".activity-profile .skeleton")).toBeNull();
    expect(find('.activity-profile [aria-busy="true"]')).toBeNull();
    expect(find(".activity-profile__crumb a")).not.toBeNull();
  });

  it("keeps a real zero hue and clears it when switching to an unresolved profile", () => {
    const filters = {
      personId: "55667788-abcd-4abc-8def-000000000130",
      query: "",
      time: "30d" as const,
    };
    const hue = () => find(".activity-profile")?.style.getPropertyValue("--activity-profile-hue");
    show({ filters, loading: true, result: undefined });
    expect(hue()).toBe("");
    const person = profile(filters.personId, { name: "Priya" });
    show({ filters, presenceViewers: [person], result: undefined, loading: true });
    expect(hue()).toBe("0");
    show({ filters, presenceViewers: [person] });
    expect(hue()).toBe("0");
    show({ filters: { ...filters, personId: "11223344abcd" }, loading: true, result: undefined });
    expect(hue()).toBe("");
    expect(container.textContent).not.toContain("Priya");
  });

  it("shows denied person activity without a misleading empty timeline", () => {
    const filters = { personId: "online", query: "", time: "30d" as const };
    show({ filters, rows: [row("agent:main:private-timeline", { id: "online" }, 100)] });
    expect(find('[data-activity-session="agent:main:private-timeline"]')).not.toBeNull();
    const message =
      "Other people's activity is private. You can still open sessions shared with you.";
    show({
      filters,
      result: undefined,
      error: message,
      denied: true,
    });
    expect(text('[role="alert"]')).toBe(message);
    expect(find("[data-activity-identity]")).toBeNull();
    expect(find("[data-activity-session]")).toBeNull();
    expect(container.textContent).not.toContain("No sessions");
  });

  it("keeps the admitted profile and its search when a filtered read fails", () => {
    const filters = { personId: "online", query: "", time: "30d" as const };
    show({ filters, rows: [row("agent:main:timeline", { id: "online" }, 100)] });
    expect(find('[data-activity-identity="online"]')).not.toBeNull();
    show({ filters: { ...filters, query: "release" }, result: undefined, error: "Gateway busy" });
    expect(find('[data-activity-identity="online"]')).not.toBeNull();
    expect(find(".activity-profile .sessions-search__input")).not.toBeNull();
    expect(text('[role="alert"]')).toBe("Gateway busy");
    show({ filters: { ...filters, personId: "other" }, result: undefined, error: "Gateway busy" });
    expect(find('[data-activity-identity="online"]')).toBeNull();
  });

  it("shows an unavailable Running list with a retry instead of an empty feed", () => {
    const onRetry = vi.fn();
    show({ ...props({ rows: [] }), runningUnavailable: true, onRetry });
    expect(text(".activity-feed__day h3")).toBe("Running");
    expect(text("[data-activity-running-unavailable] [role='alert']")).toBe(
      "Running sessions unavailable",
    );
    expect(container.textContent).not.toContain("No sessions match");
    const retry = find("[data-activity-running-unavailable] button")!;
    expect(retry.getAttribute("aria-label")).toBe("Retry running sessions");
    retry.click();
    expect(onRetry).toHaveBeenCalledTimes(1);
    const onRunningRetry = vi.fn();
    show({ ...props({ rows: [] }), runningUnavailable: true, onRetry, onRunningRetry });
    find("[data-activity-running-unavailable] button")!.click();
    expect(onRunningRetry).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledTimes(1);
    show({ ...props({ rows: [] }), runningUnavailable: true, runningRetrying: true });
    expect(find("[data-activity-running-unavailable] button")?.hasAttribute("disabled")).toBe(true);
    const recent = row("agent:main:notes", { id: "owner" }, Date.now() - 10);
    show({ ...props({ rows: [recent] }), runningUnavailable: true });
    expect([...all(".activity-feed__day h3")].map((node) => node.textContent)).toEqual([
      "Running",
      "Recent",
    ]);
    expect(find('[data-activity-session="agent:main:notes"]')).not.toBeNull();
  });

  it("keeps the history footer when a running row from outside the window is merged", () => {
    const recent = Array.from({ length: 100 }, (_, index) =>
      row(`agent:main:recent-${index}`, { id: "owner" }, Date.now() - index - 10),
    );
    const extra = row("agent:main:older-run", { id: "owner" }, 1, { hasActiveRun: true });
    const input = props({ rows: [extra, ...recent] });
    input.result!.totalCount = 101;
    const footer = () => text(".activity-feed__main > .activity-feed__footer");
    const empty = new Set<string>();
    const has = vi.spyOn(empty, "has");
    show({ ...input, runningExtras: empty });
    expect(footer()).toBeUndefined();

    show({ ...input, runningExtras: new Set([JSON.stringify(["main", extra.key])]) });
    expect(footer()).toBe("Showing 100 of 101");

    show({ ...input, runningExtras: empty });
    expect(footer()).toBeUndefined();
    expect(has).not.toHaveBeenCalled();
  });

  it("lists agent-owned global sessions separately and notes a truncated running list", () => {
    const filters = { personId: null, query: "", time: "7d" as const };
    const running = (agentId: string) =>
      row("global", { id: "owner" }, Date.now(), {
        agentId,
        sessionId: `global-${agentId}`,
        hasActiveRun: true,
        label: `Global ${agentId}`,
      });
    show({ filters, rows: [running("main"), running("work")], runningLimit: { total: 101 } });
    expect(all('[data-activity-session="global"]')).toHaveLength(2);
    expect(text(".activity-feed__day .activity-feed__footer")).toBe(
      "Showing 2 of 101 running sessions.",
    );
  });

  it.each([
    [{ personId: null, query: "", time: "7d" }, "No sessions in the last 7 days. Choose a longer"],
    [{ personId: null, query: "", time: "90d" }, "No sessions in the last 90 days."],
    [{ personId: null, query: "deploy", time: "7d" }, "No sessions match these filters."],
    [{ personId: "online", query: "", time: "30d" }, "No sessions match these filters."],
  ] as const)("names why the feed is empty for %o", (filters, expected) => {
    show(props({ filters: { ...filters }, presenceViewers: [profile("online")] }));
    expect(find(".activity-feed__empty")?.textContent?.trim()).toMatch(new RegExp(`^${expected}`));
  });

  it("shows the list footer when matching sessions exceed the visible rows", () => {
    const input = props({ rows: [row("Visible session", { id: "owner" }, Date.now())] });
    input.result!.totalCount = 885;
    show(input);

    const main = find(".activity-feed__main")!;
    const footer = main.querySelector(".activity-feed__footer");
    expect(footer?.textContent).toBe("Showing 1 of 885");
    expect(main.lastElementChild).toBe(footer);
  });

  it.each(["stale sidebar", "catalog:native:gateway%3Alocal:Thread-1"] as const)(
    "opens displayed rows with configured routing for %s",
    (key) => {
      const stale = key === "stale sidebar";
      const rows = stale
        ? (["chat", "dashboard"] as const).map((face, index) =>
            row(
              `agent:research:${face}:12345678-90ab-cdef-1234-567890abcde${index}`,
              { id: "owner" },
              Date.now(),
              { boardFace: face, displayName: `Research ${face}` },
            ),
          )
        : [row(key, { id: "owner" }, Date.now())];
      const input = props({ rows });
      input.context.agents.state.agentsList = {
        defaultId: "main",
        mainKey: stale ? "main" : "workspace",
        scope: "per-sender",
        agents: [],
      };
      input.context = {
        ...input.context,
        basePath: "/control",
        agentSelection: { state: { selectedId: stale ? "other" : "research" } },
        ...(stale
          ? {
              sessions: {
                state: {
                  agentId: "other",
                  result: {
                    sessions: rows.map((session) => ({ ...session, displayName: "Old title" })),
                  },
                },
              },
            }
          : {}),
      } as unknown as ApplicationContext;
      show(input);
      const links = container.querySelectorAll<HTMLAnchorElement>(
        "[data-activity-session] .activity-feed__session-title",
      );
      expect(links).toHaveLength(rows.length);
      for (const [index, session] of rows.entries()) {
        const link = links[index]!;
        const pathname = stale
          ? `/control/${session.boardFace}/research/research-${session.boardFace}-1234567890abcdef1234567890abcde${index}`
          : "/control/chat/research";
        const search = stale
          ? `?${SESSION_NAVIGATION_KEY_PARAM}=${encodeURIComponent(session.key)}`
          : "?catalog=native&host=gateway%3Alocal&thread=Thread-1";
        expect(link.getAttribute("href")).toBe(`${pathname}${stale ? "" : search}`);
        link.click();
        expect(input.context.navigate).toHaveBeenLastCalledWith(
          stale ? session.boardFace : "chat",
          { pathname, search },
        );
      }
    },
  );

  it.each([
    ["activity", "global", false, null],
    ["activity", "global", true, "/chat/qa-writer"],
    ["dashboards", "global", false, null],
    ["dashboards", "global", true, "/dashboard/qa-writer"],
    ["dashboards", "agent:qa-writer:global", false, "/dashboard/qa-writer/~key/global"],
  ] as const)("%s preserves %s with global scope %s", (surface, key, globalScope, href) => {
    const input = props({
      rows: [
        row(key, { id: "owner" }, Date.now(), {
          agentId: "qa-writer",
          displayName: "Stored session",
        }),
      ],
    });
    input.context.agents.state.agentsList = {
      defaultId: "main",
      mainKey: "main",
      scope: globalScope ? "global" : "per-sender",
      agents: [],
    };
    if (surface === "activity") {
      show(input);
    } else {
      mountDashboards(
        () =>
          createComponent(DashboardsView, {
            data: {
              result: input.result!,
              error: null,
              basePath: "",
              fallbackAgentId: "main",
              agents: [],
              mainKey: "main",
              globalScope,
            },
            filters: { query: "", ownerIds: [], sort: "updated", view: "grid", group: "none" },
            handlers: { onFilterChange: vi.fn() },
          }),
        { container },
      );
    }
    const item = container.querySelector<HTMLElement>(
      surface === "activity"
        ? "[data-activity-session] .activity-feed__session-title"
        : ".dashboard-card__main",
    )!;
    expect(item.textContent).toContain("Stored session");
    expect(item.getAttribute("href")).toBe(href);
    if (surface === "activity") {
      if (!href) {
        item.click();
        expect(input.context.navigate).not.toHaveBeenCalled();
      }
    }
  });

  it("uses the creator's own identity before falling back to the owner", () => {
    const owner = { actor: { type: "human" as const, id: "owner", label: "Avery" } };
    const unnamed = { id: "private@example.test" };
    show({
      rows: [
        row("Reassigned", { id: "creator", label: "Maya" }, 3, {
          owner: { actor: { type: "human", id: "other" } },
        }),
        row("Unnamed", unnamed, 2, { owner }),
        row("Owner only", unnamed, 1, { owner, createdActor: undefined }),
      ],
    });
    const label = (key: string) => attr(sessionSelector(key, ".session-owner-chip"), "aria-label");
    expect(label("Reassigned")).toContain("Maya");
    expect(label("Owner only")).toContain("Avery");
    expect(find(sessionSelector("Unnamed", ".activity-feed__unknown-avatar"))).not.toBeNull();
    expect(label("Unnamed")).toBeUndefined();
  });

  it("renders agent-owned sessions and profile pictures without making agents or channels people", async () => {
    setAvatarGatewayOrigin("https://gateway.example.test");
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : input.toString();
      return new Response(new Uint8Array([1, 2, 3]), {
        headers: {
          "content-type": url.endsWith("/avatar/research") ? "image/jpeg" : "image/png",
        },
      });
    });
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) =>
      "type" in blob && blob.type === "image/png" ? "blob:human" : "blob:agent",
    );
    const agent = {
      type: "agent" as const,
      id: "research",
      identity: { type: "agent" as const, id: "research" },
      avatarUrl: "/avatar/research",
    };
    const human = {
      type: "human" as const,
      id: "person",
      identity: { type: "profile" as const, id: "person" },
      label: "Person",
      avatarUrl: "/api/users/person/avatar",
    };
    const channel = {
      ...human,
      identity: { type: "legacy" as const, actorType: "human", source: "channel", id: "person" },
    };
    const rows = [
      row("Human session", human, 3, { owner: { actor: human }, channel: "discord" }),
      row("Agent session", agent, 2, { owner: { actor: agent } }),
      row("Unattributed session", agent, Date.now() - 2, {
        owner: undefined,
        createdActor: undefined,
        agentId: "research",
      }),
      row("Channel session", channel, 1, { owner: { actor: channel } }),
    ];
    const context = agentContext([
      { id: "main" },
      { id: "research", identity: { avatarUrl: "/avatar/research" } },
    ]);
    const input = props({ context, rows });
    input.result!.people = [
      {
        identity: human.identity,
        label: human.label,
        avatarUrl: human.avatarUrl,
        sessionCount: 1,
      },
    ];
    show(input);
    await waitForSolid(() => {
      expect(
        [
          '[data-activity-session="Human session"] .session-owner-chip img',
          '[data-activity-person="person"] img',
        ].map((selector) => find(selector)?.getAttribute("src")),
      ).toEqual(["blob:human", "blob:human"]);
      expect(find('[data-activity-person="research"]')).toBeNull();
      for (const key of ["Agent session", "Unattributed session"]) {
        expect(find(sessionSelector(key, ".session-owner-chip"))).toBeNull();
        expect(find(sessionSelector(key, ".activity-feed__unknown-avatar"))).toBeNull();
        expect(find(sessionSelector(key, ".session-row__agent"))).not.toBeNull();
      }
    });
  });
});

describe("session activity people filter", () => {
  it.each([false, true])("keeps unnamed identities private and unresolved (phone: %s)", (phone) => {
    const matchMedia = window.matchMedia;
    vi.stubGlobal("matchMedia", (query: string) =>
      Object.assign(matchMedia(query), { matches: phone && query === ACTIVITY_PHONE_QUERY }),
    );
    const privateId = "private-login@example.test";
    const opaqueId = "0123456789abcdef";
    const input = props({
      filters: { personId: null, query: "", time: "7d" },
      rows: [
        row("Unresolved session", { id: privateId }, 1),
        row("Shared owner session", { id: GATEWAY_OWNER_PROFILE_ID }, 2),
      ],
      presenceViewers: [profile(opaqueId, { name: " ", email: "other-private@example.test" })],
    });
    input.result!.people = [
      { identity: { type: "profile", id: privateId }, sessionCount: 1 },
      { identity: { type: "profile", id: opaqueId }, sessionCount: 1 },
      { identity: { type: "profile", id: "named" }, label: "Public person", sessionCount: 1 },
      { identity: { type: "profile", id: GATEWAY_OWNER_PROFILE_ID }, sessionCount: 1 },
    ];
    show(input);
    const unresolved = find("[data-activity-unresolved]")!;
    expect(all("[data-activity-person]", unresolved)).toHaveLength(2);
    const privateRow = find(`[data-activity-person="${privateId}"]`, unresolved)!;
    expect(text(".activity-feed__people-name", privateRow)).toBe("Person");
    expect(privateRow.querySelector(".activity-feed__unknown-avatar")).not.toBeNull();
    expect(text(`[data-activity-person="${opaqueId}"] .activity-feed__people-name`)).toBe(
      "01234567…",
    );
    expect(find('[data-activity-person="named"]', unresolved)).toBeNull();
    const sharedOwner = find(`[data-activity-person="${GATEWAY_OWNER_PROFILE_ID}"]`)!;
    expect(text(".activity-feed__people-name", sharedOwner)).toBe("Shared owner");
    expect(sharedOwner.closest("[data-activity-unresolved]")).toBeNull();
    expect(container.textContent).not.toContain("private-");
    if (phone) {
      const session = find('[data-activity-session="Unresolved session"]')!;
      expect(session.querySelector(".activity-feed__unknown-avatar")).not.toBeNull();
      expect(session.querySelector(".session-owner-chip")).toBeNull();
    }
    show({ ...input, filters: { ...input.filters, personId: privateId } });
    expect(text(".activity-profile__name")).toBe("Person");
    expect(container.textContent).not.toContain("private-");
  });

  it("groups connection diagnostics behind the presence and marks the sessions the person is viewing", () => {
    const entry = {
      ts: 1,
      host: "openclaw-control-ui",
      clientId: "openclaw-control-ui",
      mode: "webchat",
      deviceFamily: "Mac",
      platform: "MacIntel",
      ip: "203.0.113.7",
      timeZone: "Europe/Vienna",
    };
    const person: PresenceViewer = {
      id: "online",
      identity: { type: "profile", id: "online" },
      email: "online@example.test",
      watchedSessions: ["agent:main:first", "agent:main:second", "missing"],
      entries: [
        entry,
        { ...entry, lastInputSeconds: 30 },
        { ...entry, lastInputSeconds: 5 },
        { ...entry, ip: "203.0.113.8" },
        { ts: 1, host: "Alice's Mac", platform: "Win32", deviceFamily: "Mac16,6" },
        { ts: 2, host: "Alice's phone" },
      ],
    };
    const input = props({
      filters: { personId: "online", query: "", time: "7d" },
      rows: ["first", "second", "unwatched"].map((name, index) =>
        row("agent:main:" + name, { id: "online" }, (index + 1) * 10),
      ),
      presenceViewers: [person],
    });
    show(input);
    expect(text('[data-activity-identity="online"] h1')).toBe("Person");
    expect(text(".activity-profile__presence-state")).toBe("Online");
    const trigger = find(".activity-profile__presence-trigger")!;
    trigger.click();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(find(".activity-profile__connections")?.getAttribute("aria-label")).toBe(
      "Connection details · 6",
    );
    const groups = all(".activity-profile__connection");
    expect(groups).toHaveLength(4);
    expect(groups[0]?.textContent).toContain("3 connections");
    expect(groups[0]?.textContent).toContain("Last input 5s ago");
    expect(groups[0]?.textContent).toContain("203.0.113.7");
    expect(groups[0]?.textContent).toContain("Europe/Vienna");
    expect(groups[1]?.textContent).toContain("1 connection");
    expect(groups[1]?.textContent).toContain("203.0.113.8");
    expect([...groups].map((group) => text("strong", group))).toEqual([
      "Mac · Web app",
      "Mac · Web app",
      "Mac16,6 · Windows",
      "Alice's phone",
    ]);
    expect(
      [...all(".activity-feed__session-viewing")].map((viewing) =>
        viewing.closest("[data-activity-session]")?.getAttribute("data-activity-session"),
      ),
    ).toEqual(["agent:main:first", "agent:main:second"]);
  });

  it("requires exact case when resolving a selected server profile facet", () => {
    const personId = "Offline";
    const input = props({
      filters: { personId, query: "", time: "7d" },
      rows: [
        row("Visible session", { id: personId, label: "Row actor" }, 10, {
          participants: [{ identity: { type: "profile", id: personId }, label: "Preview actor" }],
        }),
      ],
    });
    show({ ...input, result: undefined, loading: true });
    expect(find(".activity-feed__not-found")).toBeNull();
    expect(text('.activity-feed__loading [role="status"]')).toContain("Loading");

    show(input);
    expect(text(".activity-feed__not-found p")).toBe(
      "This person doesn’t appear in your Activity results.",
    );
    expect(find("[data-activity-identity]")).toBeNull();
    expect(find("[data-activity-session]")).toBeNull();
  });

  it("never joins raw presence into an online profile Activity page", () => {
    const input = props({
      filters: { personId: "online", query: "", time: "7d" },
      rows: [row("raw-watch", { id: "online" }, 10)],
      presenceViewers: [
        profile("online", { name: "Profile person", entries: [{ host: "Profile device", ts: 1 }] }),
        {
          id: "online",
          name: "Raw collider",
          watchedSessions: ["raw-watch"],
          entries: [{ host: "Raw device", ts: 1 }],
        },
      ],
    });
    show(input);
    const identity = find("[data-activity-identity]")!;
    expect(text("h1", identity)).toBe("Profile person");
    expect(text(".activity-profile__presence-state", identity)).toBe("Online");
    find(".activity-profile__presence-trigger", identity)!.click();
    expect(text(".activity-profile__connections")).not.toContain("Raw device");
    expect(find(".activity-feed__session-viewing")).toBeNull();
  });

  it("leaves the profile through its back link and changes the period in place", () => {
    const onFiltersChange = vi.fn();
    show({
      filters: { personId: "online", query: "release", time: "30d" },
      rows: [row("Release session", { id: "online", label: "Online person" }, Date.now())],
      onFiltersChange,
    });
    expect(find(".activity-feed__people-trigger")).toBeNull();
    expect(attr(".activity-profile__crumb a", "href")).toBe("/activity");
    expect(text(".activity-feed__period-full")).toBe("Last 30 days");
    find(".activity-feed__period-trigger")!.click();
    find('[data-value="90d"]')!.click();
    expect(onFiltersChange).toHaveBeenCalledWith({
      personId: "online",
      query: "release",
      time: "90d",
    });
  });
});

it("keeps chats with attached automations visible as ordinary sessions", () => {
  const owner = { id: "owner", label: "Owner" };
  const rows = ["Plan reports", "Check schedules"].map((label) =>
    row(label, owner, Date.now(), { hasAutomation: true }),
  );
  show({ rows });
  expect(all("[data-activity-session]")).toHaveLength(2);
  expect(container.textContent).not.toContain("via automation");
});

describe("session activity live status", () => {
  it("keeps awaited commands in Running without promoting detached or descendant work", () => {
    const owner = { id: "owner" };
    const waiting = row("agent:main:awaited", owner, 1, {
      hasActiveRun: false,
      activeRunIds: [],
      backgroundProcessCount: 1,
      waitingForBackgroundProcess: true,
      yieldWaitReasons: ["background-command"],
    });
    const detached = row("agent:main:detached", owner, 2, {
      hasActiveRun: false,
      backgroundProcessCount: 1,
    });
    const parent = row("agent:main:parent", owner, 3, {
      hasActiveRun: false,
      hasActiveSubagentRun: true,
      yieldWaitReasons: ["children"],
    });
    show({ rows: [parent, detached, waiting] });
    const running = find(".activity-feed__day")!;
    expect(text("h3", running)).toBe("Running");
    expect(
      [...all("[data-activity-session]", running)].map((node) =>
        node.getAttribute("data-activity-session"),
      ),
    ).toEqual([waiting.key]);
    expect(find(sessionSelector(waiting.key, ".session-row__spinner"))).not.toBeNull();
    for (const session of [detached, parent]) {
      expect(find(sessionSelector(session.key, ".session-row__spinner"))).toBeNull();
    }
    show({
      rows: [
        parent,
        detached,
        { ...waiting, waitingForBackgroundProcess: undefined, yieldWaitReasons: undefined },
      ],
    });
    expect([...all(".activity-feed__day h3")].map((node) => node.textContent)).toEqual(["Recent"]);
    expect(find(sessionSelector(waiting.key, ".session-row__spinner"))).toBeNull();
  });

  it("shows the live headline only for exact active observer membership", () => {
    const now = Date.now();
    const owner = { id: "owner", label: "Owner" };
    const digest = (runId: string) => ({
      headline: "  Waiting on a fake approval  ",
      health: "waiting-on-user" as const,
      revision: 1,
      runId,
      updatedAt: now,
    });
    const rows = (
      [
        ["Digest run", ["fallback-run", "digest run:a/b"], "digest run:a/b", true],
        ["Stale digest", ["current-run"], "ended-run", true],
        ["Active run fallback", ["fallback run:a/b"], null, true],
        ["Inactive run", ["inactive-run"], "inactive-run", undefined],
      ] satisfies [string, string[], string | null, boolean | undefined][]
    ).map(([key, activeRunIds, digestId, hasActiveRun], index) =>
      row(key, owner, now - index * 500, {
        activeRunIds,
        hasActiveRun,
        ...(digestId ? { observerDigest: digest(digestId) } : {}),
        ...(key === "Inactive run" ? { status: "running" } : {}),
      }),
    );
    show({ rows });
    const active = find(sessionSelector("Digest run"))!;
    expect(find(".session-row__spinner", active)).not.toBeNull();
    const recap = find('[data-activity-recap="Digest run"]')!;
    expect(text(".activity-feed__session-headline", recap)?.trim()).toBe(
      "Waiting on a fake approval",
    );
    expect(attr(".activity-feed__session-headline", "data-health", recap)).toBe("waiting-on-user");
    for (const key of ["Stale digest", "Active run fallback", "Inactive run"]) {
      expect(find(`[data-activity-recap="${key}"] .activity-feed__session-headline`)).toBeNull();
    }
  });
});
