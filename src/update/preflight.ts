import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  captureTargetDatabaseSchemaContext,
  checkTargetDatabaseSchemasForContexts,
  formatSchemaRefusalLines,
  hasSchemaRefusal,
} from "../cli/update-cli/schema-preflight.js";
import { isBunRuntime } from "../daemon/runtime-binary.js";
import { resolveBunRuntimeInfo } from "../daemon/runtime-paths.js";
import { resolveServiceAccountName } from "../daemon/systemd-service-account-command.js";
import { hasErrnoCode } from "../infra/errno.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveNpmCommand } from "../infra/npm-command.js";
import { gitCleanCheckArgs } from "../infra/update-runner-git-commands.js";
import { runCommandWithTimeout } from "../process/exec.js";
import { shellEscape } from "../shared/shell-quote.js";
import {
  parsePackageOpenClawSchemaVersions,
  type OpenClawSchemaVersions,
} from "../state/openclaw-schema-versions.js";
import { satisfiesTargetNodeEngine } from "./node-engine.js";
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

export async function preflight(params: {
  kind: UpdateTarget["kind"];
  target: UpdateTarget;
  runningRoot: string;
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
    reason = "prefix-not-writable";
    await fs.access(ancestor, constants.W_OK);
    reason = "missing-tool";
    // Git releases provision the target's pinned pnpm during preparation.
    const tools = params.kind === "git" ? ["git"] : ["npm"];
    for (const tool of tools) {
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
      const status = await runCommandWithTimeout(gitCleanCheckArgs(params.runningRoot), {
        env,
        timeoutMs: 30_000,
        killProcessTree: true,
      });
      let changes = status.stdout.trim().split("\n").filter(Boolean);
      if (changes.includes("?? .openclaw-launcher")) {
        const marker = await fs
          .readFile(path.join(params.runningRoot, ".openclaw-launcher"), "utf8")
          .catch((error: unknown) => {
            if (!hasErrnoCode(error, "ENOENT")) {
              throw error;
            }
            return undefined;
          });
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
    const node = params.node ?? process.execPath;
    if (isBunRuntime(node) || (node === process.execPath && process.versions.bun)) {
      reason = "bun-runtime-unsupported";
      const runtime = await resolveBunRuntimeInfo(node, env);
      if (runtime.status === "probe-failed") {
        throw runtime.error;
      }
      if (runtime.status !== "supported") {
        return refuse(
          reason,
          runtime.sqliteSelectionError ??
            runtime.capabilityError ??
            "Bun 1.4.4+ with supported node:sqlite is required.",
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
        (engine && !satisfiesTargetNodeEngine(runtime.stdout.trim(), engine))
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
    if (reason === "missing-tool" && params.kind === "package" && hasErrnoCode(error, "ENOENT")) {
      const bin = path.dirname(params.node ?? process.execPath);
      return refuse(
        reason,
        `The updater could not start npm. Install npm alongside Node.js in ${bin} and retry the update. The Gateway service may have a different PATH than your shell.`,
      );
    }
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
