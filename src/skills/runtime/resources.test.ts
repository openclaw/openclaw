import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SkillResourceDelivery } from "../../../packages/gateway-protocol/src/schema/skill-resources.js";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { readInstalledSkill } from "../../agents/installed-skill-catalog.js";
import { prepareInstalledSkillCatalog } from "../../agents/installed-skill-runtime.js";
import { registerAgentWorkspaceAccess } from "../../agents/workspace-access.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as temporaryRoot from "../../infra/tmp-openclaw-dir.js";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { loggingState } from "../../logging/state.js";
import * as pluginFiles from "../../plugins/plugin-cache-files.js";
import { skillCommandsToExplicitSelections } from "../discovery/chat-command-invocation.js";
import { buildWorkspaceSkillCommandSpecs } from "../discovery/command-specs.js";
import { prepareSkillBundle } from "../library/bundle.js";
import { escapeSkillXml, formatSkillsCompactForPrompt } from "../loading/skill-contract.js";
import { loadSkillRootRecords } from "../loading/skill-root-loader.js";
import { loadWorkspaceSkills } from "../loading/workspace-skill-loader.js";
import { buildSkillSnapshot } from "../loading/workspace-skill-prompt.js";
import { recordSkillFileHost } from "../skill-file-host.js";
import { closeSkillsWatchers } from "./refresh.js";
import {
  materializeSkillResources,
  prepareSkillResourceDelivery as prepareDelivery,
  readSkillResourceFiles,
  resolveExplicitSkillResource,
} from "./resources.js";
import { prepareSkillReadResources, resolveSkillReadIndex } from "./skill-read-index.js";

const releases: (() => void | Promise<void>)[] = [];
const temps = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeSkillsWatchers(true);
    vi.restoreAllMocks();
    let pending = Promise.resolve();
    for (const release of [...releases.splice(0).toReversed(), cleanup]) {
      pending = pending.finally(release);
    }
    await pending;
  }),
);
let workspace: string;
beforeEach(async () => {
  workspace = await fs.realpath(temps.make("skill-resources-"));
});
const prepare = (
  snapshot: Parameters<typeof prepareDelivery>[0],
  selections: Parameters<typeof prepareDelivery>[2] = [],
  workspaceDir?: string,
) => prepareDelivery(snapshot, () => {}, selections, workspaceDir);
const markdown = "---\ndescription: Workspace procedure\n---\n# Guide\nRun scripts/check.sh.\n";
const read = (file: string) => fs.readFile(file, "utf8");
const selected = (name: string, dir: string) => ({ name, path: path.join(dir, "SKILL.md") });
async function writeSkill(name: string, content = markdown) {
  const directory = path.join(workspace, "skills", name);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, "SKILL.md"), content);
  return directory;
}
async function loadSnapshot(config?: OpenClawConfig) {
  const entries = loadWorkspaceSkills(workspace, { workspaceOnly: true });
  return await buildSkillSnapshot(workspace, { entries, config });
}
async function materialize(
  delivery: Parameters<typeof materializeSkillResources>[0],
  scope?: Parameters<typeof materializeSkillResources>[2],
) {
  const resource = await materializeSkillResources(delivery, () => {}, scope);
  releases.push(resource.cleanup);
  return resource;
}
const privateInputs = (prefix: string) =>
  vi.spyOn(temporaryRoot, "resolvePreferredOpenClawTmpDir").mockReturnValue(temps.make(prefix));
const invalidBundle = (message: string | RegExp) => ({
  code: "INVALID_BUNDLE",
  message:
    typeof message === "string" ? expect.stringContaining(message) : expect.stringMatching(message),
});

it("delivers compact Unicode resources through nested launch JSON without changing artifacts", async () => {
  const directory = await writeSkill("unicode", `${markdown}\nRead → verify — preserve bytes.\n`);
  const inputs = new Map([
    ["SKILL.md", await fs.readFile(path.join(directory, "SKILL.md"))],
    ["guide.txt", Buffer.from("Read the reference → run the check.\n".repeat(200))],
    ["escaped.txt", Buffer.from('"\\\t\n\r'.repeat(200))],
    ["binary.dat", Buffer.from([0xff, 0xc0, 0x80])],
    ["sparse-nul.dat", Buffer.from(`${"a".repeat(100)}\0`)],
    ["check.sh", Buffer.from("#!/bin/sh\necho verified\n")],
  ]);
  for (const [name, bytes] of inputs) {
    await fs.writeFile(path.join(directory, name), bytes);
  }
  await fs.chmod(path.join(directory, "check.sh"), 0o700);
  const delivery = (await prepare(await loadSnapshot()))!;
  const wire = JSON.stringify({ paramsJSON: JSON.stringify(delivery) });
  const request: { paramsJSON: string } = JSON.parse(wire);
  const received: SkillResourceDelivery = JSON.parse(request.paramsJSON);
  const skill = received.skills[0];
  assert(skill);
  const bundle = prepareSkillBundle(skill.files);
  expect(bundle.revision).toBe(skill.revision);
  for (const [name, bytes] of inputs) {
    expect(bundle.files.find((entry) => entry.path === name)?.bytes).toEqual(bytes);
  }
  expect(skill.files.find((entry) => entry.path === "guide.txt")).toMatchObject({
    content: inputs.get("guide.txt")!.toString("utf8"),
  });
  for (const name of ["binary.dat", "sparse-nul.dat", "escaped.txt"]) {
    expect(skill.files.find((entry) => entry.path === name)?.encoding).toBe("base64");
  }
  expect(bundle.files.find((entry) => entry.path === "check.sh")?.executable).toBe(
    process.platform !== "win32",
  );
});
async function expectFile(base: string, name: string, content: string, mode?: number) {
  const file = path.join(base, name);
  expect(await read(file)).toBe(content);
  expect((await fs.lstat(file)).isFile()).toBe(true);
  if (mode !== undefined && process.platform !== "win32") {
    expect((await fs.stat(file)).mode & 0o777).toBe(mode);
  }
}

it("delivers the selected flat Markdown instructions rather than a sibling SKILL.md", async () => {
  const directory = path.join(workspace, "agents");
  const manualDirectory = path.join(workspace, "manual");
  await fs.mkdir(directory);
  await fs.mkdir(manualDirectory);
  const instructionFile = (file: string) =>
    path.join(file === "skill.md" ? manualDirectory : directory, file);
  const files = new Map([
    [
      "reviewer.md",
      "---\nname: reviewer\ndescription: " +
        "Review code. ".repeat(200) +
        "\n---\nReview the code.\n",
    ],
    ["tester.md", "---\nname: tester\ndescription: Review tests\n---\nReview the tests.\n"],
    [
      "skill.md",
      "---\ndescription: Manual review\ndisable-model-invocation: true\n---\nManual instructions.\n",
    ],
  ]);
  await fs.writeFile(path.join(directory, "SKILL.md"), markdown);
  await fs.writeFile(path.join(directory, "unrelated.bin"), Buffer.alloc(1024 * 1024 + 1));
  await Promise.all(
    Array.from({ length: 512 }, (_, index) =>
      fs.writeFile(path.join(directory, ".unrelated-" + index), ""),
    ),
  );
  for (const [file, content] of files) {
    await fs.writeFile(instructionFile(file), content);
  }
  const entries = [...files.keys()].flatMap((file) =>
    loadSkillRootRecords({
      dir: instructionFile(file),
      source: "openclaw-extra",
      markdown: true,
    }),
  );
  expect(entries.map(({ skill }) => skill.name)).toEqual(["reviewer", "tester", "skill"]);
  const declaredDir = await writeSkill("declared-file");
  await fs.writeFile(path.join(declaredDir, "unselected.txt"), "unselected sibling");
  entries.push(
    ...loadSkillRootRecords({
      dir: path.join(declaredDir, "SKILL.md"),
      source: "openclaw-extra",
      markdown: true,
    }),
  );
  const snapshot = await buildSkillSnapshot(workspace, { entries });
  const catalog = prepareInstalledSkillCatalog({ snapshot, workspaceDir: workspace });
  expect((await readInstalledSkill(catalog, "reviewer")).content).toBe(files.get("reviewer.md"));
  await expect(readInstalledSkill(catalog, "reviewer", undefined, "tester.md")).rejects.toThrow(
    "instruction-only",
  );
  expect(prepareSkillReadResources(snapshot, [])?.hostRoots).toEqual([]);
  expect(resolveSkillReadIndex(snapshot).has(path.join(directory, "SKILL.md"))).toBe(false);
  const delivery = (await prepare(snapshot, [
    { name: "skill", path: instructionFile("skill.md") },
  ]))!;
  const worker = await materialize(delivery);
  for (const [file, content] of files) {
    const name = path.basename(file, ".md");
    const explicit = await resolveExplicitSkillResource({ name, path: instructionFile(file) });
    expect(explicit?.name).toBe(name);
    expect(explicit?.filePath).toBe(instructionFile(file));
    const skill = worker.snapshot.resolvedSkills.find((entry) => entry.name === name)!;
    await expectFile(skill.baseDir, "SKILL.md", content);
    expect(await read(worker.rewriteReferences(instructionFile(file)))).toBe(content);
    if (file !== "skill.md") {
      for (const reference of [
        instructionFile(file) + ".bak",
        instructionFile(file) + "-notes",
        "/other" + instructionFile(file),
      ]) {
        expect(worker.rewriteReferences(reference)).toBe(reference);
      }
    }
    expect(
      delivery.skills.find((entry) => entry.name === name)?.files.map((entry) => entry.path),
    ).toEqual(["SKILL.md"]);
  }
  const unselected = path.join(directory, "unrelated.bin");
  expect(worker.rewriteReferences(unselected)).toBe(unselected);
  expect(worker.rewriteReferences(`${directory}${path.sep}`)).toBe(`${directory}${path.sep}`);
  const reviewerLocation = "workspace-skill://workspace/reviewer/SKILL.md";
  expect(await read(worker.rewriteReferences(reviewerLocation))).toBe(files.get("reviewer.md"));
  const siblingLocation = "workspace-skill://workspace/reviewer/sibling.md";
  expect(worker.rewriteReferences(siblingLocation)).toBe(siblingLocation);
  const declared = delivery.skills.find(
    (entry) => entry.sourcePath === path.join(declaredDir, "SKILL.md"),
  )!;
  expect(declared.files.map((entry) => entry.path)).toEqual(["SKILL.md"]);
  const declaredFile = worker.rewriteReferences(path.join(declaredDir, "SKILL.md"));
  const declaredRoot = path.dirname(declaredFile);
  expect(await read(declaredFile)).toBe(markdown);
  expect(await fs.readdir(declaredRoot)).toEqual(["SKILL.md"]);
  const rewrittenSibling = worker.rewriteReferences(path.join(declaredDir, "unselected.txt"));
  expect(rewrittenSibling).toBe(path.join(declaredRoot, "unselected.txt"));
  await expect(read(rewrittenSibling)).rejects.toMatchObject({ code: "ENOENT" });
  expect(worker.rewriteReferences(`${declaredDir}${path.sep}`)).toBe(`${declaredRoot}${path.sep}`);
  await expect(
    readInstalledSkill(catalog, declared.name, undefined, "unselected.txt"),
  ).rejects.toThrow("instruction-only");
  const unlistedCatalog = prepareInstalledSkillCatalog({
    snapshot: { ...snapshot, prompt: "" },
    workspaceDir: workspace,
  });
  expect((await readInstalledSkill(unlistedCatalog, "reviewer")).content).toBe(
    files.get("reviewer.md"),
  );
  const reviewer = path.join(directory, "reviewer.md");
  for (const update of ["in-place", "replacement"]) {
    const instructions = `${files.get("reviewer.md")}\n${update} update.\n`;
    if (update === "in-place") {
      await fs.writeFile(reviewer, instructions);
    } else {
      await fs.writeFile(reviewer + ".new", instructions);
      await fs.rename(reviewer + ".new", reviewer);
    }
    const updatedWorker = await materialize((await prepare(snapshot))!);
    const updatedSkill = updatedWorker.snapshot.resolvedSkills.find(
      (skill) => skill.name === "reviewer",
    )!;
    expect(await read(updatedSkill.filePath)).toBe(instructions);
  }
  if (process.platform !== "win32") {
    const alias = reviewer + ".hardlink";
    await fs.link(reviewer, alias);
    await expect(prepare(snapshot)).rejects.toMatchObject(
      invalidBundle(/skill="reviewer".*hardlink/s),
    );
    await fs.unlink(alias);
    const manualFile = instructionFile("skill.md");
    await fs.link(manualFile, manualFile + ".hardlink");
    await expect(prepare(snapshot, [{ name: "skill", path: manualFile }])).rejects.toThrow(
      "Explicit skill no longer matches the prepared catalog",
    );
    await fs.unlink(manualFile + ".hardlink");
    await fs.rename(reviewer, reviewer + ".saved");
    await fs.symlink(path.join(declaredDir, "unselected.txt"), reviewer);
    for (const selectedCatalog of [catalog, unlistedCatalog]) {
      await expect(readInstalledSkill(selectedCatalog, "reviewer")).rejects.toThrow();
    }
  }
  await fs.rename(directory, directory + "-old");
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, "reviewer.md"), "Replacement instructions");
  await expect(prepare(snapshot)).rejects.toMatchObject(
    invalidBundle(/skill="reviewer".*folder changed/s),
  );
  await expect(prepare(snapshot, [{ name: "reviewer", path: reviewer }])).rejects.toMatchObject(
    invalidBundle(/skill="reviewer".*folder changed/s),
  );
  for (const selectedCatalog of [catalog, unlistedCatalog]) {
    await expect(readInstalledSkill(selectedCatalog, "reviewer")).rejects.toThrow();
  }
});

it.each(["file", "parent"])(
  "omits a missing optional flat instruction %s without hiding an explicit failure",
  async (missing) => {
    const directory = path.join(workspace, "agents");
    await fs.mkdir(directory);
    const stale = path.join(directory, "stale.md");
    await fs.writeFile(stale, markdown);
    await writeSkill("healthy");
    const snapshot = await buildSkillSnapshot(workspace, {
      entries: [
        ...loadWorkspaceSkills(workspace, { workspaceOnly: true }),
        ...loadSkillRootRecords({ dir: directory, source: "openclaw-extra", markdown: true }),
      ],
    });
    expect((await prepare(snapshot))?.skills.map((skill) => skill.name)).toEqual([
      "healthy",
      "stale",
    ]);
    if (missing === "file") {
      await fs.unlink(stale);
    } else {
      await fs.rm(directory, { recursive: true });
    }
    const delivery = await prepare(snapshot);
    assert(delivery);
    expect(delivery.skills.map((skill) => skill.name)).toEqual(["healthy"]);
    const worker = await materialize(delivery);
    expect(await read(worker.snapshot.resolvedSkills[0]!.filePath)).toBe(markdown);
    await expect(prepare(snapshot, [{ name: "stale", path: stale }])).rejects.toMatchObject(
      invalidBundle(/skill="stale"/),
    );
  },
);

it("refuses flat resource delivery after initial root admission fails", async () => {
  const directory = path.join(workspace, "agents");
  const file = path.join(directory, "reviewer.md");
  await fs.mkdir(directory);
  await fs.writeFile(file, markdown);
  const entries = loadSkillRootRecords({ dir: file, source: "openclaw-extra", markdown: true });
  await fs.rename(directory, directory + "-old");
  const snapshot = await buildSkillSnapshot(workspace, { entries });
  await fs.mkdir(directory);
  await fs.writeFile(file, "Replacement instructions");
  for (const selections of [[], [{ name: "reviewer", path: file }]]) {
    await expect(prepare(snapshot, selections)).rejects.toMatchObject(
      invalidBundle(/skill="reviewer".*folder is unavailable/s),
    );
  }
});

it("keeps an oversized skill catalog usable with whole instructions and a delivery note", async () => {
  let lastSupport = "";
  for (const name of ["alpha", "beta"]) {
    const directory = await writeSkill(name);
    for (let index = 0; index < 4; index++) {
      lastSupport = path.join(directory, `reference-${index}.txt`);
      const size = 1024 * 1024 - (index === 3 ? Buffer.byteLength(markdown) : 0);
      await fs.writeFile(lastSupport, Buffer.alloc(size, "a"));
    }
  }
  const snapshot = await loadSnapshot();
  const delivery = await prepare(snapshot);
  expect(delivery?.skills.map((skill) => skill.name)).toEqual(["alpha", "beta"]);

  await fs.appendFile(lastSupport, "a");
  const bounded = (await prepare(snapshot))!;
  expect(bounded.skills.map((skill) => skill.name)).toEqual(["alpha", "beta"]);
  expect(
    bounded.skills
      .flatMap((skill) => skill.files)
      .reduce((bytes, file) => bytes + Buffer.byteLength(file.content, file.encoding ?? "utf8"), 0),
  ).toBeLessThanOrEqual(8 * 1024 * 1024);
  const worker = await materialize(bounded);
  const beta = worker.snapshot.resolvedSkills.find((skill) => skill.name === "beta")!;
  expect(await read(beta.filePath)).toContain(markdown);
  expect(await read(beta.filePath)).toContain("Supporting files were omitted");
  expect(existsSync(path.join(beta.baseDir, "reference-3.txt"))).toBe(false);

  const agentsDir = path.join(workspace, "agents");
  const oversized = `${markdown}${"x".repeat(1100 * 1024)}`;
  await fs.mkdir(agentsDir);
  await fs.writeFile(path.join(agentsDir, "healthy.md"), markdown);
  const oversizedFile = path.join(agentsDir, "oversized.md");
  await fs.writeFile(oversizedFile, oversized);
  const config = {
    skills: { limits: { maxSkillFileBytes: 2 * 1024 * 1024, maxSkillsInPrompt: 1 } },
  };
  const flatSnapshot = await buildSkillSnapshot(workspace, {
    config,
    entries: loadSkillRootRecords({
      dir: agentsDir,
      source: "openclaw-extra",
      markdown: true,
      config,
    }),
  });
  expect(flatSnapshot.resolvedSkills?.map((skill) => skill.name)).toEqual(["healthy"]);
  expect(flatSnapshot.discoverySkills?.map((skill) => skill.name)).toEqual([
    "healthy",
    "oversized",
  ]);
  const flatDelivery = await prepare(flatSnapshot);
  expect(flatDelivery?.skills.map((skill) => skill.name)).toEqual(["healthy"]);
  const flatWorker = await materialize(flatDelivery!);
  expect(await read(flatWorker.snapshot.resolvedSkills[0]!.filePath)).toBe(markdown);
  await expect(
    prepare(flatSnapshot, [{ name: "oversized", path: oversizedFile }]),
  ).rejects.toMatchObject(invalidBundle(/skill="oversized".*1 MiB.*Reduce.*retry/s));

  const directory = path.join(workspace, "skills", "alpha");
  await fs.writeFile(path.join(directory, "SKILL.md"), oversized);
  for (const selections of [[], [selected("alpha", directory)]]) {
    await expect(prepare(snapshot, selections)).rejects.toMatchObject({
      ...invalidBundle(/skill="alpha"/),
      cause: { code: "INVALID_BUNDLE", cause: { code: "too-large" } },
    });
  }
});

it("reserves delivery slots for prompted and explicit skills before additional discovery", async () => {
  for (let index = 0; index < 257; index++) {
    await writeSkill(`guide-${String(index).padStart(3, "0")}`);
  }
  const hidden = await writeSkill(
    "zz-explicit",
    "---\ndescription: Explicit procedure\ndisable-model-invocation: true\n---\n# Explicit\n",
  );
  const config = {
    skills: { limits: { maxSkillsInPrompt: 1, maxSkillsLoadedPerSource: 300 } },
  };
  const snapshot = await buildSkillSnapshot(workspace, {
    entries: loadWorkspaceSkills(workspace, { workspaceOnly: true, config }),
    config,
  });
  const delivery = await prepare(snapshot, [selected("zz-explicit", hidden)]);
  expect(delivery?.skills).toHaveLength(256);
  expect(delivery?.skills.find((skill) => skill.name === "guide-000")).toMatchObject({
    modelVisible: true,
  });
  expect(delivery?.skills.find((skill) => skill.name === "zz-explicit")).toMatchObject({
    modelVisible: true,
  });
  expect(delivery?.skills.some((skill) => skill.name === "guide-256")).toBe(false);
  await fs.rm(path.join(workspace, "skills", "guide-001"), { recursive: true });
  const refreshed = await prepare(snapshot, [selected("zz-explicit", hidden)]);
  expect(refreshed?.skills).toHaveLength(256);
  expect(refreshed?.skills.some((skill) => skill.name === "guide-255")).toBe(true);
});

it("recreates stable session paths and prompt bytes independent of delivery order", async () => {
  privateInputs("skill-stable-inputs-&-");
  const scope = { sessionId: "stable-session", workspaceDir: workspace };
  const beta = await writeSkill("beta");
  const alpha = await writeSkill("alpha&tools");
  const support = path.join(alpha, "reference.md");
  await fs.writeFile(support, "original reference");
  const snapshot = await loadSnapshot();
  const delivery = (await prepare(snapshot))!;
  const gatewaySkills = snapshot.resolvedSkills!.toReversed().map((skill) =>
    Object.assign({}, skill, {
      filePath: skill.name === "beta" ? "~/gateway/skills/beta/SKILL.md" : skill.filePath,
    }),
  );
  const gatewayPrompt = [
    "System instructions before the catalog.",
    "Skills catalog using compact format (descriptions shortened).",
    formatSkillsCompactForPrompt(gatewaySkills, { descriptionMaxChars: 8 }),
    "System instructions after the catalog.",
  ].join("\n");
  const first = await materialize(delivery, scope);
  const betaRoot = first.snapshot.resolvedSkills.find((skill) => skill.name === "beta")!.baseDir;
  expect(
    delivery.skills.find((skill) => skill.name === "beta")!.files.map((file) => file.path),
  ).toEqual(["SKILL.md"]);
  expect(first.rewriteReferences(`cd "${beta}${path.sep}"`)).toBe(`cd "${betaRoot}${path.sep}"`);
  expect(await read(path.join(betaRoot, "SKILL.md"))).toBe(markdown);
  const previousPrompt = first.snapshot.prompt;
  const previousRewrittenPrompt = first.rewriteReferences(gatewayPrompt);
  let expectedPrompt = gatewayPrompt;
  for (const source of gatewaySkills) {
    const target = first.snapshot.resolvedSkills.find((skill) => skill.name === source.name)!;
    expectedPrompt = expectedPrompt.replace(
      `<location>${escapeSkillXml(source.filePath)}</location>`,
      `<location>${escapeSkillXml(target.filePath)}</location>`,
    );
  }
  expect(previousRewrittenPrompt).toBe(expectedPrompt);
  expect(previousRewrittenPrompt).not.toContain("~/gateway/");
  const previousReference = first.rewriteReferences(support);
  expect(path.basename(first.directory)).toMatch(/^skill-resources-[a-f0-9]{16}$/);
  expect(path.basename(path.dirname(previousReference))).toMatch(/^alphatools-[a-f0-9]{12}$/);
  await first.cleanup();
  expect(existsSync(first.directory)).toBe(false);

  const second = await materialize({ ...delivery, skills: delivery.skills.toReversed() }, scope);
  expect(second.snapshot.prompt).toBe(previousPrompt);
  expect(second.rewriteReferences(gatewayPrompt)).toBe(previousRewrittenPrompt);
  expect(second.rewriteReferences(support)).toBe(previousReference);
  expect(await read(previousReference)).toBe("original reference");
  await first.cleanup();
  expect(await read(previousReference)).toBe("original reference");
  await second.cleanup();

  await fs.writeFile(support, "refreshed reference");
  const refreshed = (await prepare(snapshot))!;
  const third = await materialize(refreshed, scope);
  expect(third.rewriteReferences(support)).not.toBe(previousReference);
  expect(await read(third.rewriteReferences(support))).toBe("refreshed reference");
  expect(existsSync(previousReference)).toBe(false);
});

it("rewrites exact skill locations before directory aliases without choosing between same-named sources", async () => {
  const instructions = `${markdown}\n## Usage\nRead reference.md.\n`;
  const companion = "Companion instructions.\n";
  const directory = await writeSkill("guide", instructions);
  await fs.writeFile(path.join(directory, "reference.md"), companion);
  const delivery = (await prepare(await loadSnapshot()))!;
  const name = "Review & Guide";
  const source = delivery.skills[0]!;
  const materialized = await materialize({
    ...delivery,
    skills: [
      { ...source, name, displayName: "first", sourcePath: "/first/SKILL.md" },
      { ...source, name, displayName: "second", sourcePath: "/second&source/SKILL.md" },
      { ...source, name: name.toLowerCase(), sourcePath: "/first/SKILL.md" },
      { ...source, name: "zz-flat", sourcePath: "/first/agents/agent.md" },
      { ...source, name: "legacy", sourcePath: "/legacy/agents/skills.md" },
    ],
  });
  const skills = materialized.snapshot.resolvedSkills!;
  const flat = skills.find((skill) => skill.name === "zz-flat")!;
  const first = skills.find((skill) => skill.displayName === "first")!;
  expect(materialized.rewriteReferences("/first/agents/agent.md")).toBe(flat.filePath);
  expect(materialized.rewriteReferences("/first/agents/agent.md.bak")).toBe(
    `${first.baseDir}${path.sep}agents/agent.md.bak`,
  );
  expect(materialized.rewriteReferences('Read "/first/agents/agent.md" now.')).toBe(
    'Read "' + flat.filePath + '" now.',
  );
  const legacy = skills.find((skill) => skill.name === "legacy")!;
  expect(materialized.rewriteReferences("/legacy/agents/")).toBe(`${legacy.baseDir}${path.sep}`);
  expect(materialized.rewriteReferences("/legacy/agents/skills.md")).toBe(legacy.filePath);
  expect(await read(legacy.filePath)).toBe(instructions);
  const legacyAnchor = materialized.rewriteReferences("/legacy/agents/skills.md#usage");
  expect(legacyAnchor).toBe(`${legacy.filePath}#usage`);
  expect(await read(legacyAnchor.slice(0, -"#usage".length))).toBe(instructions);
  expect(await read(materialized.rewriteReferences("/legacy/agents/reference.md"))).toBe(companion);
  expect((await fs.readdir(legacy.baseDir)).toSorted()).toEqual(["SKILL.md", "reference.md"]);
  const flatAnchor = materialized.rewriteReferences("/first/agents/agent.md#usage");
  expect(flatAnchor).toBe(`${flat.filePath}#usage`);
  expect(await read(flatAnchor.slice(0, -"#usage".length))).toBe(instructions);
  const second = skills.find((skill) => skill.displayName === "second")!;
  expect
    .soft(materialized.rewriteReferences("Read /first/agents/agent.md."))
    .toBe("Read " + flat.filePath + ".");
  expect
    .soft(materialized.rewriteReferences("Read /second&source/SKILL.md. Next step."))
    .toBe("Read " + second.filePath + ". Next step.");
  const workspaceUri = `workspace-skill://workspace/${encodeURIComponent(name.trim())}/SKILL.md`;
  const prompt = formatSkillsCompactForPrompt([
    { ...second, filePath: "~/shared/SKILL.md" },
    { ...second, filePath: workspaceUri },
    { ...second, filePath: "/second&source/SKILL.md" },
    { ...second, name: name.toLowerCase(), filePath: "/external/SKILL.md" },
  ]);
  expect(materialized.rewriteReferences(prompt)).toBe(
    prompt.replace(
      "<location>/second&amp;source/SKILL.md</location>",
      `<location>${escapeSkillXml(second.filePath)}</location>`,
    ),
  );
});

it("rewrites catalog locations in a full system prompt that names the catalog tag inline", async () => {
  const directory = await writeSkill("guide");
  await fs.writeFile(path.join(directory, "check.sh"), "echo ready");
  const snapshot = await loadSnapshot();
  const materialized = await materialize((await prepare(snapshot))!);
  const source = snapshot.resolvedSkills![0]!;
  const target = materialized.snapshot.resolvedSkills[0]!;
  const catalog = formatSkillsCompactForPrompt([
    { ...source, filePath: "~/gateway/skills/guide/SKILL.md" },
  ]);
  const prompt = [
    "## Skills",
    "Scan `<available_skills>` for a matching workflow.",
    "The entries follow as <available_skills>",
    catalog,
  ].join("\n");
  const moved = materialized.rewriteReferences(prompt);
  expect(moved).toContain(`<location>${escapeSkillXml(target.filePath)}</location>`);
  expect(moved).not.toContain("~/gateway/");
  const rawCatalog = formatSkillsCompactForPrompt([source]);
  const hostLocation = /<location>(.*)<\/location>/.exec(rawCatalog)?.[1];
  expect(hostLocation).not.toBe(escapeSkillXml(target.filePath));
  const warn = vi.fn();
  const previousConsole = loggingState.rawConsole;
  setLoggerOverride({ level: "silent", consoleLevel: "warn" });
  loggingState.rawConsole = { log: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
  try {
    expect(materialized.rewriteReferences(`${rawCatalog}\n${rawCatalog}`)).not.toContain(
      `<location>${hostLocation}</location>`,
    );
    expect(warn).toHaveBeenCalledOnce();
    const warning = warn.mock.calls.flat().map(String).join("\n");
    expect(warning).toContain("more than one <available_skills> block");
    expect(warning).not.toContain(String(hostLocation));
    warn.mockClear();
    const userLine = `    <location>${path.join(path.dirname(source.filePath), "check.sh")}</location>`;
    for (const text of [userLine, `${prompt}\n${userLine}`]) {
      expect(materialized.rewriteReferences(text)).toContain(
        `    <location>${path.join(target.baseDir, "check.sh")}</location>`,
      );
    }
    expect(warn).not.toHaveBeenCalled();
  } finally {
    loggingState.rawConsole = previousConsole;
    setLoggerOverride(null);
    resetLogger();
  }
});

it("never replaces or cleans a live session's skill inputs and isolates other sessions", async () => {
  privateInputs("skill-locked-inputs-");
  await writeSkill("guide");
  const delivery = (await prepare(await loadSnapshot()))!;
  const scope = { sessionId: "active-session", workspaceDir: workspace };
  const first = await materialize(delivery, scope);
  await expect(materialize(delivery, scope)).rejects.toMatchObject({ code: "file_lock_timeout" });
  const other = await materialize(delivery, { ...scope, sessionId: "other-session" });
  expect(other.directory).not.toBe(first.directory);
  await other.cleanup();
  expect(await read(first.snapshot.resolvedSkills![0]!.filePath)).toBe(markdown);
});

it("preserves the exact frozen abort error after partial materialization and failed cleanup", async () => {
  const directory = await writeSkill("partial");
  await fs.writeFile(path.join(directory, "reference.md"), "supporting resource");
  const delivery = await prepare(await loadSnapshot());
  let artifactRoot: string | undefined;
  let retainedFile: string | undefined;
  const originalWriteFile = fs.writeFile;
  const writeFile = vi.spyOn(fs, "writeFile").mockImplementation(async (target, data, options) => {
    await originalWriteFile(target, data, options);
    if (typeof target === "string" && path.basename(target) === "SKILL.md") {
      retainedFile = target;
      artifactRoot = path.dirname(path.dirname(target));
    }
  });
  const primary = new Error("Prepared turn closed");
  primary.name = "AbortError";
  Object.freeze(primary);
  const secret = "synthetic-cleanup-secret";
  const deletionError = new Error(`EACCES: token=${secret} ${"🦞".repeat(2_000)}`);
  const originalRm = fs.rm;
  const rm = vi.spyOn(fs, "rm").mockImplementation((target, options) => {
    if (target === artifactRoot) {
      return Promise.reject(deletionError);
    }
    return originalRm(target, options);
  });
  const warn = vi.fn();
  const previousConsole = loggingState.rawConsole;
  setLoggerOverride({ level: "silent", consoleLevel: "warn" });
  loggingState.rawConsole = { log: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
  try {
    const result = await materializeSkillResources(delivery!, () => {
      if (retainedFile) {
        throw primary;
      }
    }).catch((error: unknown) => error);
    expect.soft(result).toBe(primary);
    expect(retainedFile).toBeDefined();
    expect(await read(retainedFile!)).toBe(markdown);
    expect(existsSync(path.join(path.dirname(retainedFile!), "reference.md"))).toBe(false);
    const warning = warn.mock.calls.flat().map(String).join("\n");
    expect.soft(warning).toContain("Materialized skill cleanup failed");
    expect.soft(warning).toContain(path.basename(path.dirname(path.dirname(retainedFile!))));
    expect.soft(warning).toContain("EACCES");
    expect.soft(warning).not.toContain(secret);
    expect.soft(warning).not.toContain(markdown);
    expect.soft(warning.length).toBeLessThanOrEqual(1_200);
    expect.soft(Buffer.from(warning, "utf8").toString("utf8")).toBe(warning);
  } finally {
    writeFile.mockRestore();
    rm.mockRestore();
    loggingState.rawConsole = previousConsole;
    setLoggerOverride(null);
    resetLogger();
    if (artifactRoot) {
      await fs.rm(artifactRoot, { recursive: true, force: true });
    }
  }
});

it.each([false, true])(
  "keeps concurrent turn cancellation isolated (rehydrated: %s)",
  async (rehydrated) => {
    await writeSkill("independent");
    const snapshot = {
      ...(await loadSnapshot()),
      ...(rehydrated ? { version: 1 } : {}),
    };
    let closed = false;
    const cancelled = prepareDelivery(snapshot, () => {
      if (closed) {
        throw new Error("Turn closed");
      }
    });
    const active = prepare(rehydrated ? structuredClone(snapshot) : snapshot);
    closed = true;
    expect(await Promise.allSettled([cancelled, active])).toMatchObject([
      { status: "rejected", reason: new Error("Turn closed") },
      { status: "fulfilled", value: { skills: [{ name: "independent" }] } },
    ]);
    expect(await prepare(snapshot)).toEqual(await active);
  },
);

it.runIf(process.platform !== "win32")(
  "omits a discovered skill whose root becomes a broken symlink between turns",
  async () => {
    const healthyDir = await writeSkill("healthy");
    const staleDir = await writeSkill("stale");
    const snapshot = await loadSnapshot();
    expect((await prepare(snapshot))?.skills).toHaveLength(2);

    await fs.rm(staleDir, { recursive: true });
    await fs.symlink(path.join(workspace, "missing-stale-target"), staleDir, "dir");

    await expect(prepare(snapshot)).resolves.toMatchObject({ skills: [{ name: "healthy" }] });
    await fs.rm(healthyDir, { recursive: true });
    await fs.symlink(path.join(workspace, "missing-healthy-target"), healthyDir, "dir");
    await expect(prepare(snapshot)).resolves.toEqual({ version: 1, skills: [] });
    await expect(prepare(snapshot, [selected("stale", staleDir)])).rejects.toMatchObject(
      invalidBundle(/skill="stale".*root=.*stale.*ENOENT/s),
    );
  },
);

it("names an unbound explicit skill and root", async () => {
  await writeSkill("visible");
  const missingPath = path.join(workspace, "skills", "missing", "SKILL.md");

  await expect(
    prepare(await loadSnapshot(), [{ name: "missing", path: missingPath }]),
  ).rejects.toMatchObject(invalidBundle(/skill="missing".*root=.*missing.*prepared catalog/s));
});

it("materializes directory-name skills and contained aliases with exact bytes and permissions", async () => {
  const directory = await writeSkill("directory-name");
  const instructions = "# Review instructions\nPreserve the user's changes.\n";
  const script = "#!/bin/sh\nprintf ready\n";
  await fs.writeFile(path.join(directory, "AGENTS.md"), instructions);
  await fs.mkdir(path.join(directory, "scripts"));
  await fs.writeFile(path.join(directory, "scripts/check.sh"), script, { mode: 0o700 });
  const instructionFiles = ["AGENTS.md"];
  const scriptFiles = ["scripts/check.sh"];
  if (process.platform !== "win32") {
    await fs.symlink("AGENTS.md", path.join(directory, "CLAUDE.md"));
    await fs.symlink("scripts/check.sh", path.join(directory, "check.sh"));
    instructionFiles.push("CLAUDE.md");
    scriptFiles.push("check.sh");
  }
  const snapshot = await loadSnapshot();
  const delivery = await prepare(snapshot);
  const materialized = await materialize(delivery!);
  const skill = materialized.snapshot.resolvedSkills![0]!;
  expect(skill).toMatchObject({ name: "directory-name", description: "Workspace procedure" });
  expect(await read(skill.filePath)).toBe(markdown);
  if (process.platform !== "win32") {
    expect((await fs.stat(materialized.directory)).mode & 0o777).toBe(0o700);
    expect((await fs.stat(skill.filePath)).mode & 0o777).toBe(0o400);
  }
  for (const name of instructionFiles) {
    await expectFile(skill.baseDir, name, instructions);
  }
  for (const name of scriptFiles) {
    await expectFile(skill.baseDir, name, script, 0o500);
  }
});

it
  .runIf(process.platform !== "win32")
  .each(["outside", "broken", "cycle", "directory", "hardlink", "excluded"] as const)(
  "rejects %s skill aliases with selected skill diagnostics",
  async (kind) => {
    const directory = await writeSkill("linked");
    const alias = path.join(directory, "linked-support");
    const target = {
      outside: path.join(workspace, "outside.txt"),
      broken: "missing",
      cycle: "linked-support",
      directory: "support",
      hardlink: "support.txt",
      excluded: ".git/config",
    }[kind];
    if (kind === "directory") {
      await fs.mkdir(path.join(directory, target));
    } else if (["outside", "hardlink", "excluded"].includes(kind)) {
      const file = path.resolve(directory, target);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, "support");
    }
    await (kind === "hardlink"
      ? fs.link(path.join(directory, target), alias)
      : fs.symlink(target, alias));
    await expect(prepare(await loadSnapshot())).rejects.toMatchObject(
      invalidBundle(/skill="linked".*root=.*linked/s),
    );
  },
);

it.runIf(process.platform !== "win32").each([
  ["bundled", "openclaw-bundled"],
  ["custodian", "openclaw-custodian"],
  ["bundled-plugin", "openclaw-extra"],
  ["nix-plugin", "openclaw-extra"],
] as const)(
  "delivers hardlinked %s skill resources with exact bytes and permissions",
  async (kind, source) => {
    const packageDir = await fs.realpath(temps.make("skill-package-"));
    const directory = path.join(packageDir, "skills", "shipped");
    await fs.mkdir(path.join(directory, "scripts"), { recursive: true });
    const script = "#!/bin/sh\nprintf ready\\n\n";
    await fs.writeFile(path.join(packageDir, "instructions.md"), markdown);
    await fs.writeFile(path.join(packageDir, "check.sh"), script, { mode: 0o700 });
    await fs.link(path.join(packageDir, "instructions.md"), path.join(directory, "SKILL.md"));
    await fs.link(path.join(packageDir, "check.sh"), path.join(directory, "scripts/check.sh"));
    let baseDir = directory;
    if (kind === "nix-plugin") {
      vi.stubEnv("OPENCLAW_NIX_MODE", "1");
      releases.push(() => {
        vi.unstubAllEnvs();
      });
      const originalRealpath = pluginFiles.pluginCacheRealpathSync;
      vi.spyOn(pluginFiles, "pluginCacheRealpathSync").mockImplementation((file) => {
        const realPath = originalRealpath(file);
        if (!realPath || (realPath !== packageDir && !realPath.startsWith(packageDir + path.sep))) {
          return realPath;
        }
        return "/nix/store/skill-package" + realPath.slice(packageDir.length);
      });
    }
    if (kind === "bundled-plugin") {
      vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", packageDir);
    }
    if (kind === "bundled-plugin" || kind === "nix-plugin") {
      baseDir = path.join(workspace, "plugin-skills", "shipped");
      await fs.mkdir(path.dirname(baseDir), { recursive: true });
      await fs.symlink(directory, baseDir);
    }
    const entries = loadSkillRootRecords({
      dir: baseDir,
      source,
      ...(kind === "bundled-plugin" ? { rejectHardlinks: false } : {}),
    });
    expect(entries).toHaveLength(1);
    const snapshot = await buildSkillSnapshot(workspace, { entries });
    const delivery = await prepare(snapshot);
    const worker = await materialize(delivery!);
    const skill = worker.snapshot.resolvedSkills[0]!;
    await expectFile(skill.baseDir, "SKILL.md", markdown, 0o400);
    await expectFile(skill.baseDir, "scripts/check.sh", script, 0o500);
    expect((await fs.stat(skill.filePath)).nlink).toBe(1);
    const flatEntries = loadSkillRootRecords({
      dir: path.join(baseDir, "SKILL.md"),
      source,
      markdown: true,
      ...(kind === "bundled-plugin" ? { rejectHardlinks: false } : {}),
    });
    const flatDelivery = await prepare(
      await buildSkillSnapshot(workspace, { entries: flatEntries }),
    );
    expect(flatDelivery?.skills).toHaveLength(1);
    expect(flatDelivery!.skills[0]!.files.map((file) => file.path)).toEqual(["SKILL.md"]);
    const flatWorker = await materialize(flatDelivery!);
    await expectFile(flatWorker.snapshot.resolvedSkills[0]!.baseDir, "SKILL.md", markdown, 0o400);
    if (kind === "bundled-plugin" || kind === "nix-plugin") {
      const hiddenMarkdown = markdown.replace(
        "---\n",
        "---\nuser-invocable: true\ndisable-model-invocation: true\n",
      );
      const hiddenSource = path.join(packageDir, "manual-instructions.md");
      const hiddenFile = path.join(baseDir, "manual-review.md");
      await fs.writeFile(hiddenSource, hiddenMarkdown);
      await fs.link(hiddenSource, hiddenFile);
      const hiddenEntries = loadSkillRootRecords({
        dir: hiddenFile,
        source,
        markdown: true,
        ...(kind === "bundled-plugin" ? { rejectHardlinks: false } : {}),
      });
      expect(hiddenEntries).toHaveLength(1);
      const hiddenSnapshot = await buildSkillSnapshot(workspace, { entries: hiddenEntries });
      expect(hiddenSnapshot.resolvedSkills).toEqual([]);
      expect(hiddenSnapshot.discoverySkills).toEqual([]);
      const commands = buildWorkspaceSkillCommandSpecs(workspace, { entries: hiddenEntries });
      expect(commands.map((command) => [command.name, command.skillName])).toEqual([
        ["manual_review", "manual-review"],
      ]);
      const selections = skillCommandsToExplicitSelections(commands);
      expect(selections).toEqual([{ name: "manual_review", path: await fs.realpath(hiddenFile) }]);
      const beforeSnapshot = structuredClone(hiddenSnapshot);
      const beforeSelections = structuredClone(selections);
      const explicit = await prepare(hiddenSnapshot, selections);
      expect(explicit?.skills.map((entry) => entry.name)).toEqual(["manual-review"]);
      expect(explicit?.skills[0]?.files.map((file) => file.path)).toEqual(["SKILL.md"]);
      const explicitWorker = await materialize(explicit!);
      const delivered = explicitWorker.snapshot.resolvedSkills[0]!;
      await expectFile(delivered.baseDir, "SKILL.md", hiddenMarkdown, 0o400);
      expect((await fs.stat(delivered.filePath)).nlink).toBe(1);
      await expect(read(path.join(delivered.baseDir, "scripts/check.sh"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(hiddenSnapshot).toEqual(beforeSnapshot);
      expect(selections).toEqual(beforeSelections);
      expect(await read(hiddenFile)).toBe(hiddenMarkdown);
      expect((await fs.stat(hiddenFile)).nlink).toBe(2);
    }
  },
);

it.runIf(process.platform !== "win32").each(["root", "file"] as const)(
  "rejects a bundled-plugin %s symlink escaping its trusted tree",
  async (kind) => {
    const directory = await writeSkill("linked");
    const packageDir = temps.make("skill-package-");
    vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", packageDir);
    const entries = loadWorkspaceSkills(workspace, { workspaceOnly: true });
    const skill = entries[0]!.skill;
    skill.source = "openclaw-extra";
    if (kind === "root") {
      const alias = path.join(packageDir, "linked");
      await fs.symlink(directory, alias);
      skill.baseDir = alias;
      skill.filePath = path.join(alias, "SKILL.md");
      await fs.link(skill.filePath, path.join(workspace, "cached.md"));
    } else {
      vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", directory);
      await fs.writeFile(path.join(workspace, "outside.txt"), "outside");
      await fs.symlink(path.join(workspace, "outside.txt"), path.join(directory, "alias.txt"));
    }
    await expect(prepare(await buildSkillSnapshot(workspace, { entries }))).rejects.toMatchObject(
      invalidBundle(kind === "root" ? /skill="linked".*hardlink/s : /skill="linked".*alias.txt/s),
    );
  },
);

it.runIf(process.platform !== "win32")(
  "rejects a file moved into an excluded tree while its alias is opening",
  async () => {
    const directory = await writeSkill("linked");
    const target = path.join(directory, "support.txt");
    const excluded = path.join(directory, ".git", "support.txt");
    await fs.mkdir(path.dirname(excluded));
    await fs.writeFile(target, "supporting instructions");
    await fs.symlink("support.txt", path.join(directory, "alias.txt"));
    const snapshot = await loadSnapshot();
    const originalOpen = fs.open;
    let moved = false;
    vi.spyOn(fs, "open").mockImplementation(async (file, flags, mode) => {
      const handle = await originalOpen(file, flags, mode);
      if (file === target && !moved) {
        moved = true;
        await fs.rename(target, excluded);
        await fs.symlink(".git/support.txt", target);
      }
      return handle;
    });
    await expect(prepare(snapshot)).rejects.toMatchObject(
      invalidBundle("link target is not an included regular file"),
    );
    expect(moved).toBe(true);
  },
);

it("excludes Git and dependency trees before spending the traversal budget", async () => {
  const directory = await writeSkill("guide");
  await fs.mkdir(path.join(directory, ".git"));
  await Promise.all(
    Array.from({ length: 513 }, (_, index) =>
      fs.writeFile(path.join(directory, ".git", String(index)), ""),
    ),
  );
  await fs.mkdir(path.join(directory, "node_modules", "dependency"), { recursive: true });
  await fs.writeFile(path.join(directory, "node_modules", "dependency", "index.js"), "excluded");
  const delivery = await prepare(await loadSnapshot());
  expect(delivery?.skills[0]?.files.map((file) => file.path)).toEqual(["SKILL.md"]);
});

it.each([
  ["directory", "gateway", "SKILL.md", "manual-review", "manual_review"],
  ["flat", "gateway", "manual-review.md", "manual-review", "manual_review"],
  ["flat", "workspace", "manual-review.md", "manual-review", "manual_review"],
  ["flat", "workspace", "SKILL.md", "SKILL", "skill"],
] as const)(
  "delivers only selected resources from a large discovery catalog and admits explicit hidden skills without changing the snapshot (%s, %s, %s)",
  async (layout, fileHost, fileName, canonicalName, commandAlias) => {
    await writeSkill("visible");
    const hiddenMarkdown = markdown.replace(
      "---\n",
      "---\nuser-invocable: true\ndisable-model-invocation: true\n",
    );
    const hiddenRoot = path.join(workspace, "hidden-real");
    const hiddenAlias = path.join(workspace, "hidden-alias");
    await fs.mkdir(hiddenRoot);
    await fs.symlink(hiddenRoot, hiddenAlias, process.platform === "win32" ? "junction" : "dir");
    const hiddenFile =
      layout === "directory"
        ? path.join(hiddenAlias, "manual-review", "SKILL.md")
        : path.join(hiddenAlias, fileName);
    await fs.mkdir(path.dirname(hiddenFile), { recursive: true });
    await fs.writeFile(hiddenFile, hiddenMarkdown);
    const companion = path.join(path.dirname(hiddenFile), "reference.txt");
    await fs.writeFile(companion, "Hidden companion");
    const omittedDir = await writeSkill("z-omitted");
    const entries = loadWorkspaceSkills(workspace, { workspaceOnly: true })
      .concat(
        loadSkillRootRecords({
          dir: layout === "directory" ? path.dirname(hiddenFile) : hiddenFile,
          source: "openclaw-extra",
          ...(layout === "flat" ? { markdown: true as const } : {}),
        }),
      )
      .map((entry) =>
        fileHost === "workspace"
          ? Object.assign({}, entry, {
              skill: recordSkillFileHost(Object.assign({}, entry.skill), "workspace"),
            })
          : entry,
      );
    const snapshot = await buildSkillSnapshot(workspace, {
      entries,
      config: { skills: { limits: { maxSkillsInPrompt: 1 } } },
    });
    expect(snapshot.resolvedSkills?.some((skill) => skill.name === canonicalName)).toBe(false);
    expect(snapshot.discoverySkills?.some((skill) => skill.name === canonicalName)).toBe(false);
    expect(snapshot.skills.find((skill) => skill.name === canonicalName)?.source?.filePath).toBe(
      hiddenFile,
    );
    const commands = buildWorkspaceSkillCommandSpecs(workspace, { entries });
    const manualCommand = commands.find((command) => command.skillName === canonicalName);
    assert(manualCommand);
    expect(manualCommand.name).toBe(commandAlias);
    const selections = skillCommandsToExplicitSelections([manualCommand]);
    const canonicalFile = await fs.realpath(hiddenFile);
    expect(canonicalFile).not.toBe(hiddenFile);
    expect(selections).toEqual([
      { name: commandAlias, path: fileHost === "workspace" ? hiddenFile : canonicalFile },
    ]);
    const resolveOwnedSkill = vi.fn(resolveExplicitSkillResource);
    if (fileHost === "workspace") {
      const unexpected = async () => {
        throw new Error("Unexpected workspace discovery or generic bridge access");
      };
      releases.push(
        registerAgentWorkspaceAccess(workspace, {
          bridge: { readFile: unexpected, writeFile: unexpected, stat: unexpected },
          loadSkills: unexpected,
          skillResources: {
            readInstructions: (file, options) =>
              fs.readFile(file, { encoding: "utf8", signal: options.signal }),
            resolveExplicitSkill: resolveOwnedSkill,
            readSkillFiles: readSkillResourceFiles,
          },
        }),
      );
    }
    const beforeSelections = structuredClone(selections);
    const omitted = snapshot.discoverySkills!.find((skill) => skill.name === "z-omitted")!;
    snapshot.discoverySkills!.push(
      ...Array.from({ length: 300 }, (_, index) => ({ ...omitted, name: `extra-${index}` })),
    );
    await fs.rm(omittedDir, { recursive: true });
    const beforeSnapshot = structuredClone(snapshot);
    const ordinary = await prepare(snapshot, [], workspace);
    expect(ordinary?.skills.map((skill) => skill.name)).toEqual(["visible"]);
    const explicit = await prepare(snapshot, selections, workspace);
    assert(explicit);
    if (fileHost === "workspace") {
      expect(resolveOwnedSkill).toHaveBeenCalledWith(
        expect.objectContaining({ name: canonicalName, path: hiddenFile }),
      );
    }
    expect(explicit.skills.map((skill) => skill.name)).toEqual(["visible", canonicalName]);
    expect(explicit.skills[1]?.modelVisible).toBe(true);
    expect(explicit.skills[1]?.files.map((file) => file.path)).toEqual(
      layout === "directory" ? ["SKILL.md", "reference.txt"] : ["SKILL.md"],
    );
    const explicitWorker = await materialize(explicit);
    const hidden = explicitWorker.snapshot.resolvedSkills.find(
      (skill) => skill.name === canonicalName,
    );
    assert(hidden);
    expect(path.basename(hidden.filePath)).toBe("SKILL.md");
    expect(await read(hidden.filePath)).toBe(hiddenMarkdown);
    if (layout === "directory") {
      expect(await read(path.join(hidden.baseDir, "reference.txt"))).toBe("Hidden companion");
      const legacySnapshot = structuredClone(snapshot);
      const legacyEntry = legacySnapshot.skills.find((skill) => skill.name === canonicalName);
      assert(legacyEntry);
      delete legacyEntry.source;
      const legacyBefore = structuredClone(legacySnapshot);
      const legacyDelivery = await prepare(legacySnapshot, selections, workspace);
      expect(legacyDelivery?.skills.map((skill) => skill.name)).toEqual(["visible", canonicalName]);
      const legacyDirectory = prepareSkillBundle(
        legacyDelivery!.skills.find((skill) => skill.name === canonicalName)!.files,
      );
      expect(
        legacyDirectory.files.find((file) => file.path === "reference.txt")?.bytes.toString("utf8"),
      ).toBe("Hidden companion");
      expect(legacySnapshot).toEqual(legacyBefore);
      const alternateRoot = path.join(workspace, "alternate-manual");
      const alternateFile = path.join(alternateRoot, "review.md");
      const alternateMarkdown =
        `---\nname: ${canonicalName}\ndescription: Alternate manual\n` +
        "user-invocable: true\ndisable-model-invocation: true\n---\n" +
        "Alternate instructions.\n";
      await fs.mkdir(alternateRoot);
      await fs.writeFile(alternateFile, alternateMarkdown);
      await fs.writeFile(
        path.join(alternateRoot, "reference.txt"),
        "Unselected alternate companion",
      );
      const alternateEntries = loadSkillRootRecords({
        dir: alternateFile,
        source: "openclaw-extra",
        markdown: true,
      });
      const alternateCommands = buildWorkspaceSkillCommandSpecs(workspace, {
        entries: alternateEntries,
      });
      expect(alternateCommands.map((command) => command.skillName)).toEqual([canonicalName]);
      const alternateSelections = skillCommandsToExplicitSelections(alternateCommands);
      expect(alternateSelections).toEqual([{ name: commandAlias, path: alternateFile }]);
      const alternateBefore = structuredClone(alternateSelections);
      const rootRead = vi.spyOn(fs, "realpath");
      try {
        await expect(prepare(snapshot, alternateSelections, workspace)).rejects.toThrow(
          "Explicit skill no longer matches the prepared catalog",
        );
        expect(rootRead).not.toHaveBeenCalledWith(alternateRoot);
      } finally {
        rootRead.mockRestore();
      }
      const alternateSnapshot = await buildSkillSnapshot(workspace, { entries: alternateEntries });
      const alternateDelivery = await prepare(alternateSnapshot, alternateSelections, workspace);
      expect(alternateDelivery?.skills[0]?.files.map((file) => file.path)).toEqual(["SKILL.md"]);
      const alternateWorker = await materialize(alternateDelivery!);
      const alternate = alternateWorker.snapshot.resolvedSkills[0]!;
      expect(await read(alternate.filePath)).toBe(alternateMarkdown);
      await expect(read(path.join(alternate.baseDir, "reference.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      const legacyAlternateDelivery = await prepare(legacySnapshot, alternateSelections, workspace);
      const legacyAlternateResource = legacyAlternateDelivery!.skills.find(
        (skill) => skill.name === canonicalName,
      )!;
      expect(legacyAlternateResource.files.map((file) => file.path)).toEqual(["SKILL.md"]);
      const legacyAlternateWorker = await materialize(legacyAlternateDelivery!);
      const legacyAlternate = legacyAlternateWorker.snapshot.resolvedSkills.find(
        (skill) => skill.name === canonicalName,
      )!;
      expect(await read(legacyAlternate.filePath)).toBe(alternateMarkdown);
      expect(await fs.readdir(legacyAlternate.baseDir)).toEqual(["SKILL.md"]);
      await expect(read(path.join(legacyAlternate.baseDir, "reference.txt"))).rejects.toMatchObject(
        {
          code: "ENOENT",
        },
      );
      expect(legacySnapshot).toEqual(legacyBefore);
      expect(alternateSelections).toEqual(alternateBefore);
    } else {
      await expect(read(path.join(hidden.baseDir, "reference.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      const hiddenParents = new Set([path.dirname(hiddenFile), path.dirname(canonicalFile)]);
      expect(
        prepareSkillReadResources(snapshot, [])?.hostRoots.some((root) =>
          hiddenParents.has(root.directoryPath),
        ),
      ).toBe(false);
    }
    expect(snapshot).toEqual(beforeSnapshot);
    expect(selections).toEqual(beforeSelections);
    expect(await read(hiddenFile)).toBe(hiddenMarkdown);
    expect(await read(companion)).toBe("Hidden companion");
    expect(await prepare(snapshot, [], workspace)).toEqual(ordinary);
    const worker = await materialize(ordinary!);
    expect(worker.snapshot.discoverySkills?.map((skill) => skill.name)).toEqual(["visible"]);
    const delivered = worker.snapshot.discoverySkills![0]!;
    expect(delivered.filePath).not.toBe(snapshot.resolvedSkills![0]!.filePath);
    expect(await read(delivered.filePath)).toBe(markdown);
    if (layout === "flat" && fileHost === "gateway") {
      const namedContent = hiddenMarkdown.replace("---\n", "---\nname: security-review\n");
      await fs.writeFile(hiddenFile, namedContent);
      const namedEntries = loadSkillRootRecords({
        dir: hiddenFile,
        source: "openclaw-extra",
        markdown: true,
      });
      const namedSnapshot = await buildSkillSnapshot(workspace, { entries: namedEntries });
      expect(namedSnapshot.discoverySkills?.some((skill) => skill.name === "security-review")).toBe(
        false,
      );
      const namedSelections = skillCommandsToExplicitSelections(
        buildWorkspaceSkillCommandSpecs(workspace, { entries: namedEntries }),
      );
      const beforeNamed = structuredClone(namedSnapshot);
      const namedDelivery = await prepare(namedSnapshot, namedSelections, workspace);
      expect(
        prepareSkillBundle(namedDelivery!.skills[0]!.files).files[0]!.bytes.toString("utf8"),
      ).toBe(namedContent);
      await fs.writeFile(hiddenFile, hiddenMarkdown);
      await expect(prepare(namedSnapshot, namedSelections, workspace)).rejects.toThrow(
        "Explicit skill no longer matches the prepared catalog",
      );
      expect(namedSnapshot).toEqual(beforeNamed);
    }
    await fs.writeFile(hiddenFile, hiddenMarkdown.replace("---\n", "---\nname: changed-name\n"));
    try {
      await expect(prepare(snapshot, selections, workspace)).rejects.toThrow(
        "Explicit skill no longer matches the prepared catalog",
      );
    } finally {
      await fs.writeFile(hiddenFile, hiddenMarkdown);
    }
    expect(snapshot).toEqual(beforeSnapshot);
    expect(selections).toEqual(beforeSelections);
  },
);
