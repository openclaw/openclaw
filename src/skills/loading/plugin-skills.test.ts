import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPluginDeclaredSurface } from "../../../test/helpers/plugin-declared-surface.js";
import {
  testing as acpRuntimeTesting,
  registerAcpRuntimeBackend,
} from "../../acp/runtime/registry.js";
import type { OpenClawConfig } from "../../config/config.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { loggingState } from "../../logging/state.js";
import { loadBundleManifest } from "../../plugins/bundle-manifest.js";
import {
  resolvePluginInstallRoots,
  withPluginInstallRoots,
} from "../../plugins/install-root-context.js";
import { projectInstalledPluginComponents } from "../../plugins/installed-plugin-components.js";
import type {
  PluginManifestRecord,
  PluginManifestRegistry,
} from "../../plugins/manifest-registry.js";
import { createPluginCache, withPluginCache } from "../../plugins/plugin-cache.js";
import { clearPluginMetadataLifecycleCaches } from "../../plugins/plugin-metadata-lifecycle.js";
import { resolvePluginMetadataSnapshotRequiredRuntime } from "../../plugins/plugin-metadata-snapshot-required.js";
import { createTrackedTempDirs } from "../../test-utils/tracked-temp-dirs.js";
import { closeSkillsWatchers } from "../runtime/refresh.js";
import {
  materializeSkillResources,
  prepareSkillResourceDelivery,
  readSkillResourceFiles,
} from "../runtime/resources.js";
import { captureWarningLogger } from "./loading.test-support.js";
import { resolvePluginSkillSourceRoots } from "./plugin-skill-root.js";
import {
  readPluginSkill as readInstalledPluginSkill,
  resolvePluginSkillRoots,
} from "./plugin-skills.js";
import { mergeSkillRecords } from "./skill-precedence.js";
import { resolveSkillDiscoveryLimits } from "./skill-root-discovery.js";
import {
  loadSkillRootRecords,
  loadWorkspaceSkillSourceEntries,
  type SkillSourceReadBatch,
} from "./skill-root-loader.js";
import { loadWorkspaceSkills } from "./workspace-skill-loader.js";
import { buildSkillSnapshot } from "./workspace-skill-prompt.js";

const hoisted = vi.hoisted(() => {
  const loadManifestRegistry = vi.fn();
  const loadPluginMetadataSnapshot = vi.fn((_params?: unknown) => {
    const manifestRegistry = loadManifestRegistry();
    return {
      manifestRegistry,
      plugins: manifestRegistry.plugins,
      normalizePluginId: (pluginId: string) =>
        manifestRegistry.plugins.find((plugin: { id: string; legacyPluginIds?: string[] }) =>
          plugin.legacyPluginIds?.includes(pluginId),
        )?.id ?? pluginId,
    };
  });
  const resolvePluginMetadataSnapshot = vi.fn((params: unknown) =>
    loadPluginMetadataSnapshot(params),
  );
  return {
    loadPluginManifestRegistryForInstalledIndex: loadManifestRegistry,
    loadPluginManifestRegistryForPluginRegistry: loadManifestRegistry,
    loadPluginMetadataSnapshot,
    resolvePluginMetadataSnapshot,
    loadPluginRegistrySnapshot: vi.fn(() => ({ plugins: [] })),
  };
});

vi.mock("../../plugins/manifest-registry-installed.js", () => ({
  loadPluginManifestRegistryForInstalledIndex: hoisted.loadPluginManifestRegistryForInstalledIndex,
}));

vi.mock("../../plugins/plugin-registry.js", () => ({
  loadPluginManifestRegistryForPluginRegistry: hoisted.loadPluginManifestRegistryForPluginRegistry,
  loadPluginRegistrySnapshot: hoisted.loadPluginRegistrySnapshot,
}));

vi.mock("../../plugins/plugin-metadata-snapshot-required.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/plugin-metadata-snapshot-required.js")>()),
  resolvePluginMetadataSnapshotRequiredRuntime: hoisted.resolvePluginMetadataSnapshot,
}));

const tempDirs = createTrackedTempDirs();
const symlinkType = process.platform === "win32" ? "junction" : "dir";
const enabled = (...ids: string[]): OpenClawConfig => ({
  plugins: { entries: Object.fromEntries(ids.map((id) => [id, { enabled: true }])) },
});
function makePlugin(
  rootDir: string,
  overrides: Partial<PluginManifestRecord> = {},
): PluginManifestRecord {
  return {
    id: "helper",
    name: "Helper",
    channels: [],
    providers: [],
    cliBackends: [],
    skills: ["./skills"],
    hooks: [],
    origin: "workspace",
    rootDir,
    source: rootDir,
    manifestPath: path.join(rootDir, "openclaw.plugin.json"),
    ...overrides,
  };
}
function agentPlugin(rootDir: string) {
  return makePlugin(rootDir, {
    format: "bundle",
    bundleFormat: "agent",
    bundleCapabilities: ["skills"],
  });
}
function inspectSkills(manifest: PluginManifestRecord, config?: OpenClawConfig) {
  return projectInstalledPluginComponents({
    manifest,
    declared: createPluginDeclaredSurface(),
    config,
    metadataSnapshot: hoisted.loadPluginMetadataSnapshot(),
  });
}
function readPluginSkill(
  record: Parameters<typeof readInstalledPluginSkill>[0],
  name: string,
  selection?: Parameters<typeof readInstalledPluginSkill>[2],
) {
  return readInstalledPluginSkill(record, name, {
    ...selection,
    metadataSnapshot: hoisted.loadPluginMetadataSnapshot(),
  });
}
function register(...plugins: PluginManifestRecord[]) {
  hoisted.loadPluginManifestRegistryForInstalledIndex.mockReturnValue({ diagnostics: [], plugins });
}
async function write(dir: string, text = "# Skill\n") {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "SKILL.md"), text);
  return dir;
}
async function fixture() {
  const w = await tempDirs.make("plugin-skills-");
  const p = path.join(w, "plugin"),
    m = path.join(w, "managed"),
    o = path.join(w, "outside");
  await Promise.all([p, m, o].map((dir) => fs.mkdir(dir)));
  const s = path.join(p, "skills"),
    config = enabled("helper");
  return {
    w,
    p,
    m,
    o,
    s,
    config,
    use: (overrides: Partial<PluginManifestRecord> = {}) => register(makePlugin(p, overrides)),
    resolve: (nextConfig: OpenClawConfig = config) =>
      resolvePluginSkillRoots({ workspaceDir: w, pluginSkillsDir: m, config: nextConfig }),
    link: (name: string) => fsSync.readlinkSync(path.join(m, name)),
    missing: (name: string) =>
      expect(fs.lstat(path.join(m, name))).rejects.toMatchObject({ code: "ENOENT" }),
  };
}
let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
});
afterEach(async () => {
  await closeSkillsWatchers(true);
  clearPluginMetadataLifecycleCaches();
  hoisted.loadPluginManifestRegistryForInstalledIndex.mockReset();
  hoisted.loadPluginMetadataSnapshot.mockClear();
  hoisted.resolvePluginMetadataSnapshot.mockClear();
  hoisted.loadPluginRegistrySnapshot.mockReset();
  acpRuntimeTesting.resetAcpRuntimeBackendsForTests();
  await tempDirs.cleanup();
});
function backend(available = true) {
  if (!available) {
    return acpRuntimeTesting.resetAcpRuntimeBackendsForTests();
  }
  registerAcpRuntimeBackend({
    id: "acpx",
    runtime: {
      async ensureSession(input) {
        return {
          sessionKey: input.sessionKey,
          backend: "acpx",
          runtimeSessionName: input.sessionKey,
        };
      },
      async *runTurn() {
        yield { type: "done" as const };
      },
      async cancel() {},
      async close() {},
    },
  });
}
async function acpFixture(stable = false) {
  await Promise.all([f.p, f.o].map((dir) => fs.mkdir(path.join(dir, "skills"))));
  const manifestRegistry: PluginManifestRegistry = {
    diagnostics: [],
    plugins: [makePlugin(f.p, { id: "acpx", name: "ACPX Runtime" }), makePlugin(f.o)],
  };
  register(...manifestRegistry.plugins);
  if (stable) {
    const snapshot = {
      manifestRegistry,
      plugins: manifestRegistry.plugins,
      normalizePluginId: (id: string) =>
        manifestRegistry.plugins.find((p) => p.legacyPluginIds?.includes(id))?.id ?? id,
    };
    for (let i = 0; i < 3; i++) {
      hoisted.loadPluginMetadataSnapshot.mockReturnValueOnce(snapshot);
    }
  }
  return (available: boolean) => [
    ...(available ? [path.join(f.p, "skills")] : []),
    path.join(f.o, "skills"),
  ];
}

describe("resolvePluginSkillRoots", () => {
  beforeEach(() => {
    register();
    hoisted.loadPluginRegistrySnapshot.mockReturnValue({ plugins: [] });
  });
  it.each(
    [
      { validRoot: true, hardlinked: false, symlinked: false },
      { validRoot: false, hardlinked: false, symlinked: false },
      { validRoot: true, hardlinked: true, symlinked: false },
      { validRoot: true, hardlinked: false, symlinked: true },
    ].filter(({ symlinked }) => !symlinked || process.platform !== "win32"),
  )(
    "loads admitted flat agents with root-first fallback (valid root=$validRoot, hardlinked=$hardlinked, symlinked=$symlinked)",
    async ({ validRoot, hardlinked, symlinked }) => {
      const files = {
        "agents/reviewer.md": "name: code-reviewer\ndescription: Review code",
        "agents/tester.MD": "name: test-reviewer\ndescription: Review tests",
        "agents/wrapped/SKILL.md": "name: wrapped-agent\ndescription: Wrapped agent",
        "agents/unnamed/SKILL.md": "description: Directory fallback",
        "custom/review/SKILL.md": "name: custom-review\ndescription: Custom directory",
        "custom/anonymous/SKILL.md": "description: Custom directory fallback",
        "extra/special.md": "name: special\ndescription: Special review",
        "declared/SKILL.md": "name: declared-file\ndescription: Single instruction",
        "declared/unselected.md": "name: unselected\ndescription: Unselected sibling",
        "nested-agents/SKILL.md":
          "name: root-agent" + (validRoot ? "\ndescription: Root instructions" : ""),
        "nested-agents/skills/SKILL.md": "name: nested-agent\ndescription: Nested instructions",
        "nested-agents/helper.md": "name: nested-helper\ndescription: Flat sibling instructions",
        "skills/native/SKILL.md": "name: native\ndescription: Native skill",
        "commands/wrapped/SKILL.md": "name: wrapped-command\ndescription: Wrapped command",
        "commands/manual.md": "name: command-only\ndescription: Manual command",
        "skills/notes.md": "name: not-a-skill\ndescription: Supporting notes",
        "agents/.hidden.md": "name: hidden\ndescription: Hidden file",
      };
      for (const [file, frontmatter] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(f.p, file)), { recursive: true });
        await fs.writeFile(
          path.join(f.p, file),
          "---\n" + frontmatter + "\n---\nInstructions for " + file + ".\n",
        );
      }
      for (const directory of [
        "agents/wrapped",
        "agents/unnamed",
        "custom/review",
        "custom/anonymous",
      ]) {
        await fs.writeFile(
          path.join(f.p, directory, "reference.txt"),
          `Support for ${path.basename(directory)}`,
        );
      }
      await fs.mkdir(path.join(f.p, ".claude-plugin"));
      if (validRoot && !hardlinked && !symlinked) {
        await Promise.all(
          Array.from({ length: 512 }, (_, index) =>
            fs.writeFile(path.join(f.p, "agents", ".unrelated-" + index), ""),
          ),
        );
      }
      await fs.writeFile(
        path.join(f.p, ".claude-plugin/plugin.json"),
        JSON.stringify({
          name: "helper",
          agents: [
            "extra/special.md",
            "nested-agents",
            "declared/SKILL.md",
            "agents/wrapped/SKILL.md",
            "agents/unnamed/SKILL.md",
            "custom/review/SKILL.md",
            "custom/anonymous/SKILL.md",
            "custom",
          ],
        }),
      );
      if (hardlinked) {
        for (const file of [
          ".claude-plugin/plugin.json",
          "extra/special.md",
          "declared/SKILL.md",
        ]) {
          await fs.link(path.join(f.p, file), path.join(f.p, file + ".link"));
        }
      }
      if (symlinked) {
        for (const file of ["extra/special.md", "declared/SKILL.md"]) {
          await fs.rename(path.join(f.p, file), path.join(f.p, file + ".source"));
          await fs.symlink(path.basename(file) + ".source", path.join(f.p, file));
        }
      }
      const bundle = loadBundleManifest({
        rootDir: f.p,
        bundleFormat: "claude",
        rejectHardlinks: false,
      });
      if (!bundle.ok) {
        throw new Error(bundle.error);
      }
      const plugin = makePlugin(f.p, {
        ...bundle.manifest,
        format: "bundle",
        origin: "bundled",
        bundleCapabilities: bundle.manifest.capabilities,
      });
      register(plugin);
      const expected = [
        "anonymous",
        "code-reviewer",
        "custom-review",
        ...(symlinked ? [] : ["declared-file"]),
        "native",
        ...(validRoot ? [] : ["nested-agent"]),
        "nested-helper",
        ...(validRoot ? ["root-agent"] : []),
        ...(symlinked ? [] : ["special"]),
        "test-reviewer",
        "unnamed",
        "wrapped-agent",
        "wrapped-command",
      ];
      expect(inspectSkills(plugin).skills).toEqual(expected);
      const loaded = loadWorkspaceSkills(f.w, { config: f.config, pluginSkillsDir: f.m });
      expect(
        loaded
          .filter(
            ({ skill }) =>
              skill.filePath.startsWith(f.p + path.sep) ||
              skill.filePath.startsWith(f.m + path.sep),
          )
          .map(({ skill }) => skill.name)
          .toSorted(),
      ).toEqual(expected);
      for (const [name, file] of [
        ["code-reviewer", "agents/reviewer.md"],
        ["declared-file", "declared/SKILL.md"],
        ["special", "extra/special.md"],
        ["native", "skills/native/SKILL.md"],
      ] as const) {
        if (symlinked && (name === "declared-file" || name === "special")) {
          await expect(readPluginSkill(plugin, name)).rejects.toThrow("Plugin skill not found");
          continue;
        }
        const preview = await readPluginSkill(plugin, name);
        expect(preview.entryPath).toBe(path.basename(file));
        expect(preview.files.map((entry) => entry.path)).toEqual([path.basename(file)]);
        expect(preview.files.find((entry) => entry.path === preview.entryPath)).toMatchObject({
          status: "ready",
          content: await fs.readFile(path.join(f.p, file), "utf8"),
        });
      }
      for (const [name, directory] of [
        ["wrapped-agent", "agents/wrapped"],
        ["unnamed", "agents/unnamed"],
        ["custom-review", "custom/review"],
        ["anonymous", "custom/anonymous"],
      ] as const) {
        const content = `Support for ${path.basename(directory)}`;
        const runtimeSkill = loaded.find(({ skill }) => skill.name === name)!.skill;
        const resources = await readSkillResourceFiles(runtimeSkill, { allowMissingRoot: false });
        expect(resources?.find((file) => file.path === "reference.txt")).toMatchObject({
          encoding: "utf8",
          content,
        });
        expect(runtimeSkill.resourceScope).toBeUndefined();
        const preview = await readPluginSkill(plugin, name, { path: "reference.txt" });
        expect(preview.rootPath).toBe(directory);
        expect(preview.files.map((entry) => entry.path)).toEqual(["SKILL.md", "reference.txt"]);
        expect(preview.files.find((entry) => entry.path === "reference.txt")).toMatchObject({
          status: "ready",
          content,
        });
      }
      const standalonePath = "agents/unnamed/SKILL.md";
      const standalonePlugin = {
        ...plugin,
        skills: [standalonePath],
        bundleAgentRoots: [standalonePath],
      };
      expect(inspectSkills(standalonePlugin).skills).toEqual(["SKILL"]);
      const standalone = mergeSkillRecords(
        loadSkillRootRecords({
          dir: path.join(f.p, standalonePath),
          source: "openclaw-extra",
          markdown: true,
        }),
        "standalone-agent",
        false,
      );
      expect(standalone.map(({ skill }) => skill.name)).toEqual(["SKILL"]);
      const standaloneFiles = await readSkillResourceFiles(standalone[0]!.skill, {
        allowMissingRoot: false,
      });
      expect(standaloneFiles?.map((file) => file.path)).toEqual(["SKILL.md"]);
      const standalonePreview = await readPluginSkill(standalonePlugin, "SKILL");
      expect(standalonePreview.files).toMatchObject([
        {
          path: "SKILL.md",
          status: "ready",
          content: await fs.readFile(path.join(f.p, standalonePath), "utf8"),
        },
      ]);
      await expect(
        readPluginSkill(standalonePlugin, "SKILL", { path: "reference.txt" }),
      ).rejects.toThrow("Plugin skill file not found");
      if (validRoot && !hardlinked && !symlinked) {
        const directory = loaded.find(({ skill }) => skill.name === "custom-review")!;
        const otherFile = path.join(f.o, "SKILL.md");
        await fs.writeFile(otherFile, await fs.readFile(directory.skill.filePath, "utf8"));
        const other = loadSkillRootRecords({
          dir: otherFile,
          source: "openclaw-extra",
          markdown: true,
        })[0]!;
        const fileScoped = {
          ...directory.skill,
          filePath: path.join(f.p, "custom/review/SKILL.md"),
          baseDir: path.join(f.p, "custom/review"),
          resourceScope: "file" as const,
        };
        for (const incoming of [
          other.skill,
          { ...fileScoped, fileHost: "workspace" as const },
          { ...fileScoped, source: "openclaw-workspace" },
          { ...directory.skill, description: "Later directory record" },
        ]) {
          expect(
            mergeSkillRecords(
              [directory, { skill: incoming }],
              "overlapping-plugin-roots",
              false,
            )[0]?.skill,
          ).toBe(incoming);
        }
        const laterFile = { ...fileScoped, description: "Later file record" };
        expect(
          mergeSkillRecords(
            [{ skill: fileScoped }, { skill: laterFile }],
            "overlapping-plugin-roots",
            false,
          )[0]?.skill,
        ).toBe(laterFile);
        for (const skill of [directory.skill, fileScoped]) {
          const alias = { ...skill, name: "separate-name" };
          expect(
            mergeSkillRecords([{ skill }, { skill: alias }], "overlapping-plugin-roots", false).map(
              (entry) => entry.skill.name,
            ),
          ).toEqual(["custom-review", "separate-name"]);
        }
      }
      if (!symlinked) {
        await expect(
          readPluginSkill(plugin, "declared-file", { path: "unselected.md" }),
        ).rejects.toThrow("Plugin skill file not found");
      }
    },
  );
  it("keeps flat-agent name collisions consistent across inspection and preview", async () => {
    const largeFiles = [
      ["agents/large-reviewer.md", "large-reviewer", "Large default"],
      ["agents/large-only.md", "large-only", "Large only"],
      ["agents/large-wrapped/SKILL.md", "large-wrapped", "Large wrapped"],
      ["skills/large-directory/SKILL.md", "large-directory", "Large directory"],
    ] as const;
    const oversizedFiles = [
      ["agents/oversized.md", "oversized-flat", "Oversized flat"],
      ["skills/oversized/SKILL.md", "oversized-directory", "Oversized directory"],
    ] as const;
    const largeInputs = [
      ...largeFiles,
      ["agents/large-directory.md", "large-directory", "Large flat"],
    ] as const;
    const files = [
      ["skills/reviewer/SKILL.md", "reviewer", "Directory review"],
      ["agents/reviewer.md", "reviewer", "Flat review"],
      ["ordered/first.md", "ordered-review", "Explicit first"],
      ["ordered-skills/reviewer/SKILL.md", "ordered-review", "Later directory"],
      ["first-file/reviewer.md", "file-review", "First flat"],
      ["second-file/reviewer.md", "file-review", "Second flat"],
      ["agents/a.md", "hidden-reviewer", "Runtime helper"],
      ["agents/x.md", "audit-only", "Audit only"],
      ["agents/y.md", "audit-review", "First audit"],
      ["agents/z.md", "limited-reviewer", "Capped flat"],
      ["agents/zz-dir/SKILL.md", "hidden-reviewer", "Audit directory"],
      ["custom/SKILL.md", "limited-reviewer", "Configured directory"],
      ["other-agents/a.md", "other-helper", "Other helper"],
      ["other-agents/z.md", "audit-review", "Second audit"],
      ...largeInputs,
      ...oversizedFiles,
      ["other-agents/large-reviewer.md", "large-reviewer", "Small fallback"],
    ] as const;
    for (const [file, name, description] of files) {
      await fs.mkdir(path.dirname(path.join(f.p, file)), { recursive: true });
      const content = `---\nname: ${name}\ndescription: ${description}\n---\nInstructions for ${file}.\n`;
      await fs.writeFile(
        path.join(f.p, file),
        oversizedFiles.some(([candidate]) => candidate === file)
          ? content.padEnd(1_100_000, "x")
          : largeInputs.some(([candidate]) => candidate === file)
            ? content.padEnd(300_000, "x")
            : content,
      );
    }
    await fs.mkdir(path.join(f.p, "agents/00-empty"));
    for (const dir of [
      "skills/reviewer",
      "ordered-skills/reviewer",
      "agents/zz-dir",
      "custom",
      "agents/large-wrapped",
      "skills/large-directory",
      "skills/oversized",
    ]) {
      await fs.writeFile(path.join(f.p, dir, "reference.txt"), `Support for ${dir}`);
    }
    await fs.mkdir(path.join(f.p, ".claude-plugin"));
    await fs.writeFile(
      path.join(f.p, ".claude-plugin/plugin.json"),
      JSON.stringify({
        name: "helper",
        agents: [
          "ordered-skills/reviewer/SKILL.md",
          "ordered/first.md",
          "ordered-skills",
          "first-file/reviewer.md",
          "second-file/reviewer.md",
          "custom",
          "other-agents",
          "agents/large-wrapped/SKILL.md",
        ],
      }),
    );
    const bundle = loadBundleManifest({ rootDir: f.p, bundleFormat: "claude" });
    if (!bundle.ok) {
      throw new Error(bundle.error);
    }
    const plugin = makePlugin(f.p, {
      ...bundle.manifest,
      format: "bundle",
      bundleCapabilities: bundle.manifest.capabilities,
    });
    register(plugin);
    const details = inspectSkills(plugin).skillDetails;
    const runtime = loadWorkspaceSkills(f.w, {
      config: f.config,
      pluginSkillsDir: f.m,
      bundledSkillsDir: f.o,
      managedSkillsDir: f.o,
    });
    for (const [file, name, description] of [files[0], files[2], files[4]]) {
      const preview = await readPluginSkill(plugin, name);
      const content = await fs.readFile(path.join(f.p, file), "utf8");
      expect(preview.rootPath).toBe(path.posix.dirname(file));
      expect(preview.entryPath).toBe(path.basename(file));
      expect(preview.files.find((entry) => entry.path === preview.entryPath)).toMatchObject({
        status: "ready",
        content,
      });
      expect(details?.filter((entry) => entry.name === name)).toEqual([{ name, description }]);
      const selected = runtime.find(({ skill }) => skill.name === name)!.skill;
      expect(selected.description).toBe(description);
      expect(await fs.readFile(selected.filePath, "utf8")).toBe(content);
    }
    const companion = await readPluginSkill(plugin, "reviewer", { path: "reference.txt" });
    expect(companion.files.find((file) => file.path === "reference.txt")).toMatchObject({
      status: "ready",
      content: "Support for skills/reviewer",
    });
    await expect(
      readPluginSkill(plugin, "ordered-review", { path: "reference.txt" }),
    ).rejects.toThrow("Plugin skill file not found");
    await withPluginInstallRoots(
      { ...resolvePluginInstallRoots(), stateDir: path.join(f.w, "preview-limits-state") },
      async () => {
        for (const [limits, file, description] of [
          [
            { maxCandidatesPerRoot: 1, maxSkillsLoadedPerSource: 10 },
            "custom/SKILL.md",
            "Configured directory",
          ],
          [
            { maxCandidatesPerRoot: 300, maxSkillsLoadedPerSource: 1 },
            "agents/z.md",
            "Capped flat",
          ],
        ] as const) {
          const config = { ...f.config, skills: { limits } };
          const limitedRuntime = loadWorkspaceSkills(f.w, {
            config,
            bundledSkillsDir: f.o,
            managedSkillsDir: f.o,
          });
          const content = await fs.readFile(path.join(f.p, file), "utf8");
          const preview = await readPluginSkill(plugin, "limited-reviewer", { config });
          expect(preview.rootPath).toBe(path.posix.dirname(file));
          expect(preview.entryPath).toBe(path.basename(file));
          expect(preview.files.find((entry) => entry.path === preview.entryPath)).toMatchObject({
            status: "ready",
            content,
          });
          expect(
            inspectSkills(plugin, config).skillDetails?.filter(
              (entry) => entry.name === "limited-reviewer",
            ),
          ).toEqual([{ name: "limited-reviewer", description }]);
          const selected = limitedRuntime.find(
            ({ skill }) => skill.name === "limited-reviewer",
          )!.skill;
          expect(selected.description).toBe(description);
          expect(await fs.readFile(selected.filePath, "utf8")).toBe(content);
          if (file === "custom/SKILL.md") {
            const directoryPreview = await readPluginSkill(plugin, "limited-reviewer", {
              config,
              path: "reference.txt",
            });
            expect(
              directoryPreview.files.find((entry) => entry.path === "reference.txt"),
            ).toMatchObject({
              status: "ready",
              content: "Support for custom",
            });
            const competitorRoot = path.join(f.w, "priority-plugin");
            await write(
              path.join(competitorRoot, "skills/competing"),
              "---\nname: limited-reviewer\ndescription: Other package\n---\n",
            );
            const competitor = makePlugin(competitorRoot, { id: "priority" });
            register(competitor, plugin);
            const competingConfig = { ...config, ...enabled("helper", "priority") };
            const competingRuntime = loadWorkspaceSkills(f.w, {
              config: competingConfig,
              bundledSkillsDir: f.o,
              managedSkillsDir: f.o,
            });
            expect(
              competingRuntime.find(({ skill }) => skill.name === "limited-reviewer")?.skill
                .description,
            ).toBe("Other package");
            expect(
              inspectSkills(plugin, competingConfig).skillDetails?.filter(
                (entry) => entry.name === "limited-reviewer",
              ),
            ).toEqual([{ name: "limited-reviewer", description: "Configured directory" }]);
            const packagePreview = await readPluginSkill(plugin, "limited-reviewer", {
              config: competingConfig,
              path: "reference.txt",
            });
            expect(packagePreview.rootPath).toBe("custom");
            expect(
              packagePreview.files.find((entry) => entry.path === "reference.txt"),
            ).toMatchObject({ status: "ready", content: "Support for custom" });
            register(plugin);
            const hidden = await readPluginSkill(plugin, "hidden-reviewer", { config });
            expect(hidden.rootPath).toBe("agents");
            expect(hidden.entryPath).toBe("a.md");
            const hiddenContent = await fs.readFile(path.join(f.p, "agents/a.md"), "utf8");
            expect(hidden.files.find((entry) => entry.path === "a.md")).toMatchObject({
              status: "ready",
              content: hiddenContent,
            });
            expect(
              inspectSkills(plugin, config).skillDetails?.filter(
                (entry) => entry.name === "hidden-reviewer",
              ),
            ).toEqual([{ name: "hidden-reviewer", description: "Runtime helper" }]);
            const hiddenSkill = limitedRuntime.find(
              ({ skill }) => skill.name === "hidden-reviewer",
            )!.skill;
            expect(await fs.readFile(hiddenSkill.filePath, "utf8")).toBe(hiddenContent);
            for (const auditFile of ["agents/x.md", "agents/y.md"]) {
              const [, name, auditDescription] = files.find(
                ([candidate]) => candidate === auditFile,
              )!;
              expect(limitedRuntime.some(({ skill }) => skill.name === name)).toBe(false);
              const audit = await readPluginSkill(plugin, name, { config });
              expect(audit.rootPath).toBe("agents");
              expect(audit.entryPath).toBe(path.basename(auditFile));
              expect(audit.files.find((entry) => entry.path === audit.entryPath)).toMatchObject({
                status: "ready",
                content: await fs.readFile(path.join(f.p, auditFile), "utf8"),
              });
              expect(
                inspectSkills(plugin, config).skillDetails?.filter((entry) => entry.name === name),
              ).toEqual([{ name, description: auditDescription }]);
            }
          } else {
            await expect(
              readPluginSkill(plugin, "limited-reviewer", { config, path: "reference.txt" }),
            ).rejects.toThrow("Plugin skill file not found");
          }
        }
        const config = { ...f.config, skills: { limits: { maxSkillFileBytes: 512_000 } } };
        const largeRuntime = loadWorkspaceSkills(f.w, {
          config,
          bundledSkillsDir: f.o,
          managedSkillsDir: f.o,
        });
        const largeDetails = inspectSkills(plugin, config).skillDetails;
        for (const [file, name, description] of largeFiles) {
          const content = await fs.readFile(path.join(f.p, file), "utf8");
          const preview = await readPluginSkill(plugin, name, { config });
          expect(preview.rootPath).toBe(path.posix.dirname(file));
          expect(preview.entryPath).toBe(path.basename(file));
          expect(preview.files.find((entry) => entry.path === preview.entryPath)).toMatchObject({
            status: "ready",
            sizeBytes: 300_000,
            content,
          });
          if (file.endsWith("/SKILL.md")) {
            const support = await readPluginSkill(plugin, name, { config, path: "reference.txt" });
            expect(support.files.find((entry) => entry.path === "reference.txt")).toMatchObject({
              status: "ready",
              content: `Support for ${path.posix.dirname(file)}`,
            });
          } else {
            expect(preview.files).toEqual([
              { path: path.basename(file), status: "ready", sizeBytes: 300_000, content },
            ]);
            await expect(readPluginSkill(plugin, name, { config, path: "a.md" })).rejects.toThrow(
              "Plugin skill file not found",
            );
          }
          expect(largeDetails?.filter((entry) => entry.name === name)).toEqual([
            { name, description },
          ]);
          const selected = largeRuntime.find(({ skill }) => skill.name === name)!.skill;
          expect(selected.description).toBe(description);
          expect(await fs.readFile(selected.filePath, "utf8")).toBe(content);
        }
        const oversizedConfig = {
          ...f.config,
          skills: { limits: { maxSkillFileBytes: 2 * 1024 * 1024 } },
        };
        const oversizedDetails = inspectSkills(plugin, oversizedConfig).skillDetails;
        for (const [file, name, description] of oversizedFiles) {
          expect(oversizedDetails?.filter((entry) => entry.name === name)).toEqual([
            { name, description },
          ]);
          const preview = await readPluginSkill(plugin, name, { config: oversizedConfig });
          expect(preview.rootPath).toBe(path.posix.dirname(file));
          expect(preview.entryPath).toBe(path.basename(file));
          expect(preview.files.find((entry) => entry.path === preview.entryPath)).toEqual({
            path: path.basename(file),
            sizeBytes: 1_100_000,
            status: "too-large",
          });
          expect(preview.inventoryComplete).toBe(true);
          if (file.endsWith("/SKILL.md")) {
            const support = await readPluginSkill(plugin, name, {
              config: oversizedConfig,
              path: "reference.txt",
            });
            expect(support.files.find((entry) => entry.path === "reference.txt")).toMatchObject({
              status: "ready",
              content: "Support for skills/oversized",
            });
          } else {
            expect(preview.files).toHaveLength(1);
            expect(preview.directories).toEqual([]);
            await expect(
              readPluginSkill(plugin, name, { config: oversizedConfig, path: "a.md" }),
            ).rejects.toThrow("Plugin skill file not found");
          }
        }
      },
    );
    await write(
      path.join(f.s, "duplicate"),
      await fs.readFile(path.join(f.s, "reviewer", "SKILL.md"), "utf8"),
    );
    await expect(
      withPluginCache(createPluginCache(), () => readPluginSkill(plugin, "reviewer")),
    ).rejects.toThrow("Plugin skill name is ambiguous");
  });
  it("keeps package targets stable across config changes while publishing live selection", async () => {
    const original = await write(path.join(f.s, "original"));
    f.use();
    f.resolve();
    expect(f.link("original")).toBe(original);
    const added = await write(path.join(f.s, "added"));
    f.resolve({ ...f.config });
    await f.missing("added");
    withPluginCache(createPluginCache(), () => f.resolve({ ...f.config }));
    expect(f.link("added")).toBe(added);
    f.resolve({ ...f.config });
    await f.missing("added");
    f.resolve({ plugins: { entries: { helper: { enabled: false } } } });
    await f.missing("original");
  });
  it("honors a disabled manifest channel with a different plugin id", async () => {
    await fs.mkdir(f.s);
    f.use({ id: "openclaw-demo", name: "Demo", channels: ["demo"], origin: "bundled" });
    expect(
      f
        .resolve({
          channels: { demo: { enabled: false } },
          plugins: { entries: { "openclaw-demo": { enabled: true } } },
        } as OpenClawConfig)
        .map((root) => root.dir),
    ).toEqual([]);
  });
  it("skips acpx skills when ACP is disabled", async () => {
    const dirs = await acpFixture();
    backend();
    expect(
      f.resolve({ acp: { enabled: false }, ...enabled("acpx", "helper") }).map((root) => root.dir),
    ).toEqual(dirs(false));
  });
  it.each([false, true])(
    "invalidates stable inputs when ACP availability changes from %s",
    async (initial) => {
      const dirs = await acpFixture(true);
      const config = { acp: { enabled: true }, ...enabled("acpx", "helper") };
      backend(initial);
      const first = f.resolve(config);
      backend(!initial);
      const second = f.resolve(config);
      expect(first.map((root) => root.dir)).toEqual(dirs(initial));
      expect(second.map((root) => root.dir)).toEqual(dirs(!initial));
      expect(f.resolve(config)).toEqual(second);
    },
  );
  it("publishes links in each private state scope through the workspace loader", async () => {
    const skill = await write(
      path.join(f.s, "helper"),
      "---\nname: helper\ndescription: Helper\n---\n",
    );
    f.use();
    const roots = resolvePluginInstallRoots();
    for (const name of ["first", "second"]) {
      const stateDir = path.join(f.w, name);
      withPluginInstallRoots({ ...roots, stateDir }, () =>
        loadWorkspaceSkills(f.w, { config: f.config }),
      );
      expect(await fs.readlink(path.join(stateDir, "plugin-skills", "helper"))).toBe(skill);
    }
  });
  it.each([false, true])("rejects plugin root escapes (symlink=%s)", async (symlink) => {
    const outside = path.join(f.o, "skills");
    await fs.mkdir(outside);
    if (symlink) {
      await fs.symlink(outside, path.join(f.p, "skills-link"), symlinkType);
    } else {
      await fs.mkdir(f.s);
    }
    f.use({ skills: symlink ? ["./skills-link"] : ["./skills", path.relative(f.p, outside)] });
    expect(f.resolve()).toStrictEqual(symlink ? [] : [{ dir: f.s, rejectHardlinks: true }]);
  });
  it("watches missing skill roots only below the physical plugin root", async () => {
    await fs.symlink(f.o, path.join(f.p, "outside-link"), symlinkType);
    f.use({ skills: ["./skills", "./nested/skills", "./outside-link/skills"] });
    const watchedSkillRoots = new Set<string>();
    expect(
      resolvePluginSkillRoots({
        workspaceDir: f.w,
        pluginSkillsDir: f.m,
        config: f.config,
        watchedSkillRoots,
      }),
    ).toStrictEqual([]);
    expect([...watchedSkillRoots]).toStrictEqual([f.s, path.join(f.p, "nested", "skills")]);
  });
  it.each([false, true])("cleans generated links (active workspace=%s)", async (active) => {
    const stale = path.join(f.o, "stale-skill");
    await fs.mkdir(stale);
    fsSync.symlinkSync(stale, path.join(f.m, "stale-skill"), symlinkType);
    register(makePlugin(f.o, { skills: ["./stale-skill"] }));
    expect(
      resolvePluginSkillRoots({
        workspaceDir: active ? f.w : undefined,
        pluginSkillsDir: f.m,
        config: active
          ? { plugins: { enabled: false, entries: { helper: { enabled: true } } } }
          : {},
      }),
    ).toStrictEqual([]);
    await f.missing("stale-skill");
    expect((await fs.stat(stale)).isDirectory()).toBe(true);
    expect(hoisted.resolvePluginMetadataSnapshot).not.toHaveBeenCalled();
  });
  it("limits Agent Plugins skills to valid immediate child directories", async () => {
    const body = "---\nname: flat\ndescription: Direct\n---\nOuter instructions.\n";
    const valid = await write(path.join(f.s, "flat"), body);
    await write(path.join(valid, "skills"), "---\nname: inner\ndescription: Nested\n---\n");
    await write(path.join(f.s, "group", "deep"), "---\nname: deep\ndescription: Nested\n---\n");
    await fs.mkdir(path.join(f.s, "missing"));
    const plugin = agentPlugin(f.p);
    register(plugin);
    expect(inspectSkills(plugin).skillDetails).toEqual([{ name: "flat", description: "Direct" }]);
    const preview = await readPluginSkill(plugin, "flat");
    expect(preview.rootPath).toBe("skills/flat");
    expect(preview.files.find((file) => file.path === "SKILL.md")?.content).toBe(body);
    await write(f.s, "---\nname: container\ndescription: Not a child\n---\n");
    expect(f.resolve()).toMatchObject([{ dir: valid, rejectHardlinks: true, terminal: true }]);
    expect(f.link("flat")).toBe(valid);
    const loaded = loadWorkspaceSkills(f.w, { config: f.config, pluginSkillsDir: f.m });
    expect(
      loaded
        .filter(({ skill }) => skill.filePath.startsWith(f.p) || skill.filePath.startsWith(f.m))
        .map(({ skill }) => skill.name),
    ).toEqual(["flat"]);
    expect(["deep", "skills"].map((name) => fsSync.existsSync(path.join(f.m, name)))).toEqual([
      false,
      false,
    ]);
  });
  it.each([
    ["agent", "shared-guide", "a-alias"],
    ["claude", "z-guide", "shared-guide"],
  ] as const)(
    "keeps the first plugin's skill across discovery limits (%s, %s and %s)",
    async (bundleFormat, firstDir, secondDir) => {
      await write(path.join(f.s, "aaa-helper"), "---\ndescription: Helper\n---\n");
      await write(path.join(f.s, "zzz-unrelated"), "---\ndescription: Extra\n---\n");
      for (const [dir, description] of [
        [path.join(f.s, firstDir), "First"],
        [path.join(f.o, "skills", secondDir), "Second"],
      ] as const) {
        await write(dir, `---\nname: shared-guide\ndescription: ${description}\n---\n`);
      }
      register(
        { ...agentPlugin(f.p), bundleFormat },
        { ...agentPlugin(f.o), bundleFormat, id: "other" },
      );
      for (const maxSkillsLoadedPerSource of [1, 2]) {
        const entries = loadWorkspaceSkills(f.w, {
          pluginSkillsDir: f.m,
          config: {
            ...enabled("helper", "other"),
            skills: { limits: { maxSkillsLoadedPerSource } },
          },
        });
        expect(entries.find(({ skill }) => skill.name === "shared-guide")?.skill.description).toBe(
          "First",
        );
        expect(entries.some(({ skill }) => skill.name === "zzz-unrelated")).toBe(
          bundleFormat === "agent",
        );
      }
    },
  );
  it.each(["set", "default"])("keeps deferred plugin priority (%s limits)", async (mode) => {
    const agents = path.join(f.p, "agents");
    await fs.mkdir(agents);
    if (mode === "default") {
      const { maxSkillsLoadedPerSource } = resolveSkillDiscoveryLimits();
      for (let index = 0; index < maxSkillsLoadedPerSource; index += 1) {
        await fs.writeFile(
          path.join(agents, `0-helper-${index}.md`),
          "---\nname: helper-" + index + "\ndescription: Capacity helper\n---\n",
        );
      }
    }
    for (const name of ["a", "b", "c", "d", "e"]) {
      const shared = name === "d" || name === "e";
      await fs.writeFile(
        path.join(agents, name + ".md"),
        `---\nname: ${shared ? "reviewer" : name}\ndescription: ${shared ? "First " + name : "First"}\n---\n`,
      );
    }
    const distinctContent =
      "---\nname: unseeded-flat\ndescription: Distinct flat instruction\n---\nUnseeded instructions.\n";
    if (mode === "set") {
      await fs.writeFile(path.join(agents, "f.md"), distinctContent);
    }
    for (const name of ["b", "c", "reviewer"]) {
      await write(
        path.join(f.o, "skills", name),
        "---\nname: " + name + "\ndescription: Second\n---\n",
      );
    }
    const firstPlugin = makePlugin(f.p, {
      bundleFormat: "claude",
      format: "bundle",
      bundleCapabilities: ["skills"],
      skills: ["agents"],
      bundleAgentRoots: ["agents"],
    });
    const secondPlugin = makePlugin(f.o, {
      id: "other",
      format: "bundle",
      bundleFormat: "claude",
      bundleCapabilities: ["skills"],
      skills: ["skills/b", "skills/c", "skills/reviewer"],
      bundleAgentRoots: ["skills/b", "skills/c", "skills/reviewer"],
    });
    register(firstPlugin, secondPlugin);
    const config = {
      ...enabled("helper", "other"),
      ...(mode === "set" ? { skills: { limits: { maxSkillsLoadedPerSource: 1 } } } : {}),
    };
    await withPluginInstallRoots(
      { ...resolvePluginInstallRoots(), stateDir: path.join(f.w, "deferred-preview-state") },
      async () => {
        const preview = await readPluginSkill(firstPlugin, "reviewer", { config });
        expect(preview.entryPath).toBe("e.md");
        const content = await fs.readFile(path.join(agents, "e.md"), "utf8");
        expect(preview.files).toEqual([
          { path: "e.md", status: "ready", sizeBytes: Buffer.byteLength(content), content },
        ]);
        expect(
          inspectSkills(firstPlugin, config).skillDetails?.filter(
            (entry) => entry.name === "reviewer",
          ),
        ).toEqual([{ name: "reviewer", description: "First e" }]);
        await expect(
          readPluginSkill(firstPlugin, "reviewer", { config, path: "b.md" }),
        ).rejects.toThrow("Plugin skill file not found");
        const other = await readPluginSkill(secondPlugin, "reviewer", { config });
        expect(other.files.find((entry) => entry.path === "SKILL.md")?.content).toBe(
          await fs.readFile(path.join(f.o, "skills/reviewer/SKILL.md"), "utf8"),
        );
        const disabled = {
          ...config,
          plugins: { entries: { helper: { enabled: false }, other: { enabled: true } } },
        };
        expect(
          (await readPluginSkill(firstPlugin, "reviewer", { config: disabled })).entryPath,
        ).toBe("d.md");
        expect(
          (await readInstalledPluginSkill(firstPlugin, "reviewer", { config })).entryPath,
        ).toBe("d.md");
        const entries = loadWorkspaceSkills(f.w, {
          config,
          bundledSkillsDir: f.m,
          managedSkillsDir: f.m,
        });
        expect(
          entries
            .filter(({ skill }) => ["b", "c"].includes(skill.name))
            .map(({ skill }) => [skill.name, skill.description])
            .toSorted(([left], [right]) => left!.localeCompare(right!)),
        ).toEqual([
          ["b", "First"],
          ["c", "First"],
        ]);
        const selected = entries.find(({ skill }) => skill.name === "reviewer")!.skill;
        expect(await fs.readFile(selected.filePath, "utf8")).toBe(content);
        expect(await readPluginSkill(firstPlugin, "reviewer", { config })).toEqual(preview);
        if (mode === "set") {
          for (const maxSkillsLoadedPerSource of [4, 5]) {
            const raisedConfig = {
              ...config,
              skills: { limits: { maxSkillsLoadedPerSource } },
            };
            const raisedEntries = loadWorkspaceSkills(f.w, {
              config: raisedConfig,
              pluginMetadataSnapshot: resolvePluginMetadataSnapshotRequiredRuntime({
                workspaceDir: f.w,
                config: raisedConfig,
                env: process.env,
              }),
              bundledSkillsDir: f.m,
              managedSkillsDir: f.m,
            });
            const raised = raisedEntries.find(({ skill }) => skill.name === "reviewer")!.skill;
            expect(raised.filePath).toBe(selected.filePath);
            expect(await fs.readFile(raised.filePath, "utf8")).toBe(content);
            expect(
              await readPluginSkill(firstPlugin, "reviewer", { config: raisedConfig }),
            ).toEqual(preview);
            if (maxSkillsLoadedPerSource === 5) {
              const distinct = raisedEntries.find(
                ({ skill }) => skill.name === "unseeded-flat",
              )?.skill;
              expect(distinct?.filePath).toBe(path.join(agents, "f.md"));
              expect(await fs.readFile(distinct!.filePath, "utf8")).toBe(distinctContent);
            }
          }
          const containerContent =
            "---\nname: container\ndescription: Agent directory\n---\nContainer instructions.\n";
          await write(agents, containerContent);
          try {
            await withPluginCache(createPluginCache(), async () => {
              const publicationDir = path.join(f.w, "parent-publication");
              const emptySkillsDir = path.join(f.w, "parent-publication-empty");
              for (const maxSkillsLoadedPerSource of [1, 5, 6]) {
                const markedConfig = {
                  ...config,
                  skills: { limits: { maxSkillsLoadedPerSource } },
                };
                const markedEntries = loadWorkspaceSkills(f.w, {
                  config: markedConfig,
                  pluginMetadataSnapshot: resolvePluginMetadataSnapshotRequiredRuntime({
                    workspaceDir: f.w,
                    config: markedConfig,
                    env: process.env,
                  }),
                  pluginSkillsDir: publicationDir,
                  bundledSkillsDir: emptySkillsDir,
                  managedSkillsDir: emptySkillsDir,
                });
                expect(await fs.realpath(path.join(publicationDir, "agents"))).toBe(
                  await fs.realpath(agents),
                );
                const marked = markedEntries.find(({ skill }) => skill.name === "reviewer")!.skill;
                expect(marked.filePath).toBe(selected.filePath);
                expect(await fs.readFile(marked.filePath, "utf8")).toBe(content);
                expect(
                  await readPluginSkill(firstPlugin, "reviewer", { config: markedConfig }),
                ).toEqual(preview);
                const container = markedEntries.find(
                  ({ skill }) => skill.name === "container",
                )!.skill;
                expect(container.resourceScope).not.toBe("file");
                expect(await fs.readFile(container.filePath, "utf8")).toBe(containerContent);
              }
              const containerPreview = await readPluginSkill(firstPlugin, "container", {
                config,
                path: "e.md",
              });
              expect(containerPreview.files.find((file) => file.path === "e.md")).toMatchObject({
                status: "ready",
                content,
              });
            });
          } finally {
            await fs.unlink(path.join(agents, "SKILL.md"));
          }
          await fs.writeFile(
            path.join(f.p, "fallback.md"),
            "---\nname: reviewer\ndescription: Fallback\n---\nFallback instructions.\n",
          );
          const requested = {
            ...firstPlugin,
            skills: ["agents", "fallback.md"],
            bundleAgentRoots: ["agents", "fallback.md"],
          };
          register(secondPlugin, requested);
          const ownedPreview = await readPluginSkill(requested, "reviewer", { config });
          expect(ownedPreview).toEqual(preview);
          expect(
            inspectSkills(requested, config).skillDetails?.filter(
              (entry) => entry.name === "reviewer",
            ),
          ).toEqual([{ name: "reviewer", description: "First e" }]);
          const higherRuntime = loadWorkspaceSkills(f.w, {
            config,
            pluginMetadataSnapshot: resolvePluginMetadataSnapshotRequiredRuntime({
              workspaceDir: f.w,
              config,
              env: process.env,
            }),
            bundledSkillsDir: f.m,
            managedSkillsDir: f.m,
          });
          const higher = higherRuntime.find(({ skill }) => skill.name === "reviewer")!.skill;
          expect(higher.description).toBe("Second");
          expect(await fs.readFile(higher.filePath, "utf8")).toBe(
            await fs.readFile(path.join(f.o, "skills/reviewer/SKILL.md"), "utf8"),
          );
          expect(await readPluginSkill(requested, "reviewer", { config })).toEqual(ownedPreview);
          const pluginSkillRoots = f.resolve(config);
          const roots = resolvePluginSkillSourceRoots(pluginSkillRoots);
          const publication = new Map(
            pluginSkillRoots.flatMap(({ linkTargets }) =>
              (linkTargets ?? []).map(
                (target) => [path.basename(target), { directory: true, target }] as const,
              ),
            ),
          );
          const selectedOrders = new Set(
            roots
              .filter((root) => requested.skills.some((dir) => root.dir === path.join(f.p, dir)))
              .map((root) => root.order),
          );
          const plan = {
            workspaceDir: f.w,
            managedSkillsDir: f.m,
            pluginSkillsDir: f.m,
            pluginSkillRoots,
            roots,
          };
          const readSelection = (
            scope?: ReadonlySet<number>,
            batch: SkillSourceReadBatch = new Map(),
            sourceConfig: OpenClawConfig = config,
          ) =>
            loadWorkspaceSkillSourceEntries(plan, sourceConfig, batch, publication, scope).map(
              ({ skill, sourceOrder }) => ({
                name: skill.name,
                filePath: skill.filePath,
                description: skill.description,
                sourceOrder,
              }),
            );
          const scoped = readSelection(selectedOrders);
          const unscoped = readSelection();
          const limitedConfig = {
            ...config,
            skills: { limits: { maxCandidatesPerRoot: 1, maxSkillsLoadedPerSource: 1 } },
          };
          const limited = readSelection(selectedOrders, undefined, limitedConfig);
          const opens = vi.spyOn(fsSync, "opendirSync");
          const publicationReads = () =>
            opens.mock.calls.filter(([directory]) => String(directory) === f.m).length;
          try {
            for (const [first, second] of [
              [selectedOrders, undefined],
              [undefined, selectedOrders],
            ]) {
              const batch: SkillSourceReadBatch = new Map();
              expect(readSelection(first, batch)).toEqual(first ? scoped : unscoped);
              const calls = publicationReads();
              expect(calls).toBeGreaterThan(0);
              expect(readSelection(second, batch)).toEqual(second ? scoped : unscoped);
              expect(publicationReads()).toBe(calls);
            }
            const batch: SkillSourceReadBatch = new Map();
            expect(readSelection(selectedOrders, batch)).toEqual(scoped);
            expect(readSelection(selectedOrders, batch, limitedConfig)).toEqual(limited);
            const calls = publicationReads();
            expect(readSelection(selectedOrders, batch)).toEqual(scoped);
            expect(publicationReads()).toBe(calls);
          } finally {
            opens.mockRestore();
          }
          const manifestPlugin = async (
            pluginRoot: string,
            pluginId: string,
            components: { agents?: string[]; commands?: string[] },
          ) => {
            await fs.mkdir(path.join(pluginRoot, ".claude-plugin"), { recursive: true });
            await fs.writeFile(
              path.join(pluginRoot, ".claude-plugin/plugin.json"),
              JSON.stringify({ name: pluginId, ...components }),
            );
            const loaded = loadBundleManifest({ rootDir: pluginRoot, bundleFormat: "claude" });
            if (!loaded.ok) {
              throw new Error(loaded.error);
            }
            return makePlugin(pluginRoot, {
              ...loaded.manifest,
              id: pluginId,
              format: "bundle",
              bundleCapabilities: loaded.manifest.capabilities,
            });
          };
          const checkContextBatches = (
            sourcePlan: Parameters<typeof loadWorkspaceSkillSourceEntries>[0],
            readConfig: OpenClawConfig,
            requestedOrders: ReadonlySet<number>,
          ) => {
            const read = (scope?: ReadonlySet<number>, batch: SkillSourceReadBatch = new Map()) =>
              loadWorkspaceSkillSourceEntries(sourcePlan, readConfig, batch, undefined, scope);
            const observations = (rows: ReturnType<typeof read>) =>
              rows.map(({ skill, sourceOrder }) => ({
                name: skill.name,
                filePath: skill.filePath,
                fileHost: skill.fileHost,
                source: skill.source,
                resourceScope: skill.resourceScope,
                sourceOrder,
              }));
            const scopedEntries = read(requestedOrders);
            const allEntries = read();
            for (const order of [
              [requestedOrders, undefined],
              [undefined, requestedOrders],
            ]) {
              const batch: SkillSourceReadBatch = new Map();
              for (const scope of order) {
                expect(observations(read(scope, batch))).toEqual(
                  observations(scope ? scopedEntries : allEntries),
                );
              }
            }
            return { scopedEntries, allEntries };
          };
          const contextRoot = path.join(f.o, "anonymous-context");
          await write(
            path.join(contextRoot, "context/0-helper"),
            "---\nname: context-helper\ndescription: Context helper\n---\n",
          );
          await write(
            path.join(contextRoot, "context/reviewer"),
            "---\ndescription: Anonymous context\n---\nContext instructions.\n",
          );
          const contextFirst = await manifestPlugin(f.p, "helper", {});
          const contextPlugin = await manifestPlugin(contextRoot, "other", {
            commands: ["./context/reviewer/SKILL.md", "./context"],
            agents: ["./context/reviewer/SKILL.md"],
          });
          register(contextFirst, contextPlugin);
          const contextEmpty = path.join(f.w, "anonymous-context-empty");
          await fs.mkdir(contextEmpty);
          for (const contextLimit of [1, 2]) {
            const contextConfig = {
              ...enabled("helper", "other"),
              skills: { limits: { maxSkillsLoadedPerSource: contextLimit } },
            };
            const contextRuntime = loadWorkspaceSkills(f.w, {
              config: contextConfig,
              pluginMetadataSnapshot: resolvePluginMetadataSnapshotRequiredRuntime({
                workspaceDir: f.w,
                config: contextConfig,
                env: process.env,
              }),
              bundledSkillsDir: contextEmpty,
              managedSkillsDir: contextEmpty,
            });
            const globalReviewer = contextRuntime.find(
              ({ skill }) => skill.name === "reviewer",
            )?.skill;
            expect(globalReviewer).toBeDefined();
            expect(await fs.readFile(globalReviewer!.filePath, "utf8")).toBe(content);
            const contextPreview = await readPluginSkill(contextFirst, "reviewer", {
              config: contextConfig,
            });
            expect(contextPreview.entryPath).toBe("e.md");
            expect(contextPreview.files).toEqual([
              { path: "e.md", status: "ready", sizeBytes: Buffer.byteLength(content), content },
            ]);
            expect(
              inspectSkills(contextFirst, contextConfig).skillDetails?.filter(
                (entry) => entry.name === "reviewer",
              ),
            ).toEqual([{ name: "reviewer", description: "First e" }]);
            const contextPluginRoots = f.resolve(contextConfig);
            const contextRoots = resolvePluginSkillSourceRoots(contextPluginRoots);
            const contextReads = checkContextBatches(
              {
                workspaceDir: f.w,
                managedSkillsDir: contextEmpty,
                pluginSkillsDir: f.m,
                pluginSkillRoots: contextPluginRoots,
                roots: contextRoots,
              },
              contextConfig,
              new Set(
                contextRoots.filter((entry) => entry.dir === agents).map((entry) => entry.order),
              ),
            );
            for (const rows of [contextReads.scopedEntries, contextReads.allEntries]) {
              const winner = mergeSkillRecords(rows, f.w, false).find(
                ({ skill }) => skill.name === "reviewer",
              )!.skill;
              expect(await fs.readFile(winner.filePath, "utf8")).toBe(content);
            }
          }
          const outerRoot = path.join(f.w, "nested-owner");
          const innerRoot = path.join(outerRoot, "nested");
          await write(
            path.join(innerRoot, "context/0-helper"),
            "---\nname: scope-helper\ndescription: Scope helper\n---\n",
          );
          const sharedContent =
            "---\ndescription: Shared instruction\n---\nShared instruction bytes.\n";
          const sharedDirectory = await write(
            path.join(innerRoot, "context/reviewer"),
            sharedContent,
          );
          await fs.writeFile(path.join(sharedDirectory, "reference.txt"), "Inner companion");
          const outer = await manifestPlugin(outerRoot, "outer", {
            agents: ["./nested/context/reviewer/SKILL.md"],
          });
          const inner = await manifestPlugin(innerRoot, "inner", { commands: ["./context"] });
          register(outer, inner);
          const guardConfig = {
            ...enabled("outer", "inner"),
            skills: { limits: { maxSkillsLoadedPerSource: 1 } },
          };
          const guardPluginRoots = f.resolve(guardConfig);
          const guardRoots = resolvePluginSkillSourceRoots(guardPluginRoots);
          const sharedFile = path.join(sharedDirectory, "SKILL.md");
          const guardReads = checkContextBatches(
            {
              workspaceDir: f.w,
              managedSkillsDir: contextEmpty,
              pluginSkillsDir: f.m,
              pluginSkillRoots: guardPluginRoots,
              roots: guardRoots,
            },
            guardConfig,
            new Set(
              guardRoots.filter((entry) => entry.dir === sharedFile).map((entry) => entry.order),
            ),
          );
          expect(
            guardReads.scopedEntries.map(({ skill }) => ({
              name: skill.name,
              filePath: skill.filePath,
              resourceScope: skill.resourceScope,
            })),
          ).toEqual([{ name: "SKILL", filePath: sharedFile, resourceScope: "file" }]);
          const scopedFiles = await readSkillResourceFiles(guardReads.scopedEntries[0]!.skill, {
            allowMissingRoot: false,
          });
          expect(scopedFiles?.map((file) => file.path)).toEqual(["SKILL.md"]);
          expect(scopedFiles?.[0]?.encoding).toBe("base64");
          expect(Buffer.from(scopedFiles![0]!.content, "base64")).toEqual(
            Buffer.from(sharedContent, "utf8"),
          );
          const guardPreview = await readPluginSkill(outer, "SKILL", { config: guardConfig });
          expect(guardPreview.files).toEqual([
            {
              path: "SKILL.md",
              status: "ready",
              sizeBytes: Buffer.byteLength(sharedContent),
              content: sharedContent,
            },
          ]);
          await expect(
            readPluginSkill(outer, "SKILL", { config: guardConfig, path: "reference.txt" }),
          ).rejects.toThrow("Plugin skill file not found");
          const directoryWinner = mergeSkillRecords(guardReads.allEntries, f.w, false).find(
            ({ skill }) => skill.name === "reviewer",
          )!.skill;
          const directoryFiles = await readSkillResourceFiles(directoryWinner, {
            allowMissingRoot: false,
          });
          expect(directoryFiles?.find((file) => file.path === "reference.txt")).toMatchObject({
            encoding: "utf8",
            content: "Inner companion",
          });
        }
      },
    );
  });
  it.each([1, 2])(
    "keeps SDK links at the priority of their publishing roots when roots overlap (limit %s)",
    async (maxSkillsLoadedPerSource) => {
      await write(f.p, "---\nname: shared-guide\ndescription: Outer\n---\n");
      await write(path.join(f.p, "z-copy"), "---\nname: shared-guide\ndescription: Inner\n---\n");
      f.use({ skills: [".", "z-copy"] });
      const entries = loadWorkspaceSkills(f.w, {
        pluginSkillsDir: f.m,
        config: { ...f.config, skills: { limits: { maxSkillsLoadedPerSource } } },
      });
      expect(entries.find(({ skill }) => skill.name === "shared-guide")?.skill.description).toBe(
        "Outer",
      );
      const packageRoot = path.join(f.p, "overlap");
      const instructions = new Map<string, string>();
      for (const [root, folder, name] of [
        ["review", "z-reviewer", "reviewer"],
        ["unnamed", "z-unnamed", ""],
        ["ranked", "z-ranked", "ranked-reviewer"],
      ] as const) {
        await write(
          path.join(packageRoot, root, "a-helper"),
          `---\nname: ${root}-helper\ndescription: Helper\n---\n`,
        );
        const content =
          `---\n${name ? `name: ${name}\n` : ""}description: Directory instructions\n---\n` +
          `Instructions for ${folder}.\n`;
        const directory = await write(path.join(packageRoot, root, folder), content);
        await fs.writeFile(path.join(directory, "reference.txt"), `Companion for ${folder}.\n`);
        instructions.set(name || folder, content);
        await write(
          path.join(f.o, name || folder),
          `---\nname: ${name || folder}\ndescription: Fallback\n---\nFallback instructions.\n`,
        );
      }
      const reviewerDirectory = path.join(packageRoot, "review/z-reviewer");
      const reviewerPayload = path.join(reviewerDirectory, "payload/review.md");
      await fs.mkdir(path.dirname(reviewerPayload));
      await fs.rename(path.join(reviewerDirectory, "SKILL.md"), reviewerPayload);
      await fs.symlink("payload/review.md", path.join(reviewerDirectory, "SKILL.md"), "file");
      const reviewerAlias = path.join(packageRoot, "reviewer-alias");
      await fs.symlink(reviewerDirectory, reviewerAlias, symlinkType);
      expect(await fs.realpath(path.join(reviewerAlias, "payload/review.md"))).toBe(
        await fs.realpath(path.join(reviewerDirectory, "SKILL.md")),
      );
      const windowDirectory = path.join(packageRoot, "window/z");
      const windowContent =
        "---\nname: window-reviewer\ndescription: Window review\n---\nWindow instructions.\n";
      await write(windowDirectory, windowContent);
      await fs.writeFile(path.join(windowDirectory, "reference.txt"), "Window companion.\n");
      await write(
        path.join(packageRoot, "window/a"),
        "---\nname: window-helper\ndescription: Window helper\n---\n",
      );
      const standalone = "---\nname: standalone\ndescription: Exact file\n---\nStandalone.\n";
      await write(path.join(packageRoot, "standalone"), standalone);
      await fs.writeFile(path.join(packageRoot, "standalone/reference.txt"), "Not admitted");
      const middle =
        "---\nname: ranked-reviewer\ndescription: Intermediate root\n---\nMiddle instructions.\n";
      await fs.writeFile(path.join(packageRoot, "middle.md"), middle);
      await fs.mkdir(path.join(packageRoot, ".claude-plugin"));
      await fs.writeFile(
        path.join(packageRoot, ".claude-plugin/plugin.json"),
        JSON.stringify({
          name: "helper",
          commands: [
            "./reviewer-alias/payload/review.md",
            "./review",
            "./unnamed/z-unnamed/SKILL.md",
            "./unnamed",
            "./ranked/z-ranked/SKILL.md",
            "./middle.md",
            "./ranked",
            "./standalone/SKILL.md",
            "./window/z/SKILL.md",
            "./window",
          ],
          agents: [
            "./reviewer-alias/payload/review.md",
            "./unnamed/z-unnamed/SKILL.md",
            "./ranked/z-ranked/SKILL.md",
            "./middle.md",
            "./standalone/SKILL.md",
            "./window/z/SKILL.md",
          ],
        }),
      );
      const bundle = loadBundleManifest({ rootDir: packageRoot, bundleFormat: "claude" });
      if (!bundle.ok) {
        throw new Error(bundle.error);
      }
      const plugin = makePlugin(packageRoot, {
        ...bundle.manifest,
        format: "bundle",
        bundleCapabilities: bundle.manifest.capabilities,
      });
      const fallbackPlugin = makePlugin(f.o, {
        id: "fallback",
        skills: ["reviewer", "z-unnamed", "ranked-reviewer"],
      });
      register(plugin, fallbackPlugin);
      const config = {
        ...enabled("helper", "fallback"),
        skills: { limits: { maxSkillsLoadedPerSource } },
      };
      const selected = loadWorkspaceSkills(f.w, {
        config,
        pluginMetadataSnapshot: resolvePluginMetadataSnapshotRequiredRuntime({
          workspaceDir: f.w,
          config,
          env: process.env,
        }),
        pluginSkillsDir: f.m,
        bundledSkillsDir: path.join(f.o, "empty"),
        managedSkillsDir: path.join(f.o, "empty"),
      });
      for (const [name, folder] of [
        ["reviewer", "z-reviewer"],
        ["z-unnamed", "z-unnamed"],
      ] as const) {
        const skill = selected.find((entry) => entry.skill.name === name)!.skill;
        expect(await fs.readFile(skill.filePath, "utf8")).toBe(instructions.get(name));
        const companion = `Companion for ${folder}.\n`;
        const resources = await readSkillResourceFiles(skill, { allowMissingRoot: false });
        expect(resources?.find((file) => file.path === "reference.txt")).toMatchObject({
          encoding: "utf8",
          content: companion,
        });
        expect(skill.sourceInfo).toMatchObject({
          path: await fs.realpath(skill.filePath),
          baseDir: await fs.realpath(skill.baseDir),
          source: "openclaw-extra",
        });
        const preview = await readPluginSkill(plugin, name, { config, path: "reference.txt" });
        expect(preview.files.find((file) => file.path === "reference.txt")).toMatchObject({
          status: "ready",
          content: companion,
        });
      }
      expect(selected.some(({ skill }) => skill.name === "SKILL")).toBe(false);
      const snapshot = await buildSkillSnapshot(f.w, { entries: selected, config });
      const delivery = await prepareSkillResourceDelivery(snapshot, () => {});
      expect(delivery).toBeDefined();
      const worker = await materializeSkillResources(delivery!, () => {});
      try {
        for (const [name, folder] of [
          ["reviewer", "z-reviewer"],
          ["z-unnamed", "z-unnamed"],
        ] as const) {
          const skill = worker.snapshot.resolvedSkills.find((entry) => entry.name === name)!;
          expect(await fs.readFile(skill.filePath, "utf8")).toBe(instructions.get(name));
          expect(await fs.readFile(path.join(skill.baseDir, "reference.txt"), "utf8")).toBe(
            `Companion for ${folder}.\n`,
          );
        }
        for (const [name, content] of [
          ["ranked-reviewer", middle],
          ["standalone", standalone],
        ] as const) {
          const skill = worker.snapshot.resolvedSkills.find((entry) => entry.name === name)!;
          expect(await fs.readFile(skill.filePath, "utf8")).toBe(content);
          expect(await fs.readdir(skill.baseDir)).toEqual(["SKILL.md"]);
          await expect(
            readPluginSkill(plugin, name, { config, path: "reference.txt" }),
          ).rejects.toThrow("Plugin skill file not found");
        }
      } finally {
        await worker.cleanup();
      }
      if (maxSkillsLoadedPerSource === 1) {
        const directoryWindow = selected.find(
          ({ skill }) => skill.name === "window-reviewer",
        )!.skill;
        expect(directoryWindow.resourceScope).toBeUndefined();
        const directoryFiles = await readSkillResourceFiles(directoryWindow, {
          allowMissingRoot: false,
        });
        expect(directoryFiles?.find((file) => file.path === "reference.txt")).toMatchObject({
          encoding: "utf8",
          content: "Window companion.\n",
        });
        const limitedConfig = {
          ...config,
          skills: { limits: { maxSkillsLoadedPerSource, maxCandidatesPerRoot: 1 } },
        };
        const limitedEntries = loadWorkspaceSkills(f.w, {
          config: limitedConfig,
          pluginMetadataSnapshot: resolvePluginMetadataSnapshotRequiredRuntime({
            workspaceDir: f.w,
            config: limitedConfig,
            env: process.env,
          }),
          pluginSkillsDir: f.m,
          bundledSkillsDir: path.join(f.o, "empty"),
          managedSkillsDir: path.join(f.o, "empty"),
        });
        const configuredFile = limitedEntries.find(
          ({ skill }) => skill.name === "window-reviewer",
        )!.skill;
        expect(configuredFile.filePath).toBe(path.join(windowDirectory, "SKILL.md"));
        expect(configuredFile.resourceScope).toBe("file");
        const windowFiles = await readSkillResourceFiles(configuredFile, {
          allowMissingRoot: false,
        });
        expect(windowFiles?.map((file) => file.path)).toEqual(["SKILL.md"]);
        expect(windowFiles?.[0]?.encoding).toBe("base64");
        expect(Buffer.from(windowFiles![0]!.content, "base64").toString("utf8")).toBe(
          windowContent,
        );
        const windowPreview = await readPluginSkill(plugin, "window-reviewer", {
          config: limitedConfig,
        });
        expect(windowPreview.files).toEqual([
          {
            path: "SKILL.md",
            status: "ready",
            sizeBytes: Buffer.byteLength(windowContent),
            content: windowContent,
          },
        ]);
        await expect(
          readPluginSkill(plugin, "window-reviewer", {
            config: limitedConfig,
            path: "reference.txt",
          }),
        ).rejects.toThrow("Plugin skill file not found");
        const unnamedWindow = windowContent.replace("name: window-reviewer\n", "");
        const windowRoot = path.dirname(windowDirectory);
        await fs.mkdir(path.join(windowRoot, ".claude-plugin"));
        await fs.writeFile(
          path.join(windowRoot, ".claude-plugin/plugin.json"),
          JSON.stringify({
            name: "helper",
            commands: ["./z/SKILL.md", "."],
            agents: ["./z/SKILL.md"],
          }),
        );
        const windowBundle = loadBundleManifest({ rootDir: windowRoot, bundleFormat: "claude" });
        if (!windowBundle.ok) {
          throw new Error(windowBundle.error);
        }
        const windowPlugin = makePlugin(windowRoot, {
          ...windowBundle.manifest,
          format: "bundle",
          bundleCapabilities: windowBundle.manifest.capabilities,
        });
        await fs.writeFile(path.join(windowDirectory, "SKILL.md"), unnamedWindow);
        try {
          register(windowPlugin);
          await withPluginCache(createPluginCache(), async () => {
            for (const [maxCandidatesPerRoot, windowName, windowScope] of [
              [1, "SKILL", "file"],
              [2, "z", undefined],
            ] as const) {
              const windowConfig = {
                ...config,
                skills: { limits: { maxSkillsLoadedPerSource, maxCandidatesPerRoot } },
              };
              const windowEntries = loadWorkspaceSkills(f.w, {
                config: windowConfig,
                pluginMetadataSnapshot: resolvePluginMetadataSnapshotRequiredRuntime({
                  workspaceDir: f.w,
                  config: windowConfig,
                  env: process.env,
                }),
                pluginSkillsDir: f.m,
                bundledSkillsDir: path.join(f.o, "empty"),
                managedSkillsDir: path.join(f.o, "empty"),
              });
              const windowSkill = windowEntries.find(
                ({ skill }) => skill.name === windowName,
              )!.skill;
              expect(await fs.realpath(windowSkill.filePath)).toBe(
                await fs.realpath(path.join(windowDirectory, "SKILL.md")),
              );
              expect(windowSkill.resourceScope).toBe(windowScope);
              const windowResources = await readSkillResourceFiles(windowSkill, {
                allowMissingRoot: false,
              });
              expect(windowResources?.map((file) => file.path)).toEqual(
                windowScope === "file" ? ["SKILL.md"] : ["SKILL.md", "reference.txt"],
              );
              const instruction = windowResources!.find((file) => file.path === "SKILL.md")!;
              expect(
                Buffer.from(instruction.content, instruction.encoding ?? "utf8").toString("utf8"),
              ).toBe(unnamedWindow);
              const unnamedPreview = await readPluginSkill(windowPlugin, windowName, {
                config: windowConfig,
              });
              expect(unnamedPreview.files.find((file) => file.path === "SKILL.md")).toMatchObject({
                status: "ready",
                content: unnamedWindow,
              });
              expect(unnamedPreview.files.map((file) => file.path)).toEqual(
                windowScope === "file" ? ["SKILL.md"] : ["SKILL.md", "reference.txt"],
              );
              expect(
                inspectSkills(windowPlugin, windowConfig).skillDetails?.filter(
                  (skill) => skill.name === "SKILL" || skill.name === "z",
                ),
              ).toEqual([{ name: windowName, description: "Window review" }]);
              const support = readPluginSkill(windowPlugin, windowName, {
                config: windowConfig,
                path: "reference.txt",
              });
              if (windowScope === "file") {
                await expect(support).rejects.toThrow("Plugin skill file not found");
              } else {
                expect(
                  (await support).files.find((file) => file.path === "reference.txt"),
                ).toMatchObject({
                  content: "Window companion.\n",
                });
              }
            }
            const audit = await readInstalledPluginSkill(windowPlugin, "z", {
              config: limitedConfig,
              path: "reference.txt",
            });
            expect(audit.files.find((file) => file.path === "reference.txt")).toMatchObject({
              content: "Window companion.\n",
            });
          });
        } finally {
          register(plugin, fallbackPlugin);
          await fs.writeFile(path.join(windowDirectory, "SKILL.md"), windowContent);
        }
        const pluginSkillRoots = f.resolve(config);
        const roots = resolvePluginSkillSourceRoots(pluginSkillRoots);
        const owned = new Set(
          roots
            .filter((root) => root.dir.startsWith(packageRoot + path.sep))
            .map((root) => root.order),
        );
        const plan = {
          workspaceDir: f.w,
          managedSkillsDir: f.m,
          pluginSkillsDir: f.m,
          pluginSkillRoots,
          roots,
        };
        const read = (scope?: ReadonlySet<number>, batch: SkillSourceReadBatch = new Map()) =>
          loadWorkspaceSkillSourceEntries(plan, config, batch, undefined, scope).map(
            ({ skill, sourceOrder }) => ({
              name: skill.name,
              filePath: skill.filePath,
              resourceScope: skill.resourceScope,
              sourceOrder,
            }),
          );
        for (const order of [
          [owned, undefined],
          [undefined, owned],
        ]) {
          const batch: SkillSourceReadBatch = new Map();
          for (const scope of order) {
            expect(read(scope, batch)).toEqual(read(scope));
          }
        }
      }
      if (maxSkillsLoadedPerSource === 1) {
        const reviewerFile = reviewerPayload;
        const hardlink = path.join(f.w, "reviewer-hardlink");
        await fs.link(reviewerFile, hardlink);
        const warning = captureWarningLogger();
        try {
          const roots = [
            { dir: reviewerFile, markdown: true as const, rejectHardlinks: false },
            { dir: path.join(packageRoot, "review"), rejectHardlinks: true },
          ];
          const guarded = mergeSkillRecords(
            loadWorkspaceSkillSourceEntries(
              {
                workspaceDir: f.w,
                managedSkillsDir: f.m,
                pluginSkillsDir: path.join(f.w, "unpublished"),
                pluginSkillRoots: roots,
                roots: resolvePluginSkillSourceRoots(roots),
              },
              { skills: { limits: { maxSkillsLoadedPerSource: 1 } } },
            ),
            f.w,
            false,
          );
          const retained = guarded.find(({ skill }) => skill.name === "reviewer")!.skill;
          expect(retained.resourceScope).toBe("file");
          expect(warning.mock.calls.flat().join("\n")).toMatch(/hardlink/i);
          await expect(
            readSkillResourceFiles(retained, { allowMissingRoot: false }),
          ).rejects.toThrow(/hardlink/i);
        } finally {
          await fs.unlink(hardlink);
          setLoggerOverride(null);
          loggingState.rawConsole = null;
          resetLogger();
        }
      }
    },
  );
  it.each([
    ["agent", "", [], "A"],
    ["agent", "", ["a-guide"], "B"],
    ["claude", "", [], "A"],
    ["claude", "group", [], "B"],
    ["claude", "", ["a-guide", "B-guide"], "B"],
  ] as const)(
    "preserves %s discovery order for same-name skills under '%s' (occupied slots: %j)",
    async (bundleFormat, group, blocked, expected) => {
      const dir = path.join(f.s, group);
      await write(path.join(dir, "a-guide"), "---\nname: shared-guide\ndescription: A\n---\n");
      await write(path.join(dir, "B-guide"), "---\nname: shared-guide\ndescription: B\n---\n");
      for (const name of blocked) {
        await fs.writeFile(path.join(f.m, name), "occupied");
      }
      for (const name of ["0-extra", "1-extra", "2-extra"]) {
        await write(path.join(f.o, "skills", name), "---\ndescription: Extra\n---\n");
      }
      register(
        { ...agentPlugin(f.p), bundleFormat },
        { ...agentPlugin(f.o), id: "other", bundleFormat },
      );
      for (const maxSkillsLoadedPerSource of [1, 2]) {
        const entries = loadWorkspaceSkills(f.w, {
          pluginSkillsDir: f.m,
          config: {
            ...enabled("helper", "other"),
            skills: { limits: { maxCandidatesPerRoot: 2, maxSkillsLoadedPerSource } },
          },
        });
        expect(entries.find(({ skill }) => skill.name === "shared-guide")?.skill.description).toBe(
          expected,
        );
      }
    },
  );
  it("previews configured plugin skills before publishing links", async () => {
    await write(path.join(f.p, "agents/a"), "---\nname: helper\ndescription: Helper\n---\n");
    await write(path.join(f.p, "agents/z"), "---\nname: reviewer\ndescription: Directory\n---\n");
    await fs.writeFile(path.join(f.p, "agents/z/reference.txt"), "Directory companion");
    await fs.writeFile(
      path.join(f.p, "agents/reviewer.md"),
      "---\nname: reviewer\ndescription: Flat\n---\n",
    );
    await fs.writeFile(
      path.join(f.p, "fallback.md"),
      "---\nname: reviewer\ndescription: Fallback\n---\n",
    );
    const plugin = makePlugin(f.p, {
      format: "bundle",
      bundleFormat: "claude",
      bundleCapabilities: ["skills"],
      skills: ["agents", "fallback.md"],
      bundleAgentRoots: ["agents", "fallback.md"],
    });
    for (const state of [
      "empty",
      "blocked",
      "ordinary-directory",
      "raw-outside",
      "raw-inside",
      "unavailable",
    ] as const) {
      const raw = state === "raw-outside" || state === "raw-inside";
      const rawInside = state === "raw-inside";
      if ((state === "ordinary-directory" || raw) && process.platform === "win32") {
        continue;
      }
      const blocked = state === "blocked";
      const ordinary = state === "ordinary-directory";
      const windowed = ordinary || raw;
      const flat = blocked || ordinary || state === "raw-outside";
      const agentRoot = windowed ? "window-agents" : "agents";
      const inspected = windowed
        ? {
            ...plugin,
            skills: [agentRoot, "fallback.md"],
            bundleAgentRoots: [agentRoot, "fallback.md"],
          }
        : plugin;
      register(inspected);
      const config = {
        ...f.config,
        skills: {
          limits: {
            maxSkillsLoadedPerSource: 1,
            ...(windowed ? { maxCandidatesPerRoot: 1 } : {}),
          },
        },
      };
      const stateDir = path.join(f.w, `${raw ? "raw-window" : state}-preview-state`);
      const published = path.join(stateDir, "plugin-skills");
      await fs.mkdir(published, { recursive: true });
      if (!rawInside) {
        await fs.writeFile(path.join(published, "keep.txt"), "Unrelated sentinel");
      }
      if (blocked) {
        await fs.writeFile(path.join(published, "z"), "Occupied slot");
      }
      if (ordinary) {
        await fs.mkdir(path.join(published, "00-manual"));
      }
      if (windowed && !rawInside) {
        await fs.mkdir(path.join(f.p, agentRoot, "00-empty"), { recursive: true });
        await write(
          path.join(f.p, agentRoot, "z"),
          await fs.readFile(path.join(f.p, "agents/z/SKILL.md"), "utf8"),
        );
        await fs.writeFile(path.join(f.p, agentRoot, "z/reference.txt"), "Directory companion");
        await fs.writeFile(
          path.join(f.p, agentRoot, "reviewer.md"),
          await fs.readFile(path.join(f.p, "agents/reviewer.md"), "utf8"),
        );
      }
      if (state === "raw-outside") {
        await Promise.all(
          Array.from({ length: 999 }, (_, index) =>
            fs.writeFile(path.join(published, `sentinel-${index}.txt`), `Sentinel ${index}`),
          ),
        );
        await fs.symlink(path.join(f.p, agentRoot, "z"), path.join(published, "z"), symlinkType);
      }
      const rawEntries = raw ? await fs.readdir(published, { withFileTypes: true }) : [];
      const sentinels = rawEntries.filter((entry) => entry.isFile());
      const links = rawEntries.filter((entry) => entry.name === "z" && entry.isSymbolicLink());
      if (raw) {
        expect(sentinels).toHaveLength(1000);
        expect(links).toHaveLength(1);
        expect(rawEntries).toHaveLength(1001);
      }
      const orderedEntries = rawInside ? [...links, ...sentinels] : [...sentinels, ...links];
      const before = (await fs.readdir(published)).toSorted();
      await withPluginInstallRoots({ ...resolvePluginInstallRoots(), stateDir }, async () => {
        const selectedFile = `${agentRoot}/${flat ? "reviewer.md" : "z/SKILL.md"}`;
        const content = await fs.readFile(path.join(f.p, selectedFile), "utf8");
        const readDirectory = fsSync.readdirSync;
        const publicationRead =
          state === "unavailable"
            ? vi.spyOn(fsSync, "readdirSync").mockImplementation((directory, options) => {
                if (String(directory) === published) {
                  throw Object.assign(new Error("Publication unavailable"), { code: "EACCES" });
                }
                return readDirectory(directory, {
                  ...options,
                  recursive: false,
                });
              })
            : undefined;
        const openDirectory = fsSync.opendirSync;
        const rawScans: Array<{ reads: number; closed: boolean }> = [];
        const closeHandles: Array<() => void> = [];
        const publicationOpen =
          state === "unavailable" || raw
            ? vi.spyOn(fsSync, "opendirSync").mockImplementation((directory, options) => {
                if (String(directory) !== published) {
                  return openDirectory(directory, options);
                }
                if (state === "unavailable") {
                  throw Object.assign(new Error("Publication unavailable"), { code: "EACCES" });
                }
                const handle = openDirectory(directory, options);
                const scan = { reads: 0, closed: false };
                const close = handle.closeSync.bind(handle);
                const cleanup = () => {
                  if (!scan.closed) {
                    close();
                    scan.closed = true;
                  }
                };
                rawScans.push(scan);
                closeHandles.push(cleanup);
                handle.readSync = () => orderedEntries[scan.reads++] ?? null;
                handle.closeSync = cleanup;
                return handle;
              })
            : undefined;
        try {
          const preview = await readPluginSkill(inspected, "reviewer", { config });
          expect(preview.rootPath).toBe(path.posix.dirname(selectedFile));
          expect(preview.entryPath).toBe(path.basename(selectedFile));
          expect(preview.files.find((entry) => entry.path === preview.entryPath)).toMatchObject({
            status: "ready",
            content,
          });
          expect(
            inspectSkills(inspected, config).skillDetails?.filter(
              (entry) => entry.name === "reviewer",
            ),
          ).toEqual([{ name: "reviewer", description: flat ? "Flat" : "Directory" }]);
          if (flat) {
            await expect(
              readPluginSkill(inspected, "reviewer", { config, path: "reference.txt" }),
            ).rejects.toThrow("Plugin skill file not found");
          } else {
            const support = await readPluginSkill(inspected, "reviewer", {
              config,
              path: "reference.txt",
            });
            expect(support.files.find((entry) => entry.path === "reference.txt")).toMatchObject({
              status: "ready",
              content: "Directory companion",
            });
          }
          expect((await fs.readdir(published)).toSorted()).toEqual(before);
          expect(await fs.readFile(path.join(published, "keep.txt"), "utf8")).toBe(
            "Unrelated sentinel",
          );
          await expect(fs.lstat(path.join(published, "a"))).rejects.toMatchObject({
            code: "ENOENT",
          });
          if (publicationRead) {
            expect(
              publicationRead.mock.calls.filter(([directory]) => String(directory) === published),
            ).toEqual([]);
          }
          if (publicationOpen) {
            expect(
              publicationOpen.mock.calls.some(([directory]) => String(directory) === published),
            ).toBe(true);
          }
          if (!raw) {
            publicationRead?.mockRestore();
            publicationOpen?.mockRestore();
          }
          const pluginMetadataSnapshot = raw
            ? resolvePluginMetadataSnapshotRequiredRuntime({
                workspaceDir: f.w,
                config,
                env: process.env,
              })
            : undefined;
          const runtime = loadWorkspaceSkills(f.w, {
            config,
            pluginMetadataSnapshot,
            bundledSkillsDir: f.o,
            managedSkillsDir: f.o,
          });
          const selected = runtime.find(({ skill }) => skill.name === "reviewer")!.skill;
          expect(await fs.readFile(selected.filePath, "utf8")).toBe(content);
          expect(await fs.readFile(path.join(published, "keep.txt"), "utf8")).toBe(
            "Unrelated sentinel",
          );
          if (blocked) {
            expect(await fs.readFile(path.join(published, "z"), "utf8")).toBe("Occupied slot");
          } else {
            expect(await fs.readlink(path.join(published, "z"))).toBe(
              path.join(f.p, agentRoot, "z"),
            );
          }
          if (ordinary) {
            expect((await fs.stat(path.join(published, "00-manual"))).isDirectory()).toBe(true);
          }
          const after = await readPluginSkill(inspected, "reviewer", { config });
          expect(after.entryPath).toBe(path.basename(selectedFile));
          expect(after.files.find((entry) => entry.path === after.entryPath)).toMatchObject({
            status: "ready",
            content,
          });
          if (raw) {
            expect(rawScans.length).toBeGreaterThan(0);
            expect(rawScans.every((scan) => scan.reads === 1001 && scan.closed)).toBe(true);
            expect((await fs.readdir(published)).toSorted()).toEqual(before);
            expect(await fs.readFile(path.join(published, "sentinel-998.txt"), "utf8")).toBe(
              "Sentinel 998",
            );
          }
        } finally {
          publicationRead?.mockRestore();
          publicationOpen?.mockRestore();
          for (const close of closeHandles) {
            close();
          }
        }
      });
    }
  });
  it("bounds Agent Plugins inspection per declared root and reports truncation", async () => {
    const names = [
      ...Array.from({ length: 319 }, (_, i) => `skill-${String(i).padStart(3, "0")}`),
      "skills",
    ];
    await Promise.all(
      names.map((name) => write(path.join(f.s, name), "---\ndescription: Direct\n---\n")),
    );
    const plugin = agentPlugin(f.p);
    register(plugin);
    const warn = captureWarningLogger();
    const stats = vi.spyOn(fsSync, "lstatSync");
    try {
      expect(inspectSkills(plugin).skills).toEqual(names.slice(0, 300));
      expect(warn.mock.calls.flat().join("\n")).toContain(
        "root has many entries, truncating discovery",
      );
      const probed = stats.mock.calls.map(([file]) => String(file));
      expect(probed).toContain(path.join(f.s, "skill-299", "SKILL.md"));
      expect(probed).not.toContain(path.join(f.s, "skill-300", "SKILL.md"));
    } finally {
      stats.mockRestore();
      setLoggerOverride(null);
      loggingState.rawConsole = null;
      resetLogger();
    }
    expect(
      f
        .resolve()
        .map(({ dir }) => path.basename(dir))
        .toSorted(),
    ).toEqual(names);
    expect((await fs.readdir(f.m)).toSorted()).toEqual(names);
    const loaded = loadWorkspaceSkills(f.w, { config: f.config, pluginSkillsDir: f.m });
    expect(
      loaded
        .map(({ skill }) => skill.name)
        .filter((name) => names.includes(name))
        .toSorted(),
    ).toEqual(names);
    await expect(readPluginSkill(plugin, "skill-300")).rejects.toThrow("Plugin skill not found");
    const config = {
      skills: { limits: { maxCandidatesPerRoot: 301, maxSkillsLoadedPerSource: 1 } },
    };
    expect(inspectSkills(plugin, config).skills).toEqual(names.slice(0, 301));
    const preview = await readPluginSkill(plugin, "skill-300", { config });
    expect(preview.rootPath).toBe("skills/skill-300");
    await fs.mkdir(path.join(f.p, "agents"));
    await fs.writeFile(
      path.join(f.p, "agents/reviewer.md"),
      "---\nname: skill-300\ndescription: Flat outside audit window\n---\nFlat instructions.\n",
    );
    await fs.writeFile(path.join(f.s, "skill-300/reference.txt"), "Directory support");
    const claude = {
      ...plugin,
      bundleFormat: "claude" as const,
      skills: ["skills", "agents"],
      bundleAgentRoots: ["agents"],
    };
    register(claude);
    await withPluginInstallRoots(
      { ...resolvePluginInstallRoots(), stateDir: path.join(f.w, "preview-audit-state") },
      async () => {
        const runtime = loadWorkspaceSkills(f.w, {
          config: { ...f.config, ...config },
          bundledSkillsDir: f.o,
          managedSkillsDir: f.o,
        });
        const claudePreview = await readPluginSkill(claude, "skill-300", { config });
        expect(claudePreview.rootPath).toBe("skills/skill-300");
        expect(claudePreview.entryPath).toBe("SKILL.md");
        const content = await fs.readFile(path.join(f.s, "skill-300/SKILL.md"), "utf8");
        expect(claudePreview.files.find((entry) => entry.path === "SKILL.md")).toMatchObject({
          status: "ready",
          content,
        });
        expect(
          inspectSkills(claude, config).skillDetails?.filter((entry) => entry.name === "skill-300"),
        ).toEqual([{ name: "skill-300", description: "Direct" }]);
        const selected = runtime.find(({ skill }) => skill.name === "skill-300")!.skill;
        expect(await fs.readFile(selected.filePath, "utf8")).toBe(content);
        const companion = await readPluginSkill(claude, "skill-300", {
          config,
          path: "reference.txt",
        });
        expect(companion.files.find((entry) => entry.path === "reference.txt")).toMatchObject({
          status: "ready",
          content: "Directory support",
        });
      },
    );
  });
  it("keeps installed Agent Plugin skills inspectable below the audit floor", async () => {
    const names = ["first", "second", "third"];
    for (const name of names) {
      await write(path.join(f.s, name), "---\ndescription: Direct\n---\n");
    }
    const plugin = agentPlugin(f.p);
    register(plugin);
    for (const active of [true, false]) {
      const config: OpenClawConfig = {
        plugins: { entries: { [plugin.id]: { enabled: active } } },
        skills: { limits: { maxCandidatesPerRoot: 2 } },
      };
      expect(inspectSkills(plugin, config).skills).toEqual(names);
      expect((await readPluginSkill(plugin, "third", { config })).rootPath).toBe("skills/third");
      expect(
        f
          .resolve(config)
          .map(({ dir }) => path.basename(dir))
          .toSorted(),
      ).toEqual(active ? names : []);
      expect((await fs.readdir(f.m)).toSorted()).toEqual(active ? names : []);
    }
  });
});

describe("publishPluginSkills", () => {
  function publish(...dirs: string[]) {
    const plugins = dirs.map((dir, i) =>
      makePlugin(dir, {
        id: `publish-test-${i}`,
        name: `Publish Test ${i}`,
        skills: ["."],
      }),
    );
    register(...plugins);
    f.resolve(enabled(...plugins.map((p) => p.id)));
  }
  const skill = (name: string, dir = f.p, description = name) =>
    write(
      path.join(dir, name),
      `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`,
    );
  it.each(["missing symlink target", "Windows directory"])(
    "replaces a generated %s",
    async (kind) => {
      const current = await skill("my-skill", f.p, "new");
      const entry = path.join(f.m, "my-skill");
      if (kind === "missing symlink target") {
        const stale = await skill("my-skill", f.o, "old");
        fsSync.symlinkSync(stale, entry, symlinkType);
        await fs.rm(f.o, { recursive: true, force: true });
        publish(current);
      } else {
        await fs.mkdir(entry);
        await fs.writeFile(path.join(entry, "stale.txt"), "stale");
        const platform = process.platform;
        Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
        try {
          publish(current);
        } finally {
          Object.defineProperty(process, "platform", { configurable: true, value: platform });
        }
      }
      expect(f.link("my-skill")).toBe(current);
    },
  );
  it.runIf(process.platform !== "win32")(
    "rejects child SKILL.md symlinks outside the declared root",
    async () => {
      const leak = path.join(f.s, "leak");
      await fs.mkdir(leak, { recursive: true });
      await fs.writeFile(
        path.join(f.o, "SKILL.md"),
        "---\nname: leak\ndescription: Outside\n---\n",
      );
      await fs.symlink(path.join(f.o, "SKILL.md"), path.join(leak, "SKILL.md"));
      const valid = await skill("valid", f.s);
      publish(f.s);
      expect(fsSync.existsSync(path.join(f.m, "leak"))).toBe(false);
      expect(f.link("valid")).toBe(valid);
    },
  );
  it("uses the first plugin when basenames collide", async () => {
    const first = await skill("shared-name", f.p, "first");
    publish(first, await skill("shared-name", f.o, "second"));
    expect(f.link("shared-name")).toBe(first);
  });
});
