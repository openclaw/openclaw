import { beforeEach, expect, it, vi } from "vitest";
import type { BareRootLaunchTarget } from "../cli/run-main.gateway-types.js";
import type { RuntimeEnv } from "../runtime.js";
import { runAskOpenClaw } from "./ask-openclaw.js";

const mocks = vi.hoisted(() => ({
  target: { kind: "onboarding" } as BareRootLaunchTarget,
  config: {} as Record<string, unknown>,
  agentCliCommand: vi.fn(async () => undefined),
}));

// mock-isolation: config, secrets and inference are verified by their owners; this pins dispatch.
vi.mock("../config/io.js", () => ({
  captureRuntimeConfigAsyncReader: () => async () => mocks.config,
}));
// mock-isolation: no real secret resolution in a dispatch test.
vi.mock("../setup-inference/standalone-secrets-runtime.js", () => ({
  activateStandaloneSetupSecrets: async () => undefined,
}));
// mock-isolation: no real inference probe in a dispatch test.
vi.mock("../setup-inference/setup-inference.js", () => ({
  verifySetupInference: async () => ({ ok: true }),
}));
// mock-isolation: pins the owner agent without a real config.
vi.mock("../agents/agent-scope-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/agent-scope-config.js")>()),
  resolveAmbientOwnerAgentId: () => "main",
}));
// mock-isolation: the launch target is the input under test; never start a real TUI.
vi.mock("../cli/run-main-launch-target.js", () => ({
  resolveBareRootLaunchTarget: async () => mocks.target,
  launchTui: vi.fn(),
}));
// mock-isolation: records the dispatched agent turn instead of running one.
vi.mock("./agent-via-gateway.js", () => ({ agentCliCommand: mocks.agentCliCommand }));
// mock-isolation: never exit the test process.
vi.mock("../cli/one-shot-exit.js", () => ({ requestExitAfterOneShotOutput: () => true }));

const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() } as unknown as RuntimeEnv;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.config = { agents: { defaults: { model: "fixture/primary" } } };
});

it("refuses chat when only a setup utility model is configured", async () => {
  mocks.target = { kind: "tui", local: true };
  mocks.config = { agents: { defaults: { utilityModel: "fixture/utility" } } };
  await runAskOpenClaw({ message: "status" }, runtime);
  expect(mocks.agentCliCommand).not.toHaveBeenCalled();
  expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("primary model"));
});

it("answers locally when the configured local Gateway is stopped", async () => {
  mocks.target = {
    kind: "tui",
    local: false,
    unreachable: true,
    config: {},
    gatewayUrl: "ws://127.0.0.1:18789",
  };
  await runAskOpenClaw({ message: "status" }, runtime);
  expect(mocks.agentCliCommand).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ local: true }),
    runtime,
  );
});

it("answers through the local agent while onboarding is still pending", async () => {
  mocks.target = { kind: "onboarding" };
  await runAskOpenClaw({ message: "status" }, runtime);
  expect(mocks.agentCliCommand).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: "status", agent: "main", local: true }),
    runtime,
  );
  expect(runtime.error).not.toHaveBeenCalled();
});

it("refuses an invalid config instead of guessing a local agent", async () => {
  mocks.target = { kind: "onboarding", classic: true };
  await runAskOpenClaw({ message: "status" }, runtime);
  expect(mocks.agentCliCommand).not.toHaveBeenCalled();
  expect(runtime.error).toHaveBeenCalledWith(expect.stringContaining("could not reach"));
});
