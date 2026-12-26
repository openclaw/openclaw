import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { withTestDir } from "../test-helpers/temp-dir.js";
import {
  resolveFnmShellNodePath,
  resolveLaunchableNodePath,
  resolveStableNodePath,
} from "./stable-node-path.js";

describe("resolveStableNodePath", () => {
  it("returns non-cellar paths unchanged", async () => {
    await expect(resolveStableNodePath("/usr/local/bin/node")).resolves.toBe("/usr/local/bin/node");
  });

  it("prefers the Homebrew opt symlink for default and versioned formulas", async () => {
    await withTestDir({ prefix: "openclaw-stable-node-" }, async (prefix) => {
      const defaultNode = path.join(prefix, "Cellar", "node", "25.9.0", "bin", "node");
      const versionedNode = path.join(prefix, "Cellar", "node@22", "22.22.3", "bin", "node");
      const optDefault = path.join(prefix, "opt", "node", "bin", "node");
      const optVersioned = path.join(prefix, "opt", "node@22", "bin", "node");

      await fs.mkdir(path.dirname(optDefault), { recursive: true });
      await fs.mkdir(path.dirname(optVersioned), { recursive: true });
      await fs.writeFile(optDefault, "", "utf8");
      await fs.writeFile(optVersioned, "", "utf8");

      using stat = vi.spyOn(fsSync, "statSync");
      await expect(resolveStableNodePath(defaultNode)).resolves.toBe(optDefault);
      await expect(resolveStableNodePath(versionedNode)).resolves.toBe(optVersioned);
      expect(stat).not.toHaveBeenCalled();
    });
  });

  it("falls back to the bin symlink for the default formula, otherwise original path", async () => {
    await withTestDir({ prefix: "openclaw-stable-node-" }, async (prefix) => {
      const defaultNode = path.join(prefix, "Cellar", "node", "25.9.0", "bin", "node");
      const versionedNode = path.join(prefix, "Cellar", "node@22", "22.22.3", "bin", "node");
      const binNode = path.join(prefix, "bin", "node");

      await fs.mkdir(path.dirname(binNode), { recursive: true });
      await fs.writeFile(binNode, "", "utf8");

      await expect(resolveStableNodePath(defaultNode)).resolves.toBe(binNode);
      await expect(resolveStableNodePath(versionedNode)).resolves.toBe(versionedNode);
      await fs.rm(binNode);
      await expect(resolveStableNodePath(defaultNode)).resolves.toBe(defaultNode);
    });
  });
});

describe("resolveFnmShellNodePath", () => {
  it("resolves shell-scoped runtime links to the persistent installation path", async () => {
    await withTestDir({ prefix: "openclaw-stable-node-" }, async (prefix) => {
      const installation = path.join(prefix, "fnm", "node-versions", "v26.13.1", "installation");
      const shellScoped = path.join(prefix, "fnm_multishells", "38344_1795483895345");
      const shellNode = path.join(shellScoped, "node.exe");
      const installedNode = path.join(installation, "node.exe");

      await fs.mkdir(installation, { recursive: true });
      await fs.writeFile(installedNode, "", "utf8");
      await fs.mkdir(path.dirname(shellScoped), { recursive: true });
      await fs.symlink(
        installation,
        shellScoped,
        process.platform === "win32" ? "junction" : "dir",
      );

      const current = path.join(prefix, "current");
      await fs.symlink(installation, current, process.platform === "win32" ? "junction" : "dir");
      const alias = path.join(current, "node.exe");

      await expect(resolveFnmShellNodePath(shellNode)).resolves.toBe(
        await fs.realpath(installedNode),
      );
      await expect(resolveFnmShellNodePath(alias)).resolves.toBe(alias);
      await expect(resolveStableNodePath(shellNode)).resolves.toBe(shellNode);
      expect(resolveLaunchableNodePath(shellNode)).toBe(shellNode);
    });
  });
});

describe("resolveLaunchableNodePath", () => {
  it("keeps the running Cellar executable until an upgrade removes it", async () => {
    await withTestDir({ prefix: "openclaw-launchable-node-" }, async (prefix) => {
      const cellarNode = path.join(prefix, "Cellar", "node", "26.8.1", "bin", "node");
      const optNode = path.join(prefix, "opt", "node", "bin", "node");
      await fs.mkdir(path.dirname(cellarNode), { recursive: true });
      await fs.mkdir(path.dirname(optNode), { recursive: true });
      await fs.writeFile(cellarNode, "", "utf8");
      await fs.writeFile(optNode, "", "utf8");

      expect(resolveLaunchableNodePath(cellarNode)).toBe(cellarNode);
      await fs.rm(cellarNode);
      expect(resolveLaunchableNodePath(cellarNode)).toBe(optNode);
      await fs.rm(optNode);
      expect(resolveLaunchableNodePath(cellarNode)).toBe(cellarNode);
    });
  });
});
