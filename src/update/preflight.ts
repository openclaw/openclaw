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
import type { UpdateTarget } from "./target.js";

export type PreflightResult = { ok: true } | { ok: false; reason: string; message: string };

async function existingAncestor(file: string): Promise<string> {
  for (let current = file; ; current = path.dirname(current)) {
    // The filesystem root is returned unchecked; a missing root fails at the caller's realpath.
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

const SERVICE_PIN_REASON = "service-pins-release";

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
        reason: SERVICE_PIN_REASON,
        message: `The effective ExecStart of ${command.sourcePath ?? "the Gateway unit"} starts ${pinned} directly. In the unit or its drop-in, restore the absolute path to ${path.join(prefix, "openclaw-launcher.mjs")} (expand ~ if shown). Keep the runtime and Gateway arguments. Reload the systemd manager and retry the update. Nothing was staged and no restart was requested.`,
      }
    : undefined;
}

export async function checkNodeEngine(
  node: string,
  engine: string | undefined,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string | undefined> {
  const options = { baseEnv: env, timeoutMs, killProcessTree: true };
  const runtime = await runCommandWithTimeout([node, "--version"], options);
  const version = runtime.stdout.trim();
  return runtime.code === 0 && (!engine || satisfies(version, engine, { includePrerelease: true }))
    ? undefined
    : `The new release requires Node ${engine ?? "(unavailable)"}; the service uses ${version || node}. Upgrade the service's Node and retry.`;
}

export async function preflight(params: {
  target: UpdateTarget;
  prepared?: boolean;
  runningRoot: string;
  checkoutToCheck?: string;
  prefix: string;
  node?: string;
  env?: NodeJS.ProcessEnv;
  statfs?: (file: string) => Promise<{ bavail: number | bigint; bsize: number | bigint }>;
}): Promise<PreflightResult> {
  const env = params.env ?? process.env;
  const refuse = (reason: string, message: string) => ({ ok: false as const, reason, message });
  const run = (argv: string[], timeoutMs = 30_000) =>
    runCommandWithTimeout(argv, { env, timeoutMs, killProcessTree: true });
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
    reason = SERVICE_PIN_REASON;
    const pin = await checkGatewayReleasePin(params.prefix, env);
    if (pin) {
      return { ok: false, ...pin };
    }
    reason = "prefix-not-writable";
    await fs.access(ancestor, constants.W_OK);
    const node = params.node ?? process.execPath;
    const bun = runsOnBun(node);
    if (params.target.kind === "git" || bun) {
      reason = "missing-tool";
      const tool = params.target.kind === "git" ? "git" : "npm";
      const argv = tool === "npm" ? resolveNpmCommand(["--version"]) : [tool, "--version"];
      const result = await run(argv, 10_000);
      if (result.code !== 0) {
        return refuse(
          reason,
          `Required tool ${tool} is unavailable. Install it and retry the update.`,
        );
      }
    }
    if (params.target.kind === "git") {
      reason = "dirty";
      const checkout = params.checkoutToCheck ?? params.runningRoot;
      const status = await run(gitCleanCheckArgs(checkout));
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
    let engine = params.target.engines?.node;
    if (params.target.kind === "package" && !params.target.engines) {
      reason = "target-metadata-unavailable";
      const argv = resolveNpmCommand(["view", params.target.spec, "engines", "--json"]);
      const metadata = await run(argv);
      if (metadata.code !== 0) {
        return refuse(
          reason,
          metadata.stderr.slice(-8192) || "Could not read the target's Node requirements.",
        );
      }
      const parsed: { node?: string } = JSON.parse(metadata.stdout || "{}");
      engine = parsed.node;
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
      const mismatch = await checkNodeEngine(node, engine, env, 10_000);
      if (mismatch) {
        return refuse("node-engine-mismatch", mismatch);
      }
    }
    if (params.target.schemaVersions) {
      reason = "database-schema-preflight";
      const context = await captureTargetDatabaseSchemaContext(env);
      const schemas = await checkTargetDatabaseSchemasForContexts(params.target.schemaVersions, [
        context,
      ]);
      if (hasSchemaRefusal(schemas)) {
        return refuse(reason, formatSchemaRefusalLines(schemas).join("\n"));
      }
    }
    reason = "disk-space-unavailable";
    const stat = await (params.statfs ?? fs.statfs)(ancestor);
    const copies = params.prepared ? 1 : 2;
    if (BigInt(stat.bavail) * BigInt(stat.bsize) < BigInt(copies) * 700n * 1024n * 1024n) {
      return refuse(
        "insufficient-install-space",
        `The update needs at least ${copies * 0.7} GB free on the installation filesystem.`,
      );
    }
    return { ok: true };
  } catch (error) {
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
