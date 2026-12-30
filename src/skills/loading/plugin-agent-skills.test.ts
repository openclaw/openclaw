import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { withEnvAsync } from "../../test-utils/env.js";
import { writeSkillFixture } from "./loading.test-support.js";
import { resolvePluginAgentSkillsDirs } from "./plugin-skills.js";
import { loadWorkspaceSkills } from "./workspace-skill-loader.js";

let workspaceDir: string;
beforeEach(async () => {
  workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-agent-skills-"));
});
afterEach(async () => {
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

it("keeps a shared Workshop root bounded when its aliased co-owner is disabled", async () => {
  await withEnvAsync(
    {
      HOME: workspaceDir,
      OPENCLAW_HOME: undefined,
      OPENCLAW_STATE_DIR: path.join(workspaceDir, "state"),
    },
    async () => {
      const agentDir = path.join(workspaceDir, "agent");
      const root = path.join(agentDir, "workshop-skills");
      const pluginDir = path.join(workspaceDir, "plugin");
      await fs.mkdir(pluginDir);
      await fs.writeFile(
        path.join(pluginDir, "openclaw.plugin.json"),
        JSON.stringify({
          id: "other-author",
          agentSkillsDir: "other-skills",
          configSchema: { type: "object", additionalProperties: false },
        }),
      );
      await fs.writeFile(path.join(pluginDir, "index.ts"), "export default {};\n");
      for (const name of ["first", "second"]) {
        await writeSkillFixture(path.join(root, name));
      }
      await fs.symlink(root, path.join(agentDir, "other-skills"), "junction");
      const skills = loadWorkspaceSkills(workspaceDir, {
        config: {
          plugins: {
            allow: ["skill-workshop"],
            load: { paths: [pluginDir] },
            entries: { "other-author": { enabled: false } },
          },
          agents: { entries: { unit: { agentDir } } },
          skills: {
            load: { watch: false },
            limits: { maxCandidatesPerRoot: 1, maxSkillsLoadedPerSource: 1 },
          },
        },
        agentId: "unit",
        managedSkillsDir: path.join(workspaceDir, "managed"),
        bundledSkillsDir: "",
        pluginSkillsDir: path.join(workspaceDir, "plugin-skills"),
      });
      expect(skills.map((entry) => entry.skill.name)).toEqual(["first"]);
    },
  );
});
