import { expectDefined } from "@openclaw/normalization-core";
import { createDeferredCore } from "../shared/deferred.js";
import { getProcessInstanceStartTime } from "../shared/pid-alive.js";
import type { CommandOutputStream } from "./exec-output.js";
import { reserveCommandProcessCustody, resolveScopedCommand } from "./exec-spawn.js";
import { getSpawnBroker } from "./spawn-broker/context-state.js";
import type { SpawnProcessAdapter } from "./supervisor/types.js";

export function startLinuxCommandRelay(
  argv: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string },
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
  const rootExit = createDeferredCore();
  const outputEnd = createDeferredCore();
  let owner: SpawnProcessAdapter | undefined;
  let extinction: Promise<unknown> | undefined;
  let requested: "SIGTERM" | "SIGKILL" | undefined;
  const fail = (error: unknown) => {
    rootExit.reject(error);
    outputEnd.reject(error);
  };
  const ready = (async () => {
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
      onOutputEnd: outputEnd.resolve,
      onSpawnCleanup: (cleanup) => {
        extinction = cleanup;
        void cleanup.catch(fail);
      },
    });
    const { adapter } = started;
    owner = adapter;
    adapter.onExit((code, exitSignal) => {
      events.exit(code, exitSignal);
      rootExit.resolve();
    });
    adapter.onError((error, source) => {
      if (source === "stdout" || source === "stderr") {
        events.error(error, source);
      }
    });
    adapter.onStdout(() => {}, events.stdout);
    adapter.onStderr(() => {}, events.stderr);
    void adapter.wait().catch(fail);
    if (requested) {
      adapter.kill(requested);
    }
    const ownerPid = adapter.memoryRootPid ?? adapter.pid;
    if (reservation && ownerPid !== undefined) {
      reservation.spawned({ pid: ownerPid, startedAt: getProcessInstanceStartTime(ownerPid) });
    }
    await started.ready;
    if (requested) {
      adapter.kill(requested);
    }
  })();
  return {
    ready,
    rootExit: rootExit.promise,
    outputEnd: outputEnd.promise,
    get pid() {
      return owner?.pid;
    },
    kill(stopSignal: "SIGTERM" | "SIGKILL") {
      requested = stopSignal;
      owner?.kill(stopSignal);
    },
    async waitForExtinction() {
      try {
        await extinction;
        reservation?.settled();
      } finally {
        owner?.dispose();
      }
    },
  };
}
