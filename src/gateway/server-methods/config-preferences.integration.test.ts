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
  "keeps chat, agent display, response and input preference writes off the credential provider until an explicit reload",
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
    const patchAgents = async (agents: object) => {
      const { hash } = await client.request<{ hash: string }>("config.get", {});
      await expect(
        client.request("config.patch", {
          baseHash: hash,
          raw: JSON.stringify({ agents }),
          response: "summary",
        }),
      ).resolves.toMatchObject({ ok: true });
    };
    await patchAgents({ entries: { main: { name: "Renamed", identity: { name: "Assistant" } } } });
    expect(getRuntimeConfig().agents?.entries?.main).toMatchObject({
      name: "Renamed",
      identity: { name: "Assistant" },
      workspace: state.workspaceDir,
    });
    expect(lookups.mock.calls.length).toBe(0);
    await patchAgents({ entries: { main: { name: null, identity: null } } });
    expect(getRuntimeConfig().agents?.entries?.main?.name).toBeUndefined();
    expect(getRuntimeConfig().agents?.entries?.main?.identity).toBeUndefined();
    expect(lookups.mock.calls.length).toBe(0);
    expect(getRuntimeConfig().models?.providers?.fixture?.apiKey).toBe("before-rotation");
    const inherited = getRuntimeConfig().agents?.defaults;
    const defaults = {
      verboseDefault: "on",
      reasoningDefault: "stream",
      thinkingDefault: "low",
      fastModeDefault: "auto",
      typingMode: "instant",
      typingIntervalSeconds: 3,
      imageMaxDimensionPx: 960,
      imageQuality: "balanced",
      pdfMaxMb: 8,
      pdfMaxPages: 30,
      skipBootstrap: true,
      skipOptionalBootstrapFiles: ["SOUL.md"],
      contextInjection: "continuation-skip",
      bootstrapMaxChars: 5000,
      bootstrapTotalMaxChars: 18000,
      startupContext: {
        enabled: true,
        applyOn: ["reset"],
        dailyMemoryDays: 3,
        maxFileBytes: 2048,
        maxFileChars: 700,
        maxTotalChars: 1500,
      },
      blockStreamingDefault: "on",
      blockStreamingBreak: "message_end",
      blockStreamingChunk: { minChars: 100, maxChars: 800, breakPreference: "sentence" },
      blockStreamingCoalesce: { minChars: 200, maxChars: 600, idleMs: 500 },
      humanDelay: { mode: "natural" },
      toolProgressDetail: "raw",
    };
    await patchAgents({ defaults });
    expect(getRuntimeConfig().agents?.defaults).toMatchObject({ ...inherited, ...defaults });
    expect(lookups.mock.calls.length).toBe(0);
    const main = {
      verboseDefault: "off",
      reasoningDefault: "on",
      thinkingDefault: "high",
      fastModeDefault: false,
      contextInjection: "never",
      bootstrapMaxChars: 2000,
      bootstrapTotalMaxChars: 9000,
      toolProgressDetail: "explain",
      humanDelay: { mode: "custom", minMs: 100, maxMs: 200 },
      typingMode: "never",
    };
    await patchAgents({ entries: { main } });
    expect(getRuntimeConfig().agents?.entries?.main).toMatchObject(main);
    expect(lookups.mock.calls.length).toBe(0);
    await patchAgents({
      defaults: {
        typingIntervalSeconds: null,
        imageQuality: null,
        pdfMaxPages: null,
        startupContext: { enabled: false, dailyMemoryDays: null, maxFileChars: 400 },
        blockStreamingChunk: { minChars: null, maxChars: 900, breakPreference: "newline" },
        blockStreamingCoalesce: { minChars: 150, maxChars: null, idleMs: 0 },
      },
      entries: {
        main: {
          contextInjection: null,
          bootstrapMaxChars: null,
          bootstrapTotalMaxChars: null,
          fastModeDefault: null,
          typingMode: null,
          humanDelay: { minMs: null, maxMs: 300 },
        },
      },
    });
    expect(getRuntimeConfig().agents?.defaults?.typingIntervalSeconds).toBeUndefined();
    expect(getRuntimeConfig().agents?.defaults?.imageQuality).toBeUndefined();
    expect(getRuntimeConfig().agents?.defaults?.pdfMaxPages).toBeUndefined();
    expect(getRuntimeConfig().agents?.defaults?.startupContext).toEqual({
      enabled: false,
      applyOn: ["reset"],
      maxFileBytes: 2048,
      maxFileChars: 400,
      maxTotalChars: 1500,
    });
    expect(getRuntimeConfig().agents?.defaults?.blockStreamingChunk).toEqual({
      maxChars: 900,
      breakPreference: "newline",
    });
    expect(getRuntimeConfig().agents?.defaults?.blockStreamingCoalesce).toEqual({
      minChars: 150,
      idleMs: 0,
    });
    expect(getRuntimeConfig().agents?.entries?.main?.contextInjection).toBeUndefined();
    expect(getRuntimeConfig().agents?.entries?.main?.bootstrapMaxChars).toBeUndefined();
    expect(getRuntimeConfig().agents?.entries?.main?.bootstrapTotalMaxChars).toBeUndefined();
    expect(getRuntimeConfig().agents?.entries?.main?.fastModeDefault).toBeUndefined();
    expect(getRuntimeConfig().agents?.entries?.main?.typingMode).toBeUndefined();
    expect(getRuntimeConfig().agents?.entries?.main?.humanDelay).toEqual({
      mode: "custom",
      maxMs: 300,
    });
    expect(getRuntimeConfig().agents?.defaults?.typingMode).toBe("instant");
    expect(lookups.mock.calls.length).toBe(0);
    await client.request("secrets.reload", {});
    expect(lookups.mock.calls.length).toBe(1);
    expect(getRuntimeConfig().models?.providers?.fixture?.apiKey).toBe("after-rotation");
    const { hash } = await client.request<{ hash: string }>("config.get", {});
    await client.request("config.patch", {
      baseHash: hash,
      raw: JSON.stringify({
        ui: { prefs: { chatShowToolCalls: false } },
        agents: { defaults: { typingMode: "never" }, entries: { main: { name: "Mixed" } } },
        models: { providers: { fixture: { apiKey: { id: "/other" } } } },
      }),
      response: "summary",
    });
    expect(getRuntimeConfig().models?.providers?.fixture?.apiKey).toBe("changed-ref");
    expect(getRuntimeConfig().agents?.entries?.main?.name).toBe("Mixed");
    expect(hotReloadRecovery).not.toHaveBeenCalled();
  },
);
