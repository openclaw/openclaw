import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createFailedOAuthRefreshFence,
  createOAuthRefreshFence,
} from "../../../agents/auth-profiles/oauth-refresh-marker.js";
import { SHARED_AUTH_STORE_STATE_KEY } from "../../../agents/auth-profiles/path-resolve.js";
import {
  coercePersistedAuthProfileStore,
  loadPersistedAuthProfileStore,
} from "../../../agents/auth-profiles/persisted.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../../../agents/auth-profiles/runtime-snapshots.js";
import {
  resolveAuthProfileDatabasePath,
  writePersistedAuthProfileStoreRaw,
} from "../../../agents/auth-profiles/sqlite.js";
import { saveAuthProfileStore } from "../../../agents/auth-profiles/store-runtime.js";
import type { AuthProfileStore, OAuthCredential } from "../../../agents/auth-profiles/types.js";
import { writeConfigMachineState } from "../../../state/config-machine-state-write.js";
import { captureEnv } from "../../../test-utils/env.js";
import { cleanupSessionStateForTest } from "../../../test-utils/session-state-cleanup.js";
import { resolveLegacyAuthProfilesPath as resolveAuthStorePath } from "../../doctor-auth-legacy-paths.js";
import { beginDoctorMaintenance } from "../../doctor-maintenance.js";
import {
  collectStaleOAuthProfileShadowWarnings,
  repairStaleOAuthProfileShadows,
  scanStaleOAuthProfileShadows,
} from "./stale-oauth-profile-shadows.js";

function oauthCredential(overrides: Partial<OAuthCredential>): OAuthCredential {
  return {
    type: "oauth",
    provider: "anthropic",
    access: "access",
    refresh: "refresh",
    expires: Date.now() + 60 * 60 * 1000,
    ...overrides,
  };
}

function storeWith(profileId: string, overrides: Partial<OAuthCredential>): AuthProfileStore {
  return {
    version: 1,
    profiles: { [profileId]: oauthCredential(overrides) },
  };
}

const oauthRef = {
  source: "openclaw-credentials",
  provider: "openai-codex",
  id: "0123456789abcdef0123456789abcdef",
} as const;

function openaiJwt(payload: Record<string, unknown>): string {
  const encode = (value: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  return `${encode({ alg: "none", typ: "JWT" })}.${encode(payload)}.sig`;
}

function shadowStore(
  profileId: string,
  now: number,
  role: "main" | "child",
  overrides: Partial<OAuthCredential> = {},
): AuthProfileStore {
  return storeWith(profileId, {
    provider: profileId.split(":")[0],
    access: `${role}-access`,
    refresh: `${role}-refresh`,
    expires: now + (role === "main" ? 3_600_000 : -60_000),
    accountId: "acct-shared",
    ...overrides,
  });
}

async function writeRawAuthStore(agentDir: string, store: unknown): Promise<void> {
  const profiles =
    typeof store === "object" && store !== null && "profiles" in store
      ? (store.profiles as Record<string, unknown>)
      : {};
  const hasLegacySidecarRef = Object.values(profiles).some(
    (profile) => typeof profile === "object" && profile !== null && "oauthRef" in profile,
  );
  if (hasLegacySidecarRef) {
    const authPath = resolveAuthStorePath(agentDir);
    await fs.mkdir(path.dirname(authPath), { recursive: true });
    await fs.writeFile(authPath, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  }
  const canonical = coercePersistedAuthProfileStore(store);
  if (canonical) {
    saveAuthProfileStore(canonical, agentDir, {
      filterExternalAuthProfiles: false,
      syncExternalCli: false,
    });
  }
}

describe("stale OAuth profile shadow doctor repair", () => {
  const envSnapshot = captureEnv(["OPENCLAW_AGENT_DIR", "OPENCLAW_STATE_DIR", "OPENCLAW_HOME"]);
  let tempRoot = "";
  let stateDir = "";
  let childAgentDir = "";
  let now = 0;

  beforeEach(async () => {
    clearRuntimeAuthProfileStoreSnapshots();
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-stale-oauth-shadow-"));
    stateDir = path.join(tempRoot, "state");
    childAgentDir = path.join(stateDir, "agents", "telegram", "agent");
    now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    process.env.OPENCLAW_STATE_DIR = stateDir;
    process.env.OPENCLAW_HOME = stateDir;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    clearRuntimeAuthProfileStoreSnapshots();
    try {
      await cleanupSessionStateForTest({ stateDir, rootPath: tempRoot });
    } finally {
      envSnapshot.restore();
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  it("does not classify a cross-tenant GitHub Copilot profile as a removable shadow", async () => {
    const profileId = "github-copilot:default";
    await writeRawAuthStore(
      childAgentDir,
      shadowStore(profileId, now, "child", { enterpriseUrl: "acme.ghe.com", accountId: undefined }),
    );
    saveAuthProfileStore(
      shadowStore(profileId, now, "main", {
        enterpriseUrl: "other.ghe.com",
        accountId: "acct-main",
      }),
    );

    const { hits } = await scanStaleOAuthProfileShadows({ cfg: {}, now });

    expect(hits).toHaveLength(0);
    await expect(repairStaleOAuthProfileShadows({ cfg: {} })).resolves.toEqual({
      changes: [],
      warnings: [],
    });
    expect(loadPersistedAuthProfileStore(childAgentDir)?.profiles[profileId]).toBeDefined();
  });

  it("uses the injected env for the main auth store", async () => {
    const profileId = "anthropic:default";
    const injectedStateDir = path.join(tempRoot, "injected-state");
    const injectedEnv = {
      ...process.env,
      OPENCLAW_STATE_DIR: injectedStateDir,
      OPENCLAW_HOME: injectedStateDir,
    };
    saveAuthProfileStore(
      storeWith(profileId, {
        expires: now + 60 * 60 * 1000,
        accountId: "acct-process-env",
      }),
      undefined,
    );
    await writeRawAuthStore(
      path.join(injectedStateDir, "agents", "main", "agent"),
      shadowStore(profileId, now, "main", { accountId: "acct-injected-env" }),
    );
    const injectedChildDir = path.join(injectedStateDir, "agents", "telegram", "agent");
    await writeRawAuthStore(
      injectedChildDir,
      shadowStore(profileId, now, "child", { accountId: "acct-injected-env" }),
    );

    const { hits } = await scanStaleOAuthProfileShadows({ cfg: {}, env: injectedEnv, now });

    expect(hits).toEqual([
      expect.objectContaining({
        authPath: resolveAuthProfileDatabasePath(injectedChildDir),
        profileId,
      }),
    ]);
  });

  it("retires only the stale main-agent copy after shared auth moves to the state database", async () => {
    writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location: "state-db" });
    const mainDir = path.join(stateDir, "agents", "main", "agent");
    const profileId = "openai:default";
    const aliceAccess = openaiJwt({
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct-shared",
        chatgpt_user_id: "user-alice",
      },
    });
    const shared = shadowStore(profileId, now, "main", { access: aliceAccess });
    const local = shadowStore(profileId, now, "child", { access: aliceAccess });
    const unidentified = oauthCredential({
      provider: "openai",
      access: "private-access",
      refresh: "private-refresh",
    });
    const privateLogins = {
      "openai:work": { ...unidentified, accountId: "other", expires: now - 1 },
      "openai:unknown": unidentified,
      "openai:expired": { ...unidentified, expires: now - 1 },
    };
    for (const [id, credential] of Object.entries(privateLogins)) {
      shared.profiles[id] = oauthCredential({ provider: "openai", accountId: "work" });
      local.profiles[id] = credential;
    }
    local.order = { openai: [profileId, ...Object.keys(privateLogins)] };
    writePersistedAuthProfileStoreRaw(shared);
    writePersistedAuthProfileStoreRaw(local, mainDir);

    const { hits } = await scanStaleOAuthProfileShadows({ cfg: {}, now });
    expect(hits).toEqual([expect.objectContaining({ agentDir: mainDir, profileId })]);
    expect(loadPersistedAuthProfileStore(mainDir)?.profiles).toEqual(local.profiles);
    const result = await repairStaleOAuthProfileShadows({ cfg: {} });
    expect(result.warnings).toEqual([]);
    expect(result.changes).toHaveLength(1);
    expect(loadPersistedAuthProfileStore(mainDir)?.profiles).toEqual(privateLogins);
    expect(loadPersistedAuthProfileStore()?.profiles).toEqual(shared.profiles);
  });

  it("keeps a local OAuth login when the newer shared login has narrower flow or scopes", async () => {
    writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location: "state-db" });
    const mainDir = path.join(stateDir, "agents", "main", "agent");
    const chatProfileId = "openai:chat";
    const scopedProfileId = "openai:scoped";
    const replaceableProfileId = "openai:replaceable";
    const baseIdentity = {
      provider: "openai",
      issuer: "https://auth.example.test",
      clientId: "client-1",
      accountId: "acct-shared",
    };
    const localChat = oauthCredential({
      ...baseIdentity,
      access: "local-chat-access",
      refresh: "local-chat-refresh",
      expires: now + 1_800_000,
      authFlow: "chatgpt-token-sharing",
      grantedScope: "openid resource.invoke chatgpt.tokens.use.direct",
    });
    const localScoped = oauthCredential({
      ...baseIdentity,
      access: "local-scoped-access",
      refresh: "local-scoped-refresh",
      expires: now + 1_800_000,
      authFlow: "chatgpt-token-sharing",
      grantedScope: "openid resource.invoke chatgpt.tokens.use.direct",
    });
    const localReplaceable = oauthCredential({
      ...baseIdentity,
      access: "local-old-access",
      refresh: "local-old-refresh",
      expires: now + 1_800_000,
      authFlow: "chatgpt-token-sharing",
      grantedScope: "openid resource.invoke",
    });
    writePersistedAuthProfileStoreRaw({
      version: 1,
      profiles: {
        [chatProfileId]: oauthCredential({
          ...baseIdentity,
          access: "shared-identity-access",
          refresh: "shared-identity-refresh",
          expires: now + 3_600_000,
          authFlow: "chatgpt-identity",
          grantedScope: "openid",
        }),
        [scopedProfileId]: oauthCredential({
          ...baseIdentity,
          access: "shared-narrow-access",
          refresh: "shared-narrow-refresh",
          expires: now + 3_600_000,
          authFlow: "chatgpt-token-sharing",
          grantedScope: "openid resource.invoke",
        }),
        [replaceableProfileId]: oauthCredential({
          ...baseIdentity,
          access: "shared-covering-access",
          refresh: "shared-covering-refresh",
          expires: now + 3_600_000,
          authFlow: "chatgpt-token-sharing",
          grantedScope: "openid profile resource.invoke chatgpt.tokens.use.direct",
        }),
      },
    });
    writePersistedAuthProfileStoreRaw(
      {
        version: 1,
        profiles: {
          [chatProfileId]: localChat,
          [scopedProfileId]: localScoped,
          [replaceableProfileId]: localReplaceable,
        },
      },
      mainDir,
    );

    const { hits } = await scanStaleOAuthProfileShadows({ cfg: {}, now });
    expect(hits).toEqual([
      expect.objectContaining({ agentDir: mainDir, profileId: replaceableProfileId }),
    ]);

    const result = await repairStaleOAuthProfileShadows({ cfg: {} });
    expect(result.warnings).toEqual([]);
    expect(result.changes).toHaveLength(1);
    expect(loadPersistedAuthProfileStore(mainDir)?.profiles).toEqual({
      [chatProfileId]: localChat,
      [scopedProfileId]: localScoped,
    });
  });

  it("keeps a local OpenAI login when shared auth belongs to a different user in the same workspace or is disabled", async () => {
    writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location: "state-db" });
    const mainDir = path.join(stateDir, "agents", "main", "agent");
    const workspaceProfileId = "openai:workspace";
    const disabledSharedProfileId = "openai:disabled-shared";
    const aliceToken = openaiJwt({
      "https://api.openai.com/auth": {
        chatgpt_account_id: "ws-shared",
        chatgpt_user_id: "user-alice",
      },
    });
    const bobToken = openaiJwt({
      "https://api.openai.com/auth": {
        chatgpt_account_id: "ws-shared",
        chatgpt_user_id: "user-bob",
      },
    });
    const localWorkspaceLogin = oauthCredential({
      provider: "openai",
      accountId: "ws-shared",
      access: aliceToken,
      refresh: "alice-refresh",
      expires: now - 60_000,
    });
    const localHealthyLogin = oauthCredential({
      provider: "openai",
      accountId: "ws-shared",
      access: aliceToken,
      refresh: "alice-healthy-refresh",
      expires: now + 1_800_000,
    });
    writePersistedAuthProfileStoreRaw({
      version: 1,
      profiles: {
        [workspaceProfileId]: oauthCredential({
          provider: "openai",
          accountId: "ws-shared",
          access: bobToken,
          refresh: "bob-refresh",
          expires: now + 3_600_000,
        }),
        [disabledSharedProfileId]: oauthCredential({
          provider: "openai",
          accountId: "ws-shared",
          access: aliceToken,
          refresh: "alice-shared-refresh",
          expires: now + 3_600_000,
        }),
      },
      usageStats: {
        [disabledSharedProfileId]: {
          disabledUntil: now + 3_600_000,
          disabledReason: "auth_permanent",
        },
      },
    });
    writePersistedAuthProfileStoreRaw(
      {
        version: 1,
        profiles: {
          [workspaceProfileId]: localWorkspaceLogin,
          [disabledSharedProfileId]: localHealthyLogin,
        },
      },
      mainDir,
    );

    const { hits } = await scanStaleOAuthProfileShadows({ cfg: {}, now });
    expect(hits).toEqual([]);

    const result = await repairStaleOAuthProfileShadows({ cfg: {} });
    expect(result).toEqual({ changes: [], warnings: [] });
    expect(loadPersistedAuthProfileStore(mainDir)?.profiles).toEqual({
      [workspaceProfileId]: localWorkspaceLogin,
      [disabledSharedProfileId]: localHealthyLogin,
    });
  });

  it("retires equivalent imported OpenAI copies without user claims while keeping model-scoped local logins and uncertain codex logins", async () => {
    writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location: "state-db" });
    const mainDir = path.join(stateDir, "agents", "main", "agent");
    const equivalentId = "openai:imported-copy";
    const modelScopedId = "openai:model-scoped";
    const uncertainCodexId = "openai-codex:uncertain";
    const importedCopy = oauthCredential({
      provider: "openai",
      accountId: "ws-imported",
      access: "opaque-imported-access",
      refresh: "opaque-imported-refresh",
      expires: now + 1_800_000,
    });
    const aliceToken = openaiJwt({
      "https://api.openai.com/auth": {
        chatgpt_account_id: "ws-shared",
        chatgpt_user_id: "user-alice",
      },
    });
    const localModelScoped = oauthCredential({
      provider: "openai",
      accountId: "ws-shared",
      access: aliceToken,
      refresh: "alice-local-refresh",
      expires: now + 4 * 60_000,
    });
    const localUncertainCodex = oauthCredential({
      provider: "openai-codex",
      accountId: "ws-shared",
      access: "opaque-old-codex",
      refresh: "opaque-old-refresh",
      expires: now - 60_000,
    });
    writePersistedAuthProfileStoreRaw({
      version: 1,
      profiles: {
        [equivalentId]: importedCopy,
        [modelScopedId]: oauthCredential({
          provider: "openai",
          accountId: "ws-shared",
          access: aliceToken,
          refresh: "alice-shared-refresh",
          expires: now + 3_600_000,
        }),
        [uncertainCodexId]: oauthCredential({
          provider: "openai-codex",
          accountId: "ws-shared",
          access: "opaque-new-codex",
          refresh: "opaque-new-refresh",
          expires: now + 3_600_000,
        }),
      },
      usageStats: {
        [modelScopedId]: {
          blockedUntil: now + 3_600_000,
          blockedReason: "subscription_limit",
        },
      },
    });
    writePersistedAuthProfileStoreRaw(
      {
        version: 1,
        profiles: {
          [equivalentId]: importedCopy,
          [modelScopedId]: localModelScoped,
          [uncertainCodexId]: localUncertainCodex,
        },
        usageStats: {
          [modelScopedId]: {
            blockedUntil: now + 3_600_000,
            blockedReason: "subscription_limit",
            blockedModel: "gpt-5.4",
            blockedScope: "model",
            lastUsed: now - 10_000,
          },
        },
      },
      mainDir,
    );

    const { hits } = await scanStaleOAuthProfileShadows({ cfg: {}, now });
    expect(hits).toEqual([expect.objectContaining({ agentDir: mainDir, profileId: equivalentId })]);

    const result = await repairStaleOAuthProfileShadows({ cfg: {} });
    expect(result.warnings).toEqual([]);
    expect(result.changes).toHaveLength(1);
    expect(loadPersistedAuthProfileStore(mainDir)?.profiles).toEqual({
      [modelScopedId]: localModelScoped,
      [uncertainCodexId]: localUncertainCodex,
    });
  });

  it("preserves local logins when retirement would flip inherited order or shorten refresh grant lifetime", async () => {
    writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location: "state-db" });
    const mainDir = path.join(stateDir, "agents", "main", "agent");
    const workId = "openai:work";
    const personalId = "openai:personal";
    const refreshGrantId = "google:ultra";
    const aliceToken = openaiJwt({
      "https://api.openai.com/auth": {
        chatgpt_account_id: "ws-work",
        chatgpt_user_id: "user-alice",
      },
    });
    const localWork = oauthCredential({
      provider: "openai",
      accountId: "ws-work",
      access: aliceToken,
      refresh: "work-local-refresh",
      expires: now - 60_000,
    });
    const localRefreshGrant = oauthCredential({
      provider: "google",
      accountId: "acct-google",
      access: "google-local-access",
      refresh: "google-local-refresh",
      expires: now + 10 * 60_000,
      refreshExpiresAt: now + 24 * 60 * 60_000,
    });
    writePersistedAuthProfileStoreRaw({
      version: 1,
      profiles: {
        [personalId]: oauthCredential({
          provider: "openai",
          accountId: "ws-personal",
          access: "personal-access",
          refresh: "personal-refresh",
          expires: now + 3_600_000,
        }),
        [workId]: oauthCredential({
          provider: "openai",
          accountId: "ws-work",
          access: aliceToken,
          refresh: "work-shared-refresh",
          expires: now + 3_600_000,
        }),
        [refreshGrantId]: oauthCredential({
          provider: "google",
          accountId: "acct-google",
          access: "google-shared-access",
          refresh: "google-shared-refresh",
          expires: now + 60 * 60_000,
          refreshExpiresAt: now + 20 * 60_000,
        }),
      },
      order: {
        openai: [personalId, workId],
      },
    });
    writePersistedAuthProfileStoreRaw(
      {
        version: 1,
        profiles: {
          [workId]: localWork,
          [refreshGrantId]: localRefreshGrant,
        },
      },
      mainDir,
    );

    const { hits } = await scanStaleOAuthProfileShadows({ cfg: {}, now });
    expect(hits).toEqual([]);

    const result = await repairStaleOAuthProfileShadows({ cfg: {} });
    expect(result).toEqual({ changes: [], warnings: [] });
    expect(loadPersistedAuthProfileStore(mainDir)?.profiles).toEqual({
      [workId]: localWork,
      [refreshGrantId]: localRefreshGrant,
    });
  });

  it("preserves automatic account selection and refresh grants across equivalent and expired-access paths", async () => {
    writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location: "state-db" });
    const mainDir = path.join(stateDir, "agents", "main", "agent");
    const workId = "openai:work";
    const personalId = "openai:personal";
    const equivGrantId = "google:equiv";
    const unboundedRefreshId = "google:unbounded";
    const equivalentWork = oauthCredential({
      provider: "openai",
      accountId: "ws-work",
      access: "work-same-access",
      refresh: "work-same-refresh",
      expires: now + 3_600_000,
    });
    const localEquivGrant = oauthCredential({
      provider: "google",
      accountId: "acct-google-equiv",
      access: "google-same-access",
      refresh: "google-same-refresh",
      expires: now + 3_600_000,
      refreshExpiresAt: now + 24 * 60 * 60_000,
    });
    const localUnboundedRefresh = oauthCredential({
      provider: "google",
      accountId: "acct-google-unbounded",
      access: "google-expired-access",
      refresh: "google-unbounded-refresh",
      expires: now - 60_000,
    });
    writePersistedAuthProfileStoreRaw({
      version: 1,
      profiles: {
        [personalId]: oauthCredential({
          provider: "openai",
          accountId: "ws-personal",
          access: "personal-access",
          refresh: "personal-refresh",
          expires: now + 3_600_000,
        }),
        [workId]: equivalentWork,
        [equivGrantId]: {
          ...localEquivGrant,
          refreshExpiresAt: now - 60_000,
        },
        [unboundedRefreshId]: oauthCredential({
          provider: "google",
          accountId: "acct-google-unbounded",
          access: "google-fresh-access",
          refresh: "google-bounded-refresh",
          expires: now + 3_600_000,
          refreshExpiresAt: now + 20 * 60_000,
        }),
      },
    });
    writePersistedAuthProfileStoreRaw(
      {
        version: 1,
        profiles: {
          [workId]: equivalentWork,
          [equivGrantId]: localEquivGrant,
          [unboundedRefreshId]: localUnboundedRefresh,
        },
      },
      mainDir,
    );

    const { hits } = await scanStaleOAuthProfileShadows({ cfg: {}, now });
    expect(hits).toEqual([]);

    const result = await repairStaleOAuthProfileShadows({ cfg: {} });
    expect(result).toEqual({ changes: [], warnings: [] });
    expect(loadPersistedAuthProfileStore(mainDir)?.profiles).toEqual({
      [workId]: equivalentWork,
      [equivGrantId]: localEquivGrant,
      [unboundedRefreshId]: localUnboundedRefresh,
    });
  });

  it("preserves local lastUsed automatic order and refreshable expired-access logins during shared blocks", async () => {
    writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location: "state-db" });
    const mainDir = path.join(stateDir, "agents", "main", "agent");
    const workId = "openai:work";
    const personalId = "openai:personal";
    const refreshableBlockedId = "anthropic:refreshable-blocked";
    const equivalentWork = oauthCredential({
      provider: "openai",
      accountId: "ws-work",
      access: "work-same-access",
      refresh: "work-same-refresh",
      expires: now + 3_600_000,
    });
    const localRefreshable = oauthCredential({
      provider: "anthropic",
      accountId: "acct-anth",
      access: "anth-expired-access",
      refresh: "anth-usable-refresh",
      expires: now - 60_000,
    });
    writePersistedAuthProfileStoreRaw({
      version: 1,
      profiles: {
        [workId]: equivalentWork,
        [personalId]: oauthCredential({
          provider: "openai",
          accountId: "ws-personal",
          access: "personal-access",
          refresh: "personal-refresh",
          expires: now + 3_600_000,
        }),
        [refreshableBlockedId]: oauthCredential({
          provider: "anthropic",
          accountId: "acct-anth",
          access: "anth-renewed-access",
          refresh: "anth-renewed-refresh",
          expires: now + 3_600_000,
        }),
      },
      usageStats: {
        [personalId]: { lastUsed: now - 10_000 },
        [refreshableBlockedId]: {
          blockedUntil: now + 3_600_000,
          blockedReason: "subscription_limit",
        },
      },
    });
    writePersistedAuthProfileStoreRaw(
      {
        version: 1,
        profiles: {
          [workId]: equivalentWork,
          [refreshableBlockedId]: localRefreshable,
        },
        usageStats: {
          [workId]: { lastUsed: now - 1_000 },
          [refreshableBlockedId]: { lastUsed: now - 5_000 },
        },
      },
      mainDir,
    );

    const { hits } = await scanStaleOAuthProfileShadows({ cfg: {}, now });
    expect(hits).toEqual([]);

    const result = await repairStaleOAuthProfileShadows({ cfg: {} });
    expect(result).toEqual({ changes: [], warnings: [] });
    expect(loadPersistedAuthProfileStore(mainDir)?.profiles).toEqual({
      [workId]: equivalentWork,
      [refreshableBlockedId]: localRefreshable,
    });
  });

  it("repairs shadows against the OPENCLAW_AGENT_DIR shared-main store", async () => {
    const profileId = "anthropic:default";
    const relocatedMainAgentDir = path.join(tempRoot, "relocated-main-agent");
    const env = {
      ...process.env,
      OPENCLAW_AGENT_DIR: relocatedMainAgentDir,
      OPENCLAW_STATE_DIR: stateDir,
    };
    await writeRawAuthStore(relocatedMainAgentDir, shadowStore(profileId, now, "main"));
    await writeRawAuthStore(childAgentDir, shadowStore(profileId, now, "child"));

    const result = await repairStaleOAuthProfileShadows({
      cfg: { agents: { entries: { telegram: {} } } },
      env,
    });

    expect(result.warnings).toEqual([]);
    expect(result.changes).toHaveLength(1);
    expect(loadPersistedAuthProfileStore(childAgentDir)?.profiles[profileId]).toBeUndefined();
  });

  it.each(["legacy JSON", "canonical store"])(
    "preserves sidecar-backed OAuth profiles in %s",
    async (source) => {
      const profileId = "openai-codex:default";
      const codexAccess = openaiJwt({
        "https://api.openai.com/auth": {
          chatgpt_account_id: "acct-shared",
          chatgpt_user_id: "user-sidecar",
        },
      });
      await writeRawAuthStore(childAgentDir, {
        version: 1,
        profiles: {
          [profileId]: {
            type: "oauth",
            provider: "openai-codex",
            access: codexAccess,
            accountId: "acct-shared",
            expires: now - 60_000,
            oauthRef,
          },
        },
      });
      if (source === "canonical store") {
        await fs.unlink(resolveAuthStorePath(childAgentDir));
      } else {
        saveAuthProfileStore(
          storeWith(profileId, {
            provider: "openai-codex",
            access: codexAccess,
            expires: now - 60_000,
            accountId: "acct-shared",
          }),
          childAgentDir,
          { syncExternalCli: false },
        );
      }
      saveAuthProfileStore(shadowStore(profileId, now, "main", { access: codexAccess }));

      const { hits } = await scanStaleOAuthProfileShadows({ cfg: {}, now });
      const repair = await repairStaleOAuthProfileShadows({ cfg: {} });

      expect(hits).toEqual([]);
      expect(repair).toEqual({ changes: [], warnings: [] });
      const preserved = loadPersistedAuthProfileStore(childAgentDir)?.profiles[profileId];
      expect(preserved).toBeDefined();
      if (source === "canonical store") {
        expect(preserved).toHaveProperty("oauthRef");
      } else {
        expect(await fs.readFile(resolveAuthStorePath(childAgentDir), "utf8")).toContain(
          "oauthRef",
        );
      }
    },
  );

  it.each(["corrupt JSON", "non-object JSON", "read error"])(
    "preserves canonical OAuth profiles and warns for legacy %s",
    async (failure) => {
      const profileId = "anthropic:default";
      const childStore = shadowStore(profileId, now, "child", { refresh: "refresh" });
      await writeRawAuthStore(childAgentDir, childStore);
      saveAuthProfileStore(shadowStore(profileId, now, "main", { refresh: "refresh" }));
      const authPath = resolveAuthStorePath(childAgentDir);
      if (failure === "read error") {
        await fs.mkdir(authPath);
      } else {
        await fs.writeFile(authPath, failure === "corrupt JSON" ? '{"profiles":' : "null");
      }

      const repair = await repairStaleOAuthProfileShadows({ cfg: {} });

      expect(loadPersistedAuthProfileStore(childAgentDir)?.profiles).toEqual(childStore.profiles);
      expect(repair.changes).toEqual([]);
      expect(repair.warnings).toHaveLength(1);
      expect(repair.warnings[0]).toContain(
        path.join("$OPENCLAW_HOME", "agents", "telegram", "agent", "auth-profiles.json"),
      );
      expect(repair.warnings[0]).toContain("Inspect or restore");
    },
  );

  it("previews then retires a local OAuth copy under maintenance without changing the authored order", async () => {
    const profileId = "anthropic:default";
    const localId = "anthropic:local";
    const localCredential = oauthCredential({ accountId: "acct-local" });
    const localHealth = { errorCount: 1, lastUsed: now - 1_000 };
    const order = [localId, profileId, "anthropic:missing"];
    saveAuthProfileStore(shadowStore(profileId, now, "main"));
    const sharedBefore = loadPersistedAuthProfileStore();
    writePersistedAuthProfileStoreRaw(
      {
        version: 1,
        profiles: {
          ...shadowStore(profileId, now, "child").profiles,
          [localId]: localCredential,
        },
        order: { anthropic: order },
        lastGood: { anthropic: profileId },
        usageStats: {
          [localId]: localHealth,
          [profileId]: {
            cooldownReason: "auth",
            failureCounts: { auth: 2 },
          },
        },
      },
      childAgentDir,
    );
    const { hits } = await scanStaleOAuthProfileShadows({ cfg: {}, now });
    expect(hits).toEqual([
      expect.objectContaining({
        authPath: resolveAuthProfileDatabasePath(childAgentDir),
        profileId,
      }),
    ]);
    const warnings = collectStaleOAuthProfileShadowWarnings({
      hits,
      doctorFixCommand: "openclaw doctor --fix",
    });
    expect(warnings[0]).toContain("stale OAuth auth profile anthropic:default");
    expect(warnings[0]).toContain("openclaw doctor --fix");
    expect(loadPersistedAuthProfileStore(childAgentDir)?.profiles[profileId]).toBeDefined();

    await cleanupSessionStateForTest({ stateDir });
    const maintenance = await beginDoctorMaintenance({
      root: null,
      options: { repair: true },
      runtime: { log() {}, error() {}, exit() {} },
    });
    if (!maintenance) {
      throw new Error("Doctor did not acquire maintenance");
    }
    let result;
    try {
      result = await maintenance.run(() => repairStaleOAuthProfileShadows({ cfg: {} }));
    } finally {
      await maintenance.release();
    }

    expect(result.warnings).toEqual([]);
    expect(result.changes).toHaveLength(1);
    const childStore = loadPersistedAuthProfileStore(childAgentDir);
    expect(childStore?.profiles).toEqual({ [localId]: localCredential });
    expect(childStore?.usageStats).toEqual({ [localId]: localHealth });
    expect(childStore?.order?.anthropic).toEqual(order);
    expect(childStore?.lastGood?.anthropic).toBeUndefined();
    expect(loadPersistedAuthProfileStore()).toEqual(sharedBefore);
  });

  it.each(["fresh credential", "sidecar reference", "corrupt legacy file"])(
    "rechecks a %s introduced after the scan before removal",
    async (change) => {
      const profileId = "openai-codex:default";
      const codexAccess = openaiJwt({
        "https://api.openai.com/auth": {
          chatgpt_account_id: "acct-shared",
          chatgpt_user_id: "user-codex",
        },
      });
      const credential = oauthCredential({
        provider: "openai-codex",
        access: codexAccess,
        expires: now - 60_000,
        accountId: "acct-shared",
      });
      const childStore = storeWith(profileId, credential);
      await writeRawAuthStore(childAgentDir, childStore);
      saveAuthProfileStore(
        shadowStore(profileId, now, "main", { access: codexAccess, refresh: "refresh" }),
      );
      const authPath = resolveAuthStorePath(childAgentDir);
      await fs.writeFile(authPath, "{}");
      const keptStore = structuredClone(childStore);
      if (change !== "corrupt legacy file") {
        keptStore.profiles[profileId] = {
          ...credential,
          ...(change === "fresh credential" ? { expires: now + 7_200_000 } : { oauthRef }),
        };
      }
      const readFile = fs.readFile;
      let reads = 0;
      vi.spyOn(fs, "readFile").mockImplementation(async (file, options) => {
        if (file === authPath && ++reads === 2) {
          if (change === "corrupt legacy file") {
            await fs.writeFile(authPath, '{"profiles":');
          } else {
            saveAuthProfileStore(keptStore, childAgentDir, { syncExternalCli: false });
          }
        }
        return readFile(file, options);
      });

      const repair = await repairStaleOAuthProfileShadows({ cfg: {} });

      expect(repair.changes).toEqual([]);
      expect(loadPersistedAuthProfileStore(childAgentDir)?.profiles).toEqual(keptStore.profiles);
      expect(repair.warnings).toHaveLength(change === "corrupt legacy file" ? 1 : 0);
      if (change === "corrupt legacy file") {
        expect(repair.warnings[0]).toContain(
          path.join("$OPENCLAW_HOME", "agents", "telegram", "agent", "auth-profiles.json"),
        );
      }
    },
  );

  it("does not create an absent child auth store", async () => {
    saveAuthProfileStore(storeWith("anthropic:default", {}));
    const repair = await repairStaleOAuthProfileShadows({
      cfg: { agents: { entries: { telegram: {} } } },
    });

    expect(repair).toEqual({ changes: [], warnings: [] });
    expect(loadPersistedAuthProfileStore(childAgentDir)).toBeNull();
  });

  it.each([
    { scenario: "ENOENT", code: "ENOENT" },
    { scenario: "EACCES", code: "EACCES" },
  ])("dir scan ${scenario}: only non-ENOENT surfaces a warning", async ({ code }) => {
    await writeRawAuthStore(childAgentDir, shadowStore("anthropic:default", now, "child"));
    saveAuthProfileStore(shadowStore("anthropic:default", now, "main"));

    if (code === "EACCES") {
      const originalReaddir = fs.readdir;
      vi.spyOn(fs, "readdir").mockImplementation(async (...args) => {
        if (String(args[0]) === path.join(stateDir, "agents")) {
          const targetPath = String(args[0]);
          const err = Object.assign(new Error(`EACCES: permission denied, list '${targetPath}'`), {
            code,
          });
          throw err;
        }
        return await originalReaddir(...args);
      });
    } else {
      await cleanupSessionStateForTest({ stateDir });
      await fs.rm(path.join(stateDir, "agents"), { recursive: true, force: true });
    }

    const { warnings } = await scanStaleOAuthProfileShadows({
      cfg: { agents: { entries: { telegram: {} } } },
      now,
    });

    if (code === "EACCES") {
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("Cannot list agent directories");
      expect(warnings[0]).toContain("directory discovery was skipped");
    } else {
      expect(warnings).toEqual([]);
    }
  });

  it("preserves unpinned expired local access when retiring would flip account selection, and retires terminal failed refresh markers", async () => {
    const workJwt = openaiJwt({
      sub: "user-work",
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct-work",
        chatgpt_user_id: "user-work",
      },
    });
    const personalJwt = openaiJwt({
      sub: "user-personal",
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct-personal",
        chatgpt_user_id: "user-personal",
      },
    });

    // Two unpinned OpenAI accounts: local work has expired access + usable refresh grant,
    // shared work has a current login, and healthy personal has a more recent lastUsed.
    // Pre-repair runtime selects personal first; retiring local work would flip selection to work.
    const failedGoogleBase = oauthCredential({
      provider: "google",
      accountId: "acct-google",
      access: "google-old-access",
      refresh: "google-old-refresh",
      expires: now - 60_000,
      refreshExpiresAt: now + 24 * 3_600_000,
      email: "user@example.com",
    });
    const failedGoogleLocal = createFailedOAuthRefreshFence(
      createOAuthRefreshFence({
        profileId: "google:default",
        credential: failedGoogleBase,
      }),
    );

    writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location: "state-db" });
    writePersistedAuthProfileStoreRaw({
      version: 1,
      profiles: {
        "openai:work": oauthCredential({
          provider: "openai",
          access: workJwt,
          refresh: "refresh-work-shared",
          expires: now + 7_200_000,
          accountId: "acct-work",
        }),
        "openai:personal": oauthCredential({
          provider: "openai",
          access: personalJwt,
          refresh: "refresh-personal-shared",
          expires: now + 7_200_000,
          accountId: "acct-personal",
        }),
        "google:default": oauthCredential({
          provider: "google",
          accountId: "acct-google",
          access: "google-new-access",
          refresh: "google-new-refresh",
          expires: now + 3_600_000,
          refreshExpiresAt: now + 20 * 60_000,
          email: "user@example.com",
        }),
      },
      usageStats: {
        "openai:personal": { lastUsed: now - 10_000 },
        "openai:work": { lastUsed: now - 60_000 },
      },
    });

    writePersistedAuthProfileStoreRaw(
      {
        version: 1,
        profiles: {
          "openai:work": oauthCredential({
            provider: "openai",
            access: workJwt,
            refresh: "refresh-work-local",
            expires: now - 60_000,
            accountId: "acct-work",
          }),
          "google:default": failedGoogleLocal,
        },
      },
      childAgentDir,
    );

    const scan = await scanStaleOAuthProfileShadows({ cfg: {}, now });
    expect(scan.hits.map((hit) => hit.profileId)).toEqual(["google:default"]);

    const repair = await repairStaleOAuthProfileShadows({ cfg: {} });
    expect(repair.warnings).toEqual([]);
    expect(repair.changes).toHaveLength(1);
    expect(repair.changes[0]).toContain("google:default");
    expect(Object.keys(loadPersistedAuthProfileStore(childAgentDir)?.profiles ?? {})).toEqual([
      "openai:work",
    ]);
  });

  it("preserves a local profile when retiring would flip model-scoped account selection for another model", async () => {
    const sharedWork = oauthCredential({
      provider: "google",
      accountId: "acct-google-work",
      email: "work@example.com",
      access: "google-work-access",
      refresh: "google-work-refresh",
      expires: now + 3_600_000,
    });
    const sharedPersonal = oauthCredential({
      provider: "google",
      accountId: "acct-google-personal",
      email: "personal@example.com",
      access: "google-personal-access",
      refresh: "google-personal-refresh",
      expires: now + 3_600_000,
    });

    writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location: "state-db" });
    writePersistedAuthProfileStoreRaw({
      version: 1,
      profiles: {
        "google:work": sharedWork,
        "google:personal": sharedPersonal,
      },
      usageStats: {
        "google:personal": { lastUsed: now - 30_000 },
        "google:work": { lastUsed: now - 10_000 },
      },
    });
    writePersistedAuthProfileStoreRaw(
      {
        version: 1,
        profiles: {
          "google:work": sharedWork,
        },
        usageStats: {
          "google:work": {
            cooldownUntil: now + 600_000,
            cooldownReason: "rate_limit",
            cooldownModel: "gemini-2.5-pro",
            lastUsed: now - 60_000,
          },
        },
      },
      childAgentDir,
    );

    const scan = await scanStaleOAuthProfileShadows({ cfg: {}, now });
    expect(scan.hits).toEqual([]);
  });

  it("keeps an implicit Gemini project when the shared copy would select a quota project", async () => {
    writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location: "state-db" });
    const mainDir = path.join(stateDir, "agents", "main", "agent");
    const id = "google-gemini-cli:work";
    const local = shadowStore(id, now, "child", { expires: now + 600_000 });
    writePersistedAuthProfileStoreRaw(shadowStore(id, now, "main", { projectId: "shared-quota" }));
    writePersistedAuthProfileStoreRaw(local, mainDir);

    expect((await scanStaleOAuthProfileShadows({ cfg: {}, now })).hits).toEqual([]);
    expect((await repairStaleOAuthProfileShadows({ cfg: {} })).changes).toEqual([]);
    expect(loadPersistedAuthProfileStore(mainDir)?.profiles).toEqual(local.profiles);
  });

  it.each([true, false])(
    "checks the persisted secondary model cooldown before retirement (secondary: %s)",
    async (secondary) => {
      writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location: "state-db" });
      const mainDir = path.join(stateDir, "agents", "main", "agent");
      const id = "google:work";
      const other = "google:personal";
      const work = oauthCredential({
        provider: "google",
        accountId: "work",
        email: "work@example.com",
      });
      const personal = oauthCredential({
        provider: "google",
        accountId: "personal",
        email: "personal@example.com",
      });
      const cooldown = { cooldownModel: "model-a", cooldownReason: "rate_limit" as const };
      writePersistedAuthProfileStoreRaw({
        version: 1,
        profiles: { [id]: work, [other]: personal },
        usageStats: {
          [id]: { lastUsed: now - 60_000 },
          [other]: { ...cooldown, cooldownUntil: now + 900_000, lastUsed: now - 30_000 },
        },
      });
      writePersistedAuthProfileStoreRaw(
        {
          version: 1,
          profiles: { [id]: work },
          usageStats: {
            [id]: {
              ...cooldown,
              cooldownUntil: now + 600_000,
              lastUsed: now - 60_000,
              ...(secondary
                ? {
                    otherModelCooldowns: [
                      { model: "model-b", at: now + 300_000, reason: "rate_limit" as const },
                    ],
                  }
                : {}),
            },
          },
        },
        mainDir,
      );

      const { hits } = await scanStaleOAuthProfileShadows({ cfg: {}, now });
      expect(hits.map((hit) => hit.profileId)).toEqual(secondary ? [] : [id]);
      await repairStaleOAuthProfileShadows({ cfg: {} });
      expect(loadPersistedAuthProfileStore(mainDir)?.profiles[id]).toEqual(
        secondary ? work : undefined,
      );
    },
  );

  it("preserves a local profile when a competing profile's model-scoped cooldown hides a cross-model order flip", async () => {
    const sharedWork = oauthCredential({
      provider: "google",
      accountId: "acct-google-work",
      email: "work@example.com",
      access: "google-work-access",
      refresh: "google-work-refresh",
      expires: now + 3_600_000,
    });
    const sharedPersonal = oauthCredential({
      provider: "google",
      accountId: "acct-google-personal",
      email: "personal@example.com",
      access: "google-personal-access",
      refresh: "google-personal-refresh",
      expires: now + 3_600_000,
    });

    writeConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, { location: "state-db" });
    writePersistedAuthProfileStoreRaw({
      version: 1,
      profiles: {
        "google:work": sharedWork,
        "google:personal": sharedPersonal,
      },
      usageStats: {
        "google:personal": {
          cooldownUntil: now + 600_000,
          cooldownReason: "rate_limit",
          cooldownModel: "gemini-2.5-pro",
          lastUsed: now - 30_000,
        },
        "google:work": { lastUsed: now - 10_000 },
      },
    });
    writePersistedAuthProfileStoreRaw(
      {
        version: 1,
        profiles: {
          "google:work": sharedWork,
        },
        usageStats: {
          "google:work": { lastUsed: now - 60_000 },
        },
      },
      childAgentDir,
    );

    const scan = await scanStaleOAuthProfileShadows({ cfg: {}, now });
    expect(scan.hits).toEqual([]);
  });
});
