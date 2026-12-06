import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { clearPluginRegistryLoadCache } from "../plugins/loader.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { runMemorySearchHealthContribution } from "./doctor-health-contribution-runners.workspace.js";
import { createDoctorHealthFlowContext } from "./doctor-health-contributions.test-support.js";

const { note, unexpectedRuntime } = vi.hoisted(() => ({
  note: vi.fn(),
  unexpectedRuntime: vi.fn(() => {
    throw new Error("ordinary Doctor must not load the memory runtime");
  }),
}));

const expectNote = (message: string) => expect(note).toHaveBeenCalledWith(message, "Memory search");

function plugin(dreaming: boolean, enabled?: boolean, frequency = "0 */4 * * *") {
  return {
    ...(enabled === undefined ? {} : { enabled }),
    config: { dreaming: { enabled: dreaming, frequency } },
  };
}

function memoryConfig(workspace: string, plugins: OpenClawConfig["plugins"]): OpenClawConfig {
  return {
    agents: { defaults: { workspace } },
    memory: { search: { enabled: false, rememberAcrossConversations: false } },
    plugins: { ...plugins, entries: { "memory-core": plugin(true, true), ...plugins?.entries } },
  };
}

function run(cfg: OpenClawConfig) {
  return runMemorySearchHealthContribution(
    createDoctorHealthFlowContext({ cfg, options: { nonInteractive: true } }),
  );
}

vi.mock("../../packages/terminal-core/src/note.js", async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import("../../packages/terminal-core/src/note.js")>()),
    note,
  };
});
vi.mock("../plugins/memory-runtime.js", async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import("../plugins/memory-runtime.js")>()),
    getActiveMemorySearchManagerCore: unexpectedRuntime,
    resolveActiveMemoryBackendConfig: unexpectedRuntime,
  };
});

let root: string;
let imported: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-memory-output-"));
  imported = path.join(root, "plugin-imported");
  for (const id of ["memory-core", "memory-provider"]) {
    const dir = path.join(root, "bundled", id);
    fs.mkdirSync(dir, { recursive: true });
    const write = (name: string, content: string) =>
      fs.writeFileSync(path.join(dir, name), content);
    write(
      "openclaw.plugin.json",
      JSON.stringify({ id, kind: "memory", configSchema: { type: "object" } }),
    );
    write("index.js", `require("node:fs").writeFileSync(${JSON.stringify(imported)}, "imported");`);
  }
});

beforeEach(() => {
  for (const mock of [note, unexpectedRuntime]) {
    mock.mockClear();
  }
  clearPluginRegistryLoadCache();
  vi.stubEnv("OPENCLAW_STATE_DIR", path.join(root, "state"));
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", path.join(root, "bundled"));
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", undefined);
  vi.stubEnv("OPENCLAW_SKIP_CRON", undefined);
});

afterEach(async () => {
  await closeOpenClawStateDatabaseAsync();
  vi.unstubAllEnvs();
  expect(unexpectedRuntime).not.toHaveBeenCalled();
  expect(fs.existsSync(imported)).toBe(false);
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

it.each<[string, OpenClawConfig["plugins"]]>([
  ["legacy Dreaming enabled", {}],
  ["no memory slot", { slots: { memory: "none" } }],
  ["a selected provider", { slots: { memory: "memory-provider" } }],
])("reports memory search for %s without initializing memory", async (_label, plugins) => {
  await run(memoryConfig("/missing-doctor-memory-workspace", plugins));

  expectNote("Memory search is explicitly disabled (enabled: false).");
  expect(note).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(resolveOpenClawStateSqlitePath())).toBe(false);
});
