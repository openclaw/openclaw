import path from "node:path";
import { resolveStateDir } from "../../config/state-dir.js";
import { SkillLibraryError } from "../skill-library-error.js";

export function resolveSkillLibraryRoot(env?: NodeJS.ProcessEnv): string {
  return path.join(resolveStateDir(env), "skill-library");
}

export function skillLibraryRevisionDir(
  skillId: string,
  revision: string,
  env?: NodeJS.ProcessEnv,
): string {
  if (!/^[a-f0-9-]{36}$/u.test(skillId) || !/^[a-f0-9]{64}$/u.test(revision)) {
    throw new SkillLibraryError("INVALID_BUNDLE", "Invalid skill revision reference.");
  }
  return path.join(resolveSkillLibraryRoot(env), skillId, "revisions", revision);
}
