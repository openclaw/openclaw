import { createRouter } from "@openclaw/uirouter";
import { describe, expect, it, vi } from "vitest";
import type { RouteId } from "../app-route-paths.ts";
import { sessionRefFromPath } from "../app-session-route-paths.ts";
import { createAgentCapability } from "../lib/agents/index.ts";
import { resolveChatSnapshotKey } from "../pages/chat/session-snapshot-key.ts";
import { createApplicationGateway } from "../test-helpers/application-context-fixtures.ts";
import { createTestGatewayClient } from "../test-helpers/gateway-client.ts";
import { createAgentSelectionCapability } from "./agent-selection.ts";
import {
  isResolvedDefaultLanding,
  resolveBootstrapModelCatalogTarget,
  resolveInitialApplicationLocation,
  subscribeForegroundChatBootstrap,
} from "./bootstrap-location.ts";
import { makeBootRoster, makeLocation, makeRoutingGateway } from "./bootstrap.test-support.ts";
import { createChatSubmissions } from "./chat-submissions.ts";
import { createConnectionBootstrapCoordinator } from "./connection-bootstrap.ts";
import { GUEST_WELCOME_ENSURE_METHOD } from "./guest-welcome-handle.ts";

const savedSelection = vi.hoisted(() =>
  vi.fn((_gatewayUrl: string) => ({ sessionKey: "main", lastActiveSessionKey: "main" })),
);
vi.mock("./settings.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./settings.ts")>()),
  loadGatewaySessionSelection: savedSelection,
}));

function gateway(snapshot: object) {
  return makeRoutingGateway(snapshot).gateway;
}
function resolveLocation(
  overrides: Partial<Parameters<typeof resolveInitialApplicationLocation>[0]>,
) {
  return resolveInitialApplicationLocation({
    location: makeLocation("/"),
    basePath: "",
    sessionKey: "agent:main:main",
    gateway: gateway({}),
    agentsList: () => null,
    signal: new AbortController().signal,
    ...overrides,
  });
}
async function expectPending(pending: Promise<unknown>) {
  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
}

it("hydrates the roster when a literal route commits before its Gateway connects", async () => {
  const sessionKey = "agent:main:dashboard:12345678-aaaa-4000-8000-000000000001";
  const { gateway: connection, publish } = createApplicationGateway();
  publish({ ...connection.snapshot, phase: "connecting", assistantAgentId: "main" });
  const agents = createAgentCapability(connection);
  const agentSelection = createAgentSelectionCapability(connection, agents);
  const connectionBootstrap = createConnectionBootstrapCoordinator();
  const router = createRouter<RouteId, unknown, { renderSolid: () => null }>({
    routes: [
      {
        id: "chat",
        path: "/chat/main/dashboard/12345678-aaaa-4000-8000-000000000001",
        component: () => ({ renderSolid: () => null }),
        loader: () => ({ kind: "session", sessionKey }),
      },
    ],
  });
  const stop = subscribeForegroundChatBootstrap({
    router,
    gateway: connection,
    agents,
    agentSelection,
    connectionBootstrap,
    chatSubmissions: createChatSubmissions(),
    initialChatRoute: true,
  });
  try {
    await router.navigate("chat", {});
    const hydrate = vi.fn(async () => {});
    const pending = connectionBootstrap.run("roster", hydrate, { background: true });
    expect(hydrate).not.toHaveBeenCalled();

    const client = createTestGatewayClient(async () => makeBootRoster());
    publish({ ...connection.snapshot, phase: "connected", client });
    expect(hydrate).not.toHaveBeenCalled();
    connectionBootstrap.setForegroundPane(
      {},
      {
        sessionKey: resolveChatSnapshotKey(
          { settings: connection.connection, client },
          { sessionKey },
        ),
        client,
        ready: true,
      },
    );

    expect(hydrate).toHaveBeenCalledOnce();
    await pending;
  } finally {
    stop();
    router.stop();
    connectionBootstrap.reset();
    agentSelection.dispose();
    agents.dispose();
  }
});

describe("isResolvedDefaultLanding", () => {
  it("reads the browser location only after startup resolves the landing", async () => {
    const restored = makeLocation("/chat/main/~key/welcome");
    let current = makeLocation("/chat");
    let resolve!: (location: typeof restored) => void;
    const resolved = new Promise<typeof restored>((settle) => {
      resolve = settle;
    });
    const landing = isResolvedDefaultLanding(resolved, { location: () => current }, "");
    current = makeLocation("/chat/main/~key/other");
    resolve(restored);
    await expect(landing).resolves.toBe(false);

    current = restored;
    await expect(
      isResolvedDefaultLanding(Promise.resolve(restored), { location: () => current }, ""),
    ).resolves.toBe(true);
  });
});

describe("resolveInitialApplicationLocation", () => {
  it.each([
    ["the default Home", "agent:main:main"],
    ["a saved session that is gone", "agent:main:dashboard:12345678-aaaa-4000-8000-000000000001"],
  ])("opens New Session when an invited operator cannot open %s", async (_, sessionKey) => {
    const request = vi.fn(async () => ({ ok: false }));
    const location = await resolveLocation({
      sessionKey,
      gateway: gateway({
        client: createTestGatewayClient(request),
        hello: { auth: { sessionCap: "invited" } },
      }),
      agentsList: () => makeBootRoster(),
    });

    expect(location).toEqual(makeLocation("/new", "?agent=main"));
    expect(request).toHaveBeenLastCalledWith("sessions.resolve", {
      key: "agent:main:main",
      agentId: "main",
      allowMissing: true,
    });
  });

  it("waits for the replacement connection when Home confirmation loses its socket", async () => {
    const replacement = vi.fn(async () => ({ ok: false }));
    const routing = makeRoutingGateway({});
    const request = vi.fn(async () => {
      routing.publish({ phase: "reconnecting" });
      throw new Error("gateway closed");
    });
    routing.publish({
      client: createTestGatewayClient(request),
      hello: { auth: { sessionCap: "invited" } },
    });
    const pending = resolveLocation({
      gateway: routing.gateway,
      agentsList: () => makeBootRoster(),
    });
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    routing.publish({
      phase: "connected",
      client: createTestGatewayClient(replacement),
      hello: { auth: { sessionCap: "invited" } },
    });

    await expect(pending).resolves.toEqual(makeLocation("/new", "?agent=main"));
    expect(replacement).toHaveBeenCalledOnce();
  });

  it("leaves a hidden Home landing to guest welcome when the Gateway offers it", async () => {
    const request = vi.fn(async () => ({ ok: false }));
    const location = await resolveLocation({
      gateway: gateway({
        client: createTestGatewayClient(request),
        hello: {
          auth: { sessionCap: "view", scopes: ["operator.sessions.write"] },
          features: { methods: [GUEST_WELCOME_ENSURE_METHOD] },
        },
      }),
      agentsList: () => makeBootRoster(),
    });

    expect(location).toEqual(makeLocation("/chat/main"));
    expect(request).toHaveBeenCalledOnce();
  });

  it("keeps an unrestricted operator's Home landing without a visibility lookup", async () => {
    const request = vi.fn(async () => ({ ok: true }));
    const location = await resolveLocation({
      gateway: gateway({
        client: createTestGatewayClient(request),
        hello: { auth: { sessionCap: "write" } },
      }),
      agentsList: () => makeBootRoster(),
    });

    expect(location).toEqual(makeLocation("/chat/main"));
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["agent:main:matrix:direct:@alice:example.org:thread:$Ab", "agent:main:main:thread:$Ab"])(
    "preserves a Matrix DM thread in the bootstrap request and route: %s",
    async (sessionKey) => {
      const request = vi.fn(async () => ({ ok: true, key: sessionKey, agentId: "main" }));
      const client = createTestGatewayClient(request);
      const location = await resolveLocation({
        sessionKey,
        gateway: gateway({ client }),
        agentsList: () => makeBootRoster(),
      });

      expect(request).toHaveBeenCalledWith(
        "sessions.resolve",
        { key: sessionKey, agentId: "main", allowMissing: true },
        expect.anything(),
      );
      expect(sessionRefFromPath(location.pathname, "")).toMatchObject({ sessionKey });
    },
  );

  it.each(["", "/ui", "/portable/control"])(
    "restores the saved session from the index document at %s",
    async (basePath) => {
      const ready = gateway({ hello: { snapshot: { sessionDefaults: { mainKey: "workspace" } } } });
      await expect(
        resolveLocation({
          location: makeLocation(`${basePath}/index.html`, "?draft=hello", "#anchor"),
          basePath,
          sessionKey: "agent:research:workspace",
          gateway: ready,
        }),
      ).resolves.toEqual(makeLocation(`${basePath}/chat/research`, "?draft=hello", "#anchor"));
    },
  );

  it("preserves a Matrix DM bootstrap target after a transport failure", async () => {
    const sessionKey = "agent:main:matrix:direct:@alice:example.org:thread:$Ab";
    const request = vi.fn(async () => {
      throw new Error("Gateway unavailable");
    });
    const location = await resolveLocation({
      sessionKey,
      gateway: gateway({ client: createTestGatewayClient(request) }),
      agentsList: () => makeBootRoster(),
    });

    expect(request).toHaveBeenCalledWith(
      "sessions.resolve",
      { key: sessionKey, agentId: "main", allowMissing: true },
      expect.anything(),
    );
    expect(sessionRefFromPath(location.pathname, "")).toMatchObject({ sessionKey });
  });

  it("resolves a malformed persisted session without aborting bootstrap", async () => {
    const location = makeLocation("/", "?draft=hello");
    const resolved = await resolveLocation({ location, sessionKey: "agent::broken" });
    expect(resolved).toBe(location);
  });

  it.each([
    { persistedSessionKey: "main", connectedSessionKey: "main" },
    { persistedSessionKey: "", connectedSessionKey: "agent:research:workspace" },
  ])(
    "waits for gateway defaults before normalizing '$persistedSessionKey'",
    async ({ persistedSessionKey, connectedSessionKey }) => {
      const cold = makeRoutingGateway({ phase: "connecting", client: null });
      const pending = resolveLocation({
        sessionKey: persistedSessionKey,
        gateway: cold.gateway,
      });
      await expectPending(pending);
      expect(cold.gateway.subscribe).toHaveBeenCalledOnce();
      cold.publish({
        phase: "connected",
        client: {},
        sessionKey: connectedSessionKey,
        hello: {
          snapshot: {
            sessionDefaults: { defaultAgentId: "research", mainKey: "workspace" },
          },
        },
      });

      await expect(pending).resolves.toEqual(makeLocation("/chat/research"));
    },
  );

  it.each([
    ["/settings/appearance", "", "main", ""],
    ["/sessions", "?session=agent%3Amain%3Amain", "agent:main:main", ""],
    ["/openclaw/chat/main/", "", "agent:research:workspace", "/openclaw"],
  ])(
    "preserves explicit %s state without waiting for defaults",
    async (pathname, search, sessionKey, basePath) => {
      const cold = gateway({ phase: "connecting", client: null });
      const location = { pathname, search, hash: "" };
      await expect(
        resolveLocation({ location, basePath, sessionKey, gateway: cold }),
      ).resolves.toBe(location);
      expect(cold.subscribe).not.toHaveBeenCalled();
    },
  );

  it("canonicalizes a scoped persisted main key when defaults are already known", async () => {
    const ready = gateway({ hello: { snapshot: { sessionDefaults: { mainKey: "workspace" } } } });

    await expect(
      resolveLocation({
        sessionKey: "agent:research:workspace",
        gateway: ready,
      }),
    ).resolves.toEqual(makeLocation("/chat/research"));
    expect(ready.subscribe).not.toHaveBeenCalled();
  });

  it("rewrites a released dashboard query link", async () => {
    const cold = gateway({ phase: "connecting", client: null });
    const resolved = await resolveLocation({
      location: makeLocation(
        "/chat",
        "?session=agent%3Aresearch%3Atelegram%3A12345&face=dashboard",
      ),
      gateway: cold,
      agentsList: () => ({ defaultId: "main", mainKey: "main", scope: "global", agents: [] }),
    });

    expect(resolved).toEqual(makeLocation("/dashboard/research/telegram/12345"));
    expect(cold.subscribe).not.toHaveBeenCalled();
  });

  it("preserves the UUID when rewriting a released session query", async () => {
    const resolved = await resolveLocation({
      location: makeLocation(
        "/chat",
        "?session=agent%3Aresearch%3Athread%3A12345678-aaaa-4000-8000-000000000001&draft=continue",
      ),
      agentsList: () => ({ defaultId: "main", mainKey: "main", scope: "global", agents: [] }),
    });
    expect(resolved).toEqual(
      makeLocation("/chat/research/12345678aaaa40008000000000000001", "?draft=continue"),
    );
  });

  it("waits for cold custom-main defaults before rewriting a released query link", async () => {
    const cold = makeRoutingGateway({ phase: "connecting", client: null });
    const pending = resolveLocation({
      location: makeLocation("/chat", "?session=agent%3Aresearch%3Aworkspace"),
      gateway: cold.gateway,
    });
    await expectPending(pending);
    expect(cold.gateway.subscribe).toHaveBeenCalledOnce();
    cold.publish({
      phase: "connected",
      client: {},
      hello: { snapshot: { sessionDefaults: { mainKey: "workspace" } } },
    });

    await expect(pending).resolves.toEqual(makeLocation("/chat/research"));
  });
});

describe("resolveBootstrapModelCatalogTarget", () => {
  it.each([
    ["the default landing", "/", {}],
    ["an explicit Home link", "/chat/main", { agentId: "main" }],
  ])("leaves Home out until it is known to be visible on %s", (_, pathname, agentScope) => {
    const target = (visible: boolean) =>
      resolveBootstrapModelCatalogTarget(makeLocation(pathname), "", "ws://gateway.test", {
        visible,
        mainKey: "main",
      });

    expect(target(false)).toEqual(agentScope);
    expect(target(true)).toMatchObject({ sessionKey: expect.stringMatching(/main$/u) });
  });

  it.each([
    ["a saved custom Home", "/"],
    ["an explicit custom Home link", "/chat/research/workspace"],
  ])("recognizes %s as Home", (_, pathname) => {
    savedSelection.mockReturnValueOnce({
      sessionKey: "agent:research:workspace",
      lastActiveSessionKey: "agent:research:workspace",
    });
    const target = (visible: boolean) =>
      resolveBootstrapModelCatalogTarget(makeLocation(pathname), "", "ws://gateway.test", {
        visible,
        mainKey: "workspace",
      });

    expect(target(false)).toEqual({ agentId: "research" });
  });
});
