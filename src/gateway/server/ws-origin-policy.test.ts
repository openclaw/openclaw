import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { GatewayOperatorRoleDefinition } from "../../config/types.gateway.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { setDisplayName } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  captureGatewayAuthPolicy,
  isGatewayAuthGrantCurrent,
  isGatewayAuthPolicyCurrent,
} from "../auth-policy.js";
import { setOpenClawIdTunnelPrincipalLookup } from "../openclaw-id/tunnel-principal.js";
import type { OperatorScope } from "../operator-scopes.js";
import { createRemoteControlUiIngressTestContext } from "../remote-control-ui.test-support.js";
import { dispatchProfile, gatewayConnect } from "./client-fixtures.test-support.js";
import { GatewayClientRegistry } from "./client-registry.js";
import { disconnectDisallowedGatewayPolicyClients } from "./ws-origin-policy.js";
import { onGatewayPolicyClientInvalidated } from "./ws-policy-close.js";
import type { GatewayWsClient } from "./ws-types.js";

type Principal = Parameters<typeof captureGatewayAuthPolicy>[1];
function policyClient(config: OpenClawConfig, principal: Principal) {
  return {
    authPolicy: captureGatewayAuthPolicy(config, principal),
    invalidated: false,
    sourceInvalidated: false,
    socket: { close: vi.fn() },
  };
}
function browserClient(origin: string, requestHost = "gateway.example.test") {
  return {
    browserOrigin: { origin, requestHost, isLocalClient: false },
    socket: { close: vi.fn() },
  };
}
function identityConfig(identityScopes: Record<string, OperatorScope[]>): OpenClawConfig {
  return { gateway: { auth: { identityScopes } } };
}

it("keeps a trusted-proxy Serve operator policy valid only while Tailscale is enabled", () => {
  const initial: OpenClawConfig = {
    gateway: {
      tailscale: { mode: "serve" },
      auth: {
        mode: "trusted-proxy",
        allowTailscale: true,
        trustedProxy: {
          userHeader: "cf-access-authenticated-user-email",
          requiredHeaders: ["cf-access-jwt-assertion"],
        },
      },
    },
  };
  const policy = captureGatewayAuthPolicy(initial, {
    role: "operator",
    verifiedIdentity: "alice@github",
    authMethod: "tailscale",
  });
  expect(policy.grantGeneration).toContain('"methodEnabled":true');
  expect(isGatewayAuthPolicyCurrent(policy, initial)).toBe(true);
  const revoked = structuredClone(initial);
  revoked.gateway!.auth!.allowTailscale = false;
  expect(isGatewayAuthPolicyCurrent(policy, revoked)).toBe(false);
});

describe("committed browser origin policy", () => {
  it("rechecks contextual ingress even when the config and policy objects are unchanged", () => {
    let current = true;
    const ingress = createRemoteControlUiIngressTestContext({
      assertCurrent() {
        if (!current) {
          throw new Error("Ingress revoked");
        }
      },
    });
    const config: OpenClawConfig = {};
    const policy = captureGatewayAuthPolicy(config, {
      role: "operator",
      browserOrigin: { origin: ingress.publicOrigin, remoteControlUiIngress: ingress },
    });
    expect(isGatewayAuthGrantCurrent(policy, config)).toBe(true);
    current = false;
    expect(isGatewayAuthGrantCurrent(policy, config)).toBe(false);
  });

  it.each(["allowedOrigins", "publicOrigin", "host fallback"])(
    "revokes a fenced browser grant when its %s admission ends",
    (policy) => {
      const browserOrigin = {
        origin: "https://retained.example.test",
        requestHost: "retained.example.test",
        isLocalClient: false,
      };
      const initial: OpenClawConfig = {
        gateway: {
          publicOrigin: policy === "publicOrigin" ? browserOrigin.origin : undefined,
          controlUi: {
            allowedOrigins: policy === "allowedOrigins" ? [browserOrigin.origin] : undefined,
            dangerouslyAllowHostHeaderOriginFallback: policy === "host fallback",
          },
        },
      };
      const client = {
        browserOrigin,
        ...policyClient(initial, { role: "operator", browserOrigin }),
      };
      const onRevoked = vi.fn();
      onTestFinished(onGatewayPolicyClientInvalidated(client, onRevoked));
      const fenced = structuredClone(initial);
      fenced.gateway!.trustedProxies = ["192.0.2.10"];
      disconnectDisallowedGatewayPolicyClients([client], fenced);
      expect(client.socket.close).toHaveBeenCalledWith(4001, "gateway policy changed");
      expect(client.sourceInvalidated).toBe(false);
      expect(onRevoked).not.toHaveBeenCalled();
      expect(isGatewayAuthGrantCurrent(client.authPolicy, fenced)).toBe(true);
      const removed = structuredClone(fenced);
      delete removed.gateway!.publicOrigin;
      removed.gateway!.controlUi = { allowedOrigins: [] };
      expect(isGatewayAuthGrantCurrent(client.authPolicy, removed)).toBe(false);
      disconnectDisallowedGatewayPolicyClients([client], removed);
      expect(client.sourceInvalidated).toBe(true);
      expect(onRevoked).toHaveBeenCalledOnce();
      expect(client.socket.close).toHaveBeenLastCalledWith(1008, "origin not allowed");
    },
  );

  it("keeps origin grants separate for the same authenticated identity", () => {
    const origins = ["https://retained.example.test", "https://removed.example.test"];
    const initial: OpenClawConfig = { gateway: { controlUi: { allowedOrigins: origins } } };
    const clients = origins.map((origin) => {
      const client = browserClient(origin);
      return {
        ...client,
        authPolicy: captureGatewayAuthPolicy(initial, {
          role: "operator",
          verifiedIdentity: "same@example.test",
          browserOrigin: client.browserOrigin,
        }),
      };
    });
    const next: OpenClawConfig = { gateway: { controlUi: { allowedOrigins: [origins[0]!] } } };
    expect(clients.map((client) => isGatewayAuthGrantCurrent(client.authPolicy, next))).toEqual([
      true,
      false,
    ]);
    disconnectDisallowedGatewayPolicyClients(clients, next);
    expect(clients[0]!.socket.close).not.toHaveBeenCalled();
    expect(clients[1]!.socket.close).toHaveBeenCalledWith(1008, "origin not allowed");
  });
  it.each([
    { policy: "allowedOrigins", transport: "live" },
    { policy: "dangerouslyAllowHostHeaderOriginFallback", transport: "disconnected" },
  ])(
    "retires only clients no longer admitted after $policy changes ($transport)",
    ({ policy, transport }) => {
      const revoked = {
        ...browserClient("https://revoked.example.test", "revoked.example.test"),
        connId: "revoked",
        connect: gatewayConnect(undefined),
        invalidated: false,
        invalidatedReason: undefined as string | undefined,
      };
      const retained = {
        ...browserClient("https://retained.example.test"),
        connId: "retained",
        connect: gatewayConnect(undefined),
      };
      const backend = {
        connId: "backend",
        connect: gatewayConnect(undefined, { id: "gateway-client" }),
        socket: { close: vi.fn() },
      };
      const registry = new GatewayClientRegistry([revoked, retained, backend] as never);
      const release = registry.retainRequest(revoked as unknown as GatewayWsClient);
      onTestFinished(release);
      if (transport === "disconnected") {
        registry.delete(revoked as unknown as GatewayWsClient);
      }
      const clients = registry.authorityClients;
      disconnectDisallowedGatewayPolicyClients(clients, {
        gateway: {
          controlUi: {
            allowedOrigins: [
              "https://retained.example.test",
              ...(policy === "allowedOrigins" ? ["https://revoked.example.test"] : []),
            ],
            dangerouslyAllowHostHeaderOriginFallback: policy !== "allowedOrigins",
          },
        },
      });
      expect(revoked.socket.close).not.toHaveBeenCalled();

      disconnectDisallowedGatewayPolicyClients(clients, {
        gateway: { controlUi: { allowedOrigins: ["https://retained.example.test"] } },
      });
      expect(revoked.socket.close).toHaveBeenCalledExactlyOnceWith(1008, "origin not allowed");
      expect(revoked.invalidated).toBe(true);
      expect(revoked.invalidatedReason).toBe("origin-policy-changed");
      expect(retained.socket.close).not.toHaveBeenCalled();
      expect(backend.socket.close).not.toHaveBeenCalled();
    },
  );
});

type AuthPolicyTransition = {
  name: string;
  initial: OpenClawConfig;
  next: OpenClawConfig;
  principal: Principal;
  revoked: boolean;
};

describe("committed authentication policy", () => {
  it("refreshes only a changed person-timeline claim, then still revokes its retained source", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const person = ensureProfileForEmail("timeline@example.test");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const initial: OpenClawConfig = {
        gateway: {
          auth: { mode: "none" },
          roles: {
            default: "member",
            definitions: {
              member: {
                sessions: { others: "view" },
                agents: "*",
                scopes: ["operator.read", "operator.sessions.write"],
              },
            },
          },
        },
      };
      const client = {
        ...policyClient(initial, { role: "operator", authMethod: "none" }),
        connect: gatewayConnect(["operator.sessions.write"]),
        authenticatedUserProfile: dispatchProfile(person.id),
        profileActivity: { viewerId: undefined },
      };
      const revoked = vi.fn();
      onTestFinished(onGatewayPolicyClientInvalidated(client, revoked));
      setDisplayName(person.id, "Updated name");
      const unrelated = structuredClone(initial);
      unrelated.gateway!.roles!.definitions.other = {
        sessions: { others: "none" },
        agents: [],
        scopes: [],
      };
      disconnectDisallowedGatewayPolicyClients([client], unrelated);
      expect(client.socket.close).not.toHaveBeenCalled();
      const restricted = structuredClone(unrelated);
      restricted.gateway!.roles!.definitions.member!.scopes = ["operator.sessions.write"];
      disconnectDisallowedGatewayPolicyClients([client], restricted);
      expect(client.socket.close).toHaveBeenCalledExactlyOnceWith(4001, "gateway policy changed");
      expect(client.sourceInvalidated).toBe(false);
      expect(revoked).not.toHaveBeenCalled();
      const revokedAuth = structuredClone(restricted);
      revokedAuth.gateway!.auth = { mode: "token", token: "synthetic-replacement" };
      disconnectDisallowedGatewayPolicyClients([client], revokedAuth);
      expect(client.sourceInvalidated).toBe(true);
      expect(revoked).toHaveBeenCalledOnce();
    });
  });
  it("reconnects a role-capped connection when its role stops capping it", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const person = ensureProfileForEmail("widened@example.test");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const viewer: GatewayOperatorRoleDefinition = {
        sessions: { others: "view" },
        agents: "*",
        scopes: ["operator.sessions.read"],
      };
      const enforced: OpenClawConfig = {
        gateway: { auth: { mode: "none" }, roles: { default: "viewer", definitions: { viewer } } },
      };
      // Connected under the default role, which capped an admin device's scopes.
      const client = {
        ...policyClient(enforced, { role: "operator", authMethod: "none" }),
        connect: gatewayConnect(["operator.sessions.read"]),
        authenticatedUserProfile: dispatchProfile(person.id),
        internal: { roleCappedScopes: ["operator.admin"] },
      };
      disconnectDisallowedGatewayPolicyClients([client], enforced);
      expect(client.socket.close).not.toHaveBeenCalled();
      const unenforced = structuredClone(enforced);
      delete unenforced.gateway!.roles!.default;
      disconnectDisallowedGatewayPolicyClients([client], unenforced);
      expect(client.socket.close).toHaveBeenCalledExactlyOnceWith(4001, "gateway policy changed");
      expect(client.sourceInvalidated).toBe(false);
    });
  });

  it("keeps a linked owner device's grants under its person's restricted role (OCF-510)", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const person = ensureProfileForEmail("linked-owner@example.test");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const owner = { kind: "owner" as const, peerKey: `iroh:${"3c".repeat(32)}` };
      let ownerCurrent = true;
      setOpenClawIdTunnelPrincipalLookup((peerKey) =>
        ownerCurrent && peerKey === owner.peerKey ? owner : undefined,
      );
      onTestFinished(() => setOpenClawIdTunnelPrincipalLookup(undefined));
      const config: OpenClawConfig = {
        gateway: {
          auth: { mode: "none" },
          roles: {
            default: "talker",
            definitions: {
              talker: { sessions: { others: "none" }, agents: [], scopes: ["operator.talk"] },
            },
          },
        },
      };
      const client = {
        ...policyClient(config, { role: "operator", authMethod: "none" }),
        connect: gatewayConnect(["operator.admin"]),
        authenticatedUserProfile: dispatchProfile(person.id),
        internal: { openclawIdPrincipal: owner },
      };
      const revoked = vi.fn();
      onTestFinished(onGatewayPolicyClientInvalidated(client, revoked));
      disconnectDisallowedGatewayPolicyClients([client], structuredClone(config));
      expect(client.socket.close).not.toHaveBeenCalled();
      // Once the owner certificate is no longer current, the person's role applies again.
      ownerCurrent = false;
      disconnectDisallowedGatewayPolicyClients([client], structuredClone(config));
      expect(client.socket.close).toHaveBeenCalledExactlyOnceWith(4001, "gateway policy changed");
      expect(revoked).toHaveBeenCalledOnce();
    });
  });
  const identity = "retained@example.test";
  const grants = {
    "Retained@example.test": ["operator.write", "operator.read"],
    "other@example.test": ["operator.admin"],
  } satisfies Record<string, OperatorScope[]>;
  const identityChanges: Array<[string, Record<string, OperatorScope[]>, boolean]> = [
    ["another identity added", { ...grants, "new@example.test": ["operator.admin"] }, false],
    [
      "same scopes reordered",
      {
        ...grants,
        "Retained@example.test": ["operator.read", "operator.write", "operator.read"],
      },
      false,
    ],
    ["identity removed", { "other@example.test": grants["other@example.test"] }, true],
    ["identity downgraded", { ...grants, "Retained@example.test": ["operator.read"] }, true],
    ["exact match shadows normalized grant", { ...grants, [identity]: [] }, true],
  ];
  const trustedProxy = {
    userHeader: "x-user",
    requiredHeaders: ["x-forwarded-proto", "x-forwarded-host"],
    allowUsers: ["reader@example.test", "writer@example.test"],
  };
  const unorderedFields: Array<"requiredHeaders" | "allowUsers"> = [
    "requiredHeaders",
    "allowUsers",
  ];

  it.each<AuthPolicyTransition>([
    ...[false, true].map<AuthPolicyTransition>((override) => ({
      name: `startup auth mode override ${override}`,
      initial: { gateway: { auth: { mode: "none" } } },
      next: { gateway: { auth: { mode: "token" } } },
      principal: {
        role: "operator",
        authMethod: "none",
        authModeOverride: override ? "none" : undefined,
      },
      revoked: !override,
    })),
    ...[
      { role: "operator", verifiedIdentity: undefined },
      { role: "node", verifiedIdentity: "other@example.test" },
    ].map<AuthPolicyTransition>((principal) => ({
      name: `${principal.role} without identity-derived scopes`,
      initial: {},
      next: identityConfig({ "other@example.test": ["operator.admin"] }),
      principal,
      revoked: false,
    })),
    ...identityChanges.map<AuthPolicyTransition>(([name, scopes, revoked]) => ({
      name,
      initial: identityConfig(grants),
      next: identityConfig(scopes),
      principal: { role: "operator", verifiedIdentity: identity },
      revoked,
    })),
    ...unorderedFields.map<AuthPolicyTransition>((field) => ({
      name: `trusted-proxy ${field} reordered`,
      initial: { gateway: { auth: { trustedProxy } } },
      next: {
        gateway: {
          auth: { trustedProxy: { ...trustedProxy, [field]: trustedProxy[field].toReversed() } },
        },
      },
      principal: null,
      revoked: false,
    })),
    ...(
      [
        ["operator.admin", "operator.read"],
        ["operator.write", "operator.read", "operator.talk"],
        ["operator.read", "operator.sessions.read"],
        ["operator.sessions.write", "operator.sessions.read"],
      ] satisfies OperatorScope[][]
    ).map<AuthPolicyTransition>((scopes) => ({
      name: `redundant implied identity scopes ${scopes.join(", ")}`,
      initial: identityConfig({ [identity]: scopes }),
      next: identityConfig({ [identity]: [scopes[0]!] }),
      principal: { role: "operator", verifiedIdentity: identity },
      revoked: false,
    })),
    ...[
      "allowUsers",
      "proxy removed",
      "proxy disabled",
      "tailscale disabled",
      "tailscale default removed",
    ].map<AuthPolicyTransition>((change) => {
      const tailscale = change.startsWith("tailscale");
      const initial: OpenClawConfig = {
        gateway: {
          tailscale: { mode: "serve" },
          auth: {
            mode: tailscale ? "token" : "trusted-proxy",
            allowTailscale: change === "tailscale default removed" ? undefined : true,
            trustedProxy: { userHeader: "x-user", allowUsers: [identity] },
          },
        },
      };
      const next = structuredClone(initial);
      if (change === "allowUsers") {
        next.gateway!.auth!.trustedProxy!.allowUsers = ["other@example.test"];
      } else if (change === "proxy removed") {
        delete next.gateway!.auth!.trustedProxy;
      } else if (change === "proxy disabled") {
        next.gateway!.auth!.mode = "token";
      } else if (change === "tailscale default removed") {
        next.gateway!.tailscale!.mode = "off";
      } else {
        next.gateway!.auth!.allowTailscale = false;
      }
      return {
        name: `${change} admission ends`,
        initial,
        next,
        principal: {
          role: "operator",
          authMethod: tailscale ? "tailscale" : "trusted-proxy",
          verifiedIdentity: identity,
        },
        revoked: true,
      };
    }),
  ])("reconciles the admitted grant after $name", ({ initial, next, principal, revoked }) => {
    const client = policyClient(initial, principal);
    const onRevoked = vi.fn();
    onTestFinished(onGatewayPolicyClientInvalidated(client, onRevoked));
    expect(isGatewayAuthGrantCurrent(client.authPolicy, initial)).toBe(true);
    disconnectDisallowedGatewayPolicyClients([client], next);
    expect(client.invalidated).toBe(revoked);
    expect(client.sourceInvalidated).toBe(revoked);
    expect(onRevoked).toHaveBeenCalledTimes(revoked ? 1 : 0);
    expect(client.socket.close).toHaveBeenCalledTimes(revoked ? 1 : 0);
    if (revoked) {
      expect(client.socket.close).toHaveBeenCalledWith(4001, "gateway policy changed");
    }
  });

  it("preserves serialized grants across equivalent scope edits without accepting malformed or revoked grants", () => {
    const policy = {
      generation: "",
      grantGeneration:
        '{"browserOriginAllowed":undefined,"fallbackCredentialGeneration":undefined,"grant":["operator.read","operator.write"],"methodEnabled":true,"proxyUserAllowed":true}',
      role: "operator",
      authMethod: "trusted-proxy" as const,
      verifiedIdentity: identity,
    };
    const next: OpenClawConfig = {
      gateway: {
        auth: {
          mode: "trusted-proxy",
          trustedProxy: { userHeader: "x-user", allowUsers: [identity] },
          identityScopes: { [identity]: ["operator.write"] },
        },
      },
    };
    expect(isGatewayAuthGrantCurrent(policy, next)).toBe(true);
    for (const grantGeneration of [
      "invalid-fingerprint",
      policy.grantGeneration.replace('["operator.read","operator.write"]', "[1]"),
      policy.grantGeneration.replace('"methodEnabled":true', '"methodEnabled":false'),
    ]) {
      expect(isGatewayAuthGrantCurrent({ ...policy, grantGeneration }, next)).toBe(false);
    }
    const revoked = structuredClone(next);
    revoked.gateway!.auth!.identityScopes![identity] = ["operator.read"];
    expect(isGatewayAuthGrantCurrent(policy, revoked)).toBe(false);
  });

  it.each(["retained@example.test", "other@example.test"])(
    "latches an added then removed grant only for its source: %s",
    (changedIdentity) => {
      const client = {
        ...policyClient({}, { role: "operator", verifiedIdentity: identity }),
        authenticatedUserId: identity,
      };
      disconnectDisallowedGatewayPolicyClients(
        [client],
        identityConfig({ [changedIdentity]: ["operator.admin"] }),
      );
      disconnectDisallowedGatewayPolicyClients([client], {});
      expect(client.invalidated).toBe(changedIdentity === identity);
    },
  );
});
