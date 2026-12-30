import path from "node:path";
import { expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { prepareSharedAuthStoreOwnership } from "./auth-profiles/path-resolve.async.js";
import { upsertAuthProfile } from "./auth-profiles/profiles.js";
import { hasAvailableAuthForProvider } from "./model-auth-model.js";
import { resolveApiKeyForProviderCore } from "./model-auth-provider.js";

it.each([
  { name: "uses the shared login", own: undefined, expected: "ops-key" },
  { name: "prefers its own login", own: "openai:ops", expected: "analyst-key" },
  { name: "prefers its own differently named login", own: "openai:own", expected: "analyst-key" },
])("$name when another agent owns the shared logins", async ({ own, expected }) => {
  await withOpenClawTestState(
    { layout: "state-only", env: { OPENAI_API_KEY: undefined } },
    async (state) => {
      await prepareSharedAuthStoreOwnership();
      const dir = (id: string) => path.join(state.stateDir, "agents", id, "agent");
      const save = (agentId: string, profileId: string) =>
        upsertAuthProfile({
          profileId,
          credential: { type: "api_key", provider: "openai", key: `${agentId}-key` },
          agentDir: dir(agentId),
        });
      save("ops", "openai:ops");
      if (own) {
        save("analyst", own);
      }
      const cfg: OpenClawConfig = {
        agents: {
          ownership: "explicit",
          defaults: { authInheritance: { agentId: "ops" } },
          entries: { ops: {}, analyst: {} },
        },
      };
      const lookup = { provider: "openai", cfg, agentDir: dir("analyst") };
      expect(await hasAvailableAuthForProvider(lookup)).toBe(true);
      expect((await resolveApiKeyForProviderCore(lookup)).apiKey).toBe(expected);
    },
  );
});
