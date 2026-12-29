import fs from "node:fs";
import { createConfigIO } from "../config/io.js";
import { parseConfigJson5 } from "../config/io.read-helpers.js";
import { resolveConfigPath, resolveStateDir } from "../config/paths.js";
import { restoreMovedFolder } from "../config/sessions/foreign-agent-folder.js";
import type { ConfigFileSnapshot } from "../config/types.js";
import { acquireGatewayLock } from "../infra/gateway-lock.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { withPluginGenerationSourceCustody } from "../plugins/plugin-generation-source-lookup.js";
import { ExitError } from "../runtime.js";
import { readTrial, resolvePrefix } from "../update/store.js";
import { getAgentDatabaseStartupAdmission } from "./agent-database-startup.js";
import { replayInterruptedStateUpgrade } from "./state-upgrade-replay.js";
import {
  explainMachineFailure,
  measureStateUpgradeStep,
  upgradeStateDirectory,
  type StateUpgradeResult,
} from "./state-upgrade.js";

const log = createSubsystemLogger("state/upgrade");

export async function upgradeStateOnGatewayStart(
  env: NodeJS.ProcessEnv,
  admits: (start: { configExists: boolean; mode: string | undefined }) => boolean,
  deferRecoveryCleanup?: Parameters<typeof upgradeStateDirectory>[0]["deferRecoveryCleanup"],
  configRepairSource?: ConfigFileSnapshot,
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
  const root: unknown = parsed?.ok ? parsed.parsed : undefined;
  const gateway = root && typeof root === "object" && "gateway" in root ? root.gateway : undefined;
  const modeValue =
    gateway && typeof gateway === "object" && "mode" in gateway ? gateway.mode : undefined;
  const mode = typeof modeValue === "string" ? modeValue : undefined;
  if (!admits({ configExists: raw !== undefined, mode })) {
    return undefined;
  }
  const releaseTrial =
    getAgentDatabaseStartupAdmission()?.updateCanary ||
    (await readTrial(resolvePrefix(env)).then(
      (trial) => trial?.phase === "trial",
      () => true,
    ));
  let lock: Awaited<ReturnType<typeof acquireGatewayLock>>;
  try {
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
    const result = await lock?.run(async () => {
      const moved = await restoreMovedFolder(env, async () => {
        const snapshot = await createConfigIO({ env, observe: false }).readConfigFileSnapshot();
        return snapshot.valid ? snapshot.config : undefined;
      }).catch(() => undefined);
      if (moved) {
        log.info(moved);
      }
      return withPluginGenerationSourceCustody(() =>
        upgradeStateDirectory({
          env,
          log,
          deferRecoveryCleanup,
          skipCorruptAgentStores: !releaseTrial,
          retainedRecoveryIntegrityCheck: "quick",
          configRepairSource,
        }),
      );
    });
    if (result?.status === "refused") {
      console.error(result.reason);
      throw new ExitError(78, result.reason);
    }
    return result;
  } finally {
    await measureStateUpgradeStep("release", () => lock?.release());
  }
}
