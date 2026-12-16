import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { clearPluginMetadataLifecycleCaches } from "../../plugins/plugin-metadata-lifecycle.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { resolvePluginAgentSkillsDirs } from "./plugin-skills.js";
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

it.each([
  { shared: false, cap: "loaded", limits: { maxSkillsLoadedPerSource: 1 } },
  { shared: false, cap: "candidate", limits: { maxCandidatesPerRoot: 1 } },
  { shared: true, cap: "loaded", limits: { maxSkillsLoadedPerSource: 1 } },
  { shared: true, cap: "candidate", limits: { maxCandidatesPerRoot: 1 } },
])(
  "keeps a per-agent plugin's $cap cap when Workshop also owns the folder: $shared",
  async ({ shared, limits }) => {
    await withEnvAsync({ OPENCLAW_STATE_DIR: path.join(workspaceDir, "state") }, async () => {
      const pluginDir = path.join(workspaceDir, "plugin");
      const agentDir = path.join(workspaceDir, "agent");
      const root = path.join(agentDir, "workshop-skills");
      await fs.mkdir(pluginDir);
      await fs.writeFile(
        path.join(pluginDir, "openclaw.plugin.json"),
        JSON.stringify({
          id: "other-author",
          agentSkillsDir: "workshop-skills",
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
