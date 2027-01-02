// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectErrorDetailCodes } from "../../../packages/gateway-protocol/src/connect-error-details.js";
import { GATEWAY_SERVER_CAPS } from "../../../packages/gateway-protocol/src/server-capabilities.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { buildBrowserGatewayConnectPlan } from "../api/gateway-connect-plan.ts";
import { commandPaletteCatalogReads } from "../components/command-palette-catalog-search.ts";
import { t } from "../i18n/index.ts";
import { readCronInventory } from "../lib/cron/inventory.ts";
import { isGatewayConnectionAttemptPending } from "../lib/gateway-status.ts";
import { setAvatarGatewayOrigin } from "../lib/identity-avatar-context.ts";
import { resolveAvatar } from "../lib/identity-avatar.ts";
import { invalidateModelCatalogCache } from "../lib/model-catalog-cache.ts";
import {
  loadModelCatalog,
  peekModelCatalog,
  subscribeModelCatalogCache,
} from "../lib/model-catalog-store.ts";
import {
  buildSessionListParams,
  requestSessionListParams,
} from "../lib/sessions/session-requests.ts";
import { cronJobsListResponse } from "../test-helpers/cron.ts";
import { resolveBootstrapModelCatalogTarget } from "./bootstrap-location.ts";
import { createGatewayControlUiReloadOptions } from "./gateway-control-ui-reload.ts";
import {
  createGatewayEvent,
  createGatewayStoreTestStore as createStore,
  GATEWAY_STORE_TEST_HELLO as HELLO,
  stubGatewayStoreTestGlobals,
} from "./gateway-store.test-support.ts";
import { loadSettings } from "./settings.ts";
import { reloadAfterRenderErrorOnce, type scheduleStaleChunkReload } from "./stale-chunk-reload.ts";

const { scheduleStaleChunkReloadMock } = vi.hoisted(() => ({
  scheduleStaleChunkReloadMock: vi.fn<typeof scheduleStaleChunkReload>(async () => true),
}));

vi.mock("./stale-chunk-reload.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./stale-chunk-reload.ts")>()),
  scheduleStaleChunkReload: scheduleStaleChunkReloadMock,
}));

vi.mock("../build-info.ts", () => ({
  CONTROL_UI_BUILD_INFO: { version: "2026.7.19", buildId: "test" },
  controlUiBuildDiffersFrom: (identity: {
    version?: string | null;
    buildId?: string | null;
    controlUiBuildSource?: "bundled" | "configured";
  }) =>
    identity.controlUiBuildSource === "configured"
      ? false
      : identity.buildId
        ? identity.buildId !== "test"
        : Boolean(identity.version && identity.version !== "2026.7.19"),
}));

function stubReloadDocument() {
  const replace = vi.fn();
  const location = Object.assign(new URL("http://127.0.0.1:18789/chat/main"), { replace });
  vi.stubGlobal("window", Object.assign(new EventTarget(), { location }));
  vi.stubGlobal(
    "document",
    Object.assign(new EventTarget(), {
      documentElement: { getAttribute: () => null },
      querySelector: () => null,
    }),
  );
  const probe = createDeferred<Response>();
  const fetchMock = vi.fn<typeof fetch>(() => probe.promise);
  vi.stubGlobal("fetch", fetchMock);
  return { replace, probe, fetchMock };
}

describe("createApplicationGateway connection ownership", () => {
  let gateway: ReturnType<typeof createStore>["gateway"];
  let current: ReturnType<typeof createStore>["current"];
  let clients: ReturnType<typeof createStore>["clients"];
  beforeEach(() => {
    scheduleStaleChunkReloadMock.mockClear();
    stubGatewayStoreTestGlobals();
    ({ gateway, current, clients } = createStore());
  });

  afterEach(async () => {
    gateway.stop();
    await vi.dynamicImportSettled();
    setAvatarGatewayOrigin(null);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function connect() {
    gateway.start();
    current().testOptions.onHello?.(HELLO);
  }

  it("keeps shared cron inventory capabilities when the current identity hydrates", async () => {
    const profile = createDeferred<unknown>();
    gateway.start();
    const client = current();
    client.request.mockImplementation((method) =>
      method === "users.self" ? profile.promise : Promise.resolve(cronJobsListResponse()),
    );
    client.testOptions.onHello?.({
      ...HELLO,
      auth: { role: "operator", scopes: ["operator.read"] },
      features: { events: ["cron.inventory.changed"] },
    });
    await readCronInventory(client, { compact: true });
    await readCronInventory(client, { compact: true });
    expect(client.request.mock.calls.filter(([method]) => method === "cron.list")).toHaveLength(1);
    profile.resolve({ profile: { id: "hydrated-reader", emails: [] } });
    await profile.promise;
    expect(gateway.snapshot.selfUser?.id).toBe("hydrated-reader");
    await readCronInventory(client, { compact: true });
    await readCronInventory(client, { compact: true });
    expect(client.request.mock.calls.filter(([method]) => method === "cron.list")).toHaveLength(2);
  });

  it("rejects early listings without a request origin and uses the next connect's own clock", async () => {
    vi.useFakeTimers();
    const scope = { agentId: "main", sessionKey: "agent:main:catalog" };
    ({ gateway, current } = createStore({ getModelCatalogTarget: () => scope }));
    gateway.start();
    const { testOptions } = current();
    const client = gateway.snapshot.client!;
    const stable = { id: "grok-4.7", provider: "xai", name: "Stable" };
    const beta = { id: "grok-5-beta", provider: "xai", name: "Beta", listingValidForMs: 1_000 };
    const publish = () =>
      testOptions.onEvent?.(
        createGatewayEvent("models.snapshot", {
          target: scope,
          scope,
          catalog: { models: [stable, beta] },
        }),
      );
    testOptions.onHello?.(HELLO, scope);
    publish();
    expect(peekModelCatalog(client, scope)?.models).toEqual([stable]);
    testOptions.onClose?.({ code: 1006, reason: "reconnect", willRetry: true });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(testOptions.modelCatalog).toEqual(scope);
    await vi.advanceTimersByTimeAsync(500);
    testOptions.onHello?.({ ...HELLO });
    publish();
    expect(peekModelCatalog(client, scope)?.models).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(peekModelCatalog(client, scope, { allowStale: true })?.models).toEqual([stable]);
  });

  it("charges the full connect delay against a snapshot listing", async () => {
    vi.useFakeTimers();
    const scope = { agentId: "main", sessionKey: "agent:main:catalog" };
    ({ gateway, current } = createStore({ getModelCatalogTarget: () => scope }));
    gateway.start();
    expect(current().testOptions.modelCatalog).toEqual(scope);
    await vi.advanceTimersByTimeAsync(400);
    current().testOptions.onHello?.(HELLO);
    await vi.advanceTimersByTimeAsync(200);
    const catalog = {
      models: [{ id: "grok-5-beta", provider: "xai", name: "Beta", listingValidForMs: 1_000 }],
    };
    current().testOptions.onEvent?.(
      createGatewayEvent("models.snapshot", { target: scope, scope, catalog }),
    );
    const client = gateway.snapshot.client!;
    expect(peekModelCatalog(client, scope)?.models).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(400);
    expect(peekModelCatalog(client, scope, { allowStale: true })?.models).toEqual([]);
  });

  it.each([false, true])(
    "waits for a connect catalog only when the peer advertises it: %s",
    async (advertised) => {
      vi.useFakeTimers();
      const scope = { agentId: "main", sessionKey: "agent:main:catalog" };
      const catalog = { models: [{ id: "current", provider: "fixture", name: "Current" }] };
      ({ gateway, current } = createStore({ getModelCatalogTarget: () => scope }));
      gateway.start();
      vi.stubGlobal("crypto", undefined);
      const plan = await buildBrowserGatewayConnectPlan({
        opts: current().testOptions,
        nonce: "catalog-challenge",
        challengeTs: 1_800_000_000_000,
        generation: 1,
        serverCapabilities: advertised ? [GATEWAY_SERVER_CAPS.MODEL_CATALOG_SNAPSHOT] : [],
        signal: new AbortController().signal,
        remoteIngress: false,
        pendingDeviceTokenRetry: false,
      });
      expect(plan.params.modelCatalog).toEqual(advertised ? scope : undefined);
      expect(plan.params.caps).toContain("model-listing-ttl");
      current().testOptions.onHello?.(HELLO);
      current().request.mockResolvedValue(catalog);
      const read = loadModelCatalog(gateway.snapshot.client!, scope).catch(
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(current().request.mock.calls.filter(([method]) => method === "models.list")).toEqual(
        advertised ? [] : [["models.list", { ...scope, view: "configured" }]],
      );
      if (advertised) {
        current().testOptions.onEvent?.(
          createGatewayEvent("models.snapshot", { target: scope, scope, catalog }),
        );
      }
      expect(await read).toEqual(catalog);
    },
  );

  it.each(["good", "revision", "malformed", "scope", "non-boolean", "short", "short-scope"])(
    "handles a reconnect snapshot acknowledgment (%s)",
    async (kind) => {
      const short = kind === "short" || kind === "short-scope";
      const bad = kind !== "good" && kind !== "short";
      vi.useFakeTimers();
      const gatewayUrl = "ws://127.0.0.1:18789";
      const route = (pathname: string) =>
        resolveBootstrapModelCatalogTarget({ pathname, search: "", hash: "" }, "", gatewayUrl, {
          visible: true,
          mainKey: "main",
        });
      const scope = route(
        short
          ? "/chat/main/~key/dashboard/12345678-1234-4123-8123-123456789abc"
          : "/chat/main/~key/catalog",
      );
      if (!scope || !("sessionKey" in scope)) {
        throw new Error("Expected a canonical session target");
      }
      const target = short ? { agentId: "main", shortId: "12345678", slugHint: "saved" } : scope;
      const catalog = { models: [{ id: "current", provider: "fixture", name: "Current" }] };
      ({ gateway, current } = createStore({
        getModelCatalogTarget: () => (short ? route("/chat/main/saved-12345678") : scope),
      }));
      gateway.start();
      vi.stubGlobal("crypto", undefined);
      const plan = (serverCapabilities: string[]) =>
        buildBrowserGatewayConnectPlan({
          opts: current().testOptions,
          nonce: "catalog-challenge",
          challengeTs: 1_800_000_000_000,
          generation: 1,
          serverCapabilities,
          signal: new AbortController().signal,
          remoteIngress: false,
          pendingDeviceTokenRetry: false,
        });
      const caps = [
        GATEWAY_SERVER_CAPS.MODEL_CATALOG_SNAPSHOT,
        GATEWAY_SERVER_CAPS.MODEL_CATALOG_REVISION,
      ];
      const receiptCatalog = structuredClone(catalog);
      const client = gateway.snapshot.client!;
      const stop = subscribeModelCatalogCache(client, (update) => {
        if (!bad && update.type === "published") {
          const model = peekModelCatalog(client, scope)?.models[0];
          if (model) {
            model.name = "Listener edit";
          }
        }
      });
      const revision = "a".repeat(43);
      expect((await plan(caps)).params).toMatchObject({
        modelCatalog: target,
        knownModelCatalogRevision: "",
      });
      current().testOptions.onHello?.(HELLO);
      current().testOptions.onEvent?.(
        createGatewayEvent("models.snapshot", { target, scope, catalog, revision }),
      );
      stop();
      expect(await loadModelCatalog(gateway.snapshot.client!, scope)).toEqual(catalog);
      if (!bad) {
        expect(catalog.models[0]).toEqual({
          id: "current",
          provider: "fixture",
          name: "Listener edit",
        });
      }

      current().testOptions.onClose?.({ code: 1006, reason: "reconnect", willRetry: true });
      expect((await plan(caps)).params.knownModelCatalogRevision).toBe(revision);
      current().testOptions.onHello?.(HELLO);
      const fresh = { models: [{ id: "fresh", provider: "fixture", name: "Fresh" }] };
      current().request.mockResolvedValue(fresh);
      const read = loadModelCatalog(gateway.snapshot.client!, scope);
      for (const unrelatedTarget of [42, { ...scope, sessionKey: "agent:main:other" }]) {
        current().testOptions.onEvent?.(
          createGatewayEvent("models.snapshot", {
            target: unrelatedTarget,
            scope,
            revision,
            unchanged: true,
          }),
        );
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(
        current().request.mock.calls.filter(([method]) => method === "models.list"),
      ).toHaveLength(0);
      current().testOptions.onEvent?.(
        createGatewayEvent("models.snapshot", {
          target,
          scope:
            kind === "malformed"
              ? { sessionKey: 42 }
              : kind === "scope" || kind === "short-scope"
                ? { ...scope, sessionKey: "agent:main:other" }
                : scope,
          revision: kind === "revision" ? "b".repeat(43) : revision,
          unchanged: kind === "non-boolean" ? "true" : true,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(
        current().request.mock.calls.filter(([method]) => method === "models.list"),
      ).toHaveLength(bad ? 1 : 0);
      expect(await read).toEqual(bad ? fresh : receiptCatalog);
      if (kind === "short-scope") {
        expect(
          peekModelCatalog(client, { ...scope, sessionKey: "agent:main:other" }),
        ).toBeUndefined();
      }
      expect(
        current().request.mock.calls.filter(([method]) => method === "models.list"),
      ).toHaveLength(bad ? 1 : 0);
      if (bad) {
        current().testOptions.onClose?.({ code: 1006, reason: "reconnect", willRetry: true });
        expect((await plan(caps)).params.knownModelCatalogRevision).toBe("");
      }
    },
  );

  it("retires a negotiated catalog target before reconnecting to a peer without snapshots", async () => {
    vi.useFakeTimers();
    const scope = { agentId: "main", sessionKey: "agent:main:catalog" };
    const catalog = { models: [{ id: "current", provider: "fixture", name: "Current" }] };
    ({ gateway, current } = createStore({ getModelCatalogTarget: () => scope }));
    gateway.start();
    vi.stubGlobal("crypto", undefined);
    const plan = (serverCapabilities: string[]) =>
      buildBrowserGatewayConnectPlan({
        opts: current().testOptions,
        nonce: "catalog-challenge",
        challengeTs: 1_800_000_000_000,
        generation: 1,
        serverCapabilities,
        signal: new AbortController().signal,
        remoteIngress: false,
        pendingDeviceTokenRetry: false,
      });
    await plan([GATEWAY_SERVER_CAPS.MODEL_CATALOG_SNAPSHOT]);
    current().testOptions.onHello?.(HELLO);
    current().testOptions.onEvent?.(
      createGatewayEvent("models.snapshot", { target: scope, scope, catalog }),
    );
    expect(await loadModelCatalog(gateway.snapshot.client!, scope)).toEqual(catalog);

    current().testOptions.onClose?.({ code: 1006, reason: "reconnect", willRetry: true });
    expect((await plan([])).params.modelCatalog).toBeUndefined();
    current().testOptions.onHello?.(HELLO);
    current().request.mockResolvedValue(catalog);
    const read = loadModelCatalog(gateway.snapshot.client!, scope).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(current().request).toHaveBeenCalledExactlyOnceWith("models.list", {
      ...scope,
      view: "configured",
    });
    expect(await read).toEqual(catalog);
  });

  it("keeps interleaved native clients scoped to their Gateway store", () => {
    const other = createStore();
    try {
      gateway.start();
      other.gateway.start();
      const first = current();
      const second = other.current();
      expect(gateway.snapshot.client).toBe(first);
      expect(other.gateway.snapshot.client).toBe(second);
      first.testOptions.onHello?.(HELLO);
      expect(gateway.snapshot.phase).toBe("connected");
      expect(other.gateway.snapshot.phase).toBe("connecting");
      other.gateway.connect({ sessionKey: "main" });
      gateway.connect({ sessionKey: "main" });
      expect(clients).toHaveLength(2);
      expect(other.clients).toHaveLength(2);
      expect(first.stopped).toBe(1);
      expect(second.stopped).toBe(1);
      expect(current()).not.toBe(other.current());
      expect(gateway.snapshot.client).toBe(current());
      expect(other.gateway.snapshot.client).toBe(other.current());
      other.current().testOptions.onHello?.(HELLO);
      expect(other.gateway.snapshot.phase).toBe("connected");
      expect(gateway.snapshot.phase).toBe("reconnecting");
    } finally {
      other.gateway.stop();
    }
  });

  it("retires attempt feedback on stop and ignores callbacks from a replaced client", () => {
    connect();
    const previous = current();
    previous.testOptions.onClose?.({ code: 1006, reason: "lost transport", willRetry: true });
    previous.testOptions.onConnecting?.();
    expect(isGatewayConnectionAttemptPending(gateway.snapshot)).toBe(true);
    gateway.connect({ sessionKey: "main" });
    const replacement = current();
    replacement.testOptions.onConnecting?.();
    previous.testOptions.onReconnectScheduled?.(800);
    previous.testOptions.onClose?.({ code: 1006, reason: "retired attempt", willRetry: true });
    expect(isGatewayConnectionAttemptPending(gateway.snapshot)).toBe(true);
    replacement.testOptions.onHello?.(HELLO);
    expect(isGatewayConnectionAttemptPending(gateway.snapshot)).toBe(false);
    replacement.testOptions.onConnecting?.();
    gateway.stop();
    replacement.testOptions.onConnecting?.();
    expect(isGatewayConnectionAttemptPending(gateway.snapshot)).toBe(false);
    expect(gateway.snapshot.phase).toBe("stopped");
  });

  it.each(["session", "agent", "short", "late"])(
    "shares the connect %s catalog across cold readers and returns",
    async (kind) => {
      vi.useFakeTimers();
      const scope = {
        agentId: "main",
        ...(kind !== "agent"
          ? { sessionKey: "agent:main:12345678-1234-1234-1234-123456789abc" }
          : {}),
      };
      const catalog = { models: [{ id: "first", provider: "fixture", name: "First" }] };
      const target =
        kind === "agent" ? {} : kind === "short" ? { agentId: "main", shortId: "12345678" } : scope;
      ({ gateway, current } = createStore({ getModelCatalogTarget: () => target }));
      gateway.start();
      expect(current().testOptions.modelCatalog).toEqual(target);
      current().testOptions.onHello?.(HELLO);
      current().request.mockResolvedValue(catalog);
      if (kind === "late") {
        await vi.advanceTimersByTimeAsync(1_000);
      }
      const client = gateway.snapshot.client!;
      const first = loadModelCatalog(client, scope);
      const shared = loadModelCatalog(client, scope);
      expect(current().request).not.toHaveBeenCalledWith("models.list", expect.anything());
      current().testOptions.onEvent?.(
        createGatewayEvent("models.snapshot", { target, scope, catalog }),
      );
      expect(await first).toEqual(catalog);
      expect(await shared).toEqual(catalog);
      const other = { agentId: "main", sessionKey: "agent:main:other" };
      await loadModelCatalog(client, other);
      await loadModelCatalog(client, scope);
      await loadModelCatalog(client, other);
      expect(current().request.mock.calls.filter(([method]) => method === "models.list")).toEqual([
        ["models.list", { ...other, view: "configured" }],
      ]);
    },
  );

  it.each(["timeout", "invalidation", "refresh", "reconnect"])(
    "recovers a waiting bootstrap read after %s without publishing retired facts",
    async (recovery) => {
      vi.useFakeTimers();
      const scope = { agentId: "main", sessionKey: "agent:main:catalog" };
      const catalog = { models: [{ id: "current", provider: "fixture", name: "Current" }] };
      ({ gateway, current } = createStore({ getModelCatalogTarget: () => scope }));
      gateway.start();
      expect(current().testOptions.modelCatalog).toEqual(scope);
      current().testOptions.onHello?.(HELLO);
      current().request.mockResolvedValue(catalog);
      const client = gateway.snapshot.client!;
      const waiting = loadModelCatalog(client, scope);
      const outcome = waiting.catch((error: unknown) => error);
      if (recovery === "timeout") {
        await vi.advanceTimersByTimeAsync(1_000);
      } else if (recovery === "invalidation") {
        invalidateModelCatalogCache(client, scope);
      } else if (recovery === "refresh") {
        await loadModelCatalog(client, { ...scope, refresh: true });
      } else {
        current().testOptions.onClose?.({ code: 1006, reason: "restart", willRetry: true });
        expect(await outcome).toMatchObject({ name: "AbortError" });
        expect(current().request).not.toHaveBeenCalled();
        return;
      }
      expect(await outcome).toEqual(catalog);
      current().testOptions.onEvent?.(
        createGatewayEvent("models.snapshot", {
          target: scope,
          scope,
          catalog: { models: [{ id: "retired", provider: "fixture", name: "Retired" }] },
        }),
      );
      expect(await loadModelCatalog(client, scope)).toEqual(catalog);
      expect(
        current().request.mock.calls.filter(([method]) => method === "models.list"),
      ).toHaveLength(recovery === "refresh" ? 2 : 1);
    },
  );

  function unavailable(reason: string, details: Record<string, unknown>, code = 1013) {
    return {
      code,
      reason,
      willRetry: true,
      error: { code: "UNAVAILABLE", message: reason, retryable: true, details },
    };
  }

  function rejectUnavailable(reason: string, phase?: string) {
    current().testOptions.onClose?.(unavailable(reason, { reason, phase }));
  }

  it("passes the explicit same-origin resource base to avatar resolution", () => {
    const settings = { ...loadSettings(), gatewayUrl: "ws://127.0.0.1:18789/ws" };
    ({ gateway } = createStore({ settings, resourceBasePath: "/wilfred" }));

    gateway.start();

    expect(
      resolveAvatar({ id: "a@example.com", profileAvatarUrl: "/api/users/p1/avatar" }),
    ).toEqual({
      kind: "profile",
      url: "http://127.0.0.1:18789/wilfred/api/users/p1/avatar",
    });
  });

  it("does not reload a native stale hello after its observer replaces the connection", async () => {
    const actual =
      await vi.importActual<typeof import("./stale-chunk-reload.ts")>("./stale-chunk-reload.ts");
    scheduleStaleChunkReloadMock.mockImplementationOnce(actual.scheduleStaleChunkReload);
    const { replace, fetchMock } = stubReloadDocument();
    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
    ({ gateway, current } = createStore({
      clientOptions: { clientName: "openclaw-ios", mode: "ui" },
    }));
    gateway.connect({ bootstrapToken: "synthetic-native-bootstrap", bootstrapProfile: "owner" });
    gateway.subscribe((snapshot) => {
      if (snapshot.phase === "reconnecting") {
        expect(snapshot.canvasPluginSurfaceUrl).toBeNull();
        expect(current().request).not.toHaveBeenCalled();
        gateway.connect();
      }
    });
    current().testOptions.onHello?.({
      ...HELLO,
      server: { version: "2026.7.19", buildId: "replacement-build", connId: "native-conn" },
      pluginSurfaceUrls: { canvas: "https://canvas.test/__openclaw__/cap/hello" },
    });
    await scheduleStaleChunkReloadMock.mock.results[0]?.value;
    expect(fetchMock).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(current().testOptions.bootstrapToken).toBeUndefined();
    expect(current().testOptions.bootstrapProfile).toBeUndefined();
    expect(sessionStorage.getItem("openclaw.controlUi.staleChunkReloadBuildId")).toBeNull();
  });

  it.each([
    "first hello",
    "reconnect",
    "reauthentication",
    "bootstrap token",
    "bootstrap profile",
    "stale build",
  ])(
    "settles pending render recovery under the current hello authority: %s",
    async (transition) => {
      const { replace, probe, fetchMock } = stubReloadDocument();
      gateway.connect({
        bootstrapToken: transition === "bootstrap token" ? "synthetic-bootstrap" : "",
        bootstrapProfile: transition === "bootstrap profile" ? "owner" : undefined,
      });
      if (transition === "reconnect" || transition === "reauthentication") {
        current().testOptions.onHello?.(HELLO);
        current().testOptions.onClose?.({
          code: transition === "reauthentication" ? 1008 : 1006,
          reason: "connection lost",
          willRetry: transition !== "reauthentication",
          ...(transition === "reauthentication"
            ? { error: { code: "PAIRING_REQUIRED", message: "Pair again" } }
            : {}),
        });
        if (transition === "reauthentication") {
          gateway.connect();
        }
      }
      const recovery = reloadAfterRenderErrorOnce(createGatewayControlUiReloadOptions(gateway));
      expect(fetchMock).toHaveBeenCalledOnce();
      current().testOptions.onHello?.({
        ...HELLO,
        ...(transition === "stale build"
          ? { server: { version: "2026.7.19", buildId: "replacement-build", connId: "test" } }
          : {}),
      });
      probe.resolve(new Response(null, { status: 200 }));
      const shouldReload = transition === "first hello";
      expect(await recovery).toBe(shouldReload);
      expect(replace).toHaveBeenCalledTimes(shouldReload ? 1 : 0);
    },
  );

  it("keeps legacy version fallback on reconnect instead of first admission", () => {
    gateway.start();
    const legacyHello = {
      ...HELLO,
      server: { version: "2026.7.20", connId: "legacy-conn" },
      features: { methods: ["plugins.reload"] },
    };

    current().testOptions.onHello?.(legacyHello);
    expect(gateway.snapshot.phase).toBe("connected");
    const capabilities = gateway.snapshot.pluginCapabilities;
    expect(capabilities).not.toBeNull();

    current().testOptions.onClose?.({ code: 1006, reason: "restarting", willRetry: true });
    expect(gateway.snapshot.hello).toBe(legacyHello);
    expect(gateway.snapshot.pluginCapabilities).toBe(capabilities);
    const staleHello = { ...legacyHello };
    current().testOptions.onHello?.(staleHello);
    expect(gateway.snapshot.phase).toBe("reconnecting");
    expect(gateway.snapshot.hello).toBe(staleHello);
    expect(gateway.snapshot.pluginCapabilities).toBeNull();
  });

  it("does not invent an assistant agent id before the gateway advertises one", () => {
    expect(gateway.snapshot.assistantAgentId).toBeNull();
    connect();
    expect(gateway.snapshot.assistantAgentId).toBeNull();

    gateway.connect();
    current().testOptions.onHello?.({
      ...HELLO,
      snapshot: {
        sessionDefaults: {
          defaultAgentId: "roboclaw",
          mainKey: "main",
          mainSessionKey: "agent:roboclaw:main",
        },
      },
    });
    expect(gateway.snapshot.assistantAgentId).toBe("roboclaw");
    gateway.stop();
    expect(gateway.snapshot.assistantAgentId).toBeNull();
  });

  it("does not let a superseded canvas refresh publish into the current snapshot", async () => {
    const firstRefresh = createDeferred<unknown>();
    gateway.start();
    const first = current();
    first.request.mockImplementation((method) =>
      method === "plugin.surface.refresh"
        ? firstRefresh.promise
        : Promise.resolve({ profile: { id: "reader", emails: [] } }),
    );
    first.testOptions.onHello?.({
      ...HELLO,
      auth: { role: "operator", scopes: ["operator.read"] },
      pluginSurfaceUrls: { canvas: "https://canvas.test/__openclaw__/cap/first" },
    });
    await vi.dynamicImportSettled();
    expect(first.request).toHaveBeenCalledWith("plugin.surface.refresh", {
      surface: "canvas",
      observedUrl: "https://canvas.test/__openclaw__/cap/first",
    });

    first.request.mockReturnValue(new Promise(() => {}));
    gateway.connect();
    expect(current()).toBe(first);
    first.testOptions.onHello?.({
      ...HELLO,
      auth: { role: "operator", scopes: ["operator.read"] },
      pluginSurfaceUrls: { canvas: "https://canvas.test/__openclaw__/cap/current" },
    });
    firstRefresh.resolve({
      surface: "canvas",
      pluginSurfaceUrls: { canvas: "https://canvas.test/__openclaw__/cap/stale-refresh" },
      expiresAtMs: Date.now() + 60_000,
    });
    await vi.dynamicImportSettled();

    expect(gateway.snapshot.canvasPluginSurfaceUrl).toBe(
      "https://canvas.test/__openclaw__/cap/current",
    );
  });

  it("keeps retryable startup unavailable in the initial progress state", () => {
    gateway.start();

    const startupClose = unavailable(
      "gateway starting; retry shortly",
      { reason: "startup-sidecars" },
      4013,
    );
    Object.assign(startupClose.error, { retryAfterMs: 250 });
    current().testOptions.onClose?.(startupClose);

    expect(gateway.snapshot.phase).toBe("starting");
    expect(gateway.snapshot.lastError).toBeNull();
    expect(gateway.snapshot.lastErrorCode).toBeNull();

    const listener = vi.fn();
    gateway.subscribe(listener);
    current().testOptions.onClose?.(startupClose);
    expect(listener).not.toHaveBeenCalled();
  });

  it.each([
    { reason: "OPENAI_API_KEY=sk-1234567890abcdef", willRetry: true },
    { reason: "", willRetry: true },
    { reason: "", willRetry: false },
  ])("explains a close safely ($reason, retry=$willRetry)", ({ reason, willRetry }) => {
    if (reason) {
      gateway.start();
    } else {
      connect();
    }
    current().testOptions.onClose?.({ code: 1006, reason, willRetry });
    if (reason) {
      expect(gateway.snapshot.lastError).toContain("OPENAI_API_KEY=sk-123...cdef");
      expect(gateway.snapshot.lastError).not.toContain("sk-1234567890abcdef");
    } else {
      expect(gateway.snapshot.phase).toBe(willRetry ? "reconnecting" : "offline");
      expect(gateway.snapshot.lastError).toBe(
        willRetry
          ? "Disconnected. Reconnecting automatically. (WebSocket 1006)"
          : "Disconnected. Check your connection and reconnect. (WebSocket 1006)",
      );
    }
  });

  it("switches Gateway selection, credentials, and first-retry ownership together", () => {
    const otherGateway = "wss://other-gateway.example.test";
    const selection = {
      sessionKey: "global",
      lastActiveSessionKey: "global",
      selectedAgentId: "research",
    };
    localStorage.setItem(
      `openclaw.control.settings.v1:${otherGateway}`,
      JSON.stringify({
        gatewayUrl: otherGateway,
        sessionsByGateway: { [otherGateway]: selection },
      }),
    );
    ({ gateway, current } = createStore({
      settings: { ...loadSettings(), selectedAgentId: "openclaw", token: "old-token" },
    }));
    connect();
    gateway.connect({ password: "old-password", bootstrapToken: "old-bootstrap" });
    gateway.connect({ gatewayUrl: otherGateway });

    expect(gateway.snapshot.sessionKey).toBe("global");
    expect(loadSettings()).toMatchObject(selection);
    expect(current().testOptions.token).toBeUndefined();
    expect(current().testOptions.password).toBeUndefined();
    expect(current().testOptions.bootstrapToken).toBeUndefined();
    current().testOptions.onClose?.({ code: 1006, reason: "remote refused", willRetry: true });
    expect(gateway.snapshot.phase).toBe("connecting");
    expect(gateway.snapshot.lastError).toBe(
      `${t("connection.interrupted", { code: "1006" })} remote refused`,
    );
  });

  it("advances the connection revision only when credentials change", () => {
    connect();
    expect(gateway.connectionRevision).toBe(0);
    gateway.connect({ sessionKey: "agent:main:other" });
    expect(gateway.connectionRevision).toBe(0);

    gateway.connect({ token: "replacement-token" });
    expect(gateway.connectionRevision).toBe(1);
  });

  it.each([
    ["hello", "required-update"],
    ["required", "required-update"],
    ["protocol", "refused-handshake"],
    ["remote", "required-update"],
  ])("binds the %s reload to the current page", (source, reason) => {
    if (source === "remote") {
      gateway.connect({ gatewayUrl: "ws://localhost:18789" });
    } else {
      gateway.start();
    }
    if (source === "hello") {
      current().testOptions.onHello?.({
        ...HELLO,
        server: { version: "2026.7.19", buildId: "replacement-build", connId: "local" },
      });
    } else {
      current().testOptions.onClose?.(
        unavailable(
          "update",
          {
            code: ConnectErrorDetailCodes.PROTOCOL_MISMATCH,
            gatewayBuildId: "replacement-build",
            reloadRequired: source !== "protocol",
          },
          1008,
        ),
      );
    }
    const options = scheduleStaleChunkReloadMock.mock.calls[0]?.[0];
    expect(options?.reason).toBe(reason);
    expect(options?.canReload?.()).toBe(source !== "remote");
  });

  it("keeps reload-required ahead of retryable startup presentation", () => {
    gateway.start();

    current().testOptions.onClose?.(
      unavailable(
        "Control UI updated; reload this page to continue",
        {
          code: ConnectErrorDetailCodes.PROTOCOL_MISMATCH,
          reason: "startup-sidecars",
          gatewayBuildId: "replacement-build",
          reloadRequired: true,
        },
        1008,
      ),
    );

    expect(scheduleStaleChunkReloadMock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ buildId: "replacement-build" }),
    );
    expect(gateway.snapshot.phase).toBe("reload-required");
    expect(gateway.snapshot.lastError).toContain("Control UI updated");
    expect(gateway.snapshot.lastErrorCode).toBe(ConnectErrorDetailCodes.PROTOCOL_MISMATCH);
  });

  it.each([false, true])(
    "retains row bases through gap recovery unless an observer replaces the client (observer=%s)",
    async (observer) => {
      const listener = vi.fn();
      gateway.subscribeEventLog(() => {});
      gateway.subscribeEvents(listener);
      connect();
      const stale = current();
      const row = { key: "agent:main:held", kind: "direct" as const };
      stale.request.mockResolvedValue({ sessions: [row], rowsRevision: "held-revision" });
      const query = buildSessionListParams({ rowMode: "sidebar" });
      await requestSessionListParams(gateway.snapshot.client!, query, () => true);
      if (observer) {
        gateway.subscribe((snapshot) => {
          if (snapshot.lastError?.startsWith("event gap detected")) {
            gateway.connect({ sessionKey: "main" });
          }
        });
      }
      stale.testOptions.onGap?.({ expected: 2, received: 5 });
      expect(clients).toHaveLength(observer ? 2 : 1);
      if (observer) {
        stale.testOptions.onEvent?.(createGatewayEvent("stale.gap", { stale: true }, 5));
      } else {
        stale.testOptions.onClose?.({ code: 4000, reason: "event sequence gap", willRetry: true });
        stale.testOptions.onHello?.(HELLO);
        stale.request.mockResolvedValue({
          sessions: [],
          rowsRevision: "held-revision",
          rowsUnchanged: true,
        });
        expect(
          await requestSessionListParams(gateway.snapshot.client!, query, () => true),
        ).toMatchObject({ sessions: [row] });
        expect(stale.request).toHaveBeenLastCalledWith(
          "sessions.list",
          expect.objectContaining({ ifRowsRevision: "delta:held-revision" }),
        );
      }
      expect(listener).not.toHaveBeenCalled();
      expect(gateway.eventLog).toEqual([]);
      expect(current().started).toBe(1);
      expect(gateway.snapshot.client).toBe(current());
      const activeEvent = createGatewayEvent("fresh.event", { active: true }, 6);
      current().testOptions.onEvent?.(activeEvent);
      expect(listener).toHaveBeenCalledExactlyOnceWith(activeEvent);
      expect(gateway.eventLog).toMatchObject([{ event: "fresh.event", payload: { active: true } }]);
    },
  );

  it.each(["subscription change", "exception"])(
    "isolates event subscribers from an earlier %s",
    (action) => {
      const second = vi.fn();
      const third = vi.fn();
      let unsubscribeSecond = () => {};
      vi.spyOn(console, "error").mockImplementation(() => {});
      const first = vi.fn(() => {
        if (action === "exception") {
          throw new Error("subscriber failed");
        }
        unsubscribeSecond();
        gateway.subscribeEvents(third);
      });
      gateway.subscribeEventLog(() => {});
      gateway.subscribeEvents(first);
      unsubscribeSecond = gateway.subscribeEvents(second);
      gateway.start();
      const firstEvent = createGatewayEvent("chat", { text: "first" });
      current().testOptions.onEvent?.(firstEvent);
      expect(first).toHaveBeenCalledExactlyOnceWith(firstEvent);
      expect(second).toHaveBeenCalledExactlyOnceWith(firstEvent);
      expect(third).not.toHaveBeenCalled();
      expect(gateway.eventLog).toMatchObject([{ event: "chat", payload: { text: "first" } }]);
      if (action === "subscription change") {
        const secondEvent = createGatewayEvent("chat", { text: "second" }, 2);
        current().testOptions.onEvent?.(secondEvent);
        expect(first).toHaveBeenCalledTimes(2);
        expect(second).toHaveBeenCalledOnce();
        expect(third).toHaveBeenCalledExactlyOnceWith(secondEvent);
      }
    },
  );

  it("keeps ephemeral login on the serving gateway from persisting the selection", () => {
    const pageGateway = "ws://127.0.0.1:18789";
    const remoteGateway = "wss://saved-remote.example.test";
    const otherGateway = "wss://other-remote.example.test";
    const pageSettingsKey = `openclaw.control.settings.v1:${pageGateway}`;
    const selectionKey = `openclaw.control.currentGateway.v1:${pageGateway}`;
    const settings = loadSettings();
    localStorage.setItem(selectionKey, remoteGateway);
    ({ gateway, current } = createStore({
      settings,
      persistDefaultConnectionSettings: false,
    }));

    gateway.start();
    gateway.connect({ gatewayUrl: pageGateway, token: "approval-token", password: "pw" });

    expect(current().testOptions.url).toBe(pageGateway);
    expect(current().testOptions.token).toBe("approval-token");
    expect(localStorage.getItem(pageSettingsKey)).toBeNull();
    expect(localStorage.getItem(selectionKey)).toBe(remoteGateway);

    gateway.connect({ gatewayUrl: otherGateway });

    expect(current().testOptions.url).toBe(otherGateway);
    expect(localStorage.getItem(selectionKey)).toBe(otherGateway);
  });

  it("retains each usage publication once until its connection retires", () => {
    connect();
    const observed = vi.fn();
    const stop = gateway.subscribe(observed);
    observed.mockClear();
    const publish = (usageUpdatedAt: number, usageRefreshFailed = false, agentId = "main") =>
      current().testOptions.onEvent?.(
        createGatewayEvent("chat.metadata.changed", {
          agentId,
          usageUpdatedAt,
          usageRefreshFailed,
          modelCatalogChanged: false,
          authChanged: false,
        }),
      );
    for (const usageUpdatedAt of [20, 20, 10]) {
      publish(usageUpdatedAt);
    }
    expect(gateway.snapshot.usagePublications?.main?.usageUpdatedAt).toBe(20);
    expect(observed).toHaveBeenCalledOnce();
    publish(21, true);
    expect(gateway.snapshot.usagePublications?.main).toMatchObject({
      usageRefreshFailed: true,
      committedAt: 20,
    });
    const failed = gateway.snapshot.usagePublications?.main;
    publish(22, false, "other");
    expect(gateway.snapshot.usagePublications?.main).toBe(failed);
    publish(23);
    expect(gateway.snapshot.usagePublications?.main?.usageRefreshFailed).toBeUndefined();
    expect(failed).toMatchObject({ usageUpdatedAt: 21, usageRefreshFailed: true });
    current().testOptions.onClose?.({ code: 1001, reason: "restart", willRetry: true });
    expect(gateway.snapshot.usagePublications).toBeUndefined();
    current().testOptions.onHello?.(HELLO);
    publish(1);
    expect(gateway.snapshot.usagePublications?.main?.usageUpdatedAt).toBe(1);
    stop();
  });

  it("invalidates palette automation reads before delivering owner events and reconnects", async () => {
    connect();
    const client = gateway.snapshot.client!;
    current().request.mockImplementation(async (method) =>
      method === "cron.list"
        ? {
            ...cronJobsListResponse(),
            jobs: [{ id: "job", name: "Automation", enabled: true }],
            total: 1,
          }
        : { models: [] },
    );
    const load = () =>
      commandPaletteCatalogReads({
        client,
        agentId: "main",
        agents: async () => null,
        methodAvailable: (method) => method === "cron.list",
      }).automations();
    const count = () =>
      current().request.mock.calls.filter(([method]) => method === "cron.list").length;
    const [first, shared] = await Promise.all([load(), load()]);
    expect(first).toEqual(shared);
    expect(first).toContainEqual(expect.objectContaining({ label: "Automation" }));
    expect(count()).toBe(1);
    for (const event of ["cron.inventory.changed", "config.changed"]) {
      let pending: ReturnType<typeof load> | undefined;
      const unsubscribe = gateway.subscribeEvents(() => {
        pending = load();
      });
      current().testOptions.onEvent?.({ type: "event", event, payload: {} });
      await pending;
      unsubscribe();
    }
    expect(count()).toBe(3);
    current().testOptions.onHello?.({ ...HELLO });
    await load();
    expect(count()).toBe(4);
  });

  it.each(["event log", "snapshot"])(
    "retires event delivery when a %s observer replaces its client",
    (stage) => {
      const logged = vi.fn();
      const delivered = vi.fn();
      if (stage === "event log") {
        gateway.subscribeEventLog(() => gateway.connect({ sessionKey: "main" }));
      } else {
        gateway.subscribe((snapshot) => {
          if (snapshot.usagePublications?.main?.usageUpdatedAt === 1) {
            gateway.connect({ sessionKey: "main" });
          }
        });
      }
      gateway.subscribeEventLog(logged);
      gateway.subscribeEvents(delivered);
      connect();
      current().testOptions.onEvent?.(
        stage === "event log"
          ? createGatewayEvent("chat", { text: "event-1" }, 1)
          : createGatewayEvent("chat.metadata.changed", { agentId: "main", usageUpdatedAt: 1 }),
      );
      expect(logged).not.toHaveBeenCalled();
      expect(delivered).not.toHaveBeenCalled();
      expect(gateway.snapshot.selfUser).toBeNull();
      expect(clients).toHaveLength(2);
      expect(gateway.snapshot.phase).toBe("reconnecting");
      if (stage === "event log") {
        expect(gateway.eventLog).toHaveLength(1);
      } else {
        expect(gateway.eventLog).toEqual([]);
      }
    },
  );

  it("defaults unknown suspension evidence while reconnecting and replaces it on hello", async () => {
    vi.useFakeTimers();
    connect();
    rejectUnavailable("gateway-suspending", "unknown");
    expect(gateway.snapshot.phase).toBe("reconnecting");
    expect(gateway.snapshot.suspensionPhase).toBe("prepared");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(gateway.snapshot.offlineStable).toBe(true);
    expect(gateway.snapshot.suspensionPhase).toBe("prepared");
    current().testOptions.onHello?.(HELLO);
    expect(gateway.snapshot.suspensionPhase).toBeUndefined();
    current().testOptions.onEvent?.(
      createGatewayEvent("gateway.suspension", { phase: "prepared" }),
    );
    await vi.advanceTimersByTimeAsync(15_000);
    expect(gateway.snapshot.suspensionPhase).toBe("prepared");
  });

  it.each(["suspension", "restart", "restart after connected drain"])(
    "expires %s evidence at its deadline into stable offline",
    async (kind) => {
      vi.useFakeTimers();
      if (kind === "suspension") {
        gateway.start();
        rejectUnavailable("gateway-suspending", "prepared");
        expect(gateway.snapshot.phase).toBe("connecting");
        expect(gateway.snapshot.suspensionPhase).toBe("prepared");
        await vi.advanceTimersByTimeAsync(10_000);
        rejectUnavailable("gateway-suspending", "prepared");
      } else {
        connect();
        current().testOptions.onEvent?.(
          createGatewayEvent("shutdown", {
            reason: "gateway restart",
            restartExpectedMs: kind === "restart" ? 8_000 : 1_500,
          }),
        );
        if (kind === "restart after connected drain") {
          await vi.advanceTimersByTimeAsync(10 * 60_000);
          expect(gateway.snapshot.phase).toBe("connected");
          expect(gateway.snapshot.restartPending).toBe(true);
          expect(gateway.snapshot.offlineStable).toBe(false);
        }
        current().testOptions.onClose?.({
          code: 1012,
          reason: "gateway restarting",
          willRetry: true,
        });
      }
      await vi.advanceTimersByTimeAsync(kind === "restart" ? 23_999 : 14_999);
      if (kind === "suspension") {
        expect(gateway.snapshot.suspensionPhase).toBe("prepared");
      } else {
        expect(gateway.snapshot.restartPending).toBe(true);
      }
      expect(gateway.snapshot.offlineStable).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      if (kind === "suspension") {
        expect(gateway.snapshot.suspensionPhase).toBeUndefined();
      } else {
        expect(gateway.snapshot.restartPending).toBe(false);
      }
      expect(gateway.snapshot.offlineStable).toBe(true);
      current().testOptions.onHello?.(HELLO);
      expect(gateway.snapshot.phase).toBe("connected");
      expect(gateway.snapshot.restartPending).toBe(false);
      expect(gateway.snapshot.suspensionPhase).toBeUndefined();
      expect(gateway.snapshot.offlineStable).toBe(false);
    },
  );

  it("recognizes the structured restart rejection before the first successful hello", () => {
    gateway.start();
    rejectUnavailable("gateway-restarting");
    expect(gateway.snapshot.phase).toBe("connecting");
    expect(gateway.snapshot.restartPending).toBe(true);
  });
});
