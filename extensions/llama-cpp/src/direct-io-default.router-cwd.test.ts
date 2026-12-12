import fs from "node:fs/promises";
import path from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { withMockedPlatform } from "openclaw/plugin-sdk/test-node-mocks";
import { afterEach, expect, it, vi } from "vitest";
import { buildLlamaServerPreset } from "./llama-server-preset.js";
import { prepareManagedLlamaServer } from "./managed-server.js";

const state = vi.hoisted(() => ({ answer: undefined as boolean | undefined, active: false }));
vi.mock("./llama-server-cuda-probe.js", async (original) => ({
  ...(await original<object>()),
  lookupLlamaServerCuda: () => state.answer,
}));
vi.mock("openclaw/plugin-sdk/ssrf-runtime-internal", async (original) => ({
  ...(await original<object>()),
  hasManagedProviderLocalServices: () => state.active,
}));
const temp = useAutoCleanupTempDirTracker(afterEach);
let nextPort = 18_991;

afterEach(() => {
  state.answer = undefined;
  state.active = false;
});

const options = {
  chatModel: { mode: "configure" as const, id: "chat", path: "/models/chat.gguf" },
  embeddingModelPath: "/models/embedding.gguf",
};
const prepare = (root: string, cwd: string) =>
  prepareManagedLlamaServer({
    ...options,
    port: nextPort++,
    localService: {
      command: path.join(root, "fake-server"),
      args: ["--models-preset", "models.ini"],
      cwd,
    },
  });

// The router opens its relative preset through its working directory as the kernel resolves it:
// the symlink first, then `..`.
it("keeps a running router's relative preset unchanged through its physical cwd", () =>
  withMockedPlatform("linux", async () => {
    const root = temp.make("router-cwd-");
    await fs.mkdir(path.join(root, "release", "bin"), { recursive: true });
    await fs.symlink("release/bin", path.join(root, "current"));
    const cwd = `${root}/current/..`;
    const realCwd = await fs.realpath(cwd);
    expect(realCwd).toBe(path.join(await fs.realpath(root), "release"));
    const initial = buildLlamaServerPreset(undefined, options);
    const physical = path.join(realCwd, "models.ini");
    await fs.writeFile(physical, initial);
    await fs.writeFile(path.join(root, "models.ini"), initial);
    await prepare(root, cwd);
    state.active = true;
    state.answer = true;
    await prepare(root, realCwd);
    expect(await fs.readFile(physical, "utf8")).toBe(initial);
  }));

it("keeps a running router's relative preset unchanged after the directory behind its symlinked cwd is renamed", () =>
  withMockedPlatform("linux", async () => {
    const root = temp.make("router-cwd-");
    await fs.mkdir(path.join(root, "release", "bin"), { recursive: true });
    await fs.symlink("release/bin", path.join(root, "current"));
    const initial = buildLlamaServerPreset(undefined, options);
    await fs.writeFile(path.join(root, "release", "models.ini"), initial);
    await fs.writeFile(path.join(root, "models.ini"), initial);
    await prepare(root, `${root}/current/..`);
    await fs.rename(path.join(root, "release"), path.join(root, "renamed"));
    state.active = true;
    state.answer = true;
    await prepare(root, path.join(root, "renamed"));
    expect(await fs.readFile(path.join(root, "renamed", "models.ini"), "utf8")).toBe(initial);
  }));

it.each([
  { name: "a running router", active: true, line: false },
  { name: "no running router", active: false, line: true },
])(
  "after its working directory is renamed, $name's relative preset gets the line: $line",
  ({ active, line }) =>
    withMockedPlatform("linux", async () => {
      const root = temp.make("router-cwd-");
      const before = path.join(root, "before");
      const after = path.join(root, "after");
      await fs.mkdir(before);
      const initial = buildLlamaServerPreset(undefined, options);
      await fs.writeFile(path.join(before, "models.ini"), initial);
      await prepare(root, before);
      // The router keeps its directory, and the preset it reads through it, under the new name.
      await fs.rename(before, after);
      state.active = active;
      state.answer = true;
      await prepare(root, after);
      const written = await fs.readFile(path.join(after, "models.ini"), "utf8");
      expect(written.includes("load-mode = dio")).toBe(line);
      expect(written === initial).toBe(!line);
    }),
);
