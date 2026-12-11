import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  ensureLlamaServerInstalled: vi.fn(),
  lookupLlamaServerCuda: vi.fn(),
  resolveManagedLlamaServerPaths: vi.fn(),
  hostManagesLocalService: vi.fn(() => false),
}));
vi.mock("openclaw/plugin-sdk/ssrf-runtime-internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime-internal")>()),
  hasManagedProviderLocalServices: mocks.hostManagesLocalService,
}));
vi.mock("./llama-server-install.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./llama-server-install.js")>()),
  ensureLlamaServerInstalled: mocks.ensureLlamaServerInstalled,
}));
vi.mock("./llama-server-cuda-probe.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./llama-server-cuda-probe.js")>()),
  lookupLlamaServerCuda: mocks.lookupLlamaServerCuda,
}));
vi.mock("./llama-server-assets.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./llama-server-assets.js")>()),
  resolveManagedLlamaServerPaths: mocks.resolveManagedLlamaServerPaths,
}));

import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { withMockedPlatform } from "openclaw/plugin-sdk/test-node-mocks";
import { DEFAULT_LLAMA_CPP_EMBEDDING_CACHE_FILE } from "./defaults.js";
import { lookupDirectIoDefault, startDirectIoProbe } from "./direct-io-default.js";
import { selectLlamaServerAsset } from "./llama-server-assets.js";
import { ensureManagedLlamaServerForChat, prepareManagedLlamaServer } from "./managed-server.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const CHAT = { mode: "configure" as const, id: "chat", path: "/models/chat.gguf" };
const OWNED = "load-mode = dio # OpenClaw default";

afterEach(() => {
  vi.resetAllMocks();
});

async function prepareCustomChat(root: string) {
  const presetPath = path.join(root, "models.ini");
  await prepareManagedLlamaServer({
    localService: {
      command: path.join(root, "custom-server"),
      args: ["--models-preset", presetPath],
    },
    port: 19_438,
    chatModel: CHAT,
    embeddingModelPath: "/models/embedding.gguf",
  });
  return await fs.readFile(presetPath, "utf8");
}

function useManagedPreset(root: string) {
  const presetPath = path.join(root, "models.ini");
  const command = path.join(root, "llama-server");
  mocks.resolveManagedLlamaServerPaths.mockReturnValue({ installDir: root, command, presetPath });
  return { presetPath, command };
}

it.each([
  { platform: "linux", answer: true, expected: true, asked: true },
  { platform: "linux", answer: false, expected: false, asked: true },
  { platform: "linux", answer: undefined, expected: false, asked: true },
  { platform: "darwin", answer: true, expected: false, asked: false },
  { platform: "win32", answer: true, expected: false, asked: false },
] as const)(
  "on $platform a new section gets the line only for a known yes (answer: $answer)",
  async ({ platform, answer, expected, asked }) => {
    const root = tempDirs.make("llama-server-direct-io-");
    mocks.lookupLlamaServerCuda.mockReturnValue(answer);
    const preset = await withMockedPlatform(platform, () => prepareCustomChat(root));
    expect(preset.includes(OWNED)).toBe(expected);
    expect(mocks.lookupLlamaServerCuda.mock.calls.map(([command]) => command)).toEqual(
      asked ? [path.join(root, "custom-server")] : [],
    );
  },
);

// Each test below is its own Gateway process: a preset path and a port no test used before.
// The host starts the router after its first preparation and manages it until a test stops it.
let nextPort = 19_500;
function customRouter(root: string, preset = path.join(root, "models.ini"), port = nextPort++) {
  const prepare = (
    answer: boolean | undefined,
    options: { id?: string; env?: Record<string, string>; preset?: string; port?: number } = {},
  ) => {
    mocks.lookupLlamaServerCuda.mockReturnValue(answer);
    return withMockedPlatform("linux", async () => {
      await prepareManagedLlamaServer({
        localService: {
          command: path.join(root, "custom-server"),
          args: ["--models-preset", options.preset ?? preset],
          env: options.env,
        },
        port: options.port ?? port,
        chatModel: { ...CHAT, id: options.id ?? CHAT.id },
        configuredChatModelIds: ["chat", "other"],
        embeddingModelPath: "/models/embedding.gguf",
      });
      mocks.hostManagesLocalService.mockReturnValue(true);
      return await fs.readFile(preset, "utf8");
    });
  };
  return { preset, port, prepare };
}
const section = (preset: string, id: string) =>
  preset.slice(preset.indexOf(`[${id}]`)).split(/\n\[/u)[0];

it("adds a known yes to a retained section in a process's first update, and keeps it while unknown", async () => {
  const { preset, prepare } = customRouter(tempDirs.make("llama-server-direct-io-first-"));
  // Written by an earlier Gateway process that had no answer.
  await fs.writeFile(preset, "version = 1\n\n[chat]\nmodel = /models/chat.gguf\n");
  const known = await prepare(true);
  expect(section(known, "chat")).toContain(`jinja = true\n${OWNED}\n`);
  expect(await prepare(undefined)).toBe(known);
  expect(await prepare(true)).toBe(known);
});

it("leaves retained sections as they are on a yes while a router is tracked", async () => {
  const { prepare } = customRouter(tempDirs.make("llama-server-direct-io-tracked-"));
  // The first request beat the probe: the router starts with llama.cpp's default.
  const first = await prepare(undefined);
  expect(first).not.toContain("load-mode");
  expect(await prepare(true)).toBe(first);
  // A section this update creates gets the line; the retained one stays as it is.
  const added = await prepare(true, { id: "other" });
  expect(section(added, "other")).toContain(`jinja = true\n${OWNED}\n`);
  expect(section(added, "chat")).toBe(section(first, "chat"));
  expect(await prepare(true)).toBe(added);
});

it.each([
  { reason: "a no", answer: false, env: undefined },
  { reason: "a user's choice", answer: true, env: { LLAMA_ARG_LOAD_MODE: "mmap" } },
])("removes the owned line on $reason while a router is tracked", async ({ answer, env }) => {
  const { prepare } = customRouter(tempDirs.make("llama-server-direct-io-removal-"));
  const known = await prepare(true);
  expect(known).toContain(OWNED);
  expect(await prepare(true)).toBe(known);
  expect(await prepare(answer, { env })).toBe(known.replace(`${OWNED}\n`, ""));
});

it("counts a router as tracked by the preset file it reads, under any name", async () => {
  const root = tempDirs.make("llama-server-direct-io-signal-");
  const { preset, port, prepare } = customRouter(root);
  const first = await prepare(undefined);
  // Another router of this process that shares the preset.
  expect(await prepare(true, { port: nextPort++ })).toBe(first);
  // Other routers that name the preset through a symlink to its directory or to the file.
  await fs.symlink(root, path.join(root, "alias"), "dir");
  await fs.symlink(preset, path.join(root, "link.ini"));
  for (const name of [path.join(root, "alias", "models.ini"), path.join(root, "link.ini")]) {
    expect(await prepare(true, { preset: name, port: nextPort++ })).toBe(first);
  }
  expect((await fs.lstat(path.join(root, "link.ini"))).isSymbolicLink()).toBe(true);
  // A preset no router of this process has read gets the line, also at the first router's origin.
  const other = customRouter(root, path.join(root, "other.ini"), port);
  await fs.copyFile(preset, other.preset);
  expect(section(await other.prepare(true), "chat")).toContain(`jinja = true\n${OWNED}\n`);
  expect(await fs.readFile(preset, "utf8")).toBe(first);
  // A router that named its preset through the link is found from the file's own path.
  const linked = customRouter(root, path.join(root, "alias", "linked.ini"));
  const second = await linked.prepare(undefined);
  expect(await customRouter(root, path.join(root, "linked.ini")).prepare(true)).toBe(second);
});

it("gives a setup candidate's copied sections the line while the active router is tracked", async () => {
  const root = tempDirs.make("llama-server-direct-io-candidate-");
  const { preset, prepare } = customRouter(root);
  const active = await prepare(undefined);
  mocks.lookupLlamaServerCuda.mockReturnValue(true);
  const candidate = await withMockedPlatform("linux", () =>
    prepareManagedLlamaServer({
      localService: {
        command: path.join(root, "custom-server"),
        args: ["--models-preset", preset],
      },
      isolated: true,
      chatModel: { mode: "preserve" },
      mediaModels: [{ id: "ocr", path: "/models/ocr.gguf" }],
    }),
  );
  const copied = candidate.args[candidate.args.indexOf("--models-preset") + 1]!;
  expect(copied).not.toBe(preset);
  expect(section(await fs.readFile(copied, "utf8"), "chat")).toContain(`jinja = true\n${OWNED}\n`);
  expect(await fs.readFile(preset, "utf8")).toBe(active);
});

it("treats the preset as a cold one again once the host manages no local service", async () => {
  const { prepare } = customRouter(tempDirs.make("llama-server-direct-io-stopped-"));
  // The first request beat the probe; the router runs with llama.cpp's default.
  const first = await prepare(undefined);
  expect(await prepare(true)).toBe(first);
  // The router idled out and the host confirmed its exit.
  mocks.hostManagesLocalService.mockReturnValue(false);
  const cold = await prepare(true);
  expect(section(cold, "chat")).toContain(`jinja = true\n${OWNED}\n`);
  expect(cold.replace(`${OWNED}\n`, "")).toBe(first);
});

const PRESET_ARGS = ["--models-preset", "/opt/llama/models.ini"];
const GATEWAY_STARTS: {
  name: string;
  platform: NodeJS.Platform;
  args: string[];
  models: number;
  asked: boolean;
}[] = [
  { name: "a custom router command", platform: "linux", args: PRESET_ARGS, models: 1, asked: true },
  { name: "a non-Linux Gateway", platform: "darwin", args: PRESET_ARGS, models: 1, asked: false },
  {
    name: "a direct --model service",
    platform: "linux",
    args: ["--model", "/m.gguf"],
    models: 1,
    asked: false,
  },
  { name: "no configured models", platform: "linux", args: PRESET_ARGS, models: 0, asked: false },
];

it.each(GATEWAY_STARTS)(
  "at Gateway start: $name (lookup: $asked)",
  ({ platform, args, models, asked }) => {
    const localService = {
      command: "/opt/llama/custom-server",
      args,
      cwd: "/opt/llama",
      env: { CUDA_VISIBLE_DEVICES: "1" },
    };
    mocks.lookupLlamaServerCuda.mockReturnValue(undefined);
    const result = withMockedPlatform(platform, () =>
      startDirectIoProbe({
        baseUrl: "http://127.0.0.1:19439/v1",
        localService,
        models: Array.from({ length: models }, () => ({ id: "chat" }) as never),
      }),
    );
    expect(result).toBeUndefined();
    expect(mocks.lookupLlamaServerCuda.mock.calls).toEqual(
      asked ? [[localService.command, { cwd: "/opt/llama", env: localService.env }]] : [],
    );
  },
);

it("starts no probe at Gateway start for the managed installation or without a provider", async () => {
  const actual = await vi.importActual<typeof import("./llama-server-assets.js")>(
    "./llama-server-assets.js",
  );
  const { command } = actual.resolveManagedLlamaServerPaths(
    actual.selectLlamaServerAsset("linux", process.arch),
  );
  withMockedPlatform("linux", () => {
    startDirectIoProbe(undefined);
    startDirectIoProbe({
      baseUrl: "http://127.0.0.1:19439/v1",
      models: [{ id: "chat" } as never],
      localService: { command, args: ["--models-preset", "/opt/llama/models.ini"] },
    });
  });
  expect(mocks.lookupLlamaServerCuda).not.toHaveBeenCalled();
});

it("removes the owned line on a non-Linux Gateway without a lookup", async () => {
  const root = tempDirs.make("llama-server-direct-io-platform-");
  mocks.lookupLlamaServerCuda.mockReturnValue(true);
  const known = await withMockedPlatform("linux", () => prepareCustomChat(root));
  mocks.lookupLlamaServerCuda.mockClear();
  const moved = await withMockedPlatform("darwin", () => prepareCustomChat(root));
  expect(moved).toBe(known.replace(`${OWNED}\n`, ""));
  expect(mocks.lookupLlamaServerCuda).not.toHaveBeenCalled();
});

// The pinned managed Linux x64 runtimes: the CPU build and the speed-up helper's CUDA build.
const MANAGED_ASSETS = {
  cpu: selectLlamaServerAsset("linux", "x64"),
  cuda: selectLlamaServerAsset("linux", "x64", {
    kind: "cuda",
    devices: [{ driverVersion: "570.26", computeCapability: 8.9 }],
    speedUp: true,
  }),
};

it.each(["cpu", "cuda"] as const)(
  "keeps llama.cpp's default for a managed Linux %s asset without a lookup",
  async (backend) => {
    const root = tempDirs.make("llama-server-direct-io-managed-");
    const { presetPath, command } = useManagedPreset(root);
    const asset = MANAGED_ASSETS[backend];
    mocks.ensureLlamaServerInstalled.mockResolvedValue({ command, asset });
    mocks.lookupLlamaServerCuda.mockReturnValue(true);
    await withMockedPlatform("linux", () =>
      prepareManagedLlamaServer({
        asset,
        port: 19_438,
        chatModel: CHAT,
        embeddingModelPath: "/models/embedding.gguf",
      }),
    );
    expect(await fs.readFile(presetPath, "utf8")).not.toContain("load-mode");
    expect(mocks.lookupLlamaServerCuda).not.toHaveBeenCalled();
  },
);

it.each([
  { name: "a managed Linux x64 CUDA asset", asset: MANAGED_ASSETS.cuda, expected: false },
  { name: "a managed Linux x64 CPU asset", asset: MANAGED_ASSETS.cpu, expected: false },
  { name: "an operator's CUDA command", asset: undefined, expected: true },
])("answers $expected for $name", ({ asset, expected }) => {
  const command = "/opt/llama/custom-server";
  mocks.lookupLlamaServerCuda.mockReturnValue(true);
  const answer = withMockedPlatform("linux", () =>
    lookupDirectIoDefault({ command, asset, chatModel: CHAT }),
  );
  expect(answer).toBe(expected);
  expect(mocks.lookupLlamaServerCuda.mock.calls).toEqual(
    asset ? [] : [[command, { cwd: undefined, env: undefined }]],
  );
});

it("recognizes the default managed installation by its path", async () => {
  const { presetPath } = useManagedPreset(tempDirs.make("llama-server-direct-io-install-"));
  const actual = await vi.importActual<typeof import("./llama-server-assets.js")>(
    "./llama-server-assets.js",
  );
  const managed = actual.resolveManagedLlamaServerPaths(
    actual.selectLlamaServerAsset("linux", process.arch),
  );
  mocks.ensureLlamaServerInstalled.mockResolvedValue({ command: managed.command });
  mocks.lookupLlamaServerCuda.mockReturnValue(true);
  await withMockedPlatform("linux", () =>
    prepareManagedLlamaServer({
      port: 19_438,
      chatModel: CHAT,
      embeddingModelPath: "/models/embedding.gguf",
    }),
  );
  expect(await fs.readFile(presetPath, "utf8")).not.toContain("load-mode");
  expect(mocks.lookupLlamaServerCuda).not.toHaveBeenCalled();
});

it("looks up the answer for the service's launch context, without the request's signal", async () => {
  const root = tempDirs.make("llama-server-direct-io-context-");
  const command = path.join(root, "custom-server");
  mocks.lookupLlamaServerCuda.mockReturnValue(true);
  await withMockedPlatform("linux", () =>
    prepareManagedLlamaServer({
      localService: {
        command,
        args: ["--models-preset", path.join(root, "models.ini")],
        cwd: root,
        env: { CUDA_VISIBLE_DEVICES: "1" },
      },
      port: 19_438,
      chatModel: CHAT,
      embeddingModelPath: "/models/embedding.gguf",
      signal: new AbortController().signal,
    }),
  );
  expect(mocks.lookupLlamaServerCuda.mock.calls).toEqual([
    [command, { cwd: root, env: { CUDA_VISIBLE_DEVICES: "1" } }],
  ]);
});

it.each(["remove", "preserve"] as const)(
  "does no lookup for a preset with no generation models (%s)",
  async (mode) => {
    const root = tempDirs.make("llama-server-direct-io-embedding-only-");
    const presetPath = path.join(root, "models.ini");
    await fs.writeFile(presetPath, "version = 1\n\n[chat]\nmodel = /models/chat.gguf\n");
    mocks.lookupLlamaServerCuda.mockReturnValue(true);
    await withMockedPlatform("linux", () =>
      prepareManagedLlamaServer({
        localService: {
          command: path.join(root, "custom-server"),
          args: ["--models-preset", presetPath],
        },
        port: 19_438,
        chatModel: { mode },
        configuredChatModelIds: [],
        embeddingModelPath: "/models/embedding.gguf",
      }),
    );
    const preset = await fs.readFile(presetPath, "utf8");
    expect(preset).toContain("embedding = true");
    expect(preset).not.toContain("[chat]");
    expect(mocks.lookupLlamaServerCuda).not.toHaveBeenCalled();
  },
);

it("looks up the answer for media models when no chat model is kept", async () => {
  const root = tempDirs.make("llama-server-direct-io-media-only-");
  const presetPath = path.join(root, "models.ini");
  mocks.lookupLlamaServerCuda.mockReturnValue(true);
  await withMockedPlatform("linux", () =>
    prepareManagedLlamaServer({
      localService: {
        command: path.join(root, "custom-server"),
        args: ["--models-preset", presetPath],
      },
      port: 19_438,
      chatModel: { mode: "remove" },
      configuredChatModelIds: [],
      mediaModels: [{ id: "ocr", path: "/models/ocr.gguf" }],
    }),
  );
  expect(await fs.readFile(presetPath, "utf8")).toContain(`jinja = true\n${OWNED}\n`);
});

it.each([
  { name: "a late yes adds no line", first: undefined, second: true },
  { name: "a later unknown keeps the line", first: true, second: undefined },
])(
  "keeps a selected model outside provider.models unchanged on its next request: $name",
  async ({ first, second }) => {
    const root = tempDirs.make("llama-server-direct-io-rebuilt-");
    const presetPath = path.join(root, "models.ini");
    const modelPath = path.join(root, "ocr.gguf");
    await fs.writeFile(modelPath, "GGUF");
    const request = {
      provider: {
        baseUrl: `http://127.0.0.1:${nextPort++}/v1`,
        models: [{ id: "chat" }],
        params: { modelCacheDir: root, mediaModels: { ocr: "ocr", vision: "vision" } },
        localService: {
          command: path.join(root, "custom-server"),
          args: ["--models-preset", presetPath],
        },
      },
      model: { id: "ocr", params: { modelPath } },
    } as unknown as Parameters<typeof ensureManagedLlamaServerForChat>[0];
    await withMockedPlatform("linux", async () => {
      mocks.lookupLlamaServerCuda.mockReturnValue(first);
      await ensureManagedLlamaServerForChat(request);
      const written = await fs.readFile(presetPath, "utf8");
      expect(written.includes(`jinja = true\n${OWNED}\n`)).toBe(first === true);
      // The router has started; the same request rebuilds the section it deleted.
      mocks.hostManagesLocalService.mockReturnValue(true);
      mocks.lookupLlamaServerCuda.mockReturnValue(second);
      await ensureManagedLlamaServerForChat(request);
      expect(await fs.readFile(presetPath, "utf8")).toBe(written);
    });
  },
);

it("passes the Gateway service's signal on to the lookup", () => {
  const { signal } = new AbortController();
  mocks.lookupLlamaServerCuda.mockReturnValue(undefined);
  withMockedPlatform("linux", () =>
    startDirectIoProbe(
      {
        baseUrl: "http://127.0.0.1:19439/v1",
        localService: { command: "/opt/llama/custom-server", args: PRESET_ARGS },
        models: [{ id: "chat" } as never],
      },
      signal,
    ),
  );
  expect(mocks.lookupLlamaServerCuda.mock.calls).toEqual([
    ["/opt/llama/custom-server", { cwd: undefined, env: undefined, signal }],
  ]);
});

it("keeps the preset unchanged between a chat request and an embedding refresh", async () => {
  const root = tempDirs.make("llama-server-direct-io-callers-");
  const presetPath = path.join(root, "models.ini");
  const chatPath = path.join(root, "chat.gguf");
  await fs.writeFile(chatPath, "GGUF");
  const localService = {
    command: path.join(root, "llama-server"),
    args: ["--models-preset", presetPath],
  };
  const model = {
    id: "chat",
    name: "chat",
    reasoning: false,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    params: { modelPath: chatPath, contextSize: 8192 },
    maxTokens: 2048,
  };
  const provider = {
    baseUrl: "http://127.0.0.1:19439/v1",
    localService,
    models: [model],
    params: { modelCacheDir: root },
  };
  mocks.lookupLlamaServerCuda.mockReturnValue(true);
  await withMockedPlatform("linux", async () => {
    await ensureManagedLlamaServerForChat({ provider, model });
    const written = await fs.readFile(presetPath, "utf8");
    expect(written).toContain(`jinja = true\n${OWNED}\n`);
    await prepareManagedLlamaServer({
      chatModel: { mode: "preserve" },
      configuredChatModelIds: ["chat"],
      embeddingModelPath: path.join(root, DEFAULT_LLAMA_CPP_EMBEDDING_CACHE_FILE),
      port: 19_439,
      localService,
    });
    expect(await fs.readFile(presetPath, "utf8")).toBe(written);
  });
});
