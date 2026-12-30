import { createInterface } from "node:readline";
import {
  requestExitAfterOneShotOutput,
  runCliWithExitFinalization,
} from "../../cli/one-shot-exit.js";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import { throwIfSettledRejected } from "../../infra/error-graph-internal.js";
import { matchesComputerProviderGeneration } from "../../node-host/computer-command.js";
import {
  ensureNodeHostPluginRegistry,
  invokeRegisteredNodeHostCommand,
  listRegisteredNodeHostCapsAndCommands,
  notifyRegisteredNodeHostCommandDisconnect,
  watchRegisteredNodeHostCommandAvailability,
} from "../../node-host/plugin-node-host.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  parseComputerHostInput,
  type ComputerHostExecutionClose,
  type ComputerHostOutput,
} from "./computer-protocol.js";
import { resolveBundledDesktopProvider } from "./computer-provider.js";
import { resolveGatewayComputerTarget } from "./computer-target.js";

async function runComputerHost(): Promise<void> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const requests = new Map<string, AbortController>();
  const operations = new Set<Promise<void>>();
  const completion = createDeferredCore();
  const write = (message: ComputerHostOutput) =>
    process.stdout.write(`${JSON.stringify(message)}\n`);
  const log = (message: string) => process.stderr.write(`${message}\n`);
  const check = new AbortController();
  let checkOnly = false;
  let loginProbe:
    | ReturnType<typeof import("./windows-computer-launch.js").createWindowsLoginProbe>
    | undefined;
  let startup: Promise<void> | undefined;
  let stopWatching: ReturnType<typeof watchRegisteredNodeHostCommandAvailability> | undefined;
  let stopping: Promise<void> | undefined;

  const stop = (execution?: ComputerHostExecutionClose) => {
    if (stopping) {
      return stopping;
    }
    stopping = completion.promise;
    check.abort();
    if (!execution) {
      for (const request of requests.values()) {
        request.abort(new Error("Computer host is stopping"));
      }
    }
    void (async () => {
      await startup?.catch(() => {});
      await Promise.allSettled(operations);
      try {
        const results = await Promise.allSettled([
          (async () => {
            if (execution) {
              await invokeRegisteredNodeHostCommand(
                "computer.act",
                JSON.stringify({ action: "__close_execution", ...execution }),
              );
            }
            await notifyRegisteredNodeHostCommandDisconnect();
          })(),
          Promise.resolve().then(() => stopWatching?.()),
          loginProbe?.close(),
        ]);
        throwIfSettledRejected(results, "Computer host cleanup failed");
      } finally {
        input.close();
        requestExitAfterOneShotOutput();
      }
    })().then(completion.resolve, completion.reject);
    return stopping;
  };
  const stopAfterError = (error: unknown) => {
    write({ type: "error", message: error instanceof Error ? error.message : String(error) });
    void stop();
  };

  input.on("line", (line) => {
    if (stopping) {
      return;
    }
    let message;
    try {
      message = parseComputerHostInput(JSON.parse(line));
    } catch {
      stopAfterError(new Error("Invalid computer host request"));
      return;
    }
    if (message.type === "stop") {
      void stop(message.execution);
      return;
    }
    if (message.type === "cancel") {
      requests.get(message.id)?.abort(new Error("Computer invocation cancelled"));
      return;
    }
    if (message.type === "start" || message.type === "check") {
      if (startup) {
        stopAfterError(new Error("Computer host was already started"));
        return;
      }
      checkOnly = message.type === "check";
      const pluginIds = message.type === "start" ? message.pluginIds : ["cua-computer"];
      startup = (async () => {
        const { selectStandaloneProcessDatabaseEngine } =
          await import("../../commands/config-preflight-snapshot.js");
        try {
          await selectStandaloneProcessDatabaseEngine();
        } catch {
          throw new Error(
            "COMPUTER_DRIVER_UNAVAILABLE: The desktop helper could not load the configured database. Check that this Gateway profile can resolve its database settings outside the Gateway process, then retry.",
          );
        }
        let config = await captureRuntimeConfigAsyncReader()();
        if (checkOnly) {
          const { enablePluginInConfig } = await import("../../plugins/enable.js");
          const trial = enablePluginInConfig(config, "cua-computer");
          if (!trial.enabled || config.gateway?.mode === "remote") {
            throw new Error("Desktop setup is not allowed by this Gateway");
          }
          config = trial.config;
        }
        const interactive =
          checkOnly || resolveGatewayComputerTarget(config).startsWith("interactive:");
        if (
          process.platform === "win32" &&
          (interactive || process.argv.some((arg) => arg.startsWith("--desktop-login=")))
        ) {
          const { desktopLogin } = await import("./native-computer-launch.js");
          const { createWindowsLoginProbe } = await import("./windows-computer-launch.js");
          const login = desktopLogin();
          if (!login?.includes(".")) {
            throw new Error("COMPUTER_DRIVER_UNAVAILABLE: Missing Windows desktop login.");
          }
          loginProbe = createWindowsLoginProbe(process.env, login);
        }
        const metadataSnapshot = interactive
          ? await resolveBundledDesktopProvider(config)
          : undefined;
        if (interactive && !metadataSnapshot) {
          throw new Error(
            "COMPUTER_DRIVER_UNAVAILABLE: Desktop setup requires the bundled cua-computer provider.",
          );
        }
        const context = { config, env: process.env };
        await ensureNodeHostPluginRegistry({
          ...context,
          onlyPluginIds: pluginIds,
          metadataSnapshot,
          commandAllowlist: new Set(["screen.snapshot", "computer.act"]),
          logger: { info: log, warn: log, error: log, debug: log },
        });
        if (stopping) {
          return;
        }
        const declaration = listRegisteredNodeHostCapsAndCommands(context);
        if (!declaration.computerUse || !declaration.commands.includes("screen.snapshot")) {
          throw new Error(
            "COMPUTER_DRIVER_UNAVAILABLE: the Gateway desktop provider is unavailable",
          );
        }
        stopWatching = watchRegisteredNodeHostCommandAvailability(context, () => {
          const next = listRegisteredNodeHostCapsAndCommands(context);
          if (!next.computerUse || !next.commands.includes("screen.snapshot")) {
            stopAfterError(new Error("COMPUTER_DRIVER_UNAVAILABLE: the desktop provider closed"));
          }
        });
        if (checkOnly) {
          const { checkGatewayComputerReadiness } = await import("./computer-readiness.js");
          let checkLogin = loginProbe?.check.bind(loginProbe);
          if (process.platform === "linux") {
            const { desktopLogin, linuxLoginCheck } = await import("./native-computer-launch.js");
            checkLogin = linuxLoginCheck(desktopLogin(), process.env);
          }
          const computerUse = declaration.computerUse;
          const result = await checkGatewayComputerReadiness({
            signal: check.signal,
            assertCurrent: () => check.signal.throwIfAborted(),
            env: process.env,
            computer: {
              status: async () => {
                await checkLogin?.(check.signal);
                const current = listRegisteredNodeHostCapsAndCommands(context);
                return {
                  configured: current.commands.includes("computer.act"),
                  available:
                    current.commands.includes("screen.snapshot") &&
                    matchesComputerProviderGeneration(
                      current.computerUse,
                      computerUse.provider.generation,
                    ),
                  computerUse: current.computerUse,
                };
              },
              invoke: async (request) => {
                const { command, params, signal, generation } = request;
                if (
                  !matchesComputerProviderGeneration(computerUse, generation) ||
                  (command !== "computer.act" && command !== "screen.snapshot")
                ) {
                  throw new Error("Desktop provider changed");
                }
                const closing = command === "computer.act" && params.action === "__close_execution";
                if (!closing) {
                  await checkLogin?.(signal);
                  request.assertCurrent();
                }
                const payload = await invokeRegisteredNodeHostCommand(
                  command,
                  JSON.stringify(params),
                  undefined,
                  {
                    signal,
                    sendNodeEvent: async () => {
                      throw new Error("Desktop checks do not publish node events");
                    },
                  },
                );
                return payload === null ? null : JSON.parse(payload);
              },
            },
          });
          check.signal.throwIfAborted();
          if (!result.ready) {
            throw new Error(`DESKTOP_CHECK_FAILED:${result.step}`);
          }
          await checkLogin?.(check.signal);
          write({ type: "checked", verified: true, computerUse });
          return;
        }
        write({ type: "ready", computerUse: declaration.computerUse });
      })();
      void startup.catch(stopAfterError);
      return;
    }
    const request = message;
    if (checkOnly || !startup || requests.has(request.id)) {
      stopAfterError(new Error("Computer host request is not admitted"));
      return;
    }
    const controller = new AbortController();
    requests.set(request.id, controller);
    const operation = (async () => {
      try {
        await startup;
        controller.signal.throwIfAborted();
        if (stopping) {
          throw new Error("Computer host is stopping");
        }
        if (request.type === "login") {
          if (!loginProbe) {
            throw new Error("COMPUTER_DRIVER_UNAVAILABLE: Windows login not bound.");
          }
          await loginProbe.check(controller.signal);
          write({ type: "result", id: request.id, payload: "true" });
          return;
        }
        const payload = await invokeRegisteredNodeHostCommand(
          request.command,
          request.paramsJSON,
          undefined,
          {
            signal: controller.signal,
            sessionKey: request.sessionKey,
            sendNodeEvent: async () => {
              throw new Error("Computer host does not publish node events");
            },
          },
        );
        if (payload === null) {
          throw new Error("COMPUTER_DRIVER_UNAVAILABLE: computer command is unavailable");
        }
        write({ type: "result", id: request.id, payload });
      } catch (error) {
        write({
          type: "error",
          id: request.id,
          message: error instanceof Error ? error.message : String(error),
        });
      } finally {
        requests.delete(request.id);
      }
    })();
    operations.add(operation);
    void operation.finally(() => operations.delete(operation));
  });
  input.on("close", () => void stop());
  process.once("SIGINT", () => void stop());
  process.once("SIGTERM", () => void stop());
  await completion.promise;
}

void runCliWithExitFinalization({
  run: runComputerHost,
  onError: (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
});
