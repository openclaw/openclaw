import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  prepareGatewaySuspend,
  resetGatewaySuspendCoordinatorForLifecycleRestart,
} from "../../infra/gateway-suspend-coordinator.js";
import { GatewayOperatorAccessDeniedError } from "../../infra/operator-authority-error.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { dispatchGatewayMethod } from "../../plugin-sdk/gateway-method-runtime.js";
import { getGatewayRequestAuthorityV1 } from "../../plugin-sdk/gateway-request-authority.js";
import { withServer } from "../../plugin-sdk/test-helpers/http-test-server.js";
import { resolveRequestClientIp } from "../../plugin-sdk/webhook-ingress.js";
import { registerPluginHttpRoute } from "../../plugins/http-registry.js";
import {
  createEmptyPluginRegistry,
  type PluginHttpRouteRegistration,
} from "../../plugins/registry.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import {
  getActiveGatewayRootWorkCount,
  resetGatewayWorkAdmission,
  tryBeginGatewaySuspendAdmission,
} from "../../process/gateway-work-admission.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { trackAsyncWork } from "../../shared/async-work-scope.js";
import { linkEmail, setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { setControlUiPluginAuthCookie } from "../control-ui-plugin-auth-cookie.js";
import { createTestApprovalManager } from "../exec-approval-manager.test-support.js";
import type { HealthSummary } from "../health/types.js";
import { resolveControlUiPluginAuthCookieGeneration } from "../http-auth-plugin-cookie.js";
import { authorizeOperatorScopesForMethod, CLI_DEFAULT_OPERATOR_SCOPES } from "../method-scopes.js";
import { invalidateOperatorRolePolicy } from "../operator-role-policy.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { isApprovalRecordVisibleToClient } from "../server-methods/approval-record-lookup.js";
import type { GatewayRequestContext } from "../server-methods/types.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createSessionRowProjection } from "../session-row-projection.js";
import { makeMockHttpResponse } from "../test-http-response.js";
import { withTempConfig } from "../test-temp-config.js";
import { createGatewayTestRegistry } from "./__tests__/test-utils.js";
import {
  createCookieSessionReadDispatch,
  expectSessionKeys,
  expectSession,
  sessionKey,
  type DispatchResult,
  type SessionReadMethod,
} from "./plugins-http-session-read.test-support.js";
import {
  createGatewayPluginRequestHandler,
  createGatewayPluginUpgradeHandler,
  isPluginAuthenticatedRoutePath,
  shouldEnforceGatewayAuthForPluginPath,
} from "./plugins-http.js";

const SECURE_HOOK_PATH = "/secure-hook";
type PluginRequestHandler = ReturnType<typeof createGatewayPluginRequestHandler>;
type PluginRequestAuthContext = NonNullable<Parameters<PluginRequestHandler>[3]>;
type RuntimeScope = ReturnType<typeof getPluginRuntimeGatewayRequestScope>;
const trusted: PluginRequestAuthContext = {
  gatewayAuthSatisfied: true,
  gatewayRequestAuth: { authMethod: "token", trustDeclaredOperatorScopes: false },
  gatewayRequestOperatorScopes: ["operator.write"],
};
function createRoute(params: Partial<PluginHttpRouteRegistration>): PluginHttpRouteRegistration {
  return {
    pluginId: "route",
    source: "route",
    path: SECURE_HOOK_PATH,
    auth: "gateway",
    match: "exact",
    handler: () => true,
    ...params,
  };
}
function createMockLogger() {
  const logger = createSubsystemLogger("test/plugins-http-runtime-scopes");
  vi.spyOn(logger, "warn").mockImplementation(() => {});
  return logger;
}
function requireScope(method: string, scopes: string[] = []) {
  const allowed = authorizeOperatorScopesForMethod(method, scopes);
  if (!allowed.allowed) {
    throw new Error(`missing scope: ${allowed.missingScope}`);
  }
}
async function dispatchPluginRequest(
  handler: PluginRequestHandler,
  {
    path = SECURE_HOOK_PATH,
    authContext = trusted,
    req = { url: path } as IncomingMessage,
  }: { path?: string; authContext?: PluginRequestAuthContext; req?: IncomingMessage } = {},
) {
  const response = makeMockHttpResponse();
  const handled = await handler(req, response.res, undefined, authContext);
  return { handled, ...response };
}
async function invoke(
  routes: Partial<PluginHttpRouteRegistration> | Partial<PluginHttpRouteRegistration>[],
  authContext = trusted,
) {
  const { log, handler } = setup((Array.isArray(routes) ? routes : [routes]).map(createRoute));
  return { log, ...(await dispatchPluginRequest(handler, { authContext })) };
}

describe("plugin HTTP route runtime scopes", () => {
  afterEach(() => {
    setActivePluginRegistry(createEmptyPluginRegistry());
  });

  it.each(["plugin", "gateway"] as const)(
    "denies write helpers for read-only %s routes",
    async (auth) => {
      let scope: RuntimeScope;
      const response = await invoke(
        {
          auth,
          handler: () => {
            scope = getPluginRuntimeGatewayRequestScope();
            expect(getGatewayRequestAuthorityV1()).toBeUndefined();
            requireScope("agent", scope?.client?.connect.scopes);
            return true;
          },
        },
        {
          gatewayAuthSatisfied: auth === "gateway",
          gatewayRequestOperatorScopes: ["operator.read"],
        },
      );
      expect(response).toMatchObject({ handled: true, res: { statusCode: 500 } });
      expect(response.setHeader).toHaveBeenCalledWith("Content-Type", "text/plain; charset=utf-8");
      expect(response.end).toHaveBeenCalledWith("Internal Server Error");
      expect(response.log.warn).toHaveBeenCalledWith(
        "plugin http route failed (route): Error: missing scope: operator.write",
      );
      expect(scope?.client?.connect.scopes).toEqual(
        auth === "plugin" ? undefined : ["operator.read"],
      );
      expect(scope?.hasCurrentClientAuthority).toBeUndefined();
    },
  );

  it.each(["gateway", "plugin"] as const)(
    "preserves system authority only on gateway routes (%s)",
    async (auth) => {
      const profile = {
        profileId: "profile-owner",
        displayName: "Owner",
        hasAvatar: false,
        updatedAt: 1,
      };
      const device = {
        kind: "owner" as const,
        peerKey: `iroh:${"ef".repeat(32)}`,
        authority: { clawId: "route-claw", rootPub: "route-root", listedSeq: 1 },
      };
      let scope: RuntimeScope;
      const response = await invoke(
        {
          auth,
          handler: () => {
            scope = getPluginRuntimeGatewayRequestScope();
            return true;
          },
        },
        {
          ...trusted,
          gatewayRequestAuth: {
            authMethod: "token",
            trustDeclaredOperatorScopes: false,
            authenticatedUserProfile: profile,
            operatorRoleActor: { kind: "system" },
            openclawIdPrincipal: device,
          },
        },
      );
      expect(response.handled).toBe(true);
      expect(scope?.client?.internal?.operatorRoleActor).toEqual(
        auth === "gateway" ? { kind: "system" } : undefined,
      );
      // Durable work dispatched from the route keeps the relayed device that authorized it.
      expect(scope?.client?.internal?.openclawIdPrincipal).toEqual(
        auth === "gateway" ? device : undefined,
      );
      expect(scope?.client?.authenticatedUserProfile).toEqual(
        auth === "gateway" ? profile : undefined,
      );
    },
  );

  it.each(["HTTP", "WebSocket"] as const)(
    "runs %s routes without Gateway auth with no caller and the attributed client address",
    async (transport) => {
      const seen: unknown[] = [];
      const observe = (req: IncomingMessage) => {
        seen.push(getPluginRuntimeGatewayRequestScope()?.client, resolveRequestClientIp(req));
        return true;
      };
      const { handler, upgrade } = setup([
        createRoute({ auth: "plugin", handler: observe, handleUpgrade: observe }),
      ]);
      // The spoofed header must not win over the Gateway's own attribution.
      const req = {
        url: SECURE_HOOK_PATH,
        headers: { "x-forwarded-for": "203.0.113.9" },
        socket: { remoteAddress: "127.0.0.1" },
      } as unknown as IncomingMessage;
      const authContext = { gatewayRequestClientIp: "198.51.100.42" };
      const socket = new PassThrough();
      try {
        const handled =
          transport === "HTTP"
            ? (await dispatchPluginRequest(handler, { req, authContext })).handled
            : await upgrade(req, socket, Buffer.alloc(0), undefined, authContext);
        expect(handled).toBe(true);
        expect(seen).toEqual([undefined, "198.51.100.42"]);
      } finally {
        socket.destroy();
      }
    },
  );

  it("dispatches Gateway methods only from routes with Gateway auth", async () => {
    const context = createDirectChatContext({
      getHealthCache: () => null,
      refreshHealthSnapshot: async () => ({ ok: true, ts: 1 }) as HealthSummary,
    });
    const outcomes: Record<string, string> = {};
    const dispatchRoute = (auth: "plugin" | "gateway") =>
      createRoute({
        auth,
        gatewayMethodDispatchAllowed: true,
        handler: async () => {
          outcomes[auth] = await dispatchGatewayMethod("health", {}).then(
            (result) => (result.ok ? "answered" : `refused: ${result.error?.message}`),
            (error: unknown) => `refused: ${String(error)}`,
          );
          return true;
        },
      });
    for (const auth of ["plugin", "gateway"] as const) {
      const { handler } = setup([dispatchRoute(auth)], {
        getGatewayRequestContext: () => context,
      });
      expect((await dispatchPluginRequest(handler)).handled).toBe(true);
    }
    expect(outcomes).toEqual({
      plugin: expect.stringContaining("requires an authenticated plugin request scope"),
      gateway: "answered",
    });
  });

  it.each(["trusted-proxy", "token"] as const)(
    "projects individual identity separately from attribution with %s",
    async (authMethod) => {
      const profileId = "profile-a";
      let authority: ReturnType<typeof getGatewayRequestAuthorityV1>;
      let grantCurrent = true;
      const response = await invoke(
        {
          handler: async () => {
            authority = getGatewayRequestAuthorityV1();
            expect(authority?.attributionProfileId).toBe(profileId);
            expect(authority?.personProfileId).toBe(
              authMethod === "trusted-proxy" ? profileId : undefined,
            );
            expect(authority?.requiredGrantPluginId).toBe("policy");
            await authority?.revalidate();
            grantCurrent = false;
            expect(() => authority?.assertCurrent()).not.toThrow();
            await expect(authority?.revalidate()).resolves.toBeUndefined();
            expect(() => authority?.assertCurrent("policy")).not.toThrow();
            expect(() => authority?.assertCurrent("other-policy")).toThrow(
              GatewayOperatorAccessDeniedError,
            );
            return true;
          },
        },
        {
          ...trusted,
          gatewayRequestAuth: {
            authMethod,
            trustDeclaredOperatorScopes: false,
            ...(authMethod === "trusted-proxy" ? { personProfileId: profileId } : {}),
            authenticatedUserProfile: {
              profileId,
              displayName: null,
              hasAvatar: false,
              updatedAt: 1,
            },
            operatorAccessAuthority: {
              requiredPolicyPlugin: "policy",
              // Multiple contributing policies cannot be represented by one recovery grant.
              gatewayAccessGrant: undefined,
              signal: new AbortController().signal,
              assertCurrent() {
                if (!grantCurrent) {
                  throw new Error("grant ended");
                }
              },
            },
          },
        },
      );
      expect(response).toMatchObject({ handled: true, res: { statusCode: 200 } });
      grantCurrent = true;
      expect(() => authority?.assertCurrent()).toThrow("Gateway request authority expired");
      expect(getGatewayRequestAuthorityV1()).toBeUndefined();
    },
  );

  it.each(["HTTP", "WebSocket"] as const)(
    "binds reloaded %s handlers to their server's registry and context",
    async (transport) => {
      const observed: RuntimeScope[] = [];
      const observe = () => {
        observed.push(getPluginRuntimeGatewayRequestScope());
        return true;
      };
      const registry = () =>
        createGatewayTestRegistry({
          httpRoutes: [createRoute({ handler: observe, handleUpgrade: observe })],
        });
      const startupRegistry = registry();
      let currentRegistry = startupRegistry;
      const context = createDirectChatContext();
      setActivePluginRegistry(registry());
      const options = {
        registry: startupRegistry,
        getRouteRegistry: () => currentRegistry,
        log: createMockLogger(),
        getGatewayRequestContext: () => context,
      };
      const request = createGatewayPluginRequestHandler(options);
      const upgrade = createGatewayPluginUpgradeHandler(options);
      const socket = new PassThrough();
      const dispatch = async () =>
        transport === "HTTP"
          ? (await dispatchPluginRequest(request)).handled
          : await upgrade(
              { url: SECURE_HOOK_PATH } as IncomingMessage,
              socket,
              Buffer.alloc(0),
              undefined,
              trusted,
            );
      try {
        expect(await dispatch()).toBe(true);
        currentRegistry = registry();
        expect(await dispatch()).toBe(true);
        expect(observed).toHaveLength(2);
        expect(observed[0]?.pluginRegistry).toBe(startupRegistry);
        expect(observed[1]?.pluginRegistry).toBe(currentRegistry);
        expect(observed.map((scope) => scope?.context)).toEqual([context, context]);
      } finally {
        socket.destroy();
      }
    },
  );

  it("does not give approval-scoped routes global approval visibility", async (testContext) => {
    const manager = createTestApprovalManager<{ command: string }>(testContext);
    const record = manager.create({ command: "echo ok" }, 60_000, "route-hidden-approval");
    record.requestedByDeviceId = "device-owner";
    record.requestedByConnId = "conn-owner";
    record.requestedByClientId = "client-owner";
    let scope: RuntimeScope;
    let visible: boolean | undefined;
    const response = await invoke(
      {
        handler: () => {
          scope = getPluginRuntimeGatewayRequestScope();
          visible = isApprovalRecordVisibleToClient({ record, client: scope?.client ?? null });
          return true;
        },
      },
      { gatewayAuthSatisfied: true, gatewayRequestOperatorScopes: ["operator.approvals"] },
    );
    expect(response).toMatchObject({ handled: true, res: { statusCode: 200 } });
    expect(scope?.client?.internal?.approvalRuntime).not.toBe(true);
    expect(visible).toBe(false);
  });

  it("scopes privileges per matched route during exact/prefix fallthrough", async () => {
    const scopes: Array<string[] | undefined> = [];
    const response = await invoke([
      createRoute({
        handler: () => {
          scopes.push(getPluginRuntimeGatewayRequestScope()?.client?.connect.scopes);
          return false;
        },
      }),
      createRoute({
        match: "prefix",
        gatewayRuntimeScopeSurface: "trusted-operator",
        handler: () => {
          const current = getPluginRuntimeGatewayRequestScope()?.client?.connect.scopes;
          scopes.push(current);
          requireScope("set-heartbeats", current);
          return true;
        },
      }),
    ]);
    expect(response).toMatchObject({ handled: true, res: { statusCode: 200 } });
    expect(response.log.warn).not.toHaveBeenCalled();
    expect(scopes).toEqual([["operator.write"], CLI_DEFAULT_OPERATOR_SCOPES]);
  });
});

type SessionDispatch = (method: SessionReadMethod, key?: string) => Promise<DispatchResult>;

async function withCookieSessionReader(
  roles: boolean,
  run: (fixture: {
    readerId: string;
    ownerEmail: string;
    dispatch: SessionDispatch;
    dispatchHttp: (
      method: SessionReadMethod,
      key?: string,
    ) => Promise<{ statusCode: number; result: DispatchResult | undefined }>;
    blockCatalog: () => { entered: Promise<void>; release: () => void };
  }) => Promise<void>,
  sourcePolicy = false,
  realHttp = false,
) {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const config: OpenClawConfig = {
      agents: { entries: { main: {} } },
      ...(sourcePolicy
        ? { session: { sharing: { accessPolicy: { default: "creator" as const, groups: [] } } } }
        : {}),
      ...(roles
        ? {
            gateway: {
              roles: {
                default: "blocked",
                definitions: {
                  reader: { agents: "*", scopes: ["operator.read"], sessions: { others: "view" } },
                  blocked: { agents: "*", scopes: ["operator.read"], sessions: { others: "none" } },
                },
              },
            },
          }
        : {}),
    };
    await state.writeConfig(config);
    await withTempConfig({
      cfg: config,
      run: async () => {
        const reader = ensureProfileForEmail("http-reader@example.test");
        const ownerEmail = "http-owner@example.test";
        const owner = ensureProfileForEmail(ownerEmail);
        setUserProfileRole(reader.id, "reader");
        for (const [name, ownerId, visibility, incognito = false] of [
          ["own-draft", reader.id, "draft"],
          ["foreign-draft", owner.id, "draft"],
          ["shared", owner.id, "shared"],
          ["dashboard:incognito-http-reader", owner.id, "shared", true],
        ] as const) {
          await upsertSessionEntryCore(
            { agentId: "main", sessionKey: sessionKey(name) },
            {
              sessionId: name,
              updatedAt: 1,
              visibility,
              ...(incognito ? { incognito: true } : {}),
              createdActor: { type: "human", source: "profile", id: ownerId },
            },
          );
        }
        for (const mode of sourcePolicy
          ? (["creator", "audience", "source", "unrestricted"] as const)
          : []) {
          await upsertSessionEntryCore(
            { agentId: "main", sessionKey: sessionKey(mode + "-draft") },
            {
              sessionId: mode + "-draft",
              updatedAt: 1,
              visibility: "draft",
              access: mode === "audience" ? { mode, profileIds: [reader.id] } : { mode },
              createdActor: { type: "human", source: "profile", id: owner.id },
            },
          );
        }
        for (const name of [
          "foreign-draft",
          ...(sourcePolicy
            ? ["creator-draft", "audience-draft", "source-draft", "unrestricted-draft"]
            : []),
        ]) {
          await appendTranscriptMessage(
            { agentId: "main", sessionKey: sessionKey(name), sessionId: name },
            {
              eventId: "legacy-direct-" + name,
              message: { role: "user", content: "legacy direct transcript", timestamp: Date.now() },
            },
          );
        }
        const context = createDirectChatContext({
          getRuntimeConfig: () => config,
          trackExecution: trackAsyncWork,
        });
        let catalogGate: ReturnType<typeof createDeferred<void>> | undefined;
        let catalogEntered: ReturnType<typeof createDeferred<void>> | undefined;
        const projection = await createSessionRowProjection({
          cfg: config,
          context,
          getModelCatalog: async () => {
            catalogEntered?.resolve();
            await catalogGate?.promise;
            return undefined;
          },
        });
        bindSessionRowProjection(context, () => projection);
        const cookieResponse = makeMockHttpResponse();
        const grant = {
          pluginId: "route",
          path: SECURE_HOOK_PATH,
          match: "exact" as const,
          scopes: ["operator.read" as const],
        };
        setControlUiPluginAuthCookie(cookieResponse.res, [grant], {
          generation: resolveControlUiPluginAuthCookieGeneration("http-generation", config),
          profileId: reader.id,
        });
        const value = cookieResponse.setHeader.mock.calls.at(-1)?.[1]?.[0];
        if (typeof value !== "string") {
          throw new Error("expected signed HTTP plugin cookie");
        }
        const cookie = value.split(";", 1)[0]!;
        const dispatchHttp = createCookieSessionReadDispatch({
          path: SECURE_HOOK_PATH,
          cookie,
          roles,
          sourcePolicy,
          realHttp,
          createHandler: (handler) =>
            setup([createRoute({ gatewayMethodDispatchAllowed: true, handler })], {
              getGatewayRequestContext: () => context,
            }).handler,
          dispatchInProcess: (handler, req, authContext) =>
            dispatchPluginRequest(handler, { req, authContext }),
        });
        const dispatch: SessionDispatch = async (method, key) => {
          const { statusCode, result } = await dispatchHttp(method, key);
          expect(statusCode).toBe(200);
          if (!result) {
            throw new Error("plugin handler did not dispatch the session read");
          }
          return result;
        };
        try {
          await projection.ensureMaterialized();
          await run({
            readerId: reader.id,
            ownerEmail,
            dispatch,
            dispatchHttp,
            blockCatalog: () => {
              catalogGate = createDeferred();
              catalogEntered = createDeferred();
              sessionChanges.emit({ all: true, scope: "catalog" });
              return { entered: catalogEntered.promise, release: () => catalogGate?.resolve() };
            },
          });
        } finally {
          catalogGate?.resolve();
          await projection.ensureMaterialized();
          projection.dispose();
          invalidateOperatorRolePolicy(reader.id);
        }
      },
    });
  });
}

describe("plugin HTTP authenticated session reads", () => {
  it.each([false, true])(
    "keeps signed viewer privacy and shared access (roles=%s)",
    async (roles) => {
      await withCookieSessionReader(
        roles,
        async ({ dispatch }) => {
          expectSessionKeys(await dispatch("sessions.list"), ["own-draft", "shared"]);
          await expectSession(dispatch, "shared", {
            key: sessionKey("shared"),
            sharingRole: "viewer",
          });
          // A known legacy Draft stays directly readable without roles, never discoverable.
          await expectSession(
            dispatch,
            "foreign-draft",
            roles
              ? null
              : {
                  key: sessionKey("foreign-draft"),
                  sharingRole: "viewer",
                },
          );
          expect(
            await dispatch("sessions.describe", "agent:main:dashboard:incognito-http-reader"),
          ).toMatchObject({ ok: false });
        },
        false,
        true,
      );
    },
  );

  it.each([false, true])("keeps explicit ACL Drafts hidden (roles=%s)", async (roles) => {
    await withCookieSessionReader(
      roles,
      async ({ dispatch }) => {
        expectSessionKeys(await dispatch("sessions.list"), ["own-draft", "shared"]);
        for (const mode of ["creator", "audience", "source", "unrestricted"]) {
          await expectSession(dispatch, mode + "-draft", null);
        }
        await expectSession(
          dispatch,
          "foreign-draft",
          roles
            ? null
            : {
                key: sessionKey("foreign-draft"),
                sharingRole: "viewer",
              },
        );
      },
      true,
    );
  });

  it.each(["sessions.get", "sessions.preview", "chat.history"] as const)(
    "keeps legacy direct transcript access without admitting explicit ACLs through %s",
    async (method) => {
      await withCookieSessionReader(
        false,
        async ({ dispatch }) => {
          const allowed = await dispatch(method, sessionKey("foreign-draft"));
          expect(allowed.ok).toBe(true);
          expect(JSON.stringify(allowed.payload)).toContain("legacy direct transcript");
          for (const mode of ["creator", "audience", "source", "unrestricted"]) {
            const denied = await dispatch(method, sessionKey(mode + "-draft"));
            expect(JSON.stringify(denied)).not.toContain("legacy direct transcript");
          }
          expectSessionKeys(await dispatch("sessions.list"), ["own-draft", "shared"]);
        },
        true,
        true,
      );
    },
  );

  it.each(["merge", "revoke"] as const)(
    "keeps admitted dispatch while refreshing %s identity and next-request authority",
    async (change) => {
      await withCookieSessionReader(
        true,
        async ({ readerId, ownerEmail, dispatch, dispatchHttp, blockCatalog }) => {
          if (change === "revoke") {
            expectSessionKeys(await dispatch("sessions.list"), ["own-draft", "shared"]);
          }
          const gate = blockCatalog();
          const pending = dispatchHttp("sessions.list");
          try {
            await gate.entered;
            if (change === "merge") {
              linkEmail(ownerEmail, readerId);
            } else {
              setUserProfileRole(readerId, "blocked");
              invalidateOperatorRolePolicy(readerId);
            }
            gate.release();
            const response = await pending;
            if (change === "merge") {
              expect(response.statusCode).toBe(200);
              expect(response.result).toBeDefined();
              expectSessionKeys(response.result!, ["own-draft", "foreign-draft", "shared"]);
              await expectSession(dispatch, "foreign-draft", { sharingRole: "owner" });
            } else {
              expect(response.statusCode).toBe(200);
              expect(response.result).toMatchObject({ ok: true });
              expectSessionKeys(await dispatch("sessions.list"), ["own-draft"]);
              expect(await dispatch("sessions.describe")).toMatchObject({ ok: false });
            }
          } finally {
            gate.release();
            await pending;
          }
        },
      );
    },
  );
});

function route(params: Partial<PluginHttpRouteRegistration> = {}) {
  return createRoute({ path: "/hook", auth: "plugin", ...params });
}
function setup(
  routes: PluginHttpRouteRegistration[],
  extra: { getGatewayRequestContext?: () => GatewayRequestContext } = {},
) {
  const log = createMockLogger();
  const registry = createGatewayTestRegistry({ httpRoutes: routes });
  const options = { registry, log, getGatewayRequestContext: extra.getGatewayRequestContext };
  const handler = createGatewayPluginRequestHandler(options);
  return { registry, log, handler, upgrade: createGatewayPluginUpgradeHandler(options) };
}
function createMockUpgradeSocket() {
  const chunks: string[] = [];
  const socket = Object.assign(new PassThrough(), { chunks });
  socket.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
  return socket;
}

describe("plugin HTTP routing", () => {
  it("matches current owned registrations after warming, replacement, and removal", async () => {
    const { registry, handler } = setup([]);
    const calls: string[] = [];
    const register = (
      path: string,
      match: "exact" | "prefix",
      label: string,
      replaceExisting = false,
    ) =>
      registerPluginHttpRoute({
        registry,
        path,
        match,
        auth: "plugin",
        pluginId: "route",
        source: "route",
        replaceExisting,
        throwOnFailure: true,
        handler: () => {
          calls.push(label);
          return true;
        },
      });
    const removePrefix = register("/demo", "prefix", "prefix");
    const removeOriginal = register("/DEMO/%2569tem", "exact", "original");
    const routes = registry.httpRoutes;
    const invokeRegistration = async () =>
      (await dispatchPluginRequest(handler, { path: "/demo/%69tem" })).handled;
    expect(await invokeRegistration()).toBe(true);
    const removeReplacement = register("/demo/item", "exact", "replacement", true);
    expect(registry.httpRoutes).toBe(routes);
    expect(await invokeRegistration()).toBe(true);
    removeOriginal();
    expect(await invokeRegistration()).toBe(true);
    removeReplacement();
    expect(await invokeRegistration()).toBe(true);
    removePrefix();
    expect(await invokeRegistration()).toBe(false);
    expect(calls).toEqual(["original", "replacement", "replacement", "prefix"]);
  });

  it.each([
    { auth: { gatewayAuthSatisfied: false }, reason: "gateway auth" },
    { auth: { gatewayAuthSatisfied: true }, reason: "caller scope context" },
  ])(
    "rejects overlapping routes without $reason and redacts bearer queries",
    async ({ auth, reason }) => {
      const exact = vi.fn(() => false);
      const prefix = vi.fn(() => true);
      const { handler, log } = setup([
        route({ path: "/plugin/secure/report", handler: exact }),
        route({ path: "/plugin/secure", match: "prefix", auth: "gateway", handler: prefix }),
      ]);
      const tokenParam = `__openclaw_mms_token_${"a".repeat(24)}`;
      const result = await dispatchPluginRequest(handler, {
        path: `/plugin/secure/report?upstream-token=proxy-secret&${tokenParam}=media-secret`,
        authContext: auth,
      });
      expect(result.handled).toBe(false);
      expect(exact).not.toHaveBeenCalled();
      expect(prefix).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledWith(
        `plugin http route blocked without ${reason} (/plugin/secure/report)`,
      );
      expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain("proxy-secret");
      expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain("media-secret");
    },
  );

  it("aborts an incomplete unframed response when the plugin route throws", async () => {
    const { handler, log } = setup([
      route({
        handler: (_req, res) => {
          res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
          res.write("partial");
          throw new Error("boom");
        },
      }),
    ]);
    await withServer(
      (req, res) => void handler(req, res),
      async (baseUrl) => {
        await expect(
          fetch(`${baseUrl}/hook`, { signal: AbortSignal.timeout(1_000) }).then((res) =>
            res.text(),
          ),
        ).rejects.toMatchObject({ name: "TypeError" });
        expect(log.warn).toHaveBeenCalledWith("plugin http route failed (route): Error: boom");
      },
    );
  });

  it("does not end a response the plugin already destroyed before throwing", async () => {
    const { handler, log } = setup([
      route({
        handler: (_req, res) => {
          Object.defineProperty(res, "headersSent", { value: true, configurable: true });
          res.destroy();
          throw new Error("boom");
        },
      }),
    ]);
    const { handled, res, end } = await dispatchPluginRequest(handler, { path: "/hook" });
    expect(handled).toBe(true);
    expect(res.destroyed).toBe(true);
    expect(end).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith("plugin http route failed (route): Error: boom");
  });
});

describe("plugin HTTP route auth checks", () => {
  const decodeOverflowPublicPath = `/googlechat%${"25".repeat(39)}2fpublic`;
  it("enforces auth for protected, encoded, and overlapping gateway routes", () => {
    const { registry } = setup([
      route({ path: "/googlechat", match: "prefix" }),
      route({ path: "/api/demo", auth: "gateway" }),
      route({ path: "/plugin/secure", match: "prefix", auth: "gateway" }),
      route({ path: "/plugin/secure/report" }),
    ]);
    expect(shouldEnforceGatewayAuthForPluginPath(registry, "/api//demo")).toBe(true);
    expect(shouldEnforceGatewayAuthForPluginPath(registry, "/plugin/secure/report")).toBe(true);
    expect(shouldEnforceGatewayAuthForPluginPath(registry, "/googlechat/public")).toBe(false);
    expect(shouldEnforceGatewayAuthForPluginPath(registry, "/api/channels/status")).toBe(true);
    expect(
      shouldEnforceGatewayAuthForPluginPath(
        registry,
        "/api%2525252fchannels%2525252fnostr%2525252fdefault%2525252fprofile",
      ),
    ).toBe(true);
    expect(shouldEnforceGatewayAuthForPluginPath(registry, decodeOverflowPublicPath)).toBe(true);
    expect(shouldEnforceGatewayAuthForPluginPath(registry, "/not-plugin")).toBe(false);
  });

  it("recognizes only existing, unambiguous plugin-authenticated routes", () => {
    const { registry } = setup([
      route({ path: "/googlechat", match: "prefix" }),
      route({ path: "/plugin/secure", match: "prefix", auth: "gateway" }),
      route({ path: "/plugin/secure/report" }),
    ]);
    expect(isPluginAuthenticatedRoutePath(registry, "/googlechat")).toBe(true);
    expect(isPluginAuthenticatedRoutePath(registry, "/googlechat/events")).toBe(true);
    expect(isPluginAuthenticatedRoutePath(registry, "/missing")).toBe(false);
    expect(isPluginAuthenticatedRoutePath(registry, "/api/channels/status")).toBe(false);
    expect(isPluginAuthenticatedRoutePath(registry, "/plugin/secure/report")).toBe(false);
    expect(isPluginAuthenticatedRoutePath(registry, decodeOverflowPublicPath)).toBe(false);
  });
});

describe("plugin suspension admission", () => {
  const ROUTE_PATH = "/plugin/suspension-proof";
  let rateLimitEpochMs = Date.now();

  function suspensionRoute(params: Partial<PluginHttpRouteRegistration>) {
    return createRoute({ path: ROUTE_PATH, auth: "plugin", ...params });
  }

  function suspensionSetup(
    routes: PluginHttpRouteRegistration[],
    getGatewayRequestContext?: () => GatewayRequestContext,
  ) {
    const { handler: http, upgrade } = setup(routes, { getGatewayRequestContext });
    const req = () => ({ url: ROUTE_PATH, headers: {} }) as IncomingMessage;
    return {
      request: (res: ReturnType<typeof makeMockHttpResponse>["res"], auth = trusted) =>
        http(req(), res, undefined, auth),
      upgrade: (socket: ReturnType<typeof createMockUpgradeSocket>) =>
        upgrade(req(), socket, Buffer.alloc(0)),
    };
  }

  beforeEach(() => {
    rateLimitEpochMs += 60_000;
    vi.spyOn(Date, "now").mockReturnValue(rateLimitEpochMs);
    resetGatewaySuspendCoordinatorForLifecycleRestart();
    resetGatewayWorkAdmission();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetGatewaySuspendCoordinatorForLifecycleRestart();
    resetGatewayWorkAdmission();
  });

  it.each(["HTTP", "upgrade"] as const)(
    "keeps an in-flight %s route visible to suspension",
    async (transport) => {
      const started = createDeferred();
      const finish = createDeferred();
      const run = async () => {
        started.resolve();
        await finish.promise;
        return true;
      };
      const routes = [suspensionRoute({ handler: run, handleUpgrade: run })];
      const socket = createMockUpgradeSocket();
      const pending =
        transport === "HTTP"
          ? suspensionSetup(routes).request(makeMockHttpResponse().res)
          : suspensionSetup(routes).upgrade(socket);
      try {
        await started.promise;
        expect(getActiveGatewayRootWorkCount()).toBe(1);
        expect(
          prepareGatewaySuspend({
            requestId: "plugin-active",
            pauseScheduling: vi.fn(),
            resumeScheduling: vi.fn(),
          }),
        ).toMatchObject({
          status: "busy",
          reason: "active-work",
          activeCount: 1,
          blockers: [expect.objectContaining({ kind: "root-request", count: 1 })],
        });
      } finally {
        finish.resolve();
      }
      await expect(pending).resolves.toBe(true);
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      socket.destroy();
    },
  );

  it("keeps an ordinary sibling from an entitled plugin behind admission", async () => {
    const ordinaryHandler = vi.fn(() => true);
    const { request } = suspensionSetup([
      suspensionRoute({
        auth: "gateway",
        gatewayMethodDispatchAllowed: true,
        handler: ordinaryHandler,
      }),
      suspensionRoute({
        path: `${ROUTE_PATH}/control`,
        auth: "gateway",
        gatewayRuntimeScopeSurface: "trusted-operator",
        gatewayMethodDispatchAllowed: true,
      }),
    ]);
    const suspension = tryBeginGatewaySuspendAdmission(() => {});
    expect(suspension?.commit()).toBe(true);
    const response = makeMockHttpResponse();

    await expect(request(response.res)).resolves.toBe(true);

    expect(ordinaryHandler).not.toHaveBeenCalled();
    expect(response.res.statusCode).toBe(503);
    expect(response.setHeader).toHaveBeenCalledWith("Retry-After", "1");
    expect(JSON.parse(String(response.end.mock.calls[0]?.[0]))).toMatchObject({
      error: { code: "gateway_unavailable" },
    });
    expect(getActiveGatewayRootWorkCount()).toBe(0);
    expect(suspension?.release()).toBe(true);
  });

  it("keeps entitled Gateway suspension dispatch outside the plugin route root", async () => {
    const cron = {
      pauseScheduling: vi.fn(),
      resumeScheduling: vi.fn(),
      getSuspensionBlockerCount: vi.fn(() => 0),
    };
    const context = {
      getRuntimeConfig: () => ({}),
      trackExecution: trackAsyncWork,
      cron,
      logGateway: { warn: vi.fn() },
      terminalSessions: new Map(),
    } as unknown as GatewayRequestContext;
    const invokeSuspension = async (method: string, params: Record<string, unknown>) => {
      let result: Awaited<ReturnType<typeof dispatchGatewayMethod>> | undefined;
      const { request } = suspensionSetup(
        [
          suspensionRoute({
            auth: "gateway",
            gatewayRuntimeScopeSurface: "trusted-operator",
            gatewayMethodDispatchAllowed: true,
            handler: async () => {
              expect(getActiveGatewayRootWorkCount()).toBe(0);
              result = await dispatchGatewayMethod(method, params);
              return true;
            },
          }),
        ],
        () => context,
      );
      expect(
        await request(makeMockHttpResponse().res, {
          ...trusted,
          gatewayRequestOperatorScopes: ["operator.admin"],
        }),
      ).toBe(true);
      expect(result).toBeDefined();
      return result!;
    };

    const prepared = await invokeSuspension("gateway.suspend.prepare", {
      requestId: "admin-http-suspension",
    });
    expect(prepared).toMatchObject({
      ok: true,
      payload: { status: "ready", activeCount: 0, blockers: [] },
    });
    const suspensionId = (prepared.payload as { suspensionId: string }).suspensionId;

    await expect(
      invokeSuspension("gateway.suspend.status", { suspensionId }),
    ).resolves.toMatchObject({
      ok: true,
      payload: { status: "ready" },
    });
    await expect(
      invokeSuspension("gateway.suspend.resume", { suspensionId }),
    ).resolves.toMatchObject({
      ok: true,
      payload: { status: "running", resumed: true },
    });
    expect(cron.pauseScheduling).toHaveBeenCalledOnce();
    expect(cron.resumeScheduling).toHaveBeenCalledOnce();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  it.each([
    ["gateway", "401 Unauthorized"],
    ["plugin", "503 Service Unavailable"],
  ] as const)("claims and rejects %s upgrades with HTTP %s", async (auth, status) => {
    const handleUpgrade = vi.fn(() => true);
    const { upgrade } = suspensionSetup([
      suspensionRoute({ auth, handler: () => false, handleUpgrade }),
    ]);
    const suspension = auth === "plugin" ? tryBeginGatewaySuspendAdmission(() => {}) : undefined;
    if (auth === "plugin") {
      expect(suspension?.commit()).toBe(true);
    }
    const socket = createMockUpgradeSocket();
    const closed = once(socket, "close");
    await expect(upgrade(socket)).resolves.toBe(true);
    await closed;
    expect(handleUpgrade).not.toHaveBeenCalled();
    expect(socket.destroyed).toBe(true);
    expect(socket.chunks.join("")).toContain(`HTTP/1.1 ${status}`);
    if (auth === "plugin") {
      expect(socket.chunks.join("")).toContain("Gateway websocket admission closed");
      expect(getActiveGatewayRootWorkCount()).toBe(0);
      expect(suspension?.release()).toBe(true);
    }
  });

  it("releases upgrade admission after fallthrough and failure", async () => {
    const fallthrough = vi.fn(() => false);
    const handled = vi.fn(() => true);
    const { upgrade: fallthroughHandler } = suspensionSetup([
      suspensionRoute({ handler: () => false, handleUpgrade: fallthrough }),
      suspensionRoute({
        path: "/plugin",
        match: "prefix",
        handler: () => false,
        handleUpgrade: handled,
      }),
    ]);
    const fallthroughSocket = createMockUpgradeSocket();

    await expect(fallthroughHandler(fallthroughSocket)).resolves.toBe(true);
    expect(fallthrough).toHaveBeenCalledOnce();
    expect(handled).toHaveBeenCalledOnce();
    expect(fallthroughSocket.destroyed).toBe(false);
    expect(getActiveGatewayRootWorkCount()).toBe(0);

    const { upgrade: failingHandler } = suspensionSetup([
      suspensionRoute({
        handler: () => false,
        handleUpgrade: () => {
          throw new Error("upgrade failed");
        },
      }),
    ]);
    const failureSocket = createMockUpgradeSocket();
    await expect(failingHandler(failureSocket)).resolves.toBe(true);
    expect(failureSocket.destroyed).toBe(true);
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });
});
