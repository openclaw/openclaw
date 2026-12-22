import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  cleanupTrackedTempDirsAsync,
  makeTrackedTempDirAsync,
} from "./test-helpers/fs-fixtures.js";
import { applyPluginUninstallDirectoryRemoval, planPluginUninstall } from "./uninstall.js";

const dirs: string[] = [];
afterEach(() => cleanupTrackedTempDirsAsync(dirs));

it.each(["demo", "extensions"])(
  "never uninstalls the shared extensions root for %s",
  async (pluginId) => {
    const temp = await makeTrackedTempDirAsync("uninstall-root", dirs);
    const extensionsDir = path.join(temp, "extensions", "extensions");
    const sibling = path.join(extensionsDir, "sibling", "important.txt");
    const link = path.join(temp, "link");
    await fs.mkdir(path.dirname(sibling), { recursive: true });
    await fs.writeFile(sibling, "preserve me");
    await fs.symlink(extensionsDir, link, process.platform === "win32" ? "junction" : "dir");
    for (const installPath of [extensionsDir, `${extensionsDir}${path.sep}.`, link]) {
      const plan = planPluginUninstall({
        config: {
          plugins: { installs: { [pluginId]: { source: "npm", spec: pluginId, installPath } } },
        },
        pluginId,
        extensionsDir,
        deleteFiles: true,
      });
      if (!plan.ok) {
        throw new Error("expected an uninstall plan");
      }
      expect(plan.directoryRemoval?.target).toBe(path.join(extensionsDir, pluginId));
      await applyPluginUninstallDirectoryRemoval(plan.directoryRemoval);
      expect(await fs.readFile(sibling, "utf8")).toBe("preserve me");
    }
  },
);
