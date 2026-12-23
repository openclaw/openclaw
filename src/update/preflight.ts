import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { satisfies } from "semver";
import {
  captureTargetDatabaseSchemaContext,
  checkTargetDatabaseSchemasForContexts,
  formatSchemaRefusalLines,
  hasSchemaRefusal,
} from "../cli/update-cli/schema-preflight.js";
import { projectLegacyConfigForUpdateAdmission } from "../commands/doctor-automatic-heartbeat-repair.js";
import { resolveStateDir } from "../config/paths.js";
import { isBunRuntime } from "../daemon/runtime-binary.js";
import { resolveBunRuntimeInfo } from "../daemon/runtime-paths.js";
import { findPinnedGatewayReleaseEntry } from "../daemon/service-layout.js";
import { resolveServiceAccountName } from "../daemon/systemd-service-account-command.js";
import { readSystemdServiceCommandLocation } from "../daemon/systemd-service-files.js";
import { hasErrnoCode, ignoreMissingPath } from "../infra/errno.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveNpmCommand } from "../infra/npm-command.js";
import { UpdatePreMutationError } from "../infra/update-pre-mutation-error.js";
import { gitCleanCheckArgs } from "../infra/update-runner-git-commands.js";
import { ignoreNonCleanupCommandError } from "../process/exec-result.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { shellEscape } from "../shared/shell-quote.js";
import { withArtifactPreservingStateReads } from "../state/artifact-preserving-state-reads.js";
import { inspectPendingHistoricalUpgradePlanHold } from "../state/state-upgrade-replay.js";
import type { UpdateTarget } from "./target.js";

export type PreflightResult = { ok: true } | { ok: false; reason: string; message: string };

async function existingAncestor(file: string): Promise<string> {
  for (let current = file; ; current = path.dirname(current)) {
    if (
      path.dirname(current) === current ||
      (await fs.access(current).then(() => true, ignoreMissingPath))
    ) {
      return current;
    }
  }
}

export const runsOnBun = (node: string): boolean =>
  isBunRuntime(node) || (node === process.execPath && Boolean(process.versions.bun));

export async function checkNodeEngine(
  node: string,
  engine: string | undefined,
  envOptions: { env: NodeJS.ProcessEnv } | { baseEnv: NodeJS.ProcessEnv },
  timeoutMs: number,
): Promise<string | undefined> {
  const options = { ...envOptions, timeoutMs, killProcessTree: true };
  const runtime = await runCommandWithTimeout([node, "--version"], options);
  const version = runtime.stdout.trim();
  return runtime.code === 0 && (!engine || satisfies(version, engine, { includePrerelease: true }))
    ? undefined
    : `The new release requires Node ${engine ?? "(unavailable)"}; the service uses ${version || node}. Upgrade the service's Node and retry.`;
}

export async function checkNodeNpm(npm: string, env: NodeJS.ProcessEnv, timeoutMs: number) {
  const command = [npm, "--version"];
  let detail: string;
  try {
    const result = await runCommandWithTimeout(command, {
      baseEnv: { ...env, PATH: `${path.dirname(npm)}${path.delimiter}${env.PATH ?? ""}` },
      timeoutMs,
      killProcessTree: true,
    });
    if (result.code === 0) {
      return null;
    }
    detail = `exit ${result.code ?? result.termination}`;
  } catch (error) {
    detail = formatErrorMessage(error);
  }
  return {
    message: `The updater could not run npm at ${npm}. Install npm alongside the Node.js used by the Gateway, then retry.`,
    detail: `${command.join(" ")}: ${detail}`,
  };
}

export async function checkGatewayReleasePin(prefix: string, env: NodeJS.ProcessEnv) {
  const location =
    process.platform === "linux"
      ? await readSystemdServiceCommandLocation(env).catch(ignoreNonCleanupCommandError)
      : undefined;
  if (location?.kind !== "command") {
    return undefined;
  }
  const { command } = location;
  const pinned = await findPinnedGatewayReleaseEntry(command, path.join(prefix, "releases"));
  return pinned
    ? {
        reason: "service-pins-release",
        message: `The effective ExecStart of ${command.sourcePath ?? "the Gateway unit"} starts ${pinned} directly. In the unit or its drop-in, restore the absolute path to ${path.join(prefix, "openclaw-launcher.mjs")} (expand ~ if shown). Keep the runtime and Gateway arguments. Reload the systemd manager and retry the update. Nothing was staged and no restart was requested.`,
      }
    : undefined;
}

export async function preflight(params: {
  target: UpdateTarget;
  runningRoot: string;
  checkoutToCheck?: string;
  prefix: string;
  node?: string;
  env?: NodeJS.ProcessEnv;
  onStep?: (status: "in_progress" | "completed" | "failed", detail?: string) => Promise<void>;
  statfs?: (file: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;
}): Promise<PreflightResult> {
  const env = params.env ?? process.env;
  const refuse = (reason: string, message: string) => ({ ok: false as const, reason, message });
  const historicalHold = inspectPendingHistoricalUpgradePlanHold(
    path.resolve(resolveStateDir(env)),
  );
  if (historicalHold) {
    return refuse("historical-upgrade-plan-hold", historicalHold);
  }
  let reason = "prefix-not-writable";
  try {
    const ancestor = await existingAncestor(params.prefix);
    reason = "unsupported-install";
    const realInstallPath = await fs.realpath(await existingAncestor(params.runningRoot));
    if (env.OPENCLAW_NIX_MODE === "1" || /(?:^|[\\/])nix[\\/]store[\\/]/u.test(realInstallPath)) {
      return refuse("nix-install", "This installation belongs to Nix. Update it with Nix instead.");
    }
    if (/(?:^|[\\/])(?:Cellar|Homebrew)[\\/]/u.test(realInstallPath)) {
      return refuse(
        "homebrew-install",
        "This installation belongs to Homebrew. Run brew upgrade openclaw instead.",
      );
    }
    reason = "prefix-not-writable";
    await fs.access(ancestor, constants.W_OK);
    const node = params.node ?? process.execPath;
    const bun = runsOnBun(node);
    if (bun && params.target.kind === "package") {
      reason = "missing-tool";
      const npm = await runCommandWithTimeout(resolveNpmCommand(["--version"]), {
        env,
        timeoutMs: 10_000,
        killProcessTree: true,
      });
      if (npm.code !== 0) {
        return refuse(reason, "Required tool npm is unavailable. Install it and retry the update.");
      }
    }
    if (params.target.kind === "git") {
      reason = "dirty";
      const checkout = params.checkoutToCheck ?? params.runningRoot;
      const status = await runCommandWithTimeout(gitCleanCheckArgs(checkout), {
        env,
        timeoutMs: 30_000,
        killProcessTree: true,
      });
      let changes = status.stdout.trim().split("\n").filter(Boolean);
      if (changes.includes("?? .openclaw-launcher")) {
        const marker = await fs
          .readFile(path.join(checkout, ".openclaw-launcher"), "utf8")
          .catch(ignoreMissingPath);
        if (marker === `${path.join(params.prefix, "openclaw-launcher.mjs")}\n`) {
          changes = changes.filter((line) => line !== "?? .openclaw-launcher");
        }
      }
      if (status.code !== 0 || changes.length > 0) {
        return refuse(
          reason,
          "This checkout has local changes. Commit your changes and retry, or run `openclaw triage` for help.",
        );
      }
    }
    const engine = params.target.engines?.node;
    reason = bun ? "bun-runtime-unsupported" : "node-engine-mismatch";
    if (bun) {
      const runtime = await resolveBunRuntimeInfo(node, env);
      if (runtime.status === "probe-failed") {
        throw runtime.error;
      }
      if (runtime.status !== "supported") {
        return refuse(
          reason,
          runtime.sqliteSelectionError ?? "Bun 1.4.4+ with WAL-reset-safe node:sqlite is required.",
        );
      }
    } else {
      const mismatch = await checkNodeEngine(node, engine, { env }, 10_000);
      if (mismatch) {
        return refuse(reason, mismatch);
      }
    }
    const versions = params.target.schemaVersions;
    if (versions) {
      reason = "database-schema-preflight";
      await params.onStep?.("in_progress");
      let checked = 0;
      const progress = async (total: number) => {
        if (++checked % Math.ceil(total / 10) === 0) {
          await params.onStep?.("in_progress", `${checked} checked`);
        }
      };
      const context = await withArtifactPreservingStateReads(() =>
        captureTargetDatabaseSchemaContext(env, {
          validateConfigForAdmission: (config) =>
            projectLegacyConfigForUpdateAdmission(config, env, false),
        }),
      );
      const schemas = await checkTargetDatabaseSchemasForContexts(versions, [context], progress);
      if (hasSchemaRefusal(schemas)) {
        await params.onStep?.("failed");
        return refuse(reason, formatSchemaRefusalLines(schemas).join("\n"));
      }
      await params.onStep?.("completed", checked ? `${checked} checked` : undefined);
    }
    reason = "disk-space-unavailable";
    const stat = await (params.statfs ?? fs.statfs)(ancestor);
    if (BigInt(stat.bavail) * BigInt(stat.bsize) < 2n * 700n * 1024n * 1024n) {
      return refuse(
        "insufficient-install-space",
        "The update needs at least 1.4 GB free on the installation filesystem.",
      );
    }
    return { ok: true };
  } catch (error) {
    reason = error instanceof UpdatePreMutationError ? error.reason : reason;
    if (
      (reason === "prefix-not-writable" || reason === "disk-space-unavailable") &&
      ["EACCES", "EPERM", "EROFS"].some((code) => hasErrnoCode(error, code))
    ) {
      try {
        const ancestor = await fs.realpath(await existingAncestor(params.prefix));
        let message = `'${ancestor}' is not writable; check its permissions or read-only filesystem.`;
        if (hasErrnoCode(error, "EROFS")) {
          message = `'${ancestor}' is on a read-only filesystem.`;
        } else if (process.platform !== "win32") {
          const owner = await fs.stat(ancestor);
          const user = os.userInfo();
          if (owner.uid === user.uid) {
            message = `'${ancestor}' is owned by you but not writable; check its permissions or read-only filesystem.`;
          } else if (user.uid !== 0 && owner.uid !== 0) {
            const account = await resolveServiceAccountName(String(owner.uid)).catch(
              () => `uid ${owner.uid}`,
            );
            message = `'${ancestor}' is owned by ${account}; update as that user, or run sudo openclaw update.`;
          } else if (user.uid !== 0) {
            const home = await fs.realpath(user.homedir).catch(() => null);
            const relative =
              home && home !== path.parse(home).root && path.relative(home, ancestor);
            const outsideHome =
              !relative || relative === ".." || relative.startsWith(`..${path.sep}`);
            message = outsideHome
              ? `The installation at '${ancestor}' is owned by root. Run: sudo openclaw update`
              : `Files in '${ancestor}' are not writable by ${user.username}. Fix ownership with: sudo chown -R ${shellEscape(user.username)} ${shellEscape(ancestor)}. Then retry the update.`;
          }
        }
        return refuse("prefix-not-writable", message);
      } catch {}
    }
    return refuse(reason, formatErrorMessage(error));
  }
}
