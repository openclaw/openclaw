import fs from "node:fs/promises";
import {
  TUNNEL_CHECK_ARG,
  TUNNEL_EXIT_KEY_MISMATCH,
  TUNNEL_EXIT_KEY_MISSING,
  TUNNEL_EXIT_KEY_REFUSED,
  TUNNEL_EXIT_UNAVAILABLE,
  TUNNEL_STAGE_ARG,
  type GatewayToTunnelMessage,
  type TunnelStageMessage,
  type TunnelStartMessage,
  type TunnelToGatewayMessage,
} from "../tunnel-ipc.js";
import { loadIrohBinding, type IrohBinding, type IrohEndpoint } from "./addon.js";
import { createBrowserChannelBridge } from "./browser-channel.js";
import {
  ed25519PublicKeyHex,
  KeyFileRefusedError,
  loadBoundKey,
  loadKeyFile,
  loadOrCreateEndpointKey,
  logFingerprint,
} from "./keyfile.js";
import { nextRelayState, type RelayState } from "./relay-state.js";
import { BROWSER_CHANNEL_ALPN_BYTES, IngressServer, TUNNEL_ALPN_BYTES } from "./server.js";

function log(message: string): void {
  process.stdout.write(`${message}\n`);
}

function send(message: TunnelToGatewayMessage): void {
  process.send?.(message);
}

const owned: { endpoint?: IrohEndpoint; server?: IngressServer; stopping: boolean } = {
  stopping: false,
};

async function stop(code: number): Promise<void> {
  if (owned.stopping) {
    return;
  }
  owned.stopping = true;
  process.exitCode = code;
  try {
    await (owned.server ? owned.server.shutdown() : owned.endpoint?.close());
  } finally {
    process.removeAllListeners("message");
    process.removeAllListeners("disconnect");
    if (process.connected) {
      process.disconnect?.();
    }
  }
}

async function loadEndpointKey(start: TunnelStartMessage) {
  if (!start.expectedEndpointKey) {
    return loadOrCreateEndpointKey(start.keyPath);
  }
  const loaded = await loadBoundKey(start.keyPath, start.expectedEndpointKey.replace(/^iroh:/, ""));
  if ("refused" in loaded) {
    return loaded;
  }
  if (loaded.promoted) {
    log("promoted the staged endpoint key the binding names");
  }
  return { key: loaded.key, created: false };
}

async function serve(
  binding: IrohBinding,
  start: TunnelStartMessage,
  takeOver: (handle: (message: GatewayToTunnelMessage) => void) => void,
) {
  const browserChannel: unknown = start.browserChannel;
  if (browserChannel !== undefined && browserChannel !== true) {
    throw new Error("Invalid browser channel mode");
  }
  const bridge = start.browserChannel
    ? createBrowserChannelBridge((message) => {
        if (process.connected) {
          send(message);
        }
      })
    : undefined;
  let loaded: Awaited<ReturnType<typeof loadEndpointKey>>;
  try {
    loaded = await loadEndpointKey(start);
  } catch (error) {
    // SAFETY: the key file helpers throw only Error instances (fs errors and KeyFileRefusedError).
    log(`key refused: ${(error as Error).message}`);
    await stop(error instanceof KeyFileRefusedError ? TUNNEL_EXIT_KEY_REFUSED : 1);
    return;
  }
  if ("refused" in loaded) {
    log(`key refused: ${loaded.refused}`);
    await stop(
      loaded.refused === "keys_missing" ? TUNNEL_EXIT_KEY_MISSING : TUNNEL_EXIT_KEY_MISMATCH,
    );
    return;
  }
  const { key, created } = loaded;
  let endpoint: IrohEndpoint;
  try {
    endpoint = await binding.bind({
      secretKey: key,
      relayUrl: start.relayUrl,
      ...(start.relayUrls ? { relayUrls: start.relayUrls } : {}),
      alpns: [bridge ? BROWSER_CHANNEL_ALPN_BYTES : TUNNEL_ALPN_BYTES],
      ...(start.bindAddr ? { bindAddr: start.bindAddr } : {}),
    });
  } finally {
    key.fill(0);
  }
  owned.endpoint = endpoint;
  if (owned.stopping) {
    await endpoint.close();
    return;
  }
  const server = new IngressServer({
    endpoint,
    answerBrowserChannel: bridge?.answerBrowserChannel,
    target: { socketPath: start.ingress.socketPath },
    proxyToken: start.ingress.proxyToken,
    forwardedProto: start.forwardedProto,
    log,
    onConnectionsChanged: (connections) =>
      send({ type: "state", relayOnline, connections, relayDenied, relayError, relayUrl }),
  });
  let relayUrl = start.relayUrl;
  let relayOnline = false;
  let relayDenied: string | null = null;
  let relayError: string | null = null;
  const report = () =>
    send({
      type: "state",
      relayOnline,
      connections: server.connectionCount(),
      relayDenied,
      relayError,
      relayUrl,
    });
  followHomeRelay(endpoint, ({ online, denied, error, url }) => {
    if (denied !== null && relayDenied === null) {
      log(`relay refused this endpoint: ${denied}`);
    } else if (online && !relayOnline) {
      log("relay online");
    }
    if (error && error !== relayError) {
      log(error);
    }
    relayError = error ?? null;
    relayUrl = url ?? relayUrl;
    relayOnline = online;
    relayDenied = denied;
    report();
  });

  const handle = (message: GatewayToTunnelMessage) => {
    if (message.type === "membership") {
      server.setMembership(message.admitted);
    } else if (
      message.type === "channel-accepted" ||
      message.type === "channel-refused" ||
      message.type === "channel-challenge"
    ) {
      bridge?.receive(message);
    } else if (message.type === "ping") {
      send({ type: "pong", id: message.id, rssBytes: process.memoryUsage.rss() });
    }
  };
  takeOver(handle);

  owned.server = server;
  process.on("SIGTERM", () => void stop(0));
  process.on("SIGINT", () => void stop(0));
  const endpointId = endpoint.id();
  log(`iroh tunnel up: server=${logFingerprint(endpointId)} key=${created ? "created" : "loaded"}`);
  send({
    type: "ready",
    endpointKey: `iroh:${endpointId}`,
    relayUrl: start.relayUrl,
    directAddrs: endpoint.boundSockets(),
    keyCreated: created,
  });
  await server.run();
}

function followHomeRelay(endpoint: IrohEndpoint, onChange: (state: RelayState) => void): void {
  void endpoint.watchHomeRelay().then(async (watcher) => {
    let state: RelayState = { online: false, denied: null, error: null };
    for (let list = await watcher.next(); list; list = await watcher.next()) {
      const next = nextRelayState(state, list);
      if (
        next.online !== state.online ||
        next.denied !== state.denied ||
        next.error !== state.error ||
        next.url !== state.url
      ) {
        state = next;
        onChange(state);
      }
    }
  });
}

async function stage(message: TunnelStageMessage): Promise<void> {
  try {
    if (message.type === "discard") {
      const key = await loadKeyFile(message.keyPath);
      const held = key ? `iroh:${ed25519PublicKeyHex(key)}` : null;
      key?.fill(0);
      if (held && held !== message.keep) {
        await fs.rm(message.keyPath, { force: true });
      }
      send({ type: "staged", endpointKey: held === message.keep ? held : null });
    } else {
      const { key } = await loadOrCreateEndpointKey(message.keyPath);
      send({ type: "staged", endpointKey: `iroh:${ed25519PublicKeyHex(key)}` });
      key.fill(0);
    }
  } catch (error) {
    log(`stage refused: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = error instanceof KeyFileRefusedError ? TUNNEL_EXIT_KEY_REFUSED : 1;
  }
  process.disconnect?.();
}

function main(): void {
  if (process.argv.includes(TUNNEL_STAGE_ARG)) {
    process.once("message", (message: TunnelStageMessage) => {
      void stage(message);
    });
    return;
  }
  let binding: IrohBinding;
  try {
    binding = loadIrohBinding();
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    process.exitCode = TUNNEL_EXIT_UNAVAILABLE;
    return;
  }
  if (process.argv.includes(TUNNEL_CHECK_ARG)) {
    return;
  }
  process.on("disconnect", () => void stop(0));
  const pending: GatewayToTunnelMessage[] = [];
  let handler: ((message: GatewayToTunnelMessage) => void) | undefined;
  let started = false;
  const takeOver = (handle: (message: GatewayToTunnelMessage) => void) => {
    handler = handle;
    pending.splice(0).forEach(handle);
  };
  process.on("message", (message: GatewayToTunnelMessage) => {
    if (handler) {
      handler(message);
      return;
    }
    if (message.type !== "start" || started) {
      pending.push(message);
      return;
    }
    started = true;
    serve(binding, message, takeOver).catch((error: unknown) => {
      log(`fatal: ${(error instanceof Error ? error.message : String(error)).split("\n")[0]}`);
      void stop(1);
    });
  });
}

main();
