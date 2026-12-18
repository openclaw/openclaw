import fs from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { commitMemoryContent } from "./memory-file-write.js";
import { createMemoryCoreTestHarness } from "./test-helpers.js";

const { createTempWorkspace } = createMemoryCoreTestHarness();

it.skipIf(process.platform === "win32")(
  "creates private files and preserves existing file and directory modes",
  async () => {
    const workspace = await createTempWorkspace("workspace-mode-");
    await fs.chmod(workspace, 0o770);
    const filePath = path.join(workspace, "MEMORY.md");
    const publish = (content: string) =>
      commitMemoryContent({ filePath, tempPrefix: "memory", content });
    await publish("# Memory\n");
    expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600);
    await fs.chmod(filePath, 0o620);
    await publish("# Updated memory\n");
    expect((await fs.stat(filePath)).mode & 0o777).toBe(0o620);
    expect((await fs.stat(workspace)).mode & 0o777).toBe(0o770);
  },
);
