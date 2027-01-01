import type { SpawnOptions } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { beforeEach, describe, expect, onTestFinished, vi } from "vitest";
import * as liveGatewayDistFence from "../../scripts/lib/live-gateway-dist-fence.mts";
import {
  BUILD_STAMP,
  DIST_ENTRY,
  ROOT_PACKAGE,
  ROOT_SRC,
  ROOT_TSCONFIG,
  RUNTIME_POSTBUILD_STAMP,
  createCurrentGitSpawnRecorder,
  createSpawnRecorder,
  createExitedProcess,
  it,
  resolvePath,
  runNodeCommand,
  runStatusCommand,
  setupStampedProject,
  setupTrackedProject,
} from "../../test/scripts/run-node.test-support.js";

const currentStamp = '{"head":"abc123","inputsClean":true}\n';
const inspectFence = () => vi.spyOn(liveGatewayDistFence, "resolveLiveManagedGatewayDistFence");
const refuseFence = () =>
  inspectFence().mockResolvedValue({
    refuse: true,
    message: "[openclaw] Refusing to rebuild dist while a managed Gateway is still running.",
  });

beforeEach(() => {
  const fence = inspectFence().mockResolvedValue({ refuse: false });
  onTestFinished(() => fence.mockRestore());
});

describe("run-node live Gateway dist fence", () => {
  it("refuses runtime postbuild writes while a live Gateway uses dist", async ({ tmp }) => {
    await setupStampedProject(tmp, {
      oldPaths: [ROOT_SRC, ROOT_TSCONFIG, ROOT_PACKAGE],
    });
    const output = path.join(tmp, "dist", "postbuild-observation.json");
    const runRuntimePostBuild = vi.fn(async () => {
      await fs.writeFile(output, "mutated\n");
    });
    refuseFence();
    const { spawnCalls, spawn, spawnSync } = createCurrentGitSpawnRecorder();
    const exitCode = await runNodeCommand(tmp, {
      env: { OPENCLAW_FORCE_RUNTIME_POSTBUILD: "1" },
      spawn,
      spawnSync,
      runRuntimePostBuild,
    });
    expect(exitCode).toBe(1);
    expect(runRuntimePostBuild).not.toHaveBeenCalled();
    expect(spawnCalls).toEqual([]);
    await expect(fs.access(output)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.for([
    {
      label: "profile-prefixed gateway status",
      args: ["--profile", "ops", "gateway", "status"],
      stale: false,
    },
    { label: "gateway stop", args: ["gateway", "stop"], stale: false },
    { label: "gateway restart", args: ["gateway", "restart"], stale: false },
    {
      label: "profile-prefixed gateway stop",
      args: ["--profile", "ops", "gateway", "stop"],
      stale: false,
    },
    { label: "gateway stop with stale stamps", args: ["gateway", "stop"], stale: true },
  ])(
    "dispatches $label against dirty dist without rebuilding",
    async ({ args, stale }, { tmp }) => {
      await setupStampedProject(tmp, {
        files: { [RUNTIME_POSTBUILD_STAMP]: currentStamp },
        trackConfig: true,
      });
      if (stale) {
        await fs.rm(resolvePath(tmp, BUILD_STAMP));
      }
      const fence = refuseFence();
      const runRuntimePostBuild = vi.fn();
      const { spawnCalls, spawn, spawnSync } = createCurrentGitSpawnRecorder({
        gitStatus: ` M ${ROOT_SRC}\0`,
      });
      expect(await runStatusCommand({ tmp, args, spawn, spawnSync, runRuntimePostBuild })).toBe(0);
      expect(spawnCalls).toEqual([[process.execPath, "openclaw.mjs", ...args]]);
      expect(fence).not.toHaveBeenCalled();
      expect(runRuntimePostBuild).not.toHaveBeenCalled();
    },
  );

  it("applies --profile to fence inspection and the rebuild child", async ({ tmp }) => {
    const fenceEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    const resolveLiveGatewayDistFence = inspectFence().mockImplementation(async (_cwd, deps) => {
      fenceEnvs.push(deps?.env);
      return { refuse: false };
    });
    const spawnCalls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const spawn = (_cmd: string, args: string[], options: SpawnOptions) => {
      spawnCalls.push({ args, env: options.env });
      return createExitedProcess(0);
    };
    const exitCode = await runNodeCommand(tmp, {
      args: ["--profile", "ops", "models", "status"],
      env: { OPENCLAW_FORCE_BUILD: "1" },
      spawn,
    });
    expect(exitCode).toBe(0);
    expect(fenceEnvs[0]?.OPENCLAW_PROFILE).toBe("ops");
    expect(spawnCalls[0]?.env?.OPENCLAW_PROFILE).toBe("ops");
    expect(resolveLiveGatewayDistFence).toHaveBeenCalledOnce();
  });

  it("still fences non-recovery rebuilds on a dirty live checkout", async ({ tmp }) => {
    await setupStampedProject(tmp, {
      files: { [RUNTIME_POSTBUILD_STAMP]: currentStamp },
      trackConfig: true,
    });
    const stderr: string[] = [];
    const resolveLiveGatewayDistFence = refuseFence();
    const { spawnCalls, spawn, spawnSync } = createCurrentGitSpawnRecorder({
      gitStatus: ` M ${ROOT_SRC}\0`,
    });
    const exitCode = await runNodeCommand(tmp, {
      args: ["models", "status"],
      spawn,
      spawnSync,
      stderr: { write: (chunk: string | Uint8Array) => stderr.push(String(chunk)) },
      runRuntimePostBuild: vi.fn(),
    });
    expect(exitCode).toBe(1);
    expect(resolveLiveGatewayDistFence).toHaveBeenCalledOnce();
    expect(stderr.join("")).toContain("Refusing to rebuild dist");
    expect(spawnCalls).toEqual([]);
  });

  const setupStaleQaDist = async (tmp: string) => {
    await setupStampedProject(tmp, {
      files: {
        "extensions/qa-lab/src/cli.runtime.ts": "export {};\n",
        "dist/plugin-sdk/qa-lab.js": "export {};\n",
        "dist/plugin-sdk/qa-runtime.js": "export {};\n",
      },
    });
  };

  it.for([
    { args: ["qa", "discover"], env: { OPENCLAW_CONTAINER: "qa-target" } },
    { args: ["--container", "qa-target", "qa", "discover"], env: {} },
    { args: ["qa", "discover", "--container=qa-target"], env: {} },
  ])("keeps container discovery on the normal CLI path: %j", async ({ args, env }, { tmp }) => {
    await setupStaleQaDist(tmp);
    const fence = refuseFence();
    const { spawnCalls, spawn, spawnSync } = createCurrentGitSpawnRecorder({ gitHead: "def456\n" });
    const exitCode = await runNodeCommand(tmp, {
      args: [...args, "--e2e", "--json"],
      env,
      spawn,
      spawnSync,
    });
    expect(exitCode).toBe(1);
    expect(fence).toHaveBeenCalledOnce();
    expect(spawnCalls).toEqual([]);
  });

  it.for(["--dev", "--profile", "--container=qa-target", "--no-color", "--profile=ops"])(
    "binds %s before consuming global flags",
    async (value, { tmp }) => {
      await setupStaleQaDist(tmp);
      const { spawnCalls, spawn, spawnSync } = createCurrentGitSpawnRecorder({
        gitHead: "def456\n",
      });
      const exitCode = await runNodeCommand(tmp, {
        args: [
          "qa",
          "discover",
          "--e2e",
          "--surface",
          value,
          "--repo-root",
          "--log-level=info",
          "--json",
        ],
        spawn,
        spawnSync,
      });
      expect(exitCode).toBe(0);
      expect(spawnCalls[0]?.slice(4)).toEqual([
        "--e2e",
        `--surface=${value}`,
        "--repo-root=--log-level=info",
        "--json",
      ]);
    },
  );

  it.for([
    ["qa", "discover"],
    ["--no-color", "--log-level", "info", "--profile", "ops", "qa", "discover"],
    ["qa", "discover", "--no-color", "--log-level=info", "--profile", "ops"],
    ["qa", "--no-color", "discover", "--dev"],
    ["--profile", "ops", "qa", "discover"],
    ["qa", "discover", "--profile", "ops"],
  ])("runs %j from source when complete private QA dist is stale", async (args, { tmp }) => {
    await setupStaleQaDist(tmp);
    const fence = refuseFence();
    const { spawnCalls, spawn, spawnSync } = createCurrentGitSpawnRecorder({ gitHead: "def456\n" });
    const exitCode = await runNodeCommand(tmp, {
      args: [...args, "--e2e", "--json"],
      spawn,
      spawnSync,
    });
    expect(exitCode).toBe(0);
    expect(fence).not.toHaveBeenCalled();
    expect(spawnCalls).toEqual([
      [
        process.execPath,
        "--import",
        "tsx",
        path.join(tmp, "scripts/qa/discover-native-e2e.mjs"),
        "--e2e",
        "--json",
      ],
    ]);
  });

  it.for([
    {
      command: "parity-report",
      reportScript: "qa-parity-report.ts",
      reportArgs: [
        "--candidate-summary",
        ".artifacts/qa-e2e/openai-candidate/qa-suite-summary.json",
        "--baseline-summary",
        ".artifacts/qa-e2e/anthropic-baseline/qa-suite-summary.json",
      ],
    },
    {
      command: "discover",
      reportScript: "qa/discover-native-e2e.mjs",
      reportArgs: ["--e2e", "--surface", "gateway", "--json"],
    },
    {
      command: "coverage",
      reportScript: "qa-coverage-report.ts",
      reportArgs: [
        "--json",
        "--tools",
        "--summary",
        ".artifacts/qa-e2e/runtime-pair-core/qa-suite-summary.json",
      ],
    },
  ])(
    "keeps source-only QA $command on Node before the live dist fence when Bun is selected",
    async ({ command, reportScript, reportArgs }, { tmp }) => {
      await setupTrackedProject(tmp, {
        files: { "extensions/qa-lab/src/cli.runtime.ts": "export {};\n" },
        buildPaths: [DIST_ENTRY, BUILD_STAMP],
      });
      const resolveLiveGatewayDistFence = refuseFence();
      const { spawnCalls, spawn } = createSpawnRecorder();
      const exitCode = await runNodeCommand(tmp, {
        args: ["qa", command, ...reportArgs],
        env: { OPENCLAW_VITEST_RUNTIME: "bun" },
        spawn,
      });
      expect(exitCode).toBe(0);
      expect(resolveLiveGatewayDistFence).not.toHaveBeenCalled();
      expect(spawnCalls).toEqual([
        [
          process.execPath,
          "--import",
          "tsx",
          path.join(tmp, "scripts", reportScript),
          ...reportArgs,
        ],
      ]);
    },
  );
});
