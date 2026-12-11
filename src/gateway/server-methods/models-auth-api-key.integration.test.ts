import fs from "node:fs/promises";
import { expect, it } from "vitest";
import {
  type ModelsAuthSetApiKeyResult,
  validateModelsAuthSetApiKeyResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { loadPersistedAuthProfileStore } from "../../agents/auth-profiles/persisted.js";
import { upsertAuthProfileWithLockOrThrow } from "../../agents/auth-profiles/profiles.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  connectGatewayClient,
  disconnectGatewayClient,
  startGatewayWithClient,
} from "../test-helpers.e2e.js";
import { MODELS_AUTH_INTEGRATION_ENV } from "../test-helpers.env.js";

it("models.authSetApiKey validates the old wire request, saves the key, and allows its models", async () => {
  const state = await createOpenClawTestState({
    label: "models-auth-api-key",
    env: { ...MODELS_AUTH_INTEGRATION_ENV },
  });
  const token = "api-key-contract-fixture-token";
  const cfg = {
    agents: {
      defaults: { modelPolicy: { allow: ["other/*"] } },
      entries: { main: { workspace: state.workspaceDir } },
    },
    plugins: { enabled: false },
    gateway: { mode: "local", auth: { mode: "token", token }, reload: { mode: "off" } },
  };
  try {
    const { client, server, port } = await startGatewayWithClient({
      cfg,
      configPath: state.configPath,
      token,
      scopes: ["operator.admin"],
    });
    try {
      await server.startupSettled;
      const request = { provider: " Fixture ", apiKey: "synthetic-first-key", agentId: "" };
      const saved = await client.request<ModelsAuthSetApiKeyResult>("models.authSetApiKey", {
        ...request,
        futureField: true,
      });
      expect(validateModelsAuthSetApiKeyResult(saved)).toBe(true);
      expect(saved).toMatchObject({ provider: "fixture", profileId: "fixture:manual" });
      const persisted = () => loadPersistedAuthProfileStore()?.profiles;
      expect(persisted()?.[saved.profileId]).toMatchObject({
        type: "api_key",
        provider: "fixture",
        key: request.apiKey,
      });
      const savedConfig = JSON.parse(await fs.readFile(state.configPath, "utf8"));
      expect(savedConfig.agents.defaults.modelPolicy.allow).toEqual(["other/*", "fixture/*"]);
      for (const invalid of [
        { ...request, provider: "" },
        { ...request, apiKey: "\n\t" },
        { ...request, provider: 1 },
        { ...request, agentId: "retired" },
        { ...request, provider: "openai", apiKey: "not-an-api-key" },
        { ...request, expectedOwnerId: "wrong-owner" },
        { ...request, expectedOwnerId: "" },
      ]) {
        await expect(client.request("models.authSetApiKey", invalid)).rejects.toThrow();
      }
      expect(persisted()).toEqual({
        [saved.profileId]: expect.objectContaining({ key: request.apiKey }),
      });
      const reader = await connectGatewayClient({
        url: `ws://127.0.0.1:${port}`,
        token,
        scopes: ["operator.read"],
      });
      try {
        await expect(reader.request("models.authSetApiKey", request)).rejects.toThrow(
          "operator.admin",
        );
      } finally {
        await disconnectGatewayClient(reader);
      }
      expect(persisted()?.[saved.profileId]).toMatchObject({ key: request.apiKey });
    } finally {
      await disconnectGatewayClient(client);
      await server.close({ reason: "API-key contract test complete" });
    }
  } finally {
    await state.cleanup();
  }
});

it("models.authSetApiKey reports a key-first billing move apart from the apply warning", async () => {
  const state = await createOpenClawTestState({
    label: "models-auth-api-key-billing",
    env: { ...MODELS_AUTH_INTEGRATION_ENV },
  });
  const token = "api-key-billing-fixture-token";
  // The user's order already prefers the key, but only the subscription sign-in is stored.
  const cfg = {
    auth: {
      order: { fixture: ["fixture:manual", "fixture:account"] },
      profiles: {
        "fixture:account": { provider: "fixture", mode: "token" },
        "fixture:manual": { provider: "fixture", mode: "api_key" },
        "fixture:spare": { provider: "fixture", mode: "api_key" },
      },
    },
    agents: {
      defaults: { modelPolicy: { allow: ["fixture/*"] } },
      entries: { main: { workspace: state.workspaceDir, model: "fixture/model-a" } },
    },
    plugins: { enabled: false },
    gateway: { mode: "local", auth: { mode: "token", token }, reload: { mode: "off" } },
  };
  try {
    await upsertAuthProfileWithLockOrThrow({
      profileId: "fixture:account",
      credential: { type: "token", provider: "fixture", token: "synthetic-plan-token" },
    });
    const { client, server } = await startGatewayWithClient({
      cfg,
      configPath: state.configPath,
      token,
      scopes: ["operator.admin"],
    });
    try {
      await server.startupSettled;
      const save = () =>
        client.request<ModelsAuthSetApiKeyResult>("models.authSetApiKey", {
          provider: "fixture",
          apiKey: "synthetic-metered-key",
        });
      const saved = await save();
      expect(validateModelsAuthSetApiKeyResult(saved)).toBe(true);
      const route =
        "fixture/model-a via subscription/OAuth profile fixture:account -> fixture/model-a via metered API-key profile fixture:manual";
      expect(saved).toEqual({
        provider: "fixture",
        profileId: "fixture:manual",
        billingRouteWarnings: [
          expect.stringContaining(`agents.entries.main.model.primary (agent main): ${route}`),
          expect.stringContaining(`agents.entries.main.subagents.model (agent main): ${route}`),
        ],
      });
      const backup = {
        provider: "fixture",
        apiKey: "synthetic-spare-key",
        profileId: "fixture:spare",
      };
      expect(await client.request("models.authSetApiKey", backup)).toEqual({
        provider: "fixture",
        profileId: "fixture:spare",
      });
      const spare = await client.request<ModelsAuthSetApiKeyResult>("models.authSetApiKey", {
        ...backup,
        includeProfileOrderNotice: true,
      });
      expect(validateModelsAuthSetApiKeyResult(spare)).toBe(true);
      expect(spare).toEqual({
        provider: "fixture",
        profileId: "fixture:spare",
        profileOrderNotice: expect.stringContaining("fixture:spare is outside"),
      });
      // A repeated save leaves billing where it is and reports nothing.
      expect(await save()).toEqual({ provider: "fixture", profileId: "fixture:manual" });
    } finally {
      await disconnectGatewayClient(client);
      await server.close({ reason: "API-key billing contract test complete" });
    }
  } finally {
    await state.cleanup();
  }
});

it("models.authSetApiKey updates an explicit profileId live and rejects mismatched profiles", async () => {
  const state = await createOpenClawTestState({
    label: "models-auth-api-key-profile-id",
    env: { ...MODELS_AUTH_INTEGRATION_ENV },
  });
  const token = "api-key-profile-id-fixture-token";
  const cfg = {
    agents: {
      entries: { main: { workspace: state.workspaceDir } },
    },
    plugins: { enabled: false },
    gateway: { mode: "local", auth: { mode: "token", token }, reload: { mode: "off" } },
  };
  try {
    await upsertAuthProfileWithLockOrThrow({
      profileId: "openrouter:default",
      credential: { type: "api_key", provider: "openrouter", key: "sk-or-stale-key" },
    });
    await upsertAuthProfileWithLockOrThrow({
      profileId: "other:default",
      credential: { type: "api_key", provider: "other", key: "sk-other-key" },
    });
    const { client, server } = await startGatewayWithClient({
      cfg,
      configPath: state.configPath,
      token,
      scopes: ["operator.admin"],
    });
    try {
      await server.startupSettled;
      const saved = await client.request<ModelsAuthSetApiKeyResult>("models.authSetApiKey", {
        provider: "openrouter",
        apiKey: "sk-or-fresh-key",
        profileId: "openrouter:default",
      });
      expect(validateModelsAuthSetApiKeyResult(saved)).toBe(true);
      expect(saved).toMatchObject({
        provider: "openrouter",
        profileId: "openrouter:default",
      });
      const persisted = loadPersistedAuthProfileStore()?.profiles;
      expect(persisted?.["openrouter:default"]).toMatchObject({
        type: "api_key",
        provider: "openrouter",
        key: "sk-or-fresh-key",
      });
      expect(persisted?.["openrouter:manual"]).toBeUndefined();

      // Reject cross-provider profile overwrite.
      await expect(
        client.request("models.authSetApiKey", {
          provider: "openrouter",
          apiKey: "sk-or-fresh-key",
          profileId: "other:default",
        }),
      ).rejects.toThrow(/another sign-in/i);
    } finally {
      await disconnectGatewayClient(client);
      await server.close({ reason: "API-key profileId contract test complete" });
    }
  } finally {
    await state.cleanup();
  }
});
