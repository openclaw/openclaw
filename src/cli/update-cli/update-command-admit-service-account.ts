import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveStateDir } from "../../config/paths.js";
import {
  findSystemdServiceAccountMismatch,
  type SystemdServiceAccountMismatch,
} from "../../daemon/service-inspection-error.js";
import { gatewayServiceCommandMatchesRoot } from "../../daemon/service-layout.js";
import { findInstalledSystemdGatewayScope } from "../../daemon/systemd-scope.js";
import { readSystemdServiceExecStart } from "../../daemon/systemd-service-files.js";
import type { UpdateAdmissionContext } from "../../infra/update-admission-contract.js";
import { UPDATE_RUN_TEXT_LIMIT } from "../../infra/update-run-limits.js";
import { redactSupportString } from "../../logging/diagnostic-support-redaction.js";
import { hasCommandProcessCleanupError } from "../../process/exec-result.js";
import { shellEscape } from "../../shared/shell-quote.js";

const SYSTEM_SERVICE_UPDATE_DOCS =
  "https://docs.openclaw.ai/install/updating#linux-system-service-run-by-another-account";

const INSPECTION_TIMEOUT_MS = 10_000;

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
  const prefix = path.resolve(params.root, "../../..");
  // A Gateway that restarted into the half-written package can leave the unit start-limited.
  const unit = shellEscape(mismatch.unitName);
  // sudo's secure_path may omit the running Node's directory, so npm gets that PATH itself.
  const nodeDir = path.dirname(process.execPath);
  const npmPath = shellEscape(`PATH=${nodeDir}:/usr/sbin:/usr/bin:/sbin:/bin`);
  const refusal = "This installed updater cannot safely update another account's state.";
  const withCommand = `${refusal} After a verified backup as the service account (${SYSTEM_SERVICE_UPDATE_DOCS}), replace the package and restart the unit as root, and run the same line again if the install is interrupted: sudo env ${npmPath} npm install -g --prefix ${shellEscape(prefix)} --allow-scripts=openclaw openclaw@${params.candidateVersion} && sudo systemctl reset-failed ${unit} && sudo systemctl restart ${unit}`;
  // Print it only for a registry update of a root-owned npm global package whose unit already runs
  // this root-protected Node and npm, with no registry the line could not carry, and only when the
  // shipped drivers' redaction and length limit print it unchanged.
  const certain =
    invoker.uid === 0 &&
    params.context.installation.packageManager === "npm" &&
    params.context.target.source === "registry" &&
    !params.context.request.noRestart &&
    params.root === path.join(prefix, "lib", "node_modules", "openclaw") &&
    mismatch.programArguments[0] === process.execPath &&
    !nodeDir.includes(":") &&
    !Object.keys(params.env).some((key) => /^npm_config_/iu.test(key)) &&
    redactSupportString(
      withCommand,
      { env: params.env, stateDir: resolveStateDir(params.env) },
      { maxLength: UPDATE_RUN_TEXT_LIMIT - 3, truncationSuffix: "..." },
    ) === withCommand &&
    (await fs.lstat(params.root).catch(() => undefined))?.isDirectory() === true &&
    (await isRootProtected(params.root)) &&
    (await isRootProtected(process.execPath)) &&
    (await isRootProtected(path.join(nodeDir, "npm")));
  return {
    message: `Gateway service ${mismatch.unitName} runs as ${mismatch.serviceUser || "root"}, but this update runs as ${invoker.username}; the candidate cannot check that account's state.`,
    nextAction: certain
      ? withCommand
      : `${refusal} Follow the manual package replacement and ownership-repair instructions at ${SYSTEM_SERVICE_UPDATE_DOCS}.`,
  };
}

/**
 * Root runs this path. Every directory and link the kernel traverses to reach it, including
 * directories only passed through by a symlink, must be root-owned; directories and the final
 * file must not be group- or other-writable.
 */
async function isRootProtected(file: string): Promise<boolean> {
  const rootDir = await fs.lstat(path.sep).catch(() => undefined);
  if (!path.isAbsolute(file) || !rootDir || rootDir.uid !== 0 || (rootDir.mode & 0o022) !== 0) {
    return false;
  }
  // Resolve like the kernel: one component at a time, `..` only against the link-free prefix.
  const pending = file.split(path.sep);
  let current: string = path.sep;
  for (let links = 0; pending.length > 0;) {
    const part = pending.shift() ?? "";
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, part);
    const stat = await fs.lstat(next).catch(() => undefined);
    if (!stat || stat.uid !== 0) {
      return false;
    }
    if (stat.isSymbolicLink()) {
      const target = await fs.readlink(next).catch(() => undefined);
      if (target === undefined || ++links > 40) {
        return false;
      }
      pending.unshift(...target.split(path.sep));
      if (path.isAbsolute(target)) {
        current = path.sep;
      }
    } else if ((stat.mode & 0o022) !== 0) {
      return false;
    } else {
      current = next;
    }
  }
  return true;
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
