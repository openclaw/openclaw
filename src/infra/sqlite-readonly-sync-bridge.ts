import { tmpdir } from "node:os";
import {
  MessageChannel,
  Worker,
  receiveMessageOnPort,
  type MessagePort,
} from "node:worker_threads";
import { isWorkerIdleForPressure } from "@openclaw/worker-runtime";
import {
  raiseChildOomScoreInBackground,
  shouldAdjustChildOomScore,
} from "../process/linux-oom-score-spawn.js";
import { prepareChildProcessSpawnRecorder } from "../process/spawn-diagnostics.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { createStateWorkerMemoryPressureSubscription } from "../state/openclaw-state-worker-memory-pressure.js";
import { getSqliteRuntimeCapabilities } from "./bun-sqlite-library.js";
import { registerProcessExitCleanup } from "./process-exit-cleanup.js";
import { resolveRuntimeProcessEntrypointUrl } from "./runtime-process-url.js";
import type { RuntimeWorkerGeneration } from "./runtime-worker-generation.js";
import { resolveRuntimeWorkerThreadExecArgv } from "./runtime-worker-url.js";
import { tryProcessCwd } from "./safe-cwd.js";
import { retainSnapshotWork } from "./sqlite-readonly-location-cleanup.js";
import {
  SQLITE_READONLY_SESSION_READY_ARG,
  type SqliteReadOnlyWorkerOutput,
  type SqliteReadOnlyWorkerResult,
} from "./sqlite-readonly-worker-protocol.js";

const STATE_IDLE = 0;
const STATE_BUSY = 1;
const STATE_RETIRED = 2;
const BRIDGE_WAIT_HEADROOM_MS = 5_000;
const BRIDGE_CLOSE_TIMEOUT_MS = 5_000;

type SyncRelayLaunch = {
  executable: string;
  argv: string[];
  cwd: string;
  inheritCwd: boolean;
  adjustOomScore: boolean;
  env: NodeJS.ProcessEnv;
};

type SyncRelayReply =
  | {
      id: number;
      kind: "result";
      result: SqliteReadOnlyWorkerResult;
      stderr: string;
      childSpawned?: boolean;
      spawnedPid?: number;
    }
  | {
      id: number;
      kind: "error";
      message: string;
      stderr: string;
      timedOut?: boolean;
      signal?: NodeJS.Signals | null;
      code?: number | null;
      started?: boolean;
      spawnError?: { message: string; code?: string } | null;
      childSpawned?: boolean;
      spawnedPid?: number;
    };

type BridgeInstance = {
  worker: Worker;
  port: MessagePort;
  control: Int32Array;
  sequence: number;
  idleSince?: number;
  closed: Promise<void>;
  unregisterExit: () => void;
  generations: WeakSet<RuntimeWorkerGeneration>;
  closing?: Promise<void>;
};

let activeBridge: BridgeInstance | undefined;

const refreshPressureSubscription = createStateWorkerMemoryPressureSubscription(
  () => Boolean(activeBridge && activeBridge.idleSince !== undefined && !activeBridge.closing),
  (critical) => {
    const bridge = activeBridge;
    if (
      bridge &&
      !bridge.closing &&
      isWorkerIdleForPressure(bridge.idleSince, critical) &&
      Atomics.compareExchange(bridge.control, 1, STATE_IDLE, STATE_RETIRED) === STATE_IDLE
    ) {
      void retireBridge(bridge);
    }
  },
);

function killLiveChild(control: Int32Array): void {
  const pid = Atomics.load(control, 2);
  if (pid > 0) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

function retireBridge(bridge: BridgeInstance): Promise<void> {
  if (bridge.closing) {
    return bridge.closing;
  }
  if (activeBridge === bridge) {
    activeBridge = undefined;
  }
  bridge.idleSince = undefined;
  refreshPressureSubscription();
  Atomics.store(bridge.control, 1, STATE_RETIRED);
  bridge.worker.ref();
  bridge.closing = (async () => {
    try {
      bridge.port.postMessage({ type: "close" }, []);
    } catch {}
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        bridge.closed,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            killLiveChild(bridge.control);
            void bridge.worker.terminate().catch(() => undefined);
            resolve();
          }, BRIDGE_CLOSE_TIMEOUT_MS);
          timer.unref();
        }),
      ]);
    } finally {
      clearTimeout(timer);
      bridge.worker.unref();
      bridge.unregisterExit();
      try {
        bridge.port.close();
      } catch {}
    }
  })();
  return bridge.closing;
}

function createBridge(): BridgeInstance {
  const relayUrl = resolveRuntimeProcessEntrypointUrl("sqliteReadOnlySyncRelay");
  const { port1, port2 } = new MessageChannel();
  const sharedBuffer = new SharedArrayBuffer(12);
  const control = new Int32Array(sharedBuffer);
  const worker = runInDetachedAsyncContext(
    () =>
      new Worker(relayUrl, {
        execArgv: resolveRuntimeWorkerThreadExecArgv(relayUrl),
        workerData: { port: port2, control },
        transferList: [port2],
      }),
  );
  worker.unref();
  port1.unref();

  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const unregisterExit = registerProcessExitCleanup(() => {
    Atomics.store(control, 1, STATE_RETIRED);
    killLiveChild(control);
  });

  const bridge: BridgeInstance = {
    worker,
    port: port1,
    control,
    sequence: 0,
    closed,
    unregisterExit,
    generations: new WeakSet(),
  };

  worker.once("error", () => {
    Atomics.store(control, 1, STATE_RETIRED);
    Atomics.notify(control, 0, 1);
  });
  worker.once("exit", () => {
    Atomics.store(bridge.control, 1, STATE_RETIRED);
    Atomics.notify(bridge.control, 0, 1);
    bridge.idleSince = undefined;
    if (activeBridge === bridge) {
      activeBridge = undefined;
    }
    refreshPressureSubscription();
    unregisterExit();
    try {
      port1.close();
    } catch {}
    resolveClosed();
  });

  void retainSnapshotWork(closed, () => {
    void retireBridge(bridge);
  });

  return bridge;
}

function claimBridge(runtimeGeneration?: RuntimeWorkerGeneration): BridgeInstance {
  for (;;) {
    let bridge = activeBridge;
    if (!bridge) {
      bridge = createBridge();
      activeBridge = bridge;
    }
    const previous = Atomics.compareExchange(bridge.control, 1, STATE_IDLE, STATE_BUSY);
    if (previous === STATE_IDLE) {
      bridge.idleSince = undefined;
      refreshPressureSubscription();
      if (runtimeGeneration && !bridge.generations.has(runtimeGeneration)) {
        bridge.generations.add(runtimeGeneration);
        runtimeGeneration.retain(bridge, async () => () => retireBridge(bridge));
      }
      return bridge;
    }
    if (activeBridge === bridge) {
      activeBridge = undefined;
    }
    void retireBridge(bridge);
  }
}

export function runSqliteReadOnlySyncBridge(params: {
  pathname: string;
  args: string[];
  sessionArgv: string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  timeoutErrorMessage: string;
  runtimeGeneration?: RuntimeWorkerGeneration;
}): {
  output: SqliteReadOnlyWorkerOutput;
  runtimeCheck: {
    error?: Error;
    stderr: string;
    signal: NodeJS.Signals | null;
    started: boolean;
  };
} {
  const processCwd = tryProcessCwd();
  const adjustOomScore = shouldAdjustChildOomScore({ env: params.env });
  const sessionArgv = params.sessionArgv.includes(SQLITE_READONLY_SESSION_READY_ARG)
    ? [...params.sessionArgv]
    : [...params.sessionArgv, SQLITE_READONLY_SESSION_READY_ARG];
  const launch: SyncRelayLaunch = {
    executable: process.execPath,
    argv: sessionArgv,
    cwd: processCwd ?? tmpdir(),
    inheritCwd: processCwd !== undefined,
    adjustOomScore,
    env: params.env,
  };
  const recordSpawn = prepareChildProcessSpawnRecorder(
    launch.executable,
    launch.argv,
    "sqlite.session.native",
  );
  const bridge = claimBridge(params.runtimeGeneration);
  const id = ++bridge.sequence;
  const previousCompleted = Atomics.load(bridge.control, 0);
  const retireAfterReply =
    !getSqliteRuntimeCapabilities().explicitSqliteCloseReleasesNativeResources;

  try {
    bridge.port.postMessage(
      {
        type: "request",
        id,
        launch,
        args: params.args,
        timeoutMs: params.timeoutMs,
        retireAfterReply,
      },
      [],
    );
  } catch (error) {
    void retireBridge(bridge);
    const launchError = error instanceof Error ? error : new Error(String(error));
    return {
      output: {
        kind: "launch-failed",
        error: new Error(
          `SQLite read-only worker failed to start for ${params.pathname}: ${launchError.message}`,
          { cause: launchError },
        ),
      },
      runtimeCheck: {
        error: launchError,
        stderr: "",
        signal: null,
        started: false,
      },
    };
  }

  const deadline = Date.now() + params.timeoutMs + BRIDGE_WAIT_HEADROOM_MS;
  while (Atomics.load(bridge.control, 0) !== id) {
    if (Atomics.load(bridge.control, 1) === STATE_RETIRED) {
      void retireBridge(bridge);
      const exitedError = new Error(
        `SQLite read-only sync relay exited unexpectedly for ${params.pathname}`,
      );
      return {
        output: { kind: "launch-failed", error: exitedError },
        runtimeCheck: { error: exitedError, stderr: "", signal: null, started: false },
      };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      killLiveChild(bridge.control);
      void bridge.worker.terminate().catch(() => undefined);
      void retireBridge(bridge);
      const timeoutError = Object.assign(new Error(params.timeoutErrorMessage), {
        code: "ETIMEDOUT",
      });
      return {
        output: { kind: "launch-failed", error: timeoutError },
        runtimeCheck: { error: timeoutError, stderr: "", signal: "SIGKILL", started: false },
      };
    }
    Atomics.wait(bridge.control, 0, previousCompleted, remaining);
  }

  const received = receiveMessageOnPort(bridge.port);
  const reply = received?.message as SyncRelayReply | undefined;
  if (reply?.childSpawned) {
    recordSpawn?.();
    if (adjustOomScore && reply.spawnedPid !== undefined) {
      raiseChildOomScoreInBackground(reply.spawnedPid);
    }
  }
  if (Atomics.compareExchange(bridge.control, 1, STATE_BUSY, STATE_IDLE) === STATE_BUSY) {
    bridge.idleSince = performance.now();
    refreshPressureSubscription();
  }

  if (!reply || reply.id !== id) {
    void retireBridge(bridge);
    return {
      output: {
        kind: "launched",
        stdout: "",
        stderr: "",
        status: null,
        failure: "returned an unexpected response",
      },
      runtimeCheck: { stderr: "", signal: null, started: false },
    };
  }

  if (reply.kind === "result") {
    return {
      output: {
        kind: "launched",
        stdout: JSON.stringify(reply.result),
        stderr: reply.stderr,
        status: 0,
      },
      runtimeCheck: {
        stderr: reply.stderr,
        signal: null,
        started: true,
      },
    };
  }

  if (reply.timedOut) {
    const timeoutError = Object.assign(new Error(params.timeoutErrorMessage), {
      code: "ETIMEDOUT",
    });
    return {
      output: { kind: "launch-failed", error: timeoutError },
      runtimeCheck: {
        error: timeoutError,
        stderr: reply.stderr,
        signal: reply.signal ?? "SIGKILL",
        started: reply.started === true,
      },
    };
  }

  if (reply.spawnError) {
    const spawnError = Object.assign(new Error(reply.spawnError.message), {
      code: reply.spawnError.code,
    });
    return {
      output: {
        kind: "launch-failed",
        error: new Error(
          `SQLite read-only worker failed to start for ${params.pathname}: ${spawnError.message}`,
          { cause: spawnError },
        ),
      },
      runtimeCheck: {
        error: spawnError,
        stderr: reply.stderr,
        signal: reply.signal ?? null,
        started: false,
      },
    };
  }

  return {
    output: {
      kind: "launched",
      stdout: "",
      stderr: reply.stderr,
      status: reply.code ?? null,
      failure: reply.message,
    },
    runtimeCheck: {
      stderr: reply.stderr,
      signal: reply.signal ?? null,
      started: reply.started === true,
    },
  };
}
