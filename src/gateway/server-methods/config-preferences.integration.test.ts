import { chmod } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { getRuntimeConfig } from "../../config/io.js";
import * as secrets from "../../secrets/resolve.js";
import { createCatalogModel } from "./models-catalog-fixture.test-support.js";
import {
  createModelsTestState,
  modelsTestConfig,
  startModelsGateway,
} from "./models-integration.test-support.js";

it(
  "keeps chat and agent display writes off the credential provider until an explicit reload",
  { timeout: 120_000 },
  async () => {
    await using state = await createModelsTestState("chat-prefs-secrets", {
      env: { OPENCLAW_TEST_MINIMAL_GATEWAY: "0" },
    });
    const path = await state.writeJson("fixture.json", { key: "before-rotation" });
    await chmod(path, 0o600);
    const token = "preference-test-token";
    const cfg = modelsTestConfig(state, token, {
      secrets: { providers: { fixture: { source: "file", path, mode: "json" } } },
      models: {
        providers: {
          fixture: {
            baseUrl: "https://fixture.invalid/v1",
            api: "openai-completions",
            apiKey: { source: "file", provider: "fixture", id: "/key" },
            models: [createCatalogModel("one")],
          },
        },
      },
      gateway: { reload: { mode: "hybrid" } },
    });
    await state.writeConfig(cfg);
    const hotReloadRecovery = vi.fn(() => ({ status: "emitted" as const }));
    await using gateway = await startModelsGateway(state, cfg, token, { hotReloadRecovery });
    await gateway.server.startupSettled;
    const { client } = gateway;
    const setPreference = (chatShowToolCalls: boolean) =>
      client.request("config.patch", {
        raw: JSON.stringify({ ui: { prefs: { chatShowToolCalls } } }),
        response: "summary",
      });
    await setPreference(false);
    await state.writeJson("fixture.json", { key: "after-rotation", other: "changed-ref" });
    using lookups = vi.spyOn(secrets, "resolveSecretRefValuesSettledByProvider");
    await expect(setPreference(true)).resolves.toMatchObject({ ok: true });
    expect(getRuntimeConfig().ui?.prefs?.chatShowToolCalls).toBe(true);
    expect(lookups.mock.calls.length).toBe(0);
    expect(getRuntimeConfig().models?.providers?.fixture?.apiKey).toBe("before-rotation");
    const patchDisplay = async (name: string | null, identity: { name: string } | null) => {
      const { hash } = await client.request<{ hash: string }>("config.get", {});
      await expect(
        client.request("config.patch", {
          baseHash: hash,
          raw: JSON.stringify({ agents: { entries: { main: { name, identity } } } }),
          response: "summary",
        }),
      ).resolves.toMatchObject({ ok: true });
    };
    await patchDisplay("Renamed", { name: "Assistant" });
    expect(getRuntimeConfig().agents?.entries?.main).toMatchObject({
      name: "Renamed",
      identity: { name: "Assistant" },
      workspace: state.workspaceDir,
    });
    expect(lookups.mock.calls.length).toBe(0);
    await patchDisplay(null, null);
    expect(getRuntimeConfig().agents?.entries?.main?.name).toBeUndefined();
    expect(getRuntimeConfig().agents?.entries?.main?.identity).toBeUndefined();
    expect(lookups.mock.calls.length).toBe(0);
    expect(getRuntimeConfig().models?.providers?.fixture?.apiKey).toBe("before-rotation");
    await client.request("secrets.reload", {});
    expect(lookups.mock.calls.length).toBe(1);
    expect(getRuntimeConfig().models?.providers?.fixture?.apiKey).toBe("after-rotation");
    const { hash } = await client.request<{ hash: string }>("config.get", {});
    await client.request("config.patch", {
      baseHash: hash,
      raw: JSON.stringify({
        ui: { prefs: { chatShowToolCalls: false } },
        agents: { entries: { main: { name: "Mixed" } } },
        models: { providers: { fixture: { apiKey: { id: "/other" } } } },
      }),
      response: "summary",
    });
    expect(getRuntimeConfig().models?.providers?.fixture?.apiKey).toBe("changed-ref");
    expect(getRuntimeConfig().agents?.entries?.main?.name).toBe("Mixed");
    expect(hotReloadRecovery).not.toHaveBeenCalled();
  },
);
