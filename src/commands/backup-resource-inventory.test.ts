import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { withTempDir } from "../test-utils/temp-dir.js";
import {
  createBackupResourcePlan,
  sealBackupResourceInventory,
} from "./backup-resource-inventory.js";

it("checks protected roots only for possible package content", async () => {
  await withTempDir("backup-resource-package-", async (stateDir) => {
    const packages = path.join(stateDir, "node_modules");
    const workspace = path.join(packages, "kept", "workspace");
    const database = path.join(packages, "core", "state.sqlite");
    const plan = await createBackupResourcePlan({
      stateDir,
      configPaths: [],
      oauthDirs: [],
      workspaceDirs: [workspace],
      excludedWorkspaceDirs: [],
      agentRoots: [],
      pluginResources: [],
      pluginRoots: [],
    });
    const inventory = sealBackupResourceInventory(plan, [{ role: "global", sourcePath: database }]);
    expect(plan.isPackageContent(database)).toBe(true);
    expect(inventory.isPackageContent(database)).toBe(false);

    const ordinary = path.join(stateDir, "node_modules-notes", "document.txt");
    for (const policy of [plan, inventory]) {
      using relative = vi.spyOn(path, "relative");
      expect(policy.isPackageContent(ordinary)).toBe(false);
      expect(relative).not.toHaveBeenCalledWith(workspace, ordinary);
      expect(relative).not.toHaveBeenCalledWith(ordinary, workspace);
      expect(policy.isPackageContent(packages)).toBe(false);
      expect(policy.isPackageContent(workspace)).toBe(false);
      expect(policy.isPackageContent(path.join(workspace, "keep.sqlite"))).toBe(false);
      expect(policy.isPackageContent(path.join(packages, "kept", "other"))).toBe(true);
    }
  });
});

it.each(["plan", "inventory"] as const)(
  "%s checks privacy once per traversal and observes later markers",
  async (kind) => {
    await withTempDir("backup-resource-privacy-", async (root) => {
      const stateDir = await fs.realpath(root);
      const parent = path.join(stateDir, "tmp");
      const protectedPath = path.join(parent, "durable");
      await fs.mkdir(protectedPath, { recursive: true });
      const resources = await createBackupResourcePlan({
        stateDir,
        configPaths: [],
        oauthDirs: [],
        workspaceDirs: [protectedPath],
        excludedWorkspaceDirs: [],
        agentRoots: [],
        pluginResources: [],
        pluginRoots: [],
      });
      const policy = kind === "plan" ? resources : sealBackupResourceInventory(resources, []);
      const marker = path.join(parent, ".openclaw-private-update-capture");
      let markerProbes = 0;
      const originalLstatSync = fsSync.lstatSync.bind(fsSync);
      using _ = vi.spyOn(fsSync, "lstatSync").mockImplementation((target, options) => {
        if (String(target) === marker) {
          markerProbes += 1;
        }
        return originalLstatSync(target, options);
      });

      expect(policy.isTraversable(parent)).toBe(true);
      expect(markerProbes).toBe(1);
      expect(policy.isIncluded(parent)).toBe(false);
      expect(policy.isIncluded(protectedPath)).toBe(true);

      await fs.writeFile(marker, "openclaw-private-update-capture-v1\n");
      expect(policy.isTraversable(parent)).toBe(false);
      expect(policy.isIncluded(protectedPath)).toBe(false);
      await fs.writeFile(marker, "incomplete");
      expect(() => policy.isTraversable(parent)).toThrow("Private update capture marker");
      expect(() => policy.isIncluded(protectedPath)).toThrow("Private update capture marker");
    });
  },
);
