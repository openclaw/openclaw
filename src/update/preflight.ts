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
import { isBunRuntime } from "../daemon/runtime-binary.js";
import { resolveBunRuntimeInfo } from "../daemon/runtime-paths.js";
import { findPinnedGatewayReleaseEntry } from "../daemon/service-layout.js";
import { resolveServiceAccountName } from "../daemon/systemd-service-account-command.js";
import { readSystemdServiceCommandLocation } from "../daemon/systemd-service-files.js";
import { hasErrnoCode, ignoreMissingPath } from "../infra/errno.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveNpmCommand } from "../infra/npm-command.js";
import { gitCleanCheckArgs } from "../infra/update-runner-git-commands.js";
import { ignoreNonCleanupCommandError } from "../process/exec-result.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { shellEscape } from "../shared/shell-quote.js";
import {
  parsePackageOpenClawSchemaVersions,
  type OpenClawSchemaVersions,
} from "../state/openclaw-schema-versions.js";
import { withUpdateNodePath } from "./npm.js";
import type { UpdateTarget } from "./target.js";

export type PreflightResult = { ok: true } | { ok: false; reason: string; message: string };

async function existingAncestor(file: string): Promise<string> {
  for (let current = file; ; current = path.dirname(current)) {
    try {
      await fs.access(current);
      return current;
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT") || path.dirname(current) === current) {
        throw error;
      }
    }
  }
}

/** Check the install command before resolving a target that may itself require npm. */
export async function checkNodeNpm(
  npm: string,
  node: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) {
  const command = [npm, "--version"];
  let detail: string;
  try {
    const result = await runCommandWithTimeout(command, {
      baseEnv: withUpdateNodePath(node, env),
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
    message: `The updater could not run npm at ${npm}. Install npm alongside the Node.js used by the Gateway or provide a working npm on the Gateway service PATH, then retry.`,
    detail: `${command.join(" ")}: ${detail}`,
  };
}

export async function preflight(params: {
  target: UpdateTarget;
  runningRoot: string;
  /** On the first package-to-Git switch, local edits belong to the source checkout. */
  checkoutToCheck?: string;
  prefix: string;
  node?: string;
  env?: NodeJS.ProcessEnv;
  statfs?: (file: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;
}): Promise<PreflightResult> {
  const env = params.env ?? process.env;
  const refuse = (reason: string, message: string): PreflightResult => ({
    ok: false,
    reason,
    message,
  });
  let reason = "prefix-not-writable";
  try {
    const ancestor = await existingAncestor(params.prefix);
    reason = "unsupported-install";
    const realInstallPath = await fs.realpath(await existingAncestor(params.runningRoot));
    if (env.IN_NIX_SHELL || /(?:^|[\\/])nix[\\/]store[\\/]/u.test(realInstallPath)) {
      return refuse("nix-install", "This installation belongs to Nix. Update it with Nix instead.");
    }
    if (/(?:^|[\\/])(?:Cellar|Homebrew)[\\/]/u.test(realInstallPath)) {
      return refuse(
        "homebrew-install",
        "This installation belongs to Homebrew. Run brew upgrade openclaw instead.",
      );
    }
    if (process.platform === "linux") {
      // Only a positive pin refuses: a missing manager or opaque launcher is not evidence.
      reason = "service-pins-release";
      const location = await readSystemdServiceCommandLocation(env).catch(
        ignoreNonCleanupCommandError,
      );
      if (location?.kind === "command") {
        const pinned = await findPinnedGatewayReleaseEntry(
          location.command,
          path.join(params.prefix, "releases"),
        );
        if (pinned) {
          return refuse(
            reason,
            `The effective ExecStart of ${location.command.sourcePath ?? "the Gateway unit"} starts ${pinned} directly. In the unit or its drop-in, restore the absolute path to ${path.join(params.prefix, "openclaw-launcher.mjs")} (expand ~ if shown). Keep the runtime and Gateway arguments. Reload the systemd manager and retry the update. Nothing was staged and no restart was requested.`,
          );
        }
      }
    }
    reason = "prefix-not-writable";
    await fs.access(ancestor, constants.W_OK);
    const node = params.node ?? process.execPath;
    const bun = isBunRuntime(node) || (node === process.execPath && process.versions.bun);
    if (params.target.kind === "git" || bun) {
      reason = "missing-tool";
      const tool = params.target.kind === "git" ? "git" : "npm";
      const result = await runCommandWithTimeout(
        tool === "npm" ? resolveNpmCommand(["--version"]) : [tool, "--version"],
        { env, timeoutMs: 10_000, killProcessTree: true },
      );
      if (result.code !== 0) {
        return refuse(
          reason,
          `Required tool ${tool} is unavailable. Install it and retry the update.`,
        );
      }
    }
    if (params.target.kind === "git") {
      // The release builds from the commit; local edits would silently stop running.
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
        // A rolled-back linked source keeps the forwarding marker written by this owner.
        // Never exempt a tracked edit or a marker naming another installation.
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
    let engine: string | undefined;
    let schemaVersions: OpenClawSchemaVersions | undefined =
      params.target.kind === "package" ? params.target.schemaVersions : undefined;
    if (params.target.kind === "package" && params.target.engines) {
      engine = params.target.engines.node;
    } else {
      reason = "target-metadata-unavailable";
      const metadata = await runCommandWithTimeout(
        params.target.kind === "git"
          ? ["git", "-C", params.target.checkout, "show", `${params.target.sha}:package.json`]
          : resolveNpmCommand(["view", params.target.spec, "engines", "--json"]),
        { env, timeoutMs: 30_000, killProcessTree: true },
      );
      if (metadata.code !== 0) {
        return refuse(
          reason,
          metadata.stderr.slice(-8192) || "Could not read the target's Node requirements.",
        );
      }
      const parsed: { engines?: { node?: string }; node?: string } = JSON.parse(
        metadata.stdout || "{}",
      );
      engine = params.target.kind === "git" ? parsed.engines?.node : parsed.node;
      if (params.target.kind === "git") {
        schemaVersions = parsePackageOpenClawSchemaVersions(parsed);
      }
    }
    if (bun) {
      reason = "bun-runtime-unsupported";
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
      const runtime = await runCommandWithTimeout([node, "--version"], {
        env,
        timeoutMs: 10_000,
        killProcessTree: true,
      });
      if (
        runtime.code !== 0 ||
        (engine && !satisfies(runtime.stdout.trim(), engine, { includePrerelease: true }))
      ) {
        return refuse(
          "node-engine-mismatch",
          `The new release requires Node ${engine ?? "(unavailable)"}; the service uses ${runtime.stdout.trim() || node}. Upgrade the service's Node and retry.`,
        );
      }
    }
    if (schemaVersions) {
      reason = "database-schema-preflight";
      const context = await captureTargetDatabaseSchemaContext(env);
      const schemas = await checkTargetDatabaseSchemasForContexts(schemaVersions, [context]);
      if (hasSchemaRefusal(schemas)) {
        return refuse(reason, formatSchemaRefusalLines(schemas).join("\n"));
      }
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
    if (
      (reason === "prefix-not-writable" || reason === "disk-space-unavailable") &&
      (hasErrnoCode(error, "EACCES") ||
        hasErrnoCode(error, "EPERM") ||
        hasErrnoCode(error, "EROFS"))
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
      } catch {
        // Preserve the original permission failure if ownership cannot be inspected.
      }
    }
    return refuse(reason, formatErrorMessage(error));
  }
}
