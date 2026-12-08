import fs from "node:fs/promises";
import { expect, it } from "vitest";
import {
  type ModelsAuthSetApiKeyResult,
  validateModelsAuthSetApiKeyResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { loadPersistedAuthProfileStore } from "../../agents/auth-profiles/persisted.js";
import { upsertAuthProfileWithLockOrThrow } from "../../agents/auth-profiles/profiles.js";
import { getActiveSecretsRuntimeSnapshot } from "../../secrets/runtime.js";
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
        await expect(reader.request("secrets.store.references", {})).rejects.toThrow(
          "operator.admin",
        );
        await expect(reader.request("models.authSetApiKey", request)).rejects.toThrow(
          "operator.admin",
        );
      } finally {
        await disconnectGatewayClient(reader);
      }
      expect(persisted()?.[saved.profileId]).toMatchObject({ key: request.apiKey });
      const reference = { source: "store", provider: "default", id: "HF_TOKEN" } as const;
      await client.request("secrets.store.set", {
        name: reference.id,
        value: "synthetic-reusable-key",
        kind: "secret",
        ifAbsent: true,
      });
      expect(await client.request("secrets.store.references", {})).toMatchObject({
        provider: "default",
        entries: [{ name: "HF_TOKEN", kind: "secret" }],
      });
      await client.request("models.authSetApiKey", { ...request, apiKey: reference });
      expect(persisted()?.[saved.profileId]).toMatchObject({ type: "api_key", keyRef: reference });
      expect(persisted()?.[saved.profileId]).not.toHaveProperty("key");
      expect(
        getActiveSecretsRuntimeSnapshot()
          ?.authStores.flatMap((entry) => Object.entries(entry.store.profiles))
          .find(([id]) => id === saved.profileId)?.[1],
      ).toMatchObject({ key: "synthetic-reusable-key", keyRef: reference });
      expect(await fs.readFile(state.configPath, "utf8")).not.toContain("synthetic-reusable-key");
      await client.request("secrets.store.set", {
        name: reference.id,
        value: "synthetic-rotated-key",
        kind: "secret",
      });
      expect(persisted()?.[saved.profileId]).toMatchObject({ keyRef: reference });
      expect(persisted()?.[saved.profileId]).not.toHaveProperty("key");
    } finally {
      await disconnectGatewayClient(client);
      await server.close({ reason: "API-key contract test complete" });
    }
  } finally {
    await state.cleanup();
  }
});

it.each(["inline", "reference"] as const)(
  "models.authSetApiKey reports a %s key-first billing move apart from the apply warning",
  async (input) => {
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
        if (input === "reference") {
          await client.request("secrets.store.set", {
            name: "BILLING_API_KEY",
            value: "synthetic-metered-key",
            kind: "secret",
            ifAbsent: true,
          });
        }
        const save = () =>
          client.request<ModelsAuthSetApiKeyResult>("models.authSetApiKey", {
            provider: "fixture",
            apiKey:
              input === "inline"
                ? "synthetic-metered-key"
                : { source: "store", provider: "default", id: "BILLING_API_KEY" },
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
  },
);
