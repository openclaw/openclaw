import fs from "node:fs/promises";
import path from "node:path";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { runCommandWithTimeout } from "openclaw/plugin-sdk/process-runtime";
import { z } from "zod";
import type { DifferentialStep } from "./release-differential.js";

const step = z.object({
  step: z.string().min(1),
  exitCode: z.number().int().nonnegative(),
  durationMs: z.number().nonnegative(),
  failedExpectation: z.string().optional(),
  observations: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  errorSignatures: z.array(z.string()),
});

export async function runOnboardDoctorLane(
  lane: "onboard" | "doctor",
  {
    repoRoot,
    tarball,
    outputDir,
    env,
  }: { repoRoot: string; tarball: string; outputDir: string; env: NodeJS.ProcessEnv },
): Promise<DifferentialStep[]> {
  const receipt = path.join(outputDir, "steps.jsonl");
  const scratch = await fs.mkdtemp(path.join(outputDir, "fixture-"));
  try {
    const nativeEnv: NodeJS.ProcessEnv = Object.fromEntries(
      Object.entries(env).filter(([key]) =>
        /^(?:PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|LANG|LC_ALL|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS)$/iu.test(
          key,
        ),
      ),
    );
    Object.assign(nativeEnv, {
      HOME: scratch,
      USERPROFILE: scratch,
      LOCALAPPDATA: scratch,
      APPDATA: scratch,
    });
    async function run(
      label: string,
      argv: string[],
      childEnv: NodeJS.ProcessEnv,
      cwd: string,
      timeoutMs: number,
    ) {
      const result = await runCommandWithTimeout(argv, {
        baseEnv: childEnv,
        cwd,
        timeoutMs,
        killProcessTree: true,
        maxOutputBytes: 1024 * 1024,
        outputCapture: { stdout: "tail", stderr: "tail" },
      });
      if (result.code !== 0 || result.termination !== "exit") {
        const log = path.join(outputDir, label + ".log");
        await fs.writeFile(log, result.stdout + "\n" + result.stderr, { mode: 0o600 });
        throw new Error(
          label +
            " did not complete (" +
            result.termination +
            ", exit " +
            result.code +
            "); see " +
            log,
        );
      }
    }
    if (lane === "onboard") {
      await fs.writeFile(receipt, "", { flag: "wx", mode: 0o600 });
      await fs.chmod(receipt, 0o666);
      try {
        await run(
          "onboard",
          ["bash", "scripts/e2e/npm-onboard-channel-agent-docker.sh"],
          {
            ...env,
            OPENCLAW_CURRENT_PACKAGE_TGZ: tarball,
            OPENCLAW_QA_ONBOARD_FINGERPRINT: receipt,
            DOCKER_E2E_HARNESS_ROOT_DIR: repoRoot,
          },
          repoRoot,
          resolveTimeoutMs("plugin.qa-lab.release-onboard", 30 * 60_000),
        );
      } finally {
        await fs.chmod(receipt, 0o600);
      }
    } else {
      await run(
        "install",
        ["npm", "install", "--prefix", scratch, "--no-save", "--no-fund", "--no-audit", tarball],
        nativeEnv,
        scratch,
        resolveTimeoutMs("plugin.qa-lab.release-doctor-install", 600_000),
      );
      const root = path.join(scratch, "node_modules", "openclaw");
      await run(
        "doctor",
        [
          process.execPath,
          "--import",
          "./scripts/tsx.mjs",
          "test/e2e/qa-lab/runtime/release-doctor-migration.ts",
          root,
          receipt,
        ],
        nativeEnv,
        repoRoot,
        resolveTimeoutMs("plugin.qa-lab.release-doctor", 300_000),
      );
    }
    return (await fs.readFile(receipt, "utf8"))
      .trim()
      .split("\n")
      .map((line) => step.parse(JSON.parse(line)));
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}
