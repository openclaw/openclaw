import fs from "node:fs/promises";
import path from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, expect, it, vi } from "vitest";
import { prepareManagedLlamaServer } from "./src/managed-server.js";

const service = vi.hoisted(() => ({ active: false, capable: undefined as boolean | undefined }));
vi.mock("./src/llama-server-cuda-probe.js", async (get) => ({
  ...(await get<object>()),
  lookupLlamaServerCuda: () => service.capable,
}));
vi.mock("openclaw/plugin-sdk/ssrf-runtime-internal", async (get) => ({
  ...(await get<object>()),
  hasManagedProviderLocalServices: () => service.active,
}));
const dirs = useAutoCleanupTempDirTracker(afterEach);

it("preserves the active relative file link when its working directory moves", async () => {
  const root = dirs.make("preset-file-link-");
  const before = path.join(root, "release");
  const after = path.join(root, "previous-release");
  await fs.mkdir(before);
  const options = {
    chatModel: { mode: "configure" as const, id: "chat", path: "/models/chat.gguf" },
    embeddingModelPath: "/models/embedding.gguf",
    port: 31975,
  };
  const prepare = (cwd: string, file: string) =>
    prepareManagedLlamaServer({
      ...options,
      localService: {
        command: path.join(root, "fixture-server"),
        cwd,
        args: ["--models-preset", file],
      },
    });
  // The file is already in steady state, so the initial preparation preserves the link.
  await prepare(before, "seed.ini");
  await fs.rename(path.join(before, "seed.ini"), path.join(before, "target.ini"));
  await fs.symlink("target.ini", path.join(before, "router.ini"));
  await prepare(before, "router.ini");
  service.active = true;
  const original = await fs.readFile(path.join(before, "router.ini"), "utf8");
  await fs.rename(before, after);
  service.capable = true;
  await prepare(after, "target.ini");
  expect(await fs.readFile(path.join(after, "router.ini"), "utf8")).toBe(original);
});
