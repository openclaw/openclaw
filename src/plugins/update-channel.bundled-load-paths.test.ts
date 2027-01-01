import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeJsonFile } from "../../test/helpers/temp-repo.js";
import { collectPluginReloadTargets } from "../cli/update-cli/update-command-plugin-records.js";
import { maybeRepairBundledPluginLoadPaths } from "../commands/doctor/shared/bundled-plugin-load-paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolvePluginNpmProjectDir } from "./install-paths.js";
import { commitPluginInstallRecordsWithConfig } from "./install-record-commit.js";
import { listRecoveredManagedNpmInstallCandidates } from "./installed-plugin-index-record-reader.js";
import { loadInstalledPluginIndex } from "./installed-plugin-index.js";
import { createInstalledPluginOwnershipResolver } from "./installed-plugin-package-ownership.js";
import { createPluginCache, withPluginCache } from "./plugin-cache.js";
import { listStaleLocalBundledPluginInstallRecords } from "./stale-local-bundled-plugin-install-records.js";
import { writeManagedNpmPlugin } from "./test-helpers/managed-npm-plugin.js";
import { syncPluginsForUpdateChannel } from "./update-channel.js";
import { writeCohortPackage } from "./update-cohort.test-support.js";

const bundledSources = vi.hoisted(
  () => new Map<string, { pluginId: string; localPath: string; npmSpec?: string }>(),
);
vi.mock("./bundled-sources.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./bundled-sources.js")>()),
  resolveBundledPluginSources: () => bundledSources,
}));

afterEach(() => vi.unstubAllGlobals());

describe("plugin sync bundled load paths", () => {
  it.each([
    { channel: "dev", source: "path" },
    { channel: "stable", source: "path" },
    { channel: "dev", source: "npm" },
    { channel: "dev", source: "previous" },
    { channel: "stable", source: "previous" },
    { channel: "dev", source: "linked" },
    { channel: "stable", source: "npm" },
  ] as const)(
    "$channel sync of a $source install leaves the shape Doctor keeps",
    async ({ channel, source }) => {
      await withOpenClawTestState({ label: "bundled-load-paths" }, async (state) => {
        const current = state.path("openclaw");
        const previous = state.path("previous-openclaw");
        for (const root of [current, previous]) {
          writeJsonFile(path.join(root, "package.json"), { name: "openclaw" });
          writeCohortPackage(path.join(root, "dist", "extensions", "brave"), "brave");
        }
        vi.stubGlobal("__openclawStandaloneRootUrl", pathToFileURL(`${current}/`).href);
        const bundledPath = path.join(current, "dist", "extensions", "brave");
        const previousPath = path.join(previous, "dist", "extensions", "brave");
        bundledSources.set("brave", { pluginId: "brave", localPath: bundledPath });
        const config: OpenClawConfig = {
          plugins: {
            load: {
              paths: [source === "linked" ? previousPath : state.path("linked-plugin")],
            },
            entries: { brave: { enabled: true, config: { marker: "keep" } } },
            allow: ["brave"],
            installs: {
              brave:
                source !== "npm"
                  ? {
                      source: "path",
                      sourcePath: source === "path" ? bundledPath : previousPath,
                      installPath: source === "path" ? bundledPath : previousPath,
                      version: "2026.11.10",
                    }
                  : { source, spec: "@openclaw/brave", installPath: state.path("npm", "brave") },
            },
          },
        };

        const result = await syncPluginsForUpdateChannel({ channel, config, env: state.env });

        const retained = source === "linked" || (channel === "stable" && source !== "previous");
        expect(result.changed).toBe(!retained);
        expect(result.config.plugins?.load).toEqual(config.plugins?.load);
        expect(result.config.plugins?.entries).toEqual({
          brave: { enabled: true, config: { marker: "keep" } },
        });
        expect(result.config.plugins?.allow).toEqual(["brave"]);
        expect(result.config.plugins?.installs?.brave).toEqual(
          retained ? config.plugins?.installs?.brave : undefined,
        );
        expect(
          collectPluginReloadTargets(
            config.plugins?.installs ?? {},
            result.config.plugins?.installs ?? {},
          ),
        ).toEqual([]);
        if (!retained) {
          const index = withPluginCache(createPluginCache(), () =>
            loadInstalledPluginIndex({
              config: result.config,
              installRecords: result.config.plugins?.installs ?? {},
              env: state.env,
            }),
          );
          expect(
            createInstalledPluginOwnershipResolver(index, state.env).resolveReload("brave"),
          ).toEqual({ ok: true, value: { kind: "discovered", pluginIds: ["brave"] } });
        }
        if (source !== "linked") {
          expect(maybeRepairBundledPluginLoadPaths(result.config, state.env).changes).toEqual([]);
        }
      });
    },
  );

  it("follows managed Git releases without persisting source paths or losing operator links", async () => {
    await withOpenClawTestState({ label: "git-release-bundles" }, async (state) => {
      const prefix = path.join(state.stateDir, "git-install");
      const slot = path.join(prefix, "openclaw");
      const spec = "@openclaw/brave";
      const activate = (id: string) => {
        const root = path.join(prefix, "releases", id, "openclaw");
        const localPath = path.join(root, "extensions", "brave");
        writeJsonFile(path.join(root, "package.json"), { name: "openclaw" });
        writeCohortPackage(localPath, "brave", { packageName: spec });
        if (fs.existsSync(slot)) {
          fs.unlinkSync(slot);
        }
        fs.symlinkSync(root, slot, "junction");
        bundledSources.set("brave", { pluginId: "brave", localPath, npmSpec: spec });
        return localPath;
      };
      const first = activate("a");
      const external = state.path("operator", "extensions", "brave");
      writeCohortPackage(external, "brave");
      const sync = (config: OpenClawConfig) =>
        syncPluginsForUpdateChannel({ channel: "dev", config, env: state.env });
      const npm = {
        source: "npm" as const,
        spec,
        installPath: path.join(
          resolvePluginNpmProjectDir({
            npmDir: path.join(state.stateDir, "npm"),
            packageName: spec,
          }),
          "node_modules",
          spec,
        ),
      };
      writeCohortPackage(npm.installPath, "brave", { packageName: spec });
      const result = await sync({
        plugins: { load: { paths: [external] }, installs: { brave: npm } },
      });
      expect(result.config.plugins?.load?.paths).toEqual([external]);
      expect(result.config.plugins?.installs?.brave).toBeUndefined();
      activate("b");
      expect((await sync(result.config)).changed).toBe(false);
      const linked = (dir: string): OpenClawConfig => ({
        plugins: {
          load: { paths: dir === external ? [external] : [external, dir] },
          installs: { brave: { source: "path", spec, sourcePath: dir, installPath: dir } },
        },
      });
      const explicit = { plugins: { load: { paths: [first] } } };
      expect(maybeRepairBundledPluginLoadPaths(explicit, state.env)).toEqual({
        config: explicit,
        changes: [],
      });
      const operatorLink = state.path("operator-link");
      fs.symlinkSync(first, operatorLink, "junction");
      expect((await sync(linked(operatorLink))).changed).toBe(false);
      const stale = linked(first);
      expect(
        maybeRepairBundledPluginLoadPaths(stale, state.env).config.plugins?.load?.paths,
      ).toEqual([external]);
      expect(
        listStaleLocalBundledPluginInstallRecords({
          installRecords: stale.plugins?.installs ?? {},
          env: state.env,
        }).map(({ pluginId }) => pluginId),
      ).toEqual(["brave"]);
      const repaired = await sync(stale);
      expect(repaired.config.plugins?.load?.paths).toEqual([external]);
      expect(repaired.config.plugins?.installs?.brave).toBeUndefined();
      expect((await sync(linked(external))).changed).toBe(false);
      writeManagedNpmPlugin({
        stateDir: state.stateDir,
        packageName: spec,
        pluginId: "brave",
        version: "1.0.0-beta.1",
      });
      const recovered = () =>
        listRecoveredManagedNpmInstallCandidates({ env: state.env }).map((c) => c.pluginId);
      expect(recovered()).toContain("brave");
      const handoff = {
        previousInstallRecords: stale.plugins?.installs,
        nextInstallRecords: repaired.config.plugins?.installs ?? {},
        nextConfig: { plugins: { enabled: false } },
      };
      const failure = new Error("abort handoff");
      await expect(
        commitPluginInstallRecordsWithConfig({
          ...handoff,
          writeOptions: {
            beforeCommit: async () => {
              expect(recovered()).not.toContain("brave");
              throw failure;
            },
          },
        }),
      ).rejects.toBe(failure);
      expect(recovered()).toContain("brave");
      await commitPluginInstallRecordsWithConfig(handoff);
      expect(recovered()).not.toContain("brave");
      const outside = state.path(
        "other",
        "git-install",
        "releases",
        "a",
        "openclaw",
        "extensions",
        "brave",
      );
      expect((await sync(linked(outside))).changed).toBe(false);
      expect(
        (await sync({ plugins: { installs: { brave: { ...npm, spec: spec + "@1.0.0" } } } }))
          .changed,
      ).toBe(false);
    });
  });
});
