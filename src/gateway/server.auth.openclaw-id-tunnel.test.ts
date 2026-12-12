import { randomUUID } from "node:crypto";
// End-to-end mapping of admitted OpenClaw ID tunnel devices onto Gateway auth
// (OCF-225), against a token-mode Gateway. Relayed requests are marked the way
// the private ingress listener marks them; a test-only header selects the peer.
import { EventEmitter } from "node:events";
import http, { type IncomingMessage } from "node:http";
import { expectDefined } from "@openclaw/normalization-core";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { WebSocket } from "ws";
import { writeConfigFile } from "../config/config.js";
import { issueDeviceBootstrapToken } from "../infra/device-bootstrap.js";
import {
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
} from "../infra/device-identity.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { deviceAuthTokenForWire } from "../infra/device-pairing-token-utils.js";
import {
  revokeDeviceToken,
  rotateDeviceToken,
  verifyDeviceToken,
} from "../infra/device-pairing-tokens.js";
import {
  getPairedDevice,
  listDevicePairing,
  rejectDevicePairing,
  removePairedDevice,
  requestDevicePairing,
} from "../infra/device-pairing.js";
import { createDeferredCore } from "../shared/deferred.js";
import { CONTROL_UI_OWNER_BOOTSTRAP_PROFILE } from "../shared/device-bootstrap-profile.js";
import {
  ensureCanonicalUserProfileForOpenClawIdIdentity,
  linkCanonicalOpenClawIdUserProfile,
  unlinkCanonicalOpenClawIdUserProfile,
} from "../state/user-profile-openclaw-id.js";
import * as profileWrites from "../state/user-profile-writes.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { markGatewayIngressTransport } from "./ingress-attribution.js";
import {
  checkDeviceTokenPeer,
  setDeviceTokenBindingOwner,
} from "./openclaw-id/device-token-binding.js";
import { MEMBER_ROLE_PRESETS as PRESETS } from "./openclaw-id/member-role-presets.test-support.js";
import { setOpenClawIdOwnerAccountResolver } from "./openclaw-id/owner-account.js";
import {
  setOpenClawIdTunnelPrincipalResolver,
  setOpenClawIdMemberAccountLookup,
  setOpenClawIdTunnelPrincipalLookup,
  type OpenClawIdTunnelPrincipal,
} from "./openclaw-id/tunnel-principal.js";
import { invalidateOperatorRolePolicy } from "./operator-role-policy.js";
import { useAuthIdentityFixture } from "./server.auth.identity-fixture.test-support.js";
import {
  BROWSER_ORIGIN,
  CONTROL_UI_CLIENT,
  openWs,
  waitForWsClose,
} from "./server.auth.test-helpers.js";
import * as deviceTokenPreparation from "./server/ws-connection/connect-device-tokens.js";
import {
  connectReq,
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  rpcReq,
  testState,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

// Records SSH verification probes instead of running them; a tunnel address names no host.
const sshProbe = vi.hoisted(() => vi.fn(async () => ({ status: "timeout" as const })));
vi.mock("./node-pairing-ssh-verify.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./node-pairing-ssh-verify.runtime.js")>()),
  runNodeIdentityProbe: sshProbe,
}));

const makeIdentityPath = useAuthIdentityFixture();
const TOKEN = "tunnel-suite-secret";
const TEST_PEER_HEADER = "x-test-openclaw-id-peer";
const OWNER_KEY = `iroh:${"0a".repeat(32)}`;
const OPERATOR_KEY = `iroh:${"0b".repeat(32)}`;
const VIEWER_KEY = `iroh:${"0c".repeat(32)}`;
const GUEST_KEY = `iroh:${"0e".repeat(32)}`;
const REMOVED_KEY = `iroh:${"0d".repeat(32)}`;
const CONTROL_UI_SCOPES = [
  "operator.admin",
  "operator.read",
  "operator.write",
  "operator.approvals",
  "operator.pairing",
  "operator.questions",
];

const PRINCIPALS: Record<string, OpenClawIdTunnelPrincipal> = {
  [OWNER_KEY]: { kind: "owner", peerKey: OWNER_KEY },
  [OPERATOR_KEY]: { kind: "member", peerKey: OPERATOR_KEY, accountId: "acct_op", role: "operator" },
  [VIEWER_KEY]: { kind: "member", peerKey: VIEWER_KEY, accountId: "acct_view", role: "viewer" },
  [GUEST_KEY]: {
    kind: "member",
    peerKey: GUEST_KEY,
    accountId: "acct_guest",
    role: "unconfigured-role",
  },
};

let started: Awaited<ReturnType<typeof createGatewaySuiteHarness>> | undefined;
let failNextBindingWrite = false;

// Stands in for the ingress listener: marks the request relayed from the peer
// named by the test header before the Gateway's listener sees it.
function markTunnelRequests(this: http.Server, event: string | symbol, ...args: unknown[]) {
  if (event === "upgrade" || event === "request") {
    const req = args[0] as IncomingMessage;
    const peerKey = req.headers?.[TEST_PEER_HEADER];
    if (typeof peerKey === "string") {
      delete req.headers[TEST_PEER_HEADER];
      markGatewayIngressTransport(req, {
        kind: "openclaw-id-tunnel",
        peerKey,
        clientIp: "fd7a:115c:a1e0::1",
      });
    }
  }
  return EventEmitter.prototype.emit.call(this, event, ...args);
}

beforeAll(async () => {
  vi.spyOn(http.Server.prototype, "emit").mockImplementation(markTunnelRequests);
  testState.gatewayAuth = undefined;
  await writeConfigFile({
    gateway: {
      auth: { mode: "token", token: TOKEN },
      controlUi: { allowedOrigins: [BROWSER_ORIGIN] },
      roles: { definitions: PRESETS },
      openclawId: { enabled: true },
    },
  });
  started = await createGatewaySuiteHarness();
  setOpenClawIdTunnelPrincipalResolver(async (peerKey) => PRINCIPALS[peerKey]);
  setOpenClawIdTunnelPrincipalLookup((peerKey) => PRINCIPALS[peerKey]);
  setOpenClawIdMemberAccountLookup((id) =>
    Object.values(PRINCIPALS).some(
      (principal) => principal.kind === "member" && principal.accountId === id,
    ),
  );
  // The service publishes its binding writer before the tunnel admits a device.
  const bindings = new Map<string, string>();
  setDeviceTokenBindingOwner({
    lookup: (deviceId, role) => bindings.get(`${deviceId}:${role}`),
    record: async (deviceId, role, peerKey) => {
      if (failNextBindingWrite) {
        failNextBindingWrite = false;
        throw new Error("Synthetic binding write failed");
      }
      bindings.set(`${deviceId}:${role}`, peerKey);
    },
    forget: async (tokens) => {
      for (const token of tokens) {
        bindings.delete(`${token.deviceId}:${token.role}`);
      }
    },
    reportMismatch: () => {},
  });
});

afterAll(async () => {
  setDeviceTokenBindingOwner(undefined);
  setOpenClawIdTunnelPrincipalResolver(undefined);
  setOpenClawIdTunnelPrincipalLookup(undefined);
  setOpenClawIdMemberAccountLookup(undefined);
  await started?.close();
  vi.restoreAllMocks();
});

beforeEach(async () => {
  failNextBindingWrite = false;
  // The simulated admission owner grants the same canonical assignments as real invitation approval.
  for (const principal of Object.values(PRINCIPALS)) {
    if (principal.kind === "member") {
      const profile = await ensureCanonicalUserProfileForOpenClawIdIdentity({
        accountId: principal.accountId,
      });
      await profileWrites.setCanonicalUserProfileRole(profile.id, principal.role);
    }
  }
  const pairing = await listDevicePairing();
  for (const pending of pairing.pending) {
    await rejectDevicePairing(pending.requestId);
  }
  for (const paired of pairing.paired) {
    await removePairedDevice(paired.deviceId);
  }
});

async function connectTunnel(
  peerKey: string | undefined,
  options: {
    token?: string;
    deviceToken?: string;
    bootstrapToken?: string;
    identityPath?: string;
    scopes?: string[];
    client?: NonNullable<Parameters<typeof connectReq>[1]>["client"];
  } = {},
) {
  const ws: WebSocket = await openWs(started!.port, {
    origin: BROWSER_ORIGIN,
    ...(peerKey ? { [TEST_PEER_HEADER]: peerKey } : {}),
  });
  const res = await connectReq(ws, {
    client: options.client ?? CONTROL_UI_CLIENT,
    scopes: options.scopes ?? CONTROL_UI_SCOPES,
    deviceIdentityPath:
      options.identityPath ?? makeIdentityPath(`openclaw-tunnel-${randomUUID()}.sqlite`),
    ...(options.token ? { token: options.token } : { skipDefaultAuth: true }),
    ...(options.deviceToken ? { deviceToken: options.deviceToken } : {}),
    ...(options.bootstrapToken ? { bootstrapToken: options.bootstrapToken } : {}),
    browserOrigin: BROWSER_ORIGIN,
  });
  return { ws, res };
}

type HelloAuth = {
  method?: string;
  scopes?: string[];
  roleAllowsAdmin?: boolean;
  deviceToken?: string;
};

function helloAuth(res: Awaited<ReturnType<typeof connectReq>>): HelloAuth | undefined {
  return (res.payload as { auth?: HelloAuth } | undefined)?.auth;
}

function grantedScopes(res: Awaited<ReturnType<typeof connectReq>>): string[] {
  return (helloAuth(res)?.scopes ?? []).toSorted();
}

describe("OpenClaw ID tunnel devices on a token-mode Gateway", () => {
  test("retires only the legacy token socket when a member cutover becomes tokenless", async () => {
    const identityPath = makeIdentityPath(`openclaw-tokenless-cutover-${randomUUID()}.sqlite`);
    const identity = loadOrCreateDeviceIdentity({ path: identityPath });
    const shared = await connectTunnel(undefined, {
      token: TOKEN,
      identityPath,
      scopes: ["operator.read"],
    });
    const token = helloAuth(shared.res)?.deviceToken;
    expect(shared.res.ok).toBe(true);
    if (!token) {
      throw new Error("expected legacy device credential");
    }
    const old = await connectTunnel(undefined, {
      deviceToken: token,
      identityPath,
      scopes: ["operator.read"],
    });
    expect(old.res.ok).toBe(true);
    expect((await rpcReq(old.ws, "status")).ok).toBe(true);
    const member = await connectTunnel(OPERATOR_KEY, { identityPath, scopes: ["operator.read"] });
    try {
      expect(member.res.ok).toBe(true);
      expect(helloAuth(member.res)?.deviceToken).toBeUndefined();
      expect(
        (await getPairedDevice(identity.deviceId))?.tokens?.operator?.revokedAtMs,
      ).toBeDefined();
      const fresh = await connectTunnel(undefined, {
        deviceToken: token,
        identityPath,
        scopes: ["operator.read"],
      });
      expect(fresh.res.ok).toBe(false);
      fresh.ws.close();
      const closed = await waitForWsClose(old.ws, 1_000);
      if (!closed) {
        expect.soft((await rpcReq(old.ws, "status")).ok).toBe(false);
      }
      expect.soft(closed).toBe(true);
      expect((await rpcReq(member.ws, "status")).ok).toBe(true);
      expect((await rpcReq(shared.ws, "status")).ok).toBe(true);
    } finally {
      old.ws.close();
      shared.ws.close();
      member.ws.close();
    }
  });

  test("an owner device connects without the token and keeps owner/admin scopes", async () => {
    const { ws, res } = await connectTunnel(OWNER_KEY);
    try {
      expect(res.ok).toBe(true);
      expect(grantedScopes(res)).toContain("operator.admin");
      expect(helloAuth(res)?.method).toBe("trusted-proxy");
      expect(helloAuth(res)?.roleAllowsAdmin).toBe(true);
      const admin = await rpcReq(ws, "exec.approvals.get", {});
      expect(admin.ok).toBe(true);
    } finally {
      ws.close();
    }
  });

  test("an owner device of a linked account arrives as that person, keeping owner authority", async () => {
    const person = await profileWrites.ensureCanonicalUserProfileForTailscaleIdentity({
      login: "owner-person@example.test",
      name: "Owner Person",
    });
    setOpenClawIdOwnerAccountResolver(() => "acct_owner");
    const self = async () => {
      const { ws, res } = await connectTunnel(OWNER_KEY);
      try {
        expect(res.ok).toBe(true);
        // Owner authority comes from the certificate: no role ceiling either way.
        expect(grantedScopes(res)).toContain("operator.admin");
        expect(helloAuth(res)?.roleAllowsAdmin).toBe(true);
        expect((await rpcReq(ws, "exec.approvals.get", {})).ok).toBe(true);
        const reply = await rpcReq(ws, "users.self", {});
        return (reply.payload as { profile?: { id?: string } } | undefined)?.profile?.id;
      } finally {
        ws.close();
      }
    };
    try {
      const shared = await self();
      expect(shared).not.toBe(person.id);
      await linkCanonicalOpenClawIdUserProfile({
        profileId: person.id,
        accountId: "acct_owner",
        email: "owner-person@id.test",
      });
      expect(await self()).toBe(person.id);
      await unlinkCanonicalOpenClawIdUserProfile({ profileId: person.id });
      expect(await self()).toBe(shared);
    } finally {
      setOpenClawIdOwnerAccountResolver(undefined);
    }
  });

  test("an operator member chats but is refused admin, config and pairing", async () => {
    const profile = await ensureCanonicalUserProfileForOpenClawIdIdentity({
      accountId: "acct_op",
      name: "Operator Member",
      email: "member@example.test",
    });
    const { ws, res } = await connectTunnel(OPERATOR_KEY);
    try {
      expect(res.ok).toBe(true);
      expect(await rpcReq(ws, "users.self", {})).toMatchObject({
        ok: true,
        payload: { profile: { id: profile.id, displayName: "Operator Member" } },
      });
      const scopes = grantedScopes(res);
      expect(scopes).toEqual(expect.arrayContaining(["operator.read", "operator.write"]));
      expect(scopes).not.toContain("operator.admin");
      expect(scopes).not.toContain("operator.pairing");
      expect(helloAuth(res)?.roleAllowsAdmin).toBe(false);
      for (const method of ["exec.approvals.get", "config.patch", "device.pair.list"]) {
        const refused = await rpcReq(ws, method, {});
        expect(refused.ok, method).toBe(false);
        expect(refused.error?.message, method).toMatch(/missing scope/);
      }
    } finally {
      ws.close();
    }
  });

  test("a profile downgrade during preparation applies the current role ceiling", async () => {
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const ensure = profileWrites.ensureCanonicalUserProfileForOpenClawIdIdentity;
    const spy = vi
      .spyOn(profileWrites, "ensureCanonicalUserProfileForOpenClawIdIdentity")
      .mockImplementationOnce(async (...args) => {
        const profile = await ensure(...args);
        entered.resolve();
        await release.promise;
        return profile;
      });
    const original = expectDefined(PRINCIPALS[OPERATOR_KEY], "operator principal");
    const pending = connectTunnel(OPERATOR_KEY);
    try {
      await entered.promise;
      const profile = await ensureCanonicalUserProfileForOpenClawIdIdentity({
        accountId: "acct_op",
      });
      await profileWrites.setCanonicalUserProfileRole(profile.id, "viewer", {
        onCommitted: (id) => invalidateOperatorRolePolicy(id, { roleOnly: true }),
      });
      release.resolve();
      const connected = await pending;
      connected.ws.close();
      expect(connected.res.ok).toBe(true);
      expect(grantedScopes(connected.res)).toEqual(["operator.sessions.read"]);
    } finally {
      release.resolve();
      PRINCIPALS[OPERATOR_KEY] = original;
      spy.mockRestore();
    }
  });

  test("a tokenless member connect preserves a successor credential", async () => {
    const identityPath = makeIdentityPath(`tokenless-successor-${randomUUID()}.sqlite`);
    const identity = loadOrCreateDeviceIdentity({ path: identityPath });
    const deviceId = identity.deviceId;
    const scopes = ["operator.sessions.read"];
    const request = await requestDevicePairing({
      deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      role: "operator",
      scopes,
      clientId: CONTROL_UI_CLIENT.id,
      clientMode: CONTROL_UI_CLIENT.mode,
      platform: CONTROL_UI_CLIENT.platform,
    });
    await approveDevicePairing(request.request.requestId, { callerScopes: ["operator.admin"] });
    const original = expectDefined(
      (await getPairedDevice(deviceId))?.tokens?.operator,
      "original operator token",
    );
    const entered = createDeferredCore();
    const release = createDeferredCore();
    const createPreparation = deviceTokenPreparation.createGatewayConnectDeviceTokenPreparation;
    using preparation = vi.spyOn(
      deviceTokenPreparation,
      "createGatewayConnectDeviceTokenPreparation",
    );
    preparation.mockImplementation((...args) => {
      const prepare = createPreparation(...args);
      if (args[1].device?.id !== deviceId) {
        return prepare;
      }
      return async (...params) => {
        entered.resolve();
        await release.promise;
        return prepare(...params);
      };
    });
    const pending = connectTunnel(VIEWER_KEY, { identityPath, scopes });
    let connected: Awaited<typeof pending> | undefined;
    try {
      await entered.promise;
      const rotated = await rotateDeviceToken({ deviceId, role: "operator" });
      expect(rotated.ok).toBe(true);
      if (!rotated.ok) {
        throw new Error("Expected the successor credential to be issued");
      }
      release.resolve();
      connected = await pending;
      expect(connected.res.ok, JSON.stringify(connected.res.error)).toBe(true);
      expect(helloAuth(connected.res)?.deviceToken).toBeUndefined();
      expect(rotated.entry.token).not.toBe(original.token);
      expect(
        await verifyDeviceToken({
          deviceId,
          role: "operator",
          scopes,
          token: deviceAuthTokenForWire(original),
        }),
      ).toMatchObject({ ok: false });
      expect(
        await verifyDeviceToken({
          deviceId,
          role: "operator",
          scopes,
          token: deviceAuthTokenForWire(rotated.entry),
        }),
      ).toMatchObject({ ok: true });
    } finally {
      release.resolve();
      connected ??= await pending;
      connected.ws.close();
    }
  });

  test("a display-only membership label cannot override a connected profile grant", async () => {
    const original = expectDefined(PRINCIPALS[OPERATOR_KEY], "operator principal");
    const { ws, res } = await connectTunnel(OPERATOR_KEY);
    try {
      expect(res.ok).toBe(true);
      expect((await rpcReq(ws, "health", {})).ok).toBe(true);
      PRINCIPALS[OPERATOR_KEY] = {
        kind: "member",
        peerKey: OPERATOR_KEY,
        accountId: "acct_op",
        role: "viewer",
      };
      expect((await rpcReq(ws, "health", {})).ok).toBe(true);
    } finally {
      PRINCIPALS[OPERATOR_KEY] = original;
      ws.close();
    }
  });

  test.each([
    { client: CONTROL_UI_CLIENT, change: "removed", bindingFailure: false },
    { client: CONTROL_UI_CLIENT, change: "reassigned", bindingFailure: false },
    {
      client: { id: "openclaw-ios", version: "1.0", platform: "ios", mode: "ui" },
      change: "removed",
      bindingFailure: true,
    },
  ] as const)(
    "a tokenless $client.id has ID-bound operator approval and loses RPC access when its peer is $change",
    async ({ client, change, bindingFailure }) => {
      const original = expectDefined(PRINCIPALS[OPERATOR_KEY], "operator principal");
      const gateway = {
        auth: { mode: "token" as const, token: TOKEN },
        controlUi: { allowedOrigins: [BROWSER_ORIGIN] },
        roles: { definitions: PRESETS },
        openclawId: { enabled: true },
      };
      await writeConfigFile({
        gateway: {
          ...gateway,
          openclawId: { enabled: true },
          roles: {
            default: "member",
            definitions: {
              ...PRESETS,
              member: {
                sessions: { others: "none" },
                agents: "*",
                scopes: ["operator.read", "operator.write"],
              },
            },
          },
        },
      });
      let browser: WebSocket | undefined;
      let admin: WebSocket | undefined;
      const identityPath = makeIdentityPath(`tokenless-${randomUUID()}.sqlite`);
      try {
        if (bindingFailure) {
          failNextBindingWrite = true;
          const failed = await connectTunnel(OPERATOR_KEY, { client, identityPath });
          try {
            expect(failed.res).toMatchObject({
              ok: false,
              error: {
                code: "UNAVAILABLE",
                message: expect.stringContaining("Synthetic binding write failed"),
              },
            });
            expect((await listDevicePairing()).paired).toEqual([]);
          } finally {
            failed.ws.close();
          }
        }
        const connected = await connectTunnel(OPERATOR_KEY, { client, identityPath });
        browser = connected.ws;
        expect(connected.res.ok, JSON.stringify(connected.res.error)).toBe(true);
        expect(helloAuth(connected.res)?.deviceToken).toBeUndefined();
        expect(grantedScopes(connected.res)).toEqual([
          "operator.approvals",
          "operator.questions",
          "operator.read",
          "operator.talk",
          "operator.write",
        ]);
        const deviceId = expectDefined(
          (await listDevicePairing()).paired[0]?.deviceId,
          "browser pairing",
        );
        const owner = await connectTunnel(undefined, { token: TOKEN });
        admin = owner.ws;
        expect(owner.res.ok).toBe(true);
        const list = await rpcReq<{ paired: Array<{ deviceId: string; managedBy?: string }> }>(
          admin,
          "device.pair.list",
          {},
        );
        if (client.id === CONTROL_UI_CLIENT.id) {
          expect(list.payload?.paired.find((entry) => entry.deviceId === deviceId)?.managedBy).toBe(
            "openclaw-id",
          );
        } else {
          expect(
            await checkDeviceTokenPeer({ deviceId, role: "operator", peerKey: OPERATOR_KEY }),
          ).toEqual({ ok: true });
          expect(
            await checkDeviceTokenPeer({ deviceId, role: "operator", peerKey: undefined }),
          ).toEqual({
            ok: false,
            reason: "device-token-peer-mismatch",
          });
        }
        expect((await rpcReq(browser, "health", {})).ok).toBe(true);
        expect((await rpcReq(browser, "exec.approvals.get", {})).ok).toBe(false);
        if (change === "removed") {
          delete PRINCIPALS[OPERATOR_KEY];
        } else {
          PRINCIPALS[OPERATOR_KEY] = {
            ...original,
            kind: "member",
            accountId: "acct_reassigned",
            role: "operator",
          };
        }
        await expect(rpcReq(browser, "health", {})).rejects.toThrow(
          /closed 4001.*membership changed/,
        );
      } finally {
        PRINCIPALS[OPERATOR_KEY] = original;
        browser?.close();
        admin?.close();
        await writeConfigFile({ gateway });
      }
    },
  );

  // fsn1 2026-11-19: a browser kept asking for the scopes it saved as a viewer, so a
  // promotion never reached it. Its saved token and scopes are what the Control UI sends.
  test.each([
    { from: "viewer", to: "operator", revoked: true },
    { from: "viewer", to: "operator", revoked: false },
    { from: "operator", to: "viewer", revoked: true },
    { from: "operator", to: "viewer", revoked: false },
    // An earlier build stored a grant the new role does not contain.
    { from: "viewer", to: "operator", revoked: false, extra: ["operator.pairing"] },
    { from: "viewer", to: "operator", revoked: true, extra: ["operator.pairing"] },
  ] as const)(
    "a $from browser changed to $to reconnects at the new role (token revoked: $revoked, extra: $extra)",
    async ({ from, to, revoked, ...seed }) => {
      const profile = await ensureCanonicalUserProfileForOpenClawIdIdentity({
        accountId: "acct_view",
      });
      await profileWrites.setCanonicalUserProfileRole(profile.id, from);
      // The grant an earlier build approved: the scopes of the earlier role, plus any extra.
      const identityPath = makeIdentityPath(`openclaw-tunnel-role-${randomUUID()}.sqlite`);
      const identity = loadOrCreateDeviceIdentity({ path: identityPath });
      const deviceId = identity.deviceId;
      const savedScopes = from === "viewer" ? ["operator.sessions.read"] : PRESETS.operator.scopes;
      const request = await requestDevicePairing({
        deviceId,
        publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
        role: "operator",
        scopes: [...savedScopes, ...("extra" in seed && seed.extra ? seed.extra : [])],
        clientId: CONTROL_UI_CLIENT.id,
        clientMode: CONTROL_UI_CLIENT.mode,
        platform: CONTROL_UI_CLIENT.platform,
      });
      await approveDevicePairing(request.request.requestId, { callerScopes: ["operator.admin"] });
      // Another device's pairing is untouched by the member's grant update.
      const other = await requestDevicePairing({
        deviceId: "other-device",
        publicKey: "other-key",
        role: "operator",
        scopes: ["operator.read"],
      });
      await approveDevicePairing(other.request.requestId, { callerScopes: ["operator.read"] });
      const deviceToken = expectDefined(
        (await getPairedDevice(deviceId))?.tokens?.operator?.token,
        "saved token",
      );
      await profileWrites.setCanonicalUserProfileRole(profile.id, to, {
        onCommitted: (id) => invalidateOperatorRolePolicy(id, { roleOnly: true }),
      });
      if (revoked) {
        await revokeDeviceToken({ deviceId, role: "operator" });
      }
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const again = await connectTunnel(VIEWER_KEY, {
          identityPath,
          deviceToken,
          scopes: savedScopes,
        });
        again.ws.close();
        expect(again.res.ok, JSON.stringify(again.res.error)).toBe(true);
        expect(grantedScopes(again.res)).toEqual(PRESETS[to].scopes.toSorted());
      }
      expect((await listDevicePairing()).pending).toEqual([]);
      // The stored grant is exactly the new role: never operator.admin, and narrowed on demotion.
      const stored = await getPairedDevice(deviceId);
      const roleGrant = to === "viewer" ? ["operator.sessions.read"] : PRESETS.operator.scopes;
      expect(stored?.approvedScopes?.toSorted()).toEqual(roleGrant.toSorted());
      expect(stored?.tokens?.operator?.scopes?.toSorted()).toEqual(roleGrant.toSorted());
      expect((await getPairedDevice("other-device"))?.approvedScopes).toEqual(["operator.read"]);
    },
  );

  test("a viewer reads conversations but cannot read logs, list users, or send uninvited", async () => {
    const { ws, res } = await connectTunnel(VIEWER_KEY);
    try {
      expect(res.ok).toBe(true);
      expect(grantedScopes(res)).toEqual(["operator.sessions.read"]);
      for (const method of ["users.self", "sessions.list"]) {
        expect((await rpcReq(ws, method, {})).ok, method).toBe(true);
      }
      for (const method of ["logs.tail", "users.list"]) {
        expect((await rpcReq(ws, method, {})).error?.message, method).toMatch(/missing scope/);
      }
      const send = await rpcReq(ws, "chat.send", {
        sessionKey: "main",
        message: "hi",
        idempotencyKey: randomUUID(),
      });
      expect(send.ok).toBe(false);
      expect(send.error?.message).toBe('Session "main" was not found.');
    } finally {
      ws.close();
    }
  });

  test("a member presenting the Gateway token over the tunnel stays capped", async () => {
    const { ws, res } = await connectTunnel(VIEWER_KEY, { token: TOKEN });
    try {
      expect(res.ok).toBe(true);
      expect(grantedScopes(res)).toEqual(["operator.sessions.read"]);
    } finally {
      ws.close();
    }
  });

  test("a viewer cannot replace its tunnel role with a valid owner bootstrap credential", async () => {
    const issued = await issueDeviceBootstrapToken({ profile: CONTROL_UI_OWNER_BOOTSTRAP_PROFILE });
    const { ws, res } = await connectTunnel(VIEWER_KEY, { bootstrapToken: issued.token });
    try {
      expect(res.ok).toBe(true);
      expect(helloAuth(res)?.method).toBe("trusted-proxy");
      expect(grantedScopes(res)).toEqual(["operator.sessions.read"]);
      expect((await rpcReq(ws, "config.patch", {})).ok).toBe(false);
    } finally {
      ws.close();
    }
  });

  // OCF-495: remote sign-out revokes the browser's tokens but keeps its device approved.
  async function pairThenSignOut(peerKey: string, scopes = CONTROL_UI_SCOPES) {
    const identityPath = makeIdentityPath(`openclaw-tunnel-signout-${randomUUID()}.sqlite`);
    const first = await connectTunnel(peerKey, { identityPath, scopes });
    first.ws.close();
    expect(first.res.ok).toBe(true);
    const deviceId = expectDefined(
      (await listDevicePairing()).paired.find((entry) => entry.publicKey)?.deviceId,
      "paired device",
    );
    expect(await revokeDeviceToken({ deviceId, role: "operator" })).toMatchObject({ ok: true });
    return { identityPath, deviceId };
  }

  test.each([
    { who: "owner", peerKey: OWNER_KEY },
    { who: "operator member", peerKey: OPERATOR_KEY },
  ])("a signed-out $who browser reconnects with its approved access", async ({ peerKey }) => {
    const { identityPath, deviceId } = await pairThenSignOut(peerKey);
    const approvedScopes = (await getPairedDevice(deviceId))?.approvedScopes;
    const again = await connectTunnel(peerKey, { identityPath });
    try {
      expect(again.res.ok, JSON.stringify(again.res.error)).toBe(true);
      expect((await listDevicePairing()).pending).toEqual([]);
      expect((await getPairedDevice(deviceId))?.approvedScopes).toEqual(approvedScopes);
    } finally {
      again.ws.close();
    }
  });

  test("a signed-out browser asking for more than it was approved still needs approval", async () => {
    const { identityPath } = await pairThenSignOut(OWNER_KEY, ["operator.read"]);
    const again = await connectTunnel(OWNER_KEY, { identityPath });
    try {
      expect(again.res.ok).toBe(false);
      expect((await listDevicePairing()).pending).toEqual([
        expect.objectContaining({ role: "operator", isRepair: true }),
      ]);
    } finally {
      again.ws.close();
    }
  });

  test("a signed-out browser asking for fewer scopes reconnects with only those", async () => {
    const { identityPath, deviceId } = await pairThenSignOut(OWNER_KEY);
    const again = await connectTunnel(OWNER_KEY, { identityPath, scopes: ["operator.read"] });
    try {
      expect(again.res.ok, JSON.stringify(again.res.error)).toBe(true);
      expect(grantedScopes(again.res)).toEqual(["operator.read"]);
      expect((await getPairedDevice(deviceId))?.tokens?.operator?.scopes).toEqual([
        "operator.read",
      ]);
    } finally {
      again.ws.close();
    }
  });

  test("a restore merged with a pending new role names that role and waits", async () => {
    const { identityPath, deviceId } = await pairThenSignOut(OWNER_KEY);
    const paired = expectDefined(await getPairedDevice(deviceId), "paired device");
    await requestDevicePairing({ deviceId, publicKey: paired.publicKey, role: "node", scopes: [] });
    const again = await connectTunnel(OWNER_KEY, { identityPath });
    try {
      expect(again.res.ok).toBe(false);
      expect(again.res.error?.details).toMatchObject({
        reason: "role-upgrade",
        requestedRole: "node",
        approvedRoles: ["operator"],
      });
    } finally {
      again.ws.close();
    }
  });

  test.each([
    ["removed", REMOVED_KEY],
    ["unknown role", GUEST_KEY],
  ])("a %s member is refused even with the Gateway token", async (_reason, peerKey) => {
    const { ws, res } = await connectTunnel(peerKey, { token: TOKEN });
    try {
      expect(res.ok).toBe(false);
      expect(res.error?.message).toMatch(
        _reason === "removed" ? /no longer has access to this claw/ : /access-record-inactive/,
      );
    } finally {
      ws.close();
    }
  });

  test("a member whose role grants nothing is refused before its browser is paired", async () => {
    const identityPath = makeIdentityPath(`openclaw-tunnel-norole-${randomUUID()}.sqlite`);
    const { ws, res } = await connectTunnel(GUEST_KEY, { identityPath });
    try {
      expect(res.ok).toBe(false);
      expect(res.error?.message).toMatch(/access-record-inactive/);
      const { deviceId } = loadOrCreateDeviceIdentity({ path: identityPath });
      expect(await getPairedDevice(deviceId)).toBeNull();
      expect((await listDevicePairing()).pending).toEqual([]);
    } finally {
      ws.close();
    }
  });

  test("loopback token auth is unchanged", async () => {
    const { ws, res } = await connectTunnel(undefined, { token: TOKEN });
    try {
      expect(res.ok).toBe(true);
      expect(grantedScopes(res)).toContain("operator.admin");
    } finally {
      ws.close();
    }
    const missing = await connectTunnel(undefined);
    try {
      expect(missing.res.ok).toBe(false);
    } finally {
      missing.ws.close();
    }
  });

  // Josh (2026-11-08): OpenClaw ID browsers are managed on the Access page, not as devices.
  test("an OpenClaw ID browser is listed as managed by Access and refuses device removal", async () => {
    const gateway = {
      auth: { mode: "token" as const, token: TOKEN },
      controlUi: { allowedOrigins: [BROWSER_ORIGIN] },
      roles: { definitions: PRESETS },
      openclawId: { enabled: true },
    };
    const browserIdentity = makeIdentityPath(`openclaw-tunnel-managed-${randomUUID()}.sqlite`);
    const tunnel = await connectTunnel(OWNER_KEY, { identityPath: browserIdentity });
    tunnel.ws.close();
    const other = await connectTunnel(undefined, { token: TOKEN });
    other.ws.close();
    const before = new Set((await listDevicePairing()).paired.map((d) => d.deviceId));
    const admin = await connectTunnel(undefined, { token: TOKEN });
    try {
      await writeConfigFile({ gateway: { ...gateway, openclawId: { enabled: true } } });
      const list = await rpcReq<{ paired: Array<{ deviceId: string; managedBy?: string }> }>(
        admin.ws,
        "device.pair.list",
        {},
      );
      const managed = list.payload?.paired.filter((d) => d.managedBy === "openclaw-id") ?? [];
      expect(managed).toHaveLength(1);
      expect(list.payload?.paired).toHaveLength(3);
      const deviceId = managed[0]!.deviceId;
      for (const [method, params] of [
        ["device.pair.remove", { deviceId }],
        ["device.token.revoke", { deviceId, role: "operator" }],
      ] as const) {
        const refused = await rpcReq(admin.ws, method, params);
        expect(refused.ok).toBe(false);
        expect(refused.error?.message).toBe(
          "This browser connects through OpenClaw ID. Manage access on the Access page.",
        );
      }
      expect((await getPairedDevice(deviceId))?.tokens?.operator?.revokedAtMs).toBeUndefined();
      // Sign-out revokes the token and keeps its binding: still an OpenClaw ID browser.
      await revokeDeviceToken({ deviceId, role: "operator" });
      const signedOut = await rpcReq(admin.ws, "device.pair.remove", { deviceId });
      expect(signedOut.error?.message).toMatch(/^This browser connects through OpenClaw ID/);
      // Any other device keeps main's behavior.
      const otherId = list.payload!.paired.find(
        (d) => !d.managedBy && before.has(d.deviceId),
      )!.deviceId;
      expect((await rpcReq(admin.ws, "device.pair.remove", { deviceId: otherId })).ok).toBe(true);
      // With OpenClaw ID off there is no Access page, so the browser is an ordinary device again.
      await writeConfigFile({ gateway: { ...gateway, openclawId: { enabled: false } } });
      expect((await rpcReq(admin.ws, "device.pair.remove", { deviceId })).ok).toBe(true);
      // The deleted pairing's binding goes with it: the same identity, paired again on
      // ordinary ingress, starts as an ordinary device.
      const reused = await connectTunnel(undefined, {
        token: TOKEN,
        identityPath: browserIdentity,
      });
      reused.ws.close();
      expect(reused.res.ok).toBe(true);
      await writeConfigFile({ gateway: { ...gateway, openclawId: { enabled: true } } });
      const relisted = await rpcReq<{ paired: Array<{ managedBy?: string }> }>(
        admin.ws,
        "device.pair.list",
        {},
      );
      expect(relisted.payload?.paired.some((d) => d.managedBy)).toBe(false);
    } finally {
      admin.ws.close();
      await writeConfigFile({ gateway });
    }
  });

  // The synthetic tunnel address is in fd00::/8 and in SSH verification's private default scope.
  test.each([
    { path: "trusted CIDR", pairing: { autoApproveCidrs: ["fd00::/8"], sshVerify: false } },
    { path: "SSH verification", pairing: {} },
  ])("a node over the tunnel is never auto-approved by $path", async ({ pairing }) => {
    const gateway = {
      auth: { mode: "token" as const, token: TOKEN },
      controlUi: { allowedOrigins: [BROWSER_ORIGIN] },
      roles: { definitions: PRESETS },
      openclawId: { enabled: true },
    };
    await writeConfigFile({ gateway: { ...gateway, nodes: { pairing } } });
    sshProbe.mockClear();
    const ws: WebSocket = await openWs(started!.port, { [TEST_PEER_HEADER]: OWNER_KEY });
    try {
      const res = await connectReq(ws, {
        role: "node",
        scopes: [],
        skipDefaultAuth: true,
        client: {
          id: GATEWAY_CLIENT_NAMES.NODE_HOST,
          version: "1.0.0",
          platform: "ios",
          mode: GATEWAY_CLIENT_MODES.NODE,
        },
        deviceIdentityPath: makeIdentityPath(`openclaw-tunnel-node-${randomUUID()}.sqlite`),
      });
      expect(res.ok).toBe(false);
      expect(res.error?.details).toMatchObject({ reason: "not-paired" });
      expect((await listDevicePairing()).pending).toEqual([
        expect.objectContaining({ role: "node", silent: false }),
      ]);
      expect(sshProbe).not.toHaveBeenCalled();
    } finally {
      ws.close();
      await writeConfigFile({ gateway });
    }
  });
});
