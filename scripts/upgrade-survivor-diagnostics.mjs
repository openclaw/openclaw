// Host-only entrypoint: this file and app source are never mounted into the
// package-under-test container. Keep the capture module dependency-light.
import { lstatSync, writeSync } from "node:fs";
import { publishDiagnostics } from "./e2e/lib/upgrade-survivor/diagnostics.mjs";

let publicationStage = "arguments";
try {
  const [mode, artifactRoot, destination, outcome = "failed"] = process.argv.slice(2);
  if (mode !== "publish") {
    throw new Error();
  }
  // The wrapper registers this harness's scripts/tsx.mjs before loading source.
  publicationStage = "host-redactor";
  const { redactSensitiveText } = await import("../src/logging/redact.ts");
  publicationStage = "snapshot-publication";
  const failure = publishDiagnostics(artifactRoot, destination, redactSensitiveText, outcome);
  // Use the host scheduler pipe, which is not forwarded into the container.
  // Wrapper cleanup and bounded log tails cannot clip this published receipt.
  if (failure && process.env.OPENCLAW_DOCKER_FAILURE_METADATA_FD === "3") {
    try {
      writeSync(3, `${JSON.stringify(failure)}\n`);
    } catch {
      process.stderr.write("Upgrade survivor failure metadata unavailable.\n");
    }
  } else if (process.env.GITHUB_ACTIONS === "true" && failure) {
    const phase = failure.phase
      .replaceAll("%", "%25")
      .replaceAll("\r", "%0D")
      .replaceAll("\n", "%0A");
    process.stderr.write(
      `::error title=Upgrade survivor failure::phase=${phase}; exitStatus=${failure.exitStatus}; signal=${failure.signal ?? "none"}\n`,
    );
  }
} catch (error) {
  // A fixed source coordinate diagnoses rejected private snapshots without
  // exposing the exception's message, paths, or candidate-controlled content.
  const sourceLine =
    error instanceof Error
      ? /\/scripts\/e2e\/lib\/upgrade-survivor\/diagnostics\.mjs:(\d+):\d+/u.exec(
          error.stack ?? "",
        )?.[1]
      : undefined;
  process.stderr.write(
    `Upgrade survivor diagnostics missing: safe host publication failed (${publicationStage}${sourceLine ? `; diagnostics.mjs:${sourceLine}` : ""}).\n`,
  );
  try {
    const stat = lstatSync(`${process.argv[3]}/summary.json`);
    process.stderr.write(
      `Summary input metadata: bytes=${stat.size}; links=${stat.nlink}; mode=${(stat.mode & 0o777).toString(8)}; owner=${stat.uid}; reader=${process.getuid?.() ?? "unavailable"}; regular=${stat.isFile()}; symlink=${stat.isSymbolicLink()}.\n`,
    );
  } catch {
    process.stderr.write("Summary input metadata: unavailable.\n");
  }
  process.exitCode = 1;
}
