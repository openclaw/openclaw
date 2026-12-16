import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveRecordedProjectByRoot } from "../projects/project-registry.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import { ADMIN_SCOPE, WRITE_SCOPE } from "./operator-scopes.js";
import { resolveWorkspacePathContainment } from "./server-methods/workspace-path-containment.js";

export async function resolveWriteScopedWorktreeRepository(
  repoRoot: string,
  cfg: OpenClawConfig,
): Promise<string | undefined> {
  const containment = await resolveWorkspacePathContainment(repoRoot, cfg);
  return containment?.path ?? (await resolveRecordedProjectByRoot(repoRoot))?.repoRoot;
}

export function resolveAuthorizedWorktreeRepository(
  repoRoot: string,
  cfg: OpenClawConfig,
  scopes: readonly string[],
): Promise<string | undefined> {
  if (!operatorScopeSatisfied(WRITE_SCOPE, scopes)) {
    return Promise.resolve(undefined);
  }
  return operatorScopeSatisfied(ADMIN_SCOPE, scopes)
    ? Promise.resolve(repoRoot)
    : resolveWriteScopedWorktreeRepository(repoRoot, cfg);
}
