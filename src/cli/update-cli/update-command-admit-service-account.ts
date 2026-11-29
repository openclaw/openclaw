import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  findSystemdServiceAccountMismatch,
  type SystemdServiceAccountMismatch,
} from "../../daemon/service-inspection-error.js";
import { gatewayServiceCommandMatchesRoot } from "../../daemon/service-layout.js";
import { findInstalledSystemdGatewayScope } from "../../daemon/systemd-scope.js";
import { readSystemdServiceExecStart } from "../../daemon/systemd-service-files.js";
import type { UpdateAdmissionContext } from "../../infra/update-admission-contract.js";
import { hasCommandProcessCleanupError } from "../../process/exec-result.js";
import { shellEscape } from "../../shared/shell-quote.js";

const SYSTEM_SERVICE_UPDATE_DOCS =
  "https://docs.openclaw.ai/install/updating#linux-system-service-run-by-another-account";

const INSPECTION_TIMEOUT_MS = 10_000;

// Default sudo secure_path directories: a Node elsewhere (nvm, /opt) leaves `sudo npm` unresolved.
const SUDO_PATH_NODE_DIRS = new Set(["/usr/local/bin", "/usr/bin", "/bin"]);

/** Shipped drivers must not check another account's state from their candidate process. */
export async function inspectSystemServiceAccountForAdmission(params: {
  env: NodeJS.ProcessEnv;
  root: string;
  context: UpdateAdmissionContext;
  candidateVersion: string;
}): Promise<{ message: string; nextAction: string } | undefined> {
  const mismatch = await findSystemServiceAccountMismatch(params);
  if (!mismatch) {
    return undefined;
  }
  const invoker = os.userInfo();
  // Print a command only for a registry update of a root-owned npm global package that root's
  // sudo npm can reach, and only when the operator did not defer the restart.
  const prefix = path.resolve(params.root, "../../..");
  const packageRoot =
    invoker.uid === 0 &&
    params.context.installation.packageManager === "npm" &&
    params.context.target.source === "registry" &&
    !params.context.request.noRestart &&
    params.root === path.join(prefix, "lib", "node_modules", "openclaw") &&
    SUDO_PATH_NODE_DIRS.has(path.dirname(process.execPath))
      ? await fs.lstat(params.root).catch(() => undefined)
      : undefined;
  // A Gateway that restarted into the half-written package can leave the unit start-limited.
  const unit = shellEscape(mismatch.unitName);
  return {
    message: `Gateway service ${mismatch.unitName} runs as ${mismatch.serviceUser || "root"}, but this update runs as ${invoker.username}; the candidate cannot check that account's state.`,
    nextAction: `This installed updater cannot safely update another account's state. ${
      packageRoot?.isDirectory() && packageRoot.uid === 0
        ? `After a verified backup as the service account (${SYSTEM_SERVICE_UPDATE_DOCS}), replace the package and restart the unit as root, and run the same line again if the install is interrupted: sudo npm install -g --prefix ${shellEscape(prefix)} --allow-scripts=openclaw openclaw@${params.candidateVersion} && sudo systemctl reset-failed ${unit} && sudo systemctl restart ${unit}`
        : `Follow the manual package replacement and ownership-repair instructions at ${SYSTEM_SERVICE_UPDATE_DOCS}.`
    }`,
  };
}

/** Match the selected system unit to this installation without opening either account's state. */
export async function findSystemServiceAccountMismatch(params: {
  env: NodeJS.ProcessEnv;
  root: string;
}): Promise<SystemdServiceAccountMismatch | undefined> {
  if (process.platform !== "linux") {
    return undefined;
  }
  // A custom-named unit is skipped by discovery when it runs as another account;
  // discovery reports it so the same observation can refuse here.
  const skipped: SystemdServiceAccountMismatch[] = [];
  const candidates: SystemdServiceAccountMismatch[] = [];
  try {
    const target = await findInstalledSystemdGatewayScope(params.env, {
      timeoutMs: INSPECTION_TIMEOUT_MS,
      onAccountMismatch: (mismatch) => skipped.push(mismatch),
    });
    if (target?.scope === "system") {
      await readSystemdServiceExecStart(params.env, {
        systemdReadTarget: target,
        requireEffective: true,
        timeoutMs: INSPECTION_TIMEOUT_MS,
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
    if (runsThisInstallation === true) {
      return mismatch;
    }
  }
  return undefined;
}
