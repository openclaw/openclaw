import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { registerHooks } from "node:module";
import net from "node:net";
import { Readable } from "node:stream";

const [processUrl, descriptorUrl, admissionUrl, mode] = process.argv.slice(2);
if (processUrl.endsWith(".ts")) {
  await import("../../scripts/tsx.mjs");
}
const { WORKER_PROTOCOL_FEATURES, WORKER_RPC_SET_VERSION, WORKER_PUBLIC_INGRESS_PATH } =
  await import(admissionUrl);
const { parseWorkerLaunchDescriptor } = await import(descriptorUrl);
const server = net.createServer((socket) => socket.on("error", () => {}));
await once(server.listen(0, "127.0.0.1"), "listening");
const address = server.address();
const descriptor = parseWorkerLaunchDescriptor({
  version: 4,
  connectionEndpoint: {
    kind: "websocket",
    url: `ws://127.0.0.1:${address.port}${WORKER_PUBLIC_INGRESS_PATH}`,
  },
  admission: {
    environmentId: "boot-environment",
    credential: "synthetic-boot-credential",
    sessionId: "boot-session",
    ownerEpoch: 1,
    rpcSetVersion: WORKER_RPC_SET_VERSION,
    handshake: {
      bundleHash: "a".repeat(64),
      openclawVersion: "boot-test",
      protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
    },
  },
  assignment: {
    agentId: "boot-agent",
    runId: "boot-run",
    turnId: "boot-turn",
    operationalRunInstance: { instanceId: "boot-instance", runId: "boot-run" },
    agentRuntimeIdentityToken: "synthetic-runtime-token",
    prompt: "Synthetic prompt",
    workspaceDir: process.cwd(),
    suppressPromptTranscript: false,
    initialMessages: [],
    modelRef: { provider: "fake", model: "boot-model" },
    inferenceOptions: {},
    transcript: { baseLeafId: null, nextSeq: 1 },
    liveEvents: { ackedSeq: 0, nextSeq: 1 },
    toolAuthority: { allowedToolNames: [] },
  },
});
const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
const input = mode === "managed" ? { type: "turn", turnId: "boot-turn", descriptor } : descriptor;
Object.defineProperty(process, "stdin", {
  configurable: true,
  value: Readable.from([JSON.stringify(input) + (mode === "managed" ? "\n" : "")]),
});
let transport;
const observeSocket = ({ socket }) => {
  transport = socket;
};
channel("net.client.socket").subscribe(observeSocket);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier.endsWith("/worker-command.runtime.js") ||
      specifier === "./worker-command.runtime.js"
    ) {
      assert(transport, "Transport must start before the command runtime loads");
      throw new Error("controlled shell import failure");
    }
    return next(specifier, context);
  },
});
try {
  const { runWorkerProcess } = await import(processUrl);
  await assert.rejects(
    runWorkerProcess({ connectEarly: true, managed: mode === "managed" }),
    /controlled shell import failure/,
  );
  // A failed shell import must also retire the unadopted transport.
  if (!transport.destroyed) {
    await once(transport, "close");
  }
  assert(transport.destroyed);
  process.stdout.write(`${JSON.stringify({ mode, passed: true })}\n`);
} finally {
  hooks.deregister();
  channel("net.client.socket").unsubscribe(observeSocket);
  Object.defineProperty(process, "stdin", stdin);
  server.close();
}
