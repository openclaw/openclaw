import { randomUUID } from "node:crypto";
import type { DesktopPermissionId } from "../../../packages/gateway-protocol/src/schema/computer.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { withSelectedSqliteLibraryEnv } from "../../infra/bun-sqlite-library.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "../../infra/runtime-worker-url.js";
import {
  parseComputerUseCapabilityDescriptor,
  type ComputerUseCapabilityDescriptor,
} from "../../plugins/computer-use-contract.js";
import { getProcessSupervisor } from "../../process/supervisor/index.js";
import type { ManagedRun, RunExit } from "../../process/supervisor/types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { monotonicDeadlineAfter, remainingMonotonicMs } from "../../shared/monotonic-time.js";
import { createPendingRequestRegistry } from "../../shared/pending-request-registry.js";
import type { PreparedComputerLaunch } from "./computer-launch.js";
import { computerInvokeTimeoutMs } from "./computer-process-timeout.js";
import {
  ComputerHostFinalizationError,
  parseComputerHostOutput,
  type ComputerHostCommand,
  type ComputerHostExecutionClose,
  type ComputerHostInput,
} from "./computer-protocol.js";
import type { MacGatewayDesktopLease } from "./mac-gateway-desktop.js";

function desktopCheckTimeoutMs() {
  return process.platform === "darwin"
    ? resolveTimeoutMs("desktop.check", 480_000)
    : resolveTimeoutMs("desktop.check", 120_000);
}
const MAX_MESSAGE_CHARS = 32 * 1024 * 1024;

export type ComputerHostProcess = ReturnType<typeof startComputerHostProcess>;

export async function checkNativeGatewayDesktop(options: {
  signal: AbortSignal;
  assertCurrent(): void;
  update(message: string, permission?: DesktopPermissionId): void;
}) {
  const timeoutMs = desktopCheckTimeoutMs();
  const deadline = monotonicDeadlineAfter(timeoutMs);
  let assertLogin: PreparedComputerLaunch["assertLogin"];
  const child = startComputerHostProcess({
    onLoginBound(check) {
      if (process.platform === "linux") {
        assertLogin = check;
      }
    },
    env: process.env,
    pluginIds: ["cua-computer"],
    check: { ...options, timeoutMs },
    assertCurrent: () => options.assertCurrent(),
  });
  let capabilities: ComputerUseCapabilityDescriptor;
  try {
    capabilities = await child.ready;
    if (capabilities.provider.id !== "cua-computer") {
      throw new Error("DESKTOP_CHECK_FAILED:provider");
    }
    options.assertCurrent();
  } finally {
    await child.close();
  }
  if (assertLogin) {
    options.signal.throwIfAborted();
    options.assertCurrent();
    const remaining = Math.ceil(remainingMonotonicMs(deadline));
    if (remaining <= 0) {
      throw new Error("DESKTOP_CHECK_FAILED:timeout");
    }
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(remaining)]);
    await assertLogin(signal);
    signal.throwIfAborted();
    options.assertCurrent();
  }
  return capabilities;
}

export function startComputerHostProcess(params: {
  env: NodeJS.ProcessEnv;
  pluginIds: string[];
  native?: boolean;
  onLoginBound?(check: NonNullable<PreparedComputerLaunch["assertLogin"]>): void;
  check?: {
    timeoutMs?: number;
    signal: AbortSignal;
    update(message: string, permission?: DesktopPermissionId): void;
  };
  assertCurrent(): void;
}) {
  const supervisor = getProcessSupervisor();
  const scopeKey = `gateway-computer:${randomUUID()}`;
  const cleanupScope = supervisor.acquireScopeCleanup(scopeKey, { processTree: "owned-only" });
  const ready = createDeferredCore<ComputerUseCapabilityDescriptor>();
  const pending = createPendingRequestRegistry<string, unknown, undefined>();
  let run: ManagedRun | undefined;
  let closing: Promise<void> | undefined;
  let active = true;
  let buffer = "";
  let failure: Error | undefined;
  let desktop: MacGatewayDesktopLease | undefined;
  let cleanupLaunch: PreparedComputerLaunch["cleanup"];
  let workerPid: number | undefined;
  let relayStopped = false;
  const lifetime = new AbortController();
  const signal = params.check
    ? AbortSignal.any([params.check.signal, lifetime.signal])
    : lifetime.signal;
  const assertActive = () => {
    params.assertCurrent();
    signal.throwIfAborted();
    if (desktop?.isCurrent() === false) {
      throw new Error("Gateway desktop is no longer available");
    }
    if (!active) {
      throw failure ?? new Error("Gateway computer process is closed");
    }
  };

  const send = (message: ComputerHostInput) => {
    if (!run?.stdin || run.stdin.destroyed || run.stdin.writableEnded) {
      throw new Error("Gateway computer process input is closed");
    }
    run.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
      if (error) {
        fail(error);
      }
    });
  };
  const close = (execution?: ComputerHostExecutionClose) => {
    if (closing) {
      return closing;
    }
    if (active && run?.activity.resultSettled) {
      failure ??= new Error("Gateway computer process exited");
    }
    active = false;
    params.check?.signal.removeEventListener("abort", cancelSetup);
    if (!run) {
      lifetime.abort();
    }
    const closedError = failure ?? new Error("Gateway computer process is closed");
    ready.reject(closedError);
    pending.rejectAll(closedError);
    closing = (async () => {
      await launch;
      let exit: RunExit | undefined;
      let waitFailure: Error | undefined;
      if (run) {
        if (!run.activity.resultSettled) {
          try {
            send({ type: "stop", ...(execution ? { execution } : {}) });
          } catch {
            failure ??= new Error("DESKTOP_CHECK_FAILED:cleanup");
            run.cancel("manual-cancel");
          }
        }
        const timer = setTimeout(
          () => {
            failure ??= new Error("DESKTOP_CHECK_FAILED:cleanup");
            run?.cancel("manual-cancel");
          },
          resolveTimeoutMs("desktop.shutdown", 30_000),
        ).unref();
        try {
          exit = await run.wait();
        } catch (error) {
          waitFailure = error instanceof Error ? error : new Error(String(error));
        } finally {
          clearTimeout(timer);
        }
      }
      try {
        await cleanupScope();
      } finally {
        lifetime.abort();
        try {
          await desktop?.release();
        } catch (error) {
          failure = error instanceof Error ? error : new Error("DESKTOP_CHECK_FAILED:cleanup");
        } finally {
          await cleanupLaunch?.(
            run
              ? {
                  acknowledged:
                    relayStopped &&
                    (workerPid === undefined || (exit?.exitCode === 0 && exit.exitSignal === null)),
                  workerPid,
                }
              : undefined,
          );
        }
      }
      if (waitFailure) {
        throw waitFailure;
      }
      if (exit && (exit.exitCode !== 0 || exit.exitSignal !== null)) {
        failure ??= new Error(
          `Gateway computer helper shutdown failed (${exit.exitSignal ?? `exit ${exit.exitCode}`})`,
        );
      }
      if (cleanupLaunch && run && !relayStopped) {
        failure ??= new Error(
          "COMPUTER_DRIVER_UNAVAILABLE: Missing Windows desktop worker completion.",
        );
      }
      if (failure) {
        const error = new ComputerHostFinalizationError(failure);
        if (params.check && !desktop && !run && "reason" in failure) {
          const { reason } = failure;
          if (
            (process.platform === "darwin" &&
              (reason === "download" ||
                reason === "install" ||
                reason === "cached" ||
                reason === "accessibility" ||
                reason === "screenRecording" ||
                reason === "eventPosting")) ||
            (process.platform === "win32" && reason === "windowsCleanupUnconfirmed")
          ) {
            Object.assign(error, { reason });
          }
        }
        throw error;
      }
    })();
    void closing.catch((error: unknown) => {
      if (!(error instanceof ComputerHostFinalizationError)) {
        closing = undefined;
      }
    });
    return closing;
  };
  const fail = (error: Error) => {
    failure ??= error;
    void close().catch(() => {});
  };
  const cancelSetup = () => fail(new Error("Desktop setup cancelled"));
  params.check?.signal.addEventListener("abort", cancelSetup, { once: true });
  const failWhileOpen = (error: unknown) => {
    if (!closing) {
      fail(error instanceof Error ? error : new Error(String(error)));
    }
  };
  const receive = (chunk: string) => {
    buffer += chunk;
    if (buffer.length > MAX_MESSAGE_CHARS) {
      fail(new Error("Gateway computer response exceeds the transport limit"));
      return;
    }
    let newline: number;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try {
        const message = parseComputerHostOutput(JSON.parse(line));
        if (message.type === "worker") {
          if (!cleanupLaunch || workerPid !== undefined) {
            throw new Error("Unexpected worker identity");
          }
          workerPid = message.pid;
        } else if (message.type === "relayStopped") {
          if (!cleanupLaunch || relayStopped) {
            throw new Error("Unexpected relay completion");
          }
          relayStopped = true;
        } else if (message.type === "ready" || message.type === "checked") {
          if ((message.type === "checked") !== Boolean(params.check)) {
            throw new Error("Unexpected desktop readiness response");
          }
          ready.resolve(parseComputerUseCapabilityDescriptor(message.computerUse));
        } else if (message.type === "result") {
          const payload: unknown = JSON.parse(message.payload);
          pending.take(message.id)?.resolve(payload);
        } else if (message.id) {
          pending.take(message.id)?.reject(new Error(message.message));
        } else {
          fail(new Error(message.message));
        }
      } catch {
        fail(new Error("Invalid Gateway computer response"));
      }
    }
  };

  const checkWindowsLogin = async (operationSignal?: AbortSignal) => {
    assertActive();
    operationSignal?.throwIfAborted();
    const id = randomUUID();
    const abort = () => {
      pending.take(id)?.reject(operationSignal?.reason);
      try {
        send({ type: "cancel", id });
      } catch {}
    };
    const entry = pending.add(id, {
      value: undefined,
      timeoutMs: resolveTimeoutMs("desktop.windows-login", 60_000),
      timeoutError: () => new Error("COMPUTER_DRIVER_UNAVAILABLE: Windows login check timed out."),
      dispose: () => operationSignal?.removeEventListener("abort", abort),
    });
    if (!entry) {
      throw new Error("Computer request already exists");
    }
    operationSignal?.addEventListener("abort", abort, { once: true });
    try {
      send({ type: "login", id });
      if ((await entry.promise) !== true) {
        throw new Error("COMPUTER_DRIVER_UNAVAILABLE: Windows login could not be confirmed.");
      }
    } finally {
      pending.take(id);
    }
  };

  const startupTimer = setTimeout(
    () =>
      fail(
        new Error(
          params.check
            ? "DESKTOP_CHECK_FAILED:timeout"
            : "Gateway computer provider startup timed out",
        ),
      ),
    params.check
      ? (params.check.timeoutMs ?? desktopCheckTimeoutMs())
      : resolveTimeoutMs("desktop.startup", 60_000),
  ).unref();
  void ready.promise.then(
    () => clearTimeout(startupTimer),
    () => clearTimeout(startupTimer),
  );
  const launch = Promise.resolve().then(async () => {
    if (!active) {
      return;
    }
    try {
      const worker = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.computerHost);
      assertActive();
      let command = {
        argv: [process.execPath, ...resolveRuntimeWorkerArgv(worker)],
        env: params.env,
      };
      if (params.native || params.check) {
        if (process.platform === "darwin") {
          if (!params.env.OPENCLAW_CUA_DRIVER_ENDPOINT) {
            const { acquireMacGatewayDesktop } = await import("./mac-gateway-desktop.js");
            desktop = await acquireMacGatewayDesktop({
              interactive: Boolean(params.check),
              signal,
              assertCurrent: assertActive,
              onStep: (step, message) =>
                params.check?.update(message, step === "console" ? undefined : step),
              onStop: () => close(),
            });
            command.env = withSelectedSqliteLibraryEnv(desktop.env);
          }
        } else {
          const { prepareNativeComputerLaunch } = await import("./native-computer-launch.js");
          const prepared = await prepareNativeComputerLaunch(command, signal);
          cleanupLaunch = prepared.cleanup;
          if (process.platform === "win32") {
            params.onLoginBound?.(checkWindowsLogin);
          } else if (prepared.assertLogin) {
            params.onLoginBound?.(prepared.assertLogin);
          }
          command = { argv: prepared.argv, env: prepared.env };
        }
        assertActive();
      }
      run = await supervisor.spawn({
        scopeKey,
        mode: "child",
        ...command,
        exactEnv: true,
        stdinMode: "pipe-open",
        captureOutput: false,
        onStdout: receive,
        assertCurrent: assertActive,
      });
      void run
        .wait()
        .then(() => failWhileOpen(new Error("Gateway computer process exited")), failWhileOpen);
      assertActive();
      send(params.check ? { type: "check" } : { type: "start", pluginIds: params.pluginIds });
    } catch (error) {
      failWhileOpen(error);
    }
  });
  return {
    ready: ready.promise,
    isCurrent: () => active,
    async invoke(request: {
      command: ComputerHostCommand;
      params: Record<string, unknown>;
      signal?: AbortSignal;
      assertCurrent(): void;
      timeoutMs?: number;
      sessionKey?: string;
    }) {
      await ready.promise;
      const id = randomUUID();
      let timedOut = false;
      const cancel = () => {
        try {
          send({ type: "cancel", id });
        } catch {}
      };
      const abort = () => {
        cancel();
        pending
          .take(id)
          ?.reject(request.signal?.reason ?? new Error("Computer invocation cancelled"));
      };
      const entry = pending.add(id, {
        value: undefined,
        timeoutMs: computerInvokeTimeoutMs(request.timeoutMs),
        timeoutError: () => new Error("Gateway computer invocation timed out"),
        onTimeout: () => {
          timedOut = true;
          cancel();
        },
        dispose: () => request.signal?.removeEventListener("abort", abort),
      });
      if (!entry) {
        throw new Error("Gateway computer request already exists");
      }
      request.signal?.addEventListener("abort", abort, { once: true });
      try {
        assertActive();
        request.assertCurrent();
        request.signal?.throwIfAborted();
        send({
          type: "invoke",
          id,
          command: request.command,
          paramsJSON: JSON.stringify(request.params),
          ...(request.sessionKey ? { sessionKey: request.sessionKey } : {}),
        });
      } catch (error) {
        pending.take(id)?.reject(error);
      }
      try {
        return await entry.promise;
      } catch (error) {
        if (request.signal?.aborted || timedOut || !active) {
          await close();
        }
        throw error;
      }
    },
    close,
  };
}
