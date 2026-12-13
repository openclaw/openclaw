import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("requires both checkpoint owners and fingerprints the metadata overlay it executes", () => {
  const baseline = tempDirs.make("transcript-benchmark-baseline-");
  writeFileSync(path.join(baseline, "package.json"), '{"type":"module"}');
  const reader = "src/config/sessions/session-accessor.sqlite-read.ts";
  const metadata = "src/config/sessions/session-accessor.sqlite-transcript-metadata-read.ts";
  const run = (overlay?: string) =>
    spawnSync(
      resolveTestNodeExecPath(),
      [
        "--expose-gc",
        "--import",
        "./scripts/tsx.mjs",
        "scripts/perf/transcript-selected-payload-measure.ts",
        "--iterations",
        "1",
        "--request",
        "checkpoint",
        ...(overlay ? ["--baseline-dir", overlay] : []),
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
  mkdirSync(path.dirname(path.join(baseline, reader)), { recursive: true });
  copyFileSync(reader, path.join(baseline, reader));
  const missing = run(baseline);
  expect(missing.error).toBeUndefined();
  expect(missing.status).not.toBe(0);
  expect(missing.stderr).toContain(path.basename(metadata));

  const candidate = run();
  writeFileSync(
    path.join(baseline, metadata),
    readFileSync(metadata, "utf8") + '\nprocess.stderr.write("metadata-overlay-selected");\n',
  );
  const selected = run(baseline);
  for (const result of [candidate, selected]) {
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
  }
  expect(selected.stderr).toContain("metadata-overlay-selected");
  const current = JSON.parse(candidate.stdout);
  const historical = JSON.parse(selected.stdout);
  expect(historical.sourceDigest).not.toBe(current.sourceDigest);
  expect(historical.responseDigest).toBe(current.responseDigest);
});
