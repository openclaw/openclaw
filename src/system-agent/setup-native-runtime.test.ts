import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import type { AgentHarness } from "../agents/harness/types.js";
import { createTestConfigSnapshot } from "../commands/test-runtime-config-helpers.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { WizardSession } from "../wizard/session.js";
import { setupNativeRuntime } from "./setup-native-runtime.js";
import { createSystemAgentPluginMetadataTestSnapshot } from "./system-agent.test-helpers.js";

afterEach(() => {
  vi.useRealTimers();
});
const io = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn(), load: vi.fn() }));
vi.mock(import("../wizard/setup.shared.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  readSetupConfigFileSnapshot: io.read,
  writeWizardConfigFile: io.write,
}));
vi.mock(import("./setup-inference-turn.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  loadSetupInferencePluginGeneration: io.load,
}));

const pluginPatch = (id = "fixture", enabled = true) => ({
  plugins: { entries: { [id]: { config: { enabled } } } },
});
let config: OpenClawConfig;
let registry: ReturnType<typeof createEmptyPluginRegistry>;
let harness: AgentHarness;
let params: Parameters<typeof setupNativeRuntime>[0];
beforeEach(() => {
  vi.resetAllMocks();
  config = {
    agents: {
      ownership: "explicit",
      entries: { main: {}, research: { model: "stable/model" } },
      defaults: { model: "stable/default" },
    },
    ...pluginPatch("fixture", false),
  };
  registry = createEmptyPluginRegistry();
  harness = {
    id: "fixture-runtime",
    label: "Fixture Native",
    executionEnvironment: "host-only",
    supports: () => ({ supported: true }),
    runAttempt: async () => {
      throw new Error("Runtime enablement must not invoke inference");
    },
  };
  registry.agentHarnesses.push({ pluginId: "fixture", source: "runtime", harness });
  io.read.mockResolvedValue(createTestConfigSnapshot(config));
  io.load.mockResolvedValue({
    pluginRegistry: registry,
    metadataSnapshot: createSystemAgentPluginMetadataTestSnapshot(config).bindForConfig(config),
  });
  io.write.mockImplementation(async (_next, options) => {
    options.writeOptions.assertCurrent();
    options.writeOptions.beforeCommit();
  });
  params = {
    agentId: "research",
    runtimeId: harness.id,
    configPatch: pluginPatch(),
    prompter: createWizardPrompter(undefined, { defaultSelect: "continue" }),
    signal: new AbortController().signal,
    assertCurrent: vi.fn(),
    onCommitStarted: vi.fn(),
  };
});

it("cancels consent without enabling or remembering it", async () => {
  const session = new WizardSession((prompter, signal) =>
    setupNativeRuntime({ ...params, prompter, signal }),
  );
  const { step } = await session.next();
  expect(step).toMatchObject({
    type: "select",
    options: [{ value: "continue", label: "Continue" }],
    message: expect.stringContaining("Fixture Native’s native permissions"),
  });
  expect(session.cancel()).toBe(true);
  await session.whenSettled();
  expect(await session.next()).toMatchObject({ done: true, status: "cancelled" });
  expect(io.write).not.toHaveBeenCalled();
  expect(config.plugins?.entries?.fixture?.config).toEqual({ enabled: false });
  expect(config.agents?.entries?.research?.nativeRuntimeConsent).toBeUndefined();
});

it("commits enablement and only the selected agent's consent without changing models", async () => {
  await setupNativeRuntime(params);
  expect(io.write).toHaveBeenCalledOnce();
  const [committed, options] = io.write.mock.calls[0]!;
  const expected = structuredClone(config);
  expected.agents!.entries!.research!.nativeRuntimeConsent = [harness.id];
  expected.plugins = pluginPatch().plugins;
  expect(committed).toEqual(expected);
  expect(options.baseSnapshot.sourceConfig).toBe(config);
  expect(params.onCommitStarted).toHaveBeenCalledOnce();
  expect(config.plugins?.entries?.fixture?.config).toEqual({ enabled: false });
});

it("signs the runtime in through the setup dialog after consent and before enabling", async () => {
  harness.signIn = async (ctx) => {
    await ctx.openUrl("https://accounts.example.test/sign-in");
    expect(await ctx.prompt("Paste the code")).toBe("code-from-page");
  };
  const session = new WizardSession((prompter, signal) =>
    setupNativeRuntime({ ...params, prompter, signal }),
  );
  const consent = await session.next();
  expect(consent.step?.type).toBe("select");
  await session.answer(consent.step!.id, "continue");
  const paste = await session.next();
  expect(paste.step).toMatchObject({
    type: "text",
    message: "Paste the code",
    externalUrl: "https://accounts.example.test/sign-in",
  });
  expect(io.write).not.toHaveBeenCalled();
  await session.answer(paste.step!.id, "code-from-page");
  await session.whenSettled();
  expect(io.write).toHaveBeenCalledOnce();
});

it("closing the sign-in dialog stops the sign-in without enabling", async () => {
  let signInSignal: AbortSignal | undefined;
  harness.signIn = async (ctx) => {
    signInSignal = ctx.signal;
    await ctx.openUrl("https://accounts.example.test/sign-in");
    await ctx.prompt("Paste the code");
  };
  const session = new WizardSession((prompter, signal) =>
    setupNativeRuntime({ ...params, prompter, signal }),
  );
  const consent = await session.next();
  await session.answer(consent.step!.id, "continue");
  expect((await session.next()).step?.type).toBe("text");
  expect(session.cancel()).toBe(true);
  await session.whenSettled();
  expect(signInSignal?.aborted).toBe(true);
  expect(io.write).not.toHaveBeenCalled();
});

it("ends a pending sign-in and its login process when the setup session expires", async () => {
  let login: ChildProcess | undefined;
  harness.signIn = async (ctx) => {
    // Like a CLI login waiting for its pasted code, bound to the sign-in signal.
    login = spawn(process.execPath, ["-e", "process.stdin.resume()"], { signal: ctx.signal });
    login.on("error", () => {});
    await ctx.openUrl("https://accounts.example.test/sign-in");
    await ctx.prompt("Paste the code");
  };
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  // The Gateway's runtime setup session limit (system-agent.ts PROVIDER_AUTH_SESSION_TIMEOUT_MS).
  const session = new WizardSession(
    (prompter, signal) => setupNativeRuntime({ ...params, prompter, signal }),
    { timeoutMs: 25 * 60_000 },
  );
  const consent = await session.next();
  await session.answer(consent.step!.id, "continue");
  expect((await session.next()).step?.type).toBe("text");
  expect(login?.exitCode).toBeNull();
  // An aborted spawn reports AbortError on "error"; the exit itself is what matters here.
  const exited = Promise.withResolvers<void>();
  login!.once("exit", () => exited.resolve());

  vi.advanceTimersByTime(25 * 60_000);
  vi.useRealTimers();
  await exited.promise;
  await session.whenSettled();
  expect(login?.killed).toBe(true);
  expect(io.write).not.toHaveBeenCalled();
});

it.each(["owner", "authority"])("does not commit after %s changes at consent", async (change) => {
  vi.mocked(params.prompter.select).mockImplementation(async (selection) => {
    if (change === "owner") {
      registry.agentHarnesses.length = 0;
    } else {
      vi.mocked(params.assertCurrent).mockImplementation(() => {
        throw new Error("authority revoked");
      });
    }
    return selection.options[0]!.value;
  });
  await expect(setupNativeRuntime(params)).rejects.toThrow();
  expect(io.write).not.toHaveBeenCalled();
});

it.each([
  [
    "model defaults",
    {
      configPatch: { ...pluginPatch(), agents: { defaults: { model: "unrequested/model" } } },
    },
    "one plugin configuration patch",
  ],
  ["missing agent", { agentId: "missing" }, 'Unknown agent id "missing"'],
  ["unknown runtime", { runtimeId: "unknown" }, "does not own"],
  ["wrong owner", { configPatch: pluginPatch("other") }, "does not own"],
] as const)("rejects %s before consent or enabling", async (kind, overrides, error) => {
  Object.assign(params, overrides);
  await expect(setupNativeRuntime(params)).rejects.toThrow(error);
  if (kind === "missing agent") {
    expect(io.load).not.toHaveBeenCalled();
  }
  expect(params.prompter.select).not.toHaveBeenCalled();
  expect(io.write).not.toHaveBeenCalled();
});
