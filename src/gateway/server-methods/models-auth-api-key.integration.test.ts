import fs from "node:fs/promises";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import {
  type ModelsAuthSetApiKeyResult,
  type ModelsListResult,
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
import { waitForCatalogPublication } from "./models-auth-catalog.test-support.js";
import {
  createCatalogState,
  createCatalogModel,
  writeCatalogPlugin,
} from "./models-catalog-fixture.test-support.js";
import { serveModelsEndpoint } from "./models-integration.test-support.js";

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

it(
  "models.authSetApiKey replaces a private audio profile, refreshes chat auth, and rejects mismatched profiles",
  { timeout: 120_000 },
  async ({ signal }) => {
    await using state = await createCatalogState("models-audio-key-refresh");
    const provider = "audio-catalog";
    const profileId = `${provider}:transcription`;
    const privateKey = "synthetic-private-audio-key";
    const chatKey = "synthetic-public-chat-key";
    const requests: Array<string | undefined> = [];
    await using endpoint = await serveModelsEndpoint(
      createServer((request, response) => {
        requests.push(request.headers.authorization);
        const accepted = request.headers.authorization === `Bearer ${chatKey}`;
        response.writeHead(accepted ? 200 : 401, { "content-type": "application/json" });
        response.end(JSON.stringify(accepted ? [createCatalogModel("listed-chat")] : []));
      }),
    );
    const { baseUrl } = endpoint;
    const pluginPath = await writeCatalogPlugin(
      state,
      provider,
      `module.exports = {
    id: "audio-catalog", register(api) {
      api.registerProvider({ id: "audio-catalog", label: "Audio catalog", auth: [],
        catalog: { order: "profile", async run(ctx) {
          const auth = ctx.resolveProviderAuth("audio-catalog");
          if (!auth.discoveryApiKey) return null;
          const response = await fetch(${JSON.stringify(baseUrl)} + "/models", {
            headers: { Authorization: "Bearer " + auth.discoveryApiKey },
          });
          return { provider: { baseUrl: ${JSON.stringify(baseUrl)}, api: "openai-completions", models: await response.json() },
            outcomes: [{ provider: "audio-catalog", profileId: auth.profileId, status: response.ok ? "ready" : "auth-rejected" }] };
        } },
      });
    },
  };`,
      {
        modelCatalog: {
          discovery: { [provider]: "refreshable" },
          providers: {
            [provider]: {
              baseUrl,
              api: "openai-completions",
              models: [createCatalogModel("metadata-only")],
            },
          },
        },
      },
    );
    const token = "synthetic-audio-refresh-gateway-token";
    await state.writeAuthProfiles({
      version: 1,
      profiles: {
        [profileId]: { type: "api_key", provider, key: "synthetic-old-audio-key" },
        "other:default": { type: "api_key", provider: "other", key: "synthetic-other-key" },
      },
    });
    const { client, server } = await startGatewayWithClient({
      cfg: {
        agents: { entries: { main: { workspace: state.workspaceDir } } },
        tools: {
          media: {
            audio: { baseUrl: "https://transcription.example.test/v1" },
            models: [{ provider, profile: profileId, capabilities: ["audio"] }],
          },
        },
        models: { catalogRefresh: { enabled: false } },
        plugins: { allow: [provider], load: { paths: [pluginPath] }, slots: { memory: "none" } },
        gateway: { mode: "local", auth: { mode: "token", token }, reload: { mode: "off" } },
      },
      configPath: state.configPath,
      token,
      scopes: ["operator.admin"],
    });
    try {
      await server.startupSettled;
      const saved = await client.request<ModelsAuthSetApiKeyResult>("models.authSetApiKey", {
        provider,
        profileId,
        apiKey: privateKey,
      });
      expect(validateModelsAuthSetApiKeyResult(saved)).toBe(true);
      expect(saved).toMatchObject({ provider, profileId });
      const persisted = loadPersistedAuthProfileStore()?.profiles;
      expect(persisted?.[profileId]).toMatchObject({ type: "api_key", provider, key: privateKey });
      expect(persisted?.[`${provider}:manual`]).toBeUndefined();
      await expect(
        client.request("models.authSetApiKey", {
          provider,
          profileId: "other:default",
          apiKey: chatKey,
        }),
      ).rejects.toThrow(/another sign-in/i);
      const read = () =>
        client.request<ModelsListResult>("models.list", { agentId: "main", view: "all" });
      expect(
        (await read()).models.filter((model) => model.provider === provider && model.available),
      ).toEqual([]);
      await expect(
        client.request("models.probe", { provider, profileId, agentId: "main" }),
      ).resolves.toMatchObject({ status: "skipped" });
      expect(requests).toEqual([]);
      await client.request("models.authSetApiKey", {
        provider,
        profileId: `${provider}:chat`,
        apiKey: chatKey,
      });
      const listed = await waitForCatalogPublication({
        signal,
        read,
        ready: (result) =>
          result.models.some(
            (model) =>
              model.provider === provider && model.id === "listed-chat" && model.available === true,
          ),
      });
      expect(listed.models).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ provider, id: "listed-chat", available: true }),
        ]),
      );
      expect(requests).toContain(`Bearer ${chatKey}`);
      await client.request("models.authSetApiKey", {
        provider,
        profileId: `${provider}:chat`,
        apiKey: "synthetic-bad-chat-key",
      });
      const failed = await waitForCatalogPublication({
        signal,
        read,
        ready: (result) =>
          result.providerOutcomes?.some(
            (outcome) => outcome.provider === provider && outcome.status === "auth-rejected",
          ) === true,
      });
      expect(failed.providerOutcomes).toEqual(
        expect.arrayContaining([expect.objectContaining({ provider, status: "auth-rejected" })]),
      );
      expect(requests).not.toContain(`Bearer ${privateKey}`);
    } finally {
      await disconnectGatewayClient(client);
      await server.close({ reason: "Audio key refresh test complete" });
    }
  },
);
