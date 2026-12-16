import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, assert, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { formatSkillInfo, formatSkillsList } from "../../cli/skills-cli.format.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { prepareWorkspaceSkillStatus } from "../discovery/status.js";
import { closeSkillsWatchers } from "../runtime/refresh.js";
import { loadWorkspaceSkills } from "./workspace-skill-loader.js";
import { buildSkillSnapshot } from "./workspace-skill-prompt.js";
import {
  resolveWorkspaceSkillSourcePlan,
  splitSkillSourcePlan,
} from "./workspace-skill-sources.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(async () => {
  await closeSkillsWatchers(true);
});

async function writeSkill(root: string, name: string, description: string) {
  const directory = path.join(root, name);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(
    path.join(directory, "SKILL.md"),
    `---\nname: ${name}\ndescription: ${description}\n---\n\nFollow the ${description} procedure.\n`,
  );
}

describe("Workshop discovery contract", () => {
  it("keeps every saved Workshop skill in the CLI inventory beyond filesystem discovery limits", async () => {
    for (const count of [200, 201, 305]) {
      const home = tempDirs.make("workshop-inventory-");
      await withEnvAsync(
        { HOME: home, OPENCLAW_HOME: undefined, OPENCLAW_STATE_DIR: path.join(home, ".openclaw") },
        async () => {
          const workspace = path.join(home, "workspace");
          const agentDir = path.join(home, ".openclaw", "agents", "unit", "agent");
          const root = path.join(agentDir, "workshop-skills");
          const config = {
            plugins: { allow: ["skill-workshop"] },
            agents: { entries: { unit: { agentDir, workspace, skills: [] } } },
            skills: { load: { watch: false } },
          };
          for (let index = 1; index <= count; index++) {
            await writeSkill(root, `sample-${String(index).padStart(3, "0")}`, "Saved procedure");
          }
          for (let read = 0; read < 2; read++) {
            const { report } = await prepareWorkspaceSkillStatus(workspace, {
              config,
              agentId: "unit",
              managedSkillsDir: path.join(home, "managed"),
            });
            const list = JSON.parse(formatSkillsList(report, { json: true }));
            expect(
              list.skills.filter(
                (skill: { source: string }) => skill.source === "openclaw-workshop",
              ),
            ).toHaveLength(count);
            const name = `sample-${count}`;
            expect(JSON.parse(formatSkillInfo(report, name, { json: true }))).toMatchObject({
              name,
              source: "openclaw-workshop",
              eligible: true,
            });
          }
        },
      );
      await closeSkillsWatchers(true);
    }
  });

  it.each([
    { groupName: "Z-group", candidates: 300, loaded: 1, winner: "direct" },
    { groupName: "Z-group", candidates: 300, loaded: 2, winner: "grouped" },
    { groupName: "Z-group", candidates: 1, loaded: 1, winner: "grouped" },
    { groupName: "a-group", candidates: 300, loaded: 1, winner: "grouped" },
    { groupName: "a-group", candidates: 300, loaded: 2, winner: "direct" },
  ])(
    "preserves the duplicate winner in $groupName with candidate cap $candidates and load cap $loaded",
    async ({ groupName, candidates, loaded, winner }) => {
      const home = tempDirs.make("workshop-duplicate-");
      await withEnvAsync(
        { HOME: home, OPENCLAW_HOME: undefined, OPENCLAW_STATE_DIR: path.join(home, ".openclaw") },
        async () => {
          const workspace = path.join(home, "workspace");
          const agentDir = path.join(home, "agent");
          const root = path.join(agentDir, "workshop-skills");
          const group = path.join(root, groupName);
          await writeSkill(root, "sample-001", "Direct procedure");
          await writeSkill(group, "sample-001", "Grouped procedure");
          await writeSkill(root, "zz-last", "Later direct procedure");
          const config = {
            plugins: { allow: ["skill-workshop"] },
            agents: { entries: { main: { agentDir } } },
            skills: {
              load: { watch: false },
              limits: { maxCandidatesPerRoot: candidates, maxSkillsLoadedPerSource: loaded },
            },
          };
          const options = {
            config,
            agentId: "main",
            managedSkillsDir: path.join(home, "managed"),
            bundledSkillsDir: path.join(home, "bundled"),
            pluginSkillsDir: path.join(home, "plugins"),
          };
          const skills = loadWorkspaceSkills(workspace, options);
          const snapshot = await buildSkillSnapshot(workspace, options);
          const grouped = winner === "grouped";
          expect(skills.find((entry) => entry.skill.name === "sample-001")?.skill).toMatchObject({
            description: grouped ? "Grouped procedure" : "Direct procedure",
            filePath: path.join(grouped ? group : root, "sample-001", "SKILL.md"),
          });
          expect(snapshot.prompt).toContain(grouped ? "Grouped procedure" : "Direct procedure");
          expect(snapshot.prompt).not.toContain(grouped ? "Direct procedure" : "Grouped procedure");
          expect(skills.map((entry) => entry.skill.name)).toEqual(["sample-001", "zz-last"]);
          expect(snapshot.prompt).toContain("Later direct procedure");
        },
      );
    },
  );

  it("P1: resolves every precedence tier through the loader and prompt snapshot", async () => {
    const home = tempDirs.make("workshop-precedence-");
    await withEnvAsync(
      { HOME: home, OPENCLAW_HOME: undefined, OPENCLAW_STATE_DIR: undefined },
      async () => {
        const workspace = path.join(home, "workspace");
        const agentDir = path.join(home, ".openclaw", "agents", "main", "agent");
        const roots = [
          path.join(home, "extra"),
          path.join(home, "bundled"),
          path.join(agentDir, "workshop-skills"),
          path.join(home, ".openclaw", "skills"),
          path.join(home, ".agents", "skills"),
          path.join(workspace, "skills"),
        ] as const;
        const config = {
          plugins: { allow: ["skill-workshop"] },
          agents: { entries: { main: { agentDir } } },
          skills: { load: { watch: false, extraDirs: [roots[0]] } },
        };
        for (let winner = 0; winner < roots.length; winner++) {
          for (const [tier, root] of roots.slice(0, winner + 1).entries()) {
            await writeSkill(root, `precedence-${winner}`, `tier-${tier}-winner-${winner}`);
          }
        }
        await writeSkill(path.join(roots[2], "group"), "shared-procedure", "Grouped procedure");
        await writeSkill(path.join(roots[2], "group"), "surplus-procedure", "Additional procedure");
        const options = {
          config,
          agentId: "main",
          managedSkillsDir: roots[3],
          bundledSkillsDir: roots[1],
          pluginSkillsDir: path.join(home, "plugins"),
        };
        const skills = loadWorkspaceSkills(workspace, options);
        const snapshot = await buildSkillSnapshot(workspace, options);
        expect(skills.map((entry) => entry.skill.name)).toContain("shared-procedure");
        expect(
          skills.find((entry) => entry.skill.name === "shared-procedure")?.skill,
        ).toMatchObject({
          source: "openclaw-workshop",
          filePath: path.join(roots[2], "group", "shared-procedure", "SKILL.md"),
        });
        expect(snapshot.prompt).toContain("Grouped procedure");
        for (const [winner, root] of roots.entries()) {
          expect(
            skills.find((entry) => entry.skill.name === `precedence-${winner}`)?.skill,
          ).toMatchObject({
            description: `tier-${winner}-winner-${winner}`,
            filePath: path.join(root, `precedence-${winner}`, "SKILL.md"),
          });
          expect(snapshot.prompt).toContain(`tier-${winner}-winner-${winner}`);
          for (let loser = 0; loser < winner; loser++) {
            expect(snapshot.prompt).not.toContain(`tier-${loser}-winner-${winner}`);
          }
        }
        const location = snapshot.prompt.match(
          /<name>precedence-2<\/name>\s*<description>[^<]*<\/description>\s*<location>([^<]+)<\/location>/,
        )?.[1];
        assert.isDefined(location);
        const resolvedLocation = location.startsWith("~/")
          ? path.join(home, location.slice(2))
          : location;
        expect(path.isAbsolute(resolvedLocation)).toBe(true);
        expect(resolvedLocation).toBe(path.join(roots[2], "precedence-2", "SKILL.md"));
        const capped = loadWorkspaceSkills(workspace, {
          ...options,
          config: {
            ...config,
            skills: {
              ...config.skills,
              limits: { maxCandidatesPerRoot: 2, maxSkillsLoadedPerSource: 1 },
            },
          },
        }).map((entry) => entry.skill.name);
        expect(capped).toContain("shared-procedure");
        expect(capped).toContain("precedence-2");
        expect(capped).not.toContain("surplus-procedure");
      },
    );
  });

  it("P2/P3: excludes Workshop without agent/config or for workspace-only discovery, and never ships it to the workspace host", async () => {
    const home = tempDirs.make("workshop-placement-");
    await withEnvAsync(
      { HOME: home, OPENCLAW_HOME: undefined, OPENCLAW_STATE_DIR: undefined },
      async () => {
        const workspace = path.join(home, "workspace");
        const agentDir = path.join(home, "agent");
        const root = path.join(agentDir, "workshop-skills");
        await writeSkill(root, "gateway-procedure", "Gateway-only procedure");
        const config = {
          plugins: { allow: ["skill-workshop"] },
          agents: { entries: { main: { agentDir } } },
          skills: { load: { watch: false } },
        };
        const options = {
          config,
          agentId: "main",
          bundledSkillsDir: path.join(home, "bundled"),
          managedSkillsDir: path.join(home, "managed"),
        };
        expect(loadWorkspaceSkills(workspace, options).map((entry) => entry.skill.name)).toContain(
          "gateway-procedure",
        );
        for (const scoped of [
          { ...options, workspaceOnly: true },
          { ...options, agentId: undefined },
          { ...options, config: undefined },
        ]) {
          expect(
            loadWorkspaceSkills(workspace, scoped).map((entry) => entry.skill.name),
          ).not.toContain("gateway-procedure");
        }
        const split = splitSkillSourcePlan(resolveWorkspaceSkillSourcePlan(workspace, options));
        expect(split.gatewayPlan.roots.map((entry) => entry.dir)).toContain(root);
        expect(split.workspacePlan.roots.map((entry) => entry.dir)).not.toContain(root);
      },
    );
  });
});
