import type { ChildProcess } from "node:child_process";
import childProcess from "node:child_process";
import { EventEmitter, once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { requireWorkspaceResultGit } from "../gateway/worker-environments/workspace-result-git.js";
import { runWorkspaceInventoryCommandToFile } from "../gateway/worker-environments/workspace-sync-inventory.js";
import { setDiagnosticsEnabledForProcess } from "../infra/diagnostic-events.js";
import { executeGitCommand, executeGitCommandBuffered } from "../infra/git-exec.js";
import { createMainThreadStallMonitor } from "../infra/main-thread-stall.js";
import { withTempDir } from "../test-utils/temp-dir.js";
import { spawnCommand } from "./exec-spawn.js";
import { prepareOomScoreAdjustedSpawn } from "./linux-oom-score.js";
import { runWithSpawnBroker } from "./spawn-broker/context.js";
import type { CommandSpawnOptions } from "./spawn-broker/execa-types.js";
import { createSpawnBrokerHost } from "./spawn-broker/host.js";
import { supportsSpawnBrokerCommandTransport } from "./spawn-broker/pipe.js";
import {
  recordChildProcessSpawn,
  withChildProcessOperation,
  withGitProcessOperation,
} from "./spawn-diagnostics.js";
import { captureChildProcessSpawnDiagnostics } from "./spawn-diagnostics.test-support.js";
import { spawnProcess, spawnAndWait } from "./spawn-utils.js";

describe("spawnAndWait", () => {
  it.skipIf(!supportsSpawnBrokerCommandTransport())(
    "uses the caller's cwd and environment when omitted",
    async () => {
      const broker = createSpawnBrokerHost();
      try {
        await broker.ready();
        await withTempDir("spawn-caller-", async (dir) => {
          const cwd = vi.spyOn(process, "cwd").mockReturnValue(dir);
          vi.stubEnv("PWD", dir);
          try {
            const child = runWithSpawnBroker(broker, () =>
              spawnProcess(
                process.execPath,
                [
                  "-e",
                  "process.exitCode = Number(process.cwd() !== require('node:fs').realpathSync(process.env.PWD))",
                ],
                { stdio: "ignore" },
              ),
            );
            expect(await once(child, "close")).toEqual([0, null]);
          } finally {
            cwd.mockRestore();
            vi.unstubAllEnvs();
          }
        });
      } finally {
        await broker.close();
      }
    },
  );

  it("attributes native launch stalls without profiling or counting child lifetime", async () => {
    let now = 0;
    const monitor = createMainThreadStallMonitor(() => now);
    const nativeSpawn = childProcess.spawn;
    const delayedSpawn = vi.spyOn(childProcess, "spawn").mockImplementation((...args) => {
      now += 1_500;
      return nativeSpawn(...args);
    });
    syncBuiltinESMExports();
    try {
      const child = spawnProcess(process.execPath, ["-e", ""], { stdio: "ignore" }, (launch) => {
        now += 5_000;
        const result = launch();
        now += 5_000;
        return result;
      });
      now += 5_000;
      expect((await once(child, "close"))[0]).toBe(0);
      expect(monitor.drain().stalls).toEqual([
        {
          task: "process:spawn:native",
          startedAt: 5_000,
          endedAt: 6_500,
          elapsedMs: 1_500,
          taskMs: 1_500,
        },
      ]);
    } finally {
      delayedSpawn.mockRestore();
      syncBuiltinESMExports();
      monitor.stop();
    }
  });

  it("rejects ENOENT from a real missing executable", async () => {
    await withTempDir("openclaw-spawn-missing-", async (dir) => {
      await expect(
        spawnAndWait({
          argv: [path.join(dir, "missing-executable")],
          options: { stdio: "ignore" },
        }),
      ).rejects.toMatchObject({ code: "ENOENT" });
    });
  });
});

describe("child-process spawn diagnostics", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  let diagnostics: ReturnType<typeof captureChildProcessSpawnDiagnostics>;

  beforeEach(() => {
    diagnostics = captureChildProcessSpawnDiagnostics();
  });

  afterEach(() => {
    diagnostics.stop();
    vi.restoreAllMocks();
  });

  async function checkSuccessfulSpawns() {
    const outputRoot = tempDirs.make("openclaw-spawn-counts-");
    const missing = path.join(outputRoot, "missing");
    const child = spawnProcess(process.execPath, ["-e", ""], { stdio: "ignore" });
    expect((await once(child, "close"))[0]).toBe(0);
    await expect(spawnCommand([process.execPath, "-e", ""])).resolves.toMatchObject({
      exitCode: 0,
    });
    await expect(
      once(spawnProcess(missing, [], { stdio: "ignore" }), "close"),
    ).rejects.toMatchObject({
      code: "ENOENT",
    });
    await expect(spawnCommand([missing])).rejects.toMatchObject({ code: "ENOENT" });
    await Promise.all([
      executeGitCommand(process.cwd(), ["--version"], { operation: "project.clone" }),
      executeGitCommandBuffered(process.cwd(), ["--version"], { operation: "publication" }),
      executeGitCommand(process.cwd(), ["--version"], {
        lowerPriority: true,
        idleIoPriority: true,
      }),
      once(spawnProcess("git", ["--version"], { stdio: "ignore" }), "close"),
      requireWorkspaceResultGit(process.cwd(), ["--version"]),
      withGitProcessOperation("workspace.result-cleanup", () =>
        requireWorkspaceResultGit(process.cwd(), ["--version"]),
      ),
      runWorkspaceInventoryCommandToFile({
        argv: ["git", "--version"],
        outputPath: path.join(outputRoot, "inventory"),
        signal: new AbortController().signal,
        timeoutMs: 10_000,
      }),
      withGitProcessOperation("workspace.sync", () =>
        runWorkspaceInventoryCommandToFile({
          argv: ["git", "--version"],
          outputPath: path.join(outputRoot, "sync-inventory"),
          signal: new AbortController().signal,
          timeoutMs: 10_000,
        }),
      ),
    ]);
    diagnostics.sampleAt(59_999);
    expect(diagnostics.events).toEqual([]);
    diagnostics.sampleAt(90_000);
    expect(diagnostics.events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          family: process.versions.bun ? "bun" : "node",
          operation: "unscoped.runtime",
          count: 2,
          intervalMs: 90_000,
        }),
        ...[
          "project.clone",
          "publication",
          "workspace.result",
          "workspace.result-cleanup",
          "workspace.inventory",
          "workspace.sync",
        ].map((operation) =>
          expect.objectContaining({ family: "git", operation, count: 1, intervalMs: 90_000 }),
        ),
        expect.objectContaining({ family: "git", operation: "unscoped.version", count: 2 }),
      ]),
    );
    diagnostics.sampleAt(150_000);
    expect(diagnostics.events).toHaveLength(8);
  }

  it(
    "counts successful native and command launches once, excluding failures",
    checkSuccessfulSpawns,
  );

  it.skipIf(!supportsSpawnBrokerCommandTransport())(
    "counts successful broker requests once without counting the broker transport",
    async () => {
      const host = createSpawnBrokerHost();
      try {
        await host.ready();
        await runWithSpawnBroker(host, checkSuccessfulSpawns);
      } finally {
        await host.close();
      }
    },
  );

  it.skipIf(!supportsSpawnBrokerCommandTransport())(
    "separates fallback classes for the same caller without recording command content",
    async () => {
      const host = createSpawnBrokerHost();
      try {
        await host.ready();
        const options: CommandSpawnOptions[] = [
          {},
          { ipc: true },
          { cleanup: false },
          { stdin: 0 },
          { stdio: ["ignore", 1, "ignore"] },
          { stdio: "inherit" },
        ];
        await withChildProcessOperation("agent.exec", async () => {
          for (const option of options) {
            await runWithSpawnBroker(host, () =>
              spawnCommand([process.execPath, "-e", "/* private argv */"], option),
            );
          }
          await runWithSpawnBroker(undefined, () => spawnCommand([process.execPath, "-e", ""]));
          const native = runWithSpawnBroker(host, () =>
            spawnProcess(process.execPath, ["-e", ""], { stdio: ["ignore", "inherit", "ignore"] }),
          );
          expect((await once(native, "close"))[0]).toBe(0);
        });
        diagnostics.sampleAt(60_000);
        expect(diagnostics.events).toEqual(
          [
            "broker",
            "native.ipc",
            "native.independent",
            "native.descriptor",
            "native.inherit",
            "native.no-broker",
            "native.stdio",
          ].map((transport) =>
            expect.objectContaining({
              family: "node",
              operation: "agent.exec",
              transport,
              thread: isMainThread ? "main" : "worker",
              count: transport === "native.descriptor" ? 2 : 1,
            }),
          ),
        );
        expect(JSON.stringify(diagnostics.events)).not.toContain("private");
      } finally {
        await host.close();
      }
    },
  );

  it("bounds labels to command families and discards disabled observations", () => {
    for (const command of [
      "/private/customer/helper-secret",
      "C:\\private\\Git.EXE",
      "/usr/local/bin/bun",
    ]) {
      const child = new EventEmitter() as ChildProcess;
      recordChildProcessSpawn(command, child);
      child.emit("spawn");
    }
    diagnostics.sampleAt(60_000);
    expect(diagnostics.events).toEqual([
      expect.objectContaining({ family: "other", operation: "unscoped.command", count: 1 }),
      expect.objectContaining({ family: "git", operation: "unscoped.other", count: 1 }),
      expect.objectContaining({ family: "bun", operation: "unscoped.runtime", count: 1 }),
    ]);
    expect(JSON.stringify(diagnostics.events)).not.toContain("private");

    const pending = new EventEmitter() as ChildProcess;
    recordChildProcessSpawn("node", pending);
    setDiagnosticsEnabledForProcess(false);
    pending.emit("spawn");
    recordChildProcessSpawn("node", pending);
    pending.emit("spawn");
    diagnostics.sampleAt(120_000);
    setDiagnosticsEnabledForProcess(true);
    diagnostics.sampleAt(180_000);
    expect(diagnostics.events).toHaveLength(3);
  });

  it("captures bounded Git owners before deferred spawn events without leaking scope", () => {
    const first = new EventEmitter() as ChildProcess;
    const second = new EventEmitter() as ChildProcess;
    const unknown = new EventEmitter() as ChildProcess;
    withGitProcessOperation("checkout.diff", () => recordChildProcessSpawn("git", first));
    withGitProcessOperation("repository.identities", () => recordChildProcessSpawn("git", second));
    Reflect.apply(withGitProcessOperation, undefined, [
      "/private/customer/repo",
      () => {
        recordChildProcessSpawn("git", unknown);
      },
    ]);
    second.emit("spawn");
    first.emit("spawn");
    unknown.emit("spawn");
    diagnostics.sampleAt(60_000);
    expect(diagnostics.events).toEqual([
      expect.objectContaining({ family: "git", operation: "repository.identities", count: 1 }),
      expect.objectContaining({ family: "git", operation: "checkout.diff", count: 1 }),
      expect.objectContaining({ family: "git", operation: "unknown", count: 1 }),
    ]);
    expect(JSON.stringify(diagnostics.events)).not.toContain("private");
  });

  it.each([
    "service.relay",
    "agent.cli",
    "agent.file-read",
    "service.manager",
    "worktree.filesystem",
    "worktree.cleanup",
    "worktree.maintenance",
  ] as const)(
    "captures %s across async preparation without replacing explicit Git owners",
    async (owner) => {
      const first = new EventEmitter() as ChildProcess;
      const second = new EventEmitter() as ChildProcess;
      const git = new EventEmitter() as ChildProcess;
      await Promise.all([
        withChildProcessOperation("agent.exec", async () => {
          await Promise.resolve();
          withChildProcessOperation(
            "service.relay",
            () => recordChildProcessSpawn("bash", first, undefined, ["-c", "private command"]),
            "default",
          );
          withGitProcessOperation("checkout.diff", () => recordChildProcessSpawn("git", git));
        }),
        withChildProcessOperation(owner, async () => {
          await Promise.resolve();
          recordChildProcessSpawn("node", second);
        }),
      ]);
      const unknown = new EventEmitter() as ChildProcess;
      Reflect.apply(withChildProcessOperation, undefined, [
        "/private/customer",
        () => recordChildProcessSpawn("helper", unknown),
      ]);
      for (const child of [second, first, git, unknown]) {
        child.emit("spawn");
      }
      diagnostics.sampleAt(60_000);
      expect(diagnostics.events).toEqual([
        expect.objectContaining({ family: "node", operation: owner, count: 1 }),
        expect.objectContaining({ family: "bash", operation: "agent.exec", count: 1 }),
        expect.objectContaining({ family: "git", operation: "checkout.diff", count: 1 }),
        expect.objectContaining({ family: "other", operation: "unknown", count: 1 }),
      ]);
      expect(JSON.stringify(diagnostics.events)).not.toContain("private");
    },
  );

  it.each([
    ["sh", ["-lc", "private command"], "sh", "unscoped.shell-command"],
    ["bash", ["/private/script"], "bash", "unscoped.shell"],
    ["bash", ["-ce", "private command"], "bash", "unscoped.shell-command"],
    ["bash", ["-cx", "private command"], "bash", "unscoped.shell-command"],
    ["bash", ["/private/script", "-c", "private arg"], "bash", "unscoped.shell"],
    ["node", ["--eval", "private code"], "node", "unscoped.runtime"],
    ["node", ["--eval=private code"], "node", "unscoped.runtime"],
    ["bun", ["--print=private code"], "bun", "unscoped.runtime"],
    ["bun", ["-pprivate code"], "bun", "unscoped.runtime"],
    ["node", ["/private/script", "--eval=private arg"], "node", "unscoped.runtime"],
    ["node", ["--import=-e", "/private/script"], "node", "unscoped.runtime"],
    ["node", ["--", "--eval=private arg"], "node", "unscoped.runtime"],
    ["node", ["--import", "/private/hook", "/private/script"], "node", "unscoped.runtime"],
    ["/private/tool", ["--version"], "other", "unscoped.version"],
    ["/private/bin/gh", ["api", "/private/request"], "other", "unscoped.gh"],
    ["bash", ["-v", "-c", "private command"], "bash", "unscoped.shell-command"],
    ["curl", ["-v", "private-url"], "other", "unscoped.curl"],
    ["node", ["-v"], "node", "unscoped.version"],
    [
      "powershell.exe",
      ["-NoProfile", "-Command", "private command"],
      "powershell",
      "unscoped.shell-command",
    ],
    ["pwsh", ["-EncodedCommand", "private-payload"], "pwsh", "unscoped.shell-command"],
    ["pwsh", ["/C", "private command"], "pwsh", "unscoped.shell-command"],
    ["pwsh", ["-File", "/private/script", "-Command", "private arg"], "pwsh", "unscoped.shell"],
  ])("bounds unscoped %s launch classification", (command, args, family, operation) => {
    const child = new EventEmitter() as ChildProcess;
    recordChildProcessSpawn(command, child, undefined, args);
    child.emit("spawn");
    diagnostics.sampleAt(60_000);
    expect(diagnostics.events).toEqual([expect.objectContaining({ family, operation, count: 1 })]);
    expect(JSON.stringify(diagnostics.events)).not.toContain("private");
  });

  it.each([
    ["git", ["status"]],
    ["ionice", ["-c", "3", "nice", "-n", "10", "git", "status"]],
    ["taskpolicy", ["-b", "nice", "-n", "10", "git", "status"]],
  ] as const)(
    "attributes owner-prepared OOM shims around %s to their logical targets",
    (gitCommand, gitArgs) => {
      for (const [command, args] of [
        [gitCommand, gitArgs],
        ["node", ["-e", "private code"]],
      ] as const) {
        const prepared = prepareOomScoreAdjustedSpawn(command, args, {
          platform: "linux",
          env: {},
          shellAvailable: () => true,
        });
        const child = new EventEmitter() as ChildProcess;
        recordChildProcessSpawn(prepared.command, child, undefined, prepared.args);
        child.emit("spawn");
      }
      diagnostics.sampleAt(60_000);
      expect(diagnostics.events).toEqual([
        expect.objectContaining({ family: "git", operation: "unscoped.status", count: 1 }),
        expect.objectContaining({ family: "node", operation: "unscoped.runtime", count: 1 }),
      ]);
      expect(JSON.stringify(diagnostics.events)).not.toContain("private");
    },
  );

  it.each([
    [
      ["-C", "/private/repo", "-c", "alias.secret=status", "config", "--get", "user.email"],
      "unscoped.config",
    ],
    [["--git-dir=/private/repo", "--no-pager", "rev-parse", "private-ref"], "unscoped.rev-parse"],
    [
      ["--config-env", "secret=PRIVATE_VALUE", "--work-tree", "/private/tree", "status"],
      "unscoped.status",
    ],
    [["-c", "alias.private-command=status", "private-command"], "unscoped.other"],
    [["--unknown-option", "config"], "unscoped.other"],
    [["--no-lazy-fetch", "version"], "unscoped.version"],
    [["-C", "/private/repo", "--no-lazy-fetch", "cat-file", "--batch-check"], "unscoped.cat-file"],
    [["fsck", "--connectivity-only"], "unscoped.fsck"],
    [["ls-remote", "private-remote", "private-ref"], "unscoped.ls-remote"],
    [["rebase", "private-ref"], "unscoped.rebase"],
    [["reflog", "expire", "--all"], "unscoped.reflog"],
    [["--attr-source=private-ref", "checkout-index", "-a"], "unscoped.checkout-index"],
  ])("classifies unscoped Git argv %j without exporting its values", (args, operation) => {
    const child = new EventEmitter() as ChildProcess;
    recordChildProcessSpawn("git", child, undefined, args);
    child.emit("spawn");
    diagnostics.sampleAt(60_000);
    expect(diagnostics.events).toEqual([
      expect.objectContaining({ family: "git", operation, count: 1 }),
    ]);
    expect(JSON.stringify(diagnostics.events)).not.toMatch(/private|secret|PRIVATE_VALUE/);
  });
});
