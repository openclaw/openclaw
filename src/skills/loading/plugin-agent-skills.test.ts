import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearPluginMetadataLifecycleCaches } from "../../plugins/plugin-metadata-lifecycle.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { resolvePluginAgentSkillsDirs } from "./plugin-skills.js";
import { loadWorkspaceSkillSourceEntries } from "./skill-root-loader.js";
import { loadWorkspaceSkills } from "./workspace-skill-loader.js";

let workspaceDir: string;
beforeEach(async () => {
  workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-agent-skills-"));
});
afterEach(async () => {
  clearPluginMetadataLifecycleCaches();
  await fs.rm(workspaceDir, { recursive: true, force: true });
});

it("loads a plugin's per-agent learned skill folder only while the plugin is enabled", () => {
  expect(resolvePluginAgentSkillsDirs({ workspaceDir, config: {} })).toEqual([
    { dirName: "workshop-skills", pluginId: "skill-workshop" },
  ]);
  expect(
    resolvePluginAgentSkillsDirs({
      workspaceDir,
      config: { plugins: { entries: { "skill-workshop": { enabled: false } } } },
    }),
  ).toEqual([]);
});

it.each([0n, 0xffffffffffffffffn])(
  "keeps distinct plugin roots separate with file ID %s",
  async (ino) => {
    const roots = [
      {
        dir: path.join(workspaceDir, "workshop-skills"),
        pluginId: "skill-workshop",
        name: "workshop",
      },
      { dir: path.join(workspaceDir, "other-skills"), pluginId: "other-author", name: "other" },
    ];
    for (const root of roots) {
      for (const suffix of ["first", "second"]) {
        const name = `${root.name}-${suffix}`;
        const dir = path.join(root.dir, name);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(
          path.join(dir, "SKILL.md"),
          `---\nname: ${name}\ndescription: Saved procedure\n---\n\nFollow the procedure.\n`,
        );
      }
    }
    const stat = fsSync.statSync;
    const mock = vi.spyOn(fsSync, "statSync").mockImplementation((...args) => {
      const observed = stat(...args);
      if (observed && roots.some((root) => root.dir === String(args[0]))) {
        Object.defineProperty(observed, "ino", {
          value: typeof observed.ino === "bigint" ? ino : Number(ino),
        });
      }
      return observed;
    });
    try {
      const entries = loadWorkspaceSkillSourceEntries(
        {
          workspaceDir,
          managedSkillsDir: path.join(workspaceDir, "managed"),
          pluginSkillRoots: [],
          roots: roots.map(({ dir, pluginId }) => ({
            dir,
            pluginId,
            source: "openclaw-workshop",
            tier: "workshop",
          })),
        },
        { skills: { limits: { maxCandidatesPerRoot: 1, maxSkillsLoadedPerSource: 1 } } },
      );
      expect(entries.map((entry) => entry.skill.name).toSorted()).toEqual([
        "other-first",
        "workshop-first",
        "workshop-second",
      ]);
    } finally {
      mock.mockRestore();
    }
  },
);

it.each([
  { shared: false, alias: false, cap: "loaded", limits: { maxSkillsLoadedPerSource: 1 } },
  { shared: false, alias: false, cap: "candidate", limits: { maxCandidatesPerRoot: 1 } },
  { shared: true, alias: false, cap: "loaded", limits: { maxSkillsLoadedPerSource: 1 } },
  { shared: true, alias: false, cap: "candidate", limits: { maxCandidatesPerRoot: 1 } },
  { shared: true, alias: true, cap: "loaded", limits: { maxSkillsLoadedPerSource: 1 } },
  { shared: true, alias: true, cap: "candidate", limits: { maxCandidatesPerRoot: 1 } },
])(
  "keeps a per-agent plugin's $cap cap when Workshop also owns the folder: $shared, alias: $alias",
  async ({ shared, alias, limits }) => {
    await withEnvAsync({ OPENCLAW_STATE_DIR: path.join(workspaceDir, "state") }, async () => {
      const pluginDir = path.join(workspaceDir, "plugin");
      const agentDir = path.join(workspaceDir, "agent");
      const root = path.join(agentDir, "workshop-skills");
      const dirName = alias ? "Workshop-Skills" : "workshop-skills";
      await fs.mkdir(pluginDir);
      await fs.writeFile(
        path.join(pluginDir, "openclaw.plugin.json"),
        JSON.stringify({
          id: "other-author",
          agentSkillsDir: dirName,
          configSchema: { type: "object", additionalProperties: false },
        }),
      );
      await fs.writeFile(path.join(pluginDir, "index.ts"), "export default {};\n");
      for (const name of ["first", "second"]) {
        const dir = path.join(root, name);
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(
          path.join(dir, "SKILL.md"),
          `---\nname: ${name}\ndescription: Saved procedure\n---\n\nFollow the procedure.\n`,
        );
      }
      if (alias) {
        const aliasDir = path.join(agentDir, dirName);
        await fs.symlink(root, aliasDir, "junction").catch((error: unknown) => {
          if (
            typeof error !== "object" ||
            error === null ||
            !("code" in error) ||
            error.code !== "EEXIST"
          ) {
            throw error;
          }
        });
        const original = await fs.stat(root, { bigint: true });
        const aliased = await fs.stat(aliasDir, { bigint: true });
        expect([aliased.dev, aliased.ino]).toEqual([original.dev, original.ino]);
      }
      const config = {
        plugins: {
          allow: shared ? ["other-author", "skill-workshop"] : ["other-author"],
          load: { paths: [pluginDir] },
          entries: { "other-author": { enabled: true } },
        },
        agents: { entries: { unit: { agentDir } } },
        skills: { load: { watch: false }, limits },
      };
      const skills = loadWorkspaceSkills(workspaceDir, {
        config,
        agentId: "unit",
        managedSkillsDir: path.join(workspaceDir, "managed"),
        bundledSkillsDir: "",
        pluginSkillsDir: path.join(workspaceDir, "plugin-skills"),
      });
      expect(skills).toHaveLength(1);
      expect(skills.map((entry) => entry.skill.name)).toEqual(["first"]);
    });
  },
);
