import { clearLiveCatalogCacheForTests } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildChutesProvider } from "./api.js";
import { CHUTES_MODEL_CATALOG as chutesCatalog, discoverChutesModels } from "./models.js";
import { applyChutesConfig, applyChutesProviderConfig } from "./onboard.js";

const primary = "chutes/zai-org/GLM-5.2-TEE";
const pro = "chutes/deepseek-ai/DeepSeek-V3.2-TEE";
const vision = "chutes/moonshotai/Kimi-K2.6-TEE";
const imageFallback = "chutes/Qwen/Qwen3.6-27B-TEE";

const catalog = (data: unknown[]) => Response.json({ data });
const authorization = (init?: RequestInit) => new Headers(init?.headers).get("authorization") ?? "";
const selection = (model: string, fallback: string) => ({ primary: model, fallbacks: [fallback] });

function discoverRows(data: unknown[]) {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(catalog(data)));
  return discoverChutesModels("fixture-discovery-token");
}

beforeEach(() => clearLiveCatalogCacheForTests());
afterEach(() => vi.unstubAllGlobals());

it("keeps catalog ownership, defaults, and aliases aligned in replace mode", () => {
  chutesCatalog.forEach((model) => expect(model.compat?.supportsUsageInStreaming).toBe(false));
  const cfg = applyChutesConfig({ models: { mode: "replace" } });
  expect(cfg.models?.mode).toBe("replace");
  expect(cfg.models?.providers?.chutes?.models).toEqual(chutesCatalog);
  expect(cfg.agents?.defaults?.models).toMatchObject({
    "chutes-pro": { alias: pro },
    "chutes-vision": { alias: vision },
  });
  expect(cfg.agents?.defaults?.model).toEqual({ primary, fallbacks: [pro, vision] });
  expect(cfg.agents?.defaults?.imageModel).toEqual(selection(vision, imageFallback));
  expect(cfg.agents?.defaults?.models?.["chutes-fast"]).toBeUndefined();
  expect(chutesCatalog.map(({ id }) => `chutes/${id}`)).toEqual(
    expect.arrayContaining([primary, pro, vision, imageFallback]),
  );
});

it("preserves authored zero prices, aliases, and selections without adding merge-mode pins", () => {
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const config = applyChutesProviderConfig({});
  const id = "fixture/authored";
  const models = structuredClone(chutesCatalog.slice(0, 1));
  expect(models).toHaveLength(1);
  models.forEach((model) => Object.assign(model, { id, cost }));
  Object.assign(config.models!.providers!.chutes!, { models, apiKey: "fixture-key" });
  Object.assign(config.agents!.defaults!, {
    model: selection(`chutes/${id}`, "fixture/fallback"),
    imageModel: selection("fixture/image", "fixture/image-fallback"),
  });
  Object.assign(config.agents!.defaults!.models!, {
    [`chutes/${id}`]: { alias: "My authored model" },
    "chutes-pro": { alias: "My pro alias" },
  });
  const reapplied = applyChutesProviderConfig(config);
  expect(reapplied.models?.providers?.chutes).toMatchObject({ apiKey: "fixture-key" });
  expect(reapplied.models?.providers?.chutes?.models).toEqual(models);
  expect(reapplied.agents?.defaults).toEqual(config.agents?.defaults);
});

it("preserves native per-million prices and exact zero rates during discovery", async () => {
  const models = await discoverRows([
    { id: "fixture/free", pricing: { prompt: 0, completion: 0, input_cache_read: 0 } },
    {
      id: "fixture/model-r1",
      pricing: { prompt: 0.1, completion: 0.2, input_cache_read: 0.05 },
      supported_features: ["reasoning"],
      input_modalities: ["text", "image"],
      context_length: 200000,
      max_output_length: 16384,
    },
  ]);
  expect(models.map(({ cost }) => cost)).toEqual([
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    { input: 0.1, output: 0.2, cacheRead: 0.05, cacheWrite: 0 },
  ]);
  expect(models[1]).toMatchObject({
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 200000,
    maxTokens: 16384,
    compat: { supportsUsageInStreaming: false },
  });
});

it("takes reasoning from listed features, not from TEE or reasoning-like ids", async () => {
  const models = await discoverRows([
    { id: "Qwen/Qwen3.6-27B-TEE" },
    { id: "fixture/model-r1-thinking-reasoner" },
    { id: "fixture/unnamed-reasoner-tee", supported_features: ["reasoning"] },
  ]);
  expect(models.map(({ id, reasoning }) => [id, reasoning])).toEqual([
    ["Qwen/Qwen3.6-27B-TEE", false],
    ["fixture/model-r1-thinking-reasoner", false],
    ["fixture/unnamed-reasoner-tee", true],
  ]);
});

it("scopes discovery cache by access token", async () => {
  const modelIds: Record<string, string> = {
    "Bearer a": "private/a",
    "Bearer b": "private/b",
  };
  const mockFetch = vi.fn(async (_url, init?: RequestInit) =>
    catalog([{ id: modelIds[authorization(init)] ?? "public/model" }]),
  );
  vi.stubGlobal("fetch", mockFetch);
  expect((await discoverChutesModels("a"))[0]?.id).toBe("private/a");
  expect((await discoverChutesModels("b"))[0]?.id).toBe("private/b");
  expect((await discoverChutesModels("a"))[0]?.id).toBe("private/a");
  expect(mockFetch).toHaveBeenCalledTimes(2);
});

it("does not replace rejected account discovery with an anonymous catalog", async () => {
  const mockFetch = vi.fn(async (_url, init?: RequestInit) =>
    authorization(init) === "Bearer failed"
      ? new Response("", { status: 401 })
      : catalog([{ id: "public/model" }]),
  );
  vi.stubGlobal("fetch", mockFetch);
  await expect(discoverChutesModels("failed", { discoveryMode: "strict" })).rejects.toMatchObject({
    status: 401,
  });
  await expect(buildChutesProvider("failed")).resolves.toMatchObject({
    models: [{ id: "public/model" }],
  });
  const authorizations = mockFetch.mock.calls.map(([, init]) => authorization(init));
  expect(authorizations).toEqual(["Bearer failed", "Bearer failed", ""]);
});

it("preserves advertised audio input modalities and honors explicit audio denials and non-chat rows", async () => {
  const models = await discoverRows([
    { id: "vendor/omni-audio", input_modalities: ["text", "image", "audio"] },
    { id: "vendor/audio-only-input", input_modalities: ["text", "audio"] },
    {
      id: "vendor/denied-audio",
      input_modalities: ["text", "image", "audio"],
      capabilities: { audio_input: { supported: false } },
    },
    {
      id: "vendor/transcribe-only",
      input_modalities: ["text", "audio"],
      capabilities: { completion_chat: false },
    },
  ]);
  expect(models.map(({ id, input, inference }) => [id, input, inference])).toEqual([
    ["vendor/omni-audio", ["text", "image", "audio"], undefined],
    ["vendor/audio-only-input", ["text", "audio"], undefined],
    ["vendor/denied-audio", ["text", "image"], { chat: true, audioInput: false }],
    ["vendor/transcribe-only", ["text"], { chat: false }],
  ]);

  const audioRow = { id: "vendor/dup-omni", input_modalities: ["text", "image", "audio"] };
  const deniedRow = {
    id: "vendor/dup-omni",
    capabilities: { audio_input: { supported: false } },
  };
  const chat = {
    id: "vendor/chat-metadata",
    context_length: 32000,
    supported_parameters: ["tools"],
    capabilities: { completion_chat: true },
    input_modalities: ["text", "image", "audio"],
  };
  const embedding = {
    ...chat,
    context_length: 512,
    supported_parameters: [],
    capabilities: { completion_chat: false },
    input_modalities: ["text"],
  };
  for (const pair of [
    [audioRow, deniedRow],
    [deniedRow, audioRow],
  ]) {
    clearLiveCatalogCacheForTests();
    const dupModels = await discoverRows([
      ...pair,
      ...(pair[0] === audioRow ? [embedding, chat] : [chat, embedding]),
      {
        id: "vendor/dup-ignored",
        capabilities: { completion_chat: true },
        input_modalities: ["text", "audio"],
      },
      {
        id: "vendor/dup-ignored",
        active: false,
        capabilities: { audio_input: { supported: false } },
      },
      {
        id: "vendor/dup-ignored",
        capabilities: { completion_chat: false, audio_input: { supported: false } },
      },
      {
        id: "vendor/inactive-first",
        active: false,
        context_length: 999999,
        input_modalities: ["text", "image"],
        capabilities: { completion_chat: false, audio_input: { supported: false } },
      },
      {
        id: "vendor/inactive-first",
        context_length: 32000,
        input_modalities: ["text", "audio"],
      },
    ]);
    const byId = new Map(dupModels.map((model) => [model.id, model]));
    expect(dupModels.find((row) => row.id === chat.id)).toMatchObject({
      contextWindow: 32000,
      input: ["text", "image", "audio"],
    });
    expect(byId.get("vendor/dup-omni")?.input).not.toContain("audio");
    expect(byId.get("vendor/dup-omni")?.inference).toEqual({ chat: true, audioInput: false });
    expect(byId.get("vendor/dup-ignored")?.input).toEqual(["text", "audio"]);
    expect(byId.get("vendor/inactive-first")?.input).toEqual(["text", "audio"]);
    expect(byId.get("vendor/inactive-first")?.contextWindow).toBe(32000);
    expect(byId.get("vendor/inactive-first")?.inference).toBeUndefined();
  }
});
