import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createSandboxProcessCleanup } from "./process-cleanup.js";
import { sandboxSurvivors } from "./process-survivors.js";

describe.skipIf(process.platform === "win32")("sandbox process scan", () => {
  function fixture(preamble = "") {
    return createSandboxProcessCleanup(async ({ script, args = [] }) => {
      const cwd = mkdtempSync(join(tmpdir(), "sandbox-scan-"));
      try {
        mkdirSync(join(cwd, "proc/123"), { recursive: true });
        writeFileSync(join(cwd, "proc/123/environ"), `OTHER=value\0${args[0]}\0`);
        const command = [
          "kill() { return 0; }",
          "sleep() { return 0; }",
          preamble,
          script.replaceAll("/proc/", "./proc/"),
        ].join("\n");
        const result = spawnSync("/bin/sh", ["-c", command, "scan", ...args], { cwd });
        if (result.status === null) {
          throw result.error ?? new Error("Scan did not exit");
        }
        return { code: result.status, stdout: result.stdout, stderr: result.stderr };
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, {});
  }

  it("distinguishes a matching marker from a normal nonmatch", async () => {
    await expect(fixture()[sandboxSurvivors]!.probe()).resolves.toBe(true);
    await expect(fixture('set -- "$1-extra"')[sandboxSurvivors]!.probe()).resolves.toBe(false);
  });

  it.each([
    "mv ./proc/123/environ ./proc/123/saved && mkdir ./proc/123/environ",
    "grep() { return 127; }",
    "grep() { return 2; }",
    "tr() { return 1; }",
  ])("rejects a failed scan: %s", async (failure) => {
    const cleanup = fixture(failure);
    await expect(cleanup[sandboxSurvivors]!.probe()).rejects.toThrow("Could not check");
    await expect(cleanup.interrupt(1_000)).rejects.toThrow("interrupt failed");
    await expect(cleanup.terminate()).rejects.toThrow("cleanup failed");
  });
});
