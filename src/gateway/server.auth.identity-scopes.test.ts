import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import {
  createPluginRegistryFixture,
  registerVirtualTestPlugin,
} from "openclaw/plugin-sdk/plugin-test-contracts";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import type { WebSocket } from "ws";
import {
  buildGatewayConnectAuth,
  selectGatewayConnectAuth,
} from "../../packages/gateway-client/src/connect-auth.js";
import type { HelloOk, ResponseFrame } from "../../packages/gateway-protocol/src/schema/frames.js";
import {
  GATEWAY_OWNER_PROFILE_ID,
  type UsersSelfResult,
} from "../../packages/gateway-protocol/src/schema/users.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { getRuntimeConfig } from "../config/config.js";
import type { GatewayAuthConfig, GatewayOperatorRolesConfig } from "../config/types.gateway.js";
import { resolveScheduledRequester } from "../cron/execution-context.js";
import { loadCronJobsStore, resolveCronJobsStorePathAsync } from "../cron/store.js";
import {
  loadOriginDeviceToken,
  storeOriginDeviceToken as seedOriginDeviceToken,
} from "../infra/device-auth-store.js";
import { issueDeviceBootstrapToken } from "../infra/device-bootstrap.js";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
} from "../infra/device-identity.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { deviceAuthTokenForWire } from "../infra/device-pairing-token-utils.js";
import {
  ensureDeviceToken,
  revokeDeviceToken,
  rotateDeviceToken,
} from "../infra/device-pairing-tokens.js";
import {
  getPairedDevice,
  listDevicePairing,
  requestDevicePairing,
} from "../infra/device-pairing.js";
import { saveMediaBuffer } from "../media/store.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  CONTROL_UI_OWNER_BOOTSTRAP_OPERATOR_SCOPES,
  CONTROL_UI_OWNER_BOOTSTRAP_PROFILE,
} from "../shared/device-bootstrap-profile.js";
import { connectUserModelAccount } from "../state/user-model-accounts.js";
import { setCanonicalUserProfileRole } from "../state/user-profile-writes.js";
import {
  linkEmail,
  setDisplayName,
  setUserProfileRole,
} from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withEnvAsync } from "../test-utils/env.js";
import { CONTROL_UI_ROLE_REFRESH_CAP } from "./control-ui-bootstrap-contract.js";
import { gitHubPublicApi } from "./github-public-api.js";
import { createPluginGatewayMethodDescriptor } from "./methods/descriptor.js";
import { admitScheduledRequesterGrant } from "./operator-admission.js";
import { resolveIdentityOperatorScopes } from "./operator-identity-scopes.js";
import { invalidateOperatorRolePolicy } from "./operator-role-policy.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import type { OperatorRunRecoverySnapshot } from "./operator-run-recovery-source.codec.js";
import { restoreGatewayOperatorSource } from "./operator-run-recovery.js";
import type { OperatorScope } from "./operator-scopes.js";
import type { GatewayRequestHandler } from "./server-methods/types.js";
import type { GatewayServer } from "./server-public.js";
import { SharedGatewaySessionGenerationState } from "./server-shared-auth-generation.js";
import {
  connectReq,
  BROWSER_ORIGIN,
  TRUSTED_BROWSER_HEADERS as TRUSTED_PROXY_HEADERS,
  browserProxyAuth,
  configureBrowserAuth,
  CONTROL_UI_CLIENT,
  installGatewayTestHooks,
  NODE_CLIENT,
  openTailscaleWs,
  openWs,
  onceMessage,
  rpcReq,
  testState,
  testTailscaleWhois,
  waitForWsClose,
  withGatewayServer,
} from "./server.auth.test-helpers.js";
import { onGatewayPolicyClientInvalidated } from "./server/ws-policy-close.js";
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";
import type { GatewayWsClient } from "./server/ws-types.js";
import { getTestPluginRegistry, setTestPluginRegistry } from "./test-helpers.plugin-registry.js";

installGatewayTestHooks({ scope: "suite" });

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const NARROW_SCOPES: OperatorScope[] = ["operator.read", "operator.write", "operator.talk"];
const READ_WRITE: OperatorScope[] = ["operator.read", "operator.write"];
const ADMIN_GRANT = { "admin@example.com": ["operator.admin"] } satisfies NonNullable<
  GatewayAuthConfig["identityScopes"]
>;
const UPGRADE_SCOPES = [
  "operator.admin",
  "operator.read",
  "operator.write",
  "operator.approvals",
  "operator.questions",
  "operator.pairing",
];

function deviceIdentityPath(label: string): string {
  return path.join(
    tempDirs.make("openclaw-identity-scopes-"),
    label,
    "client",
    "credentials.sqlite",
  );
}

function proxyAuth(identityScopes?: GatewayAuthConfig["identityScopes"]): GatewayAuthConfig {
  return browserProxyAuth({ identityScopes });
}

async function configureGatewayAuth(
  auth: GatewayAuthConfig,
  roles?: GatewayOperatorRolesConfig,
  tailscale = false,
): Promise<void> {
  await configureBrowserAuth(auth, {
    ...(tailscale ? { tailscale: { mode: "serve" } } : {}),
    ...(roles ? { roles } : {}),
  });
}

function responseAuth(response: Connected): HelloOk["auth"] | undefined {
  return (response.payload as HelloOk | undefined)?.auth;
}

type ConnectOptions = NonNullable<Parameters<typeof connectReq>[1]>;
type Connected = Awaited<ReturnType<typeof connectReq>>;
type IdentityRun<T = void> = (ws: WebSocket, connected: Connected) => Promise<T>;

function identityConnections(port: number, server: GatewayServer) {
  const connectSocket = async (socket: Promise<WebSocket>, options: ConnectOptions) => {
    const ws = await socket;
    const connected = await connectReq(ws, {
      prePairDevice: true,
      client: CONTROL_UI_CLIENT,
      browserOrigin: BROWSER_ORIGIN,
      skipDefaultAuth: true,
      scopes: ["operator.read"],
      deviceIdentityPath: options.deviceIdentityPath ?? deviceIdentityPath("identity-scope"),
      ...options,
    });
    return { ws, connected };
  };
  return {
    server,
    connect: (
      options: ConnectOptions = {},
      headers: Parameters<typeof openWs>[1] = TRUSTED_PROXY_HEADERS,
    ) => connectSocket(openWs(port, headers), options),
    tailscale: (login: string, options: ConnectOptions = {}, headers?: Record<string, string>) =>
      connectSocket(
        openTailscaleWs(tailscaleEndpoint(server), {
          origin: BROWSER_ORIGIN,
          "tailscale-user-login": login,
          ...headers,
        }),
        options,
      ),
  };
}

async function withIdentityServer(
  run: (connections: ReturnType<typeof identityConnections>) => Promise<void>,
) {
  await withGatewayServer(({ port, server }) => run(identityConnections(port, server)));
}

function expectScopes(connected: Connected, scopes: string[]) {
  expect(connected.ok, JSON.stringify(connected.error)).toBe(true);
  expect(responseAuth(connected)?.scopes).toEqual(scopes);
}

async function expectUnchangedPairing(deviceId: string, scopes: string[]) {
  expect((await getPairedDevice(deviceId))?.approvedScopes).toEqual(scopes);
  expect(
    (await listDevicePairing()).pending.filter((entry) => entry.deviceId === deviceId),
  ).toEqual([]);
}

function configureTailscale(
  auth: Partial<GatewayAuthConfig> = {},
  roles?: GatewayOperatorRolesConfig,
) {
  return configureGatewayAuth(
    { mode: "token", token: "secret", allowTailscale: true, ...auth },
    roles,
    true,
  );
}

function tailscaleEndpoint(server: Pick<GatewayServer, "getTailscaleIngressEndpoint">) {
  const endpoint = server.getTailscaleIngressEndpoint();
  if (!endpoint) {
    throw new Error("expected managed Tailscale listener");
  }
  return endpoint;
}

async function verifiedProfile(ws: WebSocket, connected: Connected) {
  expect(connected.ok, JSON.stringify(connected.error)).toBe(true);
  const self = await rpcReq<UsersSelfResult>(ws, "users.self");
  expect(self.ok, JSON.stringify(self.error)).toBe(true);
  return self.payload?.profile.id;
}

async function expectPayload(ws: WebSocket, method: string, payload: unknown, params?: object) {
  const result = await rpcReq(ws, method, params);
  expect(result, JSON.stringify(result.error)).toMatchObject({ ok: true, payload });
}

async function expectWriteDenied(ws: WebSocket, key: string) {
  expect(await rpcReq(ws, "sessions.patch", { key, label: "denied" })).toMatchObject({
    ok: false,
    error: { message: expect.stringContaining("operator.write") },
  });
}

function expectProfile(ws: WebSocket, id: string | undefined) {
  return expectPayload(ws, "users.self", { profile: { id } });
}

function roleCase(
  label: string,
  assignedRole: string | undefined,
  expectedScopes: OperatorScope[],
  deviceScopes: OperatorScope[] = ["operator.read", "operator.write"],
  identityScopes: OperatorScope[] = ["operator.admin"],
) {
  return { label, assignedRole, expectedScopes, deviceScopes, identityScopes };
}

function role(
  scopes: OperatorScope[],
  others: "none" | "view" | "write" = "view",
  agents: "*" | string[] = "*",
) {
  return { sessions: { others }, agents, scopes };
}

const GITHUB_RATE_LIMITED_ERROR = {
  code: "UNAVAILABLE",
  message: expect.stringContaining("GitHub is rate limiting profile verification"),
  retryAfterMs: expect.toSatisfy((ms: number) => ms > 60_000),
};

test.each(["config", "profile"] as const)(
  "renews the current person-timeline claim after committed %s changes",
  async (publication) => {
    const configPublication = publication === "config";
    const roles: GatewayOperatorRolesConfig = {
      default: "member",
      definitions: {
        member: role(["operator.read", "operator.sessions.write"]),
        guest: role(["operator.sessions.write"]),
        staff: role(["operator.admin"], "write"),
        denied: role([], "none"),
      },
    };
    await configureGatewayAuth(proxyAuth(ADMIN_GRANT), roles);
    setUserProfileRole(ensureProfileForEmail("admin@example.com").id, "staff");
    const person = ensureProfileForEmail("member@example.test");
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const completed = createDeferredCore<{ ok: true } | { ok: false; error: unknown }>();
    const effectPath = path.join(tempDirs.make("openclaw-timeline-effect-"), "committed");
    let accepted = false;
    let revoked = false;
    const handler: GatewayRequestHandler = async (options) => {
      let unbind = () => {};
      try {
        if (!options.client) {
          throw new Error("expected the authenticated WebSocket caller and owned effect");
        }
        unbind = onGatewayPolicyClientInvalidated(options.client as GatewayWsClient, () => {
          revoked = true;
        });
        accepted = true;
        entered.resolve();
        await release.promise;
        writeFileSync(effectPath, "committed", { flag: "wx", mode: 0o600 });
        options.respond(true, { completed: true });
        completed.resolve({ ok: true });
      } catch (error) {
        entered.reject(error);
        completed.resolve({ ok: false, error });
        throw error;
      } finally {
        unbind();
      }
    };
    const descriptor = createPluginGatewayMethodDescriptor({
      pluginId: "timeline-proof",
      name: "timeline-proof.accepted",
      handler,
      scope: "operator.sessions.write",
    });
    let restoreStartupPlugins = () => {};
    if (configPublication) {
      const startup = await import("./server-startup-plugins.js");
      const loadStartupPlugins = startup.loadGatewayStartupPluginRuntime;
      const startupSpy = vi
        .spyOn(startup, "loadGatewayStartupPluginRuntime")
        .mockImplementation(async (params) => {
          const loaded = await loadStartupPlugins(params);
          loaded.pluginRegistry.gatewayHandlers["timeline-proof.accepted"] = handler;
          loaded.pluginRegistry.gatewayMethodDescriptors.push(descriptor);
          return {
            ...loaded,
            gatewayMethods: [...loaded.gatewayMethods, "timeline-proof.accepted"],
          };
        });
      restoreStartupPlugins = () => startupSpy.mockRestore();
    } else {
      const registry = createEmptyPluginRegistry();
      registry.gatewayHandlers["timeline-proof.accepted"] = handler;
      registry.gatewayMethodDescriptors.push(descriptor);
      setTestPluginRegistry(registry);
    }
    try {
      await withEnvAsync({ OPENCLAW_TEST_MINIMAL_GATEWAY: configPublication ? "0" : "1" }, () =>
        withIdentityServer(async ({ connect }) => {
          const headers = { ...TRUSTED_PROXY_HEADERS, "x-forwarded-user": "member@example.test" };
          const { ws, connected } = await connect({ scopes: ["operator.sessions.write"] }, headers);
          const admin = configPublication
            ? await connect({ scopes: ["operator.admin"] })
            : undefined;
          expectScopes(connected, ["operator.sessions.write"]);
          expect((connected.payload as HelloOk).features.methods).toContain(
            "timeline-proof.accepted",
          );
          expect(responseAuth(connected)).not.toHaveProperty("profileActivityViewerId");
          const patchRoles = async (next: GatewayOperatorRolesConfig) => {
            if (!admin) {
              throw new Error("expected the managed config publication owner");
            }
            const before = await rpcReq<{ hash: string }>(admin.ws, "config.get");
            expect(before.ok).toBe(true);
            const patched = await rpcReq(admin.ws, "config.patch", {
              baseHash: before.payload?.hash,
              raw: JSON.stringify({ gateway: { roles: next } }),
              replacePaths: ["gateway.roles.definitions.member.scopes"],
            });
            expect(patched.ok, JSON.stringify(patched.error)).toBe(true);
          };
          try {
            setDisplayName(person.id, "Renamed member");
            if (configPublication) {
              await patchRoles({
                ...roles,
                definitions: { ...roles.definitions, unrelated: role([]) },
              });
            }
            await expectProfile(ws, person.id);
            const prematureReply = onceMessage<Pick<ResponseFrame, "type" | "id" | "error">>(
              ws,
              (frame) => frame.type === "res" && frame.id === "accepted-timeline-work",
            ).then((frame) => {
              throw new Error(
                `Timeline work returned before handler admission: ${frame.error?.code ?? "success"}`,
              );
            });
            ws.send(
              JSON.stringify({
                type: "req",
                id: "accepted-timeline-work",
                method: "timeline-proof.accepted",
                params: {},
              }),
            );
            await Promise.race([entered.promise, prematureReply]);
            if (configPublication) {
              await patchRoles({
                ...roles,
                definitions: { ...roles.definitions, member: roles.definitions.guest! },
              });
            } else {
              setUserProfileRole(person.id, "guest");
            }
            expect(await waitForWsClose(ws, 1_000)).toBe(true);
            expect(revoked).toBe(false);
            const replacement = await connect({ scopes: ["operator.sessions.write"] }, headers);
            expectScopes(replacement.connected, ["operator.sessions.write"]);
            expect(responseAuth(replacement.connected)?.profileActivityViewerId).toBe(person.id);
            release.resolve();
            const outcome = await completed.promise;
            expect(outcome).toEqual({ ok: true });
            expect(readFileSync(effectPath, "utf8")).toBe("committed");
          } finally {
            release.resolve();
            if (accepted) {
              await completed.promise;
            }
          }
        }),
      );
    } finally {
      restoreStartupPlugins();
    }
  },
);

function stubGitHubUserLookups(users: Record<string, { id: number; login: string }>) {
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", undefined);
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", path.resolve("extensions"));
  const githubApiOrigin = gitHubPublicApi.GITHUB_API_ORIGIN;
  const realFetch = globalThis.fetch;
  const github = { requests: [] as string[], quotaExhausted: false };
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== githubApiOrigin) {
      return await realFetch(input, init);
    }
    github.requests.push(url.pathname);
    if (github.quotaExhausted) {
      return new Response("{}", {
        status: 403,
        headers: {
          "x-ratelimit-remaining": "0",
          "x-ratelimit-reset": String(Math.ceil(Date.now() / 1_000) + 3_600),
        },
      });
    }
    const user = users[url.pathname.replace(/^\/users\//, "")];
    return user ? Response.json(user) : Response.json({}, { status: 404 });
  });
  onTestFinished(() => fetchSpy.mockRestore());
  return github;
}

function gitHubTailscalePeople(
  { tailscale }: ReturnType<typeof identityConnections>,
  scopes = ["operator.read"],
) {
  return async <T>(login: string, run: IdentityRun<T>) => {
    testTailscaleWhois.value = { login, name: login };
    const { ws, connected } = await tailscale(login, { scopes });
    try {
      return await run(ws, connected);
    } finally {
      ws.close();
    }
  };
}

test("denies missing person access, retires grant or alias authority, and preserves staff", async () => {
  await configureGatewayAuth(proxyAuth(), {
    default: "reader",
    definitions: {
      reader: { accessPolicyPlugin: "person-access", ...role(["operator.read"]) },
      staff: role(["operator.admin"], "write"),
    },
  });
  setUserProfileRole(ensureProfileForEmail("staff@example.com").id, "staff");
  const { config, registry } = createPluginRegistryFixture();
  let grant: AbortController | undefined;
  let policyUnavailable = false;
  registerVirtualTestPlugin({
    registry,
    config,
    id: "person-access",
    name: "Person access",
    register(api) {
      api.registerGatewayAccessPolicy({
        authorize({ profile }) {
          if (policyUnavailable) {
            throw new Error("PRIVATE synthetic policy store unavailable");
          }
          if (profile.assignedRole === "staff") {
            return undefined;
          }
          const current = grant;
          if (!current) {
            return undefined;
          }
          return { signal: current.signal, assertCurrent: () => current.signal.throwIfAborted() };
        },
      });
    },
  });
  setTestPluginRegistry(registry.registry);
  await withIdentityServer(async ({ connect: connectIdentity }) => {
    const connect = (email: string) => {
      return connectIdentity({}, { ...TRUSTED_PROXY_HEADERS, "x-forwarded-user": email });
    };
    const accessPolicies = getTestPluginRegistry().gatewayAccessPolicies;
    const registeredPolicies = [...accessPolicies];
    try {
      grant = new AbortController();
      accessPolicies.length = 0;
      expect((await connect("visitor@example.com")).connected).toMatchObject({
        ok: false,
        error: {
          code: "FORBIDDEN",
          details: { code: "OPERATOR_ACCESS_DENIED", accessCause: "policy-unavailable" },
          retryable: true,
          retryAfterMs: 30_000,
        },
      });
      const staff = await connect("staff@example.com");
      expect(staff.connected.ok).toBe(true);
      accessPolicies.push(...registeredPolicies);
      grant = undefined;
      expect((await connect("visitor@example.com")).connected).toMatchObject({
        ok: false,
        error: {
          code: "FORBIDDEN",
          details: { code: "OPERATOR_ACCESS_DENIED", accessCause: "access-record-inactive" },
          retryable: false,
        },
      });
      grant = new AbortController();
      const guest = await connect("visitor@example.com");
      expect(guest.connected.ok).toBe(true);
      expect((await rpcReq(guest.ws, "status")).ok).toBe(true);
      policyUnavailable = true;
      expect((await connect("visitor@example.com")).connected).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message: "Gateway access policy is unavailable; retry the operation.",
          details: { code: "OPERATOR_ACCESS_UNAVAILABLE" },
          retryable: true,
        },
      });
      expect(grant.signal.aborted).toBe(false);
      expect((await rpcReq(guest.ws, "status")).ok).toBe(true);
      policyUnavailable = false;
      const closedGrant = new Promise<string>((resolve) => {
        guest.ws.once("close", (_code, reason) => resolve(reason.toString()));
      });
      grant.abort(new Error("Grant expired"));
      expect(await waitForWsClose(guest.ws, 1_000)).toBe(true);
      expect(await closedGrant).toContain("[access-cause=grant-revoked]");
      expect((await rpcReq(staff.ws, "status")).ok).toBe(true);
      expect((await connect("visitor@example.com")).connected.ok).toBe(false);

      grant = new AbortController();
      const person = ensureProfileForEmail("visitor@example.com");
      linkEmail("retained@example.com", person.id);
      const replacement = ensureProfileForEmail("replacement@example.com");
      const aliasGuest = await connect("visitor@example.com");
      expect(aliasGuest.connected.ok).toBe(true);
      setDisplayName(person.id, "Updated visitor");
      linkEmail("added@example.com", person.id);
      expect((await rpcReq(aliasGuest.ws, "status")).ok).toBe(true);

      const closed = waitForWsClose(aliasGuest.ws, 1_000);
      linkEmail("visitor@example.com", replacement.id);
      linkEmail("visitor@example.com", person.id);
      expect(await closed).toBe(true);
      expect(grant.signal.aborted).toBe(false);
      expect((await rpcReq(staff.ws, "status")).ok).toBe(true);
      expect((await connect("visitor@example.com")).connected.ok).toBe(true);
    } finally {
      accessPolicies.splice(0, accessPolicies.length, ...registeredPolicies);
    }
  });
});

test.each([
  roleCase("unassigned default guest", undefined, READ_WRITE),
  roleCase("admin-only without identity grants", "admin-only", NARROW_SCOPES, NARROW_SCOPES, []),
  roleCase("read-only from an admin-only identity grant", "read-only", ["operator.read"], []),
  roleCase("empty", "denied", [], NARROW_SCOPES),
])("applies the $label role ceiling after device and identity grants", async (scenario) => {
  await configureGatewayAuth(proxyAuth({ "admin@example.com": scenario.identityScopes }), {
    default: "guest",
    definitions: {
      guest: role(READ_WRITE),
      "admin-only": role(["operator.admin"], "write"),
      "read-only": role(["operator.read"]),
      denied: role([], "none", []),
    },
  });
  const profile = ensureProfileForEmail("admin@example.com");
  if (scenario.assignedRole) {
    setUserProfileRole(profile.id, scenario.assignedRole);
  }

  await withIdentityServer(async ({ connect }) => {
    const identityPath = deviceIdentityPath("identity-role-ceiling");
    const identity = loadOrCreateDeviceIdentity({ path: identityPath });
    const { ws, connected } = await connect({
      scopes: scenario.deviceScopes,
      deviceIdentityPath: identityPath,
    });
    try {
      if (scenario.expectedScopes.length === 0) {
        expect(connected).toMatchObject({
          ok: false,
          error: { code: "FORBIDDEN", details: { code: "OPERATOR_ACCESS_DENIED" } },
        });
        expect(responseAuth(connected)).toBeUndefined();
        expect(await waitForWsClose(ws, 1_000)).toBe(true);
        return;
      }
      expectScopes(connected, scenario.expectedScopes);
      expect(responseAuth(connected)).toMatchObject({
        roleAllowsAdmin: scenario.assignedRole === "admin-only",
      });
      expect((await rpcReq(ws, "status")).ok).toBe(scenario.expectedScopes.length > 0);
      if (scenario.assignedRole === "read-only") {
        await expectWriteDenied(ws, "agent:main:denied");
      }
      const deviceToken = responseAuth(connected)?.deviceToken;
      expect(deviceToken).toMatch(/^person\./);
      const paired = await getPairedDevice(identity.deviceId);
      expect(paired?.tokens?.operator?.person?.profileId).toBe(profile.id);
      expect(paired?.tokens?.operator?.scopes).toEqual(scenario.expectedScopes.toSorted());
      const { ws: replay, connected: reconnected } = await connect({
        prePairDevice: false,
        deviceIdentityPath: identityPath,
        deviceToken,
        scopes: scenario.expectedScopes,
      });
      expect(reconnected.ok, JSON.stringify(reconnected.error)).toBe(true);
      expect(responseAuth(reconnected)?.scopes?.toSorted()).toEqual(
        scenario.expectedScopes.toSorted(),
      );
      await expectProfile(replay, profile.id);
      expect((await rpcReq(replay, "exec.approvals.get", {})).ok).toBe(false);
      expect((await rpcReq(ws, "exec.approvals.get", {})).ok).toBe(false);
      if (!scenario.assignedRole) {
        const upgrade = await rpcReq(ws, "device.scopes.requestUpgrade", {
          scopes: ["operator.read", "operator.write", "operator.admin"],
        });
        expect(upgrade).toMatchObject({
          ok: false,
          error: {
            code: "INVALID_REQUEST",
            message: expect.stringContaining("assigned operator role"),
          },
        });
      }
      if (scenario.assignedRole === "admin-only") {
        const { ws: admin, connected: adminConnected } = await connect({
          scopes: ["operator.admin"],
        });
        expect(adminConnected.ok).toBe(true);
        expect(responseAuth(adminConnected)?.deviceToken).toMatch(/^person\./);
        await expectProfile(admin, profile.id);
        expect((await rpcReq(admin, "exec.approvals.get", {})).ok).toBe(true);
        const registration = await rpcReq<{ requestId: string }>(
          ws,
          "device.scopes.requestUpgrade",
          { scopes: UPGRADE_SCOPES },
        );
        expect(registration.ok).toBe(true);
        const requestId = registration.payload?.requestId;
        expect(requestId).toBeTypeOf("string");
        expect((await rpcReq(admin, "device.pair.approve", { requestId })).ok).toBe(true);
        const result = await rpcReq<{ deviceToken: string }>(ws, "device.scopes.waitUpgrade", {
          requestId,
        });
        expect(result).toMatchObject({
          ok: true,
          payload: { status: "approved", scopes: [...UPGRADE_SCOPES, "operator.talk"].toSorted() },
        });
        expect(result.payload?.deviceToken).toBeTypeOf("string");
        expect((await rpcReq(ws, "exec.approvals.get", {})).ok).toBe(false);
      }
    } finally {
      invalidateOperatorRolePolicy(profile.id);
    }
  });
});

test.each(["trusted-proxy", "tailscale"])("refreshes browser roles via %s", async (method) => {
  const email = "member@example.test";
  const limited: OperatorScope[] = ["operator.read", "operator.sessions.write"];
  const deviceScopes: OperatorScope[] = ["operator.approvals", ...READ_WRITE];
  const roles = {
    default: "contributor",
    definitions: {
      contributor: role(limited),
      maintainer: role(READ_WRITE),
      reviewer: role(deviceScopes),
    },
  } satisfies GatewayOperatorRolesConfig;
  if (method === "tailscale") {
    testTailscaleWhois.value = { login: email, name: "Member" };
    await configureTailscale({}, roles);
  } else {
    await configureGatewayAuth(proxyAuth(), roles);
  }
  const profile = ensureProfileForEmail(email);
  await withIdentityServer(async (server) => {
    const connect = (options: ConnectOptions, headers?: Record<string, string>) =>
      method === "tailscale"
        ? server.tailscale(email, options, headers)
        : server.connect(options, {
            ...TRUSTED_PROXY_HEADERS,
            "x-forwarded-user": email,
            ...headers,
          });
    const identityPath = deviceIdentityPath("role-promotion");
    const { deviceId } = loadOrCreateDeviceIdentity({ path: identityPath });
    const { connected } = await connect({ scopes: deviceScopes, deviceIdentityPath: identityPath });
    expectScopes(connected, limited);
    const replay = {
      prePairDevice: false,
      deviceIdentityPath: identityPath,
      deviceToken: responseAuth(connected)?.deviceToken,
      scopes: limited,
    };
    const automatic = { ...replay, caps: [CONTROL_UI_ROLE_REFRESH_CAP] };
    expectScopes((await connect(automatic)).connected, limited);
    await setCanonicalUserProfileRole(profile.id, "maintainer");
    expectScopes((await connect(replay)).connected, limited);
    const capped = await connect(automatic, { "x-openclaw-scopes": "operator.read" });
    expectScopes(capped.connected, ["operator.read"]);
    const writeCap = { "x-openclaw-scopes": "operator.write" };
    const refresh = await connect(automatic, writeCap);
    expect(refresh.connected).toMatchObject({
      ok: false,
      error: {
        retryable: true,
        details: { code: "AUTH_DEVICE_TOKEN_STALE", approvedScopes: READ_WRITE },
      },
    });
    expect((await getPairedDevice(deviceId))?.tokens?.operator?.scopes).toEqual(limited);
    const renewed = await connect(
      { ...automatic, deviceToken: undefined, scopes: READ_WRITE },
      writeCap,
    );
    expectScopes(renewed.connected, READ_WRITE);
    const renewedToken = responseAuth(renewed.connected)?.deviceToken;
    expect(renewedToken).toBeTruthy();
    const refreshed = {
      ...automatic,
      deviceToken: renewedToken,
      scopes: READ_WRITE,
    };
    expectScopes((await connect(refreshed)).connected, READ_WRITE);
    await setCanonicalUserProfileRole(profile.id, "reviewer");
    expect((await connect(refreshed)).connected).toMatchObject({
      ok: false,
      error: { details: { code: "AUTH_DEVICE_TOKEN_STALE", approvedScopes: deviceScopes } },
    });
    await expectUnchangedPairing(deviceId, deviceScopes);
    const rotated = await rotateDeviceToken({
      deviceId,
      role: "operator",
      scopes: ["operator.read"],
    });
    if (!rotated.ok) {
      throw new Error("Expected a narrowed credential");
    }
    const narrowed = await connect({
      ...automatic,
      deviceToken: deviceAuthTokenForWire(rotated.entry),
      scopes: ["operator.read"],
    });
    expectScopes(narrowed.connected, ["operator.read"]);
  });
});

test("lets the shared-token owner manage accounts across device-token reconnects", async () => {
  await configureGatewayAuth({ mode: "token", token: "secret" });
  const identityPath = deviceIdentityPath("model-account-owner");
  await withIdentityServer(async ({ connect }) => {
    let deviceToken: string | undefined;
    let authProfileId: string | undefined;
    for (const reconnect of [false, true]) {
      const { ws, connected } = await connect(
        {
          skipDefaultAuth: reconnect,
          ...(reconnect ? { deviceToken } : {}),
          prePairDevice: !reconnect,
          scopes: READ_WRITE,
          deviceIdentityPath: identityPath,
        },
        { origin: BROWSER_ORIGIN },
      );
      expect(connected.ok, JSON.stringify(connected.error)).toBe(true);
      await expectProfile(ws, GATEWAY_OWNER_PROFILE_ID);
      if (!reconnect) {
        deviceToken = (connected.payload as HelloOk).auth.deviceToken;
        expect(deviceToken).toBeTypeOf("string");
        authProfileId = connectUserModelAccount({
          ownerProfileId: GATEWAY_OWNER_PROFILE_ID,
          credential: { type: "api_key", provider: "anthropic", key: "synthetic-owner-key" },
          assertCurrent() {},
        }).authProfileId;
      }
      const cleared = await rpcReq(ws, "users.unlinkAuthProfile", {
        profileId: GATEWAY_OWNER_PROFILE_ID,
        provider: "anthropic",
      });
      expect(cleared.ok, JSON.stringify(cleared.error)).toBe(true);
      await expectPayload(ws, "users.listModelAccounts", {
        profileId: GATEWAY_OWNER_PROFILE_ID,
        accounts: [{ authProfileId, provider: "anthropic", selected: false }],
        links: [],
      });
      await expectPayload(
        ws,
        "users.selectModelAccount",
        { links: [{ authProfileId, provider: "anthropic" }] },
        { authProfileId },
      );
      await expectPayload(ws, "users.listModelAccounts", {
        accounts: [expect.objectContaining({ authProfileId, selected: true })],
      });
      ws.close();
      expect(await waitForWsClose(ws, 1_000)).toBe(true);
    }
  });
});

test("does not cap shared-secret clients without a durable profile", async () => {
  await configureGatewayAuth(
    { mode: "token", token: "secret" },
    { default: "guest", definitions: { guest: role(["operator.read"], "none", []) } },
  );

  await withIdentityServer(async ({ connect }) => {
    const identityPath = deviceIdentityPath("identity-role-shared-secret");
    const options = { scopes: READ_WRITE, deviceIdentityPath: identityPath };
    const headers = { origin: BROWSER_ORIGIN };
    const { connected } = await connect(
      { ...options, skipDefaultAuth: false, token: "secret" },
      headers,
    );
    expectScopes(connected, READ_WRITE);
    const deviceToken = responseAuth(connected)?.deviceToken;
    expect(deviceToken).toBeTypeOf("string");
    const { connected: rejected } = await connect(
      { ...options, prePairDevice: false, deviceToken },
      headers,
    );
    expect(rejected).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("verified user identity") },
    });
  });
});

test("adds a case-insensitive trusted-proxy email grant without changing pairing", async () => {
  await configureGatewayAuth(proxyAuth(ADMIN_GRANT));
  const identityPath = deviceIdentityPath("identity-scope-device");
  const identity = loadOrCreateDeviceIdentity({ path: identityPath });
  const configuredWorkspace = tempDirs.make("openclaw-identity-workspace-");
  const outsideWorkspace = tempDirs.make("openclaw-identity-outside-");
  testState.agentConfig = { workspace: configuredWorkspace };

  try {
    await withIdentityServer(async ({ connect }) => {
      const { ws, connected } = await connect(
        { scopes: ["operator.write"], deviceIdentityPath: identityPath },
        { ...TRUSTED_PROXY_HEADERS, "x-forwarded-user": "Admin@Example.com" },
      );
      expectScopes(connected, ["operator.write", "operator.admin"]);
      expect((await rpcReq(ws, "exec.approvals.get", {})).ok).toBe(true);
      const browse = await rpcReq<{ path?: string }>(ws, "fs.listDir", {
        path: outsideWorkspace,
      });
      expect(browse, JSON.stringify(browse.error)).toMatchObject({
        ok: true,
        payload: { path: outsideWorkspace },
      });
    });
  } finally {
    testState.agentConfig = undefined;
  }

  await expectUnchangedPairing(identity.deviceId, ["operator.write"]);
});

test("keeps opaque identity grants case-sensitive", () => {
  expect(resolveIdentityOperatorScopes("peter", { peter: ["operator.admin"] })).toEqual([
    "operator.admin",
  ]);
  expect(resolveIdentityOperatorScopes("peter", { Peter: ["operator.admin"] })).toEqual([]);
});

test.each<[string, OperatorScope[]]>([
  ["peter@passkey", ["operator.read", "operator.admin"]],
  ["other@passkey", ["operator.read"]],
])(
  "matches the verified Tailscale provider identity (%s)",
  async (configuredIdentity, expectedScopes) => {
    await configureTailscale({ identityScopes: { [configuredIdentity]: ["operator.admin"] } });
    testTailscaleWhois.value = { login: "peter@passkey", name: "Peter" };

    await withIdentityServer(async ({ tailscale }) => {
      const { connected } = await tailscale("peter@passkey");
      expectScopes(connected, expectedScopes);
    });
  },
);

test.each<[string, string | undefined, boolean]>([
  ["verified person with cached device auth", undefined, true],
  ["explicit shared-token authority", "secret", false],
])("preserves %s on a second Tailscale connection", async (_authentication, token, usePerson) => {
  await configureTailscale();
  const login = "cached-person@example.com";
  testTailscaleWhois.value = { login, name: "Cached Person" };
  const identityPath = deviceIdentityPath("identity-tailscale-reconnect");
  const identity = loadOrCreateDeviceIdentity({ path: identityPath });

  await withIdentityServer(async ({ server, tailscale }) => {
    const endpoint = tailscaleEndpoint(server);
    const cacheKey = {
      gatewayScope: `ws://${endpoint.host}:${endpoint.port}`,
      deviceId: identity.deviceId,
      role: "operator",
    };
    const options = { scopes: READ_WRITE, deviceIdentityPath: identityPath };
    const { ws: initialWs, connected: initial } = await tailscale(login, options);
    const profileId = await verifiedProfile(initialWs, initial);
    expect(profileId).toBeTypeOf("string");
    expect(profileId).not.toBe(GATEWAY_OWNER_PROFILE_ID);
    const initialAuth = (initial.payload as HelloOk).auth;
    if (!initialAuth.deviceToken) {
      throw new Error("expected a Gateway-issued device token");
    }
    await seedOriginDeviceToken({
      ...cacheKey,
      token: initialAuth.deviceToken,
      scopes: initialAuth.scopes,
    });
    initialWs.close();
    expect(await waitForWsClose(initialWs, 1_000)).toBe(true);

    const cached = await loadOriginDeviceToken(cacheKey);
    if (!cached) {
      throw new Error("expected the first connection's cached device token");
    }
    const auth = buildGatewayConnectAuth(
      selectGatewayConnectAuth({ token, storedToken: cached.token, storedScopes: cached.scopes }),
    );
    const { ws, connected } = await tailscale(login, { ...options, ...auth, prePairDevice: false });
    expect(connected.ok, JSON.stringify(connected.error)).toBe(true);
    await expectProfile(ws, usePerson ? profileId : GATEWAY_OWNER_PROFILE_ID);
    ws.close();
    expect(await waitForWsClose(ws, 1_000)).toBe(true);
  });
});

test.each(["ambient", "stored", "legacy-token"] as const)(
  "retires only the superseded legacy socket during personal cutover (%s)",
  async (authentication) => {
    await configureTailscale();
    const login = "cutover@example.test";
    testTailscaleWhois.value = { login, name: "Cutover Person" };
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const completed = createDeferredCore<boolean>();
    let sourceRevoked = false;
    const handler: GatewayRequestHandler = async ({ client, respond }) => {
      if (!client) {
        throw new Error("missing admitted client");
      }
      const unbind = onGatewayPolicyClientInvalidated(client as GatewayWsClient, () => {
        sourceRevoked = true;
      });
      try {
        entered.resolve();
        await release.promise;
        completed.resolve(!sourceRevoked);
        respond(true, {});
      } finally {
        unbind();
      }
    };
    const registry = createEmptyPluginRegistry();
    registry.gatewayHandlers["cutover-proof.accepted"] = handler;
    registry.gatewayMethodDescriptors.push(
      createPluginGatewayMethodDescriptor({
        pluginId: "cutover-proof",
        name: "cutover-proof.accepted",
        handler,
        scope: "operator.read",
      }),
    );
    setTestPluginRegistry(registry);
    const identityPath = deviceIdentityPath("legacy-cutover");
    const identity = loadOrCreateDeviceIdentity({ path: identityPath });
    const scopes = ["operator.read"];
    const pending = await requestDevicePairing({
      deviceId: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "operator",
      scopes,
      clientId: CONTROL_UI_CLIENT.id,
      clientMode: CONTROL_UI_CLIENT.mode,
    });
    await approveDevicePairing(pending.request.requestId, { callerScopes: ["operator.admin"] });
    const issue = {
      deviceId: identity.deviceId,
      role: "operator",
      scopes,
      issuer: {
        kind: "shared-gateway-auth" as const,
        generation: resolveSharedGatewaySessionGeneration(
          { mode: "token", token: "secret", allowTailscale: true },
          ["127.0.0.1"],
        )!,
      },
    };
    const legacy = await ensureDeviceToken(issue);
    if (!legacy) {
      throw new Error("missing legacy credential");
    }
    await withIdentityServer(async ({ connect, tailscale }) => {
      const options = { deviceIdentityPath: identityPath, prePairDevice: false, scopes };
      const old = await connect(
        { ...options, deviceToken: legacy.token },
        { origin: BROWSER_ORIGIN },
      );
      expectScopes(old.connected, scopes);
      const shared = await connect({ ...options, token: "secret" }, { origin: BROWSER_ORIGIN });
      expect(shared.connected.ok).toBe(true);
      expect((await ensureDeviceToken(issue))?.token).toBe(legacy.token);
      expect((await rpcReq(old.ws, "status")).ok).toBe(true);
      const accepted = rpcReq(old.ws, "cutover-proof.accepted", {}).catch(() => undefined);
      await Promise.race([
        entered.promise,
        accepted.then(() => {
          throw new Error("work ended before admission");
        }),
      ]);
      try {
        const replacementAuth =
          authentication === "ambient"
            ? undefined
            : buildGatewayConnectAuth(
                selectGatewayConnectAuth({
                  ...(authentication === "legacy-token" ? { token: legacy.token } : {}),
                  storedToken: legacy.token,
                  storedScopes: scopes,
                }),
              );
        if (authentication === "legacy-token") {
          expect(replacementAuth?.token).toBe(legacy.token);
        }
        const replacement = await tailscale(login, { ...options, ...replacementAuth });
        expectScopes(replacement.connected, scopes);
        expect(responseAuth(replacement.connected)?.method).toBe("tailscale");
        expect(responseAuth(replacement.connected)?.deviceToken).toMatch(/^person\./);
        const issued = (await getPairedDevice(identity.deviceId))?.tokens?.operator;
        expect(issued?.person?.authPolicy.authMethod).toBe("tailscale");
        expect(issued?.issuer).toBeUndefined();
        const personalToken = responseAuth(replacement.connected)?.deviceToken;
        const replay = await tailscale(login, {
          ...options,
          ...buildGatewayConnectAuth(
            selectGatewayConnectAuth({ storedToken: personalToken, storedScopes: scopes }),
          ),
        });
        expectScopes(replay.connected, scopes);
        expect(responseAuth(replay.connected)?.deviceToken).toBe(personalToken);
        expect(
          (await connect({ ...options, deviceToken: legacy.token }, { origin: BROWSER_ORIGIN }))
            .connected.ok,
        ).toBe(false);
        const closed = await waitForWsClose(old.ws, 1_000);
        if (!closed) {
          expect.soft((await rpcReq(old.ws, "status")).ok).toBe(false);
        }
        expect.soft(closed).toBe(true);
        expect((await rpcReq(replacement.ws, "status")).ok).toBe(true);
        expect((await rpcReq(shared.ws, "status")).ok).toBe(true);
        release.resolve();
        expect(await completed.promise).toBe(true);
        await accepted;
      } finally {
        release.resolve();
      }
    });
  },
);

function recordSavedWork() {
  let recorded: OperatorRunRecoverySnapshot | undefined;
  const handler: GatewayRequestHandler = async ({ client, context, respond }) => {
    const run = await prepareGatewayOperatorRunAuthority({ client, context });
    recorded = run?.authority.recoverySnapshot;
    run?.release();
    respond(true, {});
  };
  const registry = createEmptyPluginRegistry();
  registry.gatewayHandlers["saved-work.start"] = handler;
  registry.gatewayMethodDescriptors.push(
    createPluginGatewayMethodDescriptor({
      pluginId: "saved-work",
      name: "saved-work.start",
      handler,
      scope: "operator.write",
    }),
  );
  setTestPluginRegistry(registry);
  return () => recorded;
}

test("keeps a personal sign-in when the same browser signs in with the shared token", async () => {
  await configureTailscale();
  const login = "two-tabs@example.test";
  testTailscaleWhois.value = { login, name: "Two Tabs" };
  const savedWork = recordSavedWork();
  const identityPath = deviceIdentityPath("shared-beside-personal");
  const { deviceId } = loadOrCreateDeviceIdentity({ path: identityPath });
  const options = { deviceIdentityPath: identityPath, scopes: UPGRADE_SCOPES };
  await withIdentityServer(async ({ tailscale }) => {
    const person = await tailscale(login, options);
    const personalToken = responseAuth(person.connected)?.deviceToken;
    expect(personalToken).toMatch(/^person\./);

    const signInShared = () =>
      tailscale(login, { ...options, prePairDevice: false, token: "secret" });
    const shared = await signInShared();
    await expectProfile(shared.ws, GATEWAY_OWNER_PROFILE_ID);
    expect(responseAuth(shared.connected)).not.toHaveProperty("deviceToken");
    const replay = await tailscale(login, {
      ...options,
      prePairDevice: false,
      deviceToken: personalToken,
    });
    expect(responseAuth(replay.connected)?.deviceToken).toBe(personalToken);
    expect((await rpcReq(person.ws, "status")).ok).toBe(true);

    const saveWork = async (ws: WebSocket) => {
      expect(await rpcReq(ws, "saved-work.start")).toMatchObject({ ok: true });
      const snapshot = expectDefined(savedWork(), "recorded shared-token sign-in");
      return () =>
        restoreGatewayOperatorSource({
          snapshot,
          context: {
            getRuntimeConfig,
            sharedGatewaySessionGenerationState: new SharedGatewaySessionGenerationState({
              current: snapshot.sharedGeneration,
              required: null,
            }),
          },
          assertCurrent() {},
        });
    };
    const admitAutomation = await (async () => {
      const added = await rpcReq<{ id: string }>(shared.ws, "cron.add", {
        name: "Garden check",
        schedule: { kind: "every", everyMs: 3_600_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "Check the garden." },
        delivery: { mode: "none" },
      });
      expect(added, JSON.stringify(added.error)).toMatchObject({ ok: true });
      const { jobs } = await loadCronJobsStore(await resolveCronJobsStorePathAsync());
      const requester = resolveScheduledRequester(
        expectDefined(
          jobs.find((job) => job.id === added.payload?.id),
          "saved automation",
        ),
      );
      if (requester.kind !== "profile") {
        throw new Error("expected the automation to belong to its saver");
      }
      expect(requester.profileId).toBe(GATEWAY_OWNER_PROFILE_ID);
      return () => admitScheduledRequesterGrant(getRuntimeConfig(), "main", requester);
    })();
    const ended = "The sign-in it was started with is no longer valid";
    const browser = { deviceId, role: "operator" };

    const beforeReplacement = await saveWork(shared.ws);
    const replaced = expectDefined(
      await ensureDeviceToken({ ...browser, scopes: UPGRADE_SCOPES }),
      "replaced browser token",
    );
    expect(replaced.person).toBeUndefined();
    expect((await getPairedDevice(deviceId))?.tokens?.operator?.token).toBe(replaced.token);
    const renewed = await tailscale(login, { ...options, prePairDevice: false });
    expect(responseAuth(renewed.connected)?.deviceToken).toMatch(/^person\./);
    await expect(beforeReplacement()).rejects.toThrow(ended);
    const beforeRotation = await saveWork((await signInShared()).ws);
    (await beforeRotation()).release();
    const issuedAt = (await getPairedDevice(deviceId))?.tokens?.operator?.createdAtMs;
    expect(await rotateDeviceToken(browser)).toMatchObject({ ok: true });
    expect((await getPairedDevice(deviceId))?.tokens?.operator?.createdAtMs).toBe(issuedAt);
    await expect(beforeRotation()).rejects.toThrow(ended);

    for (const revokeFirst of [false, true]) {
      const beforeApproval = await saveWork((await signInShared()).ws);
      (await beforeApproval()).release();
      if (revokeFirst) {
        expect(await revokeDeviceToken(browser)).toMatchObject({ ok: true });
        await expect(beforeApproval()).rejects.toThrow(ended);
      }
      const paired = expectDefined(await getPairedDevice(deviceId), "paired browser");
      const pending = await requestDevicePairing({
        ...browser,
        publicKey: paired.publicKey,
        scopes: UPGRADE_SCOPES,
        clientId: CONTROL_UI_CLIENT.id,
        clientMode: CONTROL_UI_CLIENT.mode,
      });
      expect(
        await approveDevicePairing(pending.request.requestId, { callerScopes: ["operator.admin"] }),
      ).toMatchObject({ status: "approved" });
      await expect(beforeApproval()).rejects.toThrow(ended);
    }

    const beforeRevoke = await saveWork((await signInShared()).ws);
    (await beforeRevoke()).release();
    expect(await revokeDeviceToken(browser)).toMatchObject({ ok: true });
    expect(await ensureDeviceToken({ ...browser, scopes: UPGRADE_SCOPES })).toBeTruthy();
    await expect(beforeRevoke()).rejects.toThrow(ended);
    expect(await rotateDeviceToken(browser)).toMatchObject({ ok: true });
    await expect(beforeRevoke()).rejects.toThrow(ended);
    expect((await admitAutomation())?.grant.owner).toBe(true);
  });
});

test("saves an automation from a browser paired with a one-time link over Tailscale", async () => {
  await configureTailscale();
  const login = "linked@example.test";
  testTailscaleWhois.value = { login, name: "Linked Person" };
  const identityPath = deviceIdentityPath("tailscale-link");
  const { deviceId } = loadOrCreateDeviceIdentity({ path: identityPath });
  const issued = await issueDeviceBootstrapToken({ profile: CONTROL_UI_OWNER_BOOTSTRAP_PROFILE });
  const options = {
    deviceIdentityPath: identityPath,
    prePairDevice: false,
    scopes: [...CONTROL_UI_OWNER_BOOTSTRAP_OPERATOR_SCOPES],
  };
  await withIdentityServer(async ({ tailscale }) => {
    const { connected } = await tailscale(login, { ...options, bootstrapToken: issued.token });
    expectScopes(connected, options.scopes);
    const { ws, connected: returning } = await tailscale(login, {
      ...options,
      deviceToken: responseAuth(connected)?.deviceToken,
    });
    expectScopes(returning, options.scopes);
    const added = await rpcReq<{ id: string }>(ws, "cron.add", {
      name: "Garden check",
      schedule: { kind: "every", everyMs: 3_600_000 },
      sessionTarget: "isolated",
      wakeMode: "now",
      payload: { kind: "agentTurn", message: "Check the garden." },
      delivery: { mode: "none" },
    });
    expect(added).toMatchObject({ ok: true });
    const { jobs } = await loadCronJobsStore(await resolveCronJobsStorePathAsync());
    const saved = jobs.find((job) => job.id === added.payload?.id);
    expect(saved?.ownerProfileId).toEqual(expect.any(String));
    expect(JSON.stringify(saved)).not.toContain(login);
    expect(JSON.stringify(saved)).not.toContain(deviceId);
  });
});

test.each([
  { method: "trusted-proxy", approved: READ_WRITE, asked: READ_WRITE, keepsAdmin: false },
  { method: "tailscale", approved: READ_WRITE, asked: READ_WRITE, keepsAdmin: false },
  { method: "trusted-proxy", approved: UPGRADE_SCOPES, asked: READ_WRITE, keepsAdmin: false },
  { method: "trusted-proxy", approved: UPGRADE_SCOPES, asked: UPGRADE_SCOPES, keepsAdmin: true },
])(
  "limits a queued request but not an automation after a $method admin entry is removed (device $approved, asked $asked)",
  async ({ method, approved, asked, keepsAdmin }) => {
    const savedWork = recordSavedWork();
    const email = "saved-admin@example.test";
    const identityScopes = { [email]: ["operator.admin" as const] };
    if (method === "tailscale") {
      testTailscaleWhois.value = { login: email, name: "Saved Admin" };
      await configureTailscale({ identityScopes });
    } else {
      await configureGatewayAuth(proxyAuth(identityScopes));
    }
    await withIdentityServer(async ({ connect, tailscale }) => {
      const identityPath = deviceIdentityPath("saved-admin");
      const signIn = (scopes: string[], prePairDevice: boolean) => {
        const options = { scopes, prePairDevice, deviceIdentityPath: identityPath };
        return method === "tailscale"
          ? tailscale(email, options)
          : connect(options, { ...TRUSTED_PROXY_HEADERS, "x-forwarded-user": email });
      };
      expect((await signIn(approved, true)).connected.ok).toBe(true);
      const { ws, connected } = await signIn(asked, false);
      expect(responseAuth(connected)?.scopes).toContain("operator.admin");
      expect(await rpcReq(ws, "saved-work.start")).toMatchObject({ ok: true });
      const snapshot = expectDefined(savedWork(), "queued request sign-in");
      const added = await rpcReq<{ id: string }>(ws, "cron.add", {
        name: "Garden check",
        schedule: { kind: "every", everyMs: 3_600_000 },
        sessionTarget: "isolated",
        wakeMode: "now",
        payload: { kind: "agentTurn", message: "Check the garden." },
        delivery: { mode: "none" },
      });
      expect(added, JSON.stringify(added.error)).toMatchObject({ ok: true });
      const { jobs } = await loadCronJobsStore(await resolveCronJobsStorePathAsync());
      const requester = resolveScheduledRequester(
        expectDefined(
          jobs.find((job) => job.id === added.payload?.id),
          "saved automation",
        ),
      );
      if (requester.kind !== "profile") {
        throw new Error("expected the automation to belong to its saver");
      }
      const admit = async (scopes: Record<string, OperatorScope[]> | undefined) => {
        const config = structuredClone(getRuntimeConfig());
        config.gateway!.auth!.identityScopes = scopes;
        const queued = await restoreGatewayOperatorSource({
          snapshot,
          context: { getRuntimeConfig: () => config },
          assertCurrent() {},
        });
        queued.release();
        const automation = await admitScheduledRequesterGrant(config, "main", requester);
        return { queued: queued.authority.grant.owner, automation: automation?.grant.owner };
      };
      expect(await admit(identityScopes)).toEqual({ queued: true, automation: true });
      const later: Array<Record<string, OperatorScope[]> | undefined> = [
        { [email]: READ_WRITE },
        { "other@example.test": READ_WRITE },
        undefined,
      ];
      for (const scopes of later) {
        expect(await admit(scopes)).toEqual({ queued: keepsAdmin, automation: true });
      }
    });
  },
);

test("keeps Serve backgrounds scoped to the verified profile", async () => {
  const login = "background@example.com";
  testTailscaleWhois.value = { login, name: "Background reader" };
  await configureTailscale();
  await withIdentityServer(async ({ server, tailscale }) => {
    const { host, port } = tailscaleEndpoint(server);
    const headers = {
      origin: BROWSER_ORIGIN,
      "x-forwarded-for": "100.64.0.1",
      "x-forwarded-proto": "https",
      "x-forwarded-host": "gateway.tailnet.ts.net",
      "tailscale-user-login": login,
    };
    const imageBase64 = readFileSync(
      new URL("../../test/fixtures/media/roof-camera-sky.jpg", import.meta.url),
      "base64",
    );
    for (const token of ["secret", undefined]) {
      const { ws, connected } = await tailscale(login, {
        client: { id: "openclaw-macos", mode: "ui", platform: "macOS", version: "1.0.0" },
        scopes: READ_WRITE,
        token,
      });
      const deviceToken = responseAuth(connected)?.deviceToken;
      const upload = await rpcReq<{ asset: { assetId: string } }>(ws, "users.background.upload", {
        expectedAssetId: null,
        expectedPreference: null,
        imageBase64,
      });
      if (!deviceToken || !upload.payload?.asset) {
        throw new Error("Expected a paired device and a saved background");
      }
      const url = `http://${host}:${port}/__openclaw__/users/background/${upload.payload.asset.assetId}`;
      const read = () =>
        fetch(url, { headers: { ...headers, authorization: `Bearer ${deviceToken}` } });
      expect((await read()).status).toBe(200);
      if (!token) {
        expect((await fetch(url, { headers })).status).toBe(200);

        const other = "other@example.com";
        testTailscaleWhois.value = { login: other, name: "Other reader" };
        expect((await read()).status).toBe(404);
        const admin = await tailscale(other, { prePairDevice: false, scopes: ["operator.admin"] });
        expectScopes(admin.connected, ["operator.admin"]);
        const foreign = await fetch(url, {
          headers: { ...headers, "tailscale-user-login": other },
        });
        expect(foreign.status).toBe(404);
      }
    }
  });
});

test("keeps a native device-token reconnect within its device and identity grants", async () => {
  const login = "native-person@example.com";
  testTailscaleWhois.value = { login, name: "Native Person" };
  const options = {
    client: {
      id: "openclaw-ios",
      version: "2026.11.120",
      platform: "iOS 27.2.0",
      mode: "ui",
      deviceFamily: "iPhone",
    },
    skipDefaultAuth: true,
    scopes: ["operator.read"],
    deviceIdentityPath: deviceIdentityPath("identity-tailscale-native"),
  } satisfies ConnectOptions;
  const connectNative = async (server: GatewayServer, extra: ConnectOptions) => {
    const ws = await openTailscaleWs(tailscaleEndpoint(server), { "tailscale-user-login": login });
    return { ws, connected: await connectReq(ws, { ...options, ...extra }) };
  };

  await configureTailscale();
  let deviceToken: string | undefined;
  let profileId: string | undefined;
  const photo = readFileSync(
    new URL("../../test/fixtures/media/roof-camera-sky.jpg", import.meta.url),
  );
  const sent = await saveMediaBuffer(photo, "image/jpeg");
  const media = `/assistant-media?source=${encodeURIComponent(`media://inbound/${sent.id}`)}`;
  const thumbnail = `${media}&variant=thumbnail&width=480`;
  const nativeRead = (
    server: GatewayServer,
    route: string,
    headerLogin = login,
    extra: Record<string, string> = {},
  ) => {
    const { host, port } = tailscaleEndpoint(server);
    return fetch(`http://${host}:${port}/__openclaw__${route}`, {
      headers: {
        authorization: `Bearer ${deviceToken}`,
        "x-forwarded-for": "100.64.0.1",
        "x-forwarded-proto": "https",
        "x-forwarded-host": "gateway.tailnet.ts.net",
        "tailscale-user-login": headerLogin,
        ...extra,
      },
    });
  };
  await withIdentityServer(async ({ server }) => {
    const { ws, connected } = await connectNative(server, { prePairDevice: true });
    profileId = await verifiedProfile(ws, connected);
    deviceToken = responseAuth(connected)?.deviceToken;

    const independent = await nativeRead(server, `${media}&meta=1`);
    expect(independent.status).toBe(200);
    const independentMeta = (await independent.json()) as { mediaTicket?: string };
    expect(independentMeta.mediaTicket).toEqual(expect.any(String));

    testTailscaleWhois.value = null;
    expect((await nativeRead(server, thumbnail)).status).toBe(200);
    testTailscaleWhois.value = { login, name: "Native Person" };
  });
  if (!deviceToken) {
    throw new Error("expected a Gateway-issued device token");
  }
  const identity = loadOrCreateDeviceIdentity({ path: options.deviceIdentityPath });
  const paired = await getPairedDevice(identity.deviceId);
  expect(paired?.tokens?.operator).toMatchObject({ token: deviceToken, scopes: ["operator.read"] });
  expect(paired?.tokens?.operator?.person).toBeUndefined();

  await configureTailscale(
    { identityScopes: { [login]: ["operator.admin"] } },
    { default: "member", definitions: { member: role(["operator.admin"]) } },
  );
  await withIdentityServer(async ({ server }) => {
    const { ws, connected } = await connectNative(server, { token: deviceToken });
    expect(await verifiedProfile(ws, connected)).toBe(profileId);
    expect(responseAuth(connected)?.scopes).toContain("operator.admin");
    expect((await rpcReq(ws, "exec.approvals.get", {})).ok).toBe(true);

    const upload = await rpcReq<{ asset: { assetId: string } }>(ws, "users.background.upload", {
      expectedAssetId: null,
      expectedPreference: null,
      imageBase64: photo.toString("base64"),
    });
    const assetId = expectDefined(upload.payload?.asset.assetId, "saved background");
    const read = (route: string, headerLogin = login, extra: Record<string, string> = {}) =>
      nativeRead(server, route, headerLogin, extra);
    const background = `/users/background/${assetId}`;
    expect((await read(background)).status).toBe(200);
    const image = await read(thumbnail);
    expect(image.status).toBe(200);
    expect(image.headers.get("content-type")).toMatch(/^image\//);
    const meta = await read(`${media}&meta=1`);
    expect(meta.status).toBe(200);
    const metadata = (await meta.json()) as { available?: boolean; mediaTicket?: string };
    expect(metadata.available).toBe(true);
    expect(metadata.mediaTicket).toBeUndefined();
    const browserHeaders: Record<string, string>[] = [
      { origin: "https://untrusted.example.test" },
      { "sec-fetch-site": "cross-site" },
      { origin: BROWSER_ORIGIN, "sec-fetch-site": "cross-site" },
    ];
    for (const browser of browserHeaders) {
      expect((await read(background, login, browser)).status).toBe(401);
    }

    testTailscaleWhois.value = { login: "other@example.com", name: "Other" };
    expect((await read(background, "other@example.com")).status).toBe(401);
    testTailscaleWhois.value = { login, name: "Native Person" };

    let releaseWhois = () => {};
    testTailscaleWhois.gate = new Promise<void>((resolve) => {
      releaseWhois = resolve;
    });
    const lookups = testTailscaleWhois.calls.length;
    const racing = read(background);
    await vi.waitFor(() => expect(testTailscaleWhois.calls.length).toBeGreaterThan(lookups));
    ws.close();
    expect(await waitForWsClose(ws, 1_000)).toBe(true);
    testTailscaleWhois.gate = undefined;
    const otherPeer = { "x-forwarded-for": "100.64.0.2" };
    await vi.waitFor(async () =>
      expect((await read(background, login, otherPeer)).status).toBe(401),
    );
    releaseWhois();
    expect((await racing).status).toBe(401);
    expect((await read(media)).status).toBe(401);
  });
  await expectUnchangedPairing(identity.deviceId, ["operator.read"]);
});

test("keeps a verified GitHub person signed in while anonymous GitHub quota is exhausted", async () => {
  await configureTailscale();
  const github = stubGitHubUserLookups({ ada: { id: 583231, login: "ada" } });

  await withIdentityServer(async (connections) => {
    const withPerson = gitHubTailscalePeople(connections);
    const profileId = await withPerson("ada@github", verifiedProfile);

    github.quotaExhausted = true;
    await withPerson("ada@github", async (ws, connected) => {
      expect(connected.ok, JSON.stringify(connected.error)).toBe(true);
      await expectProfile(ws, profileId);
      expect((await rpcReq(ws, "sessions.list")).ok).toBe(true);
    });
    await withPerson("eve@github", async (ws, connected) => {
      expect(connected).toMatchObject({ ok: false, error: GITHUB_RATE_LIMITED_ERROR });
      expect(await waitForWsClose(ws, 1_000)).toBe(true);
    });
  });
  expect(github.requests).toEqual(["/users/ada", "/users/ada"]);
});

test("refuses a reassigned GitHub login's former profile and role while GitHub is rate limiting", async () => {
  await configureTailscale(
    {},
    {
      default: "guest",
      definitions: { guest: role(["operator.read"], "none", []), staff: role(READ_WRITE, "write") },
    },
  );
  const users: Record<string, { id: number; login: string }> = {
    ada: { id: 583231, login: "ada" },
    grace: { id: 1001, login: "grace" },
  };
  const github = stubGitHubUserLookups(users);
  const staffProfileIds: string[] = [];

  await withIdentityServer(async (connections) => {
    const withPerson = gitHubTailscalePeople(connections, READ_WRITE);
    const profileOf = async (login: string) => {
      const profileId = await withPerson(login, verifiedProfile);
      if (!profileId) {
        throw new Error(`expected a verified profile for ${login}`);
      }
      return profileId;
    };
    try {
      const ada = await profileOf("ada@github");
      const grace = await profileOf("grace@github");
      for (const profileId of [ada, grace]) {
        setUserProfileRole(profileId, "staff");
        staffProfileIds.push(profileId);
      }

      users["ada-lovelace"] = { id: 583231, login: "ada-lovelace" };
      expect(await profileOf("ada-lovelace@github")).toBe(ada);
      users.grace = { id: 2002, login: "grace" };
      const graceSuccessor = await profileOf("grace@github");
      expect(graceSuccessor).not.toBe(grace);

      github.quotaExhausted = true;
      await withPerson("ada-lovelace@github", async (ws, connected) => {
        expect(responseAuth(connected)?.scopes).toEqual(READ_WRITE);
        await expectProfile(ws, ada);
      });
      await withPerson("ada@github", async (ws, connected) => {
        expect(connected).toMatchObject({ ok: false, error: GITHUB_RATE_LIMITED_ERROR });
        expect(await waitForWsClose(ws, 1_000)).toBe(true);
      });
      await withPerson("grace@github", async (ws, connected) => {
        expect(responseAuth(connected)?.scopes).toEqual(["operator.read"]);
        await expectProfile(ws, graceSuccessor);
        await expectWriteDenied(ws, "agent:main:x");
      });
    } finally {
      staffProfileIds.forEach((profileId) => invalidateOperatorRolePolicy(profileId));
    }
  });
  expect(github.requests).toEqual([
    "/users/ada",
    "/users/grace",
    "/users/ada-lovelace",
    "/users/grace",
    "/users/ada-lovelace",
  ]);
});

test("caps a broader reconnect before device scope-upgrade comparison", async () => {
  await configureGatewayAuth(proxyAuth(ADMIN_GRANT));
  const identityPath = deviceIdentityPath("identity-scope-reconnect-cap");
  const identity = loadOrCreateDeviceIdentity({ path: identityPath });

  await withIdentityServer(async ({ connect }) => {
    const { ws: initialWs, connected: initial } = await connect({
      deviceIdentityPath: identityPath,
    });
    expect(initial.ok).toBe(true);
    initialWs.close();

    const { connected: reconnect } = await connect(
      { prePairDevice: false, scopes: READ_WRITE, deviceIdentityPath: identityPath },
      { ...TRUSTED_PROXY_HEADERS, "x-openclaw-scopes": "operator.read" },
    );
    expectScopes(reconnect, ["operator.read"]);
  });

  await expectUnchangedPairing(identity.deviceId, ["operator.read"]);
});

test("keeps equivalent identity grants within both proxy scope ceilings", async () => {
  await configureGatewayAuth(
    proxyAuth({
      "explicit@example.com": READ_WRITE,
      "implied@example.com": ["operator.write"],
      "admin@example.com": ["operator.admin"],
      "read-only@example.com": ["operator.read"],
      "pairing-only@example.com": ["operator.pairing"],
    }),
  );
  const cases: Array<[string, string, OperatorScope[]]> = [
    ["explicit@example.com", "operator.read", ["operator.read"]],
    ["implied@example.com", "operator.read", ["operator.read"]],
    ["admin@example.com", "operator.read", ["operator.read"]],
    ["read-only@example.com", "operator.write", ["operator.read"]],
    ["pairing-only@example.com", "operator.read", []],
    ["implied@example.com", "", []],
  ];
  await withIdentityServer(async ({ connect }) => {
    for (const [identity, cap, expected] of cases) {
      const { ws, connected } = await connect(
        { device: null },
        { ...TRUSTED_PROXY_HEADERS, "x-forwarded-user": identity, "x-openclaw-scopes": cap },
      );
      expectScopes(connected, expected);
      expect((await rpcReq(ws, "sessions.list", {})).ok).toBe(expected.length > 0);
      await expectWriteDenied(ws, "agent:main:scope-cap");
      ws.close();
    }
  });
});

test.each<[string, GatewayAuthConfig, ConnectOptions, string[]]>([
  ["clears device-less scopes", proxyAuth(ADMIN_GRANT), { device: null }, ["operator.admin"]],
  [
    "ignores unauthenticated headers",
    { mode: "none", identityScopes: ADMIN_GRANT },
    {},
    ["operator.read"],
  ],
  [
    "withholds node scopes",
    proxyAuth(ADMIN_GRANT),
    { role: "node", scopes: [], client: NODE_CLIENT, browserOrigin: undefined },
    [],
  ],
])("%s", async (_label, auth, options, scopes) => {
  await configureGatewayAuth(auth);
  await withIdentityServer(async ({ connect }) => {
    const { connected } = await connect(options);
    expectScopes(connected, scopes);
  });
});

test("keeps Tailscale identity scopes without a named-role cap when only definitions exist", async () => {
  const login = "peter@example.test";
  testTailscaleWhois.value = { login, name: "Peter" };
  await configureTailscale(
    { identityScopes: { [login]: ["operator.write"] } },
    {
      definitions: { guest: role([], "none", []) },
    },
  );
  await withIdentityServer(async ({ tailscale }) => {
    const { connected } = await tailscale(login, { scopes: ["operator.read"] });
    expectScopes(connected, READ_WRITE);
    expect(responseAuth(connected)?.sessionCap).toBeUndefined();
    expect(responseAuth(connected)?.deviceToken).toBeTruthy();
  });
});
