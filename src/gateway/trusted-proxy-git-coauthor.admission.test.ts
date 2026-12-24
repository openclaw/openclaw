import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY,
  gitCoauthorOrganizationPolicy,
} from "../../packages/gateway-protocol/src/schema/git-coauthor-identity.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  getCanonicalUserPreferences,
  setCanonicalUserPreferences,
} from "../state/user-preferences.js";
import { onUserProfilesChanged } from "../state/user-profile-events.js";
import { resolveUserProfileGitHubAttribution } from "../state/user-profile-github-identity.js";
import { ensureCanonicalUserProfileForEmail } from "../state/user-profile-writes.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { authorizeHttpGatewayConnect, resolveGatewayAuth } from "./auth.js";
import { resolveAuthenticatedHttpUserProfile } from "./http-auth-user-profile.js";
import { resolveGatewayConnectProfileAdmission } from "./server/ws-connection/connect-user-profile.js";
import { disposeGatewayDelegationCredentials } from "./trusted-proxy-delegation.js";
import { syncTrustedProxyGitCoauthor } from "./trusted-proxy-git-coauthor.js";

const cfg: OpenClawConfig = {
  gateway: {
    roles: {
      default: "member",
      definitions: {
        member: { sessions: { others: "view" }, agents: "*", scopes: ["operator.read"] },
      },
    },
    auth: {
      mode: "trusted-proxy",
      trustedProxy: {
        userHeader: "x-auth-user",
        gitCoauthor: { nameHeader: "x-credit-name", emailHeader: "x-credit-email" },
      },
    },
  },
};
const policy = gitCoauthorOrganizationPolicy("x-auth-user", {
  nameHeader: "x-credit-name",
  emailHeader: "x-credit-email",
});
const authResult = { ok: true, method: "trusted-proxy" as const, user: "oidc:issuer:alice" };

describe("organization credit through authenticated profile admission", () => {
  it("preserves the OCE profile and requires verified credit and fresh consent", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const dir = mkdtempSync(join(tmpdir(), "oce-credit-admission-"));
      const credentialFile = join(dir, "key");
      const credential = "de".repeat(32);
      const subject = `oce:v1:${"a".repeat(64)}`;
      const mapping = {
        nameHeader: "x-occ-git-coauthor-name",
        emailHeader: "x-occ-git-coauthor-email",
        emailVerifiedHeader: "x-occ-git-coauthor-email-verified",
      };
      const otherMapping = { nameHeader: "x-credit-name", emailHeader: "x-credit-email" };
      const identity = { name: "José 山田", email: "jose@example.test" };
      const assertionPolicy = "oce-git-coauthor:v1";
      const entry = GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY;
      const consent = "git.coauthor.enabled";
      const req = new IncomingMessage(new Socket());
      Object.defineProperty(req.socket, "remoteAddress", { value: "127.0.0.1" });
      req.headers = {
        "x-occ-identity": subject,
        "x-occ-browser-key": credential,
        "x-openclaw-scopes": "operator.sessions.write",
        "x-forwarded-for": "203.0.113.10",
        "x-forwarded-proto": "https",
        "x-credit-name": identity.name,
        "x-credit-email": identity.email,
        "x-occ-git-coauthor-name": identity.name,
        "x-occ-git-coauthor-email": identity.email,
        "x-occ-git-coauthor-email-verified": "true",
      };
      const admit = async (gitCoauthor?: typeof otherMapping) => {
        const authConfig = {
          mode: "trusted-proxy" as const,
          trustedProxy: {
            userHeader: "x-occ-identity",
            allowLoopback: true,
            delegation: { credentialFile },
            gitCoauthor,
          },
        };
        const trustedProxies = ["127.0.0.1"];
        const config = { gateway: { auth: authConfig, trustedProxies } };
        setRuntimeConfigSnapshot(config);
        const result = await authorizeHttpGatewayConnect({
          auth: resolveGatewayAuth({ authConfig }),
          req,
          trustedProxies,
        });
        expect(result).toMatchObject({ ok: true, user: subject });
        const admitted = await resolveAuthenticatedHttpUserProfile({
          req,
          authResult: result,
          cfg: config,
        });
        expect(admitted.authenticatedUserProfile?.profileId).toBeTypeOf("string");
        return admitted.authenticatedUserProfile!;
      };
      try {
        writeFileSync(credentialFile, credential, { mode: 0o600 });
        const { profileId } = await admit();
        const read = async () => (await getCanonicalUserPreferences(profileId))?.entries;
        const oldPolicy = gitCoauthorOrganizationPolicy("x-occ-identity", otherMapping);
        const saved = { "ui.theme": "dark", [consent]: true };
        expect(
          await setCanonicalUserPreferences(
            profileId,
            { ...saved, [entry]: { ...identity, policy: oldPolicy } },
            { trustedProxyGitCoauthor: true },
          ),
        ).toMatchObject({ ok: true });
        const credit = async (organizationDefaults: string) =>
          (await resolveUserProfileGitHubAttribution([profileId], { organizationDefaults })).get(
            profileId,
          );
        expect(await credit(oldPolicy)).toBeNull();
        expect(await admit(otherMapping)).toMatchObject({ profileId });
        expect(await read()).toEqual(saved);
        expect(await admit(mapping)).toMatchObject({ profileId, displayName: "OCE user aaaaaaaa" });
        expect(await read()).toEqual(saved);

        const payload = Buffer.from(JSON.stringify([identity.name, identity.email])).toString(
          "base64url",
        );
        const sign = (owner: string, key = credential) =>
          `v1.${payload}.${createHmac("sha256", Buffer.from(key, "hex"))
            .update(JSON.stringify([assertionPolicy, owner, payload]))
            .digest("hex")}`;
        req.headers["x-occ-git-coauthor-assertion"] = sign(`oce:v1:${"b".repeat(64)}`);
        expect(await admit(mapping)).toMatchObject({ profileId, displayName: "OCE user aaaaaaaa" });
        expect(await read()).toEqual(saved);
        req.headers["x-occ-git-coauthor-assertion"] = sign(subject, "ef".repeat(32));
        expect(await admit(mapping)).toMatchObject({ profileId, displayName: "OCE user aaaaaaaa" });
        expect(await read()).toEqual(saved);
        req.headers["x-occ-git-coauthor-assertion"] = sign(subject);
        expect(await admit(otherMapping)).toMatchObject({
          profileId,
          displayName: "OCE user aaaaaaaa",
        });
        expect(await read()).toEqual(saved);
        expect(await admit(mapping)).toMatchObject({ profileId, displayName: identity.name });
        expect(await read()).toEqual({
          ...saved,
          [consent]: false,
          [entry]: { ...identity, policy: assertionPolicy },
        });
        expect(await credit(assertionPolicy)).toBeNull();

        expect(await setCanonicalUserPreferences(profileId, { [consent]: true })).toMatchObject({
          ok: true,
        });
        expect(await admit(mapping)).toMatchObject({ profileId, displayName: identity.name });
        expect(await read()).toEqual({
          ...saved,
          [entry]: { ...identity, policy: assertionPolicy },
        });
        expect(await credit(assertionPolicy)).toMatchObject(identity);
      } finally {
        req.destroy();
        disposeGatewayDelegationCredentials();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it.each(["http", "websocket"] as const)(
    "admits %s sign-in with 128 saved user preferences while synchronizing organization credit",
    async (transport) => {
      await withOpenClawTestState({ scenario: "minimal" }, async () => {
        setRuntimeConfigSnapshot(cfg);
        const profile = await ensureCanonicalUserProfileForEmail(authResult.user);
        const saved = {
          ...Object.fromEntries(
            Array.from({ length: 127 }, (_, index) => [`saved-${index}`, index]),
          ),
          "git.coauthor.enabled": false,
        };
        for (let start = 0; start < 128; start += 32) {
          expect(
            await setCanonicalUserPreferences(
              profile.id,
              Object.fromEntries(Object.entries(saved).slice(start, start + 32)),
            ),
          ).toMatchObject({ ok: true });
        }
        const req = new IncomingMessage(new Socket());
        req.headers = { "x-credit-name": "Alice Example", "x-credit-email": "alice@example.test" };
        const admit = async (nextTransport: typeof transport = transport) => {
          if (nextTransport === "http") {
            const admitted = await resolveAuthenticatedHttpUserProfile({ req, authResult, cfg });
            return admitted.authenticatedUserProfile?.profileId;
          }
          const admitted = await resolveGatewayConnectProfileAdmission({
            context: {
              configSnapshot: cfg,
              handler: {
                connId: "credit-full-preferences",
                logWsControl: createSubsystemLogger("test/credit-admission"),
                close: vi.fn(),
              },
              markHandshakeFailure: vi.fn(),
              sendHandshakeErrorResponse: vi.fn(),
              releasePendingNodePairingCleanup: async () => {},
            },
            state: { authResult, authMethod: "trusted-proxy", role: "operator" },
            ownerProfileExpected: false,
            connectionScopes: ["operator.read"],
            authenticatedUserId: authResult.user,
            requestHeaders: req.headers,
            resolveAuthenticatedGitHubIdentity: undefined,
          });
          return admitted.ok ? admitted.prepared?.profile.profileId : undefined;
        };
        const read = async () => (await getCanonicalUserPreferences(profile.id))!.entries;
        try {
          expect(await admit()).toBe(profile.id);
          expect(await read()).toEqual({
            ...saved,
            [GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY]: {
              name: "Alice Example",
              email: "alice@example.test",
              policy,
            },
          });
          expect(
            await setCanonicalUserPreferences(profile.id, { "saved-128": true }),
          ).toMatchObject({
            ok: false,
            error: { code: "profile-key-limit", limit: 128, currentCount: 128 },
          });
          expect(
            await setCanonicalUserPreferences(profile.id, { "git.coauthor.enabled": true }),
          ).toMatchObject({ ok: true });
          const consented = { ...saved, "git.coauthor.enabled": true };
          req.headers = {
            "x-credit-name": "Alice Updated",
            "x-credit-email": "updated@example.test",
          };
          expect(await admit(transport === "http" ? "websocket" : "http")).toBe(profile.id);
          expect(await read()).toEqual({
            ...consented,
            [GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY]: {
              name: "Alice Updated",
              email: "updated@example.test",
              policy,
            },
          });
          req.headers = {};
          expect(await admit()).toBe(profile.id);
          expect(await read()).toEqual(consented);
        } finally {
          req.destroy();
        }
      });
    },
  );

  it("imports defaults when a GitHub-backed profile would otherwise be deferred", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const config: OpenClawConfig = { gateway: { auth: cfg.gateway?.auth } };
      setRuntimeConfigSnapshot(config);
      const profile = await ensureCanonicalUserProfileForEmail(authResult.user);
      const connected = await resolveGatewayConnectProfileAdmission({
        context: {
          configSnapshot: config,
          handler: {
            connId: "credit-deferred-admission",
            logWsControl: createSubsystemLogger("test/credit-admission"),
            close: vi.fn(),
          },
          markHandshakeFailure: vi.fn(),
          sendHandshakeErrorResponse: vi.fn(),
          releasePendingNodePairingCleanup: async () => {},
        },
        state: { authResult, authMethod: "trusted-proxy", role: "operator" },
        ownerProfileExpected: false,
        connectionScopes: ["operator.read"],
        authenticatedUserId: authResult.user,
        requestHeaders: {
          "x-credit-name": "Alice Example",
          "x-credit-email": "alice@example.test",
        },
        resolveAuthenticatedGitHubIdentity: async () => ({
          profileId: profile.id,
          updatedAt: profile.updatedAt,
        }),
      });
      expect(connected.ok && connected.prepared?.profile.profileId).toBe(profile.id);
      expect((await getCanonicalUserPreferences(profile.id))?.entries).toMatchObject({
        [GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY]: {
          name: "Alice Example",
          email: "alice@example.test",
        },
      });
    });
  });
});

it("publishes profile invalidation for changed and cleared proxy details only", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    setRuntimeConfigSnapshot(cfg);
    const profile = await ensureCanonicalUserProfileForEmail(authResult.user);
    const changed = vi.fn();
    const stop = onUserProfilesChanged(changed);
    const params = {
      authConfig: cfg.gateway?.auth,
      authResult,
      profileId: profile.id,
      headers: { "x-credit-name": "Alice Example", "x-credit-email": "alice@example.test" },
    };
    try {
      await syncTrustedProxyGitCoauthor(params);
      expect(changed).toHaveBeenCalledTimes(1);
      await syncTrustedProxyGitCoauthor(params);
      expect(changed).toHaveBeenCalledTimes(1);
      await syncTrustedProxyGitCoauthor({ ...params, headers: {} });
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      stop();
    }
  });
});

it("imports admitted proxy credit, preserves unrelated sign-ins and clears invalid claims", async () => {
  const authConfig = {
    mode: "trusted-proxy" as const,
    trustedProxy: {
      userHeader: "x-occ-identity",
      gitCoauthor: {
        nameHeader: "x-credit-name",
        emailHeader: "x-credit-email",
        emailVerifiedHeader: "x-credit-email-verified",
      },
    },
  };
  const headers = {
    "x-credit-name": "Alice Example",
    "x-credit-email": "alice@example.test",
    "x-credit-email-verified": "true",
  };

  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const profile = await ensureCanonicalUserProfileForEmail(authResult.user);
    const params = { authConfig, authResult, headers, profileId: profile.id };
    const read = async () =>
      (await getCanonicalUserPreferences(profile.id))?.entries[
        GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY
      ];
    const identity = {
      name: "Alice Example",
      email: "alice@example.test",
      policy: gitCoauthorOrganizationPolicy(
        authConfig.trustedProxy.userHeader,
        authConfig.trustedProxy.gitCoauthor,
      ),
    };
    await syncTrustedProxyGitCoauthor({
      ...params,
      headers: {
        ...headers,
        "x-credit-name": " Alice Example ",
        "x-credit-email": " ALICE@example.test ",
      },
    });
    expect(await read()).toEqual(identity);
    await syncTrustedProxyGitCoauthor({ ...params, authResult: { ok: true, method: "token" } });
    expect(await read()).toEqual(identity);
    await syncTrustedProxyGitCoauthor({ ...params, authConfig: undefined });
    expect(await read()).toEqual(identity);

    for (const claims of [
      { ...headers, "x-credit-name": "" },
      { ...headers, "x-credit-email": "" },
      { ...headers, "x-credit-name": "Alice\nCo-authored-by: Mallory" },
      { ...headers, "x-credit-name": "Alice\u2028Other" },
      { ...headers, "x-credit-name": "Alice\u2029Other" },
      { ...headers, "x-credit-name": "Alice <Other>" },
      { ...headers, "x-credit-email": "alice@example.test\nOther" },
      { ...headers, "x-credit-email": "Alice <alice@example.test>" },
      { ...headers, "x-credit-email": "alice@example.test>" },
      { ...headers, "x-credit-email-verified": "false" },
      { ...headers, "x-credit-email-verified": undefined },
      { ...headers, "x-credit-email": ["alice@example.test", "mallory@example.test"] },
    ]) {
      await syncTrustedProxyGitCoauthor(params);
      expect(await read()).toEqual(identity);
      await syncTrustedProxyGitCoauthor({ ...params, headers: claims });
      expect(await read(), JSON.stringify(claims)).toBeUndefined();
    }

    const assertedMapping = { nameHeader: "x-credit-name", emailHeader: "x-credit-email" };
    await syncTrustedProxyGitCoauthor({
      ...params,
      authConfig: {
        ...authConfig,
        trustedProxy: { ...authConfig.trustedProxy, gitCoauthor: assertedMapping },
      },
      headers: { "x-credit-name": "Alice Example", "x-credit-email": "alice@example.test" },
    });
    expect(await read()).toEqual({
      ...identity,
      policy: gitCoauthorOrganizationPolicy(authConfig.trustedProxy.userHeader, assertedMapping),
    });
  });
});
