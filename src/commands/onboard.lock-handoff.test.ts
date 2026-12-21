import { spawn } from "node:child_process";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createTestRuntime } from "./test-runtime-config-helpers.js";

const mocks = vi.hoisted(() => ({
  runGuidedOnboarding: vi.fn(),
}));

vi.mock("./onboard-guided.js", () => ({ runGuidedOnboarding: mocks.runGuidedOnboarding }));
vi.mock("./onboard-interactive-runner.js", () => ({ hasInteractiveOnboardingTty: () => true }));

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const repoRoot = path.resolve(import.meta.dirname, "../..");

const ADMISSION_PROBE = `
import { runExclusiveSystemAgentSetupActivation } from "./src/gateway/server-methods/setup-admission.ts";
try {
  await runExclusiveSystemAgentSetupActivation(async () => {});
  process.stdout.write("admitted");
} catch (error) {
  process.stdout.write("rejected:" + (error instanceof Error ? error.message : String(error)));
}
`;

function probeAdmissionInSeparateProcess(stateDir: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", ADMISSION_PROBE],
      {
        cwd: repoRoot,
        env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(stdout) : reject(new Error(`probe exited ${code}: ${stderr}`)),
    );
  });
}

describe("onboard setup lock before foreground Gateway", () => {
  it("lets another process admit setup while the foreground Gateway is hosted", async () => {
    const stateDir = tempDirs.make("openclaw-onboard-lock-handoff-");
    let duringSetup = "";
    let duringHosting = "";
    mocks.runGuidedOnboarding.mockImplementation(async (_opts, _runtime, deps) => {
      duringSetup = await probeAdmissionInSeparateProcess(stateDir);
      const hostForegroundGateway = async () => {
        duringHosting = await probeAdmissionInSeparateProcess(stateDir);
      };
      if (deps?.deferForegroundGateway) {
        deps.deferForegroundGateway(hostForegroundGateway);
      } else {
        await hostForegroundGateway();
      }
    });
    const { setupWizardCommand } = await import("./onboard.js");

    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      await setupWizardCommand({ acceptRisk: true }, createTestRuntime());
    });

    expect(duringSetup).toMatch(/^rejected:/);
    expect(duringHosting).toBe("admitted");
  }, 60_000);
});
