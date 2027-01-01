/* @vitest-environment jsdom */
import { gatewayCredentialScope } from "@openclaw/gateway-client/browser";
import { IDBFactory } from "fake-indexeddb";
import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { GatewaySessionRow } from "../api/types.ts";
import {
  createTestSessionCapability,
  sessionsResult,
} from "../lib/sessions/session-capability.test-support.ts";
import { sidebarSnapshotScopeKey } from "../pages/chat/session-snapshot-prewarm.ts";
import { SessionSnapshotStore } from "../pages/chat/session-snapshot-store.ts";
import "../test-helpers/app-sidebar-suite.ts";
import {
  createGatewayHarness,
  createSessionsHarness,
  mountSidebar,
} from "../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { retryableGatewayError } from "../test-helpers/gateway-errors.test-support.ts";
import { settleLitElement } from "../test-helpers/lit-settle.ts";
import { waitForFast } from "../test-helpers/wait-for.ts";
import { disposeRoster, mountRoster } from "./app-sidebar-freshness.test-support.ts";
import { parseSidebarSnapshot } from "./sidebar-snapshot-model.ts";

it("keeps an off-page personal pin current and releases its observations", async () => {
  const key = "agent:main:shared-pin";
  let accessible = true;
  let row = {
    key,
    sessionId: "shared-pin",
    kind: "direct" as const,
    label: "Shared research",
    updatedAt: 10,
  };
  const describe = vi.fn(() => ({
    session: accessible ? row : null,
  }));
  const mounted = await mountRoster((method) => {
    if (method === "sessions.subscribe") {
      return { subscribed: true };
    }
    if (method === "sessions.list") {
      return sessionsResult([]);
    }
    return method === "sessions.describe" ? describe() : {};
  });
  const { sidebar, harness } = mounted;
  const save = (saved: boolean) => {
    sidebar.sidebarEntries = saved ? [`session:${key}`] : [];
  };
  const observations = vi.spyOn(mounted.sessions, "observeRow");
  const released = () => {
    expect(observations.mock.results.length).toBeGreaterThan(0);
    for (const result of observations.mock.results) {
      if (result.type === "return") {
        expect(result.value.isCurrent()).toBe(false);
      }
    }
  };
  try {
    sidebar.connected = true;
    save(true);
    await waitForFast(() => expect(sidebar.textContent).toContain("Shared research"));
    expect(describe).toHaveBeenCalledTimes(1);
    accessible = false;
    vi.useFakeTimers();
    harness.publishEvent("sessions.changed", {});
    await vi.advanceTimersByTimeAsync(5_000);
    await settleLitElement(sidebar);
    expect(sidebar.textContent).not.toContain("Shared research");
    expect(sidebar.sidebarEntries).toEqual([`session:${key}`]);
    expect(describe).toHaveBeenCalledTimes(2);

    accessible = true;
    harness.publishEvent("sessions.changed", {});
    await vi.advanceTimersByTimeAsync(5_000);
    await settleLitElement(sidebar);
    expect(sidebar.textContent).toContain("Shared research");
    expect(describe).toHaveBeenCalledTimes(3);

    harness.publishEvent("sessions.changed", {
      agentId: "main",
      sessionKey: key,
      reason: "patch",
      session: { ...row, label: "Updated research", updatedAt: 20 },
      ancestorSessions: [],
    });
    await vi.advanceTimersByTimeAsync(0);
    await settleLitElement(sidebar);
    expect(sidebar.textContent).toContain("Updated research");
    expect(describe).toHaveBeenCalledTimes(3);

    row = { ...row, sessionId: "successor-pin", label: "Recreated research", updatedAt: 30 };
    const reconcile = mounted.sessions.captureReconcile();
    expect(reconcile(row, undefined, { archivedFilter: "all" })).toBe(true);
    await mounted.sessions.refresh({ agentId: "main", force: true });
    await vi.advanceTimersByTimeAsync(0);
    await settleLitElement(sidebar);
    expect(sidebar.textContent).toContain("Recreated research");
    expect(mounted.sessions.state.result?.sessions).toEqual([]);
    expect(describe).toHaveBeenCalledTimes(4);

    save(false);
    await settleLitElement(sidebar);
    released();
    harness.publishEvent("sessions.changed", {});
    await vi.advanceTimersByTimeAsync(5_000);
    expect(describe).toHaveBeenCalledTimes(4);

    save(true);
    await vi.advanceTimersByTimeAsync(0);
    await settleLitElement(sidebar);
    expect(sidebar.textContent).toContain("Recreated research");
    mounted.provider.remove();
    await vi.advanceTimersByTimeAsync(0);
    released();
  } finally {
    vi.useRealTimers();
    disposeRoster(mounted);
  }
});

it.each([true, false])(
  "retries a temporarily unavailable pin once (recovers: %s)",
  async (recovers) => {
    const key = "agent:main:off-page";
    let attempts = 0;
    const mounted = await mountRoster((method) => {
      if (method === "sessions.describe") {
        if (++attempts === 1 || !recovers) {
          throw retryableGatewayError();
        }
        return { session: { key, kind: "direct", sessionId: "off-page", label: "Release notes" } };
      }
      return method === "sessions.list" ? sessionsResult([]) : { subscribed: true };
    });
    const { sidebar } = mounted;
    try {
      vi.useFakeTimers();
      sidebar.connected = true;
      sidebar.sidebarEntries = [`session:${key}`];
      await vi.advanceTimersByTimeAsync(0);
      expect(attempts).toBe(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await settleLitElement(sidebar);
      expect(attempts).toBe(2);
      expect(sidebar.textContent?.includes("Release notes")).toBe(recovers);
    } finally {
      vi.useRealTimers();
      disposeRoster(mounted);
    }
  },
);

it("keeps live pins across query replacement until their descriptors confirm absence", async () => {
  const keys = ["agent:main:mine", "agent:main:other"];
  const entries = keys.map((key) => `session-rail:${key}`);
  const gateway = createGatewayHarness({} as GatewayBrowserClient);
  const sessions = createSessionsHarness("main", keys);
  const result = sessions.sessions.state.result!;
  result.sessions.forEach((row, index) => {
    Object.assign(row, { label: `Live pin ${index + 1}`, icon: "📝" });
  });
  const { sidebar } = await mountSidebar(gateway.gateway, sessions.sessions);
  const pending = createDeferred<Awaited<ReturnType<typeof sessions.sessions.describe>>>();
  const read = vi.spyOn(sessions.sessions, "describe").mockReturnValue(pending.promise);
  sidebar.connected = true;
  sidebar.sidebarEntries = entries;
  await sidebar.updateComplete;
  const rail = (entry: string) =>
    sidebar.querySelector(`.sidebar-rail [data-sidebar-entry="${entry}"]`);
  const pinnedLinks = entries.map((entry) => rail(entry)!.querySelector("a")!);
  expect(pinnedLinks.map((link) => link.getAttribute("aria-label"))).toEqual([
    "Live pin 1",
    "Live pin 2",
  ]);
  expect(read).not.toHaveBeenCalled();

  sessions.publishList({ agentId: "main", result: { ...result, sessions: [] } });
  await settleLitElement(sidebar);
  for (const [index, entry] of entries.entries()) {
    const pinnedLink = pinnedLinks[index]!;
    expect(rail(entry)!.querySelector("a")).toBe(pinnedLink);
    expect(pinnedLink.getAttribute("aria-label")).toBe(`Live pin ${index + 1}`);
    expect(pinnedLink.querySelector(".session-glyph__emoji")?.textContent).toBe("📝");
    expect(read).toHaveBeenCalledWith({ key: keys[index] });
  }
  expect(read).toHaveBeenCalledTimes(2);

  pending.resolve({ session: null });
  await pending.promise;
  await settleLitElement(sidebar);
  expect(entries.map(rail)).toEqual([null, null]);
  expect(sidebar.sidebarEntries).toEqual(entries);
  sidebar.invalidate();
  await sidebar.updateComplete;
  expect(entries.map(rail)).toEqual([null, null]);
  expect(read).toHaveBeenCalledTimes(2);
});

it("captures the current grouped roster and pins without persisting the temporary running view", async () => {
  const pin = { key: "agent:main:pinned", sessionId: "pin", kind: "direct" as const };
  const work = {
    key: "agent:main:build",
    sessionId: "build",
    kind: "direct" as const,
    label: "Build",
    hasActiveRun: true,
  };
  const idle = {
    key: "agent:main:notes",
    sessionId: "notes",
    kind: "direct" as const,
    label: "Draft notes",
    category: "Planning",
  };
  let rows: GatewaySessionRow[] = [pin, work, idle];
  const mounted = await mountRoster(
    (method) => (method === "sessions.list" ? sessionsResult(rows) : {}),
    { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [{ id: "main" }] },
  );
  const { sidebar, context, sessions } = mounted;
  try {
    Object.assign(context.plugins, { registryStatus: "complete" });
    sidebar.connected = true;
    sidebar.sidebarEntries = ["session:" + pin.key];
    sidebar.toggleRunningSessions();
    await settleLitElement(sidebar);
    expect(sidebar.textContent).toContain("Build");
    expect(sidebar.textContent).not.toContain("Draft notes");
    const snapshot = () => sidebar.captureSidebarSnapshot();
    const labels = () =>
      snapshot()?.sections.flatMap((section) => section.rows.map((row) => row.label));
    expect(labels()).toContain("Draft notes");
    rows = [pin, work, { ...idle, label: "Final notes" }];
    await sessions.refresh({ agentId: "main", force: true });
    await settleLitElement(sidebar);
    const saved = snapshot();
    expect(saved?.sections.map(({ id }) => id)).not.toContain("running");
    expect(saved?.pinnedSessions.map(({ key }) => key)).toEqual([pin.key]);
    expect(saved?.windowKeys).toContain(pin.key);
    expect(labels()).toContain("Final notes");
    expect(sidebar.textContent).not.toContain("Final notes");
    sidebar.toggleRunningSessions();
    await settleLitElement(sidebar);
    expect(sidebar.textContent).toContain("Final notes");
    expect(snapshot()?.sections).toEqual(saved?.sections);
  } finally {
    disposeRoster(mounted);
  }
});

it("saves an idle rename from another client while the running matches stay unchanged", async () => {
  const idle = {
    key: "agent:main:notes",
    sessionId: "notes",
    kind: "direct" as const,
    label: "Draft notes",
    updatedAt: 10,
  };
  const work = {
    ...idle,
    key: "agent:main:build",
    sessionId: "build",
    label: "Build",
    hasActiveRun: true,
  };
  vi.stubGlobal("indexedDB", new IDBFactory());
  const recoveryScope = "test-sidebar";
  const harness = createGatewayHarness(
    createTestGatewayClient((method) =>
      method === "sessions.list" ? sessionsResult([work, idle]) : { groups: [] },
    ),
  );
  harness.publish({
    hello: {
      ...harness.gateway.snapshot.hello!,
      auth: { role: "operator", scopes: [], recoveryScope },
    },
  });
  const sessions = createTestSessionCapability(harness.gateway);
  await sessions.refresh({ agentId: "main", force: true });
  const { sidebar, context, provider } = await mountSidebar(harness.gateway, sessions, "panel", {
    defaultId: "main",
    mainKey: "main",
    scope: "per-sender",
    agents: [{ id: "main" }],
  });
  const store = new SessionSnapshotStore();
  const key = sidebarSnapshotScopeKey({
    gatewayScope: gatewayCredentialScope(harness.gateway.connection.gatewayUrl),
    recoveryScope,
    profileId: null,
  });
  const savedLabels = async () => {
    const saved = await store.readSidebar(key, parseSidebarSnapshot);
    return saved?.sections.flatMap((section) => section.rows.map((row) => row.label));
  };
  try {
    store.connect();
    Object.assign(context.plugins, { registryStatus: "complete" });
    sidebar.connected = true;
    sidebar.toggleRunningSessions();
    await settleLitElement(sidebar);
    expect(sidebar.textContent).toContain("Build");
    expect(sidebar.textContent).not.toContain("Draft notes");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const rename = (row: typeof idle, label: string) =>
      harness.publishEvent("sessions.changed", {
        agentId: "main",
        sessionKey: row.key,
        reason: "patch",
        session: { ...row, label },
        ancestorSessions: [],
      });
    rename(work, "Building");
    await vi.waitFor(() => expect(sidebar.textContent).toContain("Building"));
    await vi.waitFor(() => expect(sidebar.snapshot.read().saved).toBe(true));
    await vi.advanceTimersByTimeAsync(1000);
    expect(await savedLabels()).toEqual(expect.arrayContaining(["Draft notes", "Building"]));
    rename(idle, "Final notes");
    await vi.waitFor(() =>
      expect(
        sessions.presentation.result?.sessions.find((row) => row.key === idle.key)?.label,
      ).toBe("Final notes"),
    );
    await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(async () => expect(await savedLabels()).toContain("Final notes"));
    expect(sidebar.textContent).toContain("Building");
    expect(sidebar.textContent).not.toContain("Final notes");
  } finally {
    store.disconnect();
    disposeRoster({ provider, sessions });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("keeps the routed tree beyond the first window when saving while filtered", async () => {
  const rows: GatewaySessionRow[] = Array.from({ length: 60 }, (_, i) => ({
    key: "agent:main:task-" + i,
    sessionId: "task-" + i,
    kind: "direct",
    label: "Task " + i,
    category: "Group " + Math.floor(i / 12),
    updatedAt: 100 - i,
  }));
  const target = rows.at(-3)!;
  const parent = rows.at(-2)!;
  const child = rows.at(-1)!;
  parent.childSessions = [child.key];
  child.category = undefined;
  child.parentSessionKey = parent.key;
  child.spawnedBy = parent.key;
  const mounted = await mountRoster(
    (method, params) => {
      if (method !== "sessions.list") {
        return {};
      }
      const children = params && typeof params === "object" && "spawnedBy" in params;
      return sessionsResult(children && params.spawnedBy === parent.key ? [child] : rows);
    },
    { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [{ id: "main" }] },
  );
  const { sidebar, context } = mounted;
  try {
    Object.assign(context.plugins, { registryStatus: "complete" });
    sidebar.connected = true;
    sidebar.activeRouteId = "chat";
    sidebar.sessionKey = target.key;
    sidebar.toggleRunningSessions();
    await settleLitElement(sidebar);
    const saved = () => sidebar.captureSidebarSnapshot()?.windowKeys;
    expect(saved()).toContain(target.key);
    expect(saved()).not.toContain(parent.key);
    sidebar.sessionKey = child.key;
    await settleLitElement(sidebar);
    expect(saved()).toContain(parent.key);
    expect(saved()).not.toContain(target.key);
  } finally {
    disposeRoster(mounted);
  }
});

it("excludes a deleted pin before its retained descriptor settles", async () => {
  const retained = { key: "agent:main:retained", sessionId: "retained", kind: "direct" as const };
  const deleted = { key: "agent:main:deleted", sessionId: "deleted", kind: "direct" as const };
  const pending = createDeferred<{ session: null }>();
  const mounted = await mountRoster(
    (method) =>
      method === "sessions.list"
        ? sessionsResult([retained, deleted])
        : method === "sessions.describe"
          ? pending.promise
          : {},
    { defaultId: "main", mainKey: "main", scope: "per-sender", agents: [{ id: "main" }] },
  );
  const { sidebar, harness, context } = mounted;
  try {
    Object.assign(context.plugins, { registryStatus: "complete" });
    sidebar.connected = true;
    sidebar.sidebarEntries = [retained, deleted].map(({ key }) => `session:${key}`);
    await settleLitElement(sidebar);
    expect(sidebar.reconciledSidebarZone().sessionRows.has(deleted.key)).toBe(true);

    harness.publishEvent("sessions.changed", {
      agentId: "main",
      sessionKey: deleted.key,
      sessionId: deleted.sessionId,
      reason: "delete",
    });
    const captured = sidebar.captureSidebarSnapshot();
    expect(captured?.roster?.result.sessions.map(({ key }) => key)).toEqual([retained.key]);
    expect(captured?.pinnedSessions.map(({ key }) => key)).toEqual([retained.key]);
    expect(captured?.entries).toEqual([`session:${retained.key}`]);
  } finally {
    pending.resolve({ session: null });
    disposeRoster(mounted);
  }
});
