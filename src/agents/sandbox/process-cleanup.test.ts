import { spawnSync } from "node:child_process";
import { chownSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, expectTypeOf, it, vi } from "vitest";
import { setRuntimeTimeoutDefaults } from "../../../packages/normalization-core/src/timeout-defaults.js";
import { prepareSandboxProcessCleanup } from "./process-cleanup.js";
import { createContainerProcessCleanup, sandboxSurvivors } from "./process-survivors.js";

it("keeps internal survivor metadata out of SDK cleanup key maps", () => {
  expectTypeOf<keyof ReturnType<typeof prepareSandboxProcessCleanup>>().toEqualTypeOf<
    "env" | "terminate" | "interrupt"
  >();
});

it("uses the configured budget for sandbox scans", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  const cleanup = createContainerProcessCleanup(
    async () => ({ code: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
    {},
  );
  try {
    await cleanup[sandboxSurvivors].probe();
    expect(timeout).toHaveBeenLastCalledWith(4_500);
    setRuntimeTimeoutDefaults({ "sandbox.process-scan": 20_000 });
    await cleanup[sandboxSurvivors].probe();
    expect(timeout).toHaveBeenLastCalledWith(20_000);
    setRuntimeTimeoutDefaults({ "sandbox.process-scan": 1_000 });
    await cleanup[sandboxSurvivors].probe();
    expect(timeout).toHaveBeenLastCalledWith(1_000);
    await cleanup[sandboxSurvivors].terminate();
    expect(timeout).toHaveBeenLastCalledWith(4_500);
  } finally {
    setRuntimeTimeoutDefaults(undefined);
    timeout.mockRestore();
  }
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

  function fixture(preamble = "") {
    const signals: string[] = [];
    const cleanup = createContainerProcessCleanup(async ({ script, args = [] }) => {
      const cwd = mkdtempSync(join(tmpdir(), "sandbox-scan-"));
      try {
        mkdirSync(join(cwd, "proc/100"), { recursive: true });
        writeFileSync(join(cwd, "proc/100/environ"), `${args[0]}\0`, { mode: 0 });
        mkdirSync(join(cwd, "proc/123"), { recursive: true });
        writeFileSync(join(cwd, "proc/123/environ"), `OTHER=value\0${args[0]}\0`);
        mkdirSync(join(cwd, "proc/456"));
        writeFileSync(join(cwd, "proc/456/environ"), `${args[0]}-extra\0`);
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

  it.each(["public", "tracked"])("%s Stop signals only the exact readable match", async (kind) => {
    const { cleanup, signals } = fixture();
    const survivors = cleanup[sandboxSurvivors];
    await expect(survivors.probe()).resolves.toBe(true);
    await expect(cleanup.interrupt(1_000)).resolves.toBe(true);
    await (kind === "public" ? cleanup : survivors).terminate();
    expect(signals).toEqual(["running", "-INT 123", "-TERM 123", "-KILL 123"]);
  });

  it("matches whole environment records, not lines inside another value", async () => {
    const { cleanup, signals } = fixture(
      [
        "mkdir ./proc/789",
        `printf 'NOTE=copied\\n%s\\n\\0' "$1" > ./proc/789/environ`,
        `printf 'NOTE=two\\nlines\\0%s\\0' "$1" > ./proc/123/environ`,
      ].join("\n"),
    );
    await expect(cleanup[sandboxSurvivors].probe()).resolves.toBe(true);
    await cleanup[sandboxSurvivors].terminate();
    expect(signals).toEqual(["running", "-TERM 123", "-KILL 123"]);
  });

  it("finds a worker forked while the first listing was being read", async () => {
    const { cleanup } = fixture(
      [
        'marker="$1"',
        "rm ./proc/123/environ",
        `tr() { mkdir -p ./proc/789; printf '%s\\0' "$marker" > ./proc/789/environ; command tr "$@"; }`,
      ].join("\n"),
    );
    await expect(cleanup[sandboxSurvivors].probe()).resolves.toBe(true);
  });

  it("runs a real Stop after an empty scan", async () => {
    const scripts: string[] = [];
    const cleanup = createContainerProcessCleanup(async ({ script }) => {
      scripts.push(script);
      return {
        code: script.includes("kill -TERM") ? 1 : 0,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from("Sandbox process IDs survived SIGKILL: 42"),
      };
    }, {});
    await expect(cleanup[sandboxSurvivors].probe()).resolves.toBe(false);
    await expect(cleanup[sandboxSurvivors].terminate()).rejects.toThrow("survived SIGKILL");
    expect(scripts).toHaveLength(2);
  });

  it("confirms an empty group despite an unreadable entry", async () => {
    const { cleanup, signals } = fixture('set -- "$1-missing"');
    await expect(cleanup[sandboxSurvivors].probe()).resolves.toBe(false);
    await expect(cleanup.interrupt(1_000)).resolves.toBe(false);
    await expect(cleanup.terminate()).resolves.toBeUndefined();
    await expect(cleanup[sandboxSurvivors].terminate()).resolves.toBe(true);
    expect(signals).toEqual([]);
  });

  it.each([
    ["tr", "grep() { return 1; }"],
    ["grep", "tr() { return 0; }"],
    ["both tools", ""],
  ])("leaves images without %s untracked and unsignaled", async (_, available) => {
    const { cleanup, signals } = fixture(`PATH=/nonexistent\n${available}`);
    await expect(cleanup[sandboxSurvivors].probe()).resolves.toBeUndefined();
    await expect(cleanup.interrupt(1_000)).resolves.toBe(false);
    await expect(cleanup.terminate()).resolves.toBeUndefined();
    await expect(cleanup[sandboxSurvivors].terminate()).resolves.toBe(false);
    expect(signals).toEqual([]);
  });

  it.each([
    "mv ./proc/123/environ ./proc/123/saved && mkdir ./proc/123/environ",
    "grep() { return 127; }",
    "grep() { return 2; }",
    "tr() { return 1; }",
  ])("keeps a failed scan uncertain only for tracked workers: %s", async (failure) => {
    const { cleanup } = fixture(failure);
    await expect(cleanup[sandboxSurvivors].probe()).rejects.toThrow("Could not check");
    await expect(cleanup[sandboxSurvivors].terminate()).rejects.toThrow("cleanup failed");
    await expect(cleanup.interrupt(1_000)).resolves.toBe(false);
    await expect(cleanup.terminate()).resolves.toBeUndefined();
  });
});
