import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { writeTextAtomic } from "@openclaw/fs-safe/atomic";
import { hasNodeErrorCode } from "@openclaw/fs-safe/path";
import { sha256HexPrefixCore } from "@openclaw/normalization-core/node-crypto";
import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveAgentConfig } from "../agents/agent-scope-config.js";
import { resolveAgentWorkspaceDir, resolveDefaultAgentId } from "../agents/agent-scope.js";
import { cloneConfigWithResolutionFacts } from "../config/resolution-facts.js";
import { formatErrorMessage } from "../infra/errors.js";
import {
  appendRegularFile,
  ensureAbsoluteDirectory,
  pathExists,
  readRegularFile,
  root as openFsSafeRoot,
  statRegularFileSync,
} from "../infra/fs-safe.js";
import { resolveHomeRelativePath } from "../infra/home-dir.js";
import { decodeUtf8Input } from "../infra/utf8-input.js";
import {
  assertMemoryMigrationSourceRevision,
  MAX_MEMORY_MIGRATION_FILE_BYTES,
} from "./memory-migration-source.js";
import {
  MIGRATION_REASON_MISSING_SOURCE_OR_TARGET,
  MIGRATION_REASON_TARGET_EXISTS,
  markMigrationItemConflict,
  markMigrationItemError,
  markMigrationItemSkipped,
  redactMigrationPlan,
} from "./migration.js";
import type {
  MigrationApplyResult,
  MigrationItem,
  MigrationProviderContext,
} from "./plugin-entry.js";

export type { MigrationApplyResult, MigrationItem } from "./plugin-entry.js";

export type PlannedMigrationTargets = {
  workspaceDir: string;
  stateDir: string;
  agentDir: string;
};

export function resolvePlannedMigrationTargets(
  ctx: MigrationProviderContext,
): PlannedMigrationTargets {
  const cfg = ctx.config;
  const agentId = ctx.targetAgentId ?? resolveDefaultAgentId(cfg);
  const workspaceDir = resolveAgentWorkspaceDir(cfg, agentId);
  const configuredAgentDir = resolveAgentConfig(cfg, agentId)?.agentDir?.trim();
  const agentDir =
    ctx.runtime?.agent?.resolveAgentDir(cfg, agentId) ??
    (configuredAgentDir ? resolveHomeRelativePath(configuredAgentDir) : undefined) ??
    path.join(ctx.stateDir, "agents", agentId, "agent");
  return {
    workspaceDir,
    stateDir: ctx.stateDir,
    agentDir,
  };
}

export function withCachedMigrationConfigRuntime(
  runtime: MigrationProviderContext["runtime"] | undefined,
  fallbackConfig: MigrationProviderContext["config"],
): MigrationProviderContext["runtime"] | undefined {
  if (!runtime) {
    return undefined;
  }
  const configApi = runtime.config;
  let cachedConfig: MigrationProviderContext["config"] | undefined;
  function current(options: { clone: true }): MigrationProviderContext["config"];
  function current(): ReturnType<typeof configApi.current>;
  function current(options?: { clone: true }) {
    cachedConfig ??= cloneConfigWithResolutionFacts(
      configApi.current({ clone: true }) ?? fallbackConfig,
    );
    return options?.clone ? cloneConfigWithResolutionFacts(cachedConfig) : cachedConfig;
  }
  return {
    ...runtime,
    config: {
      ...runtime.config,
      current,
      mutateConfigFile: async (params) => {
        const result = await configApi.mutateConfigFile(params);
        cachedConfig = cloneConfigWithResolutionFacts(result.nextConfig);
        return result;
      },
      replaceConfigFile: async (params) => {
        const result = await configApi.replaceConfigFile(params);
        cachedConfig = cloneConfigWithResolutionFacts(result.nextConfig);
        return result;
      },
    },
  };
}

async function allocateMigrationBackupPath(target: string, reportDir: string): Promise<string> {
  const backupRoot = path.join(reportDir, "item-backups");
  await fs.mkdir(backupRoot, { recursive: true });
  const targetHash = sha256HexPrefixCore(path.resolve(target), 12);
  const backupDir = await fs.mkdtemp(path.join(backupRoot, `${Date.now()}-${targetHash}-`));
  return path.join(backupDir, path.basename(target));
}

export async function backupMigrationItemTarget(
  target: string,
  reportDir: string,
  opts: { dereference?: boolean } = {},
): Promise<string | undefined> {
  if (!(await pathExists(target))) {
    return undefined;
  }
  const backupPath = await allocateMigrationBackupPath(target, reportDir);
  await fs.cp(target, backupPath, {
    recursive: true,
    force: true,
    ...(opts.dereference === undefined ? {} : { dereference: opts.dereference }),
  });
  return backupPath;
}

async function backupMemoryMigrationTarget(
  target: string,
  contents: Buffer,
  reportDir: string,
): Promise<string> {
  const backupPath = await allocateMigrationBackupPath(target, reportDir);
  await fs.writeFile(backupPath, contents, { flag: "wx", mode: 0o600 });
  return backupPath;
}

type MemoryMigrationRecoveryStatus = "complete" | "prepared" | "recovery-required" | "safe";

async function persistMemoryMigrationRecoveryRecord(
  recoveryRecordPath: string,
  params: {
    backupPath: string;
    recoveryPath: string;
    status: MemoryMigrationRecoveryStatus;
    target: string;
  },
): Promise<void> {
  await writeTextAtomic(recoveryRecordPath, JSON.stringify({ version: 1, ...params }, null, 2), {
    mode: 0o600,
    trailingNewline: true,
  });
}

async function writeMemoryMigrationRecoveryRecord(params: {
  backupPath: string;
  recoveryPath: string;
  target: string;
}): Promise<string> {
  const recoveryRecordPath = path.join(
    path.dirname(params.backupPath),
    `recovery-${crypto.randomUUID()}.json`,
  );
  await persistMemoryMigrationRecoveryRecord(recoveryRecordPath, {
    ...params,
    status: "prepared",
  });
  return recoveryRecordPath;
}

function errorCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : undefined;
}

async function openMemoryMigrationRoot(workspaceDir: string) {
  const options = {
    hardlinks: "reject" as const,
    maxBytes: MAX_MEMORY_MIGRATION_FILE_BYTES,
    mkdir: true,
    symlinks: "reject" as const,
  };
  try {
    return await openFsSafeRoot(workspaceDir, options);
  } catch (error) {
    if (errorCode(error) !== "not-found" && errorCode(error) !== "ENOENT") {
      throw error;
    }
  }
  const ensured = await ensureAbsoluteDirectory(workspaceDir, {
    scopeLabel: "memory import workspace",
    mode: 0o700,
  });
  if (!ensured.ok) {
    throw ensured.error;
  }
  return await openFsSafeRoot(ensured.path, options);
}

function moveMemoryMigrationFile(
  root: Awaited<ReturnType<typeof openMemoryMigrationRoot>>,
  source: string,
  target: string,
) {
  return root.move(source, target, {
    overwrite: false,
    assertBeforeMutation: () => {
      if (statRegularFileSync(path.join(root.rootReal, source)).missing) {
        throw new Error("Memory migration file no longer exists");
      }
    },
  });
}

function isFileAlreadyExistsError(err: unknown): boolean {
  return hasNodeErrorCode(err, "ERR_FS_CP_EEXIST") || hasNodeErrorCode(err, "EEXIST");
}

function markMigrationItemFailure(
  item: MigrationItem,
  error: unknown,
  conflict = isFileAlreadyExistsError(error),
): MigrationItem {
  return conflict
    ? markMigrationItemConflict(item, MIGRATION_REASON_TARGET_EXISTS)
    : markMigrationItemError(item, error instanceof Error ? error.message : String(error));
}

function readArchiveRelativePath(item: MigrationItem): string {
  const detailPath = item.details?.archiveRelativePath;
  const raw = typeof detailPath === "string" && detailPath.trim() ? detailPath : undefined;
  const fallback = item.source ? path.basename(item.source) : item.id;
  const normalized = path
    .normalize(raw ?? fallback)
    .split(path.sep)
    .filter((part) => part && part !== "." && part !== "..")
    .join(path.sep);
  return normalized || "item";
}

async function resolveUniqueArchivePath(
  archiveRoot: string,
  relativePath: string,
): Promise<string> {
  const parsed = path.parse(relativePath);
  let candidate = path.join(archiveRoot, relativePath);
  let index = 2;
  while (await pathExists(candidate)) {
    const filename = `${parsed.name}-${index}${parsed.ext}`;
    candidate = path.join(archiveRoot, parsed.dir, filename);
    index += 1;
  }
  return candidate;
}

export async function archiveMigrationItem(
  item: MigrationItem,
  reportDir: string,
): Promise<MigrationItem> {
  if (!item.source) {
    return markMigrationItemError(item, MIGRATION_REASON_MISSING_SOURCE_OR_TARGET);
  }
  try {
    const sourceStat = await fs.lstat(item.source);
    if (sourceStat.isSymbolicLink()) {
      return markMigrationItemError(item, "archive source is a symlink");
    }
    const archiveRoot = path.join(reportDir, "archive");
    const relativePath = readArchiveRelativePath(item);
    const archivePath = await resolveUniqueArchivePath(archiveRoot, relativePath);
    await fs.mkdir(path.dirname(archivePath), { recursive: true });
    await fs.cp(item.source, archivePath, {
      recursive: true,
      force: false,
      errorOnExist: true,
      verbatimSymlinks: true,
    });
    return {
      ...item,
      status: "migrated",
      target: archivePath,
      details: { ...item.details, archivePath, archiveRelativePath: relativePath },
    };
  } catch (err) {
    return markMigrationItemFailure(item, err);
  }
}

export async function copyMigrationFileItem(
  item: MigrationItem,
  reportDir: string,
  opts: { overwrite?: boolean } = {},
): Promise<MigrationItem> {
  if (!item.source || !item.target) {
    return markMigrationItemError(item, MIGRATION_REASON_MISSING_SOURCE_OR_TARGET);
  }
  let result = item;
  try {
    const targetExists = await pathExists(item.target);
    if (targetExists && !opts.overwrite) {
      return markMigrationItemConflict(item, MIGRATION_REASON_TARGET_EXISTS);
    }
    const backupPath = opts.overwrite
      ? await backupMigrationItemTarget(item.target, reportDir)
      : undefined;
    result = {
      ...item,
      details: { ...item.details, ...(backupPath ? { backupPath } : {}) },
    };
    await fs.mkdir(path.dirname(item.target), { recursive: true });
    await fs.cp(item.source, item.target, {
      recursive: true,
      force: Boolean(opts.overwrite),
      errorOnExist: !opts.overwrite,
    });
    return { ...result, status: "migrated" };
  } catch (err) {
    return markMigrationItemFailure(result, err);
  }
}

export async function copyMemoryMigrationFileItem(
  item: MigrationItem,
  reportDir: string,
  opts: { workspaceDir: string; overwrite?: boolean },
): Promise<MigrationItem> {
  if (!item.source || !item.target) {
    return markMigrationItemError(item, MIGRATION_REASON_MISSING_SOURCE_OR_TARGET);
  }
  let backupPath: string | undefined;
  let stagedRelative: string | undefined;
  let stagingDir: string | undefined;
  let recoveryPath: string | undefined;
  let recoveryRecordPath: string | undefined;
  let journalRecoveryPath: string | undefined;
  let relativeTarget: string | undefined;
  let targetCreated = false;
  let safeRoot: Awaited<ReturnType<typeof openMemoryMigrationRoot>> | undefined;
  const persistRecoveryStatus = async (status: MemoryMigrationRecoveryStatus, target: string) => {
    if (recoveryRecordPath && backupPath && journalRecoveryPath) {
      await persistMemoryMigrationRecoveryRecord(recoveryRecordPath, {
        backupPath,
        recoveryPath: journalRecoveryPath,
        status,
        target,
      });
    }
  };
  try {
    const workspaceDir = path.resolve(opts.workspaceDir);
    relativeTarget = path.relative(workspaceDir, path.resolve(item.target));
    safeRoot = await openMemoryMigrationRoot(workspaceDir);
    const sourceRoot = await openFsSafeRoot(path.dirname(item.source), {
      hardlinks: "reject",
      maxBytes: MAX_MEMORY_MIGRATION_FILE_BYTES,
      symlinks: "reject",
    });
    const { buffer: sourceBuffer } = await sourceRoot.read(path.basename(item.source));
    assertMemoryMigrationSourceRevision(item, sourceBuffer);
    const replaceExisting = opts.overwrite === true && (await safeRoot.exists(relativeTarget));
    if (replaceExisting) {
      const existing = await safeRoot.read(relativeTarget);
      backupPath = await backupMemoryMigrationTarget(item.target, existing.buffer, reportDir);
      stagingDir = path.join(".openclaw-memory-import-staging", crypto.randomUUID());
      stagedRelative = path.join(stagingDir, path.basename(relativeTarget));
      const plannedRecoveryPath = path.join(safeRoot.rootReal, stagedRelative);
      journalRecoveryPath = plannedRecoveryPath;
      await safeRoot.mkdir(stagingDir);
      recoveryRecordPath = await writeMemoryMigrationRecoveryRecord({
        backupPath,
        recoveryPath: plannedRecoveryPath,
        target: item.target,
      });
      recoveryPath = plannedRecoveryPath;
      await moveMemoryMigrationFile(safeRoot, relativeTarget, stagedRelative);
      const staged = await safeRoot.read(stagedRelative);
      if (!staged.buffer.equals(existing.buffer)) {
        backupPath = await backupMemoryMigrationTarget(item.target, staged.buffer, reportDir);
        await persistRecoveryStatus("prepared", item.target);
      }
    }
    await safeRoot.create(relativeTarget, sourceBuffer, {
      mkdir: true,
      mode: 0o600,
    });
    targetCreated = true;
    await persistRecoveryStatus("complete", item.target);
    if (stagedRelative) {
      await safeRoot.remove(stagedRelative);
      stagedRelative = undefined;
      recoveryPath = undefined;
    }
    if (stagingDir) {
      await safeRoot.remove(stagingDir);
      await safeRoot.remove(".openclaw-memory-import-staging").catch(() => undefined);
    }
    if (recoveryRecordPath) {
      try {
        await fs.unlink(recoveryRecordPath);
        recoveryRecordPath = undefined;
      } catch {}
    }
    return {
      ...item,
      status: "migrated",
      details: {
        ...item.details,
        ...(backupPath ? { backupPath } : {}),
        ...(recoveryRecordPath ? { recoveryRecordPath } : {}),
      },
    };
  } catch (error) {
    if (safeRoot && stagedRelative && relativeTarget && !targetCreated) {
      try {
        if (!(await safeRoot.exists(stagedRelative))) {
          recoveryPath = undefined;
        } else if (!(await safeRoot.exists(relativeTarget))) {
          await moveMemoryMigrationFile(safeRoot, stagedRelative, relativeTarget);
          stagedRelative = undefined;
          recoveryPath = undefined;
        }
      } catch {}
    }
    await persistRecoveryStatus(
      targetCreated ? "complete" : recoveryPath ? "recovery-required" : "safe",
      item.target,
    ).catch(() => undefined);
    const details = {
      ...item.details,
      ...(backupPath ? { backupPath } : {}),
      ...(recoveryPath ? { recoveryPath } : {}),
      ...(recoveryRecordPath ? { recoveryRecordPath } : {}),
    };
    return markMigrationItemFailure(
      { ...item, details },
      error,
      isFileAlreadyExistsError(error) || errorCode(error) === "already-exists",
    );
  }
}

export async function writeMigrationReport(
  result: MigrationApplyResult,
  opts: { title?: string } = {},
): Promise<void> {
  if (!result.reportDir) {
    return;
  }
  await fs.mkdir(result.reportDir, { recursive: true });
  await fs.writeFile(
    path.join(result.reportDir, "report.json"),
    `${JSON.stringify(redactMigrationPlan(result), null, 2)}\n`,
    "utf8",
  );
  const lines = [
    `# ${opts.title ?? "Migration Report"}`,
    "",
    `Source: ${result.source}`,
    result.target ? `Target: ${result.target}` : undefined,
    result.backupPath ? `Backup: ${result.backupPath}` : undefined,
    "",
    `Migrated: ${result.summary.migrated}`,
    `Skipped: ${result.summary.skipped}`,
    `Conflicts: ${result.summary.conflicts}`,
    `Errors: ${result.summary.errors}`,
    "",
    ...result.items.map(
      (item) => `- ${item.status}: ${item.id}${item.reason ? ` (${item.reason})` : ""}`,
    ),
  ].filter((line): line is string => typeof line === "string");
  await fs.writeFile(path.join(result.reportDir, "summary.md"), `${lines.join("\n")}\n`, "utf8");
}

const MIGRATION_HOME_SHORTHAND_RE = /^~(?=$|[\\/])/u;
const MIGRATION_UNSAFE_NAME_CHARS_RE = /[^a-z0-9._-]+/gu;
const MIGRATION_EDGE_DASHES_RE = /^-+|-+$/gu;

/** Resolve the caller's user home directory, honoring `HOME` before `os.homedir()`. */
export function resolveMigrationUserHomeDir(): string {
  return process.env.HOME?.trim() || os.homedir();
}

/**
 * Expand a leading `~`, `~/`, or `~\` path against `os.homedir()` (independent of
 * `OPENCLAW_HOME`, and safe when home contains `$&` replacement sequences) and resolve it.
 */
export function resolveMigrationHomePath(
  input: string,
  opts: { trim?: boolean; homeDir?: () => string } = {},
): string {
  const value = opts.trim === false ? input : input.trim();
  if (!value) {
    return value;
  }
  const resolveHome = opts.homeDir ?? os.homedir;
  return path.resolve(value.replace(MIGRATION_HOME_SHORTHAND_RE, () => resolveHome()));
}

/** Check whether `dirPath` exists and is a directory, optionally rethrowing unexpected fs errors. */
export async function isMigrationDirectory(
  dirPath: string | undefined,
  opts: { rethrowUnexpectedErrors?: boolean } = {},
): Promise<boolean> {
  if (!dirPath) {
    return false;
  }
  const stat = await fs.stat(dirPath).catch((error: unknown) => {
    if (opts.rethrowUnexpectedErrors) {
      const code = errorCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw error;
      }
    }
    return undefined;
  });
  return stat?.isDirectory() === true;
}

/** Normalize an arbitrary migration identifier/name into a safe slug. */
export function sanitizeMigrationName(name: string, opts: { maxLength?: number } = {}): string {
  const normalized = name
    .trim()
    .toLowerCase()
    .replaceAll(MIGRATION_UNSAFE_NAME_CHARS_RE, "-")
    .replaceAll(MIGRATION_EDGE_DASHES_RE, "");
  return opts.maxLength === undefined ? normalized : normalized.slice(0, opts.maxLength);
}

/** Read a JSON object file for migration discovery/planning with optional strict UTF-8/read checks. */
export async function readMigrationJsonObject(
  filePath: string | undefined,
  opts: {
    utf8ErrorLabel?: string | ((filePath: string) => string);
    strictRead?: boolean;
  } = {},
): Promise<Record<string, unknown>> {
  if (!filePath) {
    return {};
  }
  let buffer: Buffer;
  try {
    buffer = (await readRegularFile({ filePath: await fs.realpath(filePath) })).buffer;
  } catch (error) {
    if (opts.strictRead) {
      throw new Error(
        `Failed reading text file ${filePath}: ${formatErrorMessage(error)}. Use an ordinary readable UTF-8 file and retry migration.`,
        { cause: error },
      );
    }
    return {};
  }
  let content: string;
  if (opts.utf8ErrorLabel) {
    const label =
      typeof opts.utf8ErrorLabel === "function"
        ? opts.utf8ErrorLabel(filePath)
        : opts.utf8ErrorLabel;
    content = decodeUtf8Input(buffer, label);
  } else if (opts.strictRead) {
    try {
      content = decodeUtf8Input(buffer, "Source file");
    } catch (error) {
      throw new Error(
        `Failed reading text file ${filePath}: ${formatErrorMessage(error)}. Use an ordinary readable UTF-8 file and retry migration.`,
        { cause: error },
      );
    }
  } else {
    content = buffer.toString("utf8");
  }
  try {
    return asNonArrayRecord(JSON.parse(content) as unknown);
  } catch {
    return {};
  }
}

/** Append an imported markdown source file to its target with idempotent HTML comment framing. */
export async function appendMigrationMarkdownItem(
  item: MigrationItem,
  opts: {
    sourceLabel: string;
    resolveHeading?: (item: MigrationItem) => string;
    utf8ErrorLabel?: (source: string) => string;
    strictReadError?: boolean;
  },
): Promise<MigrationItem> {
  if (!item.source || !item.target) {
    return markMigrationItemError(item, MIGRATION_REASON_MISSING_SOURCE_OR_TARGET);
  }
  try {
    let content: string;
    try {
      const { buffer } = await readRegularFile({ filePath: await fs.realpath(item.source) });
      const label = opts.utf8ErrorLabel ? opts.utf8ErrorLabel(item.source) : "Source file";
      content = decodeUtf8Input(buffer, label);
    } catch (error) {
      if (opts.strictReadError) {
        throw new Error(
          `Failed reading text file ${item.source}: ${formatErrorMessage(error)}. Use an ordinary readable UTF-8 file and retry migration.`,
          { cause: error },
        );
      }
      throw error;
    }
    const heading = opts.resolveHeading ? opts.resolveHeading(item) : path.basename(item.source);
    const body = content.trimEnd();
    if (!body) {
      return markMigrationItemSkipped(item, "source file is empty");
    }
    const importBlock = `\n\n<!-- Imported from ${opts.sourceLabel}: ${heading} -->\n\n${body}\n`;
    const existing = (await pathExists(item.target))
      ? (await readRegularFile({ filePath: item.target })).buffer.toString("utf8")
      : "";
    if (existing.includes(importBlock)) {
      return markMigrationItemSkipped(item, `already imported from ${opts.sourceLabel}`);
    }
    await fs.mkdir(path.dirname(item.target), { recursive: true });
    await appendRegularFile({
      filePath: item.target,
      content: importBlock,
      rejectSymlinkParents: true,
    });
    return { ...item, status: "migrated" };
  } catch (err) {
    return markMigrationItemError(item, err instanceof Error ? err.message : String(err));
  }
}
