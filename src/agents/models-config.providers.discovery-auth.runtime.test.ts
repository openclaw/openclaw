import { expect, it } from "vitest";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { prepareProviderCatalogOAuthAuth } from "./models-config.providers.discovery-auth.runtime.js";
import { createProviderAuthResolver } from "./models-config.providers.secrets.js";

it("keeps the profiles a catalog excludes when OAuth preparation wraps its resolver", async () => {
  const authStore: AuthProfileStore = {
    version: 1,
    profiles: {
      "openai:audio": { type: "api_key", provider: "openai", key: "sk-audio" },
      "openai:main": { type: "api_key", provider: "openai", key: "sk-main" },
    },
  };
  const { resolveProviderAuth } = await prepareProviderCatalogOAuthAuth({
    agentDir: "/tmp/openclaw-agent",
    authStore,
    env: {},
    provider: "openai",
    resolveProviderAuth: createProviderAuthResolver({}, authStore),
    isActive: () => true,
    onPreparationFailure: () => {},
  });
  expect(resolveProviderAuth("openai", { excludeProfileIds: ["openai:audio"] })).toMatchObject({
    apiKey: "sk-main",
    profileId: "openai:main",
  });
});
