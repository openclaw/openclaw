import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { stat } from "node:fs/promises";
import nodeModule from "node:module";
import { setImmediate } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
const [mode, workspaceDir, runtimeUrl, launchDescriptorUrl, admissionUrl, websocketDataUrl] =
  process.argv.slice(2);
const { WORKER_PROTOCOL_FEATURES, WORKER_PUBLIC_INGRESS_PATH, WORKER_RPC_SET_VERSION } =
  await import(admissionUrl);
const { parseWorkerLaunchDescriptor } = await import(launchDescriptorUrl);
const { rawDataToString } = await import(websocketDataUrl);

assert(["rejected", "cancelled", "import-error", "accepted"].includes(mode));
const previousStateDir = process.env.OPENCLAW_STATE_DIR;
const previousConfigPath = process.env.OPENCLAW_CONFIG_PATH;
const names = ["embedded", "inference", "github"];
const importsStarted = new Map(names.map((name) => [name, Promise.withResolvers()]));
const importsFinished = new Map(names.map((name) => [name, Promise.withResolvers()]));
const work = [];
let preparationStarted = false;
let preparationCleaned = false;
const githubStarted = Promise.withResolvers();
let githubSignal;
let githubStartedBeforeConnect = false;
channel("net.client.socket").subscribe(() => {
  githubStartedBeforeConnect = githubSignal !== undefined;
});
process.on("worker-github:started", (signal) => {
  githubSignal = signal;
  githubStarted.resolve();
});
process.on("worker-preparation:started", () => {
  preparationStarted = true;
});
process.on("worker-preparation:cleaned", () => {
  preparationCleaned = true;
});
const importsRequested = [];
process.on("worker-import:started", (name) => importsStarted.get(name).resolve());
process.on("worker-import:finished", (name, stateDir) =>
  importsFinished.get(name).resolve(stateDir),
);
process.on("worker-import:work", (name) => work.push(name));

// The runtime, connection, abort controller, and environment cleanup remain real.
// Controlled imports overlap admission; turn work and environment cleanup wait for them.
const hooks = nodeModule.registerHooks({
  resolve(specifier, context, nextResolve) {
    const name =
      context.parentURL === runtimeUrl
        ? {
            "embedded-agent.runtime.js": "embedded",
            "inference-stream.runtime.js": "inference",
            "github-binding.runtime.js": "github",
          }[new URL(specifier, context.parentURL).pathname.split("/").at(-1)]
        : undefined;
    if (!name) {
      return nextResolve(specifier, context);
    }
    importsRequested.push(name);
    const preparation =
      name === "github"
        ? `
      process.emit("worker-import:started", "${name}");
      process.emit("worker-import:finished", "${name}", process.env.OPENCLAW_STATE_DIR);
    `
        : `
      const released = once(process, "worker-import:release:${name}");
      process.emit("worker-import:started", "${name}");
      const [reject] = await released;
      process.emit("worker-import:finished", "${name}", process.env.OPENCLAW_STATE_DIR);
      if (reject) throw new Error("embedded import failed");
    `;
    const source =
      `import { once } from "node:events";` +
      `${preparation}
         ${
           name === "github"
             ? `export async function prepareWorkerGitHubEnvironment({ signal }) {
           const released = once(process, "worker-github:release");
           process.emit("worker-github:started", signal);
           return { managedLocalIdentity: true, checkoutReady: released.then(() => {}) };
         }`
             : ""
         }
         ${
           name === "embedded"
             ? `export async function prepareWorkerEmbeddedTurn() {
           const released = once(process, "worker-preparation:release");
           process.emit("worker-preparation:started");
           await released;
           return { resources: { cleanup: async () => process.emit("worker-preparation:cleaned") } };
         }`
             : ""
         }
         export function ${name === "embedded" ? "runWorkerEmbeddedTurn" : "createWorkerInferenceStreamAdapter"}() {
           process.emit("worker-import:work", "${name}");
         }`;
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  },
});
const { runWorkerDescriptor } = await import(runtimeUrl);
const controller = new AbortController();
const connected = Promise.withResolvers();
const disconnected = Promise.withResolvers();
const helloWritten = Promise.withResolvers();
// oxlint-disable-next-line typescript/unbound-method -- Every call supplies the actual socket via .call.
const send = WebSocket.prototype.send;
let releaseHelloWrite;
if (mode === "accepted") {
  WebSocket.prototype.send = function (data, options, callback) {
    if (
      typeof data === "string" &&
      typeof options === "function" &&
      JSON.parse(data).method === "connect"
    ) {
      return send.call(this, data, (error) => {
        releaseHelloWrite = () => {
          releaseHelloWrite = undefined;
          options(error);
        };
        helloWritten.resolve();
      });
    }
    return send.call(this, data, options, callback);
  };
}
const gateway = new WebSocketServer({ host: "127.0.0.1", port: 0 });
gateway.on("connection", (socket) => {
  socket.once("close", () => disconnected.resolve());
  socket.on("message", (data) => {
    const frame = JSON.parse(rawDataToString(data));
    assert.equal(frame.method, "connect", "No turn RPC is expected from the controlled turn");
    connected.resolve({ socket, frame });
  });
});
await once(gateway, "listening");
const address = gateway.address();
assert(address && typeof address === "object");
const descriptor = parseWorkerLaunchDescriptor({
  version: 4,
  connectionEndpoint: {
    kind: "websocket",
    url: `ws://127.0.0.1:${address.port}${WORKER_PUBLIC_INGRESS_PATH}`,
  },
  admission: {
    environmentId: "import-environment",
    credential: "synthetic-import-admission",
    sessionId: "import-session",
    ownerEpoch: 1,
    rpcSetVersion: WORKER_RPC_SET_VERSION,
    handshake: {
      bundleHash: "a".repeat(64),
      openclawVersion: "import-test",
      protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
    },
  },
  assignment: {
    agentId: "import-agent",
    runId: "import-run",
    turnId: "import-turn",
    operationalRunInstance: { instanceId: "import-instance", runId: "import-run" },
    agentRuntimeIdentityToken: "synthetic-import-runtime",
    prompt: "Synthetic turn",
    workspaceDir,
    suppressPromptTranscript: false,
    initialMessages: [],
    modelRef: { provider: "openai", model: "gpt-5.6-luna" },
    inferenceOptions: {},
    transcript: { baseLeafId: null, nextSeq: 1 },
    liveEvents: { ackedSeq: 0, nextSeq: 1 },
    toolAuthority: { allowedToolNames: [] },
    github: {
      token: "synthetic-import-github-token",
      login: "import-fixture",
      branch: "openclaw/import-session",
      remoteUrl: "https://github.com/fixture/import.git",
    },
  },
});
let settled = false;
const run = (async () => {
  try {
    return { result: await runWorkerDescriptor(descriptor, { signal: controller.signal }) };
  } catch (error) {
    return { error };
  } finally {
    settled = true;
  }
})();
const release = (name, reject = false) => process.emit(`worker-import:release:${name}`, reject);
try {
  const { socket, frame } = await connected.promise;
  const runtimeStateDir = process.env.OPENCLAW_STATE_DIR;
  assert.notEqual(runtimeStateDir, previousStateDir);
  assert((await stat(runtimeStateDir)).isDirectory());
  if (mode === "accepted") {
    await helloWritten.promise;
    await setImmediate();
    assert.deepEqual(
      importsRequested,
      ["github"],
      "Turn imports must wait for the hello write callback",
    );
    releaseHelloWrite();
  }
  await Promise.all([...importsStarted.values()].map(({ promise }) => promise));
  assert.deepEqual(
    importsRequested.toSorted((a, b) => a.localeCompare(b)),
    names.toSorted((a, b) => a.localeCompare(b)),
    "Turn imports must start while hello is pending",
  );
  assert.deepEqual(work, [], "Importing must not start turn work before hello");
  await githubStarted.promise;
  if (mode !== "import-error") {
    release("embedded");
    release("inference");
    await Promise.all([...importsFinished.values()].map(({ promise }) => promise));
    await setImmediate();
    assert.equal(preparationStarted, true, "Descriptor preparation must start before hello-ok");
    assert.deepEqual(work, [], "Preparation must not execute the admitted turn");
  }
  if (mode === "rejected") {
    socket.send(
      JSON.stringify({
        type: "res",
        id: frame.id,
        ok: false,
        error: {
          code: "INVALID_REQUEST",
          message: "rejected admission",
          retryable: false,
          details: { reason: "invalid-credential" },
        },
      }),
    );
  } else if (mode === "cancelled") {
    controller.abort(new Error("operator cancelled"));
  } else {
    socket.send(
      JSON.stringify({
        type: "res",
        id: frame.id,
        ok: true,
        payload: {
          type: "worker-hello-ok",
          toolSurface: {
            generation: "import-surface",
            presentation: {
              codeMode: {
                enabled: false,
                executor: "node",
                mode: "only",
                timeoutMs: 10000,
                memoryLimitBytes: 67108864,
                maxOutputBytes: 65536,
                maxSnapshotBytes: 10485760,
                maxPendingToolCalls: 16,
                snapshotTtlSeconds: 900,
                searchDefaultLimit: 8,
                maxSearchLimit: 50,
              },
              toolSearch: {
                enabled: false,
                mode: "tools",
                searchDefaultLimit: 8,
                maxSearchLimit: 50,
              },
              forceDirectMessageTool: false,
            },
            tools: [],
            policy: {
              workspaceOnly: false,
              readOnly: false,
              applyPatchEnabled: true,
              applyPatchWorkspaceOnly: true,
              imageSanitization: {},
            },
          },
          environmentId: descriptor.admission.environmentId,
          sessionId: descriptor.admission.sessionId,
          ownerEpoch: 1,
          rpcSetVersion: WORKER_RPC_SET_VERSION,
          protocolFeatures: [...WORKER_PROTOCOL_FEATURES],
          credentialExpiresAtMs: Date.now() + 60_000,
          policy: { heartbeatIntervalMs: 60_000, maxPayload: 25 * 1024 * 1024 },
        },
      }),
    );
  }
  if (mode === "rejected" || mode === "cancelled") {
    await disconnected.promise;
  }
  assert.deepEqual(work, []);
  if (mode === "import-error") {
    release("embedded", true);
    assert.equal(await importsFinished.get("embedded").promise, runtimeStateDir);
    release("inference");
    assert.equal(await importsFinished.get("inference").promise, runtimeStateDir);
    await disconnected.promise;
  } else {
    assert.equal(settled, false, "Cleanup must join pending descriptor preparation");
    assert.equal(process.env.OPENCLAW_STATE_DIR, runtimeStateDir);
    assert((await stat(runtimeStateDir)).isDirectory());
    process.emit("worker-preparation:release");
  }
  await setImmediate();
  assert.equal(settled, false, "Cleanup and turn execution must join pending GitHub binding");
  assert.equal(work.includes("embedded"), false, "The turn must wait for checkout reconciliation");
  if (mode !== "accepted") {
    assert.equal(
      githubSignal.aborted,
      true,
      "Early GitHub work must be cancelled on failed startup",
    );
  }
  process.emit("worker-github:release");
  await disconnected.promise;
  const outcome = await run;
  if (mode === "accepted") {
    assert.deepEqual(work, ["inference", "embedded"]);
    assert.deepEqual(outcome.result, {
      status: "completed",
      transcriptLeafId: null,
      transcriptNextSeq: 1,
    });
  } else {
    assert.deepEqual(work, []);
    assert(outcome.error instanceof Error);
    assert.equal(
      outcome.error.message,
      {
        rejected: "worker admission rejected: invalid-credential",
        cancelled: "worker connection stopped",
        "import-error": "embedded import failed",
      }[mode],
    );
  }
  assert.equal(preparationCleaned, mode !== "import-error");
  assert.equal(
    githubStartedBeforeConnect,
    true,
    "Assignment-owned GitHub preparation must start before connecting",
  );
  assert.equal(process.env.OPENCLAW_STATE_DIR, previousStateDir);
  assert.equal(process.env.OPENCLAW_CONFIG_PATH, previousConfigPath);
  await assert.rejects(stat(runtimeStateDir), { code: "ENOENT" });
  console.log(JSON.stringify({ mode, passed: true }));
} finally {
  releaseHelloWrite?.();
  WebSocket.prototype.send = send;
  controller.abort();
  for (const name of names) {
    release(name);
  }
  await setImmediate();
  process.emit("worker-preparation:release");
  process.emit("worker-github:release");
  await run;
  for (const socket of gateway.clients) {
    socket.terminate();
  }
  await new Promise((resolve) => {
    gateway.close(resolve);
  });
  hooks.deregister();
}
