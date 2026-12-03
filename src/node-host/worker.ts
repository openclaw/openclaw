/** Private JSONL worker exposing the CLI node-host runtime to the macOS app. */
import { createInterface } from "node:readline";
import { createDeferredCore } from "../shared/deferred.js";
import { VERSION } from "../version.js";
import type { NodeHostClient } from "./client.js";
import { loadNodeHostConfig } from "./config.js";
import { startNodeHostConnection } from "./connection.js";
import { openRegisteredNodeHostComputerDesktop } from "./plugin-node-host.js";
import { prepareNodeHostRuntime } from "./runtime.js";
import { ensureNodeHostStateReady } from "./startup-state-readiness.js";
import {
  NodeHostWorkerBridgeClient,
  parseNodeHostWorkerInput,
  stopNodeHostWorkerFromSignal,
} from "./worker-support.js";

function writeMessage(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function writeStderrLine(message: string): void {
  process.stderr.write(`${message}\n`);
}

export async function runNodeHostWorker(
  options: { desktopSharingEnabled?: boolean } = {},
): Promise<void> {
  const { initializeSqliteRuntimeCapabilities } = await import("../infra/bun-sqlite-library.js");
  await initializeSqliteRuntimeCapabilities();
  await ensureNodeHostStateReady();
  const nodeConfig = await loadNodeHostConfig();
  // The private app worker is a capability superset; persisted headless
  // command allowlists never apply here.
  const client = new NodeHostWorkerBridgeClient(
    writeMessage,
    openRegisteredNodeHostComputerDesktop,
  );
  const prepared = await prepareNodeHostRuntime({
    nativeDesktopComputer: (parentInvokeId, signal) =>
      client.openNativeDesktop(parentInvokeId, signal),
    installedAppsSharingEnabled: nodeConfig?.installedAppsSharing === true,
    desktopSharingEnabled: options.desktopSharingEnabled,
  });
  let stopping = false;
  const { promise: stopped, resolve: resolveStopped, reject: rejectStopped } = createDeferredCore();

  const stop = async (exitCode: number) => {
    if (stopping) {
      return;
    }
    stopping = true;
    try {
      client.close();
      const cleanup = await Promise.allSettled([runtime.close(), client.waitForDesktopCleanup()]);
      for (const result of cleanup) {
        if (result.status === "rejected") {
          throw result.reason;
        }
      }
      process.exitCode = exitCode;
      resolveStopped();
    } catch (error) {
      process.exitCode = exitCode || 1;
      rejectStopped(error);
    }
  };

  let generation = 0;
  let connected = false;
  let readySent = false;
  let workerHostingEnabled = false;
  let currentManifest = prepared.manifest;
  const runtime = startNodeHostConnection({
    prepared,
    client,
    writeStderrLine,
    onWorkerHostingChanged: (enabled) => {
      workerHostingEnabled = enabled;
      if (readySent) {
        writeMessage({ type: "worker-hosting", enabled });
      }
    },
    onManifestChanged: (manifest) => {
      currentManifest = manifest;
      if (readySent) {
        connected = false;
        client.setConnection(generation, false);
        runtime.disconnect();
        writeMessage({ type: "manifest", version: VERSION, manifest });
      }
    },
  });
  writeMessage({
    type: "ready",
    version: VERSION,
    manifest: currentManifest,
    workerHostingEnabled,
  });

  readySent = true;

  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    if (stopping) {
      return;
    }
    const message = parseNodeHostWorkerInput(line);
    if (!message) {
      writeMessage({ type: "protocol-error", error: "invalid worker request" });
      return;
    }
    if (message.type === "gateway-connection") {
      if (message.generation <= generation) {
        return;
      }
      generation = message.generation;
      connected = message.connection !== null;
      client.setConnection(generation, connected);
      runtime.disconnect();
      if (message.connection) {
        // Publication belongs to this connection, even when a supervisor update
        // originates during cleanup of an invocation from the retired route.
        const connectionGeneration = generation;
        runtime.connect(message.connection, {
          request: <T>(...args: Parameters<NodeHostClient["request"]>) =>
            client.withConnection(connectionGeneration, () => client.request<T>(...args)),
        });
      }
      return;
    }
    if (message.type === "gateway-response" || message.type === "native-desktop-response") {
      client.handleResponse(message);
      return;
    }
    if (message.type === "stop") {
      input.close();
      void stop(0);
      return;
    }
    if (!connected || message.generation !== generation) {
      return;
    }
    if (message.type === "runner-inventory-refresh") {
      runtime.refreshRunnerInventory();
      return;
    }
    if (message.type === "invoke-input") {
      runtime.handleInput(message.invokeId, message.seq, message.payloadJSON);
      return;
    }
    if (message.type === "desktop-consumer") {
      void client.handleDesktopConsumer(message);
      return;
    }
    if (message.type === "invoke-cancel") {
      if (client.cancelDesktopConsumerInvoke(message.invokeId)) {
        return;
      }
      runtime.cancel(message.invokeId);
      return;
    }
    if (message.type === "invoke") {
      void client.withConnection(generation, () => runtime.invoke(message.request));
    }
  });
  input.on("close", () => void stop(0));
  const onInterrupt = () => void stopNodeHostWorkerFromSignal(input, stop, 130);
  const onTerminate = () => void stopNodeHostWorkerFromSignal(input, stop, 143);
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  try {
    await stopped;
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    input.close();
    // The supervisor keeps its writer until this process exits. Terminal worker
    // shutdown must retire our read side rather than waiting for the parent EOF.
    process.stdin.destroy();
  }
}
