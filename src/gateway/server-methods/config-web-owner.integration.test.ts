import { chmod } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { getRuntimeConfig } from "../../config/io.js";
import * as secrets from "../../secrets/resolve.js";
import {
  createModelsTestState,
  modelsTestConfig,
  startModelsGateway,
} from "./models-integration.test-support.js";

it(
  "reuses the unchanged web search credential across agent edits but refreshes on rotation and ref changes",
  { timeout: 120_000 },
  async () => {
    await using state = await createModelsTestState("web-owner", {
      env: {
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
        OPENCLAW_TEST_MINIMAL_GATEWAY: "0",
        UI_LOCALE: undefined,
      },
    });
    const path = await state.writeJson("fixture.json", { key: "before-rotation" });
    await chmod(path, 0o600);
    const token = "web-owner-test-token";
    const search = (id: string) => ({
      entries: {
        google: {
          enabled: true,
          config: { webSearch: { apiKey: { source: "file" as const, provider: "fixture", id } } },
        },
      },
    });
    const config = modelsTestConfig(state, token, {
      secrets: { providers: { fixture: { source: "file", path, mode: "json" } } },
      tools: { web: { search: { provider: "gemini" } } },
      plugins: { allow: ["google"], slots: { memory: "none" }, ...search("/key") },
      gateway: { reload: { mode: "hybrid" } },
    });
    await state.writeConfig(config);
    const hotReloadRecovery = vi.fn(() => ({ status: "emitted" as const }));
    await using gateway = await startModelsGateway(state, config, token, { hotReloadRecovery });
    await gateway.server.startupSettled;
    const patch = async (change: object) => {
      const { hash } = await gateway.client.request<{ hash: string }>("config.get", {});
      await expect(
        gateway.client.request("config.patch", {
          baseHash: hash,
          raw: JSON.stringify(change),
          response: "summary",
        }),
      ).resolves.toMatchObject({ ok: true });
    };
    const expectKey = (apiKey: string) =>
      expect(getRuntimeConfig().plugins?.entries?.google?.config).toMatchObject({
        webSearch: { apiKey },
      });
    await patch({ ui: { prefs: { chatShowToolCalls: true } } });
    expectKey("before-rotation");
    using lookups = vi.spyOn(secrets, "resolveSecretRefValues");
    await patch({ ui: { prefs: { locale: "${UI_LOCALE:-fr}" } } });
    expect(getRuntimeConfig().ui?.prefs?.locale).toBe("fr");
    expect(lookups.mock.calls.length).toBe(0);
    expectKey("before-rotation");
    await state.writeJson("fixture.json", { key: "after-rotation", other: "replacement" });
    for (const defaults of [
      { timeoutSeconds: 45 },
      { promptCacheKeepWarm: false },
      { silentReply: { group: "allow" } },
      { pdfMaxPages: 30 },
    ]) {
      await patch({ agents: { defaults } });
      expect(getRuntimeConfig().agents?.defaults).toMatchObject(defaults);
      expect(lookups.mock.calls.length).toBe(0);
      expectKey("before-rotation");
    }
    await gateway.client.request("secrets.reload", {});
    expect(lookups.mock.calls.length).toBe(1);
    expectKey("after-rotation");
    await patch({ agents: { defaults: { timeoutSeconds: 90 } }, plugins: search("/other") });
    expectKey("replacement");
    expect(hotReloadRecovery).not.toHaveBeenCalled();
  },
);
