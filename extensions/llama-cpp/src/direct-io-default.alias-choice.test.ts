import fs from "node:fs/promises";
import path from "node:path";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { withMockedPlatform } from "openclaw/plugin-sdk/test-node-mocks";
import { afterEach, expect, it, vi } from "vitest";
import { ensureManagedLlamaServerForChat } from "./managed-server.js";

vi.mock("./llama-server-cuda-probe.js", async (original) => ({
  ...(await original<object>()),
  lookupLlamaServerCuda: () => true,
}));
const dirs = useAutoCleanupTempDirTracker(afterEach);
let nextPort = 19_406;

// llama.cpp resolves quantization aliases to the section whose raw name sorts last: [book:q4].
it.each([
  {
    name: "keeps the effective alias's mmap choice when the other alias follows it",
    preset: "[book:q4]\nload-mode = mmap\n\n[book:Q4]\nthreads = 4\n",
    kept: "load-mode = mmap",
    absent: "load-mode = dio",
  },
  {
    name: "keeps the effective alias's mmap choice when the other alias precedes it",
    preset: "[book:Q4]\nthreads = 4\n\n[book:q4]\nload-mode = mmap\n",
    kept: "load-mode = mmap",
    absent: "load-mode = dio",
  },
  {
    name: "does not inherit mlock from the alias llama.cpp ignores",
    preset: "[book:q4]\nthreads = 4\n\n[book:Q4]\nmlock = true\n",
    kept: "load-mode = dio",
    absent: "mlock",
  },
])("$name, for a selected model outside the inventory", ({ preset, kept, absent }) =>
  withMockedPlatform("linux", async () => {
    const root = dirs.make("chat-alias-");
    const modelPath = path.join(root, "book.gguf");
    const presetPath = path.join(root, "models.ini");
    await fs.writeFile(modelPath, "GGUF");
    await fs.writeFile(presetPath, preset);
    const request = {
      provider: {
        baseUrl: `http://127.0.0.1:${nextPort++}/v1`,
        models: [{ id: "chat" }],
        params: { modelCacheDir: root, mediaModels: {} },
        localService: {
          command: path.join(root, "custom-server"),
          args: ["--models-preset", presetPath],
        },
      },
      model: { id: "book:Q4", params: { modelPath } },
    } as unknown as Parameters<typeof ensureManagedLlamaServerForChat>[0];
    await ensureManagedLlamaServerForChat(request);
    const written = await fs.readFile(presetPath, "utf8");
    expect(written).toContain(kept);
    expect(written).not.toContain(absent);
  }),
);
