import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { racePromiseWithAbortSignal } from "openclaw/plugin-sdk/time-runtime";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

const installMocks = vi.hoisted(() => ({
  ensureLlamaServerInstalled: vi.fn(),
  resolveManagedLlamaServerPaths: vi.fn(),
}));
vi.mock("./llama-server-install.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./llama-server-install.js")>()),
  ensureLlamaServerInstalled: installMocks.ensureLlamaServerInstalled,
}));

vi.mock("./llama-server-assets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./llama-server-assets.js")>()),
  resolveManagedLlamaServerPaths: installMocks.resolveManagedLlamaServerPaths,
}));

import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import {
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID,
  DEFAULT_LLAMA_CPP_MODEL_CACHE_FILE,
  DEFAULT_LLAMA_CPP_MODEL_SIZE_BYTES,
  DEFAULT_LLAMA_CPP_MODEL_URI,
} from "./defaults.js";
import { selectLlamaServerAsset } from "./llama-server-assets.js";
import * as llamaServerInstall from "./llama-server-install.js";
import { withHuggingFaceMetadataFixture } from "./managed-server-huggingface.test-support.js";
import { inspectLlamaServerRuntime } from "./managed-server-inspection.js";
import {
  ensureLlamaCppModel,
  ensureManagedLlamaServerForChat,
  prepareManagedLlamaServer,
  reconcileManagedLlamaServer,
} from "./managed-server.js";

const sha256Text = (value: string) => createHash("sha256").update(value).digest("hex");
const servers: http.Server[] = [];
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const loadCachedModel = (source: string, cacheDir: string, signal?: AbortSignal) =>
  ensureLlamaCppModel({ source, cacheDir, download: false, signal });
async function listen(server: http.Server, port = 0, host = "127.0.0.1"): Promise<number> {
  await new Promise<void>((resolve) => {
    server.listen({ port, host: host === "localhost" ? undefined : host }, resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("missing test server address");
  }
  return address.port;
}

async function createReloadServer(
  host = "127.0.0.1",
  port = 0,
  onReload?: (response: http.ServerResponse) => void,
) {
  const state = {
    reloads: 0,
    unloads: 0,
    status: 200,
    loaded: true,
    holdStop: false,
    inspections: 0,
    modelFile: "",
    workerPort: 44000,
  };
  const server = http.createServer((req, res) => {
    state.reloads += Number(req.url === "/models?reload=1");
    state.unloads += Number(req.url === "/models/unload");
    res.statusCode = state.status;
    if (req.url === "/models?reload=1" && onReload) {
      onReload(res);
      return;
    }
    if (req.url === "/models/unload" && res.statusCode === 200 && !state.holdStop) {
      state.loaded = false;
    }
    if (req.url === "/models") {
      state.inspections++;
    }
    res.end(
      JSON.stringify({
        data: [
          {
            id: DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID,
            status: {
              value: state.loaded ? "loaded" : "unloaded",
              args: [
                "llama-server",
                "--model",
                state.modelFile,
                "--host",
                "127.0.0.1",
                "--port",
                String(state.workerPort),
              ],
            },
          },
        ],
      }),
    );
  });
  servers.push(server);
  const boundPort = await listen(server, port, host);
  return { state, port: boundPort, baseUrl: `http://${host}:${boundPort}/v1` };
}

async function createPresetFixture(label: string) {
  const tempRoot = tempDirs.make(`llama-server-${label}-`);
  const presetPath = path.join(tempRoot, "models.ini");
  const asset = selectLlamaServerAsset("darwin", "arm64");
  const command = path.join(tempRoot, "llama-server");
  installMocks.ensureLlamaServerInstalled.mockResolvedValue({ command, asset });
  installMocks.resolveManagedLlamaServerPaths.mockReturnValue({
    installDir: tempRoot,
    command,
    presetPath,
  });
  return { tempRoot, presetPath, asset };
}

const prepareEmbedding = async (port: number, reconcileBaseUrl?: string, file?: string) =>
  prepareManagedLlamaServer({
    chatModel: { mode: "remove" },
    configuredChatModelIds: [],
    embeddingModelPath: file ?? "/models/embedding.gguf",
    embeddingSha256: file ? await llamaServerInstall.sha256File(file) : undefined,
    port,
    reconcileBaseUrl,
  });

function chatModel(id: string, modelPath: string, contextSize: number, maxTokens: number) {
  return {
    id,
    name: id,
    reasoning: false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    params: { modelPath, contextSize },
    maxTokens,
  };
}

function configureChat(id: string, modelPath: string, contextSize?: number, maxTokens?: number) {
  return { mode: "configure" as const, id, path: modelPath, contextSize, maxTokens };
}

function chatProvider(root: string, models: ReturnType<typeof chatModel>[], port = 19432) {
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    localService: {
      command: path.join(root, "llama-server"),
      args: ["--models-preset", path.join(root, "models.ini")],
    },
    models,
    params: { modelCacheDir: root },
  };
}

function expectContents(contents: string, fragments: string[]) {
  for (const fragment of fragments) {
    expect(contents).toContain(fragment);
  }
}

async function serveInspection(routes: Record<string, unknown>) {
  const server = http.createServer((req, res) => {
    const endpoint = Object.keys(routes).find((route) =>
      route.endsWith("?") ? req.url?.startsWith(route) : req.url === route,
    );
    const body = endpoint ? routes[endpoint] : undefined;
    res.statusCode = body === undefined ? 404 : 200;
    res.setHeader(
      "content-type",
      endpoint === "/metrics?" && body !== undefined ? "text/plain" : "application/json",
    );
    res.end(Buffer.isBuffer(body) || typeof body === "string" ? body : JSON.stringify(body ?? {}));
  });
  servers.push(server);
  const port = await listen(server);
  return (loadError?: string) =>
    inspectLlamaServerRuntime({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      modelId: "embedding-model",
      loadError,
    });
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  await Promise.all(servers.splice(0).map((server) => server[Symbol.asyncDispose]()));
});

it("selects the pinned darwin/x64 asset", () => {
  expect(selectLlamaServerAsset("darwin", "x64")).toMatchObject({
    platform: "darwin",
    arch: "x64",
    backend: "cpu",
    archive: "tar.gz",
    name: "llama-b12774-bin-macos-x64.tar.gz",
    sha256: "0368e3dbdae70065a928c130aa235efc84090bb7817c3267998f00df4e6ed862",
  });
});

it("fails unsupported platforms with an actionable manual path", () => {
  expect(() => selectLlamaServerAsset("freebsd", "x64")).toThrow(
    "Install a compatible llama-server manually",
  );
});

it("prepares an isolated candidate without changing the active restart preset", async () => {
  const { presetPath, asset } = await createPresetFixture("candidate");
  const active = "version = 1\n\n[active-chat]\nmodel = /models/active.gguf\n";
  await fs.writeFile(presetPath, active);
  const candidate = await prepareManagedLlamaServer({
    chatModel: configureChat("candidate-chat", "/models/candidate.gguf", 16_384),
    embeddingModelPath: "/models/embedding.gguf",
    asset,
    isolated: true,
    port: 19_435,
  });
  const candidatePreset = candidate.args[candidate.args.indexOf("--models-preset") + 1]!;
  expect(candidatePreset).not.toBe(presetPath);
  expect(await fs.readFile(presetPath, "utf8")).toBe(active);
  const contents = await fs.readFile(candidatePreset, "utf8");
  expectContents(contents, [
    "[candidate-chat]\nmodel = /models/candidate.gguf\nctx-size = 16384",
    "[embeddinggemma-300m-qat-q8_0]\nmodel = /models/embedding.gguf",
  ]);
  expect(contents).not.toContain("active-chat");
});

it("stages replacement setup under managed state and respects an environment model limit", async () => {
  const { tempRoot, asset } = await createPresetFixture("setup");
  const external = tempDirs.make("llama-active-preset-");
  const active = path.join(external, "models.ini");
  await fs.writeFile(active, "version = 1\n[*]\nthreads = 3\n");
  const localService = {
    ...chatProvider(external, []).localService,
    env: { LLAMA_ARG_MODELS_MAX: "1" },
  };
  const prepare = () =>
    prepareManagedLlamaServer({
      asset,
      isolated: true,
      localService,
      chatModel: { mode: "preserve" },
      embeddingModelPath: "/models/embedding.gguf",
    });
  const { args } = await prepare();
  expect(args[args.indexOf("--models-max") + 1]).toBe("1");
  const candidate = args[args.indexOf("--models-preset") + 1]!;
  expect(path.dirname(candidate)).toBe(tempRoot);
  expect(await fs.readFile(candidate, "utf8")).toContain("threads = 3");
  const read = fs.readFile;
  const failure = Object.assign(new Error("unreadable"), { code: "EACCES" });
  const denied = vi
    .spyOn(fs, "readFile")
    .mockImplementation((file, options) =>
      file === active ? Promise.reject(failure) : read(file, options),
    );
  onTestFinished(() => {
    denied.mockRestore();
  });
  await expect(prepare()).resolves.toHaveProperty("embeddingModelId");
});

it("does not reconcile a configured direct-model service without a router preset", async () => {
  const root = tempDirs.make("llama-server-direct-model-");
  const { state, port, baseUrl } = await createReloadServer();
  await prepareManagedLlamaServer({
    localService: {
      command: path.join(root, "custom-server"),
      args: ["--model", "/models/chat.gguf", "--alias", "chat"],
    },
    port,
    chatModel: configureChat("chat", "/models/chat.gguf"),
    embeddingModelPath: "/models/embedding.gguf",
  });
  await reconcileManagedLlamaServer({ baseUrl });
  expect(state.reloads).toBe(0);
});

it("preserves configured preset settings for env/configure", async () => {
  const newline = "\r\n";
  const root = tempDirs.make("llama-server-owned-settings-");
  const presetPath = path.join(root, "custom.ini");
  const global = `version = 1${newline}; operator defaults${newline}[*]${newline}ctx-size = 16384${newline}${newline}`;
  const sibling = `[sibling] ; another model${newline}model = /models/sibling.gguf${newline}n-gpu-layers = 7${newline}${newline}`;
  const chat = `[chat]${newline}model = /models/chat.gguf${newline}c = 4096 ; selected context${newline}n-gpu-layers = 12${newline}${newline}`;
  await fs.writeFile(
    presetPath,
    global +
      "[stale\nmultiline]\nmodel = /models/stale.gguf\n\n".replaceAll("\n", newline) +
      sibling +
      chat +
      `[embeddinggemma-300m-qat-q8_0]${newline}; keep\u2028model = /models/comment.gguf${newline}model = /models/unused.gguf${newline}model = /models/old.gguf ; embedding path${newline}m = /models/new.gguf${newline}pooling = mean${newline}ubatch-size = 256${newline}`,
  );
  const { embeddingModelId } = await prepareManagedLlamaServer({
    localService: {
      command: path.join(root, "custom-server"),
      cwd: root,
      env: { LLAMA_ARG_MODELS_PRESET: "custom.ini" },
    },
    port: 19436,
    configuredChatModelIds: ["chat", "sibling"],
    chatModel: configureChat("chat", "/models/chat.gguf", 8192),
    embeddingModelPath: "/models/new.gguf",
  });
  const updated = await fs.readFile(presetPath, "utf8");
  expect(updated.startsWith(global)).toBe(true);
  expect(updated).toContain(sibling.trimEnd());
  expect(updated).not.toContain("[stale");
  expect(updated.indexOf("[chat]")).toBeLessThan(updated.indexOf("[sibling]"));
  expect(updated).toContain(`n-gpu-layers = 12${newline}`);
  expect(updated).toContain(`model = /models/old.gguf ; embedding path${newline}`);
  const secondary = updated.split(`[${embeddingModelId}]`)[1]!.split("[")[0];
  expect(secondary).toContain(`model = /models/new.gguf${newline}`);
  expect(secondary).toContain("pooling = mean");
  expect(secondary).toContain("ubatch-size = 256");
  expect(secondary).toContain("load-on-startup = false");
  expect(updated).toContain(`pooling = mean${newline}`);
  expect(updated).toContain(`; keep\u2028model = /models/comment.gguf${newline}`);
  expect(updated).toContain(`ubatch-size = 256${newline}`);
  expect(updated).toContain(`ctx-size = 8192 ; selected context${newline}`);
  expect(updated).not.toContain("c = 4096");
  expect(installMocks.ensureLlamaServerInstalled).not.toHaveBeenCalled();
});

it("updates the native model's effective release-Q4_K_M preset alias", async () => {
  const root = tempDirs.make("llama-server-preset-alias-");
  const presetPath = path.join(root, "custom.ini");
  const active = "[chat:release-Q4_K_M]\nmodel = /models/chat.gguf\nc = 4096\nn-gpu-layers = 12\n";
  const inactive = "[chat:Q4_K_M]\nmodel = /models/inactive.gguf\n";
  await fs.writeFile(presetPath, `version = 1\n${active}${inactive}`);
  await prepareManagedLlamaServer({
    localService: {
      command: path.join(root, "custom-server"),
      args: ["--models-preset", presetPath],
    },
    port: 19436,
    configuredChatModelIds: ["chat:Q4_K_M"],
    chatModel: configureChat("chat:Q4_K_M", "/models/chat.gguf", 8192),
    embeddingModelPath: "/models/embedding.gguf",
  });
  const updated = await fs.readFile(presetPath, "utf8");
  expect(updated).toContain(active.replace("c = 4096", "ctx-size = 8192"));
  expect(updated).toContain(inactive);
});

it("preserves both model stanzas and the configured CUDA runtime during concurrent preparation", async () => {
  const tempRoot = tempDirs.make("llama-server-chat-preset-");
  const presetPath = path.join(tempRoot, "models.ini");
  const chatModelPath = path.join(tempRoot, "chat.gguf");
  const embeddingModelPath = path.join(tempRoot, "custom-embedding.gguf");
  const localService = {
    command: path.join(tempRoot, "win32-x64-cuda-12.4", "llama-server.exe"),
    args: ["--models-preset", presetPath],
  };

  await Promise.all([chatModelPath, embeddingModelPath].map((file) => fs.writeFile(file, "GGUF")));
  const [embeddingRuntime] = await Promise.all([
    prepareManagedLlamaServer({
      chatModel: { mode: "preserve" },
      embeddingModelPath,
      port: 19_434,
      localService,
    }),
    ensureManagedLlamaServerForChat({
      provider: { ...chatProvider(tempRoot, [], 19434), localService },
      model: chatModel("chat-model", chatModelPath, 8192, 2048),
    }),
  ]);

  expect(embeddingRuntime.command).toBe(localService.command);
  expect(embeddingRuntime.args).toContain(presetPath);
  expect(installMocks.ensureLlamaServerInstalled).not.toHaveBeenCalled();
  expect(installMocks.resolveManagedLlamaServerPaths).not.toHaveBeenCalled();
  const preset = await fs.readFile(presetPath, "utf8");
  expectContents(preset, [
    `[chat-model]\nmodel = ${chatModelPath}\nctx-size = 8192`,
    `[embeddinggemma-300m-qat-q8_0]\nmodel = ${embeddingModelPath}\nembedding = true`,
    "parallel = 1\nctx-size = 2048\nubatch-size = 2048\n",
  ]);
});

it("retains the chat inventory across A to B to A and reapplies changed limits", async () => {
  const { tempRoot, presetPath } = await createPresetFixture("chat-transitions");
  const firstPath = path.join(tempRoot, "first.gguf");
  const secondPath = path.join(tempRoot, "second.gguf");
  const first = chatModel("first", firstPath, 16_384, 1024);
  const second = chatModel("second", secondPath, 32_768, 2048);
  const provider = chatProvider(tempRoot, [first, second], 29432);
  await Promise.all([fs.writeFile(firstPath, "GGUF"), fs.writeFile(secondPath, "GGUF")]);
  for (const model of [
    first,
    second,
    { ...first, params: { ...first.params, contextSize: 32_768 }, maxTokens: 4096 },
  ]) {
    await ensureManagedLlamaServerForChat({ provider, model });
  }
  const preset = await fs.readFile(presetPath, "utf8");
  expectContents(preset, [
    `[first]\nmodel = ${firstPath}\nctx-size = 32768\nn-predict = 4096\njinja = true`,
    `[second]\nmodel = ${secondPath}\nctx-size = 32768\nn-predict = 2048\njinja = true`,
  ]);
  expect(preset.indexOf("[first]")).toBeLessThan(preset.indexOf("[second]"));
});

it.each(["127.0.0.1", "localhost"])("tracks revisions for %s origins", async (host) => {
  await createPresetFixture("origin-transition");
  const first = await createReloadServer(host);
  const second = await createReloadServer(host);
  await prepareEmbedding(first.port, host === "localhost" ? first.baseUrl : undefined);
  await prepareEmbedding(second.port, host === "localhost" ? second.baseUrl : undefined);
  await reconcileManagedLlamaServer(first);
  await reconcileManagedLlamaServer(second);
  await reconcileManagedLlamaServer(first);
  expect([first.state.reloads, second.state.reloads]).toEqual([1, 1]);
});

it("uses one embedding route for relative paths and directory symlinks", async () => {
  const { tempRoot } = await createPresetFixture("embedding-paths");
  const file = path.join(tempRoot, "weights.gguf");
  const alias = path.join(tempDirs.make("embedding-alias-"), "models");
  await fs.writeFile(file, "GGUF");
  await fs.symlink(tempRoot, alias, "junction");
  const { port, baseUrl } = await createReloadServer();
  const prepare = (embeddingModelPath: string) =>
    prepareManagedLlamaServer({
      chatModel: { mode: "preserve" },
      port,
      reconcileBaseUrl: baseUrl,
      embeddingModelPath,
    });
  const first = await prepare(path.relative(process.cwd(), file));
  const second = await prepare(path.join(alias, "weights.gguf"));
  expect(second.embeddingModelId).toBe(first.embeddingModelId);
  const preset = second.args[second.args.indexOf("--models-preset") + 1]!;
  expect(await fs.readFile(preset, "utf8")).not.toContain("[openclaw-embedding-");
});

it("retries a failed preset reload and isolates an unconfirmed model unload", async () => {
  const { tempRoot } = await createPresetFixture("reload-failure");
  const { state, port, baseUrl } = await createReloadServer();
  const file = path.join(tempRoot, "embedding.gguf");
  await fs.writeFile(file, "GGUF-A");
  const route = await prepareEmbedding(port, baseUrl, file);
  state.status = 500;
  await expect(route.reconcileEmbedding?.({})).rejects.toThrow("preset reload failed");
  const controller = new AbortController();
  controller.abort(new Error("reload aborted"));
  await expect(reconcileManagedLlamaServer({ baseUrl, signal: controller.signal })).rejects.toBe(
    controller.signal.reason,
  );
  state.status = 200;
  await reconcileManagedLlamaServer({ baseUrl });
  state.status = 500;
  await expect(route.reconcileEmbedding?.({})).rejects.toThrow("model unload failed");
  await reconcileManagedLlamaServer({ baseUrl }, "unaffected");
  state.status = 200;
  await Promise.all([route.reconcileEmbedding?.({}), route.reconcileEmbedding?.({})]);
  expect([state.reloads, state.unloads]).toEqual([2, 2]);
});

it("retires shared embedding weights when their file is replaced", async () => {
  const { presetPath } = await createPresetFixture("embedding-refill");
  const { port, baseUrl, state } = await createReloadServer();
  const file = path.join(path.dirname(presetPath), "embedding.gguf");
  const prepare = () => prepareEmbedding(port, baseUrl, file);
  await fs.writeFile(file, "GGUF-A");
  const old = await prepare();
  expect((await prepare()).embeddingWeightsChanged).toBe(old.embeddingWeightsChanged);
  state.holdStop = true;
  state.modelFile = file;
  let completed = false;
  const settled = Promise.all([old.reconcileEmbedding!({}), old.reconcileEmbedding!({})]).then(
    () => {
      completed = true;
    },
  );
  await vi.waitFor(() => expect(state.inspections).toBeGreaterThan(0));
  expect(completed).toBe(false);
  const inspections = state.inspections;
  state.modelFile = file + ".other";
  state.workerPort++;
  await vi.waitFor(() => expect(state.inspections).toBeGreaterThan(inspections));
  expect(completed).toBe(false);
  state.modelFile = file;
  await settled;
  expect(state.unloads).toBe(1);
  state.holdStop = false;
  state.loaded = true;
  await fs.writeFile(file + ".new", "GGUF-B");
  await fs.rename(file + ".new", file);
  await vi.waitFor(() => expect(old.embeddingWeightsChanged?.aborted).toBe(true));
  await expect(old.reconcileEmbedding!({})).rejects.toThrow();
  const next = await prepare();
  await next.reconcileEmbedding!({});
  await (
    await prepare()
  ).reconcileEmbedding!({});
  expect(state.unloads).toBe(2);
  await fs.rm(file);
  await vi.waitFor(() => expect(next.embeddingWeightsChanged?.aborted).toBe(true));
});

it("skips a model unload when native inventory reports an empty slot", async () => {
  const { presetPath } = await createPresetFixture("empty-embedding-slot");
  const origin = await createReloadServer("127.0.0.1", 0, (res) =>
    res.end(
      JSON.stringify({
        data: [{ id: DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID, status: { value: "unloaded" } }],
      }),
    ),
  );
  const file = path.join(path.dirname(presetPath), "embedding.gguf");
  await fs.writeFile(file, "GGUF-original");
  const prepared = await prepareEmbedding(origin.port, origin.baseUrl, file);
  await prepared.reconcileEmbedding!({});
  expect(origin.state.unloads).toBe(0);
});

it("allows reloads to use llama.cpp's pinned model shutdown window", async ({ signal }) => {
  await createPresetFixture("reload-shutdown-window");
  const requested = createDeferred<http.ServerResponse>();
  const { state, port, baseUrl } = await createReloadServer("127.0.0.1", 0, requested.resolve);
  await prepareEmbedding(port);

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const controller = new AbortController();
  const reload = reconcileManagedLlamaServer({
    baseUrl,
    signal: AbortSignal.any([signal, controller.signal]),
  });
  try {
    const response = await Promise.race([
      requested.promise,
      reload.then(() => {
        throw new Error("Reload completed without requesting the preset");
      }),
    ]);
    // Advance the real guard's deadline only after DNS and HTTP admission.
    await vi.advanceTimersByTimeAsync(2_600);
    response.end("{}");
    await reload;
    expect(state.reloads).toBe(1);
  } finally {
    controller.abort();
    vi.useRealTimers();
    await reload.catch(() => {});
  }
});

it("reconciles a mutation after the child reads the preset but before it listens", async () => {
  const { presetPath } = await createPresetFixture("startup-race");
  const probe = http.createServer();
  const port = await listen(probe);
  await probe[Symbol.asyncDispose]();
  const prepare = async (contextSize: number) =>
    await prepareManagedLlamaServer({
      chatModel: configureChat("chat", "/models/chat.gguf", contextSize, 2048),
      configuredChatModelIds: ["chat"],
      defaultEmbeddingModelPath: "/models/embedding.gguf",
      port,
    });
  await prepare(8192);
  let loadedPreset = await fs.readFile(presetPath, "utf8");
  await prepare(16_384);

  const { state, baseUrl } = await createReloadServer("127.0.0.1", port, (response) => {
    void fs.readFile(presetPath, "utf8").then((contents) => {
      loadedPreset = contents;
      response.end("{}");
    });
  });
  await reconcileManagedLlamaServer({ baseUrl });
  await reconcileManagedLlamaServer({ baseUrl });

  expect(state.reloads).toBe(1);
  expect(loadedPreset).toContain("ctx-size = 16384");
});

it("reports a missing local GGUF with the setup repair path", async () => {
  await expect(
    loadCachedModel(path.join(os.tmpdir(), "missing-openclaw-model.gguf"), os.tmpdir()),
  ).rejects.toThrow("Run interactive llama.cpp setup or correct params.modelPath");
});

it("bounds Hugging Face manifest metadata while preserving a legitimate response", async () => {
  await withHuggingFaceMetadataFixture(
    { cacheDir: tempDirs.make("llama-cpp-hf-manifest-"), servers },
    "manifest",
    async ({ cacheDir, setPadding }) => {
      const resolve = (source: string) => loadCachedModel(source, cacheDir);
      await expect(resolve("hf:owner/repo")).resolves.toBe(
        path.join(cacheDir, "hf_owner_repo_model.gguf"),
      );
      setPadding("manifest", "x".repeat(16 * 1024 * 1024 + 1));
      await expect(resolve("hf:owner/repo#oversized-manifest")).rejects.toThrow(
        "llama.cpp Hugging Face manifest: JSON response exceeds 16777216 bytes",
      );
    },
  );
});

it("reports the recoverable Hugging Face path when its pinned digest supersedes the index", async () => {
  await withHuggingFaceMetadataFixture(
    { cacheDir: tempDirs.make("llama-embedding-pinned-"), servers },
    "file",
    async ({ cacheDir, source }) => {
      const name = "hf_owner_repo_model.gguf";
      const parent = path.join(cacheDir, "embeddings", sha256Text(source), sha256Text("GGUF"));
      const load = () =>
        ensureLlamaCppModel({
          cacheDir,
          source,
          download: false,
          purpose: "embedding",
          indexedSha256: sha256Text("GGUF-old"),
        });
      await expect(load()).resolves.toBe(path.join(cacheDir, name));
      await fs.unlink(path.join(cacheDir, name));
      await expect(load()).rejects.toThrow(path.join(parent, name));
      await fs.mkdir(parent, { recursive: true });
      await fs.writeFile(path.join(parent, name), "GGUF");
      await expect(load()).resolves.toBe(path.join(parent, name));
    },
    "hf:owner/repo/model.gguf",
  );
});

it("keeps a verified custom Hugging Face artifact available while refreshing its preset", async () => {
  await withHuggingFaceMetadataFixture(
    { cacheDir: tempDirs.make("llama-cpp-hf-file-"), servers },
    "file",
    async ({ cacheDir, setMetadataAvailable, source }) => {
      const presetPath = path.join(cacheDir, "models.ini");
      const model = chatModel("custom-chat", source, 8192, 1024);
      const provider = chatProvider(cacheDir, [model]);

      await ensureManagedLlamaServerForChat({ provider, model });
      setMetadataAvailable(false);
      model.maxTokens = 2048;
      await ensureManagedLlamaServerForChat({ provider, model });

      expect(await fs.readFile(presetPath, "utf8")).toContain("n-predict = 2048");
    },
    "hf:owner/repo/model.gguf",
  );
});

it("reports readiness, optional metrics and bounded inspection bodies independently", async () => {
  const model = {
    id: "embedding-model",
    path: "/models/from-models.gguf",
    status: { value: "loaded" },
  };
  const routes: Record<string, unknown> = {
    "/health": { status: "ok" },
    "/models": { data: [model] },
    "/props?": {
      build_info: "b10357 (689e227db)",
      model_path: "/models/from-props.gguf",
      modalities: { vision: false },
    },
    "/metrics?": "llamacpp:prompt_tokens_total 1\n",
  };
  const inspect = await serveInspection(routes);
  await expect(inspect()).resolves.toEqual({
    engine: "llama.cpp",
    state: "ready",
    backend: undefined,
    buildInfo: "b10357 (689e227db)",
    model: { id: "embedding-model", path: "/models/from-props.gguf" },
    capabilities: { vision: false, draft: false },
    endpoints: { health: "ready", models: "ready", props: "ready", metrics: "ready" },
  });
  routes["/metrics?"] = undefined;
  await expect(inspect()).resolves.toMatchObject({
    state: "ready",
    endpoints: { health: "ready", models: "ready", props: "ready", metrics: "unavailable" },
  });
  await expect(inspect("Model load failed")).resolves.toMatchObject({
    state: "failed",
    loadError: "Model load failed",
    endpoints: { metrics: "unavailable" },
  });
  routes["/metrics?"] = "llamacpp:requests_total 1\n";
  for (const endpoint of ["metrics", "props"]) {
    const route = `/${endpoint}?`;
    const original = routes[route];
    for (const size of [1024 * 1024, 32 * 1024 * 1024]) {
      // Serialize before inspection so fixture work cannot consume its deadline.
      const padding = "x".repeat(size);
      routes[route] = Buffer.from(endpoint === "metrics" ? padding : JSON.stringify({ padding }));
      const oversized = size > 1024 * 1024;
      await expect(inspect()).resolves.toMatchObject({
        state: oversized && endpoint === "props" ? "failed" : "ready",
        endpoints: {
          health: "ready",
          models: "ready",
          props: oversized && endpoint === "props" ? "unavailable" : "ready",
          metrics: oversized && endpoint === "metrics" ? "unavailable" : "ready",
        },
      });
    }
    routes[route] = original;
  }
});

it.each(["missing", "truncated"] as const)(
  "explains how to repair a %s cached chat model without downloading",
  async (state) => {
    const cacheDir = tempDirs.make("llama-cpp-cache-repair-");
    const destination = path.join(cacheDir, DEFAULT_LLAMA_CPP_MODEL_CACHE_FILE);
    if (state === "truncated") {
      await fs.writeFile(destination, "GGUFpartial");
    }
    const fetch = vi.spyOn(globalThis, "fetch");
    const hash = vi.spyOn(llamaServerInstall, "sha256File");
    await expect(loadCachedModel(DEFAULT_LLAMA_CPP_MODEL_URI, cacheDir)).rejects.toMatchObject({
      message:
        (state === "missing"
          ? `Model is not cached at ${destination}.`
          : `Model file is damaged or incomplete at ${destination}.`) +
        " Run openclaw models auth login --provider llama-cpp --method local to download and verify the model.",
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(hash).not.toHaveBeenCalled();
  },
);

it("keeps a shared model load alive for the callers that did not abort", async () => {
  const cacheDir = tempDirs.make("llama-cpp-shared-abort-");
  const destination = path.join(cacheDir, DEFAULT_LLAMA_CPP_MODEL_CACHE_FILE);
  await fs.writeFile(destination, "GGUF");
  await fs.truncate(destination, DEFAULT_LLAMA_CPP_MODEL_SIZE_BYTES);
  const hash = createDeferred<string>();
  const reachedHash = createDeferred<void>();
  onTestFinished(() => hash.resolve("wrong-digest"));
  const sha256 = vi.spyOn(llamaServerInstall, "sha256File").mockImplementation((_file, signal) => {
    reachedHash.resolve();
    return racePromiseWithAbortSignal(hash.promise, signal);
  });
  const load = (signal: AbortSignal) =>
    loadCachedModel(DEFAULT_LLAMA_CPP_MODEL_URI, cacheDir, signal).catch((error: unknown) => error);
  const [a, b, c] = [new AbortController(), new AbortController(), new AbortController()];
  const first = load(a.signal);
  await reachedHash.promise;
  const joined = load(b.signal);
  await setImmediate();
  a.abort(new Error("A stopped"));
  expect(await first).toMatchObject({ cause: a.signal.reason });
  const late = load(c.signal);
  await setImmediate();
  b.abort(new Error("B stopped"));
  expect(await joined).toMatchObject({ cause: b.signal.reason });
  hash.resolve("wrong-digest");
  expect(await late).toMatchObject({
    message: expect.stringContaining("Model file is damaged or incomplete"),
  });
  expect(sha256).toHaveBeenCalledTimes(1);
});
