import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { withTempDir } from "../test-utils/temp-dir.js";
import {
  createBackupResourcePlan,
  sealBackupResourceInventory,
} from "./backup-resource-inventory.js";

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

it("checks protected roots only when they can change a volatility decision", async () => {
  await withTempDir("backup-volatility-", async (stateDir) => {
    const workspace = path.join(stateDir, "logs", "workspace");
    const resources = await createBackupResourcePlan({
      stateDir,
      configPaths: [],
      oauthDirs: [],
      workspaceDirs: [workspace],
      excludedWorkspaceDirs: [],
      agentRoots: [],
      pluginResources: [],
      pluginRoots: [],
    });
    const inventory = sealBackupResourceInventory(resources, []);
    const ordinary = path.join(stateDir, "notes.md");
    using relative = vi.spyOn(path, "relative");
    expect(inventory.isVolatile(ordinary)).toBe(false);
    const touchedWorkspace = () =>
      relative.mock.calls.some((pair) =>
        pair.some((value) => path.basename(value) === "workspace"),
      );
    expect(touchedWorkspace()).toBe(false);
    expect(inventory.isVolatile(path.join(stateDir, "logs", "session.log"))).toBe(true);
    expect(touchedWorkspace()).toBe(true);
    expect(inventory.isVolatile(path.join(workspace, "session.log"))).toBe(false);
    expect(inventory.isVolatile(path.join(workspace, "session.tmp"))).toBe(true);
  });
});
