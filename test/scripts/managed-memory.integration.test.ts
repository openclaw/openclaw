import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import {
  hasUnjoinedWork,
  runManagedCommand,
  signalExitCode,
} from "../../scripts/lib/managed-child-process.mts";
import { hasSemanticTestBackend } from "./native-boundary-fixture.js";

const nativeEnv = {
  ...process.env,
  ...(process.env.OPENCLAW_TEST_SYSTEMD_RUNTIME_DIR
    ? {
        XDG_RUNTIME_DIR: process.env.OPENCLAW_TEST_SYSTEMD_RUNTIME_DIR,
        DBUS_SESSION_BUS_ADDRESS: undefined,
      }
    : {}),
};
const available = process.platform === "linux" && hasSemanticTestBackend(nativeEnv);

it.runIf(available).for([false, true])(
  "keeps measurement IPC inside the fresh scope and joins it (cancel: %s)",
  { timeout: 20_000 },
  async (cancel, { signal }) => {
    const abort = new AbortController();
    const leaf = [
      "const {requireDedicatedHeapBoundary}=await import(" +
        JSON.stringify(
          new URL("../../scripts/perf/team-shape-heap-containment.ts", import.meta.url).href,
        ) +
        ");",
      "requireDedicatedHeapBoundary();",
      "process.on('message',m=>{if(m==='start')process.send('started');if(m==='stop'){process.disconnect();}});",
    ].join("\n");
    const driver = [
      "const {spawn}=await import('node:child_process');",
      "const {measurementMemoryScope}=await import(" +
        JSON.stringify(
          new URL("../../scripts/perf/team-shape-heap-containment.ts", import.meta.url).href,
        ) +
        ");",
      "const env={...process.env,OPENCLAW_MANAGED_MEMORY_SCOPE:measurementMemoryScope()};",
      "const child=spawn(process.execPath,['--input-type=module','-e'," +
        JSON.stringify(leaf) +
        "],{env,stdio:['ignore','inherit','inherit','ipc']});",
      "child.on('message',m=>{if(m!=='started')process.exitCode=3;console.log('ipc-contained');" +
        (cancel ? "" : "child.send('stop');") +
        "});",
      "child.on('exit',code=>{process.exitCode=code??1;});child.send('start');",
    ].join("\n");
    let unit = "";
    let output = "";
    const result = runManagedCommand({
      env: nativeEnv,
      bin: process.execPath,
      args: ["--input-type=module", "-e", driver],
      memoryLimitBytes: 256 * 1024 ** 2,
      timeoutMs: 10_000,
      signal: AbortSignal.any([signal, abort.signal]),
      onMemoryScope(value) {
        unit = value;
      },
      stdio: ["ignore", "pipe", "pipe"],
      onReady(child) {
        child.stdout!.on("data", (chunk) => {
          output += String(chunk);
          if (cancel && output.includes("ipc-contained")) {
            abort.abort();
          }
        });
      },
    });
    if (cancel) {
      await expect(result).rejects.toMatchObject({ code: "ABORT_ERR" });
    } else {
      expect(await result).toBe(0);
    }
    expect(output).toContain("ipc-contained");
    const state = spawnSync("systemctl", ["--user", "show", "--property=LoadState", unit], {
      encoding: "utf8",
      env: nativeEnv,
      timeout: 5_000,
    });
    expect(state.stdout).toContain("LoadState=not-found");
  },
);

it.runIf(available)(
  "refuses a nested standalone measurement's enclosing scope without allocating",
  { timeout: 20_000 },
  async ({ signal }) => {
    const measurement = [
      "const {measurementMemoryScope}=await import(" +
        JSON.stringify(
          new URL("../../scripts/perf/team-shape-heap-containment.ts", import.meta.url).href,
        ) +
        ");",
      "if(measurementMemoryScope()!==undefined)process.exitCode=3;else console.log('enclosing-scope-refused');",
    ].join("\n");
    const wrapper = [
      "const {spawn}=await import('node:child_process');",
      "spawn(process.execPath,['--input-type=module','-e'," +
        JSON.stringify(measurement) +
        "],{stdio:'inherit'}).once('exit',code=>{process.exitCode=code??1});",
    ].join("\n");
    let output = "";
    expect(
      await runManagedCommand({
        env: nativeEnv,
        bin: process.execPath,
        args: ["--input-type=module", "-e", wrapper],
        memoryLimitBytes: 256 * 1024 ** 2,
        timeoutMs: 10_000,
        signal,
        stdio: ["ignore", "pipe", "pipe"],
        onReady(child) {
          child.stdout!.on("data", (chunk) => {
            output += String(chunk);
          });
        },
      }),
    ).toBe(0);
    expect(output).toContain("enclosing-scope-refused");
  },
);

it.runIf(available)(
  "contains aggregate native allocations and joins the whole cgroup after OOM",
  async ({ signal }) => {
    let memoryScope = "";
    // Keep the buffers reachable until the kernel ends the workload.
    const allocate =
      "const a=globalThis.allocations=[];for(let i=0;i<16;i++)a.push(Buffer.alloc(8*1024**2,1));setInterval(()=>{},1000)";
    const code = await runManagedCommand({
      env: nativeEnv,
      bin: process.execPath,
      args: [
        "-e",
        [
          "const {spawn}=require('node:child_process');",
          "for(let i=0;i<2;i++)spawn(process.execPath,['-e'," +
            JSON.stringify(allocate) +
            "],{stdio:'inherit'});",
          "setInterval(()=>{},1000);",
        ].join("\n"),
      ],
      memoryLimitBytes: 256 * 1024 ** 2,
      onMemoryScope(unit) {
        memoryScope = unit;
      },
      timeoutMs: 15_000,
      requireProcessTreeExit: true,
      signal,
    });
    // systemd can deliver SIGTERM after an OOM before the kernel's group SIGKILL.
    // A nonbinding limit still times out; cancellation also rejects above.
    expect([signalExitCode("SIGKILL"), signalExitCode("SIGTERM")]).toContain(code);
    const state = spawnSync("systemctl", ["--user", "show", "--property=LoadState", memoryScope], {
      encoding: "utf8",
      env: nativeEnv,
      timeout: 5_000,
    });
    expect(state.stdout).toContain("LoadState=not-found");
  },
  25_000,
);

it.runIf(available).for([false, true])(
  "returns the workload result through a verified bounded launcher (shell: %s)",
  { timeout: 20_000 },
  async (shell, { signal }) => {
    let output = "";
    const code = await runManagedCommand({
      env: nativeEnv,
      bin: shell ? "printf 'bounded\\n'; exit 7" : process.execPath,
      args: shell ? [] : ["-e", "process.stdin.pipe(process.stdout);process.exitCode=7;"],
      shell,
      memoryLimitBytes: 256 * 1024 ** 2,
      timeoutMs: 10_000,
      requireProcessTreeExit: true,
      signal,
      stdio: shell ? ["ignore", "pipe", "pipe"] : "pipe",
      onReady(child) {
        child.stdout!.on("data", (chunk) => {
          output += String(chunk);
        });
        child.stdin?.end("bounded\n");
      },
    });
    expect(code).toBe(7);
    expect(output).toBe("bounded\n");
  },
);

it.runIf(available).for(["SIGPIPE", "SIGUSR1"] as const)(
  "preserves native %s exit status through Node's special signal disposition",
  { timeout: 15_000 },
  async (signal, { signal: abortSignal }) => {
    let exitSignal: NodeJS.Signals | null | undefined;
    const code = await runManagedCommand({
      env: nativeEnv,
      bin: "/bin/sh",
      args: ["-c", `kill -${signal.slice(3)} $$`],
      memoryLimitBytes: 256 * 1024 ** 2,
      timeoutMs: 10_000,
      signal: abortSignal,
      stdio: "ignore",
      onReady(child) {
        child.once("exit", (_code, received) => {
          exitSignal = received;
        });
      },
    });
    expect(code).toBe(signalExitCode(signal));
    expect(exitSignal).toBe(signal);
  },
);

it.runIf(available)(
  "keeps one cancellation signal and the caller's longer cleanup grace",
  async ({ signal }) => {
    const abort = new AbortController();
    let output = "";
    const result = runManagedCommand({
      env: nativeEnv,
      bin: process.execPath,
      args: [
        "-e",
        [
          "let signals=0;process.on('SIGTERM',()=>{",
          "if(++signals>1)process.exit(9);process.stdout.write('term\\n');",
          // This must exceed the removed launcher's independent five-second timer.
          "setTimeout(()=>process.stdout.write('drained\\n',()=>process.exit(0)),5500)});",
          "setInterval(()=>{},1000);console.log('ready');",
        ].join("\n"),
      ],
      memoryLimitBytes: 256 * 1024 ** 2,
      timeoutMs: 15_000,
      abortKillGraceMs: 7_000,
      signal: AbortSignal.any([signal, abort.signal]),
      stdio: ["ignore", "pipe", "pipe"],
      onReady(child) {
        child.stdout!.on("data", (chunk) => {
          output += String(chunk);
          if (output.includes("ready\n")) {
            abort.abort();
          }
        });
      },
    });
    await expect(result).rejects.toMatchObject({ code: "ABORT_ERR" });
    expect(output).toBe("ready\nterm\ndrained\n");
  },
  20_000,
);

it.runIf(available)(
  "joins a detached pipe holder with default cleanup options and no deadline",
  async ({ signal }) => {
    let memoryScope = "";
    let failure: unknown;
    let status: number | undefined;
    try {
      status = await runManagedCommand({
        env: nativeEnv,
        bin: process.execPath,
        args: [
          "-e",
          [
            "const leaf=\"process.on('SIGTERM',()=>{});setInterval(()=>{},1000);process.send('ready');process.disconnect()\";",
            "const child=require('node:child_process').spawn(process.execPath,['-e',leaf],{detached:true,stdio:['ignore','inherit','inherit','ipc']});",
            "child.once('message',()=>process.exit(0));",
          ].join("\n"),
        ],
        memoryLimitBytes: 256 * 1024 ** 2,
        onMemoryScope(unit) {
          memoryScope = unit;
        },
        signal,
      });
    } catch (error) {
      failure = error;
    }
    expect(failure !== undefined || (status !== undefined && status !== 0)).toBe(true);
    expect(hasUnjoinedWork(failure)).toBe(false);
    const state = spawnSync("systemctl", ["--user", "show", "--property=LoadState", memoryScope], {
      encoding: "utf8",
      env: nativeEnv,
      timeout: 5_000,
    });
    expect(state.stdout).toContain("LoadState=not-found");
  },
  30_000,
);

it.runIf(available)(
  "preserves a workload signal exit so surviving descendants drain gracefully",
  async ({ signal }) => {
    let output = "";
    let exitSignal: NodeJS.Signals | null | undefined;
    const leaf =
      "process.on('SIGTERM',()=>process.stdout.write('drained\\n',()=>process.exit(0)));setInterval(()=>{},1000);process.send('ready');process.disconnect()";
    const code = await runManagedCommand({
      env: nativeEnv,
      bin: process.execPath,
      args: [
        "-e",
        [
          "const child=require('node:child_process').spawn(process.execPath,['-e'," +
            JSON.stringify(leaf) +
            "],{stdio:['ignore','inherit','inherit','ipc']});",
          "child.once('message',()=>process.kill(process.pid,'SIGTERM'));",
        ].join("\n"),
      ],
      memoryLimitBytes: 256 * 1024 ** 2,
      timeoutMs: 10_000,
      requireProcessTreeExit: true,
      signal,
      stdio: ["ignore", "pipe", "pipe"],
      onReady(child) {
        child.stdout!.on("data", (chunk) => {
          output += String(chunk);
        });
        child.once("exit", (_code, received) => {
          exitSignal = received;
        });
      },
    });
    expect(code).toBe(143);
    expect(exitSignal).toBe("SIGTERM");
    expect(output).toBe("drained\n");
  },
  20_000,
);
