// @vitest-environment node
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { SessionCatalog } from "../../../packages/gateway-protocol/src/index.ts";
import { createDeferred } from "../../../test/helpers/promise.js";
import * as chunkRecovery from "../app/stale-chunk-reload.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../test-helpers/gateway-client.ts";
import {
  refreshSessionCatalogsLive,
  SessionCatalogLiveState,
} from "./app-sidebar-session-catalog-live.ts";
import { sessionCatalogHostKey } from "./app-sidebar-session-types.ts";

const idleSession = { status: "idle", archived: false, canContinue: true, canArchive: true };
function catalog(id: string, hostCount: number): SessionCatalog {
  return {
    id,
    label: id,
    capabilities: { continueSession: true, archive: true },
    hosts: Array.from({ length: hostCount }, (_, hostIndex) => ({
      hostId: `${id}-host-${hostIndex}`,
      label: `Host ${hostIndex}`,
      kind: "node",
      connected: true,
      sessions: [{ ...idleSession, threadId: `${id}-thread-${hostIndex}` }],
    })),
  };
}

let live: SessionCatalogLiveState;
let progressId: string;
beforeEach(() => {
  live = new SessionCatalogLiveState();
  progressId = live.beginRequest(1).progressId;
});
function apply(incoming: SessionCatalog, catalogs: SessionCatalog[], depth = 0) {
  return live.applyHost({
    payload: { progressId, agentId: "main", catalog: incoming },
    agentId: "main",
    catalogs,
    pageDepths: new Map([[sessionCatalogHostKey(incoming.id, incoming.hosts[0]!.hostId), depth]]),
  });
}

it("retains pending rows, cursors, errors and siblings until recovery", () => {
  const current = catalog("codex", 2);
  current.hosts[0]!.error = { code: "NODE_INVOKE_FAILED", message: "Fixture node failed" };
  current.hosts[0]!.nextCursor = "next-page";
  current.error = { code: "catalog_stale", message: "Last enumeration failed" };
  const pending = apply(
    {
      ...current,
      error: undefined,
      pending: true,
      hosts: [{ ...catalog("codex", 1).hosts[0]!, pending: true, sessions: [] }],
    },
    [current],
  );
  expect(pending?.catalogs[0]?.pending).toBe(true);
  expect(pending?.catalogs[0]?.error).toEqual(current.error);
  expect(pending?.catalogs[0]?.hosts[0]).toMatchObject({
    pending: true,
    error: { code: "NODE_INVOKE_FAILED" },
    sessions: current.hosts[0]!.sessions,
    nextCursor: "next-page",
  });
  expect(pending?.catalogs[0]?.hosts[1]).toEqual(current.hosts[1]);
  expect(apply(catalog("codex", 1), pending!.catalogs)?.catalogs).toEqual([catalog("codex", 2)]);
});

it("retains failed host rows and sibling hosts while updating capabilities", () => {
  const current = catalog("codex", 2);
  current.hosts[1]!.canStartTerminal = true;
  const changed = {
    ...current.hosts[0]!,
    canStartTerminal: false,
    sessions: [],
    error: { code: "offline", message: "Offline" },
  };
  const result = apply({ ...current, hosts: [changed] }, [current]);
  expect(result?.catalogs[0]?.hosts.map((host) => host.canStartTerminal)).toEqual([false, true]);
  expect(result?.catalogs[0]?.hosts[1]).toEqual(current.hosts[1]);
  expect(result?.catalogs[0]?.hosts[0]?.sessions).toEqual(current.hosts[0]?.sessions);
});
it("compares a host event only with the catalog and host it can replace", () => {
  const changed = catalog("changed", 1);
  const unrelated = catalog("unrelated", 1);
  Object.defineProperty(unrelated, "toJSON", {
    value: () => {
      throw new Error("unrelated catalog serialized");
    },
  });

  expect(apply(changed, [changed, unrelated])).toBeNull();
});

it.each([
  { ids: [], truncated: false },
  { ids: ["replacement"], truncated: false },
  { ids: ["frontier"], truncated: true },
])(
  "applies an exhausted progressive host snapshot: $ids (truncated=$truncated)",
  ({ ids, truncated }) => {
    const current = catalog("codex", 1);
    current.hosts[0]!.nextCursor = "expanded-next";
    const fresh = catalog("codex", 1);
    fresh.hosts[0]!.sessions = ids.map((threadId) => ({ ...idleSession, threadId }));
    if (truncated) {
      fresh.hosts[0]!.error = { code: "DISCOVERY_TRUNCATED", message: "Search by exact ID" };
    }
    const update = apply(fresh, [current], 2);
    expect(update?.catalogs).toEqual([fresh]);
    const pendingFinal = { ...fresh, hosts: [{ ...fresh.hosts[0]!, pending: true, sessions: [] }] };
    expect(live.mergeFinal([pendingFinal], update!.catalogs)).toEqual([fresh]);
  },
);

function expandedRefresh(root: SessionCatalog, ...peers: SessionCatalog[]) {
  onTestFinished(() => {
    live.cancelTimer();
    vi.unstubAllGlobals();
  });
  const request = createGatewayRequestMock().mockResolvedValue({ catalogs: [root, ...peers] });
  const client = createTestGatewayClient(request);
  vi.stubGlobal("document", { visibilityState: "visible" });
  const previous = catalog(root.id, 1);
  previous.hosts[0]!.sessions[0]!.threadId = "old";
  previous.hosts[0]!.nextCursor = "stale";
  let published = [previous];
  const refresh = () =>
    refreshSessionCatalogsLive({
      live,
      client,
      agentId: "main",
      generation: 2,
      currentGeneration: () => 2,
      currentClient: () => client,
      catalogs: () => published,
      pageDepths: new Map([[sessionCatalogHostKey(root.id, root.hosts[0]!.hostId), 1]]),
      connected: () => true,
      withdrawPrevious: () => {
        published = [];
      },
      applyFinal: (rows) => {
        published = rows;
      },
      continueRefresh: async () => {},
      applyError: (error) => {
        throw error;
      },
      refresh: async () => {},
    });
  return { refresh, request, catalogs: () => published };
}

it("publishes a complete fresh list without loading continuation code for a saved depth", async () => {
  const root = { ...catalog("beam", 1), requiresFreshList: true as const };
  const unavailable = vi.fn(() => {
    throw new Error("Paging unavailable");
  });
  // mock-isolation: Importing real paging code would violate the complete reply’s zero-load contract.
  vi.doMock("./app-sidebar-session-catalog-pages.ts", unavailable);
  try {
    const view = expandedRefresh(root);
    await view.refresh();
    expect(view.catalogs()).toEqual([root]);
    expect(view.request).toHaveBeenCalledTimes(1);
    expect(unavailable).not.toHaveBeenCalled();
  } finally {
    vi.doUnmock("./app-sidebar-session-catalog-pages.ts");
  }
});

it("publishes final-only peers and admits the next refresh while UI recovery is pending", async () => {
  const root = { ...catalog("beam", 1), requiresFreshList: true as const };
  root.hosts[0]!.nextCursor = "more";
  const peer = catalog("codex", 1);
  const view = expandedRefresh(root, peer);
  const recovery = createDeferred<never>();
  const retry = vi.spyOn(chunkRecovery, "retryControlUiImport").mockReturnValue(recovery.promise);
  // mock-isolation: Loading the real chunk would mask the rejected import during the UI outage.
  vi.doMock("./app-sidebar-session-catalog-pages.ts", () => {
    throw new TypeError("Failed to fetch dynamically imported module");
  });
  const pending = view.refresh();
  try {
    await vi.dynamicImportSettled();
    expect(view.catalogs()[1]).toEqual(peer);
    const host = view.catalogs()[0]!.hosts[0]!;
    expect(host.sessions).toEqual([]);
    expect(host.nextCursor).toBeUndefined();
    expect(host.error?.code).toBe("UNAVAILABLE");
    await pending;
    const replacement = { ...catalog("beam", 1), requiresFreshList: true as const };
    view.request.mockResolvedValueOnce({ catalogs: [replacement] });
    await view.refresh();
    expect(view.catalogs()).toEqual([replacement]);
    expect(view.request).toHaveBeenCalledTimes(2);
  } finally {
    if (retry.mock.calls.length) {
      recovery.reject(new Error("Offline"));
      await pending;
    }
    retry.mockRestore();
    vi.doUnmock("./app-sidebar-session-catalog-pages.ts");
  }
});
