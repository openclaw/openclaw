import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import type { Server as HttpServer } from "node:http";
import path from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import {
  isIrohEndpointKey,
  type IrohEndpointKey,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { resolveRuntimeProcessEntrypointUrl } from "../../infra/runtime-process-url.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerEnv,
} from "../../infra/runtime-worker-url.js";
import { resolvePreferredOpenClawTmpDir } from "../../infra/tmp-openclaw-dir.js";
import { startOpenClawIdIngressListener, type TunnelApiHandler } from "./ingress-listener.js";
import type { BrowserChannelOwner } from "./tunnel-channel-owner.js";
import { stagedKeyPath } from "./tunnel-child/keyfile.js";
import {
  parseTunnelToGatewayMessage,
  TUNNEL_CHECK_ARG,
  TUNNEL_EXIT_UNAVAILABLE,
  TUNNEL_STAGE_ARG,
  type TunnelStageMessage,
} from "./tunnel-ipc.js";
import { createTunnelSupervisor, type TunnelSupervisorStatus } from "./tunnel-supervisor.js";

const MAX_SOCKET_PATH = 100;

export type TunnelRuntimeSettings = {
  stateDir: string;
  relayUrl: string;
  relayUrls?: string[];
  forwardedProto: "http" | "https";
};

type RuntimeLogger = { info: (message: string) => void; warn: (message: string) => void };

function resolveTunnelPaths(stateDir: string): { keyPath: string; socketPath: string } {
  const dir = path.join(stateDir, "openclaw-id");
  const socketPath = path.join(dir, "ingress.sock");
  if (process.platform === "win32") {
    const id = createHash("sha256").update(stateDir).digest("hex").slice(0, 16);
    return {
      keyPath: path.join(dir, "endpoint.key"),
      socketPath: `\\\\.\\pipe\\openclaw-id-${id}`,
    };
  }
  if (socketPath.length <= MAX_SOCKET_PATH) {
    return { keyPath: path.join(dir, "endpoint.key"), socketPath };
  }
  const id = createHash("sha256").update(stateDir).digest("hex").slice(0, 16);
  return {
    keyPath: path.join(dir, "endpoint.key"),
    socketPath: path.join(resolvePreferredOpenClawTmpDir(), `openclaw-id-${id}`, "ingress.sock"),
  };
}

export function tunnelKeyPath(stateDir: string): string {
  return resolveTunnelPaths(stateDir).keyPath;
}

const getStageTimeoutMs = () => resolveTimeoutMs("gateway.tunnel.stage", 30_000);

async function askStageChild(message: TunnelStageMessage): Promise<string | null> {
  const entry = resolveRuntimeProcessEntrypointUrl("openclawIdTunnel");
  const child = fork(fileURLToPath(entry), [TUNNEL_STAGE_ARG], {
    env: resolveRuntimeWorkerEnv(entry, process.env),
    execArgv: resolveRuntimeWorkerArgv(entry).slice(0, -1),
    serialization: "advanced",
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  const gone = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  const answer = new Promise<string | null | undefined>((resolve) => {
    child.on("message", (raw) => {
      const reply = parseTunnelToGatewayMessage(raw);
      if (reply?.type === "staged") {
        resolve(reply.endpointKey);
      }
    });
    void gone.then(() => resolve(undefined));
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), getStageTimeoutMs());
  try {
    child.send(message, (error) => {
      if (error) {
        child.kill("SIGKILL");
      }
    });
    const endpointKey = await answer;
    if (endpointKey === undefined) {
      throw new Error(`the tunnel child could not ${message.type} the next endpoint key`);
    }
    return endpointKey;
  } finally {
    await gone;
    clearTimeout(timer);
  }
}

export async function stageEndpointKey(stateDir: string): Promise<IrohEndpointKey> {
  const keyPath = stagedKeyPath(tunnelKeyPath(stateDir));
  const endpointKey = await askStageChild({ type: "stage", keyPath });
  if (!isIrohEndpointKey(endpointKey)) {
    throw new Error("the tunnel child staged a malformed endpoint key");
  }
  return endpointKey;
}

export async function discardStagedEndpointKey(stateDir: string, keep: string): Promise<void> {
  await askStageChild({ type: "discard", keyPath: stagedKeyPath(tunnelKeyPath(stateDir)), keep });
}

const TRANSPORT_CHECK_FAILED =
  "The OpenClaw ID transport didn't start on the Gateway. Try again. If it keeps failing, check the Gateway log and repair the OpenClaw installation.";

/** Why the native transport can't load here, if it can't. Loads it in a child, never in the Gateway. */
export async function tunnelTransportProblem(
  warn: (message: string) => void = () => {},
): Promise<string | undefined> {
  const entry = resolveRuntimeProcessEntrypointUrl("openclawIdTunnel");
  const child = fork(fileURLToPath(entry), [TUNNEL_CHECK_ARG], {
    env: resolveRuntimeWorkerEnv(entry, process.env),
    execArgv: resolveRuntimeWorkerArgv(entry).slice(0, -1),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    timeout: getStageTimeoutMs(),
  });
  try {
    let errors = "";
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      errors += chunk.slice(0, 1000 - errors.length);
    });
    const [output, [code, signal]] = await Promise.all([
      child.stdout ? text(child.stdout) : "",
      once(child, "close"),
    ]);
    if (code === 0) {
      return undefined;
    }
    if (code === TUNNEL_EXIT_UNAVAILABLE) {
      warn(`openclaw-id: ${output.trim()}`);
      return output.includes("build:iroh")
        ? "This OpenClaw build can't run remote access yet. The Gateway log says how to add it."
        : "This OpenClaw release doesn't include remote access yet. It needs a build made from source.";
    }
    warn(
      `openclaw-id: transport check exited (code ${String(code)}, signal ${String(signal)}): ${errors.trim()}`,
    );
  } catch (error) {
    warn(`openclaw-id: transport check did not start: ${String(error)}`);
  }
  return TRANSPORT_CHECK_FAILED;
}

export async function startTunnelRuntime(params: {
  settings: TunnelRuntimeSettings;
  gatewayServer: () => HttpServer | undefined;
  membership: { seq: number; admitted: string[] };
  boundEndpointKey: () => string | undefined;
  log: RuntimeLogger;
  onStatus?: (status: TunnelSupervisorStatus) => void;
  handleApi?: TunnelApiHandler;
  answerBrowserChannel?: BrowserChannelOwner;
}) {
  const { keyPath, socketPath } = resolveTunnelPaths(params.settings.stateDir);
  const listener = await startOpenClawIdIngressListener({
    socketPath,
    gatewayServer: params.gatewayServer,
    log: params.log,
    ...(params.answerBrowserChannel
      ? { channel: (id: number, peer: string) => supervisor.resolveChannel(id, peer) }
      : { handleApi: params.handleApi }),
  });
  const entry = resolveRuntimeProcessEntrypointUrl("openclawIdTunnel");
  const supervisor = createTunnelSupervisor({
    launch: { entry, execArgv: resolveRuntimeWorkerArgv(entry).slice(0, -1) },
    answerBrowserChannel: params.answerBrowserChannel,
    startMessage: () => {
      const expectedEndpointKey = params.boundEndpointKey();
      return {
        type: "start",
        relayUrl: params.settings.relayUrl,
        ...(params.settings.relayUrls ? { relayUrls: params.settings.relayUrls } : {}),
        keyPath,
        ...(expectedEndpointKey ? { expectedEndpointKey } : {}),
        ingress: { socketPath: listener.socketPath, proxyToken: listener.proxyToken },
        forwardedProto: params.settings.forwardedProto,
      };
    },
    log: params.log,
    onStatus: params.onStatus,
    onReady: (ready) => {
      params.log.info(
        `openclaw-id: tunnel ready (${ready.keyCreated ? "new" : "existing"} endpoint key)`,
      );
    },
  });
  supervisor.pushMembership(params.membership.seq, params.membership.admitted);
  supervisor.start();
  return {
    settings: params.settings,
    supervisor,
    pushMembership(seq: number, admitted: string[]): void {
      supervisor.pushMembership(seq, admitted);
    },
    async stop(): Promise<void> {
      await supervisor.stop();
      await listener.close();
    },
  };
}

export type TunnelRuntime = Awaited<ReturnType<typeof startTunnelRuntime>>;
