import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import os from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { canAccess } from "../../infra/path-existence.js";
import { resolveRuntimeWorkerEnv } from "../../infra/runtime-worker-url.js";
import { createTunnelChannelOwner, type BrowserChannelOwner } from "./tunnel-channel-owner.js";
import type { BoundKeyRefusal } from "./tunnel-child/keyfile.js";
import {
  parseTunnelToGatewayMessage,
  TUNNEL_EXIT_KEY_MISMATCH,
  TUNNEL_EXIT_KEY_MISSING,
  TUNNEL_EXIT_KEY_REFUSED,
  TUNNEL_EXIT_UNAVAILABLE,
  type GatewayToTunnelMessage,
  type TunnelReadyMessage,
  type TunnelStartMessage,
} from "./tunnel-ipc.js";

export type TunnelSupervisorTuning = {
  backoffInitialMs: number;
  backoffMaxMs: number;
  healthyResetMs: number;
  crashLoopAfter: number;
  readyTimeoutMs: number;
  pingIntervalMs: number;
  pingTimeoutMs: number;
  shutdownGraceMs: number;
  maxRssBytes: number;
  niceIncrement: number;
  unavailableRetryMs: number;
};

const DEFAULT_TUNNEL_SUPERVISOR_TUNING: TunnelSupervisorTuning = {
  backoffInitialMs: 1_000,
  backoffMaxMs: 30_000,
  healthyResetMs: 60_000,
  crashLoopAfter: 5,
  get readyTimeoutMs() {
    return resolveTimeoutMs("gateway.tunnel-supervisor.ready", 30_000);
  },
  pingIntervalMs: 5_000,
  get pingTimeoutMs() {
    return resolveTimeoutMs("gateway.tunnel-supervisor.ping", 15_000);
  },
  get shutdownGraceMs() {
    return resolveTimeoutMs("gateway.tunnel-supervisor.shutdown-grace", 2_000);
  },
  maxRssBytes: 512 * 1024 * 1024,
  niceIncrement: 10,
  unavailableRetryMs: 60_000,
};

export type TunnelSupervisorStatus =
  | { state: "stopped" }
  | { state: "starting"; restarts: number }
  | {
      state: "running";
      endpointKey: string;
      relayUrl: string;
      relayOnline: boolean;
      relayDenied: string | null;
      relayError?: string | null;
      connections: number;
      restarts: number;
    }
  | {
      state: "backoff";
      retryInMs: number;
      restarts: number;
      crashLooping: boolean;
      lastExit: string;
    }
  | { state: "unavailable"; reason: string; retryInMs?: number }
  | { state: "key_refused"; reason: BoundKeyRefusal };

export type TunnelChildLaunch = { entry: URL; execArgv: string[] };

type SupervisorLogger = { info: (message: string) => void; warn: (message: string) => void };

export function createTunnelSupervisor(params: {
  launch: TunnelChildLaunch;
  answerBrowserChannel?: BrowserChannelOwner;
  startMessage: () => TunnelStartMessage;
  log: SupervisorLogger;
  env?: NodeJS.ProcessEnv;
  tuning?: Partial<TunnelSupervisorTuning>;
  onReady?: (ready: TunnelReadyMessage) => void;
  onStatus?: (status: TunnelSupervisorStatus) => void;
}) {
  const tuning = { ...DEFAULT_TUNNEL_SUPERVISOR_TUNING, ...params.tuning };
  let status: TunnelSupervisorStatus = { state: "stopped" };
  let child: ChildProcess | undefined;
  let currentChannels: ReturnType<typeof createTunnelChannelOwner> | undefined;
  let launching: Promise<void> | undefined;
  let wanted = false;
  let failures = 0;
  let restarts = 0;
  let retryTimer: NodeJS.Timeout | undefined;
  let lastMembership: GatewayToTunnelMessage | undefined;

  const setStatus = (next: TunnelSupervisorStatus) => {
    status = next;
    params.onStatus?.(next);
  };

  const backoffMs = () =>
    Math.min(tuning.backoffMaxMs, tuning.backoffInitialMs * 2 ** Math.max(0, failures - 1));

  const scheduleRestart = (lastExit: string, immediate: boolean) => {
    if (!wanted) {
      setStatus({ state: "stopped" });
      return;
    }
    const retryInMs = immediate ? 0 : backoffMs();
    setStatus({
      state: "backoff",
      retryInMs,
      restarts,
      crashLooping: failures >= tuning.crashLoopAfter,
      lastExit,
    });
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      launch();
    }, retryInMs);
    retryTimer.unref();
  };

  const launchChild = async () => {
    const entryPath = fileURLToPath(params.launch.entry);
    const exists = await canAccess(entryPath);
    if (!wanted) {
      return;
    }
    if (!exists) {
      wanted = false;
      setStatus({
        state: "unavailable",
        reason: "tunnel child entry is missing from this install",
      });
      return;
    }
    setStatus({ state: "starting", restarts });
    const proc = fork(entryPath, [], {
      execArgv: params.launch.execArgv,
      env: resolveRuntimeWorkerEnv(params.launch.entry, params.env ?? process.env),
      serialization: "advanced",
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child = proc;
    const channels = params.answerBrowserChannel
      ? createTunnelChannelOwner(params.answerBrowserChannel, (reply) => send(proc, reply))
      : undefined;
    currentChannels = channels;
    lowerPriority(proc, tuning.niceIncrement);
    pipeLines(proc, params.log);

    const startedAt = Date.now();
    let ready = false;
    let recycling = false;
    let lastPongAt = Date.now();
    let pingId = 0;
    const timers: NodeJS.Timeout[] = [];
    const addTimer = (timer: NodeJS.Timeout) => {
      timer.unref();
      timers.push(timer);
    };

    const terminate = () => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        return;
      }
      proc.kill("SIGTERM");
      addTimer(setTimeout(() => proc.kill("SIGKILL"), tuning.shutdownGraceMs));
    };

    addTimer(
      setTimeout(() => {
        if (!ready) {
          params.log.warn("openclaw-id: tunnel child did not become ready; killing it");
          proc.kill("SIGKILL");
        }
      }, tuning.readyTimeoutMs),
    );
    addTimer(
      setInterval(() => {
        if (!ready) {
          return;
        }
        if (Date.now() - lastPongAt > tuning.pingTimeoutMs) {
          params.log.warn("openclaw-id: tunnel child stopped answering health pings; killing it");
          proc.kill("SIGKILL");
          return;
        }
        send(proc, { type: "ping", id: ++pingId });
      }, tuning.pingIntervalMs),
    );

    proc.on("message", (raw) => {
      const message = parseTunnelToGatewayMessage(raw);
      if (!message) {
        return;
      }
      if (
        message.type === "channel-hello" ||
        message.type === "channel-response" ||
        message.type === "channel-cancel"
      ) {
        if (ready && wanted && proc === child && channels) {
          void channels.receive(message);
        }
        return;
      }
      if (message.type === "ready") {
        ready = true;
        lastPongAt = Date.now();
        setStatus({
          state: "running",
          endpointKey: message.endpointKey,
          relayUrl: message.relayUrl,
          relayOnline: false,
          relayDenied: null,
          relayError: null,
          connections: 0,
          restarts,
        });
        if (lastMembership) {
          send(proc, lastMembership);
        }
        params.onReady?.(message);
        return;
      }
      if (message.type === "pong") {
        lastPongAt = Date.now();
        if (message.rssBytes > tuning.maxRssBytes && !recycling) {
          recycling = true;
          params.log.warn(
            `openclaw-id: tunnel child RSS ${Math.round(message.rssBytes / 1048576)} MB is over the limit; restarting it`,
          );
          terminate();
        }
        return;
      }
      if (message.type === "state" && status.state === "running") {
        setStatus({
          ...status,
          relayUrl: message.relayUrl ?? status.relayUrl,
          relayOnline: message.relayOnline,
          relayDenied: message.relayDenied ?? null,
          relayError: message.relayError ?? null,
          connections: message.connections,
        });
      }
    });

    proc.once("error", (error) => {
      params.log.warn(`openclaw-id: tunnel child error: ${error.message}`);
    });

    proc.once("exit", (code, signal) => {
      for (const timer of timers) {
        clearTimeout(timer);
      }
      channels?.clear();
      if (child === proc) {
        currentChannels = undefined;
        child = undefined;
      }
      const lastExit = signal ? `signal ${signal}` : `exit code ${code}`;
      if (code === TUNNEL_EXIT_UNAVAILABLE && wanted) {
        setStatus({
          state: "unavailable",
          reason: "iroh transport is unavailable on this platform",
          retryInMs: tuning.unavailableRetryMs,
        });
        params.log.warn(
          "openclaw-id: iroh transport unavailable; remote access is off, the Gateway keeps running",
        );
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          launch();
        }, tuning.unavailableRetryMs);
        retryTimer.unref();
        return;
      }
      if (code === TUNNEL_EXIT_KEY_MISSING || code === TUNNEL_EXIT_KEY_MISMATCH) {
        wanted = false;
        const reason = code === TUNNEL_EXIT_KEY_MISSING ? "keys_missing" : "key_mismatch";
        setStatus({ state: "key_refused", reason });
        params.log.warn(
          `openclaw-id: endpoint key refused (${reason}); remote access is off, the Gateway keeps running. Restore the original key file, then restart the Gateway`,
        );
        return;
      }
      if (code === TUNNEL_EXIT_KEY_REFUSED) {
        wanted = false;
        setStatus({ state: "unavailable", reason: "endpoint key file is unsafe or corrupt" });
        params.log.warn(
          "openclaw-id: endpoint key refused; fix or remove the key file (a new key re-links every device)",
        );
        return;
      }
      if (!wanted) {
        setStatus({ state: "stopped" });
        return;
      }
      restarts += 1;
      if (recycling) {
        failures = 0;
      } else if (ready && Date.now() - startedAt >= tuning.healthyResetMs) {
        failures = 1;
      } else {
        failures += 1;
      }
      if (!recycling) {
        params.log.warn(`openclaw-id: tunnel child exited (${lastExit}); restarting`);
      }
      scheduleRestart(lastExit, recycling);
    });

    send(proc, { ...params.startMessage(), browserChannel: channels ? true : undefined });
  };

  const launch = () => {
    launching = launchChild().catch((error: unknown) => {
      wanted = false;
      setStatus({ state: "unavailable", reason: String(error) });
    });
  };

  return {
    resolveChannel(id: number, peerKey: string) {
      return wanted ? currentChannels?.resolve(id, peerKey) : undefined;
    },
    start(): void {
      if (wanted) {
        return;
      }
      wanted = true;
      failures = 0;
      launch();
    },
    pushMembership(seq: number, admitted: string[]): void {
      lastMembership = { type: "membership", seq, admitted };
      if (child && status.state === "running") {
        send(child, lastMembership);
      }
    },
    async stop(): Promise<void> {
      wanted = false;
      currentChannels?.clear();
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = undefined;
      }
      await launching;
      const proc = child;
      if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
        setStatus({ state: "stopped" });
        return;
      }
      const exited = once(proc, "exit");
      proc.kill("SIGTERM");
      const killTimer = setTimeout(() => proc.kill("SIGKILL"), tuning.shutdownGraceMs);
      await exited;
      clearTimeout(killTimer);
    },
    status(): TunnelSupervisorStatus {
      return status;
    },
  };
}

export type TunnelSupervisor = ReturnType<typeof createTunnelSupervisor>;

function send(proc: ChildProcess, message: GatewayToTunnelMessage): void {
  if (proc.connected) {
    proc.send(message, (error) => {
      void error;
    });
  }
}

function lowerPriority(proc: ChildProcess, increment: number): void {
  if (proc.pid === undefined) {
    return;
  }
  try {
    os.setPriority(proc.pid, Math.min(19, os.getPriority() + increment));
  } catch {}
}

function pipeLines(proc: ChildProcess, log: SupervisorLogger): void {
  for (const [stream, write] of [
    [proc.stdout, log.info],
    [proc.stderr, log.warn],
  ] as const) {
    if (stream) {
      createInterface({ input: stream }).on("line", (line) => write(`tunnel: ${line}`));
    }
  }
}
