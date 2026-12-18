import { expect, it } from "vitest";
import type {
  SessionCatalog,
  SessionCatalogHost,
} from "../../../packages/gateway-protocol/src/index.ts";
import { createTestSessionCapability } from "../lib/sessions/session-capability.test-support.ts";
import { createContext, createGatewayHarness } from "../test-helpers/app-sidebar.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { applySessionCatalogPage } from "./app-sidebar-session-catalog-pages.ts";
import { refetchExpandedSessionCatalogPages } from "./app-sidebar-session-catalog-state.ts";
import { sessionCatalogHostKey } from "./app-sidebar-session-types.ts";
import { createSessionDataHost } from "./session-data-controller.test-support.ts";
import { SessionDataOwner } from "./session-data.ts";

function catalog(ids: string[], details: Partial<SessionCatalogHost> = {}): SessionCatalog {
  return {
    id: "anthropic",
    label: "Claude Code",
    capabilities: { continueSession: true, archive: false },
    hosts: [
      {
        hostId: "gateway:local",
        label: "Local Claude",
        kind: "gateway",
        connected: true,
        sessions: ids.map((threadId) => ({
          threadId,
          status: "stored",
          archived: false,
          canContinue: true,
          canArchive: false,
        })),
        ...details,
      },
    ],
  };
}

it.each([false, true])("replays overlapping pages (last request fails: %s)", async (fail) => {
  const first = catalog(["a"], { nextCursor: "second" });
  const second = catalog(["a", "b", "b"], { nextCursor: "third" });
  const third = catalog(["a", "b", "c"]);
  const previous = catalog(["old"], { nextCursor: "resume" });
  const rootRows = Object.freeze(first.hosts[0]!.sessions);
  const previousRows = Object.freeze(previous.hosts[0]!.sessions);
  let request = 0;
  const [result] = await refetchExpandedSessionCatalogPages({
    catalogs: [first],
    previousCatalogs: [previous],
    client: createTestGatewayClient(() => {
      request += 1;
      if (request === 1) {
        return { catalogs: [second] };
      }
      if (fail) {
        throw new Error("Unavailable");
      }
      return { catalogs: [third] };
    }),
    agentId: "main",
    pageDepths: new Map([[sessionCatalogHostKey(first.id, "gateway:local"), 2]]),
    isCurrent: () => true,
    canRequestPage: () => true,
  });
  const host = result!.hosts[0]!;
  if (fail) {
    expect(host.error?.code).toBe("UNAVAILABLE");
    expect(host.sessions).toBe(previousRows);
    expect(host.nextCursor).toBe("resume");
    return;
  }
  expect(host.sessions.map((row) => row.threadId)).toEqual(["a", "b", "b", "c"]);
  expect(host.sessions[0]).toBe(rootRows[0]);
  expect(host.sessions[1]).toBe(second.hosts[0]!.sessions[1]);
  expect(host.sessions[2]).toBe(second.hosts[0]!.sessions[2]);
});

it.each([
  ["host", "DISCOVERY_TRUNCATED"],
  ["catalog", "DISCOVERY_TRUNCATED"],
  ["host", "FILTER_PARTIAL"],
] as const)(
  "retains a partial final page with a %s %s warning through pagination and refresh",
  async (warningScope, code) => {
    const first = catalog(["first"], { nextCursor: "retry" });
    const error = { code, message: "Partial results; check the source." };
    const last = catalog(["last"], warningScope === "host" ? { error } : {});
    if (warningScope === "catalog") {
      last.error = error;
    }
    const client = createTestGatewayClient(async () => ({ catalogs: [last] }));
    const gateway = createGatewayHarness(client);
    const sessions = createTestSessionCapability(gateway.gateway);
    const owner = new SessionDataOwner(
      createSessionDataHost(createContext(gateway.gateway, sessions)),
      () => undefined,
    );
    owner.sessionCatalogs = [first];
    applySessionCatalogPage(
      owner,
      first.id,
      { "gateway:local": "retry" },
      { catalogs: [last] },
      false,
    );
    const hostKey = sessionCatalogHostKey(first.id, "gateway:local");
    expect.soft(owner.sessionCatalogPageDepths.get(hostKey)).toBe(1);
    const refreshed = await refetchExpandedSessionCatalogPages({
      catalogs: [first],
      previousCatalogs: [catalog(["first", "stale"])],
      client,
      agentId: "main",
      pageDepths: new Map([[hostKey, 1]]),
      isCurrent: () => true,
      canRequestPage: () => true,
    });
    for (const result of [owner.sessionCatalogs[0], refreshed[0]]) {
      const host = result?.hosts[0];
      expect(host?.sessions.map((row) => row.threadId)).toEqual(["first", "last"]);
      expect(host?.nextCursor).toBeUndefined();
      expect(result?.error ?? host?.error).toEqual(error);
    }
  },
);

it("publishes fresh authorized fallback rows instead of wiping a fresh-list catalog", async () => {
  const fresh = {
    ...catalog(["authorized"], {
      error: { code: "FILTER_PARTIAL", message: "Client-side matching" },
    }),
    requiresFreshList: true as const,
  };
  const result = await refetchExpandedSessionCatalogPages({
    catalogs: [fresh],
    previousCatalogs: [catalog(["previous"])],
    client: createTestGatewayClient(async () => {
      throw new Error("Unexpected refetch");
    }),
    agentId: "main",
    pageDepths: new Map(),
    isCurrent: () => true,
    canRequestPage: () => true,
  });
  expect(result[0]?.hosts[0]?.sessions.map(({ threadId }) => threadId)).toEqual(["authorized"]);
  expect(result[0]?.hosts[0]?.error?.code).toBe("FILTER_PARTIAL");
});
