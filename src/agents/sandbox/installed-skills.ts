import path from "node:path";
import type { SkillSnapshot } from "../../skills/types.js";
import type { SandboxContext } from "./types.js";

export function* selectedInstalledSkills(snapshot?: SkillSnapshot) {
  for (const skill of snapshot?.discoverySkills ?? snapshot?.resolvedSkills ?? []) {
    if (
      ![
        "openclaw-managed",
        "openclaw-library",
        "openclaw-bundled",
        "agents-skills-personal",
      ].includes(skill.source) ||
      skill.disableModelInvocation ||
      skill.fileHost === "workspace"
    ) {
      continue;
    }
    const source = snapshot?.skills.find((entry) => entry.name === skill.name)?.source;
    if (source?.fileHost !== "workspace") {
      yield {
        name: skill.name,
        sourceFile: source?.filePath ?? skill.filePath,
        sourceRoot: skill.resourceRootIdentity,
      };
    }
  }
}

export async function attestInstalledSkills(
  sandbox: SandboxContext,
  snapshot?: SkillSnapshot,
  assertCurrent?: () => void,
) {
  const attested: NonNullable<SandboxContext["attestedSkills"]> = [];
  const backend = sandbox.backend;
  if (!backend?.attestInstalledSkill || !sandbox.skillUsagePaths?.length) {
    return attested;
  }
  assertCurrent?.();
  for (const { name, sourceFile, sourceRoot } of selectedInstalledSkills(snapshot)) {
    const usage = sandbox.skillUsagePaths.find(
      (entry) =>
        entry.skillName === name && (entry.sourceFilePath ?? entry.skillFile) === sourceFile,
    );
    if (!usage || !sourceRoot || "error" in sourceRoot || !path.isAbsolute(usage.readPath)) {
      continue;
    }
    const attestation = await backend.attestInstalledSkill({
      sourceFile,
      sourceRoot,
      synchronizedSourceFile: usage.skillFile,
      materializedFile: usage.readPath,
    });
    assertCurrent?.();
    if (attestation) {
      attested.push({
        name,
        sourceFile,
        containerRoot: path.dirname(usage.readPath),
        assertCommand: attestation.assertCommand.bind(attestation),
      });
    }
  }
  return attested;
}
