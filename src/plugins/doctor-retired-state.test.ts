import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineRetiredPluginStateMigration } from "./doctor-retired-state.js";

describe("retired plugin state admission", () => {
  let stateDir: string;
  beforeEach(async () => {
    stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "retired-plugin-state-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(stateDir, { recursive: true, force: true });
  });
  const input = () => ({
    stateDir,
    env: {},
    config: {},
    oauthDir: stateDir,
    context: {
      openPluginStateKeyedStore: () => {
        throw new Error("Retirement must not open canonical state");
      },
    },
  });
  const migration = defineRetiredPluginStateMigration({
    id: "fixture-retired",
    label: "Fixture state",
    intermediateVersion: "2026.9.7",
    findSources: ({ stateDir: root }) => [
      path.join(root, "state.json"),
      { directory: path.join(root, "records"), prefix: "state-", suffix: ".json" },
    ],
  });

  it.each(["startup", undefined] as const)(
    "moves retired files without changing them (%s)",
    async (invocationPurpose) => {
      const params = { ...input(), invocationPurpose };
      await expect(migration.detectLegacyState(params)).resolves.toBeNull();
      await expect(migration.migrateLegacyState(params)).resolves.toEqual({
        changes: [],
        warnings: [],
      });
      await expect(migration.assertSupportedState(params)).resolves.toBeUndefined();
      const source = path.join(stateDir, "state.json");
      const records = path.join(stateDir, "records");
      await fs.mkdir(records);
      await fs.writeFile(path.join(records, "state-1.json"), "record");
      await fs.writeFile(path.join(records, "unrelated.json"), "other");
      const kept = path.join(stateDir, "retired-before-july-2026");
      for (const [contents, name] of [
        ["invalid JSON\n", "state.json"],
        ["second copy", "state.json.2"],
      ] as const) {
        await fs.writeFile(source, contents);
        expect((await migration.detectLegacyState(params))?.preview[0]).toContain(source);
        await expect(migration.assertSupportedState(params)).rejects.toThrow(
          "Move them to another folder, then try again.",
        );
        const result = await migration.migrateLegacyState(params);
        expect(result).toMatchObject({
          changes: [expect.stringContaining(path.join(kept, name))],
          warnings: [],
        });
        expect(result.changes[0]).toContain("2026.9.7");
        await expect(fs.readFile(path.join(kept, name), "utf8")).resolves.toBe(contents);
      }
      await expect(fs.readFile(path.join(kept, "state.json"), "utf8")).resolves.toBe(
        "invalid JSON\n",
      );
      await expect(
        fs.readFile(path.join(records, "retired-before-july-2026", "state-1.json"), "utf8"),
      ).resolves.toBe("record");
      await expect(fs.readFile(path.join(records, "unrelated.json"), "utf8")).resolves.toBe(
        "other",
      );
      await expect(migration.detectLegacyState(params)).resolves.toBeNull();
    },
  );

  it("leaves a file in place of a folder and files outside the state folder", async () => {
    const replaced = path.join(stateDir, "records");
    const outside = path.join(path.dirname(stateDir), `${path.basename(stateDir)}-outside.json`);
    await fs.writeFile(replaced, "not a folder");
    await fs.writeFile(outside, "someone else's file");
    try {
      const result = await defineRetiredPluginStateMigration({
        id: "outside",
        label: "Old state",
        intermediateVersion: "2026.9.7",
        findSources: () => [{ directory: replaced, suffix: ".json" }, outside],
      }).migrateLegacyState(input());
      expect(result).toMatchObject({ changes: [], warningDisposition: "recoverable" });
      expect(result.warnings[0]).toContain(replaced);
      expect(result.warnings[0]).toContain(outside);
      await expect(fs.readFile(replaced, "utf8")).resolves.toBe("not a folder");
      await expect(fs.readFile(outside, "utf8")).resolves.toBe("someone else's file");
    } finally {
      await fs.rm(outside, { force: true });
    }
  });

  it("leaves files behind a linked folder outside the state folder and moves the rest", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "retired-plugin-outside-"));
    try {
      const linked = path.join(stateDir, "linked");
      const external = path.join(linked, "state-1.json");
      const local = path.join(stateDir, "state.json");
      await fs.symlink(outside, linked, "junction");
      await fs.writeFile(external, "external");
      await fs.writeFile(local, "local");
      const kept = path.join(stateDir, "retired-before-july-2026");
      const linkedMigration = defineRetiredPluginStateMigration({
        id: "linked",
        label: "Old state",
        intermediateVersion: "2026.9.7",
        findSources: () => [external, local],
      });
      const detected = await linkedMigration.detectLegacyState(input());
      expect(detected?.preview).toEqual([
        expect.stringMatching(/: move .*state\.json\.$/u),
        expect.stringMatching(/: leave .*state-1\.json\.$/u),
      ]);
      await expect(linkedMigration.collectBackupResources?.(input())).resolves.toEqual([
        { path: local, kind: "file" },
        { path: external, kind: "file" },
        { path: kept, kind: "directory" },
      ]);
      await expect(linkedMigration.migrateLegacyState(input())).resolves.toMatchObject({
        changes: [expect.stringContaining(path.join(kept, "state.json"))],
        warnings: [expect.stringContaining(external)],
        warningDisposition: "recoverable",
      });
      await expect(fs.readdir(outside)).resolves.toEqual(["state-1.json"]);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it("moves the other files when one can't be read", async () => {
    const records = path.join(stateDir, "records");
    const unreadable = path.join(records, "state-1.json");
    await fs.mkdir(records);
    await fs.writeFile(unreadable, "record");
    await fs.writeFile(path.join(stateDir, "state.json"), "local");
    const lstat = fs.lstat;
    vi.spyOn(fs, "lstat").mockImplementation(async (target, options) => {
      if (target === unreadable) {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }
      return await lstat(target, options as undefined);
    });
    await expect(migration.migrateLegacyState(input())).resolves.toMatchObject({
      changes: [expect.stringContaining("state.json")],
      warnings: [expect.stringContaining(unreadable)],
      warningDisposition: "recoverable",
    });
    await expect(fs.readFile(unreadable, "utf8")).resolves.toBe("record");
  });

  it.each(["directory", "symlink"])("leaves a %s in place without traversing it", async (kind) => {
    const source = path.join(stateDir, "state.json");
    if (kind === "directory") {
      await fs.mkdir(source);
    } else {
      await fs.symlink("missing-target", source);
    }
    await expect(migration.assertSupportedState(input())).rejects.toThrow(source);
    await expect(migration.migrateLegacyState(input())).resolves.toEqual({
      changes: [],
      warnings: [expect.stringContaining(source)],
      warningDisposition: "recoverable",
    });
    expect((await fs.lstat(source)).isSymbolicLink()).toBe(kind === "symlink");
  });

  it("surfaces inspection errors and checks standalone runtime paths with the same refusal", async () => {
    const failure = Object.assign(new Error("denied"), { code: "EACCES" });
    vi.spyOn(fs, "lstat").mockRejectedValueOnce(failure);
    await expect(migration.detectLegacyState(input())).rejects.toBe(failure);
    const source = path.join(stateDir, "custom-key");
    await fs.writeFile(source, "key bytes");
    await expect(migration.assertSupportedState(input(), [source])).rejects.toThrow("2026.9.7");
    await expect(fs.readFile(source, "utf8")).resolves.toBe("key bytes");
  });
});
