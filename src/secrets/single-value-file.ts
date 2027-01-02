import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { extractErrorCode, formatErrorMessage } from "../infra/errors.js";
import { FsSafeError, readSecureFile, root, withTimeout } from "../infra/fs-safe.js";
import { shellEscape } from "../shared/shell-quote.js";
import { resolveUserPath } from "../utils.js";
import { describeUntrustedPosixPath } from "./trusted-plan-path.js";

export const DEFAULT_FILE_MAX_BYTES = 1024 * 1024;
export const DEFAULT_FILE_TIMEOUT_MS = 5_000;
const MAX_LINKS = 40;
const LINKED_FILE_REFUSALS = new Set(["symlink", "hardlink", "insecure-permissions", "not-owned"]);

function assertTrusted(target: string, stat: Stats, kind: "directory" | "file" | "symlink"): void {
  const failure = describeUntrustedPosixPath(stat, kind);
  if (failure) {
    const uid = process.getuid?.();
    const writable = failure.includes("writable");
    if (uid === 0 && !writable) {
      throw new Error(`${failure}: ${target}. Run OpenClaw as the user who owns it (${stat.uid})`);
    }
    const sudo = writable && stat.uid === uid ? "" : "sudo ";
    const command = writable ? "chmod go-w" : `chown -h ${uid}`;
    const run = `Run: ${sudo}${command} ${shellEscape(target)}`;
    const move = "Move the secret file to a folder that only you can change";
    const folderFix = writable ? `${move}, or restrict this one. ${run}` : move;
    const fix = kind === "directory" ? folderFix : run;
    throw new Error(`${failure}: ${target}. ${fix}`);
  }
}

async function resolveTrustedFile(filePath: string): Promise<string> {
  const { root: top } = path.parse(filePath);
  const pending = filePath.split(path.sep);
  let current = top;
  let links = 0;
  assertTrusted(top, await fs.lstat(top), "directory");
  for (let segment = pending.shift(); segment !== undefined; segment = pending.shift()) {
    if (segment === "" || segment === ".") {
      continue;
    }
    if (segment === "..") {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, segment);
    const stat = await fs.lstat(next);
    if (stat.isSymbolicLink()) {
      assertTrusted(next, stat, "symlink");
      links += 1;
      if (links > MAX_LINKS) {
        throw new Error(`too many symbolic links: ${filePath}`);
      }
      const link = await fs.readlink(next);
      pending.unshift(...link.split(path.sep));
      current = path.isAbsolute(link) ? top : current;
      continue;
    }
    const kind = pending.length === 0 ? "file" : "directory";
    if (kind === "file" ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error(`expected a ${kind}: ${next}`);
    }
    assertTrusted(next, stat, kind);
    current = next;
  }
  return current;
}

async function readLinkedFile(filePath: string, maxBytes: number) {
  const realPath = await resolveTrustedFile(filePath);
  const directory = await root(path.dirname(realPath));
  const { buffer, stat } = await directory.read(path.basename(realPath), {
    hardlinks: "allow",
    maxBytes,
    symlinks: "reject",
  });
  assertTrusted(realPath, stat, "file");
  return { buffer, realPath, stat };
}

export async function readSingleValueSecretFile(params: {
  filePath: string;
  label: string;
  maxBytes: number;
  timeoutMs: number;
}): Promise<{ buffer: Buffer; realPath: string; stat: Stats }> {
  const { filePath, label, maxBytes, timeoutMs } = params;
  try {
    return await readSecureFile({ filePath, label, io: { maxBytes, timeoutMs } });
  } catch (error) {
    const refused = error instanceof FsSafeError && LINKED_FILE_REFUSALS.has(error.code);
    if (process.platform === "win32" || !refused) {
      throw error;
    }
  }
  return await withTimeout(readLinkedFile(filePath, maxBytes), timeoutMs, {
    createError: () => new FsSafeError("timeout", `${label} read timed out`),
  });
}

export async function inspectSingleValueSecretFiles(
  config: OpenClawConfig,
  used?: ReadonlySet<string>,
) {
  const issues: Array<{ provider: string; message: string; readable: boolean }> = [];
  for (const [provider, entry] of Object.entries(config.secrets?.providers ?? {})) {
    if (process.platform === "win32" || entry.source !== "file" || entry.mode !== "singleValue") {
      continue;
    }
    if (used && !used.has(provider)) {
      continue;
    }
    try {
      const { realPath, stat } = await readSingleValueSecretFile({
        filePath: resolveUserPath(entry.path),
        label: `secrets.providers.${provider}.path`,
        maxBytes: entry.maxBytes ?? DEFAULT_FILE_MAX_BYTES,
        timeoutMs: entry.timeoutMs ?? DEFAULT_FILE_TIMEOUT_MS,
      });
      const writeError = await fs.access(realPath, fs.constants.W_OK).catch(extractErrorCode);
      const canRestrict = stat.uid !== 0 && writeError !== "EROFS";
      if (canRestrict && (stat.mode & 0o044) !== 0) {
        const message = `Other users can read ${realPath}. Run: chmod 600 ${shellEscape(realPath)}`;
        issues.push({ provider, message, readable: true });
      }
    } catch (error) {
      issues.push({ provider, message: formatErrorMessage(error), readable: false });
    }
  }
  return issues;
}
