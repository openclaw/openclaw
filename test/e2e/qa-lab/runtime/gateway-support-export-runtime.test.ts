import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { resolveTestNodeExecPath } from "../../../../src/test-utils/node-process.js";
import { useAutoCleanupTempDirTracker } from "../../../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

describe("gateway support export runtime evidence", () => {
  it("runs the real CLI and writes a private payload-free zip", { timeout: 240_000 }, async () => {
    const artifactBase = tempDirs.make("gateway-support-export-");
    const { stdout } = await promisify(execFile)(
      resolveTestNodeExecPath(),
      [
        "--import",
        import.meta.resolve("tsx"),
        fileURLToPath(new URL("./gateway-support-export-runtime.ts", import.meta.url)),
        "--artifact-base",
        artifactBase,
      ],
      { timeout: 220_000 },
    );
    expect(stdout).toContain("gateway-support-export: pass");
    const summary = JSON.parse(
      await fs.readFile(path.join(artifactBase, "gateway-support-export-summary.json"), "utf8"),
    ) as {
      bytes: number;
      entries: string[];
      payloadFree: boolean;
      privateMode: boolean;
      rawLogsIncluded: boolean;
    };
    expect(summary).toMatchObject({
      payloadFree: true,
      privateMode: true,
      rawLogsIncluded: false,
    });
    expect(summary.bytes).toBeGreaterThan(0);
    expect(summary.entries).toContain("health/gateway-health.json");
    expect(summary.entries).toContain("status/gateway-status.json");
  });
});
