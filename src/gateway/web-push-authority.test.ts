import { afterEach, expect, it } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import type { SessionEntry } from "../config/sessions.js";
import type { GatewayAuthConfig } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { verifyPairedDeviceToken } from "../infra/device-pairing-token-policy.js";
import type { DeviceAuthToken, PairedDevice } from "../infra/device-pairing.types.js";
import { resolveGatewayAuth } from "./auth-resolve.js";
import { canNotificationRecipientReceive } from "./notification-authority.js";
import {
  humanMentionNotificationIntent,
  openclawIdAttentionIntent,
  resolveEventNotificationIntent,
} from "./notification-intent.js";
import {
  prepareOpenClawIdTunnelPrincipalLookup,
  setOpenClawIdTunnelPrincipalLookup,
  type OpenClawIdTunnelPrincipal,
} from "./openclaw-id/tunnel-principal.js";
import type { OperatorScope } from "./operator-scopes.js";
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";
import { prepareSessionSharingRole } from "./session-sharing-policy.js";
import { canReceiveSessionEvent, prepareProjectedSessionSharing } from "./session-sharing-read.js";
import {
  canLocalOwnerReceiveOfflineSessionTarget,
  listCurrentWebPushTargets,
  webPushTargetClient,
  type WebPushAuthority,
} from "./web-push-authority.js";

const owner = GATEWAY_OWNER_PROFILE_ID;
const tokenAuth: GatewayAuthConfig = { mode: "token", token: "web-push-test-token" };
const approvalScopes: OperatorScope[] = ["operator.read", "operator.write", "operator.approvals"];
const sessionKey = "agent:main:review";
const peerKey = "iroh:" + "a".repeat(64);

function config(auth = tokenAuth, enforceRoles = true): OpenClawConfig {
  return {
    gateway: {
      auth,
      ...(enforceRoles
        ? {
            roles: {
              default: "guest",
              definitions: {
                guest: { scopes: ["operator.read"], agents: "*", sessions: { others: "none" } },
                approver: { scopes: approvalScopes, agents: "*", sessions: { others: "view" } },
              },
            },
          }
        : {}),
    },
  };
}

function issuer(
  auth = tokenAuth,
  authOverride?: GatewayAuthConfig,
): NonNullable<DeviceAuthToken["issuer"]> {
  const resolved = resolveGatewayAuth({ authConfig: auth, authOverride, env: {} });
  const generation = resolveSharedGatewaySessionGeneration(resolved);
  if (!generation) {
    throw new Error("Expected shared gateway credentials");
  }
  return { kind: "shared-gateway-auth", generation };
}

type TargetFacts = Parameters<typeof listCurrentWebPushTargets>[0];
function facts(
  options: {
    cfg?: OpenClawConfig;
    userProfileId?: string | null;
    tokenIssuer?: DeviceAuthToken["issuer"] | null;
    scopes?: string[];
  } = {},
): TargetFacts {
  const {
    cfg = config(),
    userProfileId = owner,
    tokenIssuer = issuer(),
    scopes = approvalScopes,
  } = options;
  const device: PairedDevice = {
    deviceId: "browser",
    publicKey: "synthetic-public-key",
    clientId: "openclaw-control-ui",
    clientMode: "webchat",
    roles: ["operator"],
    approvedScopes: scopes,
    createdAtMs: 1,
    approvedAtMs: 1,
    tokens: {
      operator: {
        token: "browser-device-token",
        role: "operator",
        scopes,
        createdAtMs: 1,
        ...(tokenIssuer ? { issuer: tokenIssuer } : {}),
      },
    },
  };
  return {
    cfg,
    profile: {
      readCurrentIdentity: (id) =>
        id === "missing"
          ? undefined
          : {
              profileId: id,
              role: id === "approver" || id === "guest" ? id : null,
              githubLogin: null,
              aliases: new Set([id]),
            },
    },
    sessions: new Map(),
    preferences: new Map(),
    devicePeer: () => undefined,
    principal: () => undefined,
    pairedDevices: [device],
    subscriptions: [
      {
        subscriptionId: "browser-subscription",
        deviceId: device.deviceId,
        userProfileId,
        devicePreferences: { enabled: true, label: "" },
        endpoint: "https://push.example.test/browser",
        keys: { p256dh: "synthetic-key", auth: "synthetic-auth" },
        createdAtMs: 1,
        updatedAtMs: 1,
      },
    ],
    requiredScopes: ["operator.read", "operator.approvals"],
  };
}

function oneTarget(input: TargetFacts) {
  const targets = listCurrentWebPushTargets(input);
  expect(targets).toHaveLength(1);
  return targets[0]!;
}

function sessionFacts(
  entry?: Partial<SessionEntry>,
  canonicalKey = sessionKey,
): WebPushAuthority["sessions"] {
  return new Map([
    [
      sessionKey,
      {
        target: entry
          ? {
              agentId: "main",
              canonicalKey,
              storeKey: canonicalKey,
              storeKeys: [canonicalKey],
              storePath: "/sessions/default.sqlite",
              readSource: undefined,
              entry: { sessionId: "review", updatedAt: 1, ...entry },
            }
          : null,
        membership: new Set(),
        memberAccess: {},
      },
    ],
  ]);
}

function createdBy(id: string): NonNullable<SessionEntry["createdActor"]> {
  return { type: "human", source: "profile", id };
}

afterEach(() => setOpenClawIdTunnelPrincipalLookup(undefined));

it.each([
  { name: "token", auth: tokenAuth },
  {
    name: "password",
    auth: { mode: "password", password: "test-password" } satisfies GatewayAuthConfig,
  },
  { name: "Control UI bootstrap", auth: tokenAuth, approvedVia: "bootstrap" as const },
])("projects a local owner from a current $name issuer", ({ auth, approvedVia }) => {
  const input = facts({ cfg: config(auth), tokenIssuer: issuer(auth) });
  const target = oneTarget({
    ...input,
    pairedDevices: [{ ...input.pairedDevices[0]!, approvedVia }],
  });
  expect(target.localOwner).toBe(true);
  expect(webPushTargetClient(target).internal?.operatorRoleActor).toEqual({ kind: "system" });
});

it("admits a verified device token with its inherited shared issuer", () => {
  const input = facts();
  const tokenIssuer = issuer();
  const device = input.pairedDevices[0]!;
  const verified = verifyPairedDeviceToken(device, {
    token: "browser-device-token",
    role: "operator",
    scopes: approvalScopes,
    requiredSharedGatewaySessionGeneration: tokenIssuer.generation,
  });
  expect(verified).toEqual({ ok: true, issuer: tokenIssuer });
  expect(oneTarget(facts({ tokenIssuer: verified.issuer })).localOwner).toBe(true);
});

it("uses the generation of the effective auth override and honors explicit null", () => {
  const effectiveIssuer = issuer(tokenAuth, { mode: "password", password: "override-password" });
  const input = facts({ tokenIssuer: effectiveIssuer });
  expect(listCurrentWebPushTargets(input)).toEqual([]);
  expect(
    oneTarget({ ...input, sharedOwnerGeneration: effectiveIssuer.generation }).localOwner,
  ).toBe(true);
  expect(listCurrentWebPushTargets({ ...facts(), sharedOwnerGeneration: null })).toEqual([]);
});

it.each([
  ["rotated key", facts({ cfg: config({ mode: "token", token: "rotated" }) })],
  ["none without an issuer", facts({ cfg: config({ mode: "none" }), tokenIssuer: null })],
  ["unissued token", facts({ tokenIssuer: null })],
  [
    "trusted-proxy migration",
    facts({ cfg: config({ mode: "trusted-proxy", trustedProxy: { userHeader: "x-user" } }) }),
  ],
  ["missing approvals scope", facts({ scopes: ["operator.read", "operator.write"] })],
  ["guest role ceiling", facts({ userProfileId: "guest" })],
  ["missing profile", facts({ userProfileId: "missing" })],
  ["null profile with a role default", facts({ userProfileId: null })],
] as const)("denies %s", (_name, input) => {
  expect(listCurrentWebPushTargets(input)).toEqual([]);
});

it("admits the named approver under trusted-proxy with the guest device's scopes", () => {
  const cfg = config({ mode: "trusted-proxy", trustedProxy: { userHeader: "x-user" } });
  const target = oneTarget(facts({ cfg, userProfileId: "approver", tokenIssuer: null }));
  expect(target.scopes).toEqual(["operator.read", "operator.approvals"]);
  expect(target.localOwner).toBeUndefined();
  expect(
    listCurrentWebPushTargets(facts({ cfg, userProfileId: "guest", tokenIssuer: null })),
  ).toEqual([]);
});

it("retains device admin visibility without a role default or a system actor", () => {
  const input = {
    ...facts({ cfg: config(tokenAuth, false), scopes: ["operator.admin"] }),
    requiredScopes: ["operator.read"],
    visibilityScopes: ["operator.admin"],
  };
  const target = oneTarget(input);
  expect(target.scopes).toEqual(["operator.read", "operator.admin"]);
  expect(target.localOwner).toBeUndefined();
  expect(webPushTargetClient(target).internal).toBeUndefined();
  for (const userProfileId of ["personal", null]) {
    const ordinary = oneTarget({
      ...input,
      subscriptions: [{ ...input.subscriptions[0]!, userProfileId }],
    });
    expect(ordinary.scopes).toEqual(["operator.read"]);
    expect(ordinary.localOwner).toBeUndefined();
  }
});

it.each([
  { name: "inactive", principal: undefined, profileId: owner, approved: false },
  {
    name: "member bound to gateway-owner",
    principal: { kind: "member", peerKey, accountId: "member", role: "admin" },
    profileId: owner,
    approved: false,
  },
  { name: "node", principal: { kind: "node", peerKey }, profileId: owner, approved: false },
  {
    name: "linked ID owner",
    principal: { kind: "owner", peerKey },
    profileId: "personal",
    approved: true,
  },
  {
    name: "unlinked ID owner",
    principal: { kind: "owner", peerKey },
    profileId: owner,
    approved: true,
  },
] satisfies Array<{
  name: string;
  principal: OpenClawIdTunnelPrincipal | undefined;
  profileId: string;
  approved: boolean;
}>)("preserves $name tunnel authority", async ({ principal, profileId, approved }) => {
  setOpenClawIdTunnelPrincipalLookup((key) => (key === peerKey ? principal : undefined));
  const input = {
    ...facts({ userProfileId: profileId }),
    devicePeer: () => peerKey,
    principal: await prepareOpenClawIdTunnelPrincipalLookup(),
  };
  if (!approved) {
    expect(listCurrentWebPushTargets(input)).toEqual([]);
    return;
  }
  const target = oneTarget(input);
  expect(target.localOwner).toBeUndefined();
  expect(webPushTargetClient(target).internal).toEqual({ openclawIdPrincipal: principal });
});

it("admits local owner session events and denies sessionless events and ID alerts", () => {
  const input = { ...facts({ scopes: ["operator.read"] }), requiredScopes: ["operator.read"] };
  const client = webPushTargetClient(oneTarget(input));
  const shared = sessionFacts({});
  const target = shared.get(sessionKey)!.target!;
  const prepared = {
    sharing: prepareProjectedSessionSharing({ cfg: input.cfg, client, isMember: () => false }),
    target: (key: string) => shared.get(key)?.target ?? null,
  };
  expect(prepareSessionSharingRole({ cfg: input.cfg, client })(target)).toBe("owner");
  expect(
    canReceiveSessionEvent({
      cfg: input.cfg,
      client,
      sessionKeys: [sessionKey],
      event: "chat",
      prepared,
    }),
  ).toBe(true);
  const cron = { action: "finished", jobId: "job", status: "error", runAtMs: 1234 };
  const scoped = resolveEventNotificationIntent("cron", cron, { sessionKeys: [sessionKey] });
  const sessionless = resolveEventNotificationIntent("cron", cron);
  expect(scoped?.sessionKeys).toEqual([sessionKey]);
  expect(
    canNotificationRecipientReceive(scoped!, { cfg: input.cfg, sessions: shared }, client),
  ).toBe(true);
  expect(canNotificationRecipientReceive(sessionless!, input, client)).toBe(false);
  const alert = openclawIdAttentionIntent({
    item: { kind: "keys", id: "keys:claw:key_mismatch", reason: "key_mismatch" },
    ownerProfileId: owner,
    isOwnerCurrent: () => true,
    isCurrent: () => true,
  });
  expect(canNotificationRecipientReceive(alert, input, client)).toBe(false);
});

it.each([
  { name: "shared", entry: {}, allowed: true },
  {
    name: "owner draft",
    entry: { visibility: "draft", createdActor: createdBy(owner) },
    allowed: true,
  },
  { name: "missing", entry: undefined, allowed: false },
  { name: "incognito", entry: { incognito: true }, allowed: false },
  {
    name: "foreign draft",
    entry: { visibility: "draft", createdActor: createdBy("someone") },
    allowed: false,
  },
  { name: "unattributed draft", entry: { visibility: "draft" }, allowed: false },
] satisfies Array<{ name: string; entry?: Partial<SessionEntry>; allowed: boolean }>)(
  "fences offline session access for $name",
  ({ entry, allowed }) => {
    const client = webPushTargetClient(oneTarget(facts()));
    expect(
      canLocalOwnerReceiveOfflineSessionTarget({
        sessionKeys: [sessionKey],
        sessions: sessionFacts(entry),
        client,
      }),
    ).toBe(allowed);
  },
);

it("uses device admin visibility for a targeted mention of a foreign draft", () => {
  const intent = humanMentionNotificationIntent({
    id: "mention",
    recipientProfileId: owner,
    sessionKey,
    agentId: "main",
    prepare: async () => {},
    isCurrent: () => true,
  });
  const sessions = sessionFacts({ visibility: "draft", createdActor: createdBy("someone") });
  const input = facts({ scopes: ["operator.admin"] });
  const client = webPushTargetClient(
    oneTarget({
      ...input,
      requiredScopes: intent.requiredScopes,
      visibilityScopes: intent.visibilityScopes,
    }),
  );
  expect(client.connect.scopes).toContain("operator.admin");
  expect(canNotificationRecipientReceive(intent, { cfg: input.cfg, sessions }, client)).toBe(true);
  expect(
    canLocalOwnerReceiveOfflineSessionTarget({ sessionKeys: intent.sessionKeys, sessions, client }),
  ).toBe(true);
  expect(
    canLocalOwnerReceiveOfflineSessionTarget({
      sessionKeys: [sessionKey, "agent:main:missing"],
      sessions,
      client,
    }),
  ).toBe(false);
});
