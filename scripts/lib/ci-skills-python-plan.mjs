import { lstatSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Run the skill creator suite alone for changes confined to its Python scripts.
 * Shared, missing and unrecognized inputs keep the complete suite.
 * @param {string[] | null} changedPaths
 * @param {{ cwd?: string, full?: boolean }} [options]
 * @returns {string[]}
 */
export function resolveSkillsPythonTargets(
  changedPaths,
  { cwd = process.cwd(), full = false } = {},
) {
  const paths = changedPaths?.filter((file) => file.startsWith("skills/"));
  if (full || !paths?.length || paths.length !== changedPaths?.length) {
    return ["skills"];
  }
  for (const file of paths) {
    const matches = /^skills\/skill-creator\/scripts\/[^/]+\.py$/u.test(file);
    if (!matches || !lstatSync(resolve(cwd, file), { throwIfNoEntry: false })?.isFile()) {
      return ["skills"];
    }
  }
  return ["skills/skill-creator"];
}
