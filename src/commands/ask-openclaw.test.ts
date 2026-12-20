import { beforeEach, expect, it, vi } from "vitest";
import type { BareRootLaunchTarget } from "../cli/run-main.gateway-types.js";
import type { RuntimeEnv } from "../runtime.js";
import { runAskOpenClaw } from "./ask-openclaw.js";

const mocks = vi.hoisted(() => ({
  target: { kind: "onboarding" } as BareRootLaunchTarget,
  agentCliCommand: vi.fn(async () => undefined),
}));

// mock-isolation: config, secrets and inference are verified by their owners; this pins dispatch.
vi.mock("../config/io.js", () => ({ captureRuntimeConfigAsyncReader: () => async () => ({}) }));
vi.mock("../setup-inference/standalone-secrets-runtime.js", () => ({
  activateStandaloneSetupSecrets: async () => undefined,
}));
vi.mock("../setup-inference/setup-inference.js", () => ({
  verifySetupInference: async () => ({ ok: true }),
}));
vi.mock("../agents/agent-scope-config.js", () => ({ resolveAmbientOwnerAgentId: () => "main" }));
vi.mock("../cli/run-main-launch-target.js", () => ({
  resolveBareRootLaunchTarget: async () => mocks.target,
  launchTui: vi.fn(),
}));
vi.mock("./agent-via-gateway.js", () => ({ agentCliCommand: mocks.agentCliCommand }));
vi.mock("../cli/one-shot-exit.js", () => ({ requestExitAfterOneShotOutput: () => true }));

const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() } as unknown as RuntimeEnv;

beforeEach(() => {
  vi.clearAllMocks();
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
