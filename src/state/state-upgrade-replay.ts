// Fenced refusal for historical copy-and-swap plans written by shipped releases.
// New upgrades never create a work tree or a plan.
import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import { hasErrnoCode } from "../infra/errno.js";
import { UPGRADE_WORK_PREFIX } from "./state-upgrade-receipts.js";

type UpgradeOp = {
  live: string;
  next?: string;
  kind: "replace" | "add" | "remove";
};

type UpgradePlan = { appVersion?: string; ops?: UpgradeOp[] };

type HistoricalPlanInspection =
  | { kind: "readable"; dir: string; planPath: string; appVersion: string }
  | { kind: "unreadable"; dir: string; planPath: string; reason: string };

const MANUAL_OFFLINE_RECOVERY_DOC =
  "docs/cli/doctor/sqlite-maintenance.md#historical-upgrade-plan-recovery";

function inspectHistoricalPlanWorkDir(workDir: string): HistoricalPlanInspection | undefined {
  const planPath = path.join(workDir, "plan.json");
  let entryStat: fs.Stats | undefined;
  try {
    entryStat = fs.lstatSync(workDir, { throwIfNoEntry: false });
  } catch (error) {
    return {
      kind: "unreadable",
      dir: workDir,
      planPath,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (!entryStat || entryStat.isFile()) {
    return undefined;
  }
  if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
    return {
      kind: "unreadable",
      dir: workDir,
      planPath,
      reason: "upgrade work entry is not a regular directory",
    };
  }
  let stat: fs.Stats | undefined;
  try {
    stat = fs.lstatSync(planPath, { throwIfNoEntry: false });
  } catch (error) {
    return {
      kind: "unreadable",
      dir: workDir,
      planPath,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  if (!stat) {
    return undefined;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) {
    return {
      kind: "unreadable",
      dir: workDir,
      planPath,
      reason: "plan.json is present but not a regular file",
    };
  }
  let raw: string;
  try {
    raw = fs.readFileSync(planPath, "utf8");
  } catch (error) {
    return {
      kind: "unreadable",
      dir: workDir,
      planPath,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  try {
    // SAFETY: shipped writePlan is the writer of this historical file format.
    const parsed = JSON.parse(raw) as UpgradePlan | null;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.ops)) {
      return {
        kind: "unreadable",
        dir: workDir,
        planPath,
        reason: "plan.json does not contain a valid ops array",
      };
    }
    return {
      kind: "readable",
      dir: workDir,
      planPath,
      appVersion: typeof parsed.appVersion === "string" ? parsed.appVersion : "unknown",
    };
  } catch (error) {
    return {
      kind: "unreadable",
      dir: workDir,
      planPath,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

export function inspectPendingHistoricalUpgradePlanHold(stateDir: string): string | undefined {
  try {
    fs.lstatSync(stateDir);
  } catch (error) {
    if (hasErrnoCode(error, "ENOENT")) {
      return undefined;
    }
    return `HOLD: Cannot inspect ${stateDir} for historical interrupted state upgrade plans (${error instanceof Error ? error.message : String(error)}). Activation stays stopped; see ${MANUAL_OFFLINE_RECOVERY_DOC}.`;
  }
  let entries: string[];
  try {
    entries = fs.readdirSync(stateDir);
  } catch (error) {
    return `HOLD: Cannot inspect ${stateDir} for historical interrupted state upgrade plans (${error instanceof Error ? error.message : String(error)}). Activation stays stopped; see ${MANUAL_OFFLINE_RECOVERY_DOC}.`;
  }
  const findings: HistoricalPlanInspection[] = [];
  for (const entry of entries.toSorted()) {
    if (!entry.startsWith(UPGRADE_WORK_PREFIX)) {
      continue;
    }
    const workDir = path.join(stateDir, entry);
    const inspected = inspectHistoricalPlanWorkDir(workDir);
    if (inspected) {
      findings.push(inspected);
    }
  }
  if (findings.length === 0) {
    return undefined;
  }
  const described = findings
    .map((item) =>
      item.kind === "readable"
        ? `${item.dir} (appVersion=${item.appVersion})`
        : `${item.planPath} (unreadable: ${item.reason})`,
    )
    .join(", ");
  return `HOLD: Historical interrupted copy-and-swap state upgrade plan(s) found (${described}). In-product live database replacement is disabled for this pilot; activation stays stopped with all cached handles untouched and all plan/recovery files preserved. Stop and inhibit relaunch of ALL state-directory users and follow ${MANUAL_OFFLINE_RECOVERY_DOC}.`;
}

/** Shared admission choke point: refuse if the selected state root holds a historical upgrade plan or cannot be inspected. */
export function assertNoPendingHistoricalUpgradePlanHold(
  env: NodeJS.ProcessEnv = process.env,
): void {
  const historicalHold = inspectPendingHistoricalUpgradePlanHold(
    path.resolve(resolveStateDir(env)),
  );
  if (historicalHold) {
    throw new Error(historicalHold);
  }
}

/** Refuse prior historical copy-and-swap plans before config guards or SQL-based owner inspection. */
export async function replayInterruptedStateUpgrade(
  _env: NodeJS.ProcessEnv,
  stateDir: string,
  _log: { info: (message: string) => void },
): Promise<void> {
  const historicalHold = inspectPendingHistoricalUpgradePlanHold(stateDir);
  if (historicalHold) {
    throw new Error(historicalHold);
  }
}
