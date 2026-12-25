import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { acquireGatewayLock } from "../../src/infra/gateway-lock.js";

it("refuses Knowledge recovery before opening a store owned by a live Gateway", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "knowledge-owner-"));
  const env = {
    ...process.env,
    OPENCLAW_STATE_DIR: root,
    OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
  };
  try {
    const lock = await acquireGatewayLock({ env, allowInTests: true, timeoutMs: 0 });
    if (!lock) {
      throw new Error("Expected the test Gateway to hold the state lock.");
    }
    try {
      expect(() =>
        execFileSync(
          process.execPath,
          [
            "--import",
            "tsx",
            "scripts/knowledge-recover-device.ts",
            "--vault",
            randomUUID(),
            "--scope",
            "private",
            "--request",
            randomUUID(),
            "--from",
            "1:20",
            "--to",
            "2:20",
            "--apply",
            "1".repeat(64),
          ],
          { cwd: fileURLToPath(new URL("../../", import.meta.url)), env, stdio: "pipe" },
        ),
      ).toThrow(/offline-only|exclusive offline/);
    } finally {
      await lock.release();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
