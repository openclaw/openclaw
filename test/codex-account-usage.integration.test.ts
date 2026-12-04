import "../src/test-utils/prepare-compiled-subprocesses.js";
import { afterEach, expect, it, vi } from "vitest";
import { loadCodexAccountUsageTestFixture } from "../extensions/codex/test-api.js";
import { ensureAuthProfileStoreAsync } from "../src/agents/auth-profiles.js";
import {
  createOAuthRefreshCredential,
  oidcIdentity,
} from "../src/agents/auth-profiles/credential-fixtures.test-support.js";
import { readCodexCliCredentialsCached } from "../src/agents/cli-credentials.js";
import type { OpenClawConfig } from "../src/config/types.openclaw.js";
import { connectUserModelAccountAsync } from "../src/state/user-model-account-operations.js";
import { connectUserModelAccount } from "../src/state/user-model-accounts.js";
import { ensureProfileForEmail } from "../src/state/user-profiles.js";
import { observeMainThreadSql } from "../src/test-utils/main-thread-sql-spies.test-support.js";
import { withOpenClawTestState } from "../src/test-utils/openclaw-test-state.js";

const { createCodexAccountUsageTestFixture } = await loadCodexAccountUsageTestFixture();

it("rejects non-native ChatGPT grants before preparing subscription or cached quota", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { readUsage, readCodexAppServerUsage } = createCodexAccountUsageTestFixture();
    // No native process is expected. Even on regression the fixture cannot reach a real provider.
    const config: OpenClawConfig = {
      agents: { entries: { main: { agentDir: state.agentDir() } } },
      plugins: {
        entries: { codex: { config: { appServer: { command: state.path("no-peer") } } } },
      },
    };
    Object.assign(state.envVars, {
      CODEX_HOME: state.statePath("host-codex"),
      OPENAI_API_KEY: undefined,
      CODEX_API_KEY: undefined,
    });
    state.applyEnv();
    const credential = createOAuthRefreshCredential({
      ...oidcIdentity(),
      expires: Date.now() + 86_400_000,
    });
    // A separate host CLI login is readable in the fixture but is not a saved agent slot.
    await state.writeJson("host-codex/auth.json", {
      auth_mode: "chatgpt",
      tokens: {
        access_token: "host-fixture-access",
        refresh_token: "host-fixture-refresh",
        account_id: "host-fixture",
      },
    });
    expect(readCodexCliCredentialsCached({ allowKeychainPrompt: false })).toMatchObject({
      accountId: "host-fixture",
    });
    await state.writeConfig(config);
    await state.writeAuthProfiles({
      version: 1,
      profiles: {
        "openai:sharing": { ...credential, authFlow: "chatgpt-token-sharing" },
        "openai:identity": { ...credential, authFlow: "chatgpt-identity" },
      },
    });
    const inventory = await ensureAuthProfileStoreAsync(state.agentDir(), {
      config,
      externalCliProviderIds: ["openai"],
      allowKeychainPrompt: false,
    });
    expect(Object.keys(inventory.profiles).toSorted()).toEqual([
      "openai:identity",
      "openai:sharing",
    ]);
    for (const profileId of ["openai:sharing", "openai:identity"]) {
      for (const mode of [{}, { quotaOnly: true }]) {
        const respond = await readUsage(config, { agentId: "main", profileId, ...mode });
        expect(respond.mock.calls[0]?.[2]).toMatchObject({
          code: "INVALID_REQUEST",
          message: "This login does not provide Codex quota.",
        });
      }
    }
    expect(readCodexAppServerUsage).not.toHaveBeenCalled();
  });
});

afterEach(() => vi.restoreAllMocks());

it.each([false, true])(
  "uses personal account authority without main-thread SQL (reconnect: %s)",
  async (reconnect) =>
    withOpenClawTestState({ scenario: "minimal" }, async () => {
      const { readUsage, readCodexAppServerUsage } = createCodexAccountUsageTestFixture();
      const config: OpenClawConfig = {
        agents: { entries: { main: {} } },
        plugins: { enabled: false },
      };
      const credential = createOAuthRefreshCredential({
        accountId: "synthetic-account",
        expires: 1_900_000_000_000,
      });
      const connection = {
        ownerProfileId: ensureProfileForEmail("account-usage@example.test").id,
        credential,
        assertCurrent() {},
      };
      const { authProfileId: profileId } = connectUserModelAccount(connection);
      const reconnected: {
        account: Awaited<ReturnType<typeof connectUserModelAccountAsync>> | null;
      } = { account: null };
      readCodexAppServerUsage.mockImplementation(async (options) => {
        options.assertCurrent?.();
        if (reconnect) {
          reconnected.account = await connectUserModelAccountAsync({
            ...connection,
            matchesCredential: () => true,
          });
        }
        return {
          rateLimits: {
            rateLimits: { limitId: "codex" },
            rateLimitResetCredits: {
              availableCount: 1,
              credits: [
                {
                  id: "private-credit",
                  status: "available",
                  resetType: "codexRateLimits",
                  expiresAt: null,
                },
              ],
            },
          },
        };
      });
      const sql = observeMainThreadSql();
      sql.calibrate();
      try {
        const respond = await readUsage(config, { agentId: "main", profileId });
        expect(
          readCodexAppServerUsage.mock.calls[0]?.[0].preparedAuth,
          respond.mock.calls[0]?.[2]?.message,
        ).toMatchObject({
          kind: "profile",
          profileId,
          store: { profiles: { [profileId]: credential } },
        });
        if (reconnect) {
          expect(reconnected.account?.authProfileId).toBe(profileId);
        }
        const provider = expect.objectContaining({ provider: "openai" });
        const expected = reconnect
          ? [false, undefined, expect.objectContaining({ code: "UNAVAILABLE" })]
          : [
              true,
              expect.objectContaining({
                providers: [provider],
                resetCredits: { availableCount: 1, readOnly: true },
              }),
            ];
        expect(respond).toHaveBeenCalledWith(...expected);
        sql.expectIdle();
      } finally {
        sql.restore();
      }
    }),
);
