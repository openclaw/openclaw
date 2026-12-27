import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as tempRootModule from "../../infra/tmp-openclaw-dir.js";
import { loadSkillRootRecords } from "../../skills/loading/skill-root-loader.js";
import { buildSkillSnapshot } from "../../skills/loading/workspace-skill-prompt.js";
import { closeSkillsWatchers } from "../../skills/runtime/refresh.js";
import { createCanonicalFixtureSkill } from "../../skills/test-support/test-helpers.js";
import type { SkillSnapshot } from "../../skills/types.js";
import { createSuiteTempRootTracker } from "../../test-helpers/temp-dir.js";
import { prepareClaudeCliSkillsPlugin } from "./claude-skills-plugin.js";
import { cliBackendLog } from "./log.js";

describe("prepareClaudeCliSkillsPlugin", () => {
  const tempRoot = createSuiteTempRootTracker({ prefix: "openclaw-claude-skills-test-" });
  let pluginTempRoot: string;
  let skillsSnapshot: SkillSnapshot;
  beforeEach(async () => {
    const base = await tempRoot.setup();
    pluginTempRoot = path.join(base, "tmp");
    const skillDir = path.join(base, "source", "demo");
    const skillFile = path.join(skillDir, "SKILL.md");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.mkdir(pluginTempRoot, { recursive: true });
    await fs.writeFile(skillFile, "# Demo\n", "utf8");
    await fs.writeFile(path.join(skillDir, "reference.md"), "# Demo reference\n", "utf8");
    const skill = createCanonicalFixtureSkill({
      name: "demo",
      description: "Demo skill",
      filePath: skillFile,
      baseDir: skillDir,
      source: "openclaw-workspace",
    });
    skillsSnapshot = { prompt: "demo", skills: [{ name: "demo" }], resolvedSkills: [skill] };
    vi.spyOn(tempRootModule, "resolvePreferredOpenClawTmpDir").mockReturnValue(pluginTempRoot);
  });
  afterEach(async () => {
    await closeSkillsWatchers(true);
    vi.restoreAllMocks();
    await tempRoot.cleanup();
  });

  it.each(["mkdir", "writeFile"] as const)("cleans up when %s fails", async (operation) => {
    const error = new Error("filesystem unavailable");
    vi.spyOn(fs, operation).mockRejectedValueOnce(error);
    await expect(
      prepareClaudeCliSkillsPlugin({ backendId: "claude-cli", skillsSnapshot }),
    ).rejects.toBe(error);
    await expect(fs.readdir(pluginTempRoot)).resolves.toEqual([]);
  });

  it.each(["linked", "copied", "empty"])("delivers mixed skills (%s)", async (mode) => {
    const agentsDir = path.join(path.dirname(pluginTempRoot), "plugin", "agents");
    const agentFile = path.join(agentsDir, "reviewer.md");
    await fs.mkdir(agentsDir, { recursive: true });
    await fs.writeFile(
      agentFile,
      "---\nname: reviewer\ndescription: Review code.\n---\n\n# Reviewer\n",
      "utf8",
    );
    await fs.writeFile(path.join(agentsDir, "unselected.md"), "# Unselected agent\n", "utf8");
    const agents =
      mode === "empty"
        ? []
        : (
            await buildSkillSnapshot(path.dirname(pluginTempRoot), {
              entries: loadSkillRootRecords({
                dir: agentFile,
                source: "openclaw-extra",
                markdown: true,
              }),
            })
          ).resolvedSkills!;
    const agent = agents[0]!;
    const nodeDir = "node://node-a/skills/remote-demo";
    const remote = {
      ...createCanonicalFixtureSkill({
        name: "remote-demo",
        description: "Remote skill",
        filePath: `${nodeDir}/SKILL.md`,
        baseDir: nodeDir,
        source: "openclaw-node",
      }),
      readContent: mode === "empty" ? " " : "# Remote Demo\n",
      locationNote: "exec host=node node=node-a",
    };
    if (mode === "copied") {
      vi.spyOn(fs, "symlink").mockRejectedValueOnce(new Error("unavailable"));
    }
    const selectedSnapshot = {
      ...skillsSnapshot,
      resolvedSkills:
        mode === "empty" ? [remote] : [...skillsSnapshot.resolvedSkills!, ...agents, remote],
    };
    const prepared = await prepareClaudeCliSkillsPlugin({
      backendId: "claude-cli",
      skillsSnapshot: selectedSnapshot,
    });
    try {
      if (mode === "empty") {
        expect(prepared.args).toEqual([]);
        expect(prepared.pluginDir).toBeUndefined();
      } else {
        const skillsDir = path.join(prepared.pluginDir!, "skills");
        const localDir = path.join(skillsDir, "demo");
        const agentDir = path.join(skillsDir, "reviewer");
        expect(prepared.args).toEqual(["--plugin-dir", prepared.pluginDir]);
        expect(await fs.readFile(path.join(agentDir, "SKILL.md"), "utf8")).toBe(
          "---\nname: reviewer\ndescription: Review code.\n---\n\n# Reviewer\n",
        );
        expect(await fs.readdir(agentDir)).toEqual(["SKILL.md"]);
        expect(prepared.skillCommands?.get("openclaw-skills:reviewer")).toBe(agent);
        expect(await fs.readFile(path.join(skillsDir, "remote-demo", "SKILL.md"), "utf8")).toBe(
          "# Remote Demo\n\nexec host=node node=node-a\n",
        );
        expect(prepared.skillCommands?.get("openclaw-skills:remote-demo")).toBe(remote);
        expect(await fs.readFile(path.join(localDir, "SKILL.md"), "utf8")).toBe("# Demo\n");
        expect(await fs.readFile(path.join(localDir, "reference.md"), "utf8")).toBe(
          "# Demo reference\n",
        );
        expect((await fs.lstat(localDir)).isSymbolicLink()).toBe(mode === "linked");
      }
    } finally {
      await prepared.cleanup();
    }
    await expect(fs.readdir(pluginTempRoot)).resolves.toEqual([]);
    if (mode === "empty") {
      return;
    }
    await fs.rename(agentsDir, agentsDir + "-old");
    await fs.mkdir(agentsDir);
    await fs.writeFile(agentFile, "# Replacement agent\n");
    const warn = vi.spyOn(cliBackendLog, "warn").mockImplementation(() => {});
    const retained = await prepareClaudeCliSkillsPlugin({
      backendId: "claude-cli",
      skillsSnapshot: selectedSnapshot,
    });
    try {
      expect([...retained.skillCommands!.keys()]).toEqual([
        "openclaw-skills:demo",
        "openclaw-skills:remote-demo",
      ]);
      const skillsDir = path.join(retained.pluginDir!, "skills");
      expect((await fs.readdir(skillsDir)).toSorted()).toEqual(["demo", "remote-demo"]);
      expect(await fs.readFile(path.join(skillsDir, "demo", "SKILL.md"), "utf8")).toBe("# Demo\n");
      expect(await fs.readFile(path.join(skillsDir, "demo", "reference.md"), "utf8")).toBe(
        "# Demo reference\n",
      );
      expect(await fs.readFile(path.join(skillsDir, "remote-demo", "SKILL.md"), "utf8")).toBe(
        "# Remote Demo\n\nexec host=node node=node-a\n",
      );
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/skipped reviewer:.*folder changed/));
    } finally {
      await retained.cleanup();
    }
    const rejected = await prepareClaudeCliSkillsPlugin({
      backendId: "claude-cli",
      skillsSnapshot: { ...selectedSnapshot, resolvedSkills: [agent] },
    });
    expect(rejected.args).toEqual([]);
    expect(rejected.pluginDir).toBeUndefined();
    await rejected.cleanup();
    await expect(fs.readdir(pluginTempRoot)).resolves.toEqual([]);
  });
});
