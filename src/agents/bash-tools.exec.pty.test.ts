import { readFile } from "node:fs/promises";
import os from "node:os";
import { afterEach, expect, test, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { deleteSession, markBackgrounded } from "./bash-process-registry.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { runExecFixture } from "./bash-tools.exec-fixture.test-support.js";
import type { runExecProcess } from "./bash-tools.exec-runtime.js";
import { createProcessTool } from "./bash-tools.process.js";
import { coerceEnv } from "./bash-tools.shared.js";

afterEach(resetProcessRegistryForTests);
afterEach(() => vi.restoreAllMocks());

test.skipIf(process.platform !== "linux").each([false, true])(
  "kills a memory-hog descendant and preserves the background diagnostic (PTY=%s)",
  async (usePty) => {
    vi.spyOn(os, "totalmem").mockReturnValue(512 * 1024 ** 2);
    vi.spyOn(process, "constrainedMemory").mockReturnValue(0);
    vi.spyOn(process.memoryUsage, "rss").mockReturnValue(64 * 1024 ** 2);
    const hog = `console.log('hog-started'); globalThis.held = Buffer.alloc(384 * 1024 * 1024, 1); setInterval(() => {}, 1000);`;
    const root = `console.log('terminal=' + Boolean(process.stdout.isTTY)); require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(hog)}], {stdio: 'inherit'});`;
    const { run, processTool, sessionId } = await startPtySession(root, { usePty, timeoutSec: 8 });
    try {
      const outcome = await run.promise;
      expect(outcome).toMatchObject({
        status: "failed",
        exitReason: "memory-limit",
        timedOut: false,
        reason: expect.stringContaining("shared host exec memory budget was exceeded"),
      });
      expect(outcome.aggregated).toContain("hog-started");
      expect(outcome.aggregated).toContain(`terminal=${usePty}`);
      const result = await processTool.execute("memory-poll", { action: "poll", sessionId });
      expect(result.details).toMatchObject({ status: "failed", exitReason: "memory-limit" });
      expect(JSON.stringify(result.content)).toContain(
        "shared host exec memory budget was exceeded",
      );
      expect(JSON.stringify(result.content)).toContain("Reduce concurrent work or input size");
      expect(JSON.stringify(result.content)).toContain("commands are never automatically replayed");
    } finally {
      await stopProcess(run);
    }
  },
);

function currentNodeEvalCommand(source: string): string {
  const [node, script] = [process.execPath, source].map(
    (value) => `'${value.replaceAll("'", process.platform === "win32" ? "''" : "'\\''")}'`,
  );
  return process.platform === "win32" ? `& ${node} -e ${script}` : `${node} -e ${script}`;
}

function startProcess(
  options: Partial<Parameters<typeof runExecProcess>[0]> & { command: string },
) {
  return runExecFixture({
    workdir: process.cwd(),
    env: coerceEnv(process.env),
    usePty: true,
    maxOutput: 20_000,
    pendingMaxOutput: 20_000,
    timeoutSec: 5,
    ...options,
  });
}

async function startPtySession(
  source: string,
  options: Partial<Parameters<typeof runExecProcess>[0]> = {},
) {
  const processTool = createProcessTool();
  const run = await startProcess({ command: currentNodeEvalCommand(source), ...options });
  markBackgrounded(run.session);
  return { processTool, sessionId: run.session.id, run };
}

async function stopProcess(run: Awaited<ReturnType<typeof runExecProcess>>) {
  if (!run.session.exited) {
    run.kill();
  }
  await run.promise;
}

test.each([
  { acceleration: undefined, expected: "snapshots=" },
  { acceleration: true, expected: "snapshots=" },
  { acceleration: false, expected: "snapshots=off" },
])(
  "tells commands about disabled worktree acceleration ($acceleration)",
  async ({ acceleration, expected }) => {
    setRuntimeConfigSnapshot({ worktreeAcceleration: acceleration });
    try {
      const { run } = await startPtySession(
        "console.log('snapshots=' + (process.env.OPENCLAW_WORKTREE_ACCELERATION || ''))",
        { usePty: false },
      );
      expect((await run.promise).aggregated.trim()).toBe(expected);
    } finally {
      clearRuntimeConfigSnapshot();
    }
  },
);

test("exec supports pty output, OPENCLAW_SHELL, send-keys, and submit", async () => {
  const { processTool, sessionId, run } = await startPtySession(
    [
      "process.stdout.write(`ok:${process.env.OPENCLAW_SHELL || ''}`);",
      "const dataEvent=String.fromCharCode(100,97,116,97);",
      "const submitted=String.fromCharCode(115,117,98,109,105,116,116,101,100);",
      "let submissions=0;",
      "process.stdin.on(dataEvent,d=>{",
      "process.stdout.write(d);",
      "for(const byte of d){if(byte===10||byte===13)submissions++;}",
      "if(submissions>=2){process.stdout.write(submitted);process.exit(0);}",
      "});",
    ].join(""),
  );

  await processTool.execute("toolcall", {
    action: "send-keys",
    sessionId,
    keys: ["h", "i", "Enter"],
  });

  await processTool.execute("toolcall", { action: "submit", sessionId });

  await run.promise;
  const poll = await processTool.execute("toolcall", { action: "poll", sessionId });
  const details = poll.details as { status?: string; aggregated?: string };
  expect(details.status).toBe("completed");
  for (const text of ["submitted", "ok", "exec"]) {
    expect(details.aggregated ?? "").toContain(text);
  }
});

test.skipIf(process.platform === "win32").each([
  { term: "xterm-256color", mode: "", cursorBytes: "1b5b411b5b481b5b46" },
  { term: "screen-256color", mode: "\x1b[?1h", cursorBytes: "1b4f411b5b317e1b5b347e" },
  { term: "tmux-256color", mode: "\x1b[?1h", cursorBytes: "1b4f411b5b317e1b5b347e" },
])(
  "process send-keys delivers Unicode, raw hex, cursor keys, and control bytes through a $term PTY",
  async ({ term, mode, cursorBytes }) => {
    const { processTool, sessionId, run } = await startPtySession(
      `
        process.stdin.setRawMode(true);
        const received = [];
        process.stdin.on("data", chunk => {
          received.push(chunk);
          if (chunk.includes(13)) {
            console.log("RECEIVED=" + Buffer.concat(received).toString("hex"));
            process.exit(0);
          }
        });
        console.log(${JSON.stringify(mode)} + "READY");
      `,
      { env: { ...coerceEnv(process.env), TERM: term } },
    );
    try {
      await expect.poll(() => run.session.aggregated, { timeout: 5_000 }).toContain("READY");
      const result = await processTool.execute("send-mixed-bytes", {
        action: "send-keys",
        sessionId,
        literal: "你好😀",
        hex: ["c3", "a9", "00", "ff"],
        keys: ["Up", "Home", "End", "C-c", "Enter"],
      });
      const outcome = await run.promise;
      expect(outcome).toMatchObject({ status: "completed", exitCode: 0 });
      const expectedHex = `e4bda0e5a5bdf09f9880c3a900ff${cursorBytes}030d`;
      expect(outcome.aggregated).toContain(`RECEIVED=${expectedHex}`);
      expect(result.content).toContainEqual({
        type: "text",
        text: `Sent ${expectedHex.length / 2} bytes to session ${sessionId}.`,
      });
    } finally {
      await stopProcess(run);
    }
  },
);

test("PTY cursor queries and key modes survive output chunk boundaries", async () => {
  const script = `
    process.stdin.setRawMode(true);
    process.stdin.resume();
    let phase = 'whole';
    const received = { whole: '', split: '' };
    process.stdin.on('data', data => {
      if (phase === 'arrow') {
        console.log('ARROW=' + data.toString('hex'));
        phase = 'reset';
        process.stdout.write('\\x1bcRESET_READY\\n');
        return;
      }
      if (phase === 'reset') {
        console.log('RESET=' + data.toString('hex'));
        process.exit(0);
      }
      received[phase] += data.toString('hex');
    });
    process.stdout.write('\\x1b[?1l\\x1b[6n');
    setTimeout(() => {
      console.log('WHOLE=' + received.whole);
      phase = 'split';
      process.stdout.write('\\x1b[');
      setTimeout(() => process.stdout.write('6n'), 100);
      setTimeout(() => {
        console.log('SPLIT=' + received.split);
        phase = 'arrow';
        process.stdout.write('\\x1b[?1');
        setTimeout(() => process.stdout.write('hARROW_READY\\n'), 100);
      }, 300);
    }, 300);
    setTimeout(() => process.exit(3), 5000);
  `;
  const warnings: string[] = [];
  const { run, processTool, sessionId } = await startPtySession(script, {
    env: { PATH: process.env.PATH ?? "", TERM: "xterm-256color" },
    warnings,
    timeoutSec: 8,
  });
  try {
    await expect.poll(() => run.session.aggregated, { timeout: 5_000 }).toContain("ARROW_READY");
    await processTool.execute("arrow", {
      action: "send-keys",
      sessionId,
      keys: ["Up"],
    });
    await expect.poll(() => run.session.aggregated, { timeout: 5_000 }).toContain("RESET_READY");
    await processTool.execute("after-reset", { action: "send-keys", sessionId, keys: ["Home"] });
    const outcome = await run.promise;
    expect(warnings).toEqual([]);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.aggregated).toContain("WHOLE=1b5b313b3152");
    expect(outcome.aggregated).toContain("SPLIT=1b5b313b3152");
    expect(outcome.aggregated).toContain("ARROW=1b4f41");
    expect(outcome.aggregated).toContain("RESET=1b5b48");
  } finally {
    await stopProcess(run);
    deleteSession(run.session.id);
  }
});

test.runIf(process.platform === "linux")(
  "preserves sandbox transport policy while host children and PTYs keep their OOM bias",
  async ({ skip }) => {
    const inheritedScore = (await readFile("/proc/self/oom_score_adj", "utf8")).trim();
    if (inheritedScore === "1000") {
      skip();
      return;
    }
    const script =
      'process.stdout.write([require("node:fs").readFileSync("/proc/self/oom_score_adj","utf8").trim(),process.env.ENV??"",process.stdout.isTTY?"tty":"pipe"].join("|"))';
    const command = currentNodeEvalCommand(script);
    const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", ENV: "backend-policy" };
    for (const target of ["child", "pty", "sandbox"] as const) {
      const warnings: string[] = [];
      const run = await startProcess({
        command,
        execCommand: command,
        env,
        usePty: target === "pty",
        sandbox:
          target === "sandbox"
            ? {
                containerName: "backend-launcher",
                workspaceDir: process.cwd(),
                containerWorkdir: process.cwd(),
                buildExecSpec: async () => ({
                  argv: [process.execPath, "-e", script],
                  env,
                  stdinMode: "pipe-closed",
                }),
              }
            : undefined,
        warnings,
        maxOutput: 1000,
        pendingMaxOutput: 1000,
      });
      expect(await run.promise).toMatchObject({
        status: "completed",
        exitCode: 0,
        aggregated:
          target === "sandbox"
            ? `${inheritedScore}|backend-policy|pipe`
            : `1000||${target === "pty" ? "tty" : "pipe"}`,
      });
      expect(warnings).toEqual([]);
    }
  },
);
