import { randomUUID } from "node:crypto";
import path from "node:path";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { OpenClawPluginToolSandbox } from "../../plugins/tool-types.js";
import { getProcessSupervisor } from "../../process/supervisor/index.js";
import type { ManagedRun } from "../../process/supervisor/types.js";
import { installedSkillCallSignal } from "../plugin-session-exec.js";
import type {
  SandboxBackendHandle,
  SandboxInstalledSkillAttestation,
} from "./backend-handle.types.js";
import { SANDBOX_COMMAND_MAX_BUFFER_BYTES } from "./constants.js";
import { shellEscape } from "./remote-shell-command.js";
import { SkillFrameReader } from "./skill-frame-reader.js";

type Exchange = NonNullable<OpenClawPluginToolSandbox["runInstalledSkillExchange"]>;
type Channel = Parameters<Parameters<Exchange>[1]>[0];
const VERIFICATION_LIMIT = 4_096;
const log = createSubsystemLogger("sandbox/installed-skill");
const verificationFailed = () =>
  new Error(
    "Installed skill verification failed. Install the matching native skill for this sandbox.",
  );

export function bindInstalledSkillExchange(
  backend: SandboxBackendHandle,
  workspace: string,
  roots: Readonly<Record<string, string>>,
  checks: ReadonlyMap<string, SandboxInstalledSkillAttestation["assertCommand"]>,
  selectedChecks: ReadonlySet<SandboxInstalledSkillAttestation["assertCommand"]>,
  invocationSignal: AbortSignal,
  assertInvocationCurrent: () => void,
  executionScopeKey?: string,
): Exchange {
  const run = async <T>(
    options: Parameters<Exchange>[0],
    action: (channel: Channel) => Promise<T>,
    expected?: Buffer,
  ): Promise<T> => {
    const { maxReadBytes, maxWriteBytes } = options;
    const selected = roots[options.skillName];
    const assertInstallation = checks.get(options.skillName);
    if (
      !selected ||
      !assertInstallation ||
      !selectedChecks.has(assertInstallation) ||
      !/^[a-z]:[\\/]/i.test(selected)
    ) {
      throw new Error("The requested installed skill has no protected native directory.");
    }
    const segments = options.executable.split("/");
    if (
      !segments.every(
        (segment) =>
          /^[a-z0-9][a-z0-9._-]*$/i.test(segment) &&
          !segment.endsWith(".") &&
          !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment),
      ) ||
      !/\.exe$/i.test(options.executable)
    ) {
      throw new Error("Expected a relative Windows executable path within the installed skill.");
    }
    for (const limit of [maxReadBytes, maxWriteBytes]) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > SANDBOX_COMMAND_MAX_BUFFER_BYTES) {
        throw new Error("Installed skill frame byte limit is outside the supported range.");
      }
    }
    const lifetime = new AbortController();
    const signal = AbortSignal.any([
      installedSkillCallSignal(assertInvocationCurrent),
      invocationSignal,
      lifetime.signal,
      ...(options.signal ? [options.signal] : []),
    ]);
    const untilClosed = <Value>(operation: Promise<Value> | (() => Promise<Value>)) =>
      racePromiseWithAbortSignal(operation, signal, (aborted) => aborted.reason);
    const assertCurrent = () => {
      signal.throwIfAborted();
      assertInvocationCurrent();
    };
    assertCurrent();
    const argv = [path.win32.join(selected, ...segments), ...options.args];
    const spec = await backend.buildExecSpec({
      command: argv.map(shellEscape).join(" "),
      argv,
      workdir: workspace,
      env: {},
      usePty: false,
      stdin: true,
    });
    const supervisor = getProcessSupervisor();
    const scopeKey = "installed-skill-" + randomUUID();
    const finishScope = supervisor.acquireScopeCleanup(scopeKey, { processTree: "required-all" });
    const frames = new SkillFrameReader(maxReadBytes);
    const exited = new AbortController();
    let child: ManagedRun | undefined;
    let finished = false;
    let code: number | null = null;
    let timedOut = false;
    let cleanup: Promise<void> | undefined;
    const settle = (completed: boolean) =>
      (cleanup ??= (async () => {
        try {
          await finishScope();
        } catch (cause) {
          const message =
            "Sandbox command cleanup could not confirm process-tree exit. Its remaining command directories were retained. Confirm the command has stopped before removing them.";
          log.error(message, {
            sandbox: backend.runtimeId,
            scope: scopeKey,
            error: formatErrorMessage(cause),
          });
          throw new Error(message, { cause });
        }
        await backend.finalizeExec?.({
          status: completed ? "completed" : "failed",
          exitCode: code,
          timedOut,
          token: spec.finalizeToken,
        });
      })());
    const abort = () => {
      frames.fail(
        signal.reason instanceof Error
          ? signal.reason
          : new Error("Installed skill exchange closed."),
      );
      supervisor.cancelScope(scopeKey, "manual-cancel");
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (spec.launch || spec.stdinMode !== "pipe-open") {
        throw new Error("This sandbox cannot supervise an installed skill exchange.");
      }
      await untilClosed(async () => {
        await spec.prepareCurrent?.();
        assertCurrent();
        await assertInstallation(spec);
      });
      const assertLaunch = () => {
        assertCurrent();
        spec.assertCurrent?.();
      };
      assertLaunch();
      const stderr: Buffer[] = [];
      let stderrBytes = 0;
      let verifiedBytes = 0;
      child = await supervisor.spawn({
        mode: "child",
        scopeKey,
        argv: spec.argv,
        cwd: spec.cwd,
        env: spec.env,
        exactEnv: true,
        stdinMode: "pipe-open",
        executionIntent: "agent-tool",
        executionScopeKey,
        captureOutput: false,
        assertCurrent: assertLaunch,
        onStdoutRaw(chunk) {
          try {
            if (expected) {
              if (!expected.subarray(verifiedBytes, verifiedBytes + chunk.length).equals(chunk)) {
                throw verificationFailed();
              }
              verifiedBytes += chunk.length;
            } else {
              frames.push(chunk);
            }
          } catch (error) {
            lifetime.abort(error);
          }
        },
        onStderrRaw(chunk) {
          stderrBytes += chunk.length;
          if (stderrBytes > (expected ? VERIFICATION_LIMIT : 64_000)) {
            lifetime.abort(new Error("Installed skill diagnostics exceed the byte limit."));
          } else {
            stderr.push(Buffer.from(chunk));
          }
        },
      });
      if (signal.aborted) {
        abort();
      }
      assertCurrent();
      const stdin = child.stdin;
      if (!stdin) {
        throw new Error("Installed skill has no writable input pipe.");
      }
      const ending = child
        .wait()
        .then((result) => {
          code = result.exitCode;
          timedOut = result.timedOut;
          frames.close();
          if (result.reason !== "exit" || code === null) {
            throw new Error("Installed skill exited without a normal process result.");
          }
          if (expected && (code !== 0 || verifiedBytes !== expected.length)) {
            throw verificationFailed();
          }
          return { code, stderr: Buffer.concat(stderr).toString("utf8") };
        })
        .finally(() => exited.abort());
      void ending.catch((error: unknown) => lifetime.abort(error));
      let finishing = false;
      let reading = false;
      let writing = false;
      const assertOpen = () => {
        assertCurrent();
        if (finishing) {
          throw new Error("Installed skill exchange is already finishing.");
        }
      };
      const result = await untilClosed(() =>
        action({
          exited: exited.signal,
          async readFrame() {
            assertOpen();
            if (reading) {
              throw new Error("An installed skill frame read is already pending.");
            }
            reading = true;
            try {
              const frame = await frames.read();
              assertCurrent();
              return frame;
            } finally {
              reading = false;
            }
          },
          async writeFrame(frame) {
            assertOpen();
            if (
              writing ||
              !frame ||
              /[\r\n]/.test(frame) ||
              Buffer.byteLength(frame) > maxWriteBytes
            ) {
              throw new Error("Invalid or overlapping installed skill response frame.");
            }
            writing = true;
            try {
              await untilClosed(
                new Promise<void>((resolve, reject) => {
                  stdin.write(frame + "\n", (error) => {
                    if (error) {
                      reject(error);
                    } else {
                      resolve();
                    }
                  });
                }),
              );
              assertCurrent();
            } finally {
              writing = false;
            }
          },
          async finish() {
            assertOpen();
            if (reading || writing) {
              throw new Error("Installed skill frame I/O is still pending.");
            }
            finishing = true;
            if (!exited.signal.aborted) {
              stdin.end();
            }
            const completed = await untilClosed(ending);
            frames.assertDrained();
            await settle(true);
            assertCurrent();
            finished = true;
            return completed;
          },
        }),
      );
      assertCurrent();
      if (!finished) {
        throw new Error("Installed skill callback returned before process completion.");
      }
      return result;
    } finally {
      signal.removeEventListener("abort", abort);
      if (!finished) {
        child?.cancel("manual-cancel");
      }
      const closed = new Error("Installed skill exchange closed.");
      frames.fail(closed);
      lifetime.abort(closed);
      await settle(finished);
    }
  };
  return async (options, action) => {
    const command = { ...options, args: [...options.args] };
    const verification = command.verify;
    if (verification) {
      if (
        !verification.expectedStdout ||
        Buffer.byteLength(verification.expectedStdout) > VERIFICATION_LIMIT
      ) {
        throw new Error("Expected a bounded installed skill verification token.");
      }
      await run(
        { ...command, args: [...verification.args] },
        ({ finish }) => finish(),
        Buffer.from(verification.expectedStdout),
      );
    }
    return run(command, action);
  };
}
