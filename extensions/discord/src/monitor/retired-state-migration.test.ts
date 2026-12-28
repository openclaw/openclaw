import "openclaw/plugin-sdk/compiled-subprocess-testing";
import fs from "node:fs/promises";
import path from "node:path";
import type { PluginDoctorStateMigration } from "openclaw/plugin-sdk/runtime-doctor-migrations";
import * as temp from "openclaw/plugin-sdk/temp-path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { stateMigrations } from "../../doctor-contract-api.js";

const migration = stateMigrations.find((entry) => entry.id === "discord-retired-state");
if (!migration) {
  throw new Error("Discord retired-state declaration is missing");
}

let stateWorkspace: temp.TempWorkspace;
let input: Parameters<PluginDoctorStateMigration["detectLegacyState"]>[0];

beforeEach(async () => {
  const rootDir = temp.resolvePreferredOpenClawTmpDir();
  stateWorkspace = await temp.tempWorkspace({ rootDir, prefix: "discord-state-" });
  const stateDir = stateWorkspace.dir;
  input = {
    config: {},
    env: { OPENCLAW_STATE_DIR: stateDir },
    stateDir,
    oauthDir: path.join(stateDir, "credentials"),
    context: {
      openPluginStateKeyedStore: vi.fn(() => {
        throw new Error("Retired JSON must not open canonical stores");
      }),
    },
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await stateWorkspace.cleanup();
});

it.each(["model-picker-preferences.json", "thread-bindings.json"])(
  "moves retired %s into the kept folder",
  async (name) => {
    expect(await migration.detectLegacyState(input)).toBeNull();
    const sourcePath = path.join(input.stateDir, "discord", name);
    const keptDirectory = path.join(input.stateDir, "discord", "retired-before-july-2026");
    const bytes = Buffer.from([0xff, 0x7b, 0x00, 0x0a]);
    await fs.mkdir(path.dirname(sourcePath), { recursive: true });
    await fs.writeFile(sourcePath, bytes);
    expect(await migration.detectLegacyState(input)).toEqual({
      preview: [expect.stringContaining(sourcePath)],
    });

    const result = await migration.migrateLegacyState(input);

    expect(result).toEqual({
      changes: [expect.stringContaining(`${keptDirectory}: ${name}.`)],
      warnings: [],
    });
    expect(await fs.readFile(path.join(keptDirectory, name))).toEqual(bytes);
    expect(await fs.readdir(path.dirname(sourcePath))).toEqual(["retired-before-july-2026"]);
    expect(await migration.detectLegacyState(input)).toBeNull();
    expect(await migration.migrateLegacyState(input)).toEqual({ changes: [], warnings: [] });
    expect(input.context.openPluginStateKeyedStore).not.toHaveBeenCalled();
  },
);

it.each([
  ["a relative symlink", "link"],
  ["a directory at the file path", "directory"],
  ["a kept folder path taken by a file", "blocked"],
  ["a kept folder that links elsewhere", "linked-folder"],
] as const)("leaves the file in place without stopping for %s", async (_case, setup) => {
  const discordDir = path.join(input.stateDir, "discord");
  const sourcePath = path.join(discordDir, "thread-bindings.json");
  const keptDirectory = path.join(discordDir, "retired-before-july-2026");
  let savedPath = sourcePath;
  await fs.mkdir(discordDir, { recursive: true });
  if (setup === "link") {
    await fs.writeFile(path.join(discordDir, "saved-thread-bindings.json"), "saved");
    await fs.symlink("saved-thread-bindings.json", sourcePath);
  } else if (setup === "directory") {
    savedPath = path.join(sourcePath, "inside.json");
    await fs.mkdir(sourcePath);
    await fs.writeFile(savedPath, "saved");
  } else {
    await fs.writeFile(sourcePath, "saved");
    if (setup === "blocked") {
      await fs.writeFile(keptDirectory, "not a folder");
    } else {
      await fs.mkdir(path.join(input.stateDir, "elsewhere"));
      await fs.symlink(path.join(input.stateDir, "elsewhere"), keptDirectory);
    }
  }

  const result = await migration.migrateLegacyState(input);

  expect(result).toEqual({
    changes: [],
    warnings: [expect.stringContaining(sourcePath)],
    warningDisposition: "recoverable",
  });
  expect(await fs.readFile(savedPath, "utf8")).toBe("saved");
});

it("keeps an earlier kept copy when the same file is moved again", async () => {
  const discordDir = path.join(input.stateDir, "discord");
  const keptDirectory = path.join(discordDir, "retired-before-july-2026");
  await fs.mkdir(keptDirectory, { recursive: true });
  await fs.writeFile(path.join(keptDirectory, "thread-bindings.json"), "earlier");
  await fs.writeFile(path.join(discordDir, "thread-bindings.json"), "later");
  await fs.writeFile(path.join(discordDir, "thread-bindings.json.migrated"), "bridge archive");

  await migration.migrateLegacyState(input);

  expect(await fs.readFile(path.join(keptDirectory, "thread-bindings.json"), "utf8")).toBe(
    "earlier",
  );
  expect(await fs.readFile(path.join(keptDirectory, "thread-bindings.json.2"), "utf8")).toBe(
    "later",
  );
  expect(await fs.readFile(path.join(discordDir, "thread-bindings.json.migrated"), "utf8")).toBe(
    "bridge archive",
  );
});

it("does not report inaccessible retired state as absent", async () => {
  const error = Object.assign(new Error("inspection denied"), { code: "EACCES" });
  vi.spyOn(fs, "lstat").mockRejectedValue(error);

  await expect(migration.detectLegacyState(input)).rejects.toBe(error);
  await expect(migration.migrateLegacyState(input)).rejects.toBe(error);
  expect(await fs.readdir(input.stateDir)).toEqual([]);
});
