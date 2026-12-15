import { beforeEach, expect, it, vi } from "vitest";
import { defaultPayload } from "../../infra/gateway-state-owner-record.js";
import { acquireGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import { runSqliteImmediateTransactionSync } from "../../infra/sqlite-transaction.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { captureMcpAuthProfileAuthorization } from "../mcp-auth-profile-authorization.js";
import { enrollAuthProfileAuthorizationInDatabase as enroll } from "./authorization-enrollment.js";
import { readAuthProfileAuthorizationLifetimes as lifetimes } from "./authorization-lifetime.js";
import { prepareAuthProfileAuthorizationRefresh } from "./authorization-observation.js";
import { setAuthProfileDisplayName } from "./display-name.js";
import {
  removeAuthProfilesAcrossOwnerStores,
  upsertAuthProfileWithLockOrThrow as upsert,
} from "./profiles.js";
import { refreshRuntimeAuthProfileStoreSources } from "./runtime-snapshots.js";
import { prepareAgentAuthProfileRowsRead } from "./sqlite-read.js";
import {
  inspectPersistedAuthProfileStoreRaw as inspectStore,
  readPersistedAuthProfileStoreRaw as readStore,
  resolveAuthProfileDatabasePath,
  runAuthProfileWriteTransaction as withTransaction,
  writePersistedAuthProfileStoreRaw as writeStore,
} from "./sqlite.js";
import { createAuthOwnerTestFixtures } from "./store-state-owner.test-support.js";
import type { OAuthCredential } from "./types.js";

function accessOnlyOAuth(credential: Omit<OAuthCredential, "refresh">): OAuthCredential {
  return credential as OAuthCredential;
}

const { seedRoot, apiKey } = createAuthOwnerTestFixtures();
let root: Awaited<ReturnType<typeof seedRoot>>;
beforeEach(async () => {
  root = await seedRoot("before");
  vi.stubEnv("OPENCLAW_STATE_DIR", root.stateDir);
  vi.stubEnv("OPENCLAW_AGENT_DIR", undefined);
});
function enrollLocal(agentDir: string, expected?: ReturnType<typeof inspectStore>) {
  return withTransaction(agentDir, (database) =>
    enroll(database.db, "agent", {
      profileId: "local",
      expected: expected ?? inspectStore(agentDir, database),
    }),
  );
}
const replaceLocal = (key: string) =>
  upsert({ agentDir: root.agentDir, profileId: "local", credential: apiKey(key) });

it("preserves an enrolled grant across a display-only update but not credential replacement", async () => {
  enrollLocal(root.agentDir);
  const before = lifetimes(readStore(root.agentDir));
  expect(before.local).toEqual(expect.any(String));
  const rename = (displayName: string | null) =>
    setAuthProfileDisplayName({
      agentDir: root.agentDir,
      profileId: "local",
      displayName,
      preserveStateProfileIds: [],
    });
  expect(await rename("Label")).toBe("saved");
  expect(lifetimes(readStore(root.agentDir))).toEqual(before);
  expect(await rename(null)).toBe("saved");
  expect(lifetimes(readStore(root.agentDir))).toEqual(before);
  await replaceLocal("replacement");
  expect(lifetimes(readStore(root.agentDir)).local).not.toBe(before.local);
});

it("refuses stale worker enrollment without changing a newer credential", async () => {
  const expected = inspectStore(root.agentDir);
  await replaceLocal("after");
  const before = readStore(root.agentDir);
  expect(() => enrollLocal(root.agentDir, expected)).toThrow(
    "changed before authorization enrollment",
  );
  expect(readStore(root.agentDir)).toEqual(before);
});

it.each(["commit", "rollback", "unknown", "autocommit"] as const)(
  "settles raw credential writes through their native owner (%s)",
  async (outcome) => {
    const ownerLease = acquireGatewayStateOwner({
      databasePath: root.sharedPath,
      payload: { ...defaultPayload(root.sharedPath), role: "gateway" },
    });
    let disposeAuthority: (() => void) | undefined;
    try {
      const authority = await captureMcpAuthProfileAuthorization({
        profileId: "local",
        agentDir: root.agentDir,
        assertCurrent() {},
      });
      disposeAuthority = authority.dispose;
      const before = readStore(root.agentDir);
      const database = withTransaction(root.agentDir, (owner) => owner);
      const payload = { version: 1, profiles: { local: apiKey("replacement") } };
      const failure = new Error("fixture native settlement failed");
      const write = () => writeStore(payload, root.agentDir, database);
      const transaction = () =>
        runSqliteImmediateTransactionSync(
          database.db,
          () => {
            runSqliteImmediateTransactionSync(database.db, write);
            expect(authority.assertCurrent).not.toThrow();
            if (outcome === "rollback") {
              throw failure;
            }
          },
          {
            withCommit(commit) {
              commit();
              if (outcome === "unknown") {
                throw failure;
              }
            },
          },
        );
      if (outcome === "autocommit") {
        write();
      } else if (outcome === "rollback" || outcome === "unknown") {
        expect(transaction).toThrow(failure);
      } else {
        transaction();
      }
      if (outcome === "rollback") {
        expect(readStore(root.agentDir)).toEqual(before);
        expect(authority.assertCurrent).not.toThrow();
        await authority.revalidate();
        return;
      }
      const code =
        outcome === "unknown" ? "MCP_AUTHORIZATION_UNAVAILABLE" : "MCP_AUTHORIZATION_RETIRED";
      expect(authority.assertCurrent).toThrow(expect.objectContaining({ code }));
      expect(readStore(root.agentDir)).toMatchObject(payload);
      if (outcome === "unknown") {
        expect(database.db.isOpen).toBe(false);
        await expect(authority.revalidate()).rejects.toMatchObject({ code });
      }
    } finally {
      disposeAuthority?.();
      closeOpenClawAgentDatabasesForTest();
      await closeStateDatabaseForTest();
      ownerLease.release();
    }
  },
);

it("retains enrollment tombstones through canonical removal and ignores replayed metadata", async () => {
  const lifetime = () => lifetimes(readStore(root.agentDir)).local;
  const raw = enrollLocal(root.agentDir).raw;
  const before = lifetime();
  expect(before).toBeTruthy();
  expect(
    await removeAuthProfilesAcrossOwnerStores({
      agentDir: root.agentDir,
      profileIds: ["local"],
    }),
  ).toBe(true);
  const removed = lifetime();
  expect(removed).toBeTruthy();
  expect(removed).not.toBe(before);
  await replaceLocal("before-local");
  const restored = lifetime();
  expect([before, removed]).not.toContain(restored);
  writeStore(raw, root.agentDir);
  expect(lifetime()).toBe(restored);
});

it("preserves authorization lifetime only for explicit same-account access-only OAuth renewals and respects write-settlement ordering", async () => {
  const profileId = "google:broker-account";
  const ownerLease = acquireGatewayStateOwner({
    databasePath: root.sharedPath,
    payload: { ...defaultPayload(root.sharedPath), role: "gateway" },
  });
  let disposeAuthority: (() => void) | undefined;
  try {
    const initial = accessOnlyOAuth({
      type: "oauth",
      provider: "google",
      access: "access-token-hour-1",
      expires: Date.now() + 60_000,
      accountId: "acct-broker-1",
      email: "user@example.com",
    });
    await upsert({ agentDir: root.agentDir, profileId, credential: initial });
    const authority = await captureMcpAuthProfileAuthorization({
      profileId,
      agentDir: root.agentDir,
      assertCurrent() {},
    });
    disposeAuthority = authority.dispose;
    const before = lifetimes(readStore(root.agentDir))[profileId];
    expect(before).toEqual(expect.any(String));

    const renewed = {
      ...initial,
      access: "access-token-hour-2",
      expires: Date.now() + 3_600_000,
    };
    await upsert({
      agentDir: root.agentDir,
      profileId,
      credential: renewed,
      continueAccessOnlyOAuthAuthorization: true,
    });
    expect(lifetimes(readStore(root.agentDir))[profileId]).toBe(before);
    expect(authority.assertCurrent).not.toThrow();
    await authority.revalidate();

    const dbPath = resolveAuthProfileDatabasePath(root.agentDir);
    const staleRefresh = prepareAuthProfileAuthorizationRefresh(dbPath);
    expect(staleRefresh).toBeDefined();
    const preReplacementRaw = readStore(root.agentDir);

    await refreshRuntimeAuthProfileStoreSources();
    const reader = await prepareAgentAuthProfileRowsRead({
      databasePath: dbPath,
      env: process.env,
      source: "canonical",
    });
    try {
      await reader.read();
    } finally {
      await reader.dispose();
    }
    expect(authority.assertCurrent).not.toThrow();

    await upsert({
      agentDir: root.agentDir,
      profileId,
      credential: { ...renewed, access: "access-token-hour-3", expires: Date.now() + 7_200_000 },
    });
    expect(lifetimes(readStore(root.agentDir))[profileId]).not.toBe(before);
    expect(authority.assertCurrent).toThrow(
      expect.objectContaining({ code: "MCP_AUTHORIZATION_RETIRED" }),
    );

    staleRefresh!(preReplacementRaw);
    expect(authority.assertCurrent).toThrow(
      expect.objectContaining({ code: "MCP_AUTHORIZATION_RETIRED" }),
    );
  } finally {
    disposeAuthority?.();
    closeOpenClawAgentDatabasesForTest();
    await closeStateDatabaseForTest();
    ownerLease.release();
  }
});

it("retires authorization on ambiguous renewal identity, account switch, identical upsert, or refreshable OAuth grant", async () => {
  const profileId = "google:broker-account";
  const initial = accessOnlyOAuth({
    type: "oauth",
    provider: "google",
    access: "access-token-1",
    expires: Date.now() + 60_000,
    accountId: "acct-a",
    email: "a@example.com",
  });
  await upsert({ agentDir: root.agentDir, profileId, credential: initial });
  withTransaction(root.agentDir, (database) =>
    enroll(database.db, "agent", {
      profileId,
      expected: inspectStore(root.agentDir, database),
    }),
  );
  const first = lifetimes(readStore(root.agentDir))[profileId];
  expect(first).toEqual(expect.any(String));

  await upsert({
    agentDir: root.agentDir,
    profileId,
    credential: accessOnlyOAuth({
      type: "oauth",
      provider: "google",
      access: "access-token-email-only",
      expires: Date.now() + 120_000,
      email: "a@example.com",
    }),
    continueAccessOnlyOAuthAuthorization: true,
  });
  const afterAmbiguous = lifetimes(readStore(root.agentDir))[profileId];
  expect(afterAmbiguous).not.toBe(first);

  const acctBCredential = {
    ...initial,
    access: "access-token-2",
    expires: Date.now() + 180_000,
    accountId: "acct-b",
    email: "b@example.com",
  };
  await upsert({
    agentDir: root.agentDir,
    profileId,
    credential: acctBCredential,
    continueAccessOnlyOAuthAuthorization: true,
  });
  const second = lifetimes(readStore(root.agentDir))[profileId];
  expect(second).not.toBe(afterAmbiguous);

  const reEnroll = (id: string) => {
    withTransaction(root.agentDir, (database) =>
      enroll(database.db, "agent", {
        profileId: id,
        expected: inspectStore(root.agentDir, database),
      }),
    );
    const lifetime = lifetimes(readStore(root.agentDir))[id];
    expect(lifetime).toEqual(expect.any(String));
    return lifetime!;
  };

  await upsert({
    agentDir: root.agentDir,
    profileId,
    credential: acctBCredential,
    continueAccessOnlyOAuthAuthorization: true,
  });
  expect(lifetimes(readStore(root.agentDir))[profileId]).not.toBe(second);

  const beforeExpiryOnly = reEnroll(profileId);
  await upsert({
    agentDir: root.agentDir,
    profileId,
    credential: {
      ...acctBCredential,
      expires: acctBCredential.expires + 120_000,
    },
    continueAccessOnlyOAuthAuthorization: true,
  });
  expect(lifetimes(readStore(root.agentDir))[profileId]).not.toBe(beforeExpiryOnly);

  const beforeShortened = reEnroll(profileId);
  await upsert({
    agentDir: root.agentDir,
    profileId,
    credential: {
      ...acctBCredential,
      access: "access-token-2-shortened",
      expires: acctBCredential.expires + 60_000,
    },
    continueAccessOnlyOAuthAuthorization: true,
  });
  expect(lifetimes(readStore(root.agentDir))[profileId]).not.toBe(beforeShortened);

  const expiredId = "google:expired-broker";
  await upsert({
    agentDir: root.agentDir,
    profileId: expiredId,
    credential: {
      ...acctBCredential,
      access: "access-token-expired",
      expires: Date.now() - 5_000,
    },
  });
  const expiredBefore = reEnroll(expiredId);
  await upsert({
    agentDir: root.agentDir,
    profileId: expiredId,
    credential: {
      ...acctBCredential,
      access: "access-token-after-expiry",
      expires: Date.now() + 600_000,
    },
    continueAccessOnlyOAuthAuthorization: true,
  });
  expect(lifetimes(readStore(root.agentDir))[expiredId]).not.toBe(expiredBefore);

  const refreshableId = "google:interactive";
  const refreshable = {
    type: "oauth" as const,
    provider: "google",
    access: "refreshable-access-1",
    refresh: "refresh-token-1",
    expires: Date.now() + 60_000,
    accountId: "acct-b",
    email: "b@example.com",
  };
  await upsert({ agentDir: root.agentDir, profileId: refreshableId, credential: refreshable });
  withTransaction(root.agentDir, (database) =>
    enroll(database.db, "agent", {
      profileId: refreshableId,
      expected: inspectStore(root.agentDir, database),
    }),
  );
  const refreshBefore = lifetimes(readStore(root.agentDir))[refreshableId];
  expect(refreshBefore).toEqual(expect.any(String));
  await upsert({
    agentDir: root.agentDir,
    profileId: refreshableId,
    credential: {
      ...refreshable,
      access: "refreshable-access-2",
      expires: Date.now() + 180_000,
    },
    continueAccessOnlyOAuthAuthorization: true,
  });
  expect(lifetimes(readStore(root.agentDir))[refreshableId]).not.toBe(refreshBefore);

  const blankRefreshId = "google:blank-refresh";
  const blankRefreshBase = accessOnlyOAuth({
    type: "oauth",
    provider: "google",
    access: "blank-refresh-1",
    expires: Date.now() + 60_000,
    accountId: "acct-blank",
    email: "blank@example.com",
  });
  await upsert({
    agentDir: root.agentDir,
    profileId: blankRefreshId,
    credential: blankRefreshBase,
  });
  const blankRefreshBefore = reEnroll(blankRefreshId);
  await upsert({
    agentDir: root.agentDir,
    profileId: blankRefreshId,
    credential: {
      ...blankRefreshBase,
      access: "blank-refresh-2",
      refresh: "   ",
      copyToAgents: true,
      expires: Date.now() + 180_000,
    },
    continueAccessOnlyOAuthAuthorization: true,
  });
  expect(lifetimes(readStore(root.agentDir))[blankRefreshId]).not.toBe(blankRefreshBefore);

  const successiveId = "google:successive-broker";
  const successiveBase = accessOnlyOAuth({
    type: "oauth",
    provider: "google",
    access: "successive-1",
    expires: Date.now() + 60_000,
    accountId: "acct-successive",
    email: "alice@example.com",
  });
  await upsert({ agentDir: root.agentDir, profileId: successiveId, credential: successiveBase });
  const successiveLifetime = reEnroll(successiveId);
  await upsert({
    agentDir: root.agentDir,
    profileId: successiveId,
    credential: accessOnlyOAuth({
      type: "oauth",
      provider: "google",
      access: "successive-2",
      expires: Date.now() + 180_000,
      accountId: "acct-successive",
    }),
    continueAccessOnlyOAuthAuthorization: true,
  });
  expect(lifetimes(readStore(root.agentDir))[successiveId]).toBe(successiveLifetime);
  const afterOmittedEmail = readStore(root.agentDir) as {
    profiles?: Record<string, { email?: string }>;
  };
  expect(afterOmittedEmail.profiles?.[successiveId]?.email).toBe("alice@example.com");

  await upsert({
    agentDir: root.agentDir,
    profileId: successiveId,
    credential: accessOnlyOAuth({
      type: "oauth",
      provider: "google",
      access: "successive-3",
      expires: Date.now() + 300_000,
      accountId: "acct-successive",
      email: "bob@example.com",
    }),
    continueAccessOnlyOAuthAuthorization: true,
  });
  expect(lifetimes(readStore(root.agentDir))[successiveId]).not.toBe(successiveLifetime);

  const oidcId = "google:oidc-broker";
  const oidcBase = accessOnlyOAuth({
    type: "oauth",
    provider: "google",
    access: "oidc-1",
    expires: Date.now() + 60_000,
    issuer: "https://idp.example.com",
    clientId: "oidc-client",
    accountId: "acct-oidc",
    email: "alice@example.com",
  });
  await upsert({ agentDir: root.agentDir, profileId: oidcId, credential: oidcBase });
  const oidcLifetime = reEnroll(oidcId);
  await upsert({
    agentDir: root.agentDir,
    profileId: oidcId,
    credential: accessOnlyOAuth({
      type: "oauth",
      provider: "google",
      access: "oidc-2",
      expires: Date.now() + 180_000,
      issuer: "https://idp.example.com",
      clientId: "oidc-client",
      accountId: "acct-oidc",
    }),
    continueAccessOnlyOAuthAuthorization: true,
  });
  expect(lifetimes(readStore(root.agentDir))[oidcId]).toBe(oidcLifetime);
  await upsert({
    agentDir: root.agentDir,
    profileId: oidcId,
    credential: accessOnlyOAuth({
      type: "oauth",
      provider: "google",
      access: "oidc-3",
      expires: Date.now() + 300_000,
      issuer: "https://idp.example.com",
      clientId: "oidc-client",
      accountId: "acct-oidc",
      email: "bob@example.com",
    }),
    continueAccessOnlyOAuthAuthorization: true,
  });
  expect(lifetimes(readStore(root.agentDir))[oidcId]).not.toBe(oidcLifetime);
});

it("skips authorization refresh lookup when no observations exist without probing the filesystem", () => {
  expect(prepareAuthProfileAuthorizationRefresh("/nonexistent/auth.sqlite")).toBeUndefined();
});
