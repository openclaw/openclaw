import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { releaseErrorSignatures } from "../../../../scripts/e2e/lib/release-scenarios/error-signatures.mjs";
import { hasUnjoinedWork } from "../../../../scripts/lib/managed-child-process.mts";
import { hasErrnoCode } from "../../../../src/infra/errno.js";
import { createOpenClawTestInstance } from "../../../helpers/openclaw-test-instance.js";
import { prepareReleaseDoctorMigrationFixture } from "../../../helpers/sqlite-sessions-transcripts-flip-proof.js";

const [packageRoot, output] = process.argv.slice(2);
assert(packageRoot && output, "Expected the installed package root and a fresh receipt path");
const instance = await createOpenClawTestInstance({
  name: "release-doctor-migration",
  cwd: packageRoot,
  entrypoint: [path.join(packageRoot, "openclaw.mjs")],
  config: { gateway: { mode: "local" } },
  env: {
    NODE_ENV: undefined,
    VITEST: undefined,
    OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
    OPENCLAW_SKIP_PROVIDERS: undefined,
  },
});
try {
  const migration = await prepareReleaseDoctorMigrationFixture(instance.stateDir);
  const started = performance.now();
  let exitCode: number;
  let errorSignatures: string[];
  try {
    const result = await instance.cli(["doctor", "--fix", "--non-interactive"], {
      timeoutMs: 60_000,
    });
    assert(result.code !== null && result.signal === null, "Doctor was interrupted");
    exitCode = result.code;
    errorSignatures = releaseErrorSignatures(result.stderr + "\n" + result.stdout);
  } catch (error) {
    if (
      !(error instanceof Error && hasErrnoCode(error.cause, "ETIMEDOUT")) ||
      hasUnjoinedWork(error)
    ) {
      throw error;
    }
    exitCode = 124;
    errorSignatures = ["doctor exceeded the 60 s migration deadline"];
  }
  const durationMs = Math.round(performance.now() - started);
  const { failedExpectation, ...counts } =
    exitCode === 0 ? migration() : { failedExpectation: undefined };
  const observations = { platform: process.platform, ...counts };
  await fs.writeFile(
    output,
    JSON.stringify({
      step: "doctor --fix",
      exitCode,
      durationMs,
      observations,
      failedExpectation,
      errorSignatures,
    }) + "\n",
    { flag: "wx", mode: 0o600 },
  );
} finally {
  await instance.cleanup();
}
