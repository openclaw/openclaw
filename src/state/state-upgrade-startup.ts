// Admit schema maintenance before the starting Gateway opens ordinary store readers.
import fs from "node:fs";
import { parseConfigJson5 } from "../config/io.read-helpers.js";
import { resolveConfigPath, resolveStateDir } from "../config/paths.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { withPluginGenerationSourceCustody } from "../plugins/plugin-generation-source-lookup.js";
import { ExitError } from "../runtime.js";
import { replayInterruptedStateUpgrade } from "./state-upgrade-replay.js";
import {
  explainMachineFailure,
  measureStateUpgradeStep,
  upgradeStateDirectory,
  type StateUpgradeResult,
} from "./state-upgrade.js";

const log = createSubsystemLogger("state/upgrade");

/**
 * Upgrade outdated state before any reader admits it, under exclusive state
 * ownership. Prior durable intent completes even when the raw config guard
 * refuses this start; new maintenance runs only for an admitted start.
 */
export async function upgradeStateOnGatewayStart(
  env: NodeJS.ProcessEnv,
  admits: (start: { configExists: boolean; mode: string | undefined }) => boolean,
  deferRecoveryCleanup?: Parameters<typeof upgradeStateDirectory>[0]["deferRecoveryCleanup"],
): Promise<StateUpgradeResult | undefined> {
  try {
    await measureStateUpgradeStep("replay", () =>
      replayInterruptedStateUpgrade(env, resolveStateDir(env), log),
    );
  } catch (error) {
    throw explainMachineFailure(error, resolveStateDir(env));
  }
  const configPath = resolveConfigPath(env, resolveStateDir(env));
  const raw = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : undefined;
  const parsed = raw === undefined ? undefined : parseConfigJson5(raw);
  // The ordinary Gateway guard still owns mode selection through includes.
  const root: unknown = parsed?.ok ? parsed.parsed : undefined;
  const gateway = root && typeof root === "object" && "gateway" in root ? root.gateway : undefined;
  const modeValue =
    gateway && typeof gateway === "object" && "mode" in gateway ? gateway.mode : undefined;
  const mode = typeof modeValue === "string" ? modeValue : undefined;
  if (!admits({ configExists: raw !== undefined, mode })) {
    return undefined;
  }
  let lock: Awaited<ReturnType<typeof acquireGatewayLock>>;
  try {
    // Existing offline custody checks the stopped owner read-only, then admits
    // schema work through lock.run; config-only custody cannot write databases.
    lock = await measureStateUpgradeStep("acquire", () =>
      acquireGatewayLock({
        env,
        role: "sqlite-maintenance",
        allowInTests: true,
        waitForTransientSchemaOwner: true,
      }),
    );
  } catch (error) {
    throw explainMachineFailure(error, resolveStateDir(env));
  }
  try {
    // One upgrade's Doctor reads share pinned plugin source instead of recapturing it per phase.
    const result = await lock?.run(() =>
      withPluginGenerationSourceCustody(() =>
        upgradeStateDirectory({ env, log, deferRecoveryCleanup }),
      ),
    );
    if (result?.status === "refused") {
      console.error(result.reason);
      throw new ExitError(78, result.reason);
    }
    return result;
  } finally {
    await measureStateUpgradeStep("release", () => lock?.release());
  }
}
