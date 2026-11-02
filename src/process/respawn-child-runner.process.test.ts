import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { expect, it } from "vitest";

it.runIf(process.platform !== "win32").each([
  { owner: "entry", signal: true },
  { owner: "entry", signal: false },
  { owner: "launcher", signal: true },
  { owner: "launcher", signal: false },
])(
  "preserves real $owner child-only signal versus numeric completion (signal=$signal)",
  ({ owner, signal }) => {
    const child = signal
      ? "process.stdout.write('settled-output', () => process.kill(process.pid, 'SIGKILL'));"
      : "process.stdout.write('settled-output'); process.exitCode = 143;";
    const source =
      owner === "entry"
        ? "import {spawn} from 'node:child_process';" +
          "import {attachChildProcessBridge} from " +
          JSON.stringify(new URL("./child-process-bridge.ts", import.meta.url).href) +
          ";" +
          "import {runRespawnChildWithSignalBridge} from " +
          JSON.stringify(new URL("./respawn-child-runner.ts", import.meta.url).href) +
          ";" +
          "process.exitCode = await runRespawnChildWithSignalBridge({command:process.execPath,args:['-e'," +
          JSON.stringify(child) +
          "],env:{},runtime:{spawn,attachChildProcessBridge},onError:console.error});"
        : "import {runRespawnedChild} from " +
          JSON.stringify(new URL("../../node-runtime-recovery.mjs", import.meta.url).href) +
          ";" +
          "await runRespawnedChild(process.execPath,['-e'," +
          JSON.stringify(child) +
          "],{});";
    const result = spawnSync(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", source],
      {
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.stdout).toBe("settled-output");
    expect({ code: result.status, signal: result.signal }, result.stderr).toEqual(
      signal ? { code: null, signal: "SIGKILL" } : { code: 143, signal: null },
    );
  },
);

it.runIf(process.platform !== "win32").each([
  { owner: "entry", command: "update", closed: [143, null] },
  { owner: "launcher", command: "--update", closed: [143, null] },
  { owner: "entry", command: "status", closed: [null, "SIGKILL"] },
  { owner: "launcher", command: "status", closed: [null, "SIGKILL"] },
] as const)(
  "$owner launcher lets only update ($command) outlast the generic signal escalation",
  { timeout: 20_000 },
  async ({ owner, command, closed }) => {
    // Like the update signal handler, the child needs longer than the generic 2s backstop.
    const child =
      "process.on('SIGTERM', () => setTimeout(() => process.exit(143), 2_500));" +
      "process.stdout.write('ready'); setInterval(() => {}, 1000);";
    const moduleUrl = (file: string) => JSON.stringify(new URL(file, import.meta.url).href);
    const argv = `process.argv = ${JSON.stringify(["node", "openclaw", "--profile", "e2e", command])};`;
    const args = `['-e', ${JSON.stringify(child)}]`;
    const source =
      owner === "entry"
        ? `import {spawn} from 'node:child_process';
          import {attachChildProcessBridge} from ${moduleUrl("./child-process-bridge.ts")};
          import {runRespawnChildWithSignalBridge} from ${moduleUrl("./respawn-child-runner.ts")};
          ${argv}
          process.exitCode = await runRespawnChildWithSignalBridge({command:process.execPath,args:${args},env:{},runtime:{spawn,attachChildProcessBridge},onError:console.error});`
        : `import {runRespawnedChild} from ${moduleUrl("../../node-runtime-recovery.mjs")};
          ${argv}
          await runRespawnedChild(process.execPath,${args},{});`;
    const launcher = spawn(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", source],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const exited = once(launcher, "close");
    try {
      await once(launcher.stdout, "data");
      launcher.kill("SIGTERM");
      expect(await exited).toEqual(closed);
    } finally {
      if (launcher.exitCode === null && launcher.signalCode === null) {
        launcher.kill("SIGKILL");
      }
      await exited;
    }
  },
);
