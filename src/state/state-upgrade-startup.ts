import fs from "node:fs";
import path from "node:path";
import { parseConfigJson5 } from "../config/io.read-helpers.js";
import { resolveConfigPath, resolveStateDir } from "../config/paths.js";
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
  const updateCanary = getAgentDatabaseStartupAdmission()?.updateCanary === true;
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
    const { runWithUpdateDoctorConfigCapture } =
      await import("../infra/update-doctor-config-capture.js");
    const result = await lock?.run(() =>
      runWithUpdateDoctorConfigCapture(
        { path: path.resolve(configPath), hash: "unchanged", configChanges: [] },
        async () => {
          const trialRead = await readTrial(resolvePrefix(env)).then(
            (trial) => ({ trial, releaseTrial: trial?.phase === "trial" }),
            () => ({ trial: null, releaseTrial: true }),
          );
          const trial = trialRead.trial?.phase === "trial" ? trialRead.trial : undefined;
          const upgradeResult = await withPluginGenerationSourceCustody(() =>
            upgradeStateDirectory({
              env,
              log,
              deferRecoveryCleanup,
              skipCorruptAgentStores: !(updateCanary || trialRead.releaseTrial),
              retainedRecoveryIntegrityCheck: "quick",
              ...(trial ? { updateRunId: trial.runId } : {}),
            }),
          );
          return upgradeResult;
        },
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
