/* @vitest-environment jsdom */
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.ts";
import type { GatewaySessionRow, SessionsListResult } from "../api/types.ts";
import * as chunks from "../app/stale-chunk-reload.ts";
import { captureBootRoster } from "../lib/sessions/session-boot-roster.ts";
import { sessionsResult } from "../lib/sessions/session-capability.test-support.ts";
import "../test-helpers/app-sidebar-suite.ts";
import {
  other,
  ownedSession,
  viewer,
  withOwnerSidebar,
} from "../test-helpers/agent-sidebar.test-support.ts";
import { selectSessionMenuValue } from "../test-helpers/app-sidebar-menu.ts";
import { sidebarBootSnapshot } from "../test-helpers/sidebar-boot-snapshot.test-support.ts";
import { getAppSidebarOwner } from "./app-sidebar.tsx";
import { snapshotSessions } from "./sidebar-snapshot-model.ts";

const mine = () =>
  ownedSession("agent:main:mine", viewer.id, { label: "My session", owner: { actor: viewer } });

it.each(["visible", "bounded"])(
  "keeps solo legacy sessions and settles when their participants are %s",
  async (participants) => {
    const legacy: GatewaySessionRow = {
      key: "agent:main:legacy",
      agentId: "main",
      kind: "direct" as const,
      label: "Legacy session",
      participants:
        participants === "visible" ? [{ identity: { type: "agent", id: "research" } }] : [],
      participantCount: 1,
    };
    await withOwnerSidebar(
      [mine(), legacy],
      [viewer],
      "query",
      async ({ sidebar, requests, settle }) => {
        await settle();
        expect(requests).toHaveLength(1);
        expect(requests[0]?.ownerId).toBeUndefined();
        for (const key of ["mine", "legacy"]) {
          expect(sidebar.querySelector(`[data-session-key="agent:main:${key}"]`)).not.toBeNull();
        }
      },
    );
  },
);

const telegramSender = (id: string) => ({
  identity: {
    type: "observation" as const,
    pluginId: "telegram",
    accountId: "default",
    senderKind: "unknown" as const,
    id,
  },
});
const otherProfile = { identity: { type: "profile" as const, id: "other" } };
const senders = ["1001", "1002", "1003", "1004"].map(telegramSender);

it.each<
  [
    string,
    Pick<GatewaySessionRow, "participants" | "expandedParticipants" | "participantCount">,
    boolean,
  ]
>([
  ["a plain title to a single user who also writes on Telegram", { participants: senders }, false],
  [
    "a plain title to a single user in a large Telegram group",
    {
      participants: senders,
      expandedParticipants: Array.from({ length: 30 }, (_, index) =>
        telegramSender(`${2001 + index}`),
      ),
    },
    false,
  ],
  [
    "the owner menu when another signed-in person took part",
    { participants: [...senders.slice(0, 3), otherProfile] },
    true,
  ],
  [
    "the owner menu when another signed-in person is past the short participant list",
    { participants: senders, expandedParticipants: [...senders, otherProfile] },
    true,
  ],
  [
    "the owner menu when the participant list is incomplete",
    { participants: senders, participantCount: 40 },
    true,
  ],
  [
    "the owner menu when the participant list may be full",
    {
      participants: senders,
      expandedParticipants: Array.from({ length: 31 }, (_, index) =>
        telegramSender(`${2001 + index}`),
      ),
    },
    true,
  ],
])("shows %s", async (_case, participantFields, menu) => {
  const telegram: GatewaySessionRow = {
    key: "agent:main:telegram:group:1001",
    agentId: "main",
    kind: "group",
    label: "Weekend plans",
    participantCount: (
      participantFields.expandedParticipants ??
      participantFields.participants ??
      []
    ).length,
    ...participantFields,
  };
  await withOwnerSidebar([mine(), telegram], [viewer], "query", async ({ sidebar, settle }) => {
    await settle();
    expect(Boolean(sidebar.querySelector(".sidebar-session-owner-filter"))).toBe(menu);
    if (!menu) {
      expect(sidebar.querySelector(".sidebar-panel-header__title")?.textContent).toBe("Sessions");
    }
  });
});

it("settles with multiple owners and keeps an explicitly selected owner's empty list", async () => {
  await withOwnerSidebar(
    [mine()],
    [viewer, other],
    "query",
    async ({ sidebar, requests, settle }) => {
      await settle();
      expect(requests.length).toBeLessThanOrEqual(2);
      expect(requests.at(-1)?.ownerId).toBe("viewer");
      expect(sidebar.querySelector('[data-session-key="agent:main:mine"]')).not.toBeNull();
      await sidebar.sidebarMenus.preloadMenuRenderer();
      await selectSessionMenuValue(sidebar, "owner:other");
      await settle();
      expect(requests.at(-1)?.ownerId).toBe("other");
      expect(requests.length).toBeLessThanOrEqual(3);
      expect(sidebar.querySelector('[data-session-key="agent:main:mine"]')).toBeNull();
      expect(sidebar.querySelector("#sidebar-session-owner-title")?.textContent).toContain("Other");
    },
    { savedOwnerId: viewer.id },
  );
});

it("does not include an agent's sessions when its ID equals the signed-in human's ID", async () => {
  const agent = { type: "agent" as const, id: viewer.id, label: "Agent" };
  await withOwnerSidebar(
    [{ ...mine(), owner: { actor: agent } }],
    [agent],
    "query",
    async ({ sidebar, requests, settle }) => {
      await settle();
      expect(requests.length).toBeLessThanOrEqual(2);
      expect(requests.at(-1)?.ownerId).toBe("viewer");
      expect(sidebar.querySelector('[data-session-key="agent:main:mine"]')).toBeNull();
    },
    { savedOwnerId: viewer.id },
  );
});

it.each(["owner", "involving-me", "refresh"])(
  "keeps cached rows until the selected %s query completes",
  async (selection) => {
    const idle = vi
      .fn<(callback: IdleRequestCallback, options?: IdleRequestOptions) => number>()
      .mockReturnValue(1);
    vi.stubGlobal("requestIdleCallback", idle);
    vi.stubGlobal("cancelIdleCallback", vi.fn());
    const actor = selection === "refresh" ? viewer : other;
    const replacement = ownedSession("agent:main:replacement", actor.id, {
      label: "Replacement session",
      owner: { actor },
      participants: [{ identity: { type: "profile", id: viewer.id } }],
    });
    const stale = { ...replacement, key: "agent:main:stale", label: "Stale query result" };
    await withOwnerSidebar(
      selection === "refresh" ? [mine(), stale] : [mine()],
      [viewer, other],
      "query",
      async ({ sidebar, context, settle }) => {
        await settle();
        const rows = snapshotSessions(
          [mine()].map((row) => sidebar.getSessionNavigationState().toSidebarSession(row)),
        );
        sidebar.restoreSidebarSnapshot({
          ...sidebarBootSnapshot(captureBootRoster(context.sessions.state)),
          ownerId: viewer.id,
          mode: "chip",
          sections: [
            {
              id: "ungrouped",
              rows,
              totalRowCount: 1,
              visibleRowCount: 1,
              visibleLimit: 10,
              collapsedVisibleRowCount: 1,
              renderHeader: false,
            },
          ],
        });
        sidebar.invalidate();
        await settle();
        const cachedRow = sidebar.querySelector('[data-session-key="agent:main:mine"]');
        expect(cachedRow).not.toBeNull();
        const handoff = idle.mock.calls.find(([, options]) => options?.timeout === 1800)?.[0];
        expect(handoff).toBeDefined();
        const pending = createDeferred<SessionsListResult>();
        const client = context.gateway.snapshot.client!;
        const request = client.request.bind(client);
        const read = vi
          .spyOn(client, "request")
          .mockImplementation((method, params) =>
            method === "sessions.list" ? pending.promise : request(method, params),
          );

        if (selection === "refresh") {
          void sidebar.sessionData.refreshSidebarSessions();
        } else {
          sidebar.setSessionOwnerFilter(
            selection === "owner" ? other.id : null,
            selection === "involving-me",
          );
        }
        await settle();
        expect(read).toHaveBeenCalledWith(
          "sessions.list",
          expect.objectContaining(
            selection === "involving-me" ? { involvingMe: true } : { ownerId: actor.id },
          ),
        );
        handoff!({ didTimeout: false, timeRemaining: () => 10 });
        sidebar.invalidate();
        await settle();
        expect(sidebar.querySelector('[data-session-key="agent:main:mine"]')).toBe(cachedRow);
        expect(sidebar.querySelector('[data-session-key="agent:main:replacement"]')).toBeNull();
        expect(sidebar.querySelector('[data-session-key="agent:main:stale"]')).toBeNull();

        pending.resolve({ ...sessionsResult([replacement], 2), owners: [viewer, other] });
        await settle();
        expect(sidebar.querySelector('[data-session-key="agent:main:mine"]')).toBeNull();
        expect(
          sidebar.querySelector('[data-session-key="agent:main:replacement"]')?.textContent,
        ).toContain("Replacement session");
        expect(sidebar.sidebarSnapshot).toBeNull();
      },
      { savedOwnerId: viewer.id },
    );
  },
);

it("releases a cached roster on import failure and retries the live list", async () => {
  await withOwnerSidebar([mine()], [viewer], "personal", async ({ sidebar, context, settle }) => {
    await settle();
    const failure = vi
      .spyOn(chunks, "retryControlUiImport")
      .mockRejectedValueOnce(new Error("Roster unavailable"));
    const owner = getAppSidebarOwner(sidebar.hostElement)!;
    const parent = "agent:main:mine";
    vi.spyOn(owner, "childSessionParents").mockReturnValue(new Set([parent]));
    const child = createDeferred<SessionsListResult>();
    const client = context.gateway.snapshot.client!;
    const request = client.request.bind(client);
    const reads = vi
      .spyOn(client, "request")
      .mockImplementation((method, params) =>
        method === "sessions.list" && Reflect.get(params as object, "spawnedBy") === parent
          ? child.promise
          : request(method, params),
      );
    const loading = owner.sessionData.loadChildSessions(parent);
    sidebar.sidebarAgentsMode = "roster";
    sidebar.restoreSidebarSnapshot(sidebarBootSnapshot(captureBootRoster(context.sessions.state)));
    sidebar.sessionData.synchronize();
    sidebar.invalidate();
    await settle();
    failure.mockRestore();
    expect(owner.sessionData.rosterLoadFailed).toBe(true);
    expect(owner.sessionData.loadingChildSessionKeys.has(parent)).toBe(true);
    expect(owner.sidebarSnapshotSettled()).toBe(false);
    expect(sidebar.sidebarSnapshot).not.toBeNull();
    child.resolve(sessionsResult([], 2));
    await loading;
    reads.mockRestore();
    await vi.waitFor(() => expect(sidebar.sidebarSnapshot).toBeNull());
    const retry = () => sidebar.querySelector<HTMLButtonElement>(".sidebar-agent-roster__link");
    await vi.waitFor(() => expect(retry()).not.toBeNull());
    const refresh = vi.spyOn(owner.sessionData, "refreshSidebarSessions");
    retry()!.click();
    expect(refresh).toHaveBeenCalledOnce();
    await refresh.mock.results[0]!.value;
    await vi.waitFor(() => expect(sidebar.sessionData.rosterSnapshot?.membershipReady).toBe(true));
    await settle();
    expect(retry()).toBeNull();
  });
});
