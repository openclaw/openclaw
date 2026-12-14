import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { predictGatewayResourceProfile } from "../../src/infra/gateway-resource-profile.js";
import { runNodeScript } from "../helpers/run-node-script.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it.runIf(process.platform === "linux")(
  "reports the Gateway launcher and profiles serial preparation without heap sampling",
  { timeout: 90_000 },
  async ({ signal }) => {
    const output = path.join(tempDirs.make("workspace-preparation-"), "fixture");
    const result = await runNodeScript(
      [
        "--import",
        "./scripts/tsx.mjs",
        "scripts/perf/local-workspace-checkpoint-measure.ts",
        "--mode=preparation",
        "--serial-turns",
        "--fresh-only",
        "--files=201",
        "--requests=1",
        "--burst=1",
        "--spawn-broker",
        "--instrument=cpu",
        "--output",
        output,
      ],
      process.env,
      80_000,
      { signal },
    );
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const report = JSON.parse(readFileSync(path.join(output, "report.json"), "utf8"));
    const constrained = process.constrainedMemory();
    const directFallback =
      predictGatewayResourceProfile(undefined) === "lean" ||
      (constrained > 0 && constrained <= 1024 ** 3);
    expect(report).toMatchObject({
      spawnBroker: directFallback ? "policy-unavailable" : "active",
      turns: [
        { phase: "first", sampledAllocatedBytes: null },
        { phase: "unchanged-1", sampledAllocatedBytes: null },
      ],
    });
    const files = readdirSync(output);
    expect(files).toContain("report.json.unchanged-1.cpuprofile");
    expect(files.filter((name) => name.endsWith(".heapprofile"))).toEqual([]);
  },
);
