import type { OpenClawConfig } from "../config/types.openclaw.js";
import { detectManagedWorktreeStateMigration } from "../infra/state-migrations.doctor-discovery.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-state-db-contract.js";
import {
  inspectLegacyStateSources,
  type StateUpgradeInventory,
} from "./state-upgrade-databases.js";

export async function hasStartupLegacyStateSources(
  stateDir: string,
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  inventory: StateUpgradeInventory,
): Promise<boolean> {
  if ((await inspectLegacyStateSources(stateDir, config, env, inventory, "startup")) !== "absent") {
    return true;
  }
  if (
    !inventory.targets.some(
      (target) => target.kind === "state" && target.version === OPENCLAW_STATE_SCHEMA_VERSION,
    )
  ) {
    return false;
  }
  const worktrees = await detectManagedWorktreeStateMigration({
    stateDir,
    env,
    doctorOnlyStateMigrations: true,
    artifactPreservingReadOnly: true,
  });
  return worktrees.hasLegacy || worktrees.pathRewrites.length > 0;
}
