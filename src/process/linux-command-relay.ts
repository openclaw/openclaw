import { expectDefined } from "@openclaw/normalization-core";
import { getProcessInstanceStartTime } from "../shared/pid-alive.js";
import type { CommandOutputStream } from "./exec-output.js";
import {
  reserveCommandProcessCustody,
  resolveCommandEnv,
  resolveScopedCommand,
} from "./exec-spawn.js";
import { getSpawnBroker } from "./spawn-broker/context-state.js";
import { getInheritedProcessLineageFds } from "./supervisor/inherited-process-lineage.js";
import type { SpawnProcessAdapter } from "./supervisor/types.js";

export function startLinuxCommandRelay(
  argv: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string },
  signal: AbortSignal,
  events: {
    exit: (code: number | null, exitSignal: NodeJS.Signals | null) => void;
    outputEnd: () => void;
    treeReaped: () => void;
    failure: (error: unknown) => void;
    stdout: (chunk: Buffer) => void;
    stderr: (chunk: Buffer) => void;
    error: (error: Error, stream: CommandOutputStream) => void;
  },
  holdsWriteCustody = false,
) {
  if (process.platform !== "linux" || getSpawnBroker()) {
    return undefined;
  }
  const command = resolveScopedCommand({
    argv,
    cwd: options.cwd,
    env: resolveCommandEnv({ argv, env: options.env }),
  });
  const reservation = reserveCommandProcessCustody(command.argv);
  let owner: SpawnProcessAdapter | undefined;
  let cleanup: Promise<unknown> | undefined;
  let requested: "SIGTERM" | "SIGKILL" | undefined;
  const ready = (async () => {
    const { createServiceChildRelayAdapter } =
      await import("./supervisor/service-child-relay-host.js");
    signal.throwIfAborted();
    const requiresCustody =
      holdsWriteCustody || Boolean(reservation) || getInheritedProcessLineageFds().length > 0;
    const started = await createServiceChildRelayAdapter(
      {
        command: expectDefined(command.argv[0], "command executable"),
        args: command.argv.slice(1),
        cwd: options.cwd,
        env: command.env,
        input: options.input,
        stdinMode: options.input === undefined ? "inherit" : "pipe-closed",
        ...(requiresCustody ? { retainNativeCustody: true } : { releaseOnRootExit: true }),
        terminateOnHostLoss: true,
        oomScoreWrapperSelected: false,
        initiateSpawn: (launch) => {
          signal.throwIfAborted();
          return launch();
        },
        prepareInput: () => signal.throwIfAborted(),
        onSpawnCleanup: (completion) => {
          cleanup = completion;
          void completion.catch(events.failure);
        },
      },
      events,
    );
    const { adapter } = started;
    owner = adapter;
    adapter.onExit(events.exit);
    adapter.onError((error, source) => {
      if (source === "stdout" || source === "stderr") {
        events.error(error, source);
      }
    });
    adapter.onStdout(() => {}, events.stdout);
    adapter.onStderr(() => {}, events.stderr);
    void adapter.wait().catch(events.failure);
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
    get pid() {
      return owner?.pid;
    },
    get release() {
      return owner?.release;
    },
    kill(stopSignal: "SIGTERM" | "SIGKILL") {
      requested = stopSignal;
      owner?.kill(stopSignal);
    },
    async waitForCleanup() {
      try {
        await cleanup;
        reservation?.settled();
      } finally {
        owner?.dispose();
      }
    },
  };
}
