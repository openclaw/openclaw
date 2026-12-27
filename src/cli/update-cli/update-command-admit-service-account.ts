import os from "node:os";
import path from "node:path";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import {
  findSystemdServiceAccountMismatch,
  type SystemdServiceAccountMismatch,
} from "../../daemon/service-inspection-error.js";
import { gatewayServiceCommandMatchesRoot } from "../../daemon/service-layout.js";
import { findInstalledSystemdGatewayScope } from "../../daemon/systemd-scope.js";
import { readSystemdServiceExecStart } from "../../daemon/systemd-service-files.js";
import { parseRegistryNpmSpec } from "../../infra/npm-registry-spec.js";
import type { UpdateAdmissionContext } from "../../infra/update-admission-contract.js";
import { channelToNpmTag } from "../../infra/update-channels.js";
import { globalInstallArgs } from "../../infra/update-global.js";
import { resolveNpmGlobalPrefixLayoutFromGlobalRoot } from "../../infra/update-npm-prefix.js";
import { hasCommandProcessCleanupError } from "../../process/exec-result.js";
import { quoteCliArg } from "../quote-cli-arg.js";

const SYSTEM_SERVICE_UPDATE_DOCS =
  "https://docs.openclaw.ai/install/updating#linux-system-service-run-by-another-account";

const getInspectionTimeoutMs = () =>
  resolveTimeoutMs("cli.update-command-admit-service-account.inspection", 10_000);

export async function inspectSystemServiceAccountForAdmission(params: {
  env: NodeJS.ProcessEnv;
  root: string;
  installation: UpdateAdmissionContext["installation"];
  target: UpdateAdmissionContext["target"];
}): Promise<{ message: string; nextAction: string } | undefined> {
  const mismatch = await findSystemServiceAccountMismatch(params);
  if (!mismatch) {
    return undefined;
  }
  return formatSystemServiceAccountRefusal(params, mismatch);
}

export function formatSystemServiceAccountRefusal(
  params: {
    root: string;
    installation: Pick<UpdateAdmissionContext["installation"], "packageManager" | "globalRoot">;
    target: Pick<UpdateAdmissionContext["target"], "spec" | "source" | "tag" | "channel">;
  },
  mismatch: SystemdServiceAccountMismatch,
): { message: string; nextAction: string } {
  const unit = quoteCliArg(mismatch.unitName);
  const globalRoot = params.installation.globalRoot ?? path.dirname(params.root);
  const prefix =
    params.installation.packageManager === "npm" && path.isAbsolute(globalRoot)
      ? resolveNpmGlobalPrefixLayoutFromGlobalRoot(globalRoot)?.prefix
      : undefined;
  let install: string | undefined;
  if (prefix) {
    const requested = params.target.spec.trim();
    const spec =
      params.target.source === "artifact"
        ? path.isAbsolute(requested)
          ? requested
          : undefined
        : parseRegistryNpmSpec(
            !requested || requested === "openclaw"
              ? `openclaw@${params.target.tag?.trim() || channelToNpmTag(params.target.channel)}`
              : requested.includes("@")
                ? requested
                : `openclaw@${requested}`,
          )?.raw;
    if (spec) {
      try {
        install = ["sudo", ...globalInstallArgs("npm", spec, params.root, prefix)]
          .map(quoteCliArg)
          .join(" ");
      } catch {}
    }
  }
  const nextAction = install
    ? `Run sudo systemctl stop ${unit} && ${install} && (sudo systemctl reset-failed ${unit} || true) && sudo systemctl start ${unit}. Follow the backup and ownership-repair instructions at ${SYSTEM_SERVICE_UPDATE_DOCS}.`
    : `Run sudo systemctl stop ${unit}; follow ${SYSTEM_SERVICE_UPDATE_DOCS} to install the requested package with its owning package manager and prefix; then run sudo systemctl start ${unit}.`;
  return {
    message: `Gateway service ${mismatch.unitName} runs as ${mismatch.serviceUser || "root"}, but this update runs as ${os.userInfo().username}; the candidate cannot check that account's state. ${nextAction}`,
    nextAction,
  };
}

// Root updating a system unit that runs as another account replaces its package in place.
export async function findSystemServicePackageUnit(env: NodeJS.ProcessEnv, root: string) {
  if (process.geteuid?.() !== 0) {
    return undefined;
  }
  const unit = await findSystemServiceAccountMismatch({ env, root });
  return unit?.serviceUser && !["root", "0"].includes(unit.serviceUser) ? unit : undefined;
}

async function findSystemServiceAccountMismatch(params: {
  env: NodeJS.ProcessEnv;
  root: string;
}): Promise<SystemdServiceAccountMismatch | undefined> {
  if (process.platform !== "linux") {
    return undefined;
  }
  const skipped: SystemdServiceAccountMismatch[] = [];
  const candidates: SystemdServiceAccountMismatch[] = [];
  try {
    const target = await findInstalledSystemdGatewayScope(params.env, {
      timeoutMs: getInspectionTimeoutMs(),
      onAccountMismatch: (mismatch) => skipped.push(mismatch),
    });
    if (target?.scope === "system") {
      await readSystemdServiceExecStart(params.env, {
        systemdReadTarget: target,
        requireEffective: true,
        timeoutMs: getInspectionTimeoutMs(),
      });
    } else if (!target) {
      candidates.push(...skipped);
    }
  } catch (error) {
    if (hasCommandProcessCleanupError(error)) {
      throw error;
    }
    const mismatch = findSystemdServiceAccountMismatch(error);
    if (mismatch) {
      candidates.push(mismatch);
    }
  }
  for (const mismatch of candidates) {
    const runsThisInstallation = await gatewayServiceCommandMatchesRoot(params.root, {
      programArguments: mismatch.programArguments,
      workingDirectory: mismatch.workingDirectory,
    });
    if (
      runsThisInstallation === true ||
      (runsThisInstallation === null &&
        !skipped.includes(mismatch) &&
        process.geteuid?.() === 0 &&
        mismatch.serviceUser !== "" &&
        mismatch.serviceUser !== "root" &&
        mismatch.serviceUser !== "0")
    ) {
      return mismatch;
    }
  }
  return undefined;
}
