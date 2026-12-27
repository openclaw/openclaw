import path from "node:path";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { withTimeout } from "../../infra/fs-safe.js";
import { registerSecretValueForRedaction } from "../../logging/secret-redaction-registry.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type {
  WorkerDesktopApp,
  WorkerDesktopEndpoint,
  WorkerSshEndpoint,
} from "../../plugins/types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  createDesktopSessionRegistry,
  DesktopSessionStaleOwnerError,
  DesktopSessionStoppedError,
  type DesktopSessionRegistry,
} from "../desktop/session-registry.js";
import { isSuccess } from "./bootstrap-command.js";
import {
  prepareWorkerSsh,
  type PreparedWorkerSsh,
  type WorkerSshIdentityResolver,
  workerSshCommandOptions,
  workerSshCommandPrefix,
  workerSshOptions,
  workerSshRemoteCommand,
} from "./ssh.js";
import { joinWorkerTunnelStops } from "./tunnel-contract.js";
import {
  type WorkerSshProcess,
  type WorkerSshRunner,
  workerSshProcessError,
  WORKER_TUNNEL_READY_MARKER,
} from "./tunnel-ssh-runner.js";

const PASSWORD_READ_TIMEOUT_MS = 20_000;
const getAppLaunchTimeoutMs = () => resolveTimeoutMs("gateway.app-launch", 30_000);
const log = createSubsystemLogger("gateway/desktop");

type DesktopAcquireRequest = {
  environmentId: string;
  ownerEpoch: number;
  ssh: WorkerSshEndpoint;
  desktop: WorkerDesktopEndpoint;
  resolveIdentity: WorkerSshIdentityResolver;
};

type DesktopAcquireResult = Awaited<ReturnType<DesktopSessionRegistry["acquire"]>>;

type DesktopAppLaunchEntry = {
  environmentId: string;
  ownerEpoch: number;
  abortController: AbortController;
  operation: Promise<void>;
};

class WorkerDesktopUnsupportedError extends Error {
  readonly code = "unsupported_platform";

  constructor(operation = "desktop observe") {
    super(`${operation} is not supported on Windows gateway hosts`);
    this.name = "WorkerDesktopUnsupportedError";
  }
}

function desktopSshCommand(prepared: PreparedWorkerSsh, argv: readonly string[]): string[] {
  return [
    ...workerSshCommandPrefix(prepared),
    "--",
    prepared.sshTarget,
    workerSshRemoteCommand(argv),
  ];
}

export function createWorkerDesktopTunnels(deps: {
  runner: WorkerSshRunner;
  registry?: DesktopSessionRegistry;
}) {
  const platform = process.platform;
  const sessions = deps.registry ?? createDesktopSessionRegistry();
  const appLaunches = new Map<string, DesktopAppLaunchEntry>();

  const stopAppLaunches = async (
    matches: (entry: DesktopAppLaunchEntry) => boolean,
    reason: "stopped" | "replaced",
  ): Promise<void> => {
    const matching = [...appLaunches.values()].filter(matches);
    for (const entry of matching) {
      entry.abortController.abort(new Error(`Worker desktop app launch owner ${reason}`));
    }
    await Promise.allSettled(matching.map((entry) => entry.operation));
  };

  const stopReplacedAppLaunches = (environmentId: string, ownerEpoch: number) =>
    stopAppLaunches(
      (entry) => entry.environmentId === environmentId && entry.ownerEpoch < ownerEpoch,
      "replaced",
    );

  async function acquire(request: DesktopAcquireRequest): Promise<DesktopAcquireResult> {
    if (request.desktop.username) {
      throw new Error(
        "Managed desktop account authentication requires the worker node transport; reprovision with node enrollment",
      );
    }
    if (platform === "win32") {
      throw new WorkerDesktopUnsupportedError();
    }
    let prepared: PreparedWorkerSsh | undefined;
    let child: WorkerSshProcess | undefined;
    let stopRequested = false;

    const start = async (
      isCurrent: () => boolean,
      stopOwner: () => Promise<void>,
    ): Promise<DesktopAcquireResult> => {
      const assertCurrent = () => {
        if (
          !isCurrent() ||
          !sessions.isOwnerEpochCurrent(request.environmentId, request.ownerEpoch)
        ) {
          throw new Error("Worker desktop tunnel stopped before connecting");
        }
      };
      assertCurrent();
      prepared = await prepareWorkerSsh({
        assertCurrent,
        ssh: request.ssh,
        pinnedHostKey: request.ssh.hostKey,
        resolveIdentity: request.resolveIdentity,
        temporaryDirectoryPrefix: "/tmp/openclaw-worker-desktop-",
      });
      assertCurrent();
      const localSocketPath = path.join(path.dirname(prepared.knownHostsPath), "desktop.sock");
      child = deps.runner.start(
        [
          "ssh",
          ...workerSshOptions(prepared, { forwarding: "explicit" }),
          "-a",
          "-x",
          "-T",
          "-N",
          "-n",
          "-o",
          "PermitLocalCommand=yes",
          "-o",
          `LocalCommand=printf '${WORKER_TUNNEL_READY_MARKER}\\n'`,
          "-o",
          "ServerAliveInterval=15",
          "-o",
          "ServerAliveCountMax=3",
          "-o",
          "StreamLocalBindMask=0177",
          "-L",
          `${localSocketPath}:127.0.0.1:${request.desktop.port}`,
          "-p",
          String(prepared.port),
          "--",
          prepared.sshTarget,
        ],
        workerSshCommandOptions({
          timeoutMs: Number.MAX_SAFE_INTEGER,
        }),
      );
      void child.exited.then(({ code, signal }) => {
        try {
          log.info("desktop SSH tunnel exited", { code, signal, stopRequested });
        } catch {}
        void stopOwner();
      });
      await child.ready;
      assertCurrent();
      let vncPassword: string | undefined;
      if (request.desktop.passwordFilePath) {
        const result = await deps.runner.run(
          desktopSshCommand(prepared, ["cat", request.desktop.passwordFilePath]),
          workerSshCommandOptions({
            timeoutMs: resolveTimeoutMs("gateway.password-read", PASSWORD_READ_TIMEOUT_MS),
          }),
        );
        assertCurrent();
        if (!isSuccess(result)) {
          throw workerSshProcessError(result.stderr);
        }
        vncPassword = result.stdout.replace(/(?:\r?\n)+$/u, "");
        if (!vncPassword) {
          throw new Error("Worker desktop password file is empty");
        }
        registerSecretValueForRedaction(vncPassword);
      }
      return {
        attachment: { kind: "unix-socket", socketPath: localSocketPath },
        ...(vncPassword ? { vncPassword } : {}),
      };
    };

    try {
      sessions.claimOwnerEpoch(request.environmentId, request.ownerEpoch);
      const acquiring = sessions.acquire({
        sourceKey: request.environmentId,
        ownerEpoch: request.ownerEpoch,
        start: async (isCurrent, stopOwner) => {
          await fencing;
          return await start(isCurrent, stopOwner);
        },
        teardown: async () => {
          stopRequested = true;
          await child?.stop();
        },
        dispose: async () => {
          await prepared?.dispose();
        },
      });
      const fencing = stopReplacedAppLaunches(request.environmentId, request.ownerEpoch);
      await joinWorkerTunnelStops([acquiring.then(() => undefined), fencing]);
      return await acquiring;
    } catch (error) {
      if (error instanceof DesktopSessionStaleOwnerError) {
        throw new Error("Worker desktop owner epoch is stale", { cause: error });
      }
      if (error instanceof DesktopSessionStoppedError) {
        throw new Error("Worker desktop tunnel stopped before connecting", { cause: error });
      }
      throw error;
    }
  }

  function launchApp(request: {
    environmentId: string;
    ownerEpoch: number;
    ssh: WorkerSshEndpoint;
    app: WorkerDesktopApp;
    resolveIdentity: WorkerSshIdentityResolver;
  }): Promise<void> {
    if (platform === "win32") {
      return Promise.reject(new WorkerDesktopUnsupportedError("desktop app launch"));
    }
    let ownerAdvanced: boolean;
    try {
      ownerAdvanced = sessions.claimOwnerEpoch(request.environmentId, request.ownerEpoch);
    } catch (error) {
      if (error instanceof DesktopSessionStaleOwnerError) {
        return Promise.reject(new Error("Worker desktop owner epoch is stale", { cause: error }));
      }
      return Promise.reject(
        error instanceof Error
          ? error
          : new Error("Worker desktop owner epoch is invalid", { cause: error }),
      );
    }
    const key = `${request.environmentId}\0${request.app.id}`;
    const current = appLaunches.get(key);
    if (current?.ownerEpoch === request.ownerEpoch) {
      return current.operation;
    }
    const abortController = new AbortController();
    const assertCurrent = () => {
      abortController.signal.throwIfAborted();
      if (!sessions.isOwnerEpochCurrent(request.environmentId, request.ownerEpoch)) {
        throw new Error("Worker desktop app launch owner was replaced");
      }
    };
    const startedAtMs = Date.now();
    const { promise: startGate, resolve: startExecution } = createDeferredCore();
    const execution = (async () => {
      await startGate;
      assertCurrent();
      if (current) {
        current.abortController.abort(new Error("Worker desktop app launch owner replaced"));
        await current.operation.catch(() => undefined);
      }
      if (ownerAdvanced) {
        await joinWorkerTunnelStops([
          sessions.stopSuperseded(request.environmentId, request.ownerEpoch),
          stopReplacedAppLaunches(request.environmentId, request.ownerEpoch),
        ]);
      }
      assertCurrent();
      const prepared = await prepareWorkerSsh({
        assertCurrent,
        ssh: request.ssh,
        pinnedHostKey: request.ssh.hostKey,
        resolveIdentity: request.resolveIdentity,
        temporaryDirectoryPrefix: "openclaw-worker-desktop-app-",
      });
      try {
        assertCurrent();
        const remainingLaunchMs = Math.max(0, getAppLaunchTimeoutMs() - (Date.now() - startedAtMs));
        const result = await deps.runner.run(
          desktopSshCommand(prepared, [request.app.executablePath, ...(request.app.args ?? [])]),
          workerSshCommandOptions({
            timeoutMs: remainingLaunchMs,
            signal: abortController.signal,
          }),
        );
        if (!isSuccess(result)) {
          throw workerSshProcessError(result.stderr || result.stdout);
        }
      } finally {
        await prepared.dispose();
      }
    })();
    const timeoutError = new Error("Worker desktop app launcher timed out after 30 seconds");
    const operation = withTimeout(execution, getAppLaunchTimeoutMs(), {
      createError: () => timeoutError,
    }).catch((error: unknown) => {
      if (error === timeoutError) {
        abortController.abort(timeoutError);
      }
      throw error;
    });
    const completeEntry: DesktopAppLaunchEntry = {
      environmentId: request.environmentId,
      ownerEpoch: request.ownerEpoch,
      abortController,
      operation,
    };
    appLaunches.set(key, completeEntry);
    startExecution();
    void operation
      .finally(() => {
        if (appLaunches.get(key) === completeEntry) {
          appLaunches.delete(key);
        }
      })
      .catch(() => undefined);
    return operation;
  }

  async function stop(environmentId: string, ownerEpoch?: number): Promise<void> {
    await joinWorkerTunnelStops([
      sessions.stop(environmentId, ownerEpoch),
      stopAppLaunches(
        (entry) =>
          entry.environmentId === environmentId &&
          (ownerEpoch === undefined || entry.ownerEpoch === ownerEpoch),
        "stopped",
      ),
    ]);
  }

  async function stopAll(): Promise<void> {
    for (const entry of appLaunches.values()) {
      entry.abortController.abort(new Error("Worker desktop app launcher stopped"));
    }
    await joinWorkerTunnelStops([
      sessions.stopAll(),
      ...[...appLaunches.values()].map((entry) => entry.operation.catch(() => undefined)),
    ]);
  }

  return {
    acquire,
    attachObserver: sessions.attachObserver,
    launchApp,
    stop,
    stopAll,
  };
}
