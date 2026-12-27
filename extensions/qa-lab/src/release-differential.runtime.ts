import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveWindowsSpawnProgram } from "openclaw/plugin-sdk/windows-spawn";
import { ensureRepoBoundDirectory } from "./cli-paths.js";
import { resolveQaCommandOutputDir } from "./cli-report.js";
import { resolveQaNodeExecPath } from "./node-exec.js";
import { runOnboardDoctorLane } from "./release-differential-onboard-doctor.js";
import { runUpdateLane } from "./release-differential-update.js";
import { compareReleaseSteps, type DifferentialStep } from "./release-differential.js";

const run = promisify(execFile);
const lanes = ["update", "onboard", "doctor"] as const;
const pinnedVersion = /^\d{4}\.\d+\.\d+(?:-\d+)?$/u;

type Cell = { steps: DifferentialStep[] } | { error: string };

async function identifyPackage(tarball: string) {
  const { stdout } = await run("tar", ["-xOf", tarball, "package/package.json"]);
  const manifest: unknown = JSON.parse(stdout);
  if (!isRecord(manifest) || manifest.name !== "openclaw" || typeof manifest.version !== "string") {
    throw new Error("Expected a packed openclaw package: " + tarball);
  }
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(tarball)) {
    digest.update(chunk);
  }
  return { version: manifest.version, sha256: digest.digest("hex") };
}

async function packReference(packages: string, version: string) {
  const npm = resolveWindowsSpawnProgram({ command: "npm", packageName: "npm" });
  await run(
    npm.command,
    [
      ...npm.leadingArgv,
      "pack",
      "openclaw@" + version,
      "--silent",
      "--ignore-scripts",
      "--min-release-age=0",
      "--prefer-online",
    ],
    { cwd: packages, timeout: resolveTimeoutMs("plugin.qa-lab.release-package", 600_000) },
  );
  const [filename] = await fs.readdir(packages);
  if (!filename?.endsWith(".tgz")) {
    throw new Error("npm did not produce a release tarball");
  }
  return path.join(packages, filename);
}

export type ReleaseDifferentialOptions = {
  candidate: string;
  baseline?: string;
  driverVersion?: string;
  lane?: string;
  outputDir?: string;
};

export async function runReleaseDifferential(opts: ReleaseDifferentialOptions) {
  const repoRoot = process.cwd();
  const selected = lanes.filter((lane) => opts.lane === undefined || lane === opts.lane);
  if (!selected.length) {
    throw new Error("--lane must be update, onboard, or doctor");
  }
  const localReference = opts.baseline?.endsWith(".tgz")
    ? await fs.realpath(opts.baseline)
    : undefined;
  if (
    [localReference ? undefined : opts.baseline, opts.driverVersion].some(
      (v) => v !== undefined && !pinnedVersion.test(v),
    )
  ) {
    throw new Error("Specify an exact published stable version for a historical replay");
  }
  const candidate = await fs.realpath(opts.candidate);
  const candidateBuild = await identifyPackage(candidate);
  const dir = await ensureRepoBoundDirectory(
    repoRoot,
    resolveQaCommandOutputDir(repoRoot, opts.outputDir, "differential"),
    "Differential artifacts",
    { mode: 0o700 },
  );
  if ((await fs.readdir(dir)).length) {
    throw new Error("Differential output directory is not empty: " + dir);
  }
  const packages = await fs.mkdtemp(path.join(dir, "packages-"));
  try {
    const baseline = localReference ?? (await packReference(packages, opts.baseline ?? "latest"));
    const baselineBuild = await identifyPackage(baseline);
    if (
      !localReference &&
      (!pinnedVersion.test(baselineBuild.version) ||
        (opts.baseline && opts.baseline !== baselineBuild.version))
    ) {
      throw new Error("Unexpected release package: " + baselineBuild.version);
    }
    let driverVersion = opts.driverVersion ?? "";
    if (selected.includes("update") && !driverVersion) {
      const { stdout } = await run(
        await resolveQaNodeExecPath(),
        [
          "scripts/lib/release-upgrade-baseline.mjs",
          "--candidate-version",
          baselineBuild.version,
          "--candidate-published",
          String(!localReference),
        ],
        {
          cwd: repoRoot,
          timeout: resolveTimeoutMs("plugin.qa-lab.release-predecessor-lookup", 120_000),
        },
      );
      driverVersion = stdout.trim().replace(/^openclaw@/u, "");
      if (!pinnedVersion.test(driverVersion)) {
        throw new Error("Unable to resolve a published predecessor for the update journey");
      }
    }
    const results = [];
    for (const lane of selected) {
      const capture = async (side: "baseline" | "candidate", tarball: string): Promise<Cell> => {
        const outputDir = path.join(dir, lane, side);
        await fs.mkdir(outputDir, { recursive: true });
        try {
          const env = { ...process.env };
          delete env.OPENCLAW_DOCKER_E2E_REPO_ROOT;
          if (side === "baseline") {
            delete env.OPENCLAW_PREPUBLISH_PLUGIN_REGISTRY_DIR;
            delete env.OPENCLAW_NPM_ONBOARD_USE_SOURCE_PLUGIN_PACKAGE;
          }
          const input = { repoRoot, outputDir, tarball, env };
          const steps =
            lane === "update"
              ? await runUpdateLane({ ...input, driverVersion })
              : await runOnboardDoctorLane(lane, input);
          return { steps };
        } catch (error) {
          return { error: formatErrorMessage(error) };
        }
      };
      const reference = await capture("baseline", baseline);
      const current = await capture("candidate", candidate);
      let findings: string[] = [];
      const errors: string[] = [];
      if ("error" in reference) {
        errors.push("baseline: " + reference.error);
      }
      if ("error" in current) {
        errors.push("candidate: " + current.error);
      }
      if ("steps" in reference && "steps" in current) {
        try {
          const diff = compareReleaseSteps(reference.steps, current.steps);
          findings = diff.findings;
          errors.push(...diff.referenceErrors);
        } catch (error) {
          errors.push(formatErrorMessage(error));
        }
      }
      results.push({ lane, baseline: reference, candidate: current, findings, errors });
      for (const detail of [...errors, ...findings]) {
        process.stdout.write(lane + ": " + detail + "\n");
      }
    }
    const verdict = results.some((r) => r.errors.length)
      ? "inconclusive"
      : results.some((r) => r.findings.length)
        ? "changed"
        : "unchanged";
    const summary = path.join(dir, "differential.json");
    await fs.writeFile(
      summary,
      JSON.stringify(
        {
          baseline: baselineBuild,
          candidate: candidateBuild,
          driverVersion: driverVersion || undefined,
          results,
          verdict,
        },
        null,
        2,
      ) + "\n",
    );
    process.stdout.write("Release differential: " + verdict + " (" + summary + ")\n");
    if (verdict !== "unchanged") {
      process.exitCode = 1;
    }
  } finally {
    await fs.rm(packages, { recursive: true, force: true });
  }
}
