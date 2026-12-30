import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPluginDeclaredSurface } from "../../../test/helpers/plugin-declared-surface.js";
import {
  testing as acpRuntimeTesting,
  registerAcpRuntimeBackend,
} from "../../acp/runtime/registry.js";
import { readCodeModeSkill } from "../../agents/code-mode-skills.js";
import { remapSkillReferencePaths } from "../../agents/embedded-agent-runner/sandbox-skills.js";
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
import { closeSkillsWatchers } from "../runtime/refresh.js";
import { materializeSkillResources, prepareSkillResourceDelivery } from "../runtime/resources.js";
import { resolveSkillReadPath } from "../workspace-skill-read-path.js";
import { captureWarningLogger } from "./loading.test-support.js";
import { readPluginSkill, resolvePluginSkillRoots } from "./plugin-skills.js";
import { loadSkillRootRecords } from "./skill-root-loader.js";
import { loadWorkspaceSkills } from "./workspace-skill-loader.js";
import { buildSkillSnapshot } from "./workspace-skill-prompt.js";
import { syncWorkspaceSkills } from "./workspace-skill-sync.runtime.js";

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
  });
}
function register(...plugins: PluginManifestRecord[]) {
  hoisted.loadPluginManifestRegistryForInstalledIndex.mockReturnValue({ diagnostics: [], plugins });
}
async function write(dir: string, text = "# Skill\n", fileName = "SKILL.md") {
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, fileName), text);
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
  it.each(["valid", "invalid"] as const)(
    "preserves Claude directory fallback and flat siblings with a %s configured root",
    async (rootState) => {
      const configured = `---\nname: configured\n${rootState === "valid" ? "description: Configured root\n" : ""}---\nConfigured instructions.\n`;
      const nested = "---\nname: nested\ndescription: Nested fallback\n---\nNested instructions.\n";
      const flat = "---\nname: flat\ndescription: Flat sibling\n---\nFlat instructions.\n";
      const agents = path.join(f.p, "agents");
      const control = path.join(f.o, "configured");
      for (const root of [agents, control]) {
        await write(root, configured);
        await write(path.join(root, "skills"), nested);
      }
      const selectedName = rootState === "valid" ? "configured" : "nested";
      expect(
        loadSkillRootRecords({ dir: control, source: "openclaw-extra" }).map(
          ({ skill }) => skill.name,
        ),
      ).toEqual([selectedName]);
      await write(agents, flat, "flat.md");
      await write(
        agents,
        `---\nname: ${selectedName}\ndescription: Flat collision\n---\nShadow instructions.\n`,
        "z-shadow.md",
      );
      await write(
        path.join(f.o, "skills", "flat"),
        "---\nname: flat\ndescription: Lower-priority flat\n---\nLower instructions.\n",
      );
      await write(
        path.join(f.p, "commands", "review_pr"),
        "---\nname: review_pr\ndescription: Command control\n---\nCommand instructions.\n",
      );
      register(
        makePlugin(f.p, {
          format: "bundle",
          bundleFormat: "claude",
          skills: ["agents", "commands"],
        }),
        makePlugin(f.o, { id: "other" }),
      );
      for (const maxSkillsLoadedPerSource of [1, 2]) {
        const entries = loadWorkspaceSkills(f.w, {
          pluginSkillsDir: f.m,
          config: {
            ...enabled("helper", "other"),
            skills: { load: { watch: false }, limits: { maxSkillsLoadedPerSource } },
          },
        }).filter(({ skill }) => skill.filePath.startsWith(f.p) || skill.filePath.startsWith(f.m));
        expect
          .soft(entries.map(({ skill }) => skill.name).toSorted())
          .toEqual([selectedName, "flat", "review_pr"].toSorted());
        const selected = entries.find(({ skill }) => skill.name === selectedName)?.skill;
        expect
          .soft(selected ? await fs.readFile(selected.filePath, "utf8") : undefined)
          .toBe(rootState === "valid" ? configured : nested);
        const flatSkill = entries.find(({ skill }) => skill.name === "flat")?.skill;
        expect
          .soft(flatSkill ? await fs.readFile(flatSkill.filePath, "utf8") : undefined)
          .toBe(flat);
        expect(entries.find(({ skill }) => skill.name === "review_pr")?.skill.description).toBe(
          "Command control",
        );
      }
    },
  );
  it("loads flat Claude agents alongside directory skills and opens the selected instruction", async () => {
    const agents = path.join(f.p, "agents");
    const body = "---\nname: reviewer\ndescription: Review code\n---\nReview instructions.\n";
    await write(agents, body, "review-one.md");
    await write(
      agents,
      "---\ndescription: Filename fallback\n---\nFallback instructions.\n",
      "review-two.md",
    );
    const directory = await write(
      path.join(agents, "directory"),
      "---\ndescription: Directory control\n---\n",
    );
    const companion = "Directory companion instructions.\n";
    await fs.writeFile(path.join(directory, "reference.txt"), companion);
    await write(f.s, "---\nname: ignored\ndescription: Unrelated Markdown\n---\n", "ignored.md");
    const plugin = makePlugin(f.p, {
      format: "bundle",
      bundleFormat: "claude",
      skills: ["agents", "skills"],
    });
    await write(
      path.join(f.p, ".claude-plugin"),
      JSON.stringify({ name: "helper", version: "1.0.0" }),
      "plugin.json",
    );
    register(plugin);
    const entries = loadWorkspaceSkills(f.w, { config: f.config, pluginSkillsDir: f.m });
    expect(
      entries
        .filter(({ skill }) => skill.filePath.startsWith(f.p) || skill.filePath.startsWith(f.m))
        .map(({ skill }) => skill.name)
        .toSorted(),
    ).toEqual(["directory", "review-two", "reviewer"]);
    const preview = await readPluginSkill(plugin, "reviewer");
    expect(preview.entryPath).toBe("review-one.md");
    expect(preview.files.find((file) => file.path === preview.entryPath)).toMatchObject({
      status: "ready",
      content: body,
    });
    const config = {
      ...f.config,
      plugins: { ...f.config.plugins, load: { paths: [f.p] } },
      skills: { load: { watch: false }, limits: { maxSkillsInPrompt: 0 } },
    };
    const snapshot = await buildSkillSnapshot(f.w, {
      entries: entries.filter(
        ({ skill }) => skill.filePath.startsWith(f.p) || skill.filePath.startsWith(f.m),
      ),
      config,
    });
    expect(snapshot.resolvedSkills).toEqual([]);
    const ordinary = await prepareSkillResourceDelivery(snapshot, () => {}, [], f.w);
    for (const explicit of [false, true]) {
      const delivery = explicit
        ? await prepareSkillResourceDelivery(
            snapshot,
            () => {},
            [{ name: "reviewer", path: path.join(agents, "review-one.md") }],
            f.w,
          )
        : ordinary;
      const delivered = delivery?.skills.find((skill) => skill.name === "reviewer");
      expect(delivered?.description).toBe("Review code");
      expect(delivered?.files).toContainEqual({ path: "SKILL.md", content: body });
    }
    const worker = await materializeSkillResources(ordinary!, () => {});
    try {
      for (const source of snapshot.discoverySkills ?? []) {
        const original = await fs.readFile(source.filePath, "utf8");
        const location = worker.rewriteReferences(source.filePath);
        const target = worker.snapshot.resolvedSkills.find((skill) => skill.name === source.name)!;
        const registered = worker.snapshot.resolvedSkills.find(
          (skill) => skill.name === source.name && skill.filePath === location,
        );
        const content = registered
          ? await readCodeModeSkill({
              name: registered.name,
              description: registered.description,
              location,
              source: registered,
            })
          : undefined;
        expect.soft({ name: source.name, location, content }).toEqual({
          name: source.name,
          location: target.filePath,
          content: original,
        });
        if (source.name === "directory") {
          const reference = worker.rewriteReferences(path.join(source.baseDir, "reference.txt"));
          expect(await fs.readFile(reference, "utf8")).toBe(companion);
        } else {
          expect
            .soft(
              ordinary!.skills
                .find((skill) => skill.name === source.name)
                ?.files.map((file) => file.path),
            )
            .toEqual(["SKILL.md"]);
        }
      }
    } finally {
      await worker.cleanup();
    }
    expect(fsSync.existsSync(worker.directory)).toBe(false);
    const sandbox = path.join(f.w, "sandbox");
    for (const name of ["agents", "agents-2"]) {
      await fs.cp(agents, path.join(sandbox, "skills", name), { recursive: true });
    }
    for (const readOnlyTarget of [true, false]) {
      const usage = await syncWorkspaceSkills({
        sourceWorkspaceDir: f.w,
        targetWorkspaceDir: sandbox,
        config,
        pluginSkillsDir: f.m,
        skillFilter: snapshot.skills.map((skill) => skill.name),
        skillsSnapshot: snapshot,
        readOnlyTarget,
      });
      expect(usage.map((item) => item.skillName).toSorted()).toEqual([
        "directory",
        "review-two",
        "reviewer",
      ]);
      const logicalUsage = usage.map((item) => ({
        ...item,
        sourceReadPath: resolveSkillReadPath(
          { name: item.skillName, filePath: item.skillFile },
          "workspace",
        ),
      }));
      for (const item of logicalUsage) {
        expect(remapSkillReferencePaths(item.sourceReadPath, logicalUsage)).toBe(item.readPath);
        const location = remapSkillReferencePaths(item.skillFile, usage);
        expect(location).toBe(item.readPath);
        expect(await fs.readFile(location, "utf8")).toBe(await fs.readFile(item.skillFile, "utf8"));
        const expected = [path.basename(item.skillFile)];
        if (item.skillName === "directory") {
          expected.push("reference.txt");
          const reference = remapSkillReferencePaths(
            path.join(path.dirname(item.skillFile), "reference.txt"),
            usage,
          );
          expect(await fs.readFile(reference, "utf8")).toBe(companion);
        }
        expect((await fs.readdir(path.dirname(item.readPath))).toSorted()).toEqual(
          expected.toSorted(),
        );
      }
    }
    expect(await fs.readFile(path.join(agents, "review-one.md"), "utf8")).toBe(body);
    expect(fsSync.existsSync(path.join(agents, "SKILL.md"))).toBe(false);
  });
  it.each(["flat", "directory"] as const)(
    "delivers explicitly selected hidden Claude %s instructions",
    async (layout) => {
      const agents = path.join(f.p, "agents");
      const body =
        "---\ndescription: Hidden instructions\ndisable-model-invocation: true\n---\nComplete hidden instructions: https://example.test/hidden\n";
      const directory = layout === "flat" ? agents : path.join(agents, "hidden");
      await write(directory, body, layout === "flat" ? "hidden.md" : "SKILL.md");
      if (layout === "directory") {
        await fs.writeFile(path.join(directory, "reference.txt"), "Hidden directory companion.\n");
      }
      register(makePlugin(f.p, { format: "bundle", bundleFormat: "claude", skills: ["agents"] }));
      const entries = loadWorkspaceSkills(f.w, { config: f.config, pluginSkillsDir: f.m }).filter(
        ({ skill }) => skill.filePath.startsWith(f.p) || skill.filePath.startsWith(f.m),
      );
      expect(entries.map(({ skill }) => skill.name)).toEqual(["hidden"]);
      const snapshot = await buildSkillSnapshot(f.w, {
        entries,
        config: { ...f.config, skills: { load: { watch: false } } },
      });
      expect(snapshot.skills.map((skill) => skill.name)).toEqual(["hidden"]);
      expect(snapshot.resolvedSkills).toEqual([]);
      expect(snapshot.discoverySkills).toEqual([]);
      const source = entries[0]!.skill;
      const before = structuredClone(snapshot);
      const delivery = await prepareSkillResourceDelivery(
        snapshot,
        () => {},
        [{ name: source.name, path: source.filePath }],
        f.w,
      );
      expect(delivery?.skills.map((skill) => skill.name)).toEqual(["hidden"]);
      expect(delivery?.skills[0]?.modelVisible).toBe(true);
      expect(snapshot).toEqual(before);
      const worker = await materializeSkillResources(delivery!, () => {});
      try {
        const location = worker.rewriteReferences(source.filePath);
        const target = worker.snapshot.resolvedSkills.find((skill) => skill.name === "hidden")!;
        expect(location).toBe(target.filePath);
        expect(await fs.readFile(location, "utf8")).toBe(body);
        if (layout === "directory") {
          const reference = worker.rewriteReferences(path.join(source.baseDir, "reference.txt"));
          expect(await fs.readFile(reference, "utf8")).toBe("Hidden directory companion.\n");
        }
      } finally {
        await worker.cleanup();
      }
      expect(fsSync.existsSync(worker.directory)).toBe(false);
      expect(await fs.readFile(source.filePath, "utf8")).toBe(body);
    },
  );
  it.each([
    ["agent", "shared-guide", "a-alias", false, "none"],
    ["claude", "z-guide", "shared-guide", false, "none"],
    ["claude", "z-guide", "shared-guide", true, "none"],
    ["claude", "b-first", "shared-guide", true, "duplicate"],
    ["claude", "b-first", "shared-guide", false, "duplicate"],
    ["claude", "b-first", "shared-guide", true, "canonical"],
  ] as const)(
    "keeps the first plugin's skill across discovery limits (%s, %s and %s, flat=%s, collision=%s)",
    async (bundleFormat, firstDir, secondDir, flat, collision) => {
      const firstRoot = flat ? path.join(f.p, "agents") : f.s;
      const writeFirst = (name: string, body: string) =>
        write(
          flat ? firstRoot : path.join(firstRoot, name),
          body,
          flat ? `${name}.md` : "SKILL.md",
        );
      await writeFirst("aaa-helper", "---\ndescription: Helper\n---\n");
      await writeFirst("zzz-unrelated", "---\ndescription: Extra\n---\n");
      await writeFirst(firstDir, "---\nname: shared-guide\ndescription: First\n---\n");
      if (collision !== "none") {
        await writeFirst("z-last", "---\nname: shared-guide\ndescription: Last\n---\n");
      }
      if (collision === "canonical") {
        for (const name of ["0-helper", "1-helper"]) {
          await write(path.join(firstRoot, name), "---\ndescription: Helper\n---\n");
        }
        await write(
          path.join(firstRoot, "a-canonical"),
          "---\nname: shared-guide\ndescription: Canonical\n---\n",
        );
        await fs.writeFile(path.join(f.m, "a-canonical"), "occupied");
      }
      await write(
        path.join(f.o, "skills", secondDir),
        "---\nname: shared-guide\ndescription: Second\n---\n",
      );
      register(
        { ...agentPlugin(f.p), bundleFormat, ...(flat ? { skills: ["agents"] } : {}) },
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
          collision === "canonical" ? "Canonical" : collision === "duplicate" ? "Last" : "First",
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
