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
import { createTrackedTempDirs } from "../../test-utils/tracked-temp-dirs.js";
import { expandExplicitSkillReferences } from "../discovery/chat-command-invocation.js";
import { buildWorkspaceSkillCommandSpecs } from "../discovery/command-specs.js";
import { findMissingSkillFiles } from "../discovery/missing-files.js";
import { bumpSkillsSnapshotVersion } from "../runtime/refresh-state.js";
import { captureWarningLogger } from "./loading.test-support.js";
import { readPluginSkill, resolvePluginSkillRoots } from "./plugin-skills.js";
import { mergeSkillRecords, type SkillCollision } from "./skill-precedence.js";
import { loadWorkspaceSkillSourceEntries } from "./skill-root-loader.js";
import { loadWorkspaceSkills } from "./workspace-skill-loader.js";
import { resolveWorkspaceSkillSourcePlan } from "./workspace-skill-sources.js";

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

vi.mock("../../plugins/plugin-registry-contributions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/plugin-registry-contributions.js")>()),
  loadPluginManifestRegistryForPluginRegistry: hoisted.loadPluginManifestRegistryForPluginRegistry,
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
  it("keeps flat agents instruction-only through discovery and preview", async () => {
    await fs.mkdir(path.join(f.p, ".claude-plugin"));
    await fs.writeFile(
      path.join(f.p, ".claude-plugin", "plugin.json"),
      JSON.stringify({ name: "helper" }),
    );
    const agents = path.join(f.p, "agents");
    await fs.mkdir(agents);
    const body = "---\nname: reviewer\ndescription: Review code\n---\nReview instructions.\n";
    await fs.writeFile(path.join(agents, "reviewer.md"), body);
    for (const marker of ["skills.md", "sKiLlS.Md"]) {
      await fs.writeFile(
        path.join(agents, marker),
        "---\nname: marker\ndescription: Excluded\n---\n",
      );
    }
    const plugin = makePlugin(f.p, {
      format: "bundle",
      bundleFormat: "claude",
      bundleCapabilities: ["skills", "commands"],
      skills: ["agents"],
    });
    register(plugin);
    await fs.mkdir(path.join(f.p, "commands"));
    await fs.writeFile(
      path.join(f.p, "commands", "reviewer.md"),
      "---\ndescription: Existing review command\n---\nExisting command: $ARGUMENTS\n",
    );
    const commands = buildWorkspaceSkillCommandSpecs(f.w, { config: f.config });
    expect(
      expandExplicitSkillReferences({ text: "/reviewer sample", skillCommands: commands }).body,
    ).toBe("Existing command: sample");
    expect(
      commands.find((command) => command.skillFile === path.join(agents, "reviewer.md"))?.name,
    ).toBe("reviewer_2");
    expect(inspectSkills(plugin).skillDetails).toEqual([
      { name: "reviewer", description: "Review code" },
    ]);
    const control = await write(
      path.join(f.w, "skills", "directory-control"),
      "---\ndescription: Directory control\n---\n[Missing file](missing.txt)\n",
    );
    const entries = loadWorkspaceSkills(f.w, { config: f.config, pluginSkillsDir: f.m }).filter(
      ({ skill }) => skill.filePath.startsWith(f.w),
    );
    expect(
      entries
        .filter(({ skill }) => skill.filePath.startsWith(agents))
        .map(({ skill }) => skill.name),
    ).toEqual(["reviewer"]);
    expect(
      findMissingSkillFiles(
        entries.map(({ skill }) => skill),
        [f.w],
      ),
    ).toEqual([
      {
        skill: "directory-control",
        file: path.join(control, "SKILL.md"),
        line: 4,
        target: "missing.txt",
      },
    ]);
    const preview = await readPluginSkill(plugin, "reviewer");
    expect(preview.entryPath).toBe("reviewer.md");
    expect(preview.files).toEqual([
      { path: "reviewer.md", sizeBytes: Buffer.byteLength(body), status: "ready", content: body },
    ]);
    expect(preview.directories).toEqual([]);
    await expect(readPluginSkill(plugin, "reviewer", { path: "skills.md" })).rejects.toThrow(
      "Plugin skill file not found",
    );
  });
  it("ignores plain flat Markdown without hiding invalid agent metadata", async () => {
    const agents = path.join(f.p, "agents");
    await fs.mkdir(agents);
    await fs.writeFile(path.join(agents, "README.md"), "# Agent documentation\n");
    await fs.writeFile(path.join(agents, "invalid.md"), "---\nname: invalid\n---\n");
    await fs.writeFile(
      path.join(agents, "reviewer.md"),
      "---\ndescription: Review code\n---\nReview instructions.\n",
    );
    register(
      makePlugin(f.p, {
        format: "bundle",
        bundleFormat: "claude",
        bundleCapabilities: ["skills"],
        skills: ["agents"],
      }),
    );
    const warn = captureWarningLogger();
    try {
      expect(
        loadWorkspaceSkills(f.w, { config: f.config, pluginSkillsDir: f.m })
          .filter(({ skill }) => skill.filePath.startsWith(agents))
          .map(({ skill }) => skill.name),
      ).toEqual(["reviewer"]);
      const warnings = warn.mock.calls.flat().join("\n");
      expect(warnings).toContain("invalid.md");
      expect(warnings).toContain("description is required");
      expect(warnings).not.toContain("README.md");
    } finally {
      setLoggerOverride(null);
      loggingState.rawConsole = null;
      resetLogger();
    }
  });
  it("retains a configured directory when a flat plugin agent collides after refresh", async () => {
    const body =
      "---\nname: reviewer\ndescription: Configured reviewer\n---\nRead companion.txt.\n";
    const directory = await write(path.join(f.o, "reviewer"), body);
    await fs.writeFile(path.join(directory, "companion.txt"), "Configured companion.\n");
    const agents = path.join(f.p, "agents");
    await fs.mkdir(agents);
    await fs.writeFile(
      path.join(agents, "reviewer.md"),
      "---\nname: reviewer\ndescription: Flat reviewer\n---\nFlat instructions.\n",
    );
    f.use({ format: "bundle", bundleFormat: "claude", skills: ["agents"] });
    const config = { ...f.config, skills: { load: { extraDirs: [f.o], watch: false } } };
    for (const refresh of [false, true]) {
      if (refresh) {
        bumpSkillsSnapshotVersion({ workspaceDir: f.w, reason: "watch" });
      }
      const entry = loadWorkspaceSkills(f.w, { config, pluginSkillsDir: f.m }).find(
        ({ skill }) => skill.name === "reviewer",
      )!;
      expect(entry.skill.filePath).toBe(path.join(directory, "SKILL.md"));
      expect(await fs.readFile(entry.skill.filePath, "utf8")).toBe(body);
      expect(await fs.readFile(path.join(entry.skill.baseDir, "companion.txt"), "utf8")).toBe(
        "Configured companion.\n",
      );
    }
  });
  it.each(["agents", "custom", "configured-root"])(
    "keeps root precedence and directory winners in %s",
    async (directoryRoot) => {
      const agents = path.join(f.p, "agents");
      const primary = path.join(agents, "z-reviewer");
      const body = "---\nname: reviewer\ndescription: Primary\n---\nPrimary instructions.\n";
      await write(path.join(agents, "aaa"), "---\ndescription: Auxiliary\n---\n");
      await write(primary, body);
      const root = directoryRoot === "configured-root";
      const secondary =
        "---\nname: reviewer\ndescription: Secondary\n---\nSecondary instructions.\n";
      await write(root ? agents : path.join(f.p, directoryRoot, "a-reviewer"), secondary);
      if (root) {
        await fs.writeFile(path.join(agents, "root-only.txt"), "Root companion.\n");
      }
      const plugin = makePlugin(f.p, {
        format: "bundle",
        bundleFormat: "claude",
        bundleCapabilities: ["skills"],
        skills: root ? ["agents"] : [...new Set(["agents", directoryRoot])],
      });
      register(plugin);
      for (const flat of [false, true]) {
        if (flat) {
          await fs.rm(primary, { recursive: true });
          await fs.writeFile(path.join(agents, "z-reviewer.md"), body);
          bumpSkillsSnapshotVersion({ workspaceDir: f.w, reason: "watch" });
        }
        const secondaryWins = root || flat;
        const expected = secondaryWins ? "Secondary" : "Primary";
        for (const maxSkillsLoadedPerSource of [1, 2]) {
          const entries = loadWorkspaceSkills(f.w, {
            pluginSkillsDir: f.m,
            config: { ...f.config, skills: { limits: { maxSkillsLoadedPerSource } } },
          });
          expect(entries.find(({ skill }) => skill.name === "reviewer")?.skill.description).toBe(
            expected,
          );
        }
        if (flat) {
          expect(inspectSkills(plugin).skillDetails).toContainEqual({
            name: "reviewer",
            description: expected,
          });
          const preview = await readPluginSkill(plugin, "reviewer");
          expect(preview.entryPath).toBe(secondaryWins ? "SKILL.md" : "z-reviewer.md");
          const expectedFiles = [
            {
              path: secondaryWins ? "SKILL.md" : "z-reviewer.md",
              sizeBytes: Buffer.byteLength(secondaryWins ? secondary : body),
              status: "ready",
              content: secondaryWins ? secondary : body,
            },
            ...(root
              ? [
                  {
                    path: "root-only.txt",
                    sizeBytes: 16,
                    status: "deferred",
                  },
                ]
              : []),
          ];
          expect(preview.files).toEqual(
            root ? expect.arrayContaining(expectedFiles) : expectedFiles,
          );
          if (root) {
            expect(
              (await readPluginSkill(plugin, "reviewer", { path: "root-only.txt" })).files,
            ).toContainEqual({
              path: "root-only.txt",
              sizeBytes: 16,
              status: "ready",
              content: "Root companion.\n",
            });
          }
        } else if (directoryRoot === "custom") {
          expect(inspectSkills(plugin).skillDetails).toContainEqual({
            name: "reviewer",
            description: "Secondary",
          });
          await expect(readPluginSkill(plugin, "reviewer")).rejects.toThrow("ambiguous");
          const losingFlat = path.join(agents, "losing.md");
          const options = { config: f.config, pluginSkillsDir: f.m };
          const sourcePlan = resolveWorkspaceSkillSourcePlan(f.w, options);
          const directoryFiles = loadWorkspaceSkillSourceEntries(sourcePlan, f.config)
            .filter(({ skill }) => skill.name === "reviewer")
            .map(({ skill }) => skill.filePath);
          await fs.writeFile(losingFlat, body);
          bumpSkillsSnapshotVersion({ workspaceDir: f.w, reason: "watch" });
          const records = loadWorkspaceSkillSourceEntries(sourcePlan, f.config).filter(
            ({ skill }) => skill.name === "reviewer",
          );
          expect(records.map(({ skill }) => skill.filePath)).toEqual(directoryFiles);
          const collisions: SkillCollision[] = [];
          mergeSkillRecords(records, "directory-collision", collisions);
          expect(
            collisions.map(({ winner, loser }) => [winner.description, loser.description]),
          ).toContainEqual(["Primary", "Secondary"]);
          const savedPath = path.join(f.p, "custom", "a-reviewer", "SKILL.md");
          expect(
            loadWorkspaceSkills(f.w, {
              ...options,
              matchesSnapshotSkill: (skill) => skill.filePath === savedPath,
            }).map(({ skill }) => skill.filePath),
          ).toEqual([savedPath]);
          expect(inspectSkills(plugin).skillDetails).toContainEqual({
            name: "reviewer",
            description: "Secondary",
          });
          await expect(readPluginSkill(plugin, "reviewer")).rejects.toThrow("ambiguous");
          await fs.rm(losingFlat);
        }
      }
    },
  );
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
  it("keeps SDK links at the priority of their publishing roots when roots overlap", async () => {
    await write(f.p, "---\nname: shared-guide\ndescription: Outer\n---\n");
    await write(path.join(f.p, "z-copy"), "---\nname: shared-guide\ndescription: Inner\n---\n");
    f.use({ skills: [".", "z-copy"] });
    const entries = loadWorkspaceSkills(f.w, {
      pluginSkillsDir: f.m,
      config: { ...f.config, skills: { limits: { maxSkillsLoadedPerSource: 1 } } },
    });
    expect(entries.find(({ skill }) => skill.name === "shared-guide")?.skill.description).toBe(
      "Outer",
    );
  });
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
