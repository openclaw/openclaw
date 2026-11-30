import path from "node:path";
import type { FoundryLocalManager, IModel } from "foundry-local-sdk";
import { classifyFoundryModel, selectLocalModels } from "./models.js";
import {
  FoundryLocalError,
  type WorkerConfig,
  type WorkerReply,
  type WorkerRequest,
} from "./protocol.js";

type Operation = Exclude<WorkerRequest, { kind: "init" } | { kind: "cancel" }>;

let config: WorkerConfig | undefined;
let manager: FoundryLocalManager | undefined;
let loadedModel: IModel | undefined;
let downloadAbort: AbortController | undefined;
let stopping = false;
let chain: Promise<void> = Promise.resolve();

function send(reply: WorkerReply): void {
  if (!stopping && process.connected && process.send) {
    process.send(reply);
  }
}

async function getManager(): Promise<FoundryLocalManager> {
  if (manager) {
    return manager;
  }
  if (!config) {
    throw new FoundryLocalError("runtime", "worker was not initialized");
  }
  let sdk: typeof import("foundry-local-sdk");
  try {
    sdk = await import("foundry-local-sdk");
  } catch {
    throw new FoundryLocalError("dependency-unavailable");
  }
  manager = await sdk.FoundryLocalManager.createAsync({
    appName: "openclaw",
    appDataDir: path.join(config.dataDir, "app"),
    modelCacheDir: path.join(config.dataDir, "cache"),
    logsDir: path.join(config.dataDir, "logs"),
    logLevel: "warn",
    disableNonessentialTelemetry: true,
    libraryPath: config.libraryPath,
    // In-process execution (the SDK default) keeps native work inside this worker, so its
    // confirmed exit is the fence; the packaged shared host would outlive it.
    useSharedHost: false,
  });
  return manager;
}

async function cachedLocalModel(id: string): Promise<IModel> {
  const cached = await (await getManager()).catalog.getCachedModels();
  const model = cached.find((entry) => entry.id === id);
  if (!model) {
    throw new FoundryLocalError("model-not-cached", id);
  }
  const verdict = classifyFoundryModel(model.info);
  if (!verdict.local) {
    throw new FoundryLocalError("model-not-local", verdict.reason);
  }
  return model;
}

function loopbackBaseUrl(raw: string | undefined): string {
  let url: URL;
  try {
    url = new URL(raw ?? "");
  } catch {
    throw new FoundryLocalError("endpoint-not-loopback", "no web service URL");
  }
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    !url.port
  ) {
    throw new FoundryLocalError("endpoint-not-loopback", url.origin);
  }
  return url.origin;
}

async function handle(request: Operation): Promise<void> {
  if (request.kind === "list") {
    const cached = await (await getManager()).catalog.getCachedModels();
    send({ kind: "models", models: selectLocalModels(cached.map((model) => model.info)) });
    return;
  }
  if (request.kind === "catalog") {
    const models = await (await getManager()).catalog.getModels();
    send({
      kind: "models",
      models: selectLocalModels(
        models.flatMap((model) =>
          [model.info].concat(model.variants.map((variant) => variant.info)),
        ),
      ),
    });
    return;
  }
  if (request.kind === "download") {
    const current = await getManager();
    let model: IModel;
    try {
      model = await current.catalog.getModelVariant(request.model);
    } catch {
      throw new FoundryLocalError("model-not-local", request.model);
    }
    const verdict = classifyFoundryModel(model.info);
    if (!verdict.local) {
      throw new FoundryLocalError("model-not-local", verdict.reason);
    }
    downloadAbort = new AbortController();
    let reported = -5;
    try {
      await model.download((percent) => {
        if (percent - reported >= 5) {
          reported = percent;
          send({ kind: "progress", percent });
        }
      }, downloadAbort.signal);
    } catch (error) {
      if (downloadAbort.signal.aborted) {
        throw new FoundryLocalError("cancelled");
      }
      throw error;
    } finally {
      downloadAbort = undefined;
    }
    send({ kind: "downloaded" });
    return;
  }
  const current = await getManager();
  const model = await cachedLocalModel(request.model);
  if (!(await model.isLoaded())) {
    // Keep one resident model so a Utility switch does not accumulate native memory.
    if (loadedModel && loadedModel.id !== model.id) {
      await loadedModel.unload();
    }
    await model.load();
  }
  loadedModel = model;
  if (!current.isWebServiceRunning) {
    current.startWebService();
  }
  send({ kind: "ready", baseUrl: loopbackBaseUrl(current.urls[0]) });
}

/** Below the client's kill grace. */
const STOP_DEADLINE_MS = 8_000;

function stop(): void {
  if (stopping) {
    return;
  }
  stopping = true;
  downloadAbort?.abort();
  // Bounds an awaited native call that never settles after disconnect. SIGKILL skips the SDK's
  // synchronous exit-listener dispose, which process.exit() would run. Neither disconnect nor
  // this timer runs while JavaScript is blocked in a synchronous native call; the Gateway-side
  // watchdogs and kill are the fence for a live parent.
  setTimeout(() => process.kill(process.pid, "SIGKILL"), STOP_DEADLINE_MS).unref();
  void chain
    .catch(() => undefined)
    .then(() => manager?.dispose())
    .catch(() => {
      process.exitCode = 1;
    })
    .finally(() => process.exit());
}

process.on("disconnect", stop);
process.on("message", (request: WorkerRequest) => {
  if (stopping) {
    return;
  }
  if (request.kind === "init") {
    config = request.config;
    return;
  }
  if (request.kind === "cancel") {
    downloadAbort?.abort();
    return;
  }
  chain = chain.then(() =>
    handle(request).catch((error: unknown) => {
      if (error instanceof FoundryLocalError) {
        send({ kind: "error", code: error.code, detail: error.detail });
        return;
      }
      send({
        kind: "error",
        code: "runtime",
        detail: error instanceof Error ? error.message.slice(0, 500) : undefined,
      });
    }),
  );
});
