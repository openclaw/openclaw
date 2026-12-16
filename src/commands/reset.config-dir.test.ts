import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createNonExitingRuntime } from "../runtime.js";
import { resetCommand } from "./reset.js";

vi.mock("../daemon/service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/service.js")>()),
  resolveGatewayService: () => ({ isLoaded: async () => false }),
}));

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function withConfigEnv<T>(
  stateDir: string,
  configPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = {
    OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR,
    OPENCLAW_CONFIG_PATH: process.env.OPENCLAW_CONFIG_PATH,
  };
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

it("refuses a directory config path during config-only reset and keeps its contents", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-reset-config-dir-"));
  tempDirs.push(root);
  const stateDir = path.join(root, "state");
  const workspaceDir = path.join(stateDir, "workspace");
  const notePath = path.join(workspaceDir, "handoff.md");
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.writeFile(notePath, "keep me", "utf8");
  const runtime = { ...createNonExitingRuntime(), log: vi.fn(), error: vi.fn() };

  // Misconfigured: points at the state directory instead of openclaw.json.
  await withConfigEnv(stateDir, stateDir, async () => {
    await expect(
      resetCommand(runtime, { scope: "config", yes: true, nonInteractive: true }),
    ).rejects.toMatchObject({ name: "ExitError", code: 1 });
  });
  expect(runtime.error).toHaveBeenCalledWith(expect.stringMatching(/directory/i));
  await expect(fs.readFile(notePath, "utf8")).resolves.toBe("keep me");
  await expect(fs.stat(workspaceDir)).resolves.toBeTruthy();
});

it("still removes the config file when OPENCLAW_CONFIG_PATH names a real file", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-reset-config-file-"));
  tempDirs.push(root);
  const stateDir = path.join(root, "state");
  const configPath = path.join(stateDir, "openclaw.json");
  await fs.mkdir(stateDir, { recursive: true });
  await fs.writeFile(configPath, "{}", "utf8");
  const runtime = { ...createNonExitingRuntime(), log: vi.fn(), error: vi.fn() };

  await withConfigEnv(stateDir, configPath, async () => {
    await resetCommand(runtime, { scope: "config", yes: true, nonInteractive: true });
  });
  await expect(fs.access(configPath)).rejects.toMatchObject({ code: "ENOENT" });
});
