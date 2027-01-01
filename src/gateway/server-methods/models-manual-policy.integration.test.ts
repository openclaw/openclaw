import { expect, it, vi } from "vitest";
import type { ModelsListResult } from "../../../packages/gateway-protocol/src/schema/agents-models-skills.js";
import * as authStore from "../../agents/auth-profiles/store-runtime.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { disconnectGatewayClient, startGatewayWithClient } from "../test-helpers.e2e.js";
import { MODELS_AUTH_INTEGRATION_ENV } from "../test-helpers.env.js";

it.each([true, false])(
  "models.list and session changes separate manual policy from defaults and auth=%s",
  async (authenticated) => {
    const state = await createOpenClawTestState({
      label: "manual-model-policy",
      env: { ...MODELS_AUTH_INTEGRATION_ENV },
    });
    const token = "manual-policy-fixture-token";
    const cfg = {
      agents: {
        defaults: {
          model: { primary: "fixture/automatic", fallbacks: ["fixture/fallback"] },
          modelPolicy: { allow: ["fixture/manual"] },
        },
        entries: { main: { workspace: state.workspaceDir } },
      },
      models: {
        catalogRefresh: { enabled: false },
        providers: {
          fixture: {
            api: "openai-completions",
            auth: "api-key",
            apiKey: authenticated ? "synthetic-policy-key" : undefined,
            baseUrl: "https://policy.example.invalid/v1",
            models: ["manual", "automatic", "fallback"].map((id) => ({
              id,
              name: id,
              contextWindow: 32_768,
            })),
          },
        },
      },
      plugins: { enabled: false },
      gateway: { mode: "local", auth: { mode: "token", token }, reload: { mode: "off" } },
    };
    try {
      const { client, server } = await startGatewayWithClient({
        cfg,
        configPath: state.configPath,
        token,
        scopes: ["operator.admin"],
      });
      try {
        await server.startupSettled;
        const configured = { agentId: "main", view: "configured" };
        const legacy = await client.request<ModelsListResult>("models.list", configured);
        expect(legacy.models.map((model) => model.id)).toEqual(["automatic", "fallback", "manual"]);
        expect(legacy.models.map((model) => model.contextWindow)).toEqual([32_768, 32_768, 32_768]);
        expect(
          legacy.models.every((model) => !Object.hasOwn(model, "manualSelectionAllowed")),
        ).toBe(true);
        expect(legacy.models.find((model) => model.id === "manual")?.available).toBe(authenticated);
        const catalog = await client.request<ModelsListResult>("models.list", {
          agentId: "main",
        });
        expect.soft(catalog.models).toMatchObject([{ provider: "fixture", id: "manual" }]);
        const key = "agent:main:manual-policy";
        await client.request("sessions.create", {
          key,
          agentId: "main",
          model: "fixture/manual",
        });
        for (const model of ["fixture/automatic", "fixture/fallback"]) {
          await expect
            .soft(client.request("sessions.patch", { key, model }))
            .rejects.toThrow("model not allowed");
        }
        const started = await client.request<{ runId: string }>("chat.send", {
          sessionKey: key,
          message: "/model default",
          idempotencyKey: `manual-policy-default-reset-${authenticated}`,
        });
        await expect(client.request("agent.wait", { runId: started.runId })).resolves.toMatchObject(
          { status: "ok" },
        );
        await expect(client.request("chat.history", { sessionKey: key })).resolves.toMatchObject({
          sessionInfo: { model: "automatic" },
        });
        await client.request("sessions.patch", { key, model: "fixture/manual" });
        await expect(client.request("sessions.patch", { key, model: null })).resolves.toBeDefined();
      } finally {
        await disconnectGatewayClient(client);
        await server.close({ reason: "Manual policy test complete" });
      }
    } finally {
      await state.cleanup();
    }
  },
);

it("round-trips a listed @ model without inventing an auth profile", async () => {
  const state = await createOpenClawTestState({
    label: "literal-model-id",
    env: { ...MODELS_AUTH_INTEGRATION_ENV },
  });
  const token = "literal-model-fixture-token";
  const cfg = {
    agents: {
      defaults: { model: "demo/x", models: { "demo/*": {} } },
      entries: { main: { workspace: state.workspaceDir } },
    },
    models: {
      catalogRefresh: { enabled: false },
      providers: {
        demo: {
          api: "openai-completions",
          apiKey: "synthetic-policy-key",
          baseUrl: "https://demo.invalid/v1",
          models: ["x", "x@test"].map((id) => ({
            id,
            name: id,
            reasoning: true,
            compat: { thinkingLevels: [id === "x" ? "low" : "max"] },
          })),
        },
      },
    },
    plugins: { enabled: false },
    gateway: { mode: "local", auth: { mode: "token", token }, reload: { mode: "off" } },
  };
  try {
    const { client, server } = await startGatewayWithClient({
      cfg,
      configPath: state.configPath,
      token,
      scopes: ["operator.admin"],
    });
    try {
      await server.startupSettled;
      const catalog = await client.request<ModelsListResult>("models.list", { view: "default" });
      const row = catalog.models.find(({ id }) => id === "x@test");
      expect(row).toMatchObject({
        provider: "demo",
        thinkingLevels: expect.arrayContaining([expect.objectContaining({ id: "max" })]),
      });
      const model = `${row?.provider}/${row?.id}`;
      const createdKey = "agent:main:profile-create";
      await client.request("sessions.create", { key: createdKey, agentId: "main", model });
      await expect(
        client.request("chat.history", { sessionKey: createdKey }),
      ).resolves.toMatchObject({ sessionInfo: { model: "x" } });
      using lookup = vi.spyOn(authStore, "prepareAuthProfileProvider");
      await expect
        .soft(client.request("sessions.patch", { key: createdKey, model }))
        .rejects.toThrow("new session");
      await expect
        .soft(client.request("chat.history", { sessionKey: createdKey }))
        .resolves.toMatchObject({ sessionInfo: { model: "x" } });
      for (const thinkingLevel of [undefined, "max"]) {
        const key = `agent:main:literal-${thinkingLevel ?? "auto"}`;
        const patch = await client.request<{ entry: Record<string, unknown> }>("sessions.patch", {
          key,
          model,
          agentRuntime: thinkingLevel ? "openclaw" : undefined,
          thinkingLevel,
        });
        expect.soft(patch.entry.authProfileOverride).toBeUndefined();
        expect
          .soft(patch.entry)
          .toMatchObject({ providerOverride: "demo", modelOverride: "x@test" });
        if (thinkingLevel) {
          expect(patch.entry).toMatchObject({
            thinkingLevel: "max",
            agentRuntimeOverride: "openclaw",
          });
        }
        await expect
          .soft(client.request("chat.history", { sessionKey: key }))
          .resolves.toMatchObject({
            sessionInfo: { model: "x@test" },
          });
      }
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      await disconnectGatewayClient(client);
      await server.close({ reason: "Literal model test complete" });
    }
  } finally {
    await state.cleanup();
  }
});
