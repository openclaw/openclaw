import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { tempWorkspace } from "openclaw/plugin-sdk/temp-path";
import { beforeAll, describe, expect, it, onTestFinished } from "vitest";
import mxc from "../../extensions/mxc/index.js";
import { parsePermissiveBooleanToken } from "../../scripts/lib/arg-utils.mts";
import { requireSandboxBackendFactory } from "../../src/agents/sandbox/backend.js";
import { resolveSandboxConfigForAgent } from "../../src/agents/sandbox/config.js";
import { GRACEFUL_CANCEL_TIMEOUT_MS } from "../../src/process/supervisor/cancellation-policy.js";
import { createProcessSupervisor } from "../../src/process/supervisor/supervisor.js";
import type { ManagedRunStdin, RunExit } from "../../src/process/supervisor/types.js";
import { isPidAlive, isPidDefinitelyDead } from "../../src/shared/pid-alive.js";

async function sendReply(stdin: ManagedRunStdin): Promise<string> {
  const reply = randomBytes(16).toString("hex");
  await new Promise<void>((resolve, reject) => {
    stdin.write(`${reply}\n`, (error) => (error ? reject(error) : resolve()));
  });
  return reply;
}

const liveMxc = parsePermissiveBooleanToken(process.env.OPENCLAW_E2E_MXC) === true;

describe.runIf(liveMxc)("Windows MXC duplex transport", () => {
  let compiledHelper: Buffer;
  beforeAll(async () => {
    expect(process.platform).toBe("win32");
    expect(["arm64", "x64"]).toContain(process.arch);
    await using build = await tempWorkspace({ rootDir: tmpdir(), prefix: "mxc-duplex-build-" });
    const executable = path.join(build.dir, "duplex helper.exe");
    const fixture = fileURLToPath(new URL("../fixtures/mxc-duplex.rs", import.meta.url));
    const target = process.arch === "arm64" ? "aarch64" : "x86_64";
    await promisify(execFile)("rustc", [
      fixture,
      "--target",
      `${target}-pc-windows-msvc`,
      "-o",
      executable,
    ]);
    compiledHelper = readFileSync(executable);
  }, 60_000);

  it.each(["complete", "disconnect", "cancel"] as const)(
    "%s while the headless guest is waiting for a reply",
    async (outcome) => {
      await using workspace = await tempWorkspace({ rootDir: tmpdir(), prefix: "mxc-duplex-" });
      const helper = path.join(workspace.dir, "duplex helper.exe");
      writeFileSync(helper, compiledHelper, { flag: "wx" });

      mxc.register(
        createTestPluginApi({
          id: "mxc",
          pluginConfig: { containment: "processcontainer", network: "none", timeoutSeconds: 30 },
          registerRuntimeLifecycle: (lifecycle) =>
            onTestFinished(() => lifecycle.cleanup?.({ reason: "disable" })),
        }),
      );
      const scopeKey = `mxc-duplex-${outcome}`;
      const cfg = resolveSandboxConfigForAgent({
        agents: { defaults: { sandbox: { backend: "mxc", workspaceAccess: "none" } } },
      });
      const backend = await requireSandboxBackendFactory("mxc")({
        cfg,
        scopeKey,
        sessionKey: scopeKey,
        workspaceDir: workspace.dir,
        agentWorkspaceDir: workspace.dir,
      });
      const spec = await backend.buildExecSpec({
        argv: outcome === "cancel" ? [helper, "--hold-on-disconnect"] : [helper],
        command: helper,
        workdir: workspace.dir,
        env: {},
        usePty: false,
        stdin: true,
      });
      const supervisor = createProcessSupervisor();
      const finishScope = supervisor.acquireScopeCleanup(scopeKey, { processTree: "required-all" });
      let exit: RunExit | undefined;
      let guestPid: number;
      const token = spec.finalizeToken as {
        payloadFile: string;
        payloadDir: string;
        sandboxTempDir: string;
      };
      try {
        expect(spec.stdinMode).toBe("pipe-open");
        expect(existsSync(token.payloadDir)).toBe(true);
        expect(existsSync(token.sandboxTempDir)).toBe(true);
        const guestTimeoutMs = (
          JSON.parse(readFileSync(token.payloadFile, "utf8")) as {
            config: { process: { timeout: number } };
          }
        ).config.process.timeout;
        let stdout = "";
        const timeoutMs = 30_000;
        const launchStarted = performance.now();
        const run = await supervisor.spawn({
          mode: "child",
          scopeKey,
          argv: spec.argv,
          cwd: spec.cwd,
          env: spec.env,
          exactEnv: true,
          stdinMode: spec.stdinMode,
          timeoutMs,
          maxCapturedOutputChars: 2048,
          onStdout: (chunk) => {
            stdout += chunk.slice(0, 256 - stdout.length);
          },
        });
        const stdin = run.stdin;
        expect.assert(stdin);
        const pendingOutput = async () => {
          if (run.activity.resultSettled) {
            const ended = await run.wait();
            return `unexpected exit ${ended.exitCode}: ${ended.stderr}`;
          }
          return stdout;
        };
        const request = /^request 1 ([1-9]\d{0,9})\n$/;
        await expect.poll(pendingOutput, { timeout: 15_000 }).toMatch(request);
        guestPid = Number(request.exec(stdout)?.[1]);
        expect(isPidAlive(guestPid)).toBe(true);
        const first = await sendReply(stdin);
        let transcript = `request 1 ${guestPid}\nrequest 2 ${first}\n`;
        await expect.poll(pendingOutput, { timeout: 10_000 }).toBe(transcript);

        if (outcome === "complete") {
          transcript += `complete ${await sendReply(stdin)}\n`;
        } else if (outcome === "disconnect") {
          stdin.end();
        } else {
          const cancelBudget = GRACEFUL_CANCEL_TIMEOUT_MS + 3_000;
          expect(isPidAlive(guestPid)).toBe(true);
          const cancelledAt = performance.now();
          expect(cancelledAt - launchStarted + cancelBudget).toBeLessThan(
            Math.min(timeoutMs, guestTimeoutMs),
          );
          run.cancel("manual-cancel");
          await expect
            .poll(() => isPidDefinitelyDead(guestPid), { timeout: cancelBudget })
            .toBe(true);
          expect(performance.now() - cancelledAt).toBeLessThan(cancelBudget);
        }
        exit = await run.wait();
        expect(exit.stdout, exit.stderr).toBe(transcript);
        expect(exit.timedOut).toBe(false);
        if (outcome === "cancel") {
          expect(exit.reason).toBe("manual-cancel");
        } else {
          expect(exit.reason).toBe("exit");
          expect(exit.exitCode, exit.stderr).toBe(outcome === "complete" ? 0 : 1);
        }
        if (outcome === "disconnect") {
          expect(exit.stderr).toContain("input closed before reply");
        }
        await run.waitForExtinction?.();
      } finally {
        try {
          await finishScope();
        } finally {
          await backend.finalizeExec?.({
            status: exit?.reason === "exit" && exit.exitCode === 0 ? "completed" : "failed",
            exitCode: exit?.exitCode ?? null,
            timedOut: exit?.timedOut ?? false,
            token: spec.finalizeToken,
          });
        }
      }
      expect(isPidDefinitelyDead(guestPid)).toBe(true);
      expect(existsSync(token.payloadDir)).toBe(false);
      expect(existsSync(token.sandboxTempDir)).toBe(false);
    },
    60_000,
  );
});
