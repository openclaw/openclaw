// Doctor auth profile-health tests cover stale profile detection, repair notes, and store health.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  createApiKeyCredential,
  createAuthProfileStoreFixture,
  createOAuthRefreshCredential,
} from "../agents/auth-profiles/credential-fixtures.test-support.js";
import { SHARED_AUTH_STORE_STATE_KEY } from "../agents/auth-profiles/path-resolve.js";
import { writePersistedAuthProfileStoreRaw } from "../agents/auth-profiles/sqlite.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { updateConfigMachineState } from "../state/config-machine-state-write.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import type { DoctorPrompter } from "./doctor-prompter.js";

const authProfileMocks = vi.hoisted(() => ({
  loadAuthProfileStoreForRuntimeAsync: vi.fn<
    (
      agentDir?: string,
      options?: { allowKeychainPrompt?: boolean; readOnly?: boolean; inheritedAuthDir?: string },
    ) => Promise<AuthProfileStore>
  >(async () => {
    throw new Error("unexpected auth profile load");
  }),
  hasAnyAuthProfileStoreSourceAsync: vi.fn(async (_agentDir?: string) => false),
  hasLocalAuthProfileStoreSourceAsync: vi.fn(async (_agentDir?: string) => false),
  resolveApiKeyForProfile: vi.fn(),
}));

vi.mock("../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/auth-profiles.js")>()),
  loadAuthProfileStoreForRuntimeAsync: authProfileMocks.loadAuthProfileStoreForRuntimeAsync,
  hasAnyAuthProfileStoreSourceAsync: authProfileMocks.hasAnyAuthProfileStoreSourceAsync,
  hasLocalAuthProfileStoreSourceAsync: authProfileMocks.hasLocalAuthProfileStoreSourceAsync,
  resolveApiKeyForProfile: authProfileMocks.resolveApiKeyForProfile,
}));

vi.mock("../agents/auth-profiles/doctor.js", () => ({
  formatAuthDoctorHint: vi.fn(async () => "Re-authenticate this profile."),
}));

import {
  checkAuthProfileRefreshPending,
  collectAuthProfileHealthFindings,
  collectCopilotAmbientTokenFindings,
  inspectAuthProfileHealth,
} from "./doctor-auth.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("inspectAuthProfileHealth", () => {
  const now = 1_700_000_000_000;
  let tempDir: string;
  let mainDir: string;

  function configForAgents(...ids: string[]): OpenClawConfig {
    return {
      agents: {
        entries: Object.fromEntries(
          ids.map((id) => [id, { agentDir: path.join(tempDir, `${id}-agent`) }]),
        ),
      },
    };
  }

  beforeEach(() => {
    tempDir = tempDirs.make("openclaw-doctor-auth-");
    mainDir = path.join(tempDir, "main-agent");
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.stubEnv("OPENCLAW_STATE_DIR", tempDir);
    authProfileMocks.loadAuthProfileStoreForRuntimeAsync.mockReset();
    authProfileMocks.hasAnyAuthProfileStoreSourceAsync.mockReset();
    authProfileMocks.hasAnyAuthProfileStoreSourceAsync.mockResolvedValue(false);
    authProfileMocks.hasLocalAuthProfileStoreSourceAsync.mockReset();
    authProfileMocks.hasLocalAuthProfileStoreSourceAsync.mockResolvedValue(false);
    authProfileMocks.resolveApiKeyForProfile.mockReset();
  });

  afterEach(() => {
    closeOpenClawStateDatabaseForTest();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function writeAuthStore(agentDir: string): void {
    fs.mkdirSync(agentDir, { recursive: true });
    writePersistedAuthProfileStoreRaw({ version: 1, profiles: {} }, agentDir);
  }

  function useLocalStore(store: AuthProfileStore): void {
    authProfileMocks.hasLocalAuthProfileStoreSourceAsync.mockImplementation(
      async (agentDir) => agentDir !== undefined,
    );
    authProfileMocks.loadAuthProfileStoreForRuntimeAsync.mockResolvedValue(store);
  }

  function expectedAuthStorePath(agentDir: string): string {
    return path.join(agentDir, "openclaw-agent.sqlite");
  }

  function expiredStore(profileId: string, expires: number) {
    return createAuthProfileStoreFixture({
      [profileId]: {
        type: "oauth" as const,
        provider: "openai-codex",
        access: "access",
        refresh: "refresh",
        expires,
        refreshExpiresAt: expires,
      },
    }) satisfies AuthProfileStore;
  }

  it("keeps static token warnings without warning about automatic OAuth renewal", async () => {
    useLocalStore({
      version: 1,
      profiles: {
        "anthropic:static-cli": {
          type: "token",
          provider: "claude-cli",
          token: "token",
          expires: now + 3 * 60 * 60_000,
        },
        "anthropic:custom-cli": {
          type: "oauth",
          provider: "claude-cli",
          access: "access",
          refresh: "refresh",
          expires: now + 3 * 60 * 60_000,
        },
      },
    });

    const findings = await collectAuthProfileHealthFindings({
      cfg: configForAgents("main"),
    });

    expect(findings.map((finding) => finding.target)).toEqual(["anthropic:static-cli"]);
  });

  it.each([
    { name: "automatic renewal", remainingMs: undefined, status: undefined, severity: undefined },
    { name: "healthy grant", remainingMs: 2 * 86_400_000, status: "ok", severity: "info" },
    { name: "ending grant", remainingMs: 3_600_000, status: "expiring", severity: "warning" },
    { name: "ended grant", remainingMs: -1, status: "expired", severity: "warning" },
  ])("reports $name by its sign-in deadline", async ({ remainingMs, status, severity }) => {
    const refreshExpiresAt = remainingMs === undefined ? undefined : now + remainingMs;
    useLocalStore(
      createAuthProfileStoreFixture({
        "google:plan": createOAuthRefreshCredential({
          provider: "google",
          expires: now + 3_600_000,
          refreshExpiresAt,
        }),
      }),
    );
    const findings = await collectAuthProfileHealthFindings({ cfg: configForAgents("main") });
    if (status === undefined) {
      expect(findings).toEqual([]);
      return;
    }
    expect(findings).toEqual([
      expect.objectContaining({
        target: "google:plan",
        severity,
        message: expect.stringContaining(`is ${status}`),
      }),
    ]);
    if (refreshExpiresAt !== undefined && refreshExpiresAt > now) {
      expect(findings[0]?.message).toContain(
        `Sign in again by ${new Date(refreshExpiresAt).toISOString()}.`,
      );
    } else {
      expect(findings[0]?.requirement).toBe("expired");
    }
  });

  it.each([
    { remainingMs: 3_600_000, status: "expiring" },
    { remainingMs: -60_000, status: "expired" },
  ])(
    "warns for MiniMax access $status without a refresh endpoint",
    async ({ remainingMs, status }) => {
      const expires = now + remainingMs;
      useLocalStore(
        createAuthProfileStoreFixture({
          "minimax-portal:legacy": createOAuthRefreshCredential({
            provider: "minimax-portal",
            expires,
          }),
          "minimax-portal:configured": createOAuthRefreshCredential({
            provider: "minimax-portal",
            expires,
            tokenEndpoint: "https://account.minimax.io/oauth2/token",
          }),
        }),
      );
      expect(await collectAuthProfileHealthFindings({ cfg: configForAgents("main") })).toEqual([
        expect.objectContaining({
          target: "minimax-portal:legacy",
          severity: "warning",
          message: expect.stringContaining(`is ${status}`),
        }),
      ]);
    },
  );

  it("maps disabled auth profiles to structured findings", async () => {
    writeAuthStore(mainDir);
    authProfileMocks.hasLocalAuthProfileStoreSourceAsync.mockImplementation(
      async (agentDir) => agentDir !== undefined,
    );
    authProfileMocks.loadAuthProfileStoreForRuntimeAsync.mockResolvedValue({
      version: 1,
      profiles: {},
      usageStats: {
        "openai:billing": {
          disabledUntil: now + 5 * 60_000,
          disabledReason: "billing",
        },
      },
    } satisfies AuthProfileStore);

    const findings = await collectAuthProfileHealthFindings({
      cfg: configForAgents("main"),
    });

    expect(findings).toEqual([
      expect.objectContaining({
        checkId: "core/doctor/auth-profiles",
        message: "Auth profile openai:billing is disabled:billing (5m).",
        path: expectedAuthStorePath(mainDir),
        target: "openai:billing",
        fixHint: "Top up credits (provider billing) or switch provider.",
      }),
    ]);
  });

  it("shows exact WHAM classification while retaining canonical recovery policy", async () => {
    authProfileMocks.hasLocalAuthProfileStoreSourceAsync.mockImplementation(
      async (agentDir) => agentDir !== undefined,
    );
    authProfileMocks.loadAuthProfileStoreForRuntimeAsync.mockResolvedValue({
      version: 1,
      profiles: {
        "openai:expired": {
          type: "oauth",
          provider: "openai",
          access: "secret",
          refresh: "refresh-secret",
          expires: now + 365 * 24 * 60 * 60_000,
        },
      },
      usageStats: {
        "openai:expired": {
          cooldownUntil: now + 5 * 60_000,
          cooldownReason: "auth",
          cooldownClassification: "wham_token_expired",
        },
      },
    } satisfies AuthProfileStore);

    const findings = await collectAuthProfileHealthFindings({
      cfg: configForAgents("main"),
    });

    expect(findings).toEqual([
      expect.objectContaining({
        message: "Auth profile openai:expired is cooldown:wham_token_expired (5m).",
        fixHint: expect.stringContaining("Re-authenticate with"),
      }),
    ]);
  });
  it("skips external auth profile resolution when no auth source exists", async () => {
    const findings = await inspectAuthProfileHealth({
      cfg: {
        agents: { entries: { main: {} } },
        channels: { telegram: { enabled: true } },
      } as OpenClawConfig,
      prompter: {} as DoctorPrompter,
      allowKeychainPrompt: false,
    });

    expect(findings).toEqual([]);
    expect(authProfileMocks.hasAnyAuthProfileStoreSourceAsync).toHaveBeenCalledOnce();
    expect(authProfileMocks.loadAuthProfileStoreForRuntimeAsync).not.toHaveBeenCalled();
  });

  it("aggregates model auth diagnostics and labels strict agent subsets", async () => {
    const coderDir = path.join(tempDir, "coder-agent");
    writeAuthStore(mainDir);
    writeAuthStore(coderDir);
    authProfileMocks.hasLocalAuthProfileStoreSourceAsync.mockImplementation(
      async (agentDir) => agentDir !== undefined,
    );
    authProfileMocks.loadAuthProfileStoreForRuntimeAsync.mockImplementation(async (agentDir) => {
      if (agentDir === mainDir) {
        return createAuthProfileStoreFixture({
          ...expiredStore("openai-codex:shared", now - 60_000).profiles,
          ...expiredStore("openai-codex:main", now - 60_000).profiles,
        });
      }
      if (agentDir === coderDir) {
        return createAuthProfileStoreFixture({
          ...expiredStore("openai-codex:shared", now - 60_000).profiles,
          ...expiredStore("openai-codex:coder", now - 60_000).profiles,
        });
      }
      throw new Error(`unexpected agent dir: ${agentDir ?? "<default>"}`);
    });

    const findings = await inspectAuthProfileHealth({
      cfg: configForAgents("main", "coder"),
      prompter: {
        confirmAutoFix: vi.fn(async () => false),
      } as unknown as DoctorPrompter,
      allowKeychainPrompt: false,
    });

    expect(findings).toEqual([
      expect.objectContaining({
        target: "openai-codex:coder",
        message: "Auth profile openai-codex:coder is expired [expired]. (stores: Agent coder)",
        path: expectedAuthStorePath(coderDir),
      }),
      expect.objectContaining({
        target: "openai-codex:main",
        message: "Auth profile openai-codex:main is expired [expired]. (stores: Agent main)",
        path: expectedAuthStorePath(mainDir),
      }),
      expect.objectContaining({
        target: "openai-codex:shared",
        message: "Auth profile openai-codex:shared is expired [expired].",
        fixHint: "Re-authenticate this profile.",
      }),
    ]);
    expect(findings[2]?.path).toBeUndefined();
  });

  it("offers credential repair while the same profile is cooling down", async () => {
    writeAuthStore(mainDir);
    authProfileMocks.hasLocalAuthProfileStoreSourceAsync.mockImplementation(
      async (agentDir) => agentDir !== undefined,
    );
    authProfileMocks.loadAuthProfileStoreForRuntimeAsync.mockResolvedValue({
      ...expiredStore("openai-codex:expired", now - 60_000),
      usageStats: { "openai-codex:expired": { cooldownUntil: now + 5 * 60_000 } },
    });
    const confirmAutoFix = vi.fn(async () => false);

    const findings = await inspectAuthProfileHealth({
      cfg: configForAgents("main"),
      prompter: { confirmAutoFix } as unknown as DoctorPrompter,
      allowKeychainPrompt: false,
    });

    expect(confirmAutoFix).toHaveBeenCalledOnce();
    expect(findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: "fix-now",
          message: expect.stringContaining("cooldown (5m)"),
        }),
        expect.objectContaining({
          category: "fix-now",
          message: expect.stringContaining("expired"),
        }),
      ]),
    );
  });

  it("prints malformed API-key profile diagnostics", async () => {
    const agentDir = path.join(tempDir, "main-agent");
    writeAuthStore(agentDir);
    authProfileMocks.hasLocalAuthProfileStoreSourceAsync.mockImplementation(
      async (candidateDir) => candidateDir !== undefined,
    );
    authProfileMocks.loadAuthProfileStoreForRuntimeAsync.mockImplementation(
      async (receivedAgentDir): Promise<AuthProfileStore> => {
        if (receivedAgentDir === agentDir) {
          return createAuthProfileStoreFixture({
            "zai:default": createApiKeyCredential(
              "zai",
              "openclaw onboard --auth-choice zai-coding-global",
            ),
          });
        }
        return { version: 1, profiles: {} };
      },
    );

    const findings = await inspectAuthProfileHealth({
      cfg: {
        agents: {
          entries: { main: { agentDir } },
        },
      } as OpenClawConfig,
      prompter: {
        confirmAutoFix: vi.fn(async () => false),
      } as unknown as DoctorPrompter,
      allowKeychainPrompt: false,
    });

    expect(findings).toEqual([
      expect.objectContaining({
        target: "zai:default",
        category: "fix-now",
        requirement: "malformed_api_key",
        fixHint: "Paste the API key value, not an OpenClaw onboarding command.",
      }),
    ]);
  });

  it("has work only for an OAuth refresh or the unclaimed ambient-token notice", async () => {
    const cfg = configForAgents("main");
    const pending = (env: NodeJS.ProcessEnv = {}, inspectProfiles = true) =>
      checkAuthProfileRefreshPending({ cfg, env, inspectProfiles });
    useLocalStore(expiredStore("openai-codex:default", now - 60_000));
    await expect(pending()).resolves.toBe("work");
    // The check reads the store as lint does and never refreshes.
    expect(authProfileMocks.resolveApiKeyForProfile).not.toHaveBeenCalled();
    expect(authProfileMocks.loadAuthProfileStoreForRuntimeAsync).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ readOnly: true, allowKeychainPrompt: false }),
    );
    // Doctor skips the profile inspection when auth migration left the stores unready.
    await expect(pending({}, false)).resolves.toBe("none");

    useLocalStore(
      createAuthProfileStoreFixture({
        "openai:key": createApiKeyCredential("openai", "synthetic-key"),
      }),
    );
    await expect(pending()).resolves.toBe("none");

    const env = { OPENCLAW_STATE_DIR: tempDir, GH_TOKEN: "synthetic-ambient-token" };
    await expect(pending(env)).resolves.toBe("work");
    expect(await collectCopilotAmbientTokenFindings(cfg, env)).toHaveLength(1);
    await expect(pending(env)).resolves.toBe("none");
  });

  it("cannot decide the profile inspection while its own state database is unheld", async () => {
    // Doctor's env names another state root; the inspection, like the repair, reads this one.
    openOpenClawStateDatabase();
    closeOpenClawStateDatabaseForTest();
    const sidecars = () =>
      fs.readdirSync(path.join(tempDir, "state")).filter((name) => /-(wal|shm)$/u.test(name));
    expect(sidecars()).toEqual([]);
    useLocalStore(expiredStore("openai-codex:default", now - 60_000));

    await expect(
      checkAuthProfileRefreshPending({
        cfg: configForAgents("main"),
        env: { OPENCLAW_STATE_DIR: tempDirs.make("openclaw-doctor-auth-other-") },
        inspectProfiles: true,
      }),
    ).resolves.toBe("undecidable");
    expect(authProfileMocks.loadAuthProfileStoreForRuntimeAsync).not.toHaveBeenCalled();
    expect(sidecars()).toEqual([]);
  });

  it("cannot decide the ambient-token notice while a legacy shared auth store is unheld", async () => {
    const env = { OPENCLAW_STATE_DIR: tempDir, GH_TOKEN: "synthetic-ambient-token" };
    // The shared store is still the legacy main agent database, and main is not configured.
    updateConfigMachineState(SHARED_AUTH_STORE_STATE_KEY, () => ({ location: "legacy-main" }), {
      env,
    });
    openOpenClawAgentDatabase({ agentId: "main", env });
    closeOpenClawAgentDatabasesForTest();
    const legacyMainDir = path.join(tempDir, "agents", "main", "agent");
    const sidecars = () =>
      fs.readdirSync(legacyMainDir).filter((name) => /-(wal|shm)$/u.test(name));
    expect(sidecars()).toEqual([]);
    useLocalStore(createAuthProfileStoreFixture({}));

    await expect(
      checkAuthProfileRefreshPending({ cfg: configForAgents("work"), env, inspectProfiles: false }),
    ).resolves.toBe("undecidable");
    expect(authProfileMocks.loadAuthProfileStoreForRuntimeAsync).not.toHaveBeenCalled();
    expect(sidecars()).toEqual([]);
  });

  it.each([
    [
      "openai-codex:default",
      "OAuth token refresh failed for openai-codex: refresh_token_reused. Please try again or re-authenticate.",
      "- openai-codex:default: re-auth required [refresh_token_reused] — Run `openclaw models auth login --provider openai`.",
    ],
    [
      "openai-codex:default",
      "OAuth token refresh failed for openai-codex: temporary upstream issue. Please try again or re-authenticate.",
      "- openai-codex:default: OAuth refresh failed — Try again; if this persists, run `openclaw models auth login --provider openai`.",
    ],
    [
      "OpenAI Work Profile",
      "OAuth token refresh failed for openai: invalid_grant. Please try again or re-authenticate.",
      "- OpenAI Work Profile: re-auth required [invalid_grant] — Run `openclaw models auth login --provider openai --profile-id 'OpenAI Work Profile'`.",
    ],
    [
      "openai-codex:default",
      "OAuth token refresh failed for openai-codex`\nrm -rf /: invalid_grant. Please try again or re-authenticate.",
      "- openai-codex:default: re-auth required [invalid_grant] — Run `openclaw models auth login --provider openai`.",
    ],
  ])(
    "formats OAuth refresh failures through the doctor command path",
    async (profileId, message, expected) => {
      const agentDir = path.join(tempDir, "main-agent");
      authProfileMocks.hasLocalAuthProfileStoreSourceAsync.mockImplementation(
        async (candidateDir) => candidateDir !== undefined,
      );
      authProfileMocks.loadAuthProfileStoreForRuntimeAsync.mockResolvedValue(
        expiredStore(profileId, now - 60_000),
      );
      authProfileMocks.resolveApiKeyForProfile.mockRejectedValue(new Error(message));

      const findings = await inspectAuthProfileHealth({
        cfg: {
          agents: { entries: { main: { agentDir } } },
        } as OpenClawConfig,
        prompter: { confirmAutoFix: vi.fn(async () => true) } as unknown as DoctorPrompter,
        allowKeychainPrompt: false,
      });

      expect(findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            category: "fix-now",
            message: expect.stringContaining(expected),
          }),
        ]),
      );
    },
  );
});
