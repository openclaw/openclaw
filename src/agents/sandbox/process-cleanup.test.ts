import { spawnSync } from "node:child_process";
import { chownSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it } from "vitest";
import { createSandboxProcessCleanup, prepareSandboxProcessCleanup } from "./process-cleanup.js";
import { sandboxSurvivors } from "./process-survivors.js";

it("keeps internal survivor metadata out of SDK cleanup key maps", () => {
  expectTypeOf<keyof ReturnType<typeof prepareSandboxProcessCleanup>>().toEqualTypeOf<
    "env" | "terminate" | "interrupt"
  >();
});

describe.skipIf(process.platform === "win32")("sandbox process scan", () => {
  it("preserves best-effort SDK shell cleanup without procfs or a survivor handle", async () => {
    const cleanup = prepareSandboxProcessCleanup(
      {
        id: "ssh",
        runtimeId: "shell",
        runtimeLabel: "shell",
        workdir: "/",
        buildExecSpec: async () => {
          throw new Error("unexpected launch");
        },
        runShellCommand: async ({ script, args = [] }) => {
          const command = "sleep() { :; }\n" + script.replaceAll("/proc/", "/dev/null/proc/");
          const result = spawnSync("/bin/sh", ["-c", command, "cleanup", ...args]);
          if (result.status === null) {
            throw result.error ?? new Error("Shell did not exit");
          }
          return { code: result.status, stdout: result.stdout, stderr: result.stderr };
        },
      },
      {},
    );
    expect(Reflect.ownKeys(cleanup)).not.toContain(sandboxSurvivors);
    await expect(cleanup.interrupt(1000)).resolves.toBe(false);
    await expect(cleanup.terminate()).resolves.toBeUndefined();
  });

  function fixture(preamble = "", neighbor = (marker: string) => `${marker}-extra`) {
    const signals: string[] = [];
    const cleanup = createSandboxProcessCleanup(async ({ script, args = [] }) => {
      const cwd = mkdtempSync(join(tmpdir(), "sandbox-scan-"));
      try {
        mkdirSync(join(cwd, "proc/100"), { recursive: true });
        writeFileSync(join(cwd, "proc/100/environ"), `${args[0]}\0`, { mode: 0 });
        mkdirSync(join(cwd, "proc/123"), { recursive: true });
        writeFileSync(join(cwd, "proc/123/environ"), `OTHER=value\0${args[0]}\0`);
        mkdirSync(join(cwd, "proc/456"));
        writeFileSync(join(cwd, "proc/456/environ"), `${neighbor(args[0]!)}\0`);
        // Root bypasses mode 000. Run the shell as an unprivileged fixture owner.
        const uid = process.getuid?.() === 0 ? 65534 : undefined;
        if (uid !== undefined) {
          chownSync(cwd, uid, uid);
          chownSync(join(cwd, "proc"), uid, uid);
          for (const pid of ["100", "123", "456"]) {
            chownSync(join(cwd, "proc", pid), uid, uid);
            chownSync(join(cwd, "proc", pid, "environ"), uid, uid);
          }
        }
        const command = [
          'kill() { echo "$*"; if [ "$1" = -KILL ]; then : > ./proc/123/environ; fi; }',
          "sleep() { return 0; }",
          preamble,
          script.replaceAll("/proc/", "./proc/"),
        ].join("\n");
        const result = spawnSync("/bin/sh", ["-c", command, "scan", ...args], { cwd, uid });
        if (result.status === null) {
          throw result.error ?? new Error("Scan did not exit");
        }
        if (result.stdout.length) {
          signals.push(...result.stdout.toString().trim().split("\n"));
        }
        return { code: result.status, stdout: result.stdout, stderr: result.stderr };
      } finally {
        rmSync(cwd, { recursive: true, force: true });
      }
    }, {});
    return { cleanup, signals };
  }

  it("skips unreadable entries and signals only the readable match", async () => {
    const { cleanup, signals } = fixture();
    await expect(cleanup[sandboxSurvivors]!.probe()).resolves.toBe(true);
    await expect(cleanup.interrupt(1_000)).resolves.toBe(true);
    await expect(cleanup.terminate()).resolves.toBeUndefined();
    expect(signals).toEqual(["running", "-INT 123", "-TERM 123", "-KILL 123"]);
  });

  it("confirms an empty group despite an unreadable entry", async () => {
    const { cleanup, signals } = fixture('set -- "$1-missing"');
    await expect(cleanup[sandboxSurvivors]!.probe()).resolves.toBe(false);
    await expect(cleanup.interrupt(1_000)).resolves.toBe(false);
    await expect(cleanup.terminate()).resolves.toBeUndefined();
    expect(signals).toEqual([]);
  });

  it.each([
    ["tr", "grep() { return 2; }"],
    ["grep", "tr() { return 2; }"],
    ["both tools", ""],
  ])("finds and stops only marked processes without %s", async (_, available) => {
    const { cleanup, signals } = fixture(
      `PATH=/nonexistent\n${available}`,
      // Builtins match the unique marker as a substring, so use another command's marker.
      (marker) => `${marker.slice(0, -1)}_`,
    );
    await expect(cleanup[sandboxSurvivors]!.probe()).resolves.toBe(true);
    await expect(cleanup.interrupt(1_000)).resolves.toBe(true);
    await expect(cleanup.terminate()).resolves.toBeUndefined();
    expect(signals).toEqual(["running", "-INT 123", "-TERM 123", "-KILL 123"]);
    const missing = fixture('PATH=/nonexistent\nset -- "$1-missing"');
    await expect(missing.cleanup[sandboxSurvivors]!.probe()).resolves.toBe(false);
    expect(missing.signals).toEqual([]);
  });

  it.each([
    "mv ./proc/123/environ ./proc/123/saved && mkdir ./proc/123/environ",
    "grep() { return 127; }",
    "grep() { return 2; }",
    "tr() { return 1; }",
  ])("rejects a failed scan: %s", async (failure) => {
    const { cleanup } = fixture(failure);
    await expect(cleanup[sandboxSurvivors]!.probe()).rejects.toThrow("Could not check");
    await expect(cleanup.interrupt(1_000)).rejects.toThrow("interrupt failed");
    await expect(cleanup.terminate()).rejects.toThrow("cleanup failed");
  });
});
