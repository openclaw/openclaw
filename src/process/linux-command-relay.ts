import { expectDefined } from "@openclaw/normalization-core";
import { createDeferredCore } from "../shared/deferred.js";
import { getProcessInstanceStartTime } from "../shared/pid-alive.js";
import type { CommandOutputStream } from "./exec-output.js";
import type { HostBoundCommandOptions } from "./exec-runner.js";
import { reserveCommandProcessCustody, resolveScopedCommand } from "./exec-spawn.js";
import { getSpawnBroker } from "./spawn-broker/context-state.js";
import type { ServiceChildRelayAdapter } from "./supervisor/service-child-relay-preparation.js";

export function startLinuxCommandRelay(
  argv: string[],
  options: HostBoundCommandOptions,
  signal: AbortSignal,
  events: {
    exit: (code: number | null, exitSignal: NodeJS.Signals | null) => void;
    stdout: (chunk: Buffer) => void;
    stderr: (chunk: Buffer) => void;
    error: (error: Error, stream: CommandOutputStream) => void;
  },
) {
  if (process.platform !== "linux" || getSpawnBroker()) {
    return undefined;
  }
  const command = resolveScopedCommand(argv, options);
  const reservation = reserveCommandProcessCustody(command.argv);
  let owner: ServiceChildRelayAdapter | undefined;
  let extinction: Promise<unknown> | undefined;
  let admitted = false;
  const stop = () => owner?.kill(admitted ? "SIGTERM" : "SIGKILL");
  signal.addEventListener("abort", stop, { once: true });
  const ready = createDeferredCore();
  const result = (async () => {
    const { createServiceChildRelayAdapter } =
      await import("./supervisor/service-child-relay-host.js");
    signal.throwIfAborted();
    const started = await createServiceChildRelayAdapter({
      command: expectDefined(command.argv[0], "command executable"),
      args: command.argv.slice(1),
      cwd: options.cwd,
      env: command.env,
      input: options.input,
      stdinMode: options.input === undefined ? "inherit" : "pipe-closed",
      retainNativeCustody: true,
      terminateOnHostLoss: true,
      oomScoreWrapperSelected: false,
      initiateSpawn: (launch) => {
        signal.throwIfAborted();
        return launch();
      },
      prepareInput: () => signal.throwIfAborted(),
      onSpawnCleanup: (cleanup) => {
        extinction = cleanup;
      },
    });
    owner = started.adapter;
    owner.onExit(events.exit);
    owner.onError((error, source) => {
      if (source === "stdout" || source === "stderr") {
        events.error(error, source);
      }
    });
    owner.onStdout(() => {}, events.stdout);
    owner.onStderr(() => {}, events.stderr);
    if (signal.aborted) {
      stop();
    }
    const ownerPid = owner.memoryRootPid ?? owner.pid;
    if (reservation && ownerPid !== undefined) {
      reservation.spawned({ pid: ownerPid, startedAt: getProcessInstanceStartTime(ownerPid) });
    }
    await started.ready;
    admitted = true;
    if (signal.aborted) {
      stop();
    }
    ready.resolve();
    await owner.wait();
  })();
  const cleanup = result.catch(ready.reject).then(async () => {
    signal.removeEventListener("abort", stop);
    try {
      owner?.kill("SIGKILL");
      await extinction;
      reservation?.settled();
      return signal.aborted && admitted ? ("cooperative" as const) : ("normal" as const);
    } catch {
      return "uncertain" as const;
    } finally {
      owner?.dispose();
    }
  });
  return {
    ready: ready.promise,
    result,
    cleanup,
    get pid() {
      return owner?.pid;
    },
  };
}
