import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCommand, sanitizeChildEnvironment } from "./run-mock-sut-user-e2e.mjs";
import { withTelegramRun } from "./telegram-run-scope.mjs";

const prepared = dirname(fileURLToPath(import.meta.url));
const source = resolve(prepared, "../../../..");
const sha = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const json = (path) => JSON.parse(readFileSync(path, "utf8"));

export function assertCandidateInstalled(upgrade) {
  for (const [file, digest] of Object.entries(upgrade.candidate.runtimeHashes)) {
    if (sha(join(upgrade.packageRoot, file)) !== digest) {
      throw new Error("CANDIDATE_INSTALLED_ARTIFACT_CHANGED");
    }
  }
  if (sha(upgrade.tarball) !== upgrade.candidate.sha256) {
    throw new Error("CANDIDATE_ARCHIVE_CHANGED");
  }
}

export async function inspectCandidateArchive(tarball, signal) {
  return await withTelegramRun(
    async () => {
      const result = await runCommand(
        process.execPath,
        [join(prepared, "inspect-telegram-candidate.mjs"), tarball],
        {
          cwd: source,
          env: sanitizeChildEnvironment(),
          timeoutMs: 60000,
        },
      );
      if (result.status !== 0 || result.timedOut) {
        throw new Error("CANDIDATE_ARCHIVE_INSPECTION_FAILED");
      }
      return { ...JSON.parse(result.stdout), sha256: sha(tarball) };
    },
    { signal },
  );
}

export async function preparePublishedUpgradeInputs(options, signal) {
  const prefix = dirname(dirname(options.baseline));
  const packageRoot = join(prefix, "lib/node_modules/openclaw");
  if (realpathSync(options.baseline) !== join(packageRoot, "openclaw.mjs")) {
    throw new Error("INSTALLED_BASELINE_REQUIRED");
  }
  const manifest = json(join(packageRoot, "package.json"));
  const buildInfo = json(join(packageRoot, "dist/build-info.json"));
  if (
    manifest.name !== "openclaw" ||
    manifest.version !== options.version ||
    buildInfo.version !== options.version ||
    !/^[0-9a-f]{40}$/.test(buildInfo.commit ?? "") ||
    !buildInfo.buildId ||
    existsSync(join(packageRoot, ".openclaw-lifecycle-pending")) ||
    existsSync(join(packageRoot, "dist/openclaw-install-guard"))
  ) {
    throw new Error("PUBLISHED_BASELINE_IDENTITY_OR_LIFECYCLE_INVALID");
  }
  const baseline = {
    buildInfo,
    runtimeHashes: Object.fromEntries(
      ["dist/build-info.json", "dist/entry.js", "dist/plugin-sdk/logging-core.js"].map((file) => [
        file,
        sha(join(packageRoot, file)),
      ]),
    ),
  };
  const candidate = await inspectCandidateArchive(options.candidate, signal);
  if (
    candidate.packageName !== "openclaw" ||
    candidate.packageVersion !== candidate.buildInfo.version ||
    !/^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?$/.test(candidate.packageVersion ?? "") ||
    !/^[0-9a-f]{40}$/.test(candidate.buildInfo.commit ?? "") ||
    !candidate.buildInfo.buildId ||
    candidate.buildInfo.buildId === baseline.buildInfo.buildId ||
    Object.keys(candidate.runtimeHashes).length !== 9
  ) {
    throw new Error("DISTINCT_VALID_CANDIDATE_REQUIRED");
  }
  signal?.throwIfAborted();
  return {
    prefix,
    packageRoot,
    tarball: options.candidate,
    baseline,
    candidate,
    profile: `telegram-upgrade-${randomBytes(6).toString("hex")}`,
  };
}
