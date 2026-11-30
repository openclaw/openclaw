import type { OpenClawConfig } from "openclaw/plugin-sdk/plugin-entry";
import {
  capturePluginRegistration,
  createNonExitingRuntimeEnv,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, assert, expect, it, vi } from "vitest";
import { WINDOWS_AI_MODEL_REF } from "./defaults.js";
import type { WindowsAiHelper, WindowsAiStatus } from "./helper.js";
import plugin, { resolveWindowsAiLaunch } from "./index.js";
import { configureWindowsAiNonInteractive, validateWindowsAiNonInteractive } from "./setup.js";

const HELPER = "C:\\tools\\OpenClaw.WindowsAi.Helper.exe";
const ready: WindowsAiStatus = {
  outcome: "ok",
  architecture: { process: "Arm64", supported: true },
  framework: { windowsAppRuntime: { state: "present" }, aionInstructPreview: { state: "present" } },
  generation: { enabled: true, gate: "operator_allowed" },
  model: "aion-instruct-preview",
  busy: false,
  npuReadiness: "unknown",
};
const helperWith = (status: Partial<WindowsAiStatus>) => async () =>
  ({ status: async () => ({ ...ready, ...status }) }) as unknown as WindowsAiHelper;
const setupContext = (config: OpenClawConfig = {}) => ({
  config,
  env: {},
  runtime: createNonExitingRuntimeEnv(),
  baseConfig: config,
  authChoice: "windows-ai",
  opts: {},
  resolveApiKey: vi.fn(async () => null),
  toApiKeyCredential: vi.fn(() => null),
});
afterEach(() => vi.restoreAllMocks());

it("launches the operator helper without execution-provider acquisition unless opted in", () => {
  expect(resolveWindowsAiLaunch({ helperPath: HELPER })).toEqual({
    argv: [HELPER],
    generationAllowed: false,
  });
  expect(
    resolveWindowsAiLaunch({ helperPath: HELPER, allowExecutionProviderAcquisition: true }),
  ).toEqual({ argv: [HELPER, "--allow-execution-provider-acquisition"], generationAllowed: true });
  for (const config of [undefined, {}, { helperPath: "helper.exe" }]) {
    expect(() => resolveWindowsAiLaunch(config)).toThrow(
      /plugins\.entries\.windows-ai\.config\.helperPath/,
    );
  }
});

it("registers a manual utility-only setup that names the missing helper", async () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  const [provider] = capturePluginRegistration(plugin).providers;
  const method = provider?.auth[0];
  assert(provider && method?.validateNonInteractive, "Windows AI registration missing");
  expect(method.wizard).toMatchObject({ modelTarget: "utility" });
  expect(method.appGuidedSetup).toBeUndefined();
  const ctx = setupContext();
  await expect(method.validateNonInteractive(ctx as never)).resolves.toBe(false);
  expect(ctx.runtime.error).toHaveBeenCalledWith(
    expect.stringContaining("plugins.entries.windows-ai.config.helperPath"),
  );
});

it("sets only the utility model and keeps the primary model", async () => {
  const model = { primary: "existing/model", fallbacks: ["backup/model"] };
  const config = await configureWindowsAiNonInteractive(
    setupContext({ agents: { defaults: { model } } }) as never,
    helperWith({}),
  );
  expect(config.agents?.defaults).toMatchObject({ model, utilityModel: WINDOWS_AI_MODEL_REF });
  expect(config.agents?.defaults?.models?.[WINDOWS_AI_MODEL_REF]).toMatchObject({
    agentRuntime: { id: "openclaw" },
  });
  expect(config.models?.providers?.["windows-ai"]?.models?.[0]).toMatchObject({
    id: "aion-instruct-preview",
  });
});

it.each([
  [{ architecture: { process: "X86", supported: false } }, /does not support X86/],
  [
    {
      framework: {
        windowsAppRuntime: { state: "present" },
        aionInstructPreview: { state: "missing", hresult: "0x80070002" },
      },
    },
    /Aion Instruct framework is missing \(0x80070002\)/,
  ],
  [
    { generation: { enabled: false, gate: "operator_not_allowed" } },
    /allowExecutionProviderAcquisition/,
  ],
] as const)("rejects unusable helper status with guidance", async (status, message) => {
  const ctx = setupContext();
  await expect(
    validateWindowsAiNonInteractive(ctx as never, helperWith(status as Partial<WindowsAiStatus>)),
  ).resolves.toBe(false);
  expect(ctx.runtime.error).toHaveBeenCalledWith(expect.stringMatching(message));
});
