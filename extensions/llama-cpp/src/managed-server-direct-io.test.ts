import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  lookupDirectIoDefault: vi.fn(),
  hostManagesLocalService: vi.fn(() => false),
}));
vi.mock("openclaw/plugin-sdk/ssrf-runtime-internal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime-internal")>()),
  hasManagedProviderLocalServices: mocks.hostManagesLocalService,
}));
vi.mock("./direct-io-default.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./direct-io-default.js")>()),
  lookupDirectIoDefault: mocks.lookupDirectIoDefault,
}));

import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { prepareManagedLlamaServer } from "./managed-server.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const OWNED = "load-mode = dio # OpenClaw default";

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

// Each router below is its own Gateway process: a preset path and a port no test used before.
// The host starts the router after its first preparation and manages it until a test stops it.
let nextPort = 19_500;
function customRouter(root: string, preset = path.join(root, "models.ini"), port = nextPort++) {
  const command = path.join(root, "custom-server");
  const prepare = async (
    answer: boolean | undefined,
    options: { id?: string; modelPath?: string; env?: Record<string, string>; port?: number } = {},
  ) => {
    mocks.lookupDirectIoDefault.mockReturnValue(answer);
    await prepareManagedLlamaServer({
      localService: { command, args: ["--models-preset", preset], env: options.env },
      port: options.port ?? port,
      chatModel: {
        mode: "configure",
        id: options.id ?? "chat",
        path: options.modelPath ?? "/models/chat.gguf",
      },
      configuredChatModelIds: ["chat", "other"],
      embeddingModelPath: "/models/embedding.gguf",
    });
    mocks.hostManagesLocalService.mockReturnValue(true);
    return await fs.readFile(preset, "utf8");
  };
  return { command, preset, port, prepare };
}
const section = (preset: string, id: string) =>
  preset.slice(preset.indexOf(`[${id}]`)).split(/\n\[/u)[0];

it("leaves retained sections as they are on a yes while a router is tracked, until it stops", async () => {
  const { command, prepare } = customRouter(tempDirs.make("llama-server-direct-io-tracked-"));
  // The first request beat the probe: the router starts with llama.cpp's default.
  const first = await prepare(undefined);
  expect(first).not.toContain("load-mode");
  expect(mocks.lookupDirectIoDefault).toHaveBeenCalledWith(
    expect.objectContaining({ command, localService: expect.objectContaining({ command }) }),
  );
  expect(await prepare(true)).toBe(first);
  // A section this update creates gets the line; the retained one stays as it is.
  const added = await prepare(true, { id: "other" });
  expect(section(added, "other")).toContain(`jinja = true\n${OWNED}\n`);
  expect(section(added, "chat")).toBe(section(first, "chat"));
  expect(await prepare(true)).toBe(added);
  // The router idled out and the host confirmed its exit: the preset is a cold one again.
  mocks.hostManagesLocalService.mockReturnValue(false);
  const cold = await prepare(true);
  expect(section(cold, "chat")).toContain(`jinja = true\n${OWNED}\n`);
  expect(cold.replace(`${OWNED}\n`, "")).toBe(added);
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

it("tracks a router by the preset path it reads", async () => {
  const root = tempDirs.make("llama-server-direct-io-path-");
  const { preset, port, prepare } = customRouter(root);
  const first = await prepare(undefined);
  // Another router of this process that shares the preset.
  expect(await prepare(true, { port: nextPort++ })).toBe(first);
  // A preset no router of this process has read gets the line, also at the first router's origin.
  const other = customRouter(root, path.join(root, "other.ini"), port);
  await fs.copyFile(preset, other.preset);
  expect(section(await other.prepare(true), "chat")).toContain(`jinja = true\n${OWNED}\n`);
  expect(await fs.readFile(preset, "utf8")).toBe(first);
});

// A preset written before, by a router the host no longer runs, that this process cannot replace.
async function readOnlyRouter(code: string, seed?: { answer: boolean | undefined }) {
  const router = customRouter(tempDirs.make("llama-server-direct-io-read-only-"));
  const written = seed && (await router.prepare(seed.answer));
  mocks.hostManagesLocalService.mockReturnValue(false);
  const writeFile = fs.writeFile;
  vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, options) => {
    if (typeof file === "string" && file.startsWith(`${router.preset}.tmp-`)) {
      throw Object.assign(new Error(`${code}: ${file}`), { code });
    }
    return await writeFile(file, data, options);
  });
  return { ...router, written };
}

it.each([
  { name: "adds the line", seed: undefined, env: undefined },
  { name: "removes the line for the operator's choice", seed: true, env: { LLAMA_ARG_MMAP: "1" } },
])("starts from a preset it cannot replace when it only $name", async ({ seed, env }) => {
  const { prepare, written } = await readOnlyRouter("EACCES", { answer: seed });
  expect(await prepare(true, { env })).toBe(written);
});

const SEED = { answer: undefined };
it.each([
  { name: "a model path change", code: "EACCES", modelPath: "/models/other.gguf", seed: SEED },
  { name: "another write error", code: "ENOSPC", seed: SEED },
  { name: "a missing preset", code: "EROFS" },
])("still fails on a preset it cannot replace for $name", async ({ code, modelPath, seed }) => {
  const { prepare } = await readOnlyRouter(code, seed);
  await expect(prepare(true, { modelPath })).rejects.toMatchObject({ code });
});
