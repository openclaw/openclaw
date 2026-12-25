import { spawn } from "node:child_process";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { createWizardPrompter } from "../../test/helpers/wizard-prompter.js";
import { withEnvAsync } from "../test-utils/env.js";
import { setupGuidedCustodianTestSuite } from "./onboard-guided.custodian.test-support.js";
import * as guided from "./onboard-guided.js";
import * as foreground from "./onboard-quickstart-host.js";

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
  const { makeRuntime, runGuidedOnboardingImpl, setupApplyResult, setupDeps } =
    setupGuidedCustodianTestSuite();

  it("protects startup from reset but admits setup while the Gateway is hosted", async () => {
    const stateDir = tempDirs.make("openclaw-onboard-lock-handoff-");
    const { runForegroundGateway: _host, ...fixtures } = setupDeps({
      prompter: createWizardPrompter(undefined, { selectValues: ["quick", "one"] }),
      applySetup: async () => ({
        ...setupApplyResult(),
        gateway: { status: "skipped", reason: "explicit" },
      }),
    });
    let startup = "";
    let hosting = "";
    using flow = vi.spyOn(guided, "runGuidedOnboarding");
    flow.mockImplementationOnce((opts, runtime, deps) =>
      runGuidedOnboardingImpl(opts, runtime, { ...fixtures, ...deps }),
    );
    using host = vi
      .spyOn(foreground, "runQuickstartForegroundGateway")
      .mockImplementation(async ({ onReady }) => {
        startup = await probeAdmissionInSeparateProcess(stateDir);
        await onReady?.();
        hosting = await probeAdmissionInSeparateProcess(stateDir);
      });
    const { setupWizardCommand } = await import("./onboard.js");
    await withEnvAsync({ OPENCLAW_STATE_DIR: stateDir }, async () => {
      await setupWizardCommand({ acceptRisk: true }, makeRuntime());
    });
    expect(host).toHaveBeenCalledOnce();
    expect(startup).toContain("setup is already in progress");
    expect(hosting).toBe("admitted");
  }, 60_000);
});
