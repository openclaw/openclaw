import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resetLogger, setLoggerOverride } from "../../logging/logger.js";
import { loggingState } from "../../logging/state.js";
import { installSkillFromSource } from "../lifecycle/source-install.js";
import { resolveWorkshopSkillsDir } from "../test-support/workshop-config.test-support.js";
import {
  writeSkillFixture,
  useLoadingFixture,
  captureWarningLogger,
} from "./loading.test-support.js";
import { discoverSkillCandidates, resolveSkillDiscoveryLimits } from "./skill-root-discovery.js";
import { loadSkillRootRecords, loadWorkspaceSkillSourceEntries } from "./skill-root-loader.js";
import { loadWorkspaceSkills } from "./workspace-skill-loader.js";

vi.mock("./plugin-skills.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./plugin-skills.js")>()),
  resolvePluginSkillRoots: () => [],
  resolvePluginAgentSkillsDirs: () => [{ dirName: "workshop-skills", pluginId: "skill-workshop" }],
}));

const skill = (dir: string, name = path.basename(dir), description = name, body?: string) =>
  writeSkillFixture(dir, name, description, { body });
async function link(target: string, destination: string, type: "dir" | "file" = "dir") {
  await fs.mkdir(path.dirname(destination), { recursive: true });
  await fs.symlink(target, destination, type);
  return destination;
}

const fixture = useLoadingFixture("openclaw-skills-skill-path-containment-", true);
let caseIndex = 0;

const newDir = () => fixture.createDir();

function warningLine(warn: ReturnType<typeof vi.fn>): string {
  const [line] = warn.mock.calls[0] ?? [];
  return String(line);
}

function expectWarning(warn: ReturnType<typeof vi.fn>, ...fragments: string[]) {
  for (const fragment of fragments) {
    expect(warningLine(warn)).toContain(fragment);
  }
}

function load(workspace: string, opts?: Parameters<typeof loadWorkspaceSkills>[1]) {
  return loadWorkspaceSkills(workspace, {
    managedSkillsDir: path.join(workspace, ".managed"),
    bundledSkillsDir: "",
    pluginSkillsDir: path.join(workspace, ".plugin-skills"),
    ...opts,
  });
}

afterEach(() => {
  setLoggerOverride(null);
  loggingState.rawConsole = null;
  resetLogger();
});

it("loads skills when the workspace path has different casing on disk", async ({ skip }) => {
  const workspace = await fixture.createDir("CaseWorkspace");
  const configuredWorkspace = path.join(
    path.dirname(workspace),
    path.basename(workspace).toLowerCase(),
  );
  if (!existsSync(configuredWorkspace)) {
    skip("Requires a case-insensitive filesystem");
  }
  await skill(path.join(workspace, "skills", "case-skill"), "case-skill");
  const warn = captureWarningLogger();

  const entries = load(configuredWorkspace);

  expect(warn).not.toHaveBeenCalled();
  expect(entries.map((entry) => entry.skill.name)).toEqual(["case-skill"]);
});

it("rejects hardlinked workspace skills while preserving ordinary files", async () => {
  const workspace = await newDir();
  const skillRoot = path.join(workspace, "skills");
  const rejected = "workspace-hardlinked-skill";
  const accepted = "workspace-ordinary-skill";
  const sourceDir = await newDir();
  await skill(sourceDir, rejected);
  await fs.mkdir(path.join(skillRoot, rejected), { recursive: true });
  await fs.link(path.join(sourceDir, "SKILL.md"), path.join(skillRoot, rejected, "SKILL.md"));
  await skill(path.join(skillRoot, accepted));
  const warn = captureWarningLogger();

  const entries = load(workspace);

  expect(entries.map(({ skill: { name, source } }) => ({ name, source }))).toEqual([
    { name: accepted, source: "openclaw-workspace" },
  ]);
  expectWarning(warn, "Skipping invalid skill:", rejected);
  expect(warningLine(warn)).toMatch(/hardlink/iu);
});

function discoveredNames(
  workspace: string,
  extraDirs: string[] = [],
  limits: NonNullable<import("../../config/types.openclaw.js").OpenClawConfig["skills"]> = {},
) {
  return load(workspace, {
    config: { skills: { load: { extraDirs }, ...limits } },
  }).map((entry) => entry.skill.name);
}

describe("discoverSkillCandidates", () => {
  it("rejects an undiscoverable replacement without removing the installed skill", async () => {
    const workspace = await newDir();
    const sourceDir = await newDir();
    await skill(sourceDir, "installed-skill", "Keep the discoverable installation");
    const install = (force = false) =>
      installSkillFromSource({
        workspaceDir: workspace,
        spec: sourceDir,
        slug: "installed-skill",
        force,
      });
    expect(await install()).toMatchObject({ slug: "installed-skill" });
    await fs.writeFile(path.join(sourceDir, "SKILL.md"), "---\nname: installed-skill\n---\n");

    await expect(install(true)).rejects.toThrow("description is required");
    expect(load(workspace).map((entry) => entry.skill.description)).toEqual([
      "Keep the discoverable installation",
    ]);
  });

  it("loads earlier grouped skills before later direct siblings hit the source cap", async () => {
    const workspace = await newDir();
    await skill(path.join(workspace, "skills", "00-group", "grouped"), "grouped-skill");
    await skill(path.join(workspace, "skills", "01-direct"), "direct-skill");
    expect(
      discoveredNames(workspace, [], {
        limits: { maxCandidatesPerRoot: 10, maxSkillsLoadedPerSource: 1 },
      }),
    ).toEqual(["grouped-skill"]);
  });

  it("keeps later grouped siblings discoverable when an earlier group is noisy", async () => {
    const workspace = await newDir();
    async function createNoisyTree(dir: string, depth: number): Promise<void> {
      if (depth === 0) {
        return;
      }
      for (const name of ["00-a", "01-b"]) {
        const childDir = path.join(dir, name);
        await fs.mkdir(childDir, { recursive: true });
        await createNoisyTree(childDir, depth - 1);
      }
    }
    await createNoisyTree(path.join(workspace, "skills", "00-noisy"), 6);
    await skill(path.join(workspace, "skills", "01-later", "later-skill"), "later-skill");
    expect(
      discoveredNames(workspace, [], {
        limits: { maxCandidatesPerRoot: 2, maxSkillsLoadedPerSource: 10 },
      }),
    ).toContain("later-skill");
  });

  it.each([
    ["direct root hides nested fixtures", ["", "skills/examples/fixture"], ["direct-root"], 300],
    ["direct root wins over skills/SKILL.md", ["", "skills"], ["direct-root"], 300],
    [
      "nested roots survive a full cap",
      ["00-valid", "skills/examples/fixture"],
      ["00-valid", "fixture"],
      1,
    ],
    [
      "grouping observes watcher depth",
      ["group/within", "group/d1/too-deep", "skills/d0/d1/d2/d3/d4/deep"],
      ["deep", "within"],
      300,
    ],
  ] as const)("%s", async (_title, paths, expected, cap) => {
    const workspace = await newDir();
    const root = await newDir();
    for (const relative of paths) {
      await skill(path.join(root, relative), relative ? path.basename(relative) : "direct-root");
    }
    expect(
      discoveredNames(workspace, [root], {
        limits: { maxCandidatesPerRoot: cap, maxSkillsLoadedPerSource: 10 },
      }).toSorted(),
    ).toEqual(expected);
  });

  it("does not spend nested candidate budget on ignored raw entries", async () => {
    const workspace = await newDir();
    const groupDir = path.join(workspace, "skills", "group");
    await fs.mkdir(groupDir, { recursive: true });
    for (let i = 0; i < 50; i += 1) {
      await fs.writeFile(path.join(groupDir, `ignored-${String(i).padStart(2, "0")}.txt`), "");
    }
    for (const name of ["valid-a", "valid-b", "valid-c"]) {
      await skill(path.join(groupDir, name), name, `${name} nested under a group`);
    }

    const loaded = discoveredNames(workspace, [], {
      limits: { maxCandidatesPerRoot: 2, maxSkillsLoadedPerSource: 10 },
    });
    expect(loaded.filter((name) => name.startsWith("valid-"))).toEqual(["valid-a", "valid-b"]);

    const flatFile = path.join(groupDir, "flat.md");
    await fs.writeFile(flatFile, "---\nname: flat-agent\ndescription: Flat instructions\n---\n");
    const agentLimitMessage = "Agent instruction discovery reached its limit.";
    const loadAgents = (
      maxCandidatesPerRoot = 1,
      maxSkillsLoadedPerSource = 10,
      dir = groupDir,
    ) => {
      const diagnostics: string[] = [];
      const entries = loadSkillRootRecords({
        dir,
        source: "openclaw-extra",
        markdown: true,
        config: { skills: { limits: { maxCandidatesPerRoot, maxSkillsLoadedPerSource } } },
        onDiagnostic: (diagnostic) => diagnostics.push(diagnostic.message),
      });
      return {
        names: entries.map((entry) => entry.skill.name),
        files: entries.map((entry) =>
          path.relative(groupDir, entry.skill.filePath).split(path.sep).join("/"),
        ),
        diagnostics,
      };
    };
    const inspect = () =>
      discoverSkillCandidates({
        dir: groupDir,
        source: "openclaw-extra",
        markdown: true,
        limits: {
          ...resolveSkillDiscoveryLimits(),
          maxCandidatesPerRoot: 1,
          maxSkillsLoadedPerSource: 10,
        },
        allowedSymlinkTargetRealPaths: [],
      });
    expect(inspect().rootIsSkill).toBe(false);
    for (const [cap, expected] of [
      [1, ["valid-a/SKILL.md"]],
      [4, ["valid-a/SKILL.md", "valid-b/SKILL.md", "valid-c/SKILL.md", "flat.md"]],
      [0, []],
      [-1, []],
    ] as const) {
      const result = loadAgents(cap);
      expect(result.files).toEqual(expected);
      expect(result.diagnostics.filter((message) => message === agentLimitMessage)).toEqual(
        cap === 1 ? [agentLimitMessage] : [],
      );
    }
    expect(loadAgents(4, 0).files).toEqual([]);
    await fs.mkdir(path.join(groupDir, "00-empty"));
    expect(loadAgents().files).toEqual(["flat.md"]);

    await skill(groupDir, "direct-root");
    expect(inspect().rootIsSkill).toBe(true);
    expect(loadAgents().files).toEqual(["SKILL.md", "flat.md"]);
    expect(loadAgents(0, 0).files).toEqual(["SKILL.md"]);
    expect(loadAgents(0, 0, flatFile).files).toEqual(["flat.md"]);
    await skill(path.join(groupDir, "skills"), "nested-root");
    expect(inspect()).toMatchObject({
      rootIsSkill: true,
      configuredRootCandidate: { skillDir: groupDir },
    });
    expect(loadAgents().names).toEqual(["direct-root", "flat-agent"]);
    await fs.writeFile(path.join(groupDir, "SKILL.md"), "---\nname: invalid-root\n---\n");
    expect(loadAgents().names).toEqual(["nested-root", "flat-agent"]);
    await fs.rm(path.join(groupDir, "skills", "SKILL.md"));
    await skill(path.join(groupDir, "skills", "leaf"), "leaf");
    expect(inspect()).toMatchObject({
      rootIsSkill: false,
      configuredRootCandidate: { skillDir: groupDir },
    });
    const fallback = loadAgents();
    expect(fallback.files).toEqual(["skills/leaf/SKILL.md"]);
    expect(fallback.names).toEqual(["leaf"]);
    expect(fallback.diagnostics.toSorted()).toEqual(
      [agentLimitMessage, "description is required"].toSorted(),
    );
    await skill(groupDir, "direct-root");
    expect(loadAgents()).toMatchObject({
      names: ["direct-root", "flat-agent"],
      files: ["SKILL.md", "flat.md"],
      diagnostics: [],
    });
    await fs.writeFile(
      path.join(groupDir, "later.md"),
      "---\nname: later-agent\ndescription: Later instructions\n---\n",
    );
    expect(loadAgents()).toMatchObject({
      names: ["direct-root", "flat-agent"],
      files: ["SKILL.md", "flat.md"],
      diagnostics: [agentLimitMessage],
    });
  });

  it("limits discovery for nested repo-style skills roots (dir/skills/*)", async () => {
    const workspace = await newDir();
    const repoDir = await newDir();
    for (let i = 0; i < 8; i += 1) {
      const name = `repo-skill-${String(i).padStart(2, "0")}`;
      await skill(path.join(repoDir, "skills", name), name, `Desc ${i}`);
    }

    expect(
      discoveredNames(workspace, [repoDir], {
        limits: { maxCandidatesPerRoot: 5, maxSkillsLoadedPerSource: 5 },
      }),
    ).toStrictEqual(Array.from({ length: 5 }, (_, i) => `repo-skill-0${i}`));
  });

  it("skips skills whose SKILL.md exceeds maxSkillFileBytes", async () => {
    const workspace = await newDir();
    await skill(path.join(workspace, "skills", "small-skill"), "small-skill", "Small");
    await skill(path.join(workspace, "skills", "big-skill"), "big-skill", "Big", "x".repeat(5_000));
    const loaded = discoveredNames(workspace, [], { limits: { maxSkillFileBytes: 1000 } });
    expect(loaded).toContain("small-skill");
    expect(loaded).not.toContain("big-skill");
  });
});

describe.runIf(process.platform !== "win32")("symlink containment", () => {
  it("loads plugin skill links when the state dir is reached through a symlinked ancestor", async () => {
    const stateDir = await newDir();
    const pluginRoot = await newDir();
    await skill(path.join(pluginRoot, "canvas"), "canvas", "Canvas");
    await link(path.join(pluginRoot, "canvas"), path.join(stateDir, "plugin-skills", "canvas"));
    const alias = await link(stateDir, path.join(await newDir(), "state-alias"));
    const warn = captureWarningLogger();

    const entries = loadWorkspaceSkillSourceEntries({
      workspaceDir: alias,
      roots: [],
      pluginSkillsDir: path.join(alias, "plugin-skills"),
      pluginSkillRoots: [{ dir: pluginRoot, rejectHardlinks: true }],
      managedSkillsDir: path.join(alias, "managed"),
    });

    expect(entries.map((entry) => entry.skill.name)).toEqual(["canvas"]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("skips workspace skill paths that resolve outside the workspace root", async () => {
    const workspace = await newDir();
    const outside = await newDir();
    const escapedSkillDir = path.join(outside, "outside-skill");
    await skill(escapedSkillDir, "outside-skill", "Outside");
    const requested = path.join(workspace, "skills", "escaped-skill");
    await link(escapedSkillDir, requested);
    const fileLink = path.join(workspace, "skills", "escaped-file");
    await link(path.join(outside, "SKILL.md"), path.join(fileLink, "SKILL.md"), "file");
    const targetDir = path.join(workspace, "safe-target");
    await skill(targetDir, "symlink-target", "Target skill");
    const linked = path.join(workspace, "skills", "symlinked");
    await link(path.join(targetDir, "SKILL.md"), path.join(linked, "SKILL.md"), "file");
    const warn = captureWarningLogger();

    const entries = load(workspace);

    expect(entries).toEqual([]);
    expectWarning(
      warn,
      "Skipping escaped skill path outside its configured root:",
      "reason=symlink-escape",
      "source=openclaw-workspace",
      `root=${path.join(workspace, "skills")}`,
      `requested=${requested}`,
      "resolved=",
    );
  });

  it.each(["workshop", "managed", "bundled"] as const)(
    "rejects escaped %s skills and reports their source",
    async (source) => {
      const workspace =
        source === "bundled" ? path.join(fixture.home, "workspace") : await newDir();
      const config = {
        agents: { entries: { main: { agentDir: path.join(workspace, ".agent") } } },
      };
      const root =
        source === "workshop"
          ? resolveWorkshopSkillsDir(config, "main")
          : path.join(workspace, `.${source}`);
      const outside = source === "bundled" ? path.join(fixture.home, "outside") : await newDir();
      await skill(outside, "escaped");
      const target = source === "managed" ? await newDir() : outside;
      if (source === "managed") {
        await link(path.join(outside, "SKILL.md"), path.join(target, "SKILL.md"), "file");
      }
      await link(target, path.join(root, "escaped"));
      const warn = captureWarningLogger();
      expect(load(workspace, { config, agentId: "main", [`${source}SkillsDir`]: root })).toEqual(
        [],
      );
      expectWarning(
        warn,
        "Skipping escaped skill path outside its configured root:",
        `source=openclaw-${source}`,
        source === "bundled" ? "reason=bundled-symlink-escape" : "reason=symlink-escape",
      );
      if (source === "bundled") {
        expectWarning(
          warn,
          "root=~/workspace/.bundled",
          "requested=~/workspace/.bundled/escaped",
          "resolved=~/outside",
        );
      }
    },
  );

  it("allows configured skill symlink targets outside their source root", async () => {
    const workspace = await newDir();
    const skillName = `manager-${++caseIndex}`;
    const targetRoot = path.join(fixture.root, `${skillName}-skills`);
    const target = path.join(targetRoot, skillName);
    await skill(target, skillName, "Manager skill");
    const workspaceSkillsDir = path.join(workspace, "skills");
    const symlinkPath = path.join(workspaceSkillsDir, skillName);
    await link(target, symlinkPath);
    const warn = captureWarningLogger();

    const entries = load(workspace, {
      config: { skills: { load: { allowSymlinkTargets: [targetRoot] } } },
    });

    expect(entries.map((entry) => entry.skill.name)).toContain(skillName);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "discovers nested roots without following unapproved symlinks (allowed=%s)",
    async (allowed) => {
      const workspace = await newDir();
      const repoDir = await newDir();
      const outside = await newDir();
      const target = allowed ? path.join(outside, "linked") : outside;
      const name = allowed ? "linked-skill" : "outside-linked-skill";
      await skill(path.join(outside, "linked"), name);
      await link(target, path.join(repoDir, allowed ? "group" : "examples", "linked"));
      await skill(path.join(repoDir, "skills", "group", "valid"), "repo-nested-skill");
      const names = load(workspace, {
        config: {
          skills: {
            load: {
              extraDirs: [repoDir],
              ...(allowed ? { allowSymlinkTargets: [outside] } : {}),
            },
          },
        },
      }).map((entry) => entry.skill.name);
      expect(names).toContain("repo-nested-skill");
      expect(names.includes(name)).toBe(allowed);
    },
  );
});
