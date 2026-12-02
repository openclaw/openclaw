import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { captureLocalSkillDiscoveryReceipt } from "./discovery-receipt.js";

const temporary: string[] = [];

function workspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "skill-discovery-receipt-"));
  temporary.push(dir);
  return dir;
}

function skill(root: string, name: string, description = "fixture") {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`);
  return file;
}

afterEach(() => {
  for (const dir of temporary.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("local Skill discovery receipt", () => {
  it("reports the selected source from the same root read without claiming authority", () => {
    const dir = workspace();
    const file = skill(path.join(dir, "skills"), "example");
    const receipt = captureLocalSkillDiscoveryReceipt(dir, { workspaceOnly: true });
    expect(receipt.roots).toHaveLength(1);
    expect(receipt.roots[0]?.diagnostics).toEqual([]);
    expect(receipt.selectedLocalSources).toEqual([
      expect.objectContaining({ name: "example", filePath: file }),
    ]);
    expect(receipt.selectedLocalSources[0]?.loadedContentHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(receipt.sourceScopeComplete).toBe(false);
    expect(receipt.generationFenced).toBe(false);
    expect(receipt.publicationAuthorized).toBe(false);
  });

  it("retains invalid-file diagnostics rather than silently treating the root as empty", () => {
    const dir = workspace();
    const file = skill(path.join(dir, "skills"), "example");
    fs.writeFileSync(file, "---\nname: example\n---\n");
    const receipt = captureLocalSkillDiscoveryReceipt(dir, { workspaceOnly: true });
    expect(receipt.selectedLocalSources).toEqual([]);
    expect(receipt.roots[0]?.diagnostics).toEqual([
      expect.objectContaining({ kind: "invalid", path: file }),
    ]);
  });

  it("reports the loaded-per-source cap instead of calling a partial read complete", () => {
    const dir = workspace();
    skill(path.join(dir, "skills"), "alpha");
    skill(path.join(dir, "skills"), "bravo");
    const receipt = captureLocalSkillDiscoveryReceipt(dir, {
      workspaceOnly: true,
      config: { skills: { limits: { maxSkillsLoadedPerSource: 1 } } },
    });
    expect(receipt.selectedLocalSources).toHaveLength(1);
    expect(receipt.roots[0]?.diagnostics).toEqual([
      expect.objectContaining({ message: expect.stringContaining("maxSkillsLoadedPerSource") }),
    ]);
  });

  it("retains both same-name root definitions and the loader's selected winner", () => {
    const dir = workspace();
    const projectFile = skill(path.join(dir, ".agents", "skills"), "example", "project");
    const workspaceFile = skill(path.join(dir, "skills"), "example", "workspace");
    const receipt = captureLocalSkillDiscoveryReceipt(dir, {
      bundledSkillsDir: path.join(dir, "missing-bundled"),
      managedSkillsDir: path.join(dir, "missing-managed"),
      pluginSkillRoots: [],
      agentSkillsDirs: [],
    });
    expect(receipt.selectedLocalSources.find((row) => row.name === "example")?.filePath).toBe(
      workspaceFile,
    );
    expect(receipt.collisions).toContainEqual({
      name: "example",
      winnerPath: workspaceFile,
      loserPath: projectFile,
    });
    expect(receipt.roots.flatMap((root) => root.entries).map((row) => row.filePath)).toEqual(
      expect.arrayContaining([projectFile, workspaceFile]),
    );
  });
});
