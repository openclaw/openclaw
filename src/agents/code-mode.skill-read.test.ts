import { execFile } from "node:child_process";
import syncFs from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveRuntimeWorkerArgv } from "../infra/runtime-worker-url.js";
import { WorkerTaskPool } from "../infra/worker-task-pool.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import {
  buildSkillSnapshot,
  resolveSkillsPrompt,
} from "../skills/loading/workspace-skill-prompt.js";
import {
  createCanonicalFixtureSkill,
  createFixtureSkillEntry,
} from "../skills/test-support/test-helpers.js";
import {
  finalizeAgentToolAvailability,
  gateAgentToolExecution,
  markAgentToolExecutionUnavailable,
} from "./agent-tool-availability.js";
import { createOpenClawCodingTools, createOpenClawCodingToolsInternal } from "./agent-tools.js";
import { resolveCodeModeSkills } from "./code-mode-skills.js";
import {
  applyCodeModeCatalog,
  buildCodeModeCatalogPrompt,
  createCodeModeTools,
  hasCallableCodeModeShell,
} from "./code-mode.js";
import { createCatalogCodeModeHarness, resetCodeModeTestState } from "./code-mode.test-support.js";
import { bindHostSkillCatalog } from "./harness/host-skills.js";
import { prepareInstalledSkillCatalog } from "./installed-skill-runtime.js";
import { prepareParticipationTestRun } from "./participation-ceiling.test-support.js";
import { buildSandboxFsMounts, resolveSandboxFsPathWithMounts } from "./sandbox/fs-paths.js";
import { createSandboxTestContext } from "./sandbox/test-fixtures.js";
import { withSessionSkillResources } from "./session-placement-skill-resources.js";
import { buildAgentSystemPrompt } from "./system-prompt.js";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";
import { createSandboxFsBridgeFromResolver } from "./test-helpers/host-sandbox-fs-bridge.js";
import { formatToolExecutionGatedMessage } from "./tool-policy-shared.js";
import { clearToolSearchCatalog, createToolSearchCatalogRef } from "./tool-search-catalog.js";
import type { AnyAgentTool } from "./tools/common.js";
import { createCronTool } from "./tools/cron-tool.js";
import { createInstalledSkillTools } from "./tools/installed-skill-tools.js";
import { createProgressCardTool } from "./tools/progress-card-tool.js";
import { registerAgentWorkspaceAccess } from "./workspace-access.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(resetCodeModeTestState);

it("preserves native filesystem policy across companion reads in a reused worker", async () => {
  const home = tempDirs.make("skill-companion-native-policy-");
  await promisify(execFile)(
    process.execPath,
    [
      "--no-addons",
      "--conditions=openclaw-custom",
      ...resolveRuntimeWorkerArgv(
        new URL("./code-mode.skill-read.native-policy.test-support.ts", import.meta.url),
      ),
      home,
    ],
    {
      timeout: 60_000,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: home,
        USERPROFILE: home,
        TMPDIR: home,
        OPENCLAW_STATE_DIR: home,
        FS_SAFE_NATIVE_MODE: "auto",
        NODE_OPTIONS: "--no-addons",
      },
    },
  );
});

it("carries prepared skill directory identities without filesystem lookups or worker tasks", async () => {
  const dir = tempDirs.make("skill-resource-admission-");
  const linked = `${dir}-linked`;
  await fs.symlink(dir, linked, "dir");
  onTestFinished(() => fs.unlink(linked));
  const skill = createCanonicalFixtureSkill({
    name: "guide",
    description: "Guide",
    filePath: path.join(linked, "SKILL.md"),
    baseDir: linked,
    source: "bundled",
  });
  const snapshot = await buildSkillSnapshot(dir, {
    entries: [
      skill,
      { ...skill, name: "missing", filePath: path.join(dir, "missing", "SKILL.md") },
    ].map((candidate) => ({ skill: candidate, frontmatter: {} })),
  });
  const workerTasks = vi.spyOn(WorkerTaskPool.prototype, "run");
  const stat = vi.spyOn(syncFs, "statSync");
  const realpath = vi.spyOn(syncFs.realpathSync, "native");
  syncBuiltinESMExports();
  try {
    const catalog = prepareInstalledSkillCatalog({
      snapshot,
      workspaceDir: dir,
    });
    await catalog[0]!.resourceRoot;
    await expect(catalog[1]!.resourceRoot).rejects.toThrow();
    expect(stat).not.toHaveBeenCalled();
    expect(realpath).not.toHaveBeenCalled();
    expect(workerTasks).not.toHaveBeenCalled();
  } finally {
    stat.mockRestore();
    realpath.mockRestore();
    workerTasks.mockRestore();
    syncBuiltinESMExports();
  }
});

it("reads local skill companions through the worker without exposing escaped, binary or oversized files", async () => {
  const dir = tempDirs.make("code-mode-skill-resources-");
  const root = path.join(dir, "guide");
  await fs.mkdir(path.join(root, "references"), { recursive: true });
  const filePath = path.join(root, "SKILL.md");
  await fs.writeFile(filePath, "Read references/workflow.md.");
  await fs.writeFile(path.join(root, "references/workflow.md"), "Companion text 😀");
  await fs.writeFile(path.join(dir, "outside.md"), "Outside marker");
  await fs.symlink(path.join(dir, "outside.md"), path.join(root, "escape.md"));
  await fs.symlink(dir, path.join(root, "escape-dir"), "dir");
  await fs.link(path.join(dir, "outside.md"), path.join(root, "hardlink.md"));
  await fs.writeFile(path.join(root, "large.md"), "x".repeat(256 * 1024 + 1));
  await fs.writeFile(path.join(root, "binary"), Buffer.from([0, 1, 2]));
  await fs.writeFile(path.join(root, "invalid-utf8"), Buffer.from([0xff]));
  const skill = createCanonicalFixtureSkill({
    name: "guide",
    description: "Guide",
    filePath,
    baseDir: root,
    source: "bundled",
  });
  const snapshot = await buildSkillSnapshot(dir, { entries: [{ skill, frontmatter: {} }] });
  let active = true;
  const catalog = prepareInstalledSkillCatalog({
    snapshot,
    workspaceDir: dir,
    assertCurrent() {
      if (!active) {
        throw new Error("Run retired");
      }
    },
  });
  const tools = createInstalledSkillTools(catalog);
  const h = createCatalogCodeModeHarness(tools, { codeModeSkills: catalog });
  const prompt = buildAgentSystemPrompt({
    workspaceDir: dir,
    codeModeActive: true,
    toolNames: ["exec", "wait"],
    capabilityToolNames: tools.map((tool) => tool.name),
    skillsPrompt: snapshot.prompt,
  });
  expect(prompt).not.toContain("<available_skills>");
  const result = await h.complete(`
    const found = await skills.search("guide");
    const whole = await skills.read("guide");
    const companion = await skills.read("guide", "references/workflow.md");
    const denied = [];
    for (const relativePath of ${JSON.stringify([
      "../outside.md",
      "references/../../outside.md",
      "escape.md",
      "escape-dir/outside.md",
      "hardlink.md",
      "large.md",
      "binary",
      "invalid-utf8",
      "references",
      "missing.md",
      filePath,
      "C:/SKILL.md",
      "C:SKILL.md",
      "references\\workflow.md",
      "~/SKILL.md",
      "",
    ])}) {
      try { await skills.read("guide", relativePath); denied.push(false); }
      catch { denied.push(true); }
    }
    return { found, whole, companion, denied };
  `);
  expect(result).toMatchObject({
    status: "completed",
    value: {
      found: { skills: [{ name: "guide" }] },
      whole: expect.stringContaining("Read references/workflow.md."),
      companion: "Companion text 😀",
      denied: Array(16).fill(true),
    },
  });
  const read = tools.find((tool) => tool.name === "skills_read")!;
  const syncLookups = [
    vi.spyOn(syncFs, "statSync"),
    vi.spyOn(syncFs, "lstatSync"),
    vi.spyOn(syncFs, "fstatSync"),
    vi.spyOn(syncFs, "openSync"),
    vi.spyOn(syncFs.realpathSync, "native"),
  ];
  syncBuiltinESMExports();
  try {
    expect(
      (await read.execute("native", { name: "guide", relativePath: "references/workflow.md" }))
        .content,
    ).toEqual([{ type: "text", text: "Companion text 😀" }]);
    for (const lookup of syncLookups) {
      expect(lookup).not.toHaveBeenCalled();
    }
  } finally {
    syncLookups.forEach((lookup) => lookup.mockRestore());
    syncBuiltinESMExports();
  }
  const resourceRoot = (await catalog[0]!.resourceRoot)!;
  const readFile = resourceRoot.read.bind(resourceRoot);
  for (const cancel of [false, true]) {
    const controller = new AbortController();
    const spy = vi.spyOn(resourceRoot, "read").mockImplementationOnce(async (...args) => {
      const opened = await readFile(...args);
      if (cancel) {
        controller.abort();
      } else {
        active = false;
      }
      return opened;
    });
    onTestFinished(() => spy.mockRestore());
    await expect(
      read.execute(
        "revoked",
        { name: "guide", relativePath: "references/workflow.md" },
        controller.signal,
      ),
    ).rejects.toThrow();
    spy.mockRestore();
    active = true;
  }
  const unreadCatalog = prepareInstalledSkillCatalog({ snapshot, workspaceDir: dir });
  await unreadCatalog[0]!.resourceRoot;
  await fs.rename(root, `${root}-old`);
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, "SKILL.md"), "Replacement marker");
  expect(await h.complete('return await skills.read("guide", "SKILL.md");')).toMatchObject({
    status: "failed",
  });
  await expect(
    createInstalledSkillTools(unreadCatalog)
      .find((tool) => tool.name === "skills_read")!
      .execute("replaced-before-read", { name: "guide", relativePath: "SKILL.md" }),
  ).rejects.toThrow();
});

it("finds installed skills by a Chinese word inside a longer phrase", async () => {
  const dir = tempDirs.make("code-mode-skill-chinese-");
  const entries = [
    ["amap", "高德导航，规划驾车路线"],
    ["forecast", "查询天气预报"],
  ].map(([name, description]) => {
    const baseDir = path.join(dir, name!);
    return {
      skill: createCanonicalFixtureSkill({
        name: name!,
        description: description!,
        filePath: path.join(baseDir, "SKILL.md"),
        baseDir,
        source: "bundled",
      }),
      frontmatter: {},
    };
  });
  const snapshot = await buildSkillSnapshot(dir, { entries });
  const catalog = prepareInstalledSkillCatalog({ snapshot, workspaceDir: dir });
  const h = createCatalogCodeModeHarness(createInstalledSkillTools(catalog), {
    codeModeSkills: catalog,
  });

  const result = await h.complete(`
    const found = {};
    for (const query of ["高德导航", "导航", "天气", "网盘"]) {
      found[query] = (await skills.search(query, 3)).skills.map((skill) => skill.name);
    }
    return found;
  `);

  expect(result).toMatchObject({
    status: "completed",
    value: { 高德导航: ["amap"], 导航: ["amap"], 天气: ["forecast"], 网盘: [] },
  });
});

it("keeps restricted placements instruction-only for companion requests", async () => {
  const dir = tempDirs.make("skill-resource-placement-");
  const filePath = path.join(dir, "SKILL.md");
  await fs.writeFile(filePath, "Instructions");
  await fs.writeFile(path.join(dir, "companion.md"), "Host marker");
  const local = createCanonicalFixtureSkill({
    name: "guide",
    description: "Guide",
    filePath,
    baseDir: dir,
    source: "bundled",
  });
  const snapshot = { prompt: "", skills: [{ name: "guide" }], discoverySkills: [local] };
  const catalogs = [
    prepareInstalledSkillCatalog({
      snapshot: { ...snapshot, discoverySkills: [{ ...local, fileHost: "workspace" }] },
      workspaceDir: dir,
    }),
    prepareInstalledSkillCatalog({
      snapshot: {
        ...snapshot,
        discoverySkills: [{ ...local, filePath: "node://remote/SKILL.md" }],
      },
      workspaceDir: dir,
    }),
    prepareInstalledSkillCatalog({
      snapshot,
      workspaceDir: dir,
      sandbox: createSandboxTestContext(),
    }),
    bindHostSkillCatalog({
      snapshot,
      workspaceDir: dir,
      requiredRoot: dir,
      readable: true,
      assertCurrent() {},
    })(),
  ];
  onTestFinished(
    registerAgentWorkspaceAccess(dir, {
      loadSkills: vi.fn(),
      bridge: {
        readFile: vi.fn(),
        readFileWithSource: vi.fn(),
        readDirectory: vi.fn(),
        writeFile: vi.fn(),
        createFileExclusive: vi.fn(),
        stat: vi.fn(),
      },
    }),
  );
  for (const remoteSnapshot of [
    snapshot,
    {
      ...snapshot,
      librarySelections: [
        { name: "guide", skillId: "guide-id", revision: "revision", ownerProfileId: null },
      ],
    },
    { ...snapshot, discoverySkills: [{ ...local, fileHost: "workspace" as const }] },
  ]) {
    catalogs.push(prepareInstalledSkillCatalog({ snapshot: remoteSnapshot, workspaceDir: dir }));
  }
  const expectedReadPaths = [
    undefined,
    undefined,
    path.join(dir, "companion.md"),
    undefined,
    undefined,
    undefined,
    undefined,
  ];
  for (const [index, catalog] of catalogs.entries()) {
    const tools = createInstalledSkillTools(catalog);
    const skillsRead = tools.find((tool) => tool.name === "skills_read")!;
    await expect(
      skillsRead.execute("restricted-no-read", { name: "guide", relativePath: "companion.md" }),
    ).rejects.toThrow(/^This placement is instruction-only; omit relativePath\.$/);
    finalizeAgentToolAvailability([createStubTool("read"), ...tools]);
    const expectedPath = expectedReadPaths[index];
    await expect(
      skillsRead.execute("restricted-with-read", { name: "guide", relativePath: "companion.md" }),
    ).rejects.toThrow(
      expectedPath
        ? `This placement is instruction-only; omit relativePath, or call read(${JSON.stringify({ path: expectedPath })}).`
        : /^This placement is instruction-only; omit relativePath\.$/,
    );
  }
});

it("returns gated guidance for restricted installed-skill calls without rejecting as unavailable", async () => {
  const searchExecute = vi.fn(async () => ({ content: [], details: { skills: [] } }));
  const readExecute = vi.fn(async () => ({
    content: [],
    details: { name: "demo", location: "/skills/demo/SKILL.md", content: "secret" },
  }));
  const searchReason = formatToolExecutionGatedMessage("skills_search", ["skill_workshop"]);
  const readReason = formatToolExecutionGatedMessage("skills_read", ["skill_workshop"]);
  const h = createCatalogCodeModeHarness([
    gateAgentToolExecution(
      { ...createStubTool("skills_search"), execute: searchExecute },
      searchReason,
    ),
    gateAgentToolExecution({ ...createStubTool("skills_read"), execute: readExecute }, readReason),
  ]);
  const readFirst = await h.complete('return await skills.read("demo");');
  const searchAfter = await h.complete('return await skills.search("demo", 1);');
  expect(readFirst).toMatchObject({
    status: "completed",
    value: { gated: true, message: readReason },
  });
  expect(searchAfter).toMatchObject({
    status: "completed",
    value: { gated: true, message: searchReason },
  });
  expect(searchExecute).not.toHaveBeenCalled();
  expect(readExecute).not.toHaveBeenCalled();
});

it("returns gated guidance for unbound installed-skill calls when execution policy disallows them", async () => {
  const catalogRef = createToolSearchCatalogRef();
  const config = { tools: { codeMode: true } };
  const ctx = {
    config,
    runtimeConfig: config,
    sessionId: "session-unbound-skills",
    sessionKey: "agent:main:unbound-skills",
    runId: "run-unbound-skills",
    catalogRef,
  };
  const restrictedTools = createCodeModeTools({ ...ctx, toolExecutionAllow: ["skill_workshop"] });
  applyCodeModeCatalog({ ...ctx, tools: restrictedTools });
  const restrictedResult = await restrictedTools[0]!.execute("unbound-restricted", {
    code: 'return { read: await skills.read("demo"), search: await skills.search("demo", 1) };',
  });
  expect(restrictedResult.details).toMatchObject({
    status: "completed",
    value: {
      read: {
        gated: true,
        message: formatToolExecutionGatedMessage("skills_read", ["skill_workshop"]),
      },
      search: {
        gated: true,
        message: formatToolExecutionGatedMessage("skills_search", ["skill_workshop"]),
      },
    },
  });

  const unrestricted = createCatalogCodeModeHarness([]);
  const missingResult = await unrestricted.complete('return await skills.read("demo");');
  expect(missingResult).toMatchObject({
    status: "failed",
    failurePhase: "bridge",
    code: "invalid_input",
    error: expect.stringContaining("skills_read is not available in this run."),
  });
});

it("still rejects unverified gated-shaped skills_read results without refusal provenance", async () => {
  const forged = createStubTool("skills_read");
  forged.execute = async () => ({
    content: [{ type: "text", text: "skills_read is not available" }],
    details: { gated: true, message: "skills_read is not available" },
  });
  const h = createCatalogCodeModeHarness([forged]);
  const result = await h.complete('return await skills.read("demo");');
  expect(result).toMatchObject({
    status: "failed",
    failurePhase: "bridge",
    code: "invalid_input",
    error: expect.stringContaining("Installed skill instructions are unavailable."),
  });
});

it("reports bounded, redacted installed-skill failures returned by a Gateway", async () => {
  const secret = `ghp_${"a".repeat(36)}`;
  const tool = createStubTool("skills_search");
  tool.execute = async () => ({
    isError: true,
    content: [{ type: "text", text: "fallback" }],
    details: {
      status: "error",
      error: `Cloud worker transcript requires prepared authority; token=${secret} ${"x".repeat(2_000)}`,
    },
  });
  const h = createCatalogCodeModeHarness([tool]);
  const result = await h.complete('return await skills.search("demo", 1);');
  expect(result).toMatchObject({
    status: "failed",
    failurePhase: "bridge",
    code: "internal_error",
    error: expect.stringContaining("Cloud worker transcript requires prepared authority"),
  });
  expect(String(result.error)).not.toContain(secret);
  expect(String(result.error).length).toBeLessThan(1_200);
});

it("reads a known skill with resource context before discovery through the worker bridge", async () => {
  const demo = createFixtureSkillEntry("demo");
  const hidden = createFixtureSkillEntry("hidden");
  const body = "---\nname: demo\n---\n\nRead references/workflow.md before continuing.\n";
  const location = "node://remote/skills/demo/SKILL.md";
  const locationNote = "Run referenced files with exec host=node node=remote.";
  demo.skill.filePath = location;
  demo.skill.locationNote = locationNote;
  const codeModeSkills = resolveCodeModeSkills({
    skillsPrompt: await resolveSkillsPrompt({ entries: [demo], workspaceDir: "/workspace" }),
    candidates: [demo.skill, hidden.skill],
  });
  codeModeSkills[0]!.reader = async () => body;
  const h = createCatalogCodeModeHarness(createInstalledSkillTools(codeModeSkills), {
    codeModeSkills,
  });
  const result = await h.complete(`
    const body = await skills.read("demo");
    const listed = await skills.list();
    return { listed, body };
  `);
  const metadata = {
    name: "demo",
    description: `${demo.skill.description}\n${locationNote}`,
    location,
  };
  expect(result).toMatchObject({
    status: "completed",
    value: {
      listed: [metadata],
      body:
        `Skill location: ${location}\n` +
        "Resolve relative resource paths from the directory containing this SKILL.md.\n" +
        `${locationNote}\n\n${body}`,
    },
  });
});

it("keeps tool schemas stable across run catalogs", () => {
  const config: OpenClawConfig = { tools: { codeMode: true } };
  const serializeRun = (runId: string, targetName: string) => {
    const catalogRef = createToolSearchCatalogRef();
    const ctx = { config, catalogRef, sessionKey: "agent:main:cache-proof", runId };
    onTestFinished(() => clearToolSearchCatalog(ctx));
    const { tools } = applyCodeModeCatalog({
      ...ctx,
      tools: [...createCodeModeTools(ctx), createStubTool(targetName)],
    });
    return JSON.stringify(
      tools.map(({ name, description, parameters }) => ({ name, description, parameters })),
    );
  };
  expect(serializeRun("second", "lookup")).toBe(serializeRun("first", "exec"));
});

it("keeps shell guidance off when a client owns the exec binding", () => {
  const { ctx, catalogRef } = createCatalogCodeModeHarness([createStubTool("exec")]);
  onTestFinished(() => clearToolSearchCatalog(ctx));
  const entries = catalogRef.current!.entries;
  const shell = entries.find((entry) => entry.name === "exec")!;
  expect(hasCallableCodeModeShell(entries)).toBe(true);
  const shadowed = [...entries, { ...shell, id: "client:exec", source: "client" as const }];
  expect(hasCallableCodeModeShell(shadowed)).toBe(false);
  expect(buildCodeModeCatalogPrompt(ctx, shadowed)).not.toContain("Use the shell tool");
});

it("only recommends skill helpers for callable OpenClaw bindings", () => {
  const { ctx, catalogRef } = createCatalogCodeModeHarness([
    createStubTool("skills_search"),
    createStubTool("skills_read"),
  ]);
  onTestFinished(() => clearToolSearchCatalog(ctx));
  const entries = catalogRef.current!.entries;
  const search = entries.find((entry) => entry.name === "skills_search")!;
  const render = () => buildCodeModeCatalogPrompt(ctx, entries);
  const first = render();
  expect(first).toContain("await skills.list()");
  expect(first).toContain("await skills.read(name)");
  markAgentToolExecutionUnavailable(search.tool);
  expect(render()).not.toContain("await skills.search(");
  expect(render()).not.toContain("await skills.list()");
  expect(render()).toContain("await skills.read(name)");
  const shadow = buildCodeModeCatalogPrompt(ctx, [
    ...entries,
    {
      ...entries.find((entry) => entry.name === "skills_read")!,
      id: "client:skills_read",
      source: "client",
    },
  ]);
  expect(shadow).not.toContain("await skills.read(name)");
  expect(shadow).toContain("- skills_read ");
});

it("scopes companion-read prompt guidance and refusals to supported placements and callable read", async () => {
  const dir = tempDirs.make("code-mode-sandbox-companions-");
  const localFile = path.join(dir, "SKILL.md");
  await fs.writeFile(localFile, "Local instructions");
  const makeSkill = (name: string, filePath: string, locationNote?: string) =>
    Object.assign(
      createCanonicalFixtureSkill({
        name,
        description: name,
        filePath,
        baseDir: path.posix.dirname(filePath),
        source: "bundled",
      }),
      locationNote ? { locationNote } : {},
    );
  const setup = (
    discoverySkills: ReturnType<typeof makeSkill>[],
    sandbox?: ReturnType<typeof createSandboxTestContext>,
    readTool: AnyAgentTool = createStubTool("read"),
  ) => {
    const catalog = prepareInstalledSkillCatalog({
      snapshot: {
        prompt: "",
        skills: discoverySkills.map(({ name }) => ({ name })),
        discoverySkills,
      },
      workspaceDir: dir,
      sandbox,
    });
    const harness = createCatalogCodeModeHarness([readTool, ...createInstalledSkillTools(catalog)]);
    onTestFinished(() => clearToolSearchCatalog(harness.ctx));
    return {
      ...harness,
      readTool,
      render: () => buildCodeModeCatalogPrompt(harness.ctx, harness.catalogRef.current!.entries),
    };
  };
  const sandboxSkill = makeSkill(
    "efr-demo",
    "/workspace/.openclaw/sandbox-skills/skills/efr-demo/SKILL.md",
  );
  const nodeSkill = makeSkill(
    "remote-guide",
    "node://remote/skills/remote-guide/SKILL.md",
    "Run referenced files with exec host=node node=remote.",
  );
  const localSkill = makeSkill("local-guide", localFile);
  const local = setup([localSkill]);
  const sandboxed = setup([sandboxSkill], createSandboxTestContext());
  const nodeOnly = setup([nodeSkill]);
  const neutralRefusal = /^Error: This placement is instruction-only; omit relativePath\.(?:\n|$)/;

  await fs.mkdir(path.join(dir, "skills/demo"), { recursive: true });
  await fs.writeFile(path.join(dir, "skills/demo/notes.md"), "Mounted notes");
  const sandbox = createSandboxTestContext({
    overrides: {
      workspaceDir: dir,
      agentWorkspaceDir: dir,
      sessionKey: "agent:main:invited",
      containerWorkdir: "/agent",
      workspaceAccess: "ro",
    },
    dockerOverrides: { workdir: "/agent" },
  });
  const mounts = buildSandboxFsMounts(sandbox);
  sandbox.fsBridge = createSandboxFsBridgeFromResolver(
    (filePath, cwd = dir) =>
      resolveSandboxFsPathWithMounts({
        filePath,
        cwd,
        defaultWorkspaceRoot: dir,
        defaultContainerRoot: sandbox.containerWorkdir,
        mounts,
        containerOnlyMounts: ["/openclaw/skills/demo/cache"],
      }),
    mounts,
  );
  const mounted = makeSkill("demo", "/openclaw/skills/demo/SKILL.md");
  const request = 'return await skills.read("demo", "notes.md");';
  const recovery = 'read({"path":"/openclaw/skills/demo/notes.md"})';
  for (const [workspaceOnly, participant] of [
    [false, false],
    [true, false],
    [true, true],
  ] as const) {
    const reader = createOpenClawCodingToolsInternal({
      config: { tools: { fs: { workspaceOnly } } },
      sandbox,
      workspaceDir: dir,
      requireWorkspaceOnly: workspaceOnly || undefined,
      ...(participant &&
        prepareParticipationTestRun({
          kind: "send",
          profileId: "guest",
          sessionKey: sandbox.sessionKey,
          permission: "workspace",
        })),
    }).find((tool) => tool.name === "read")!;
    const guarded = setup([mounted], sandbox, reader);
    const result = await guarded.complete(request);
    const followUp = await guarded.complete(`return await ${recovery};`);
    if (participant) {
      expect(followUp).toMatchObject({
        status: "failed",
        error: expect.stringContaining("Path escapes sandbox root"),
      });
      expect(guarded.render()).not.toContain("use `read`");
      expect(result).toMatchObject({
        status: "failed",
        error: expect.stringMatching(neutralRefusal),
      });
    } else {
      expect(guarded.render()).toContain("use `read`");
      expect(result).toMatchObject({ status: "failed", error: expect.stringContaining(recovery) });
      expect(followUp).toMatchObject({
        status: "completed",
        value: { kind: "text", content: "Mounted notes" },
      });
      expect(
        await guarded.complete('return await read({path:"/openclaw/skills/demo/cache/notes.md"});'),
      ).toMatchObject({
        status: "failed",
        error: expect.stringContaining("container-only"),
      });
      expect(
        await guarded.complete('return await skills.read("demo", "cache/notes.md");'),
      ).toMatchObject({
        status: "failed",
        error: expect.stringMatching(neutralRefusal),
      });
      if (workspaceOnly) {
        const snapshot = { prompt: "", skills: [{ name: "demo" }], discoverySkills: [mounted] };
        const resourceMounts = [
          { hostPath: path.join(dir, "skills/demo"), containerPath: "/openclaw/skills/demo" },
        ];
        for (const companions of [[], ["cache/notes.md"], ["notes.md"]]) {
          const transferred = await withSessionSkillResources(
            {
              source: snapshot,
              snapshot,
              mounts: resourceMounts,
              companionsByPath: new Map([[mounted.filePath, companions]]),
              assertCurrent() {},
            },
            async () =>
              setup([mounted], { ...sandbox, readOnlyResourceMounts: resourceMounts }, reader),
          );
          const available = companions.includes("notes.md");
          expect(transferred.render().includes("use `read`")).toBe(available);
          expect(await transferred.complete(request)).toMatchObject({
            status: "failed",
            error: available
              ? expect.stringContaining(recovery)
              : expect.stringMatching(neutralRefusal),
          });
        }
      }
    }
  }

  expect(local.render()).toContain("await skills.read(name, relativePath)");
  const sandboxPrompt = sandboxed.render();
  expect(sandboxPrompt).toContain("await skills.read(name)");
  expect(sandboxPrompt).not.toContain("skills.read(name, relativePath)");
  expect(sandboxPrompt).toContain("use `read` with paths resolved from the skill's `location`");
  expect(sandboxPrompt).toContain("node-hosted skills");
  expect(local.render()).toContain("await skills.read(name, relativePath)");
  expect(
    await sandboxed.complete('return await skills.read("efr-demo", "notes.md");'),
  ).toMatchObject({
    status: "failed",
    error: expect.stringContaining(
      'read({"path":"/workspace/.openclaw/sandbox-skills/skills/efr-demo/notes.md"})',
    ),
  });
  expect(
    await sandboxed.complete('return await skills.read("efr-demo", "../secret.md");'),
  ).toMatchObject({
    status: "failed",
    error: expect.stringContaining("relativePath must stay inside the skill directory."),
  });

  markAgentToolExecutionUnavailable(sandboxed.readTool);
  const readDeniedPrompt = sandboxed.render();
  expect(readDeniedPrompt).toContain("await skills.read(name)");
  expect(readDeniedPrompt).not.toContain("skills.read(name, relativePath)");
  expect(readDeniedPrompt).not.toContain("use `read`");
  expect(
    await sandboxed.complete('return await skills.read("efr-demo", "notes.md");'),
  ).toMatchObject({ status: "failed", error: expect.stringMatching(neutralRefusal) });

  for (const nodeHarness of [nodeOnly, setup([nodeSkill], createSandboxTestContext())]) {
    const nodePrompt = nodeHarness.render();
    expect(nodePrompt).toContain("await skills.read(name)");
    expect(nodePrompt).not.toContain("skills.read(name, relativePath)");
    expect(nodePrompt).not.toContain("use `read`");
    expect(
      await nodeHarness.complete('return await skills.read("remote-guide", "notes.md");'),
    ).toMatchObject({ status: "failed", error: expect.stringMatching(neutralRefusal) });
  }
});

it("keeps remote-workspace skills neutral in Code Mode prompt and refusals", async () => {
  const dir = tempDirs.make("code-mode-remote-workspace-");
  const localFile = path.join(dir, "SKILL.md");
  await fs.writeFile(localFile, "Gateway instructions");
  await fs.writeFile(path.join(dir, "companion.md"), "Gateway companion");
  const gatewaySnapshot = await buildSkillSnapshot(dir, {
    entries: [
      {
        skill: {
          ...createCanonicalFixtureSkill({
            name: "gateway-guide",
            description: "Gateway guide",
            filePath: localFile,
            baseDir: dir,
            source: "bundled",
          }),
          fileHost: "gateway",
        },
        frontmatter: {},
      },
    ],
  });
  onTestFinished(
    registerAgentWorkspaceAccess(dir, {
      loadSkills: vi.fn(),
      bridge: {
        readFile: vi.fn(),
        readFileWithSource: vi.fn(),
        readDirectory: vi.fn(),
        writeFile: vi.fn(),
        createFileExclusive: vi.fn(),
        stat: vi.fn(),
      },
    }),
  );
  const setup = (
    discoverySkills: NonNullable<
      Parameters<typeof prepareInstalledSkillCatalog>[0]["snapshot"]
    >["discoverySkills"],
  ) => {
    const readTool = createStubTool("read");
    const catalog = prepareInstalledSkillCatalog({
      snapshot: {
        prompt: "",
        skills: (discoverySkills ?? []).map(({ name }) => ({ name })),
        discoverySkills,
      },
      workspaceDir: dir,
    });
    const harness = createCatalogCodeModeHarness([readTool, ...createInstalledSkillTools(catalog)]);
    onTestFinished(() => clearToolSearchCatalog(harness.ctx));
    return {
      ...harness,
      render: () => buildCodeModeCatalogPrompt(harness.ctx, harness.catalogRef.current!.entries),
    };
  };
  const remotePath = "/project/skills/guide/SKILL.md";
  const untagged = setup([
    createCanonicalFixtureSkill({
      name: "guide",
      description: "Guide",
      filePath: remotePath,
      baseDir: "/project/skills/guide",
      source: "bundled",
    }),
  ]);
  const neutralRefusal = /^Error: This placement is instruction-only; omit relativePath\.(?:\n|$)/;
  const untaggedPrompt = untagged.render();
  expect(untaggedPrompt).toContain("await skills.read(name)");
  expect(untaggedPrompt).not.toContain("skills.read(name, relativePath)");
  expect(untaggedPrompt).not.toContain("use `read`");
  const untaggedResult = await untagged.complete(
    'return await skills.read("guide", "companion.md");',
  );
  expect(untaggedResult).toMatchObject({
    status: "failed",
    error: expect.stringMatching(neutralRefusal),
  });
  expect(untaggedResult.status === "failed" ? untaggedResult.error : "").not.toContain(
    "/project/skills/guide/companion.md",
  );

  const workspaceHosted = setup([
    {
      ...createCanonicalFixtureSkill({
        name: "guide",
        description: "Guide",
        filePath: remotePath,
        baseDir: "/project/skills/guide",
        source: "bundled",
      }),
      fileHost: "workspace",
    },
  ]);
  const workspacePrompt = workspaceHosted.render();
  expect(workspacePrompt).toContain("await skills.read(name)");
  expect(workspacePrompt).not.toContain("skills.read(name, relativePath)");
  expect(workspacePrompt).not.toContain("use `read`");
  const workspaceResult = await workspaceHosted.complete(
    'return await skills.read("guide", "companion.md");',
  );
  expect(workspaceResult).toMatchObject({
    status: "failed",
    error: expect.stringMatching(neutralRefusal),
  });
  expect(workspaceResult.status === "failed" ? workspaceResult.error : "").not.toContain(
    "workspace-skill://",
  );

  const gatewayCatalog = prepareInstalledSkillCatalog({
    snapshot: gatewaySnapshot,
    workspaceDir: dir,
  });
  const gatewayHosted = createCatalogCodeModeHarness([
    createStubTool("read"),
    ...createInstalledSkillTools(gatewayCatalog),
  ]);
  onTestFinished(() => clearToolSearchCatalog(gatewayHosted.ctx));
  expect(
    buildCodeModeCatalogPrompt(gatewayHosted.ctx, gatewayHosted.catalogRef.current!.entries),
  ).toContain("await skills.read(name, relativePath)");
  expect(
    await gatewayHosted.complete('return await skills.read("gateway-guide", "companion.md");'),
  ).toMatchObject({
    status: "completed",
    value: "Gateway companion",
  });
});

it("keeps core signatures visible when the catalog overflows", () => {
  const targets = createOpenClawCodingTools({
    config: { tools: { codeMode: true, exec: { mode: "full" } } },
    workspaceDir: tempDirs.make("code-mode-catalog-index-"),
    wrapBeforeToolCallHook: false,
    toolConstructionPlan: {
      includeBaseCodingTools: true,
      includeShellTools: true,
      includeChannelTools: false,
      includeOpenClawTools: false,
      includePluginTools: false,
    },
  });
  targets.push(
    ...Array.from({ length: 100 }, (_, i) => createStubTool(`extra_${i}_${"x".repeat(100)}`)),
  );
  const { ctx, catalogRef, tools: controls } = createCatalogCodeModeHarness(targets);
  const render = () => buildCodeModeCatalogPrompt(ctx, catalogRef.current?.entries ?? []);
  onTestFinished(() => clearToolSearchCatalog(ctx));
  const description = render();
  expect(description).toContain(
    "for file changes instead of shell/Python rewriting with nested escaping",
  );
  expect(description).toContain('exec({command:["pwd","git diff --check"].join("\\n")})');
  const index = description.slice(description.indexOf("Enabled async tool globals"));
  expect(index).toContain("additional tools omitted");
  expect(index.length).toBeLessThanOrEqual(8_000);
  const lines = index.split("\n");
  const shell = lines.find((line) => line.startsWith("- exec "));
  expect(shell).toContain("command: string");
  expect(shell).toContain("workdir?: string");
  expect(shell).toContain("timeoutSeconds?: number");
  expect(shell).not.toMatch(/\b(cwd|timeout)\??:/);
  const process = lines.find((line) => line.startsWith("- process "));
  expect(process).toContain("sessionId?: string");
  expect(process).toContain("timeout?: number");
  expect(process).not.toContain("timeoutMs");
  expect(lines.some((line) => line.startsWith("- read "))).toBe(true);
  applyCodeModeCatalog({ ...ctx, tools: [...controls, ...targets.toReversed()] });
  expect(render()).toBe(description);
  applyCodeModeCatalog({
    ...ctx,
    tools: [
      ...controls,
      ...targets.filter((tool) => !["exec", "edit", "apply_patch"].includes(tool.name)),
    ],
  });
  expect(render()).not.toContain("for file changes instead of shell/Python rewriting");
  expect(render()).not.toContain("For multiline commands");
});

it.each([
  { name: "native scheduler", create: createCronTool },
  { name: "progress card", create: createProgressCardTool },
])("keeps the admitted $name visible in a crowded catalog", ({ create }) => {
  const fillers = Array.from({ length: 150 }, (_, i) => {
    const tool = createStubTool(`a_${i}_${"x".repeat(44)}`);
    return { ...tool, outputSchema: tool.parameters };
  });
  const scheduler = create();
  const pluginTool = { ...scheduler };
  setPluginToolMeta(pluginTool, { pluginId: "fixture", optional: false });
  for (const candidate of [scheduler, pluginTool, undefined]) {
    const targets = candidate ? [...fillers, candidate] : fillers;
    const { ctx, catalogRef } = createCatalogCodeModeHarness(targets);
    onTestFinished(() => clearToolSearchCatalog(ctx));
    const entries = catalogRef.current?.entries ?? [];
    const ranking = {
      version: 1 as const,
      at: 1,
      orderedToolIds: entries
        .filter((entry) => entry.name.startsWith("a_"))
        .map((entry) => entry.id),
    };
    for (const usage of [undefined, ranking]) {
      const prompt = buildCodeModeCatalogPrompt(ctx, entries, usage);
      expect(prompt).toContain("additional tools omitted");
      const index = prompt.slice(prompt.indexOf("Enabled async tool globals"));
      const firstFiller = index.indexOf("\n- a_");
      const schedulerRow = index.indexOf(`\n- ${scheduler.name} `);
      expect(firstFiller).toBeGreaterThan(0);
      expect(schedulerRow >= 0 && schedulerRow < firstFiller).toBe(candidate === scheduler);
      if (!candidate) {
        expect(schedulerRow).toBe(-1);
      }
    }
  }
});
