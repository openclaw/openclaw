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

      // A protected child keeps its excluded parent traversable, with one filesystem scan.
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

it.each(["plan", "inventory"] as const)(
  "%s keeps transient rules inside a redirected browser data root",
  async (kind) => {
    await withTempDir("backup-resource-redirect-", async (root) => {
      const stateDir = await fs.realpath(root);
      const cacheRoot = path.join(stateDir, "browser", "openclaw", "user-data", "Default", "Cache");
      await fs.mkdir(path.join(cacheRoot, "Default"), { recursive: true });
      const resources = await createBackupResourcePlan({
        stateDir,
        configPaths: [],
        oauthDirs: [],
        workspaceDirs: [],
        excludedWorkspaceDirs: [],
        agentRoots: [],
        pluginResources: [],
        pluginRoots: [],
        // The operator moved the browser's data root below the cache position, so the
        // cache rule must stand down while the unrelated transient rules keep working.
        chromiumExtraArgs: [`--user-data-dir=${path.join(cacheRoot, "profile-data")}`],
      });
      const policy = kind === "plan" ? resources : sealBackupResourceInventory(resources, []);

      expect(policy.isVolatile(path.join(cacheRoot, "Default", "Bookmarks"))).toBe(false);
      expect(policy.isVolatile(path.join(cacheRoot, "Default", "Cookies"))).toBe(false);
      // A staged atomic write is transient regardless of the redirect.
      expect(policy.isVolatile(path.join(cacheRoot, "Default", "Preferences.tmp"))).toBe(true);
      expect(policy.isVolatile(path.join(stateDir, "agents", "main", "session.sock"))).toBe(true);
    });
  },
);

it.each(["plan", "inventory"] as const)(
  "%s honors a single-hyphen redirect spelled through a state alias",
  async (kind) => {
    await withTempDir("backup-resource-alias-", async (root) => {
      const actualState = path.join(root, "actual-state");
      const stateAlias = path.join(root, "state-link");
      const redirected = "browser/openclaw/user-data/Default/Cache/profile-data";
      await fs.mkdir(path.join(actualState, redirected, "Default"), { recursive: true });
      await fs.symlink(actualState, stateAlias);
      // Full backup resolves the state root; the operator configures the alias and omits
      // one hyphen, which Chromium's command line still accepts.
      const stateDir = await fs.realpath(actualState);
      const resources = await createBackupResourcePlan({
        stateDir,
        configPaths: [],
        oauthDirs: [],
        workspaceDirs: [],
        excludedWorkspaceDirs: [],
        agentRoots: [],
        pluginResources: [],
        pluginRoots: [],
        chromiumExtraArgs: [`-user-data-dir=${path.join(stateAlias, redirected)}`],
      });
      const policy = kind === "plan" ? resources : sealBackupResourceInventory(resources, []);

      for (const durable of ["Bookmarks", "Cookies"]) {
        expect(policy.isVolatile(path.join(stateDir, redirected, "Default", durable))).toBe(false);
      }
      // The switch alone keeps the whole profile archived, so the alias never has to be
      // resolved and a cache beside the redirect can never look disposable.
      expect(
        policy.isVolatile(
          path.join(stateDir, "browser/openclaw/user-data/Default/Code Cache/js/index.bin"),
        ),
      ).toBe(false);
    });
  },
);
