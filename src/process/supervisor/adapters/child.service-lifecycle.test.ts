import { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { setTimeout as realDelay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { waitForPidFile } from "../../../../test/helpers/process-wait.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { killPidIfAlive } from "../../../test-utils/process-tree.js";
import { mockProcessPlatform } from "../../../test-utils/vitest-spies.js";
import { runExec } from "../../exec.js";
import * as relayIntegration from "../../spawn-broker/relay-integration.js";
import { createProcessSupervisor } from "../supervisor.js";
import { createChildAdapter } from "./child.js";
import {
  describeSpawnTransports,
  isAlive,
  serviceChildHostTransportPrelude,
  waitFor,
} from "./child.service-lifecycle.test-support.js";
import { readyChildAdapter } from "./child.test-support.js";

const startChildAdapter = readyChildAdapter(createChildAdapter);
const managedTransports = process.versions.bun ? ["native"] : ["broker"];
const groupCommand = 'sleep 60 >/dev/null 2>&1 & child=$!; printf "%s %s\\n" "$$" "$child"; wait';
const secretInput = (createData: () => Buffer) => ({ fd: 3, createData });
const startNode = (
  script: string,
  options: Omit<Parameters<typeof startChildAdapter>[0], "argv" | "anchoredShellCommand">,
) =>
  startChildAdapter({
    argv: [process.execPath, "-e", script],
    stdinMode: "pipe-closed",
    ...options,
  });

const activePids = new Set<number>();
const tempDirs = useAutoCleanupTempDirTracker(afterEach);

function parsePidPair(output: string, track = false): [number, number] {
  const match = /(\d+)\s+(\d+)/u.exec(output);
  if (!match?.[1] || !match[2]) {
    throw new Error(`expected PID pair in output: ${JSON.stringify(output)}`);
  }
  const pids: [number, number] = [Number.parseInt(match[1], 10), Number.parseInt(match[2], 10)];
  if (track) {
    pids.forEach((pid) => activePids.add(pid));
  }
  return pids;
}

afterEach(async () => {
  vi.useRealTimers();
  delete process.env.OPENCLAW_SERVICE_MARKER;
  activePids.forEach((pid) => killPidIfAlive(pid));
  await waitFor(() => [...activePids].every((pid) => !isAlive(pid))).catch(() => {});
  activePids.clear();
});

describeSpawnTransports("POSIX child lifecycle", (transport) => {
  it.runIf(transport === "native" && !process.versions.bun).for([false, true])(
    "settles native argv custody when cancellation precedes readiness (refused=%s)",
    async (refused, { onTestFinished }) => {
      const supervisor = createProcessSupervisor();
      onTestFinished(() => supervisor.shutdown());
      const onInputSubmitted = vi.fn();
      const run = await supervisor.spawn({
        mode: "child",
        runId: "native-before-ready",
        argv: refused
          ? [path.join(tempDirs.make("missing-native-command-"), "missing"), "notice"]
          : [process.execPath, "-e", "setInterval(() => {}, 1000)", "notice"],
        exactEnv: true,
        stdinMode: "pipe-closed",
        onInputSubmitted,
        initiateSpawn: (launch) => {
          const child = launch();
          if (!(child instanceof ChildProcess)) {
            throw new Error("Expected a direct native child");
          }
          expect(child.pid !== undefined).toBe(!refused);
          supervisor.cancel("native-before-ready", "manual-cancel");
          return child;
        },
      });
      expect(await run.wait()).toMatchObject({ reason: "manual-cancel" });
      expect(onInputSubmitted).toHaveBeenCalledTimes(refused ? 0 : 1);
    },
  );

  it.runIf(transport === "native" && !process.versions.bun).for([false, true])(
    "stops a command whose input is never ready (relay=%s)",
    async (relay, { onTestFinished }) => {
      if (relay) {
        process.env.OPENCLAW_SERVICE_MARKER = "openclaw";
      }
      const supervisor = createProcessSupervisor();
      onTestFinished(() => supervisor.shutdown());
      const marker = path.join(tempDirs.make("openclaw-input-never-ready-"), "started");
      const requested = Promise.withResolvers<void>();
      const starting = supervisor.spawn({
        mode: "child",
        runId: "input-never-ready",
        argv: ["/bin/sh", "-c", 'read -r line; : > "$0"', marker],
        exactEnv: true,
        input: () => {
          requested.resolve();
          return new Promise<string>(() => {});
        },
      });
      await requested.promise;
      supervisor.cancel("input-never-ready", "manual-cancel");
      const run = await starting;
      expect(await run.wait()).toMatchObject({ reason: "manual-cancel" });
      await expect(run.waitForExtinction?.()).resolves.toBeUndefined();
      expect(existsSync(marker)).toBe(false);
    },
  );

  it.runIf(transport === "native" && !process.versions.bun).for([
    { relay: false, partial: false },
    { relay: false, partial: true },
    { relay: true, partial: false },
    { relay: true, partial: true },
  ])(
    "settles a scheduled pipe write only after possible delivery (relay=$relay, partial=$partial)",
    async ({ relay, partial }, { signal, onTestFinished }) => {
      if (relay && process.platform !== "linux") {
        process.env.OPENCLAW_SERVICE_MARKER = "openclaw";
      }
      const marker = path.join(tempDirs.make("cli-input-"), "pid");
      const onInputSubmitted = vi.fn();
      const supervisor = createProcessSupervisor();
      onTestFinished(() => supervisor.shutdown());
      const starting = supervisor.spawn({
        mode: "child",
        argv: partial
          ? ["/bin/sh", "-c", "dd bs=1 count=1 2>/dev/null"]
          : [
              process.execPath,
              "-e",
              `const fs = require("node:fs");
               fs.closeSync(0);
               fs.writeFileSync(process.argv[1], String(process.pid));
               setTimeout(() => {}, 60_000);`,
              marker,
            ],
        exactEnv: relay ? undefined : true,
        env: { OPENCLAW_CHILD_OOM_SCORE_ADJ: "1" },
        input: "x".repeat(1024 * 1024),
        prepareInput: partial
          ? undefined
          : async () => {
              activePids.add(await waitForPidFile(marker, signal));
            },
        onInputSubmitted,
      });
      if (partial) {
        expect((await (await starting).wait()).stdout).toBe("x");
      } else {
        await expect(starting).rejects.toMatchObject({ code: "EPIPE" });
      }
      expect(onInputSubmitted).toHaveBeenCalledTimes(partial ? 1 : 0);
    },
  );

  it.runIf(process.platform === "linux" && transport === "native")(
    "protects the Gateway before a scheduled CLI can fork its first helper without a broker",
    async () => {
      const run = await createProcessSupervisor().spawn({
        mode: "child",
        argv: ["/bin/sh", "-c", 'echo "$PPID"; /bin/cat /proc/self/oom_score_adj & wait', "notice"],
        env: { OPENCLAW_CHILD_OOM_SCORE_ADJ: "1" },
        input: "",
        onInputSubmitted: vi.fn(),
      });
      const { stdout, exitCode } = await run.wait();
      const [owner, score] = stdout.trim().split("\n");
      expect(exitCode).toBe(0);
      expect(score).toBe("1000");
      expect(owner).not.toBe(String(process.pid));
    },
  );

  it.skipIf(process.platform !== "linux").each(["argv", "stdin"])(
    "keeps %s pending when the CLI is missing with OOM adjustment",
    async (input) => {
      const onInputSubmitted = vi.fn();
      const run = await createProcessSupervisor()
        .spawn({
          mode: "child",
          argv: [path.join(tempDirs.make("missing-cli-"), "missing")],
          env: { OPENCLAW_CHILD_OOM_SCORE_ADJ: "1" },
          input: input === "stdin" ? "prompt" : "",
          resolveArgs: () => (input === "argv" ? ["prompt"] : []),
          onInputSubmitted,
        })
        .then(
          (child) => child.wait(),
          (error: unknown) => error,
        );
      expect({ run, submitted: onInputSubmitted.mock.calls.length }).toMatchObject({
        run: { code: "ENOENT" },
        submitted: 0,
      });
    },
  );

  it.each(transport === "native" ? ["direct"] : ["direct", "service-managed"])(
    "preserves caller-selected argv0 through the %s path",
    async (mode) => {
      if (mode === "service-managed") {
        process.env.OPENCLAW_SERVICE_MARKER = "openclaw";
      }
      const executableAlias = "/synthetic/claude-shim";
      const run = await createProcessSupervisor().spawn({
        mode: "child",
        argv: [process.execPath, "-e", "process.stdout.write(process.argv0)"],
        argv0: executableAlias,
        exactEnv: mode === "service-managed" ? true : undefined,
      });
      await expect(run.wait()).resolves.toMatchObject({
        reason: "exit",
        exitCode: 0,
        exitSignal: null,
        stdout: executableAlias,
      });
      await run.waitForExtinction?.();
    },
  );

  it("preserves construction cleanup uncertainty while the real command self-cleans", async ({
    signal,
  }) => {
    process.env.OPENCLAW_SERVICE_MARKER = "openclaw";
    const cwd = tempDirs.make("openclaw-service-secret-construction-");
    const pidPath = path.join(cwd, "command.pid");
    const termPath = path.join(cwd, "command.term.pid");
    const command = `
      process.on("SIGTERM", () => {
        require("node:fs").writeFileSync(${JSON.stringify(termPath)}, String(process.pid));
        process.exit(0);
      });
      require("node:fs").writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
      setInterval(() => {}, 1000);
    `;
    const supervisor = createProcessSupervisor();
    const runId = "service-secret-construction";
    const cleanupScope = supervisor.acquireScopeCleanup(runId, { processTree: "required-all" });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pendingRun = supervisor.spawn({
      runId,
      scopeKey: runId,
      mode: "child",
      argv: [process.execPath, "-e", command],
      stdinMode: "pipe-closed",
      timeoutMs: 500,
      secretInput: secretInput(() => Buffer.alloc(8 * 1024 * 1024, 97)),
    });
    let commandPid: number | undefined;
    try {
      commandPid = await waitForPidFile(pidPath, signal, realDelay);
      activePids.add(commandPid);
      expect(isAlive(commandPid)).toBe(true);
      await vi.advanceTimersByTimeAsync(500);
      await vi.advanceTimersToNextTimerAsync();
      const run = await pendingRun;
      await expect(run.wait()).resolves.toMatchObject({
        reason: "overall-timeout",
        timedOut: true,
      });
      await expect(cleanupScope()).rejects.toThrow("cleanup identity lost");
      await expect(run.waitForExtinction?.()).rejects.toThrow("cleanup identity lost");
      await expect(supervisor.shutdown()).resolves.toBeUndefined();
      await waitForPidFile(termPath, signal, realDelay);
      const pid = commandPid;
      await waitFor(() => !isAlive(pid));
    } finally {
      vi.useRealTimers();
      supervisor.cancel(runId);
      killPidIfAlive(commandPid);
      await pendingRun.catch(() => {});
      await supervisor.shutdown().catch(() => {});
    }
  });
});

describeSpawnTransports(
  "service-managed child lifecycle",
  () => {
    it.each(["manual-cancel", "no-output-timeout"] as const)(
      "removes the group before returning %s",
      async (reason) => {
        process.env.OPENCLAW_SERVICE_MARKER = "openclaw";
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
        const supervisor = createProcessSupervisor();
        let output = "";
        try {
          const run = await supervisor.spawn({
            mode: "child",
            argv: ["/bin/sh", "-c", groupCommand],
            stdinMode: "pipe-closed",
            noOutputTimeoutMs: reason === "no-output-timeout" ? 100 : undefined,
            onStdout: (chunk) => (output += chunk),
          });
          await waitFor(() => /^\d+ \d+/u.test(output));
          const [rootPid, descendantPid] = parsePidPair(output, true);
          expect(isAlive(rootPid) && isAlive(descendantPid)).toBe(true);
          if (reason === "manual-cancel") {
            run.cancel();
          } else {
            await vi.advanceTimersByTimeAsync(100);
            await vi.advanceTimersToNextTimerAsync();
          }
          const exit = await run.wait();
          expect(exit.reason).toBe(reason);
          expect(parsePidPair(exit.stdout)).toEqual([rootPid, descendantPid]);
          await waitFor(() => !isAlive(rootPid) && !isAlive(descendantPid));
        } finally {
          vi.useRealTimers();
          await supervisor.shutdown();
        }
      },
    );

    it("drains backpressured output before closing after cancellation at root exit", async () => {
      const outputBytes = 256 * 1024;
      const adapter = await startNode(
        `process.stdout.write(Buffer.alloc(${outputBytes}, 120), () => process.exit(23));`,
        { ownProcessTree: true },
      );
      activePids.add(adapter.pid!);
      let receivedBytes = 0;
      const receive = (chunk: string) => (receivedBytes += Buffer.byteLength(chunk));
      const subscribe = () => adapter.onStdout(receive);
      const rootExit = createDeferred<Awaited<ReturnType<typeof adapter.wait>>>();
      adapter.onExit((code, signal) => {
        adapter.kill("SIGTERM");
        rootExit.resolve({ code, signal });
      });
      const releaseBlockedRoot = setTimeout(subscribe, 1_000);
      try {
        await expect(rootExit.promise).resolves.toEqual({ code: 23, signal: null });
        clearTimeout(releaseBlockedRoot);
        await Promise.race([adapter.waitForExtinction!(), realDelay(200)]);
        subscribe();
        await expect(adapter.wait()).resolves.toEqual({ code: 23, signal: null });
        await adapter.waitForExtinction!();
        expect(receivedBytes).toBe(outputBytes);
      } finally {
        clearTimeout(releaseBlockedRoot);
        subscribe();
        adapter.kill("SIGKILL");
        await adapter.waitForExtinction!();
        adapter.dispose();
      }
    });

    it.each(
      process.platform === "linux" ? ["process-group", "linux-subreaper"] : ["process-group"],
    )(
      "uses %s custody after KILL when an escaped descendant retains lineage",
      async (ownership) => {
        const descendantScript = `process.send("ready"); setInterval(() => {}, 1000);`;
        const rootScript = `
      const { spawn } = require("node:child_process");
      const child = spawn(process.execPath, ["-e", ${JSON.stringify(descendantScript)}], {
        detached: true,
        stdio: ["ignore", "ignore", "ignore", 3, "ipc"],
      });
      child.once("message", () => {
        process.stdout.write(process.pid + " " + child.pid + "\\n", () => {
          child.disconnect();
          process.exit(0);
        });
      });
    `;
        const relayExited = createDeferred();
        const spawnRelay = relayIntegration.spawnServiceChildRelay;
        const observeRelay = vi
          .spyOn(relayIntegration, "spawnServiceChildRelay")
          .mockImplementation((params) => {
            const relay = spawnRelay(params);
            relay.child.once("exit", () => relayExited.resolve());
            return relay;
          });
        const groupPlatform =
          ownership === "process-group" ? mockProcessPlatform("darwin") : undefined;
        let adapter: Awaited<ReturnType<typeof startChildAdapter>>;
        try {
          adapter = await startNode(rootScript, { ownProcessTree: true });
        } finally {
          observeRelay.mockRestore();
          groupPlatform?.mockRestore();
        }
        const output: string[] = [];
        adapter.onStdout((chunk) => output.push(chunk));
        await expect(adapter.wait()).resolves.toEqual({ code: 0, signal: null });
        const [, descendantPid] = parsePidPair(output.join(""), true);
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          const extinction = adapter.waitForExtinction!();
          const settled = vi.fn();
          void extinction.then(settled, settled);
          adapter.kill("SIGKILL");
          await relayExited.promise;
          if (ownership === "linux-subreaper") {
            await expect(extinction).resolves.toBeUndefined();
            expect(isAlive(descendantPid)).toBe(false);
            await expect(adapter.wait()).resolves.toEqual({ code: 0, signal: null });
            return;
          }
          expect(isAlive(descendantPid)).toBe(true);
          expect(settled).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(4_999);
          expect(settled).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          await expect(extinction).rejects.toThrow(
            "service child cleanup did not complete before its hard deadline",
          );
          await expect(adapter.wait()).resolves.toEqual({ code: 0, signal: null });
          expect(isAlive(descendantPid)).toBe(true);
        } finally {
          vi.useRealTimers();
          killPidIfAlive(descendantPid);
          try {
            await waitFor(() => !isAlive(descendantPid));
          } finally {
            adapter.dispose();
          }
        }
      },
    );

    it("flushes streamed and buffered UTF-8 without changing raw output", async () => {
      process.env.OPENCLAW_SERVICE_MARKER = "openclaw";
      let streamed = "";
      const raw: Buffer[] = [];
      const supervisor = createProcessSupervisor();
      const run = await supervisor.spawn({
        mode: "child",
        argv: [process.execPath, "-e", "process.stdout.write(Buffer.from([0x58, 0xe2, 0x82]))"],
        stdinMode: "pipe-closed",
        onStdout: (chunk) => (streamed += chunk),
        onStdoutRaw: (chunk) => raw.push(chunk),
      });
      try {
        await expect(run.wait()).resolves.toMatchObject({
          reason: "exit",
          exitCode: 0,
          exitSignal: null,
          stdout: "X�",
        });
        expect(streamed).toBe("X�");
        expect(Buffer.concat(raw)).toEqual(Buffer.from([0x58, 0xe2, 0x82]));
      } finally {
        await supervisor.shutdown();
      }
    });

    it("reports startup failure before secret-pipe failure without an unhandled rejection", async () => {
      process.env.OPENCLAW_SERVICE_MARKER = "openclaw";
      const onUnhandled = vi.fn();
      process.on("unhandledRejection", onUnhandled);
      try {
        await expect(
          startChildAdapter({
            argv: ["/definitely/not/a/real-command"],
            exactEnv: true,
            stdinMode: "pipe-closed",
            secretInput: secretInput(() => Buffer.alloc(8 * 1024 * 1024, 120)),
          }),
        ).rejects.toThrow("ENOENT");
        await realDelay(50);
        expect(onUnhandled).not.toHaveBeenCalled();
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });

    it.each(["service", "owned-worker"] as const)(
      "keeps reopenable secret input distinct from stdin and lifecycle channels (%s)",
      async (mode) => {
        if (mode === "service") {
          process.env.OPENCLAW_SERVICE_MARKER = "openclaw";
        }
        const adapter = await startNode(
          `const fs = require("node:fs");
         const secret = fs.readFileSync(${JSON.stringify(process.platform === "linux" ? "/proc/self/fd/3" : "/dev/fd/3")}, "utf8").trimEnd();
         const input = fs.readFileSync(0, "utf8");
         process.stdout.write(secret.length + ":" + input);`,
          {
            ownedWorker: mode === "owned-worker" ? true : undefined,
            stdinMode: "pipe-open",
            secretInput: secretInput(() => Buffer.from("synthetic-secret\n", "utf8")),
          },
        );
        const output: string[] = [];
        adapter.onStdout((chunk) => output.push(chunk));
        adapter.closeStartGate?.();
        adapter.stdin?.write("ordinary-input\n");
        adapter.stdin?.end();
        await expect(adapter.wait()).resolves.toEqual({ code: 0, signal: null });
        expect(output.join("")).toBe("16:ordinary-input\n");
      },
    );

    it("fails closed when the service host exits", async () => {
      const tempDir = tempDirs.make("openclaw-service-child-host-");
      const source = `
        process.env.OPENCLAW_SERVICE_MARKER = "openclaw";
        ${await serviceChildHostTransportPrelude(tempDir)}
        const { createChildAdapter } = await import(${JSON.stringify(new URL("./child.ts", import.meta.url).href)});
        const { adapter, ready } = await withTransport(() => createChildAdapter({
          argv: ["/bin/sh", "-c", ${JSON.stringify(groupCommand)}],
          stdinMode: "pipe-closed",
        }));
        await ready;
        let output = "";
        adapter.onStdout((chunk) => { output += chunk; });
        while (!/^\\d+ \\d+/u.test(output)) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        process.stdout.write("PROBE " + output.trim() + "\\n", () => process.exit(0));
      `;
      const { stdout } = await runExec(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", source],
        {},
      );
      const [rootPid, descendantPid] = parsePidPair(stdout, true);
      await waitFor(() => !isAlive(rootPid) && !isAlive(descendantPid));
    });
  },
  managedTransports,
);
