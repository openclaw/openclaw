import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";

it("verifies serialized ancestor rows and references for every connection before timing", () => {
  const root = mkdtempSync(path.join(tmpdir(), "session-event-ancestors-"));
  try {
    const result = spawnSync(
      resolveTestNodeExecPath(),
      [
        "--import",
        "./scripts/tsx.mjs",
        "scripts/perf/session-event-ancestors-measure.ts",
        "--arm",
        "candidate",
        "--shape",
        "wide",
        "--sessions",
        "3",
        "--clients",
        "4",
        "--identities",
        "2",
        "--events",
        "1",
        "--pairs",
        "1",
        "--state-root",
        root,
      ],
      { encoding: "utf8", timeout: 90_000 },
    );
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(path.join(root, "timing.json"), "utf8"))).toMatchObject({
      verifiedFrames: 16,
      verifiedReferences: 12,
      verifiedFragmentSerializations: 4,
      results: [{ frames: 4, fragmentSerializations: 1 }],
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 95_000);
