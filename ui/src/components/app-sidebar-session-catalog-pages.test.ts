import { expect, it } from "vitest";
import type {
  SessionCatalog,
  SessionCatalogHost,
} from "../../../packages/gateway-protocol/src/index.ts";
import { applySessionCatalogPage } from "./app-sidebar-session-catalog-pages.ts";
import { sessionCatalogHostKey } from "./app-sidebar-session-types.ts";
import { createSessionDataHost } from "./session-data-controller.test-support.ts";
import { SessionDataOwner } from "./session-data.ts";

function host(hostId: string, nextCursor?: string): SessionCatalogHost {
  return { hostId, label: hostId, kind: "gateway", connected: true, sessions: [], nextCursor };
}

function catalog(hosts: SessionCatalogHost[]): SessionCatalog {
  return {
    id: "anthropic",
    label: "Claude Code",
    capabilities: { continueSession: true, archive: false },
    hosts,
  };
}

it.each([false, true])("keeps linear reads and request order (discovery: %s)", (discovering) => {
  const owner = new SessionDataOwner(createSessionDataHost(), () => undefined);
  const ids = Array.from({ length: 100 }, (_, i) => `host-${i}`);
  let reads = 0;
  const current = catalog(
    ids.map((id) => ({
      ...host(id, "start"),
      get hostId() {
        reads += 1;
        return id;
      },
    })),
  );
  owner.sessionCatalogs = [current];
  const requested = ids.toReversed();
  const cursors = Object.fromEntries(requested.map((id) => [id, "start"]));
  const page = catalog(requested.map((id) => host(id, `next-${id}`)));
  applySessionCatalogPage(owner, current.id, cursors, { catalogs: [page] }, discovering);

  expect(reads).toBeLessThanOrEqual(8 * ids.length);
  expect(owner.sessionCatalogs[0]?.hosts.map((item) => item.nextCursor)).toEqual(
    ids.map((id) => `next-${id}`),
  );
  const advanced = discovering
    ? owner.sessionCatalogLive.discoveryPages
    : owner.sessionCatalogPageDepths;
  expect([...advanced.keys()]).toEqual(
    requested.map((id) => sessionCatalogHostKey(current.id, id)),
  );
});

it("uses the first current host for discovery when only a later duplicate advances", () => {
  const owner = new SessionDataOwner(createSessionDataHost(), () => undefined);
  const first = host("local", "newer");
  const current = catalog([first, host("local", "requested")]);
  owner.sessionCatalogs = [current];
  const page = catalog([host("local", "requested"), host("local", "last")]);
  applySessionCatalogPage(owner, current.id, { local: "requested" }, { catalogs: [page] }, true);

  expect(owner.sessionCatalogs[0]?.hosts[0]).toBe(first);
  expect(owner.sessionCatalogs[0]?.hosts[1]?.nextCursor).toBe("last");
  const key = sessionCatalogHostKey(current.id, "local");
  expect(owner.sessionCatalogLive.discoveryPages.get(key)).toEqual({
    headCursor: "requested",
    nextCursor: "newer",
    depth: 1,
    cursors: new Set(["requested"]),
  });
  expect(owner.sessionCatalogPageDepths.has(key)).toBe(false);
});

it("keeps empty discovery history until an exhausted or previously visited cursor", () => {
  const owner = new SessionDataOwner(createSessionDataHost(), () => undefined);
  const current = catalog([host("loop", "a"), host("end", "a")]);
  owner.sessionCatalogs = [current];
  const advance = (cursor: string, loop?: string, end?: string) => {
    const page = catalog([host("loop", loop), host("end", end)]);
    const cursors = { loop: cursor, end: cursor };
    applySessionCatalogPage(owner, current.id, cursors, { catalogs: [page] }, true);
  };
  advance("a", "b", "b");
  advance("b", "c", "c");
  const key = sessionCatalogHostKey(current.id, "loop");
  expect(owner.sessionCatalogLive.discoveryPages.get(key)).toEqual({
    headCursor: "a",
    nextCursor: "c",
    depth: 2,
    cursors: new Set(["a", "b"]),
  });
  advance("c", "a");
  expect(owner.sessionCatalogs[0]?.hosts.map((item) => item.error?.code)).toEqual([
    "PAGINATION_FAILED",
    undefined,
  ]);
  expect(owner.sessionCatalogLive.discoveryPages.size).toBe(0);
  expect(owner.sessionCatalogPageDepths.size).toBe(0);
});
