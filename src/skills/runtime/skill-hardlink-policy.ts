import { isPathInside, safeRealpathSync } from "@openclaw/fs-safe/path";
import { resolveOpenClawPackageRootsSync } from "../../infra/openclaw-root.js";
import { shouldRejectHardlinkedPluginFiles } from "../../plugins/hardlink-policy.js";
import type { Skill } from "../loading/skill-contract.js";
import { resolveSkillTelemetrySourceValue } from "../loading/source.js";

export type SkillTreeHardlinkPolicy = "allow" | "reject";

/**
 * Decides whether hardlinked files are trusted while a skill tree is read for
 * delivery to a worker turn.
 *
 * Discovery already admits bundled and Nix-store skill trees whose files the
 * package manager hardlinks (see `plugins/hardlink-policy.ts`), and the facade
 * loader trusts any boundary inside the OpenClaw package root. Delivery has to
 * apply the same trust: reading the whole tree with an unconditional rejection
 * fails every dispatched turn on an npm install, where most package files share
 * inodes with the package cache. Workspace, project, and managed roots keep
 * rejecting hardlinks because their files are user-authored.
 */
export function resolveSkillTreeHardlinkPolicy(
  skill: Pick<Skill, "baseDir" | "source">,
  env: NodeJS.ProcessEnv = process.env,
): SkillTreeHardlinkPolicy {
  if (
    !shouldRejectHardlinkedPluginFiles({
      origin:
        resolveSkillTelemetrySourceValue(skill.source) === "bundled" ? "bundled" : "workspace",
      rootDir: skill.baseDir,
      env,
    })
  ) {
    return "allow";
  }
  // Extension-provided skills arrive as `openclaw-extra`, so a source-only rule
  // misses their package-root trees. Trust canonical package ownership instead,
  // following `plugin-sdk/facade-loader.ts`.
  // The evaluated tree must never be a discovery hint: package roots come from
  // the running installation only, so a project that declares `name: "openclaw"`
  // cannot promote its own skill directories into trusted roots.
  const rootRealPath = safeRealpathSync(skill.baseDir);
  if (!rootRealPath) {
    return "reject";
  }
  return resolveOpenClawPackageRootsSync({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
  }).some((packageRoot) => isPathInside(safeRealpathSync(packageRoot) ?? packageRoot, rootRealPath))
    ? "allow"
    : "reject";
}
