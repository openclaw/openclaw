import fs from "node:fs/promises";
import { expect, it } from "vitest";
import {
  type ModelsAuthSetApiKeyResult,
  validateModelsAuthSetApiKeyResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { loadPersistedAuthProfileStore } from "../../agents/auth-profiles/persisted.js";
import { upsertAuthProfileWithLockOrThrow } from "../../agents/auth-profiles/profiles.js";
import { acquireGatewayLock } from "../../infra/gateway-lock.js";
import { captureGatewayStateOwner } from "../../infra/gateway-state-owner.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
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
  const lock = await acquireGatewayLock({ env: state.env, allowInTests: true, role: "gateway" });
  try {
    await lock!.run(async () => {
      const { client, server, port } = await startGatewayWithClient({
        cfg,
        configPath: state.configPath,
        token,
        scopes: ["operator.admin"],
      });
      try {
        await server.startupSettled;
        const owner = captureGatewayStateOwner(resolveOpenClawStateSqlitePath(state.env));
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
        await expect(
          client.request("models.authSetApiKey", {
            ...request,
            apiKey: "export FIXTURE_\r\n\tAPI_KEY=synthetic-second-key",
          }),
        ).rejects.toMatchObject({
          message: expect.stringContaining("Paste only the key"),
          details: { mutationAccepted: false },
        });
        expect(persisted()).toEqual({
          [saved.profileId]: expect.objectContaining({ key: request.apiKey }),
        });
        await expect(
          client.request("models.authSetApiKey", {
            provider: "openai",
            apiKey: ["eyJhbGciOiJub25l", "eyJzdWIiOiJjb2RleCJ9", "signature123456"].join("."),
            agentId: "main",
          }),
        ).rejects.toThrow(
          "Use an OpenAI API key instead, or connect OpenAI with Codex login or Sign in with ChatGPT in Settings → Models.",
        );
        expect(owner?.role).toBe("gateway");
        if (!owner?.ownerId) {
          throw new Error("The real Gateway did not acquire state ownership");
        }
        await expect(
          client.request("models.authSetApiKey", {
            provider: "openai",
            apiKey: ["eyJhbGciOiJub25l", "eyJzdWIiOiJjb2RleCJ9", "signature123456"].join("."),
            agentId: "main",
            expectedOwnerId: owner.ownerId,
          }),
        ).rejects.toThrow(
          "Stop the Gateway through its service owner first, then run openclaw models auth paste-token --provider openai --agent main for token auth material.",
        );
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
    });
  } finally {
    await lock?.release();
    await state.cleanup();
  }
});

it("models.authSetApiKey reports a key-first billing move apart from the apply warning", async () => {
  const state = await createOpenClawTestState({
    label: "models-auth-api-key-billing",
    env: { ...MODELS_AUTH_INTEGRATION_ENV },
  });
  const token = "api-key-billing-fixture-token";
  const cfg = {
    auth: {
      order: { fixture: ["fixture:manual", "fixture:account"] },
      profiles: {
        "fixture:account": { provider: "fixture", mode: "token" },
        "fixture:manual": { provider: "fixture", mode: "api_key" },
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

it("models.authSetApiKey keeps the shared key for CLI saves and replaces it for app saves", async () => {
  const state = await createOpenClawTestState({
    label: "models-auth-api-key-agent",
    env: { ...MODELS_AUTH_INTEGRATION_ENV },
  });
  const token = "api-key-agent-fixture-token";
  const cfg = {
    agents: {
      ownership: "explicit",
      entries: { main: { workspace: state.workspaceDir }, work: {} },
    },
    models: {
      providers: { bound: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "inline", models: [] } },
    },
    plugins: { enabled: false },
    gateway: { mode: "local", auth: { mode: "token", token }, reload: { mode: "off" } },
  };
  const lock = await acquireGatewayLock({ env: state.env, allowInTests: true, role: "gateway" });
  try {
    await lock!.run(async () => {
      await upsertAuthProfileWithLockOrThrow({
        profileId: "fixture:manual",
        credential: { type: "api_key", provider: "fixture", key: "shared-key" },
      });
      const { client, server } = await startGatewayWithClient({
        cfg,
        configPath: state.configPath,
        token,
        scopes: ["operator.admin"],
      });
      try {
        await server.startupSettled;
        const owner = captureGatewayStateOwner(resolveOpenClawStateSqlitePath(state.env));
        const save = (provider: string, apiKey: string, expectedOwnerId?: string) =>
          client.request<ModelsAuthSetApiKeyResult>("models.authSetApiKey", {
            provider,
            apiKey,
            agentId: "work",
            ...(expectedOwnerId ? { expectedOwnerId } : {}),
          });
        const sharedKey = () => loadPersistedAuthProfileStore()?.profiles["fixture:manual"];
        await expect(save("bound", "work-key", owner!.ownerId)).rejects.toMatchObject({
          message: expect.stringContaining("Nothing was saved."),
          details: { mutationAccepted: false },
        });
        await save("fixture", "app-key");
        expect(sharedKey()).toMatchObject({ key: "app-key" });
        expect((await save("fixture", "work-key", owner!.ownerId)).warning).toContain(
          "Saved for work only.",
        );
        expect(sharedKey()).toMatchObject({ key: "app-key" });
      } finally {
        await disconnectGatewayClient(client);
        await server.close({ reason: "agent API-key contract test complete" });
      }
    });
  } finally {
    await lock?.release();
    await state.cleanup();
  }
});
