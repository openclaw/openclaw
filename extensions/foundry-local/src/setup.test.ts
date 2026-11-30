import type { ProviderAuthContext } from "openclaw/plugin-sdk/plugin-entry";
import { beforeEach, expect, it, vi } from "vitest";
import type { LocalModelSummary } from "./models.js";
import type { FoundryLocalRuntime } from "./runtime.js";
import { runFoundryLocalSetup } from "./setup.js";

const phi: LocalModelSummary = {
  id: "Phi-4-mini-instruct-generic-cpu:5",
  alias: "phi-4-mini",
  deviceType: "CPU",
  contextWindow: 4096,
  maxOutputTokens: 2048,
  fileSizeMb: 4800,
};

const runtime = {
  arch: "x64" as const,
  isInstalled: vi.fn<FoundryLocalRuntime["isInstalled"]>(),
  install: vi.fn<FoundryLocalRuntime["install"]>(),
  client: {
    listCached: vi.fn<FoundryLocalRuntime["client"]["listCached"]>(),
    listCatalog: vi.fn<FoundryLocalRuntime["client"]["listCatalog"]>(),
    download: vi.fn<FoundryLocalRuntime["client"]["download"]>(),
  },
};
const progress = { update: vi.fn(), stop: vi.fn() };
const prompter = {
  note: vi.fn(async () => {}),
  confirm: vi.fn(async () => false),
  select: vi.fn(async () => phi.id),
  progress: vi.fn(() => progress),
};
const setup = () =>
  runFoundryLocalSetup(
    { prompter } as unknown as Pick<ProviderAuthContext, "prompter" | "signal">,
    runtime as unknown as FoundryLocalRuntime,
  );

beforeEach(() => {
  vi.clearAllMocks();
  runtime.isInstalled.mockResolvedValue(true);
  runtime.client.listCached.mockResolvedValue([phi]);
  runtime.client.listCatalog.mockResolvedValue([phi]);
});

it("downloads nothing when runtime consent is declined", async () => {
  runtime.isInstalled.mockResolvedValue(false);
  await expect(setup()).rejects.toThrow("runtime download declined");
  expect(prompter.confirm).toHaveBeenCalledWith(expect.objectContaining({ initialValue: false }));
  expect(runtime.install).not.toHaveBeenCalled();
  expect(runtime.client.download).not.toHaveBeenCalled();
});

it("asks separately before downloading a model and downloads nothing when declined", async () => {
  runtime.isInstalled.mockResolvedValue(false);
  runtime.client.listCached.mockResolvedValue([]);
  prompter.confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  await expect(setup()).rejects.toThrow("model download declined");
  expect(runtime.install).toHaveBeenCalledOnce();
  expect(prompter.confirm).toHaveBeenCalledTimes(2);
  expect(runtime.client.download).not.toHaveBeenCalled();
});

it("offers only cached models and leaves model roles to the Utility setup target", async () => {
  const result = await setup();
  expect(runtime.install).not.toHaveBeenCalled();
  expect(runtime.client.listCatalog).not.toHaveBeenCalled();
  expect(result.defaultModel).toBe(`foundry-local/${phi.id}`);
  expect(result.configPatch?.agents?.defaults).toEqual({
    models: { [`foundry-local/${phi.id}`]: { agentRuntime: { id: "openclaw" } } },
  });
  expect(result.configPatch?.models?.providers?.["foundry-local"]?.models).toEqual([
    expect.objectContaining({ id: phi.id, input: ["text"] }),
  ]);
});
