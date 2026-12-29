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
import { withMockedPlatform } from "openclaw/plugin-sdk/test-node-mocks";
import {
  DEFAULT_LLAMA_CPP_MODEL_CACHE_FILE,
  DEFAULT_LLAMA_CPP_MODEL_SIZE_BYTES,
  DEFAULT_LLAMA_CPP_MODEL_URI,
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID,
  LLAMA_CPP_EMBEDDING_PROJECTOR,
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
      `[embeddinggemma-300m-qat-q8_0]${newline}; keep\u2028model = /models/comment.gguf${newline}model = /models/old.gguf ; embedding path${newline}pooling = mean${newline}ubatch-size = 256${newline}`,
  );
  await prepareManagedLlamaServer({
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
  expect(updated).toContain(`model = /models/new.gguf ; embedding path${newline}`);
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

it("follows a canonical reload path on the same origin before acknowledging the preset", async () => {
  await createPresetFixture("reload-redirect");
  const { state, port, baseUrl } = await createReloadServer("127.0.0.1", 0, (res) => {
    res.writeHead(307, { location: "/models" }).end();
  });
  await prepareEmbedding(port);
  await reconcileManagedLlamaServer({ baseUrl });
  await reconcileManagedLlamaServer({ baseUrl });
  expect([state.reloads, state.inspections]).toEqual([1, 1]);
});

it("rejects foreign reload redirects without forwarding the configured header", async () => {
  await createPresetFixture("reload-foreign");
  const foreign = await createReloadServer();
  const { port, baseUrl } = await createReloadServer("127.0.0.1", 0, (res) => {
    res.writeHead(302, { location: new URL("/models", foreign.baseUrl).href }).end();
  });
  await prepareEmbedding(port);
  await expect(
    reconcileManagedLlamaServer({ baseUrl, configuredHeaders: { "X-Access": "configured" } }),
  ).rejects.toThrow(/redirect/i);
  expect(foreign.state.inspections).toBe(0);
});

it("keeps a redirected media revision pending until the reload operation reaches the router", async () => {
  await createPresetFixture("reload-operation");
  let drop = true;
  let visible = false;
  let attempts = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/models?reload=1") {
      attempts++;
      res.writeHead(307, { location: drop ? "/models/" : "/models/?reload=1" }).end();
      return;
    }
    if (req.url === "/models/?reload=1") {
      visible = true;
    }
    res.end(JSON.stringify({ data: visible ? [{ id: "embeddinggemma-2-media" }] : [] }));
  });
  servers.push(server);
  const port = await listen(server, 0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  await prepareManagedLlamaServer({
    chatModel: { mode: "preserve" },
    embeddingModelPath: "/models/embedding.gguf",
    embeddingProjectorPath: "/models/projector.gguf",
    port,
  });
  await expect(reconcileManagedLlamaServer({ baseUrl })).rejects.toThrow(/reload.*redirect/i);
  expect(visible).toBe(false);
  drop = false;
  await reconcileManagedLlamaServer({ baseUrl });
  expect(visible).toBe(true);
  await reconcileManagedLlamaServer({ baseUrl });
  expect(attempts).toBe(2);
});

it("refuses a replacement media identity until the warm router stops", async () => {
  const { presetPath } = await createPresetFixture("warm-generation");
  const server = http.createServer((_req, res) => res.end("{}"));
  onTestFinished(async () => {
    if (server.listening) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });
  const port = await listen(server, 0, "127.0.0.1");
  const prepare = (embeddingLaunchSha256: string) =>
    prepareManagedLlamaServer({
      chatModel: { mode: "preserve" },
      embeddingModelPath: "/models/embedding.gguf",
      embeddingProjectorPath: "/models/projector.gguf",
      embeddingLaunchSha256,
      port,
    });
  await prepare("mean");
  const before = await fs.readFile(presetPath, "utf8");
  await prepare("mean");
  await expect(prepare("last")).rejects.toThrow(/restart.*router/i);
  await expect(prepare("last")).rejects.toThrow(/restart.*router/i);
  expect(await fs.readFile(presetPath, "utf8")).toBe(before);
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
  expect((await prepare("last")).embeddingPresetSha256).toBeDefined();
});

it("settles the warm text worker again on first strict opt-in with the same GGUF", async () => {
  const { tempRoot } = await createPresetFixture("first-strict");
  const { port, baseUrl, state } = await createReloadServer();
  const file = path.join(tempRoot, "model.gguf");
  await fs.writeFile(file, "model");
  const text = await prepareEmbedding(port, baseUrl, file);
  await reconcileManagedLlamaServer({ baseUrl }, text.embeddingWeightsChanged);
  expect(state.unloads).toBe(1);
  state.loaded = true;
  const strict = await prepareManagedLlamaServer({
    chatModel: { mode: "preserve" },
    port,
    embeddingModelPath: file,
    embeddingSha256: await llamaServerInstall.sha256File(file),
    embeddingLaunchSha256: "strict",
    embeddingProjectorPath: "/models/projector.gguf",
  });
  await reconcileManagedLlamaServer({ baseUrl }, strict.embeddingWeightsChanged);
  expect(state.loaded).toBe(false);
  state.loaded = true;
  await reconcileManagedLlamaServer({ baseUrl }, strict.embeddingWeightsChanged);
  expect(state.unloads).toBe(2);
});

it("checks the previous backend listener instead of a persistent API proxy", async () => {
  const { presetPath } = await createPresetFixture("proxy-backend");
  const proxy = await createReloadServer();
  const backend = http.createServer((_req, res) => res.end());
  onTestFinished(async () => {
    if (backend.listening) {
      await backend[Symbol.asyncDispose]();
    }
  });
  const port = await listen(backend, 0);
  const prepare = (embeddingLaunchSha256: string) =>
    prepareManagedLlamaServer({
      chatModel: { mode: "preserve" },
      embeddingModelPath: "/models/embedding.gguf",
      embeddingProjectorPath: "/models/projector.gguf",
      port: proxy.port,
      reconcileBaseUrl: proxy.baseUrl,
      embeddingLaunchSha256,
      localService: {
        command: process.execPath,
        args: ["--host", "127.0.0.1", "--port", String(port), "--models-preset", presetPath],
      },
    });
  await prepare("mean");
  await expect(prepare("last")).rejects.toThrow(/restart.*router/i);
  await backend[Symbol.asyncDispose]();
  expect((await prepare("last")).embeddingPresetSha256).toBeDefined();
});

it("does not claim a user-owned media name during legacy reload", async () => {
  const { presetPath } = await createPresetFixture("operator-slot");
  const { port, baseUrl, state } = await createReloadServer("127.0.0.1", 0, (res) => {
    res.writeHead(307, { location: "/models" }).end();
  });
  await fs.writeFile(presetPath, "version = 1\n[embeddinggemma-2-media]\nmodel = /custom.gguf\n");
  await prepareManagedLlamaServer({
    chatModel: { mode: "preserve" },
    port,
    embeddingModelPath: "/models/embedding.gguf",
  });
  expect(await fs.readFile(presetPath, "utf8")).toContain("/custom.gguf");
  await reconcileManagedLlamaServer({ baseUrl });
  expect([state.reloads, state.inspections]).toEqual([1, 1]);
});

it("requires strict acknowledgement only while a media profile is active", async () => {
  const { presetPath } = await createPresetFixture("active-media");
  const { port, baseUrl, state } = await createReloadServer("127.0.0.1", 0, (res) => {
    res.writeHead(307, { location: "/models" }).end();
  });
  const prepare = (media?: AbortController) =>
    prepareManagedLlamaServer({
      chatModel: { mode: "preserve" },
      port,
      embeddingModelPath: "/models/embedding.gguf",
      ...(media
        ? { embeddingProjectorPath: "/models/projector.gguf", embeddingMediaLifetime: media.signal }
        : {}),
    });
  const a = new AbortController();
  const b = new AbortController();
  await prepare(a);
  await prepare(b);
  a.abort();
  await prepare();
  await expect(reconcileManagedLlamaServer({ baseUrl })).rejects.toThrow(/reload.*redirect/i);
  b.abort();
  await prepare();
  expect(await fs.readFile(presetPath, "utf8")).toContain("OpenClaw managed media embeddings");
  await reconcileManagedLlamaServer({ baseUrl });
  expect(state.inspections).toBe(2);
  const c = new AbortController();
  await prepare(c);
  await expect(reconcileManagedLlamaServer({ baseUrl })).rejects.toThrow(/reload.*redirect/i);
  c.abort();
});

it.each(["cli", "env"] as const)(
  "finds a stopped multi-address backend behind a listening proxy (%s)",
  async (mode) => {
    const { presetPath } = await createPresetFixture("multi-backend");
    const proxy = await createReloadServer();
    const backend = http.createServer((_req, res) => res.end());
    onTestFinished(async () => {
      if (backend.listening) {
        await backend[Symbol.asyncDispose]();
      }
    });
    const port = String(await listen(backend, 0));
    const host = "::1,127.0.0.1";
    const prepare = (embeddingLaunchSha256: string) =>
      prepareManagedLlamaServer({
        chatModel: { mode: "preserve" },
        embeddingModelPath: "/models/embedding.gguf",
        embeddingProjectorPath: "/models/projector.gguf",
        port: proxy.port,
        reconcileBaseUrl: proxy.baseUrl,
        embeddingLaunchSha256,
        localService: {
          command: process.execPath,
          args: [
            "--models-preset",
            presetPath,
            ...(mode === "cli" ? ["--host", host, "--port", port] : []),
          ],
          env: mode === "env" ? { LLAMA_ARG_HOST: host, LLAMA_ARG_PORT: port } : undefined,
        },
      });
    await prepare("mean");
    await expect(prepare("last")).rejects.toThrow(/restart.*router/i);
    await backend[Symbol.asyncDispose]();
    expect((await prepare("last")).embeddingPresetSha256).toBeDefined();
  },
);

it.each(["native", "repeated", "env"] as const)(
  "tracks the effective %s listener across proxy recovery",
  async (mode) => {
    const { tempRoot, presetPath } = await createPresetFixture("effective-listener");
    const proxy = await createReloadServer();
    const backend = http.createServer((_req, res) => res.end());
    onTestFinished(async () => {
      if (backend.listening) {
        await backend[Symbol.asyncDispose]();
      }
    });
    const port = String(await listen(backend, 0));
    const other = String(proxy.port);
    const dir = path.join(tempRoot, "llama.cpp");
    await fs.mkdir(dir);
    const nativePort = mode === "native" ? port : other;
    await fs.writeFile(
      path.join(dir, "config.ini"),
      `[*]\nhost = ::1\nport = ${other}\n[default]\nhost = 127.0.0.1\nport = ${nativePort}\n[unrelated]\nport = ${other}\n`,
    );
    const env = {
      XDG_CONFIG_HOME: tempRoot,
      APPDATA: tempRoot,
      ...(mode === "native" ? {} : { LLAMA_ARG_PORT: mode === "env" ? port : other }),
    };
    const args = [
      "--models-preset",
      presetPath,
      ...(mode === "repeated" ? ["--port", other, "--port", port] : []),
    ];
    const prepare = (embeddingLaunchSha256: string) =>
      prepareManagedLlamaServer({
        chatModel: { mode: "preserve" },
        embeddingModelPath: "/models/embedding.gguf",
        embeddingProjectorPath: "/models/projector.gguf",
        port: proxy.port,
        reconcileBaseUrl: proxy.baseUrl,
        embeddingLaunchSha256,
        localService: { command: process.execPath, args, env },
      });
    await prepare("mean");
    await expect(prepare("last")).rejects.toThrow(/restart.*router/i);
    await backend[Symbol.asyncDispose]();
    expect((await prepare("last")).embeddingPresetSha256).toBeDefined();
  },
);

it.each(["windows", "wildcard", "dual", "aliases", "reset"] as const)(
  "uses the launched listener rather than the live proxy (%s)",
  async (mode) => {
    const { tempRoot, presetPath } = await createPresetFixture("listener-sources");
    const proxy = await createReloadServer();
    const backend = http.createServer((_req, res) => res.end());
    onTestFinished(async () => {
      if (backend.listening) {
        await backend[Symbol.asyncDispose]();
      }
    });
    const port = String(await listen(backend, 0));
    const other = String(proxy.port);
    const dir = path.join(tempRoot, "llama.cpp");
    await fs.mkdir(dir);
    const env: Record<string, string> = { XDG_CONFIG_HOME: tempRoot, APPDATA: tempRoot };
    const args = ["--models-preset", presetPath];
    if (mode === "windows") {
      vi.stubEnv("LLAMA_ARG_PORT", other);
      vi.stubEnv("LLAMA_ARG_HOST", "::1");
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      Object.assign(env, { llama_arg_port: port, Llama_Arg_Host: "127.0.0.1" });
    } else if (mode === "wildcard" || mode === "dual") {
      args.push("--host", mode === "dual" ? "::,0.0.0.0" : "0.0.0.0", "--port", port);
    } else {
      const lines =
        mode === "aliases"
          ? [
              "[default]",
              "host = 127.0.0.1",
              "LLAMA_ARG_HOST = ::1",
              "LLAMA_ARG_PORT = " + other,
              "port = " + port,
            ]
          : [
              "port = " + other,
              "[*]",
              "port = " + port,
              "[default]",
              "port = " + other,
              "[default]",
              "host = 127.0.0.1",
            ];
      await fs.writeFile(path.join(dir, "config.ini"), lines.join("\n") + "\n");
    }
    const prepare = (embeddingLaunchSha256: string) =>
      withMockedPlatform(mode === "windows" ? "win32" : process.platform, () =>
        prepareManagedLlamaServer({
          chatModel: { mode: "preserve" },
          embeddingModelPath: "/models/embedding.gguf",
          embeddingProjectorPath: "/models/projector.gguf",
          port: proxy.port,
          reconcileBaseUrl: proxy.baseUrl,
          embeddingLaunchSha256,
          localService: { command: process.execPath, args, env },
        }),
      );
    await prepare("mean");
    await expect(prepare("last")).rejects.toThrow(/restart.*router/i);
    await backend[Symbol.asyncDispose]();
    expect((await prepare("last")).embeddingPresetSha256).toBeDefined();
  },
);

it.each([
  ["--host", "not-a-loopback.invalid"],
  ["--port", "0"],
])("rejects an untrackable %s before touching the media preset", async (flag, value) => {
  const { presetPath } = await createPresetFixture("untrackable-listener");
  await expect(
    prepareManagedLlamaServer({
      chatModel: { mode: "preserve" },
      embeddingModelPath: "/models/embedding.gguf",
      embeddingProjectorPath: "/models/projector.gguf",
      embeddingLaunchSha256: "mean",
      localService: {
        command: process.execPath,
        args: ["--models-preset", presetPath, flag, value],
      },
    }),
  ).rejects.toThrow(new RegExp(flag));
  await expect(fs.stat(presetPath)).rejects.toMatchObject({ code: "ENOENT" });
});

it("retains a failed reload revision for the next reconciliation", async () => {
  await createPresetFixture("reload-failure");
  const { state, port, baseUrl } = await createReloadServer();
  state.status = 500;
  await prepareEmbedding(port);
  await expect(reconcileManagedLlamaServer({ baseUrl })).rejects.toThrow(
    "llama.cpp preset reload failed: HTTP 500",
  );
  const controller = new AbortController();
  controller.abort(new Error("reload aborted"));
  await expect(reconcileManagedLlamaServer({ baseUrl, signal: controller.signal })).rejects.toBe(
    controller.signal.reason,
  );
  state.status = 200;
  await reconcileManagedLlamaServer({ baseUrl });
  expect(state.reloads).toBe(2);
});

it("retires shared embedding weights when their file is replaced", async () => {
  const { presetPath } = await createPresetFixture("embedding-refill");
  const { port, baseUrl, state } = await createReloadServer();
  const file = path.join(path.dirname(presetPath), "embedding.gguf");
  const prepare = async () => (await prepareEmbedding(port, baseUrl, file)).embeddingWeightsChanged;
  await fs.writeFile(file, "GGUF-A");
  const old = await prepare();
  expect(await prepare()).toBe(old);
  state.holdStop = true;
  state.modelFile = file;
  let completed = false;
  const settled = Promise.all([
    reconcileManagedLlamaServer({ baseUrl }, old),
    reconcileManagedLlamaServer({ baseUrl }, old),
  ]).then(() => {
    completed = true;
  });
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
  await vi.waitFor(() => expect(old?.aborted).toBe(true));
  await expect(reconcileManagedLlamaServer({ baseUrl }, old)).rejects.toThrow();
  const next = await prepare();
  await reconcileManagedLlamaServer({ baseUrl }, next);
  await reconcileManagedLlamaServer({ baseUrl }, await prepare());
  expect(state.unloads).toBe(2);
  await fs.rm(file);
  await vi.waitFor(() => expect(next?.aborted).toBe(true));
});

it("retires shared projector identities and settles only the repaired media slot", async () => {
  const { tempRoot } = await createPresetFixture("projector-refill");
  const file = path.join(tempRoot, "embedding.gguf");
  const projector = path.join(tempRoot, "mmproj.gguf");
  await fs.writeFile(file, "text");
  await fs.writeFile(projector, "original");
  const embeddingSha256 = await llamaServerInstall.sha256File(file);
  const embeddingProjectorSha256 = await llamaServerInstall.sha256File(projector);
  const mediaId = "embeddinggemma-2-media";
  const loaded = new Set([mediaId]);
  const unloads: string[] = [];
  let hold = false;
  const backend = http.createServer(async (req, res) => {
    if (req.url === "/models/unload") {
      let body = "";
      for await (const chunk of req) {
        body += chunk;
      }
      const { model } = JSON.parse(body);
      unloads.push(model);
      if (!hold) {
        loaded.delete(model);
      }
    }
    const data = [DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID, mediaId].map((id) => ({
      id,
      status: { value: loaded.has(id) ? "loaded" : "unloaded" },
    }));
    res.end(JSON.stringify({ data }));
  });
  servers.push(backend);
  const port = await listen(backend);
  const baseUrl = "http://127.0.0.1:" + port + "/v1";
  const prepare = async () =>
    (
      await prepareManagedLlamaServer({
        chatModel: { mode: "preserve" },
        embeddingModelPath: file,
        embeddingSha256,
        embeddingProjectorPath: projector,
        embeddingProjectorSha256,
        port,
      })
    ).embeddingWeightsChanged;
  const text = (await prepareEmbedding(port, baseUrl, file)).embeddingWeightsChanged;
  const old = await prepare();
  const other = await prepare();
  await reconcileManagedLlamaServer({ baseUrl }, old);
  loaded.add(mediaId);
  loaded.add(DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID);
  await fs.writeFile(projector + ".new", "modified");
  await fs.rename(projector + ".new", projector);
  await vi.waitFor(() => expect(old?.aborted).toBe(true));
  expect(other?.aborted).toBe(true);
  expect(text?.aborted).toBe(false);
  await expect(reconcileManagedLlamaServer({ baseUrl }, old)).rejects.toThrow();
  await expect(prepare()).rejects.toThrow(/integrity verification/i);
  await fs.writeFile(projector, "original");
  const repaired = await prepare();
  expect(repaired?.aborted).toBe(false);
  hold = true;
  let ready = false;
  const pending = Promise.all(
    [repaired, await prepare()].map((signal) => reconcileManagedLlamaServer({ baseUrl }, signal)),
  ).then(() => {
    ready = true;
  });
  await vi.waitFor(() => expect(unloads).toEqual([mediaId, mediaId]));
  expect(ready).toBe(false);
  loaded.delete(mediaId);
  await pending;
  expect(loaded.has(DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID)).toBe(true);
  await reconcileManagedLlamaServer({ baseUrl }, repaired);
  expect(unloads).toEqual([mediaId, mediaId]);
  await fs.writeFile(projector, "tampered");
  await vi.waitFor(() => expect(repaired?.aborted).toBe(true));
  expect(text?.aborted).toBe(false);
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
  const { embeddingWeightsChanged } = await prepareEmbedding(origin.port, origin.baseUrl, file);
  await reconcileManagedLlamaServer(origin, embeddingWeightsChanged);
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

it.each(["hf:", "huggingface://"])(
  "keeps a verified %s artifact available while refreshing its preset",
  async (scheme) => {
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
      `${scheme}owner/repo/model.gguf`,
    );
  },
);

it("follows a Hugging Face file that changes while keeping the last verified digest", async () => {
  await withHuggingFaceMetadataFixture(
    { cacheDir: tempDirs.make("llama-cpp-hf-update-"), servers },
    "file",
    async ({ cacheDir, pathInfoBodies, setContents, setMetadataAvailable, source }) => {
      const load = (refreshChanged = true) =>
        ensureLlamaCppModel({ source, cacheDir, download: true, refreshChanged });
      const file = await load();

      await fs.rm(file);
      setMetadataAvailable(false);
      await expect(load()).rejects.toThrow("download failed");
      await fs.writeFile(file, "GGUF");
      await expect(load()).resolves.toBe(file);

      setMetadataAvailable(true);
      setContents("GGUF-updated");
      await fs.writeFile(file, "GGUF-updated");
      const lookups = pathInfoBodies.length;
      await expect(load(false)).rejects.toThrow("download failed");
      expect(pathInfoBodies).toHaveLength(lookups);
      await expect(Promise.all([load(), load()])).resolves.toEqual([file, file]);
      expect(pathInfoBodies).toHaveLength(lookups + 1);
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

it("settles projector download cleanup before its last caller leaves", async () => {
  const cacheDir = tempDirs.make("llama-cpp-projector-abort-");
  const controller = new AbortController();
  const started = createDeferred<AbortSignal | undefined>();
  const finish = createDeferred<void>();
  const events: string[] = [];
  onTestFinished(() => finish.resolve());
  using download = vi
    .spyOn(llamaServerInstall, "downloadVerifiedFile")
    .mockImplementation(async ({ signal }) => {
      started.resolve(signal);
      try {
        await racePromiseWithAbortSignal(finish.promise, signal);
      } finally {
        await setImmediate();
        events.push("cleaned up");
      }
    });
  const load = ensureLlamaCppModel({
    source: LLAMA_CPP_EMBEDDING_PROJECTOR,
    cacheDir,
    download: true,
    signal: controller.signal,
  });
  const signal = await started.promise;
  controller.abort(new Error("index interrupted"));
  await expect(load).rejects.toMatchObject({ cause: controller.signal.reason });
  events.push("caller rejected");
  expect(events).toEqual(["cleaned up", "caller rejected"]);
  expect(signal?.aborted).toBe(true);
  expect(download).toHaveBeenCalledOnce();
});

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
