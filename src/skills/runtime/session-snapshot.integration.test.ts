import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { finalizeAgentToolAvailability } from "../../agents/agent-tool-availability.js";
import { prepareEmbeddedSkills } from "../../agents/embedded-agent-runner/skill-runtime.js";
import { prepareInstalledSkillCatalog } from "../../agents/installed-skill-runtime.js";
import { createInstalledSkillTools } from "../../agents/tools/installed-skill-tools.js";
import { registerAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import { createReplySessionEntryHandle } from "../../auto-reply/reply/session-entry-handle.js";
import { ensureSkillSnapshot } from "../../auto-reply/reply/session-updates.js";
import { stripRuntimeOnlySessionSkillsFields } from "../../config/sessions/store-entry-shape.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createPluginCache, withPluginCache } from "../../plugins/plugin-cache.js";
import { loadPluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
} from "../../state/openclaw-agent-db.js";
import { closeStateDatabaseForTest } from "../../test-utils/database-cleanup.js";
import { readPluginSkill } from "../loading/plugin-skills.js";
import { createSkillEntry } from "../loading/skill-entry-metadata.js";
import { loadSkillRootRecords } from "../loading/skill-root-loader.js";
import * as workspaceSkillLoader from "../loading/workspace-skill-loader.js";
import { buildSkillSnapshot } from "../loading/workspace-skill-prompt.js";
import { readWorkspaceSkillSources } from "../loading/workspace-skill-source-reader.js";
import { writeSkill } from "../test-support/e2e-test-helpers.js";
import type { SkillSnapshot } from "../types.js";
import { resolveCronSkillsSnapshot } from "./cron-snapshot.js";
import { bumpSkillsSnapshotVersion, getSkillsSnapshotVersion } from "./refresh-state.js";
import * as skillsRefresh from "./refresh.js";
import {
  recordRemoteSkillNodeInfo,
  removeRemoteNodeSkills,
  replaceRemoteNodeSkills,
} from "./remote-skills.js";
import { readSkillResourceFiles } from "./resources.js";
import { resolveReusableWorkspaceSkillSnapshot } from "./session-snapshot.js";

const names = (skills?: ReadonlyArray<{ name: string }>) => skills?.map(({ name }) => name);
const resolution = (s: SkillSnapshot) => [s.prompt, s.resolvedSkills, s.discoverySkills];
const missingTool = { metadata: '{"openclaw":{"requires":{"bins":["fixture-missing-tool"]}}}' };
const temps = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    try {
      await closeOpenClawAgentDatabasesAsync();
      closeOpenClawAgentDatabasesForTest();
      await closeStateDatabaseForTest();
      cleanup();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    }
  }),
);

async function fixture() {
  const root = temps.make("openclaw-async-skills-");
  const workspaceDir = path.join(root, "workspace");
  for (const [key, value] of Object.entries({
    HOME: root,
    USERPROFILE: root,
    OPENCLAW_HOME: root,
    OPENCLAW_STATE_DIR: path.join(root, "state"),
    OPENCLAW_BUNDLED_SKILLS_DIR: path.join(root, "bundled-skills"),
    OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(root, "bundled-plugins"),
    PATH: path.join(root, "bin"),
  })) {
    vi.stubEnv(key, value);
  }
  const write = (
    name: string,
    description: string,
    options: Omit<Parameters<typeof writeSkill>[0], "dir" | "name" | "description"> = {},
    skillRoot = path.join(workspaceDir, "skills"),
  ) => writeSkill({ dir: path.join(skillRoot, name), name, description, ...options });
  await write("probe", "Requires a local tool", missingTool);
  const visibleFile = path.join(workspaceDir, "skills", "visible", "SKILL.md");
  await write("visible", "Original instructions");
  const config: OpenClawConfig = { plugins: { enabled: false } };
  const params = { workspaceDir, config, watch: false as const };
  const resolve = (
    options: Partial<Parameters<typeof resolveReusableWorkspaceSkillSnapshot>[0]> = {},
  ) => resolveReusableWorkspaceSkillSnapshot({ ...params, ...options });
  const catalog = (snapshot: Parameters<typeof prepareInstalledSkillCatalog>[0]["snapshot"]) =>
    prepareInstalledSkillCatalog({ snapshot, workspaceDir });
  const source = (snapshot: SkillSnapshot, name: string) =>
    catalog(snapshot).find((skill) => skill.name === name)?.source.filePath;
  const build = () =>
    buildSkillSnapshot(workspaceDir, {
      config,
      snapshotVersion: getSkillsSnapshotVersion(workspaceDir),
    });
  const install = () => {
    const binDir = path.join(root, "bin");
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, "fixture-missing-tool"), "fixture", { mode: 0o755 });
  };
  const prepare = (
    options: Omit<Parameters<typeof ensureSkillSnapshot>[0], "agentId" | "workspaceDir" | "cfg">,
  ) => ensureSkillSnapshot({ agentId: "main", workspaceDir, cfg: config, ...options });
  return { ...params, visibleFile, write, resolve, catalog, source, build, install, prepare };
}

function persist(snapshot: SkillSnapshot) {
  return stripRuntimeOnlySessionSkillsFields({
    sessionId: "existing",
    updatedAt: 1,
    skillsSnapshot: snapshot,
  }).skillsSnapshot;
}
const bindWorkspace = (workspaceDir: string) =>
  registerAgentWorkspaceAccess(workspaceDir, {
    bridge: { readFile: vi.fn(), writeFile: vi.fn(), stat: vi.fn() },
    loadSkills: async (request) => readWorkspaceSkillSources(request),
  });
let params: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  params = await fixture();
});
it.each([
  { name: "deploy", savedName: "deploy", reservedName: undefined },
  { name: "probe", savedName: "snapshot-node-probe", reservedName: undefined },
  { name: "probe", savedName: "snapshot-node-probe-2", reservedName: "snapshot-node-probe" },
])("pins node $savedName", async ({ name, savedName, reservedName }) => {
  if (reservedName) {
    await params.write(reservedName, "Unavailable local provider", missingTool);
  }
  const nodeId = "snapshot-node";
  const eligibility = { nodeSkills: { canExec: true } };
  onTestFinished(() => removeRemoteNodeSkills(nodeId));
  onTestFinished(bindWorkspace(params.workspaceDir));
  recordRemoteSkillNodeInfo({ nodeId, commands: ["system.run"] });
  const content = `---\nname: ${name}\ndescription: Node\n---\nNode instructions`;
  replaceRemoteNodeSkills({
    nodeId,
    skills: [{ name, description: "Node", content }],
  });
  const { snapshot: original } = await params.resolve({ eligibility });
  const saved = persist(original);
  const localDir = path.join(params.workspaceDir, "skills", name);
  await params.write(name, "Local deployment");
  const { snapshot: fresh } = await params.resolve({ eligibility });
  const { snapshot: hydrated } = await params.resolve({
    eligibility,
    existingSnapshot: expectDefined(saved, "persisted node snapshot"),
  });
  expect(resolution(hydrated)).toEqual(resolution(original));
  const nodeFile = `node://snapshot-node/skills/${name}/SKILL.md`;
  expect(params.source(hydrated, savedName)).toBe(nodeFile);
  expect(params.source(fresh, name)).toBe(path.join(localDir, "SKILL.md"));
  expect(params.source(fresh, reservedName ? savedName : `snapshot-node-${name}`)).toBe(nodeFile);
});

it.each([
  { maxSkillsInPrompt: 1, retained: true, remote: false },
  { maxSkillsInPrompt: 2, retained: false, remote: false },
  { maxSkillsInPrompt: 1, retained: false, remote: true },
])(
  "retains provider ($maxSkillsInPrompt, retained=$retained, remote=$remote)",
  async ({ maxSkillsInPrompt, retained, remote }) => {
    params.config.skills = { load: { watch: false }, limits: { maxSkillsInPrompt } };
    const alternateRoot = path.join(params.workspaceDir, ".agents", "skills");
    await params.write("probe", "Original", { body: "Original implementation" }, alternateRoot);
    await params.write("alpha", "Always available", {}, alternateRoot);
    const originalEntries = loadSkillRootRecords({
      dir: alternateRoot,
      source: "agents-skills-project",
    }).map(createSkillEntry);
    if (remote) {
      for (const entry of originalEntries) {
        entry.skill.fileHost = "workspace";
      }
      onTestFinished(bindWorkspace(params.workspaceDir));
    }
    const resolveEntries = workspaceSkillLoader.resolveWorkspaceSkillPromptEntries;
    const selection = vi
      .spyOn(workspaceSkillLoader, "resolveWorkspaceSkillPromptEntries")
      .mockImplementationOnce((workspaceDir, options) =>
        resolveEntries(workspaceDir, { ...options, entries: originalEntries }),
      );
    const original = retained ? (await params.resolve()).snapshot : await params.build();
    selection.mockRestore();
    const saved = structuredClone(persist(original));
    params.install();
    const { snapshot: fresh } = await params.resolve();
    const { snapshot: hydrated } = await params.resolve({ existingSnapshot: saved });
    expect(resolution(hydrated)).toEqual(resolution(original));
    expect(hydrated.skills).toEqual(original.skills);
    expect(params.catalog(hydrated)).toHaveLength(2);
    const file = expectDefined(params.source(hydrated, "probe"), "saved provider");
    expect(file).toBe(path.join(alternateRoot, "probe", "SKILL.md"));
    expect(hydrated.discoverySkills?.find((skill) => skill.name === "probe")?.fileHost).toBe(
      remote ? "workspace" : undefined,
    );
    expect(fs.readFileSync(file, "utf8")).toContain("Original implementation");
    expect(params.source(fresh, "probe")).toBe(
      path.join(params.workspaceDir, "skills", "probe", "SKILL.md"),
    );
  },
);

it.each([
  { directorySource: "extra", samePath: false },
  { directorySource: "plugin", samePath: false },
  { directorySource: "plugin", samePath: true },
  { directorySource: "same-root", samePath: false },
  { directorySource: "same-root-full", samePath: false },
])(
  "preserves $directorySource companions without replacing a retained flat (samePath=$samePath)",
  async ({ directorySource, samePath }) => {
    const pluginRoot = path.join(params.workspaceDir, "alias-reviewer");
    const fullQuota = directorySource === "same-root-full";
    const sameRoot = directorySource === "same-root" || fullQuota;
    const directory = path.join(pluginRoot, sameRoot ? "agents/reviewer" : "content/reviewer");
    const alias = path.join(pluginRoot, "reviewer-alias");
    const selectedFile = sameRoot
      ? path.join(pluginRoot, "agents/reviewer.md")
      : path.join(samePath ? directory : alias, "SKILL.md");
    const directoryFile = path.join(directory, "SKILL.md");
    const content =
      "---\nname: reviewer\ndescription: Review changes\n---\nReviewer instructions.\n";
    const retainedContent = sameRoot ? content + "Flat-only instructions.\n" : content;
    const otherContent =
      "---\nname: same-root-other\ndescription: Other instructions\n---\nAnother agent.\n";
    const companion = "Review correctness and ownership.\n";
    fs.mkdirSync(directory, { recursive: true });
    fs.mkdirSync(path.join(pluginRoot, ".claude-plugin"));
    fs.writeFileSync(directoryFile, content);
    fs.writeFileSync(path.join(directory, "reference.txt"), companion);
    if (sameRoot) {
      fs.writeFileSync(selectedFile, retainedContent);
      fs.writeFileSync(path.join(pluginRoot, "agents/z-other.md"), otherContent);
    } else {
      fs.symlinkSync(directory, alias, process.platform === "win32" ? "junction" : "dir");
    }
    fs.writeFileSync(
      path.join(pluginRoot, ".claude-plugin/plugin.json"),
      JSON.stringify({
        name: "alias-reviewer",
        ...(sameRoot
          ? {}
          : {
              agents: [samePath ? "./content/reviewer/SKILL.md" : "./reviewer-alias/SKILL.md"],
              ...(directorySource === "plugin" ? { commands: ["./content/reviewer"] } : {}),
            }),
      }),
    );
    params.config.plugins = {
      load: { paths: [pluginRoot] },
      entries: { "alias-reviewer": { enabled: true } },
    };
    params.config.skills = {
      load: { extraDirs: directorySource === "extra" ? [directory] : [], watch: false },
      ...(sameRoot ? { limits: { maxSkillsLoadedPerSource: fullQuota ? 1 : 2 } } : {}),
    };
    try {
      await withPluginCache(createPluginCache(), async () => {
        const pluginMetadataSnapshot = loadPluginMetadataSnapshot({
          config: params.config,
          workspaceDir: params.workspaceDir,
          env: process.env,
        });
        const manifest = expectDefined(
          pluginMetadataSnapshot.plugins.find((plugin) => plugin.id === "alias-reviewer"),
          "real bundle metadata",
        );
        const options = { config: params.config, pluginMetadataSnapshot, watch: false };
        const fresh = await workspaceSkillLoader.prepareWorkspaceSkillEntries(
          params.workspaceDir,
          options,
        );
        if (sameRoot) {
          const other = fresh.entries.find(({ skill }) => skill.name === "same-root-other");
          if (fullQuota) {
            expect(other).toBeUndefined();
          } else {
            const admittedOther = expectDefined(other, "distinct same-root instruction");
            expect(fs.readFileSync(admittedOther.skill.filePath, "utf8")).toBe(otherContent);
          }
        }
        const selected = expectDefined(
          fresh.entries.find(({ skill }) => skill.name === "reviewer"),
          "fresh reviewer",
        );
        if (directorySource === "extra") {
          expect(selected).toMatchObject({
            sourceOrder: 0,
            skill: { filePath: directoryFile, baseDir: directory },
          });
        } else {
          expect(fs.realpathSync(selected.skill.filePath)).toBe(fs.realpathSync(directoryFile));
          expect(fs.realpathSync(selected.skill.baseDir)).toBe(fs.realpathSync(directory));
        }
        expect(selected.skill.resourceScope).toBeUndefined();
        expect(fs.readFileSync(selected.skill.filePath, "utf8")).toBe(content);
        const directoryFiles = await readSkillResourceFiles(selected.skill, {
          allowMissingRoot: false,
        });
        expect(directoryFiles?.find((entry) => entry.path === "reference.txt")).toMatchObject({
          encoding: "utf8",
          content: companion,
        });
        const preview = readPluginSkill(manifest, "reviewer", {
          config: params.config,
          metadataSnapshot: pluginMetadataSnapshot,
          path: "reference.txt",
        });
        if (directorySource === "extra") {
          await expect(preview).rejects.toThrow("Plugin skill file not found");
        } else {
          expect((await preview).files.find((file) => file.path === "reference.txt")).toMatchObject(
            {
              content: companion,
            },
          );
        }
        const originalEntries = loadSkillRootRecords({
          dir: selectedFile,
          source: "openclaw-extra",
          markdown: true,
        }).map(createSkillEntry);
        expect(originalEntries).toHaveLength(1);
        expect(originalEntries[0]?.skill.resourceScope).toBe("file");
        const original = await buildSkillSnapshot(params.workspaceDir, {
          ...options,
          entries: originalEntries,
          snapshotVersion: getSkillsSnapshotVersion(params.workspaceDir),
        });
        const saved = expectDefined(persist(original), "retained alias snapshot");
        const before = structuredClone(saved);
        const hydrated = await params.resolve({
          existingSnapshot: saved,
          pluginMetadataSnapshot,
        });
        expect(original.version).toBe(getSkillsSnapshotVersion(params.workspaceDir));
        expect(hydrated.shouldRefresh).toBe(false);
        expect(hydrated.snapshot.prompt).toBe(original.prompt);
        expect(hydrated.snapshot.skills).toEqual(original.skills);
        expect(names(hydrated.snapshot.discoverySkills)).toEqual(["reviewer"]);
        const restored = expectDefined(
          hydrated.snapshot.discoverySkills?.find((skill) => skill.name === "reviewer"),
          "retained alias",
        );
        expect(restored.filePath).toBe(selectedFile);
        expect(restored.fileHost).toBeUndefined();
        expect(restored.resourceScope).toBe("file");
        expect(fs.readFileSync(restored.filePath, "utf8")).toBe(retainedContent);
        const restoredFiles = await readSkillResourceFiles(restored, { allowMissingRoot: false });
        expect(restoredFiles?.map((entry) => entry.path)).toEqual([
          sameRoot ? "reviewer.md" : "SKILL.md",
        ]);
        expect(restoredFiles?.[0]).toMatchObject({
          encoding: "base64",
          content: Buffer.from(retainedContent).toString("base64"),
        });
        expect(saved).toEqual(before);
        const otherHost: SkillSnapshot = structuredClone(saved);
        const source = expectDefined(
          otherHost.skills.find((skill) => skill.name === "reviewer")?.source,
          "saved source",
        );
        source.fileHost = "workspace";
        const denied = await params.resolve({
          existingSnapshot: otherHost,
          pluginMetadataSnapshot,
        });
        expect(names(denied.snapshot.discoverySkills)).not.toContain("reviewer");
      });
    } finally {
      await skillsRefresh.closeSkillsWatchers(true);
    }
  },
);

it("does not revive an ineligible source during cold snapshot hydration", async () => {
  await params.write("env-probe", "Environment prerequisite", {
    metadata: '{"openclaw":{"requires":{"env":["W8_SKILL_ENV_FIXTURE"]}}}',
  });
  vi.stubEnv("W8_SKILL_ENV_FIXTURE", "fixture");
  const original = await params.build();
  expect(names(original.discoverySkills)).toEqual(["env-probe", "visible"]);
  const saved = persist(original);
  vi.stubEnv("W8_SKILL_ENV_FIXTURE", undefined);
  const project = skillsRefresh.projectSkillSnapshot;
  let selectedSkills: SkillSnapshot["discoverySkills"];
  vi.spyOn(skillsRefresh, "projectSkillSnapshot").mockImplementation(async (input) => {
    const projected = await project(input);
    selectedSkills = projected.discoverySkills;
    return projected;
  });
  const { snapshot } = await params.resolve({
    existingSnapshot: expectDefined(saved, "saved snapshot"),
  });
  expect(snapshot.prompt).toBe(original.prompt);
  expect(names(snapshot.resolvedSkills)).toEqual(["visible"]);
  expect(names(snapshot.discoverySkills)).toEqual(["visible"]);
  expect(snapshot.discoverySkills).toBe(selectedSkills);
});

it.each([false, true])(
  "restores a scheduled session's skill tools without changing the prompt (fast: %s)",
  async (isFastTestEnv) => {
    params.config.skills = { load: { watch: false }, limits: { maxSkillsInPrompt: 1 } };
    await params.write("zebra", "Describe a zebra");
    const run = (existingSnapshot?: SkillSnapshot) =>
      resolveCronSkillsSnapshot({
        config: params.config,
        agentId: "main",
        workspaceDir: params.workspaceDir,
        existingSnapshot,
        isFastTestEnv: existingSnapshot ? isFastTestEnv : false,
      });
    const initial = await run();
    const saved = expectDefined(persist(initial), "saved snapshot");
    expect(saved.discoverySkills).toBeUndefined();
    expect(saved.resolvedSkills).toBeUndefined();
    params.install();
    const resumed = await run(saved);
    expect(resumed.prompt).toBe(initial.prompt);
    expect(names(resumed.resolvedSkills)).toEqual(names(initial.resolvedSkills));
    expect(names(resumed.discoverySkills)).toEqual(["visible", "zebra"]);
    const tools = createInstalledSkillTools(params.catalog(resumed));
    finalizeAgentToolAvailability(tools);
    expect(names(tools)).toEqual(["skills_search", "skills_read"]);
    const search = expectDefined(tools[0], "search");
    const read = expectDefined(tools[1], "read");
    expect((await search.execute("find", { query: "zebra" })).details).toMatchObject({
      skills: [{ name: "zebra" }],
    });
    expect(JSON.stringify(await read.execute("read", { name: "visible" }))).toContain(
      "Original instructions",
    );
    await expect(read.execute("later", { name: "probe" })).rejects.toThrow(
      "is not available to this agent",
    );
  },
);

it("discovers newly installed dependencies for fresh sessions without rewriting active snapshots", async () => {
  vi.stubEnv("OPENCLAW_TEST_FAST", "0");
  params.config.skills = { load: { watch: false }, limits: { maxSkillsInPrompt: 1 } };
  const sessionStore: Record<string, SessionEntry> = {};
  const sessionKey = "agent:main:before-install";
  const prepare = (key: string) =>
    params.prepare({
      sessionEntry: sessionStore[key],
      sessionStore,
      sessionKey: key,
      isFirstTurnInSession: sessionStore[key] === undefined,
    });
  const original = await prepare(sessionKey);
  expect(names(original.skillsSnapshot?.skills)).toEqual(["visible"]);
  params.install();
  expect((await prepare(sessionKey)).skillsSnapshot).toBe(original.skillsSnapshot);
  const fresh = await prepare("agent:main:after-install");
  expect(names(fresh.skillsSnapshot?.skills)).toEqual(["probe", "visible"]);
  sessionStore[sessionKey] = stripRuntimeOnlySessionSkillsFields(
    expectDefined(sessionStore[sessionKey], "original session"),
  );
  for (const fast of ["0", "1"]) {
    vi.stubEnv("OPENCLAW_TEST_FAST", fast);
    const hydrated = await prepare(sessionKey);
    expect(hydrated.skillsSnapshot?.prompt).toBe(original.skillsSnapshot?.prompt);
    expect(names(hydrated.skillsSnapshot?.resolvedSkills)).toEqual(["visible"]);
    expect(names(params.catalog(hydrated.skillsSnapshot))).toEqual(["visible"]);
  }
});

it.each([
  [true, true, false],
  [true, false, false],
  [false, true, false],
  [false, false, false],
  [false, true, true],
  [false, false, true],
] as const)(
  "preserves concurrent reply state (first turn %s, handle %s, warm %s)",
  async (isFirstTurnInSession, useHandle, warm) => {
    vi.stubEnv("OPENCLAW_TEST_FAST", "0");
    params.config.skills = { load: { watch: false } };
    const sessionKey = "agent:main:main";
    let sessionEntry: SessionEntry = {
      sessionId: "original",
      updatedAt: 1,
      label: "Before",
      pinnedAt: 1,
    };
    const sessionStore: Record<string, SessionEntry> = { [sessionKey]: sessionEntry };
    const sessionEntryHandle = useHandle
      ? createReplySessionEntryHandle({ sessionEntry, sessionStore, sessionKey })
      : undefined;
    const prepare = () =>
      params.prepare({
        sessionEntry,
        sessionStore,
        sessionEntryHandle,
        sessionKey,
        isFirstTurnInSession,
      });
    if (warm) {
      await prepare();
      sessionEntry = expectDefined(sessionStore[sessionKey], "prepared warm session entry");
    }
    const pending = prepare();
    const concurrent: SessionEntry = {
      ...sessionEntry,
      updatedAt: 2,
      label: "After",
      sendPolicy: "deny",
    };
    delete concurrent.pinnedAt;
    if (sessionEntryHandle) {
      sessionEntryHandle.replaceCurrent(concurrent);
    } else {
      sessionStore[sessionKey] = concurrent;
    }
    const result = await pending;
    expect(result.sessionEntry).toMatchObject({
      label: "After",
      sendPolicy: "deny",
      sessionId: "original",
    });
    expect(result.sessionEntry?.pinnedAt).toBeUndefined();
    expect(result.sessionEntry?.skillsSnapshot?.prompt).toContain("Original instructions");
    expect(sessionStore[sessionKey]).toBe(result.sessionEntry);
    if (sessionEntryHandle) {
      expect(sessionEntryHandle.getCurrent()).toBe(result.sessionEntry);
    }
  },
);

it("rebuilds changed source bytes and version before publishing an in-flight snapshot", async () => {
  const requestedVersion = getSkillsSnapshotVersion(params.workspaceDir);
  const pending = params.resolve({ snapshotVersion: requestedVersion });
  const content = "---\nname: visible\ndescription: Updated instructions\n---\n";
  fs.writeFileSync(params.visibleFile, content);
  const currentVersion = bumpSkillsSnapshotVersion({ workspaceDir: params.workspaceDir });
  const { snapshot } = await pending;
  expect(snapshot.prompt).toContain("Updated instructions");
  expect(snapshot.prompt).not.toContain("Original instructions");
  expect(snapshot.version).toBe(currentVersion);
  expect((await params.resolve()).snapshot).toEqual(snapshot);
});

it("rechecks eligibility after preparation without changing admitted configuration", async () => {
  let canExec = true;
  const pending = params.resolve({
    resolveEligibility: () => ({ nodeSkills: { canExec } }),
  });
  canExec = false;
  expect((await pending).snapshot.nodeSkillsEligibility).toEqual({ canExec: false });
});

it("keeps a shared rebuild alive for its remaining caller after another caller aborts", async () => {
  const controller = new AbortController();
  const reason = new Error("preparation cancelled");
  const first = params.resolve({
    assertCurrent: () => controller.signal.throwIfAborted(),
  });
  const rejected = expect(first).rejects.toBe(reason);
  const second = params.resolve();
  controller.abort(reason);
  const result = await second;
  await rejected;
  expect(result.snapshot.prompt).toContain("Original instructions");
  expect((await params.resolve()).snapshot).toEqual(result.snapshot);
});

it("rejects skill preparation when the attempt is aborted", async () => {
  const controller = new AbortController();
  const reason = new Error("attempt cancelled");
  const pending = prepareEmbeddedSkills({
    attempt: { config: params.config },
    effectiveWorkspace: params.workspaceDir,
    sandbox: null,
    sessionAgentId: "main",
    includeCodeModeSkills: true,
    assertCurrent: () => controller.signal.throwIfAborted(),
  });
  const rejected = expect(pending).rejects.toBe(reason);
  controller.abort(reason);
  await rejected;
});
