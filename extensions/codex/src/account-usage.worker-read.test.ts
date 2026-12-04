import "openclaw/plugin-sdk/compiled-subprocess-testing";
import { saveAuthProfileStore } from "openclaw/plugin-sdk/agent-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { updateAuthProfileStoreWithLock } from "openclaw/plugin-sdk/provider-auth";
import { observeHostDataSql } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { expect, it } from "vitest";
import { createCodexAccountUsageTestFixture } from "./account-usage.test-support.js";
import { createCodexTestMemberAccess } from "./app-server/test-support.js";

it.each([false, true])(
  "checks persisted account authority off the main thread before disclosing usage (revoked: %s)",
  async (revoke) => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const agentDir = state.agentDir("fixture");
      const profileId = "openai:usage-fixture";
      const config: OpenClawConfig = {
        agents: { entries: { fixture: { agentDir } } },
        plugins: { enabled: false },
      };
      await state.writeConfig(config);
      saveAuthProfileStore({ version: 1, profiles: {} }, undefined, {
        filterExternalAuthProfiles: false,
        syncExternalCli: false,
      });
      await state.writeAuthProfiles(
        {
          version: 1,
          profiles: {
            [profileId]: {
              type: "token",
              provider: "openai",
              token: createCodexTestMemberAccess(),
            },
          },
        },
        "fixture",
      );
      const revocation: {
        store: Awaited<ReturnType<typeof updateAuthProfileStoreWithLock>>;
      } = { store: null };
      const { readUsage, readCodexAppServerUsage } = createCodexAccountUsageTestFixture();
      readCodexAppServerUsage.mockImplementation(async (options) => {
        options.assertCurrent?.();
        if (revoke) {
          revocation.store = await updateAuthProfileStoreWithLock({
            agentDir,
            saveOptions: { filterExternalAuthProfiles: false, syncExternalCli: false },
            updater(store) {
              delete store.profiles[profileId];
              return true;
            },
          });
        }
        const primary = { usedPercent: 42, windowDurationMins: 300 };
        return { rateLimits: { rateLimits: { limitId: "codex", primary } } };
      });
      const sql = observeHostDataSql();
      try {
        const respond = await readUsage(config, { agentId: "fixture", profileId }, null);
        if (revoke) {
          expect(revocation.store?.profiles[profileId]).toBeUndefined();
          expect(revocation.store).not.toBeNull();
        }
        expect(respond).toHaveBeenCalledExactlyOnceWith(
          !revoke,
          revoke
            ? undefined
            : expect.objectContaining({
                providers: [expect.objectContaining({ provider: "openai" })],
              }),
          ...(revoke ? [expect.objectContaining({ code: "UNAVAILABLE" })] : []),
        );
        expect(sql.queries).toEqual([]);
      } finally {
        sql.restore();
        readCodexAppServerUsage.mockRestore();
      }
    });
  },
);
