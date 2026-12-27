import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { tempWorkspace, type TempWorkspace } from "@openclaw/fs-safe/temp";
import { redactSensitiveUrlLikeString } from "@openclaw/net-policy/redact-sensitive-url";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { sliceUtf16Safe, truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { preparePostgresBackupDiscovery } from "../infra/backup-database-discovery.js";
import { discoverBackupDatabasePaths } from "../infra/backup-sqlite-snapshot.js";
import {
  listDatabaseEngineStores,
  selectDatabaseEngine,
} from "../infra/database-engine/registry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { canonicalPathFromExistingAncestor, isPathInside } from "../infra/fs-safe.js";
import {
  GIT_TIMEOUT_MS,
  executeGitCommand as runGit,
  normalizeGitPathForFilesystem,
  requireGitCommand as requireGit,
  requireGitCommandOutput,
} from "../infra/git-exec.js";
import { appendGitConfig } from "../infra/git-maintenance-env.js";
import { withGitObjectStoreTransport } from "../infra/git-object-store-transport.js";
import { lstatIfExists } from "../infra/path-existence.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { assertNotUpdateCapturePath } from "../infra/update-capture-paths.js";
import { formatCommandOutput, formatCommandResult } from "../process/command-error.js";
import { spawnCommand } from "../process/exec-spawn.js";
import { defaultRuntime } from "../runtime.js";
import { BACKUP_RUN_ERROR_MAX_LENGTH } from "../state/backup-run-records.contract.js";
import { readBackupEngine, readPostgresBackupFamily } from "./database-backup.js";
import {
  applyScopeUpdate,
  gitBackupArtifactFiles,
  prepareScopeUpdate,
  prepareStaleScopeUpdates,
  readGitBackupRepositoryState,
  type GitBackupScopeUpdate,
} from "./git-backup-artifacts.js";
import {
  GIT_BACKUP_MANIFEST,
  dumpGitBackupDatabase,
  gitBackupScopePath,
  parseGitBackupManifest,
  restoreGitBackupDirectory,
  type GitBackupIdentity,
  type GitBackupManifest,
  type GitBackupRestoreResult,
} from "./git-backup-codec.js";
import {
  createLocalSnapshotProvider,
  ensurePrivateSnapshotRepositoryRoot,
} from "./local-repository.js";
import { createOpenClawSnapshotCopy } from "./openclaw-snapshot-copy.js";
import type { SnapshotDatabaseRef } from "./snapshot-provider.js";

const GIT_BACKUP_DIAGNOSTIC_MAX_LENGTH = 500;
const GIT_BACKUP_NON_BACKUP_HISTORY_WARNING =
  "repository history contains non-backup commits; use a dedicated backup repository";

function gitBackupContentTimeout(bytes: number): number {
  return Math.min(
    24 * 60 * 60 * 1000,
    Math.max(
      resolveTimeoutMs("infra.git-exec.git", GIT_TIMEOUT_MS),
      Math.ceil(bytes / 1024 ** 2) * 1000,
    ),
  );
}

type GitBackupCreateResult = {
  repositoryPath: string;
  commit?: string;
  noChanges: boolean;
  pushed: boolean;
  pushWarning?: string;
  manifests: GitBackupManifest[];
  warnings: string[];
};

function redactGitBackupText(value: string): string {
  return value
    .split("\n")
    .map((line) => redactSensitiveUrlLikeString(line))
    .join("\n");
}

function sanitizeGitBackupDiagnostic(value: string): string {
  return truncateUtf16Safe(redactGitBackupText(value), GIT_BACKUP_DIAGNOSTIC_MAX_LENGTH);
}

async function cleanupGitBackupWorkspace(workspace: TempWorkspace): Promise<void> {
  let issue: string;
  try {
    const result = await workspace.cleanup();
    if (result === "removed" || result === "missing") {
      return;
    }
    issue = result;
  } catch (error) {
    issue = formatErrorMessage(error);
  }
  defaultRuntime.error(
    `Warning: Git backup temporary files may remain under ${path.dirname(workspace.dir)}; cleanup failed: ${sanitizeGitBackupDiagnostic(issue)}`,
  );
}

function formatGitBackupCommandResult(
  command: string,
  result: Awaited<ReturnType<typeof runGit>>,
): string {
  const redacted = {
    ...result,
    stderr: redactGitBackupText(result.stderr),
    stdout: redactGitBackupText(result.stdout),
  };
  const header = formatCommandResult(command, { ...redacted, stderr: "", stdout: "" });
  const streams = (["stderr", "stdout"] as const).flatMap((stream) => {
    const output = formatCommandOutput(redacted[stream]);
    return output ? [{ stream, output }] : [];
  });
  const fixedLength =
    header.length + streams.reduce((total, { stream }) => total + 1 + `${stream}: `.length, 0);
  if (streams.length === 0 || fixedLength >= BACKUP_RUN_ERROR_MAX_LENGTH) {
    return truncateUtf16Safe(header, BACKUP_RUN_ERROR_MAX_LENGTH);
  }
  const outputBudget = BACKUP_RUN_ERROR_MAX_LENGTH - fixedLength;
  const lengths = streams.map(({ output }) => output.length);
  const first = Math.min(
    lengths[0] ?? 0,
    Math.max(Math.ceil(outputBudget / 2), outputBudget - (lengths[1] ?? 0)),
  );
  const allocations = [first, Math.min(lengths[1] ?? 0, outputBudget - first)];
  const fit = (output: string, maxLength: number): string => {
    if (output.length <= maxLength) {
      return output;
    }
    if (maxLength <= 1) {
      return truncateUtf16Safe("…", maxLength);
    }
    const source = output.startsWith("…\n") ? output.slice(2) : output;
    return `…\n${sliceUtf16Safe(source, Math.max(0, source.length - (maxLength - 2)))}`;
  };
  return [
    header,
    ...streams.map(
      ({ stream, output }, index) => `${stream}: ${fit(output, allocations[index] ?? 0)}`,
    ),
  ].join("\n");
}

function gitBackupRepositoryPrivacyRemediation(repositoryPath: string, cause: unknown): string {
  if (process.platform === "win32") {
    const detail =
      cause instanceof Error && cause.message
        ? ` ${sanitizeGitBackupDiagnostic(cause.message)}`
        : "";
    return (
      `${detail} Remove non-user ACL grants from ${repositoryPath} or choose a private local directory. ` +
      "Do not use a shared or synced folder for SQLite backups."
    );
  }
  return `Fix its ownership and run chmod 700 ${repositoryPath}.`;
}

async function assertGitRepository(repositoryPath: string): Promise<void> {
  const topLevel = await requireGit(repositoryPath, ["rev-parse", "--show-toplevel"]);
  const [canonicalTopLevel, canonicalRepository] = await Promise.all([
    fs.realpath(normalizeGitPathForFilesystem(topLevel)),
    fs.realpath(repositoryPath),
  ]);
  if (canonicalTopLevel !== canonicalRepository) {
    throw new Error(`Backup repository must be the Git worktree root: ${repositoryPath}`);
  }
}

export async function initializeGitBackupRepository(params: {
  repositoryPath: string;
  stateDir: string;
  remote?: string;
}): Promise<{ repositoryPath: string }> {
  const repositoryPath = path.resolve(params.repositoryPath);
  const stateDir = path.resolve(params.stateDir);
  const [canonicalRepositoryPath, canonicalStateDir] = await Promise.all([
    canonicalPathFromExistingAncestor(repositoryPath),
    canonicalPathFromExistingAncestor(stateDir),
  ]);
  if (
    isPathInside(canonicalStateDir, canonicalRepositoryPath) ||
    isPathInside(canonicalRepositoryPath, canonicalStateDir)
  ) {
    throw new Error(
      `Git backup repository must be outside the OpenClaw state directory: ${stateDir}`,
    );
  }
  let admissionError: unknown;
  try {
    await ensurePrivateSnapshotRepositoryRoot(repositoryPath, async () => {
      try {
        const probe = await runGit(repositoryPath, ["rev-parse", "--show-toplevel"]);
        if (probe.code !== 0) {
          await requireGit(repositoryPath, ["init"]);
        }
        await assertGitRepository(repositoryPath);
      } catch (error) {
        admissionError = error;
        throw error;
      }
    });
  } catch (error) {
    if (error === admissionError) {
      throw error;
    }
    throw new Error(
      `Git backup repository must be owned by the current user and not writable by other users: ${repositoryPath}. ${gitBackupRepositoryPrivacyRemediation(repositoryPath, error)}`,
      { cause: error },
    );
  }
  const remote = params.remote?.trim();
  if (remote) {
    const existing = await runGit(repositoryPath, ["remote", "get-url", "origin"]);
    if (existing.code === 0 && existing.stdout.trim() !== remote) {
      throw new Error(
        `Git backup repository already has a different origin: ${sanitizeGitBackupDiagnostic(existing.stdout.trim())}`,
      );
    }
    if (existing.code !== 0) {
      await requireGit(repositoryPath, ["remote", "add", "origin", remote]);
    }
  }
  return { repositoryPath };
}

async function backupPathTimeout(root: string, paths: string[]) {
  let bytes = 0;
  for (const file of paths) {
    bytes += (await lstatIfExists(path.join(root, file)))?.size ?? 0;
  }
  return gitBackupContentTimeout(bytes);
}

function refuseLfsBackup(file: string): never {
  throw new Error(
    `Git LFS tracks ${file}. OpenClaw cannot restore backups from LFS pointers. Edit or override the rule in the working tree, commit the deletion of the attributes file, or use a separate backup repository.`,
  );
}

async function stageLfsBackupFiles(
  repositoryPath: string,
  stagingRoot: string,
  files: string[],
  env: NodeJS.ProcessEnv,
) {
  const attributes = await requireGit(repositoryPath, ["check-attr", "-z", "--stdin", "filter"], {
    env,
    input: files.join("\0") + "\0",
  });
  const fields = attributes.split("\0");
  const matches = fields.filter((_, i) => i % 3 === 0 && fields[i + 2] === "lfs");
  const firstMatch = matches[0];
  if (firstMatch === undefined) {
    return [];
  }
  const required = await requireGit(
    repositoryPath,
    ["config", "--bool", "--default=false", "--get", "filter.lfs.required"],
    { env },
  );
  const drivers: [string, string][] = [];
  for (const key of ["filter.lfs.process", "filter.lfs.clean"]) {
    const command = await requireGit(repositoryPath, ["config", "--default=", "--get", key], {
      env,
    });
    if (command) {
      drivers.push([key, command]);
    }
  }
  if (!drivers.length) {
    if (required === "true") {
      refuseLfsBackup(firstMatch);
    }
    return [];
  }
  drivers.push(["filter.lfs.required", required]);
  const timeoutMs = await backupPathTimeout(stagingRoot, matches);
  await withGitObjectStoreTransport(repositoryPath, requireGit, async (gitDir, objects) => {
    await fs.mkdir(path.join(gitDir, "info"), { recursive: true });
    await fs.writeFile(
      path.join(gitDir, "info", "attributes"),
      "* filter=lfs -text -ident !working-tree-encoding\n",
    );
    const args = [`--git-dir=${gitDir}`, `--work-tree=${stagingRoot}`];
    await requireGit(stagingRoot, [...args, "update-index", "--add", "-z", "--stdin"], {
      env: appendGitConfig(
        {
          ...env,
          GIT_OBJECT_DIRECTORY: objects,
          GIT_CONFIG_GLOBAL: os.devNull,
          GIT_CONFIG_NOSYSTEM: "1",
        },
        drivers,
      ),
      input: matches.join("\0") + "\0",
      timeoutMs,
    });
    const expected = await requireGit(
      stagingRoot,
      [...args, "hash-object", "--no-filters", "--stdin-paths"],
      {
        input: matches.join("\n") + "\n",
        timeoutMs,
      },
    );
    const staged = await requireGit(repositoryPath, ["cat-file", "--batch-check=%(objectname)"], {
      env,
      input: matches.map((file) => `:${file}\n`).join(""),
    });
    const hashes = expected.split("\n");
    const blobs = staged.split("\n");
    for (const [i, file] of matches.entries()) {
      if (!hashes[i] || hashes[i] !== blobs[i]) {
        refuseLfsBackup(file);
      }
    }
  });
  return matches;
}

async function commitGitBackup(params: {
  repositoryPath: string;
  head?: string;
  stagingRoot: string;
  updates: GitBackupScopeUpdate[];
}): Promise<string | undefined> {
  const indexWorkspace = await tempWorkspace({
    rootDir: resolvePreferredOpenClawTmpDir(),
    prefix: "openclaw-git-backup-index-",
  });
  try {
    const env = { ...process.env, GIT_INDEX_FILE: indexWorkspace.path("index") };
    const assertHeadUnchanged = async () => {
      const head = await runGit(
        params.repositoryPath,
        ["rev-parse", "--verify", "--quiet", "HEAD"],
        {
          env,
        },
      );
      if (head.code !== 0 && head.code !== 1) {
        requireGitCommandOutput("git rev-parse HEAD", head);
      }
      if ((head.code === 0 ? head.stdout.trim() : undefined) !== params.head) {
        throw new Error(
          "Git backup repository HEAD changed during the snapshot; retry the backup.",
        );
      }
    };
    await assertHeadUnchanged();
    await requireGit(params.repositoryPath, ["read-tree", params.head ?? "--empty"], {
      env,
    });
    const pathsFor = (key: "files" | "previousFiles") =>
      params.updates.flatMap((update) =>
        update[key].map((file) => path.join(update.relative, file).split(path.sep).join("/")),
      );
    const files = pathsFor("files");
    const paths = [...new Set([...files, ...pathsFor("previousFiles")])];
    const staged = new Set(
      await stageLfsBackupFiles(params.repositoryPath, params.stagingRoot, files, env),
    );
    if (staged.size) {
      await assertHeadUnchanged();
    }
    const remaining = paths.filter((file) => !staged.has(file));
    for (const update of params.updates) {
      await applyScopeUpdate(params.stagingRoot, params.repositoryPath, update);
    }
    if (remaining.length) {
      await requireGit(
        params.repositoryPath,
        ["update-index", "--add", "--remove", "-z", "--stdin"],
        {
          env,
          input: remaining.join("\0") + "\0",
          timeoutMs: await backupPathTimeout(params.repositoryPath, remaining),
        },
      );
    }
    await assertHeadUnchanged();
    const changed = await runGit(params.repositoryPath, ["diff", "--cached", "--quiet"], { env });
    if (changed.code === 0) {
      return undefined;
    }
    if (changed.code !== 1) {
      requireGitCommandOutput("git diff --cached", changed);
    }
    const preparedTree = await requireGit(params.repositoryPath, ["write-tree"], { env });
    const email = await runGit(params.repositoryPath, ["config", "--get", "user.email"]);
    const identityArgs =
      email.code === 0 && email.stdout.trim()
        ? []
        : ["-c", "user.name=OpenClaw", "-c", "user.email=backup@openclaw.local"];
    await requireGit(
      params.repositoryPath,
      [...identityArgs, "commit", "-m", `openclaw backup ${new Date().toISOString()}`],
      { env },
    );
    const commit = await requireGit(params.repositoryPath, ["rev-parse", "HEAD"]);
    const committedTree = await requireGit(params.repositoryPath, [
      "rev-parse",
      `${commit}^{tree}`,
    ]);
    if (committedTree !== preparedTree) {
      throw new Error(
        `Git backup commit ${commit} does not match the prepared snapshot. Check repository hooks and retry the backup.`,
      );
    }
    await requireGit(
      params.repositoryPath,
      ["reset", "--quiet", commit, "--pathspec-from-file=-", "--pathspec-file-nul"],
      {
        input: paths.map((file) => `:(literal)${file}\0`).join(""),
        timeoutMs: await backupPathTimeout(params.repositoryPath, paths),
      },
    );
    return commit;
  } finally {
    await cleanupGitBackupWorkspace(indexWorkspace);
  }
}

export async function createGitBackup(params: {
  repositoryPath: string;
  stateDir: string;
  databases: Array<SnapshotDatabaseRef & { identity: GitBackupIdentity }>;
  all?: boolean;
  excludeSecrets?: boolean;
  push?: boolean;
}): Promise<GitBackupCreateResult> {
  const databases = [...params.databases];
  if (params.all) {
    const { captureRuntimeConfigAsyncReader } = await import("../config/io.js");
    const config = await captureRuntimeConfigAsyncReader({ skipPluginValidation: true })();
    const postgres = listDatabaseEngineStores().some(
      (store) => selectDatabaseEngine(store, config) === "postgres",
    );
    const discovery = postgres
      ? await preparePostgresBackupDiscovery({ stateDir: params.stateDir, config })
      : {
          paths: await discoverBackupDatabasePaths({ stateDir: params.stateDir, config }),
          resources: [],
        };
    for (const file of discovery.paths) {
      if (
        !databases.some((database) => database.path === file) &&
        readBackupEngine(file).engine === "postgres"
      ) {
        const family = await readPostgresBackupFamily(file, config);
        const resource = discovery.resources
          .filter((entry) => entry.family === family && isPathInside(entry.path, file))
          .toSorted((left, right) => right.path.length - left.path.length)[0];
        const primary =
          resource?.path === file &&
          resource.pluginId === family &&
          discovery.resources.filter(
            (entry) => entry.family === family && entry.path.endsWith(".sqlite"),
          ).length === 1;
        const resourcePath = path.relative(params.stateDir, file).split(path.sep).join("/");
        const resourceId = resource?.pluginId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
        const id = primary
          ? family
          : `${family}${resourceId ? `__${resourceId}` : ""}__${sha256Hex(resourcePath)}`;
        databases.push({ path: file, identity: { role: "generic", id } });
      }
    }
  }
  const scopes = new Set<string>();
  for (const database of databases) {
    assertNotUpdateCapturePath(database.path, params.stateDir);
    const scope = gitBackupScopePath(database.identity);
    if (scopes.has(scope)) {
      throw new Error(`Multiple backup databases use the same Git scope: ${scope}`);
    }
    scopes.add(scope);
  }
  const repositoryPath = path.resolve(params.repositoryPath);
  await initializeGitBackupRepository({
    repositoryPath,
    stateDir: params.stateDir,
  });
  const repositoryState = await readGitBackupRepositoryState(repositoryPath);
  const staging = await tempWorkspace({
    rootDir: resolvePreferredOpenClawTmpDir(),
    prefix: "openclaw-git-backup-",
  });
  const manifests: GitBackupManifest[] = [];
  const warnings: string[] = [];
  let commit: string | undefined;
  try {
    const updates: GitBackupScopeUpdate[] = [];
    for (const [index, database] of databases.entries()) {
      const outputPath = path.join(staging.dir, gitBackupScopePath(database.identity));
      await fs.mkdir(path.dirname(outputPath), { recursive: true, mode: 0o700 });
      const copyPath = staging.path(`${database.identity.role}-${index}.sqlite`);
      try {
        const postgres = readBackupEngine(database.path).engine === "postgres";
        if (!postgres) {
          await createOpenClawSnapshotCopy({
            database: { ...database, path: await fs.realpath(database.path) },
            targetPath: copyPath,
          });
        }
        manifests.push(
          await dumpGitBackupDatabase({
            snapshotPath: postgres ? database.path : copyPath,
            outputPath,
            identity: database.identity,
            physicalEngine: postgres ? "postgres" : "sqlite",
            excludeSecrets: params.excludeSecrets,
          }),
        );
      } catch (error) {
        if (!params.all || database.identity.role !== "agent") {
          throw error;
        }
        warnings.push(
          `Agent ${database.identity.agentId} degraded; keeping previous backup scope if present: ${sanitizeGitBackupDiagnostic(formatErrorMessage(error))}`,
        );
        continue;
      }
      await fs.rm(copyPath, { force: true });
    }
    if (manifests.length === 0) {
      throw new Error("No Git backup databases were found for the selected scope.");
    }
    for (const manifest of manifests) {
      const update = await prepareScopeUpdate(
        repositoryPath,
        gitBackupScopePath(manifest.identity),
        repositoryState,
        manifest,
      );
      if (update) {
        updates.push(update);
      }
    }
    if (params.all) {
      updates.push(...(await prepareStaleScopeUpdates(repositoryPath, scopes, repositoryState)));
    }
    commit = await commitGitBackup({
      repositoryPath,
      head: repositoryState.head,
      stagingRoot: staging.dir,
      updates,
    });
  } finally {
    await cleanupGitBackupWorkspace(staging);
  }
  let pushed = false;
  let pushWarning: string | undefined;
  if (params.push) {
    const nonBackupCommitCount = await requireGit(repositoryPath, [
      "rev-list",
      "HEAD",
      "--invert-grep",
      "--grep=^openclaw backup ",
      "--count",
    ]);
    if (nonBackupCommitCount !== "0") {
      pushWarning = GIT_BACKUP_NON_BACKUP_HISTORY_WARNING;
    } else {
      const pushedResult = await runGit(repositoryPath, ["push", "-u", "origin", "HEAD"]);
      if (pushedResult.code === 0) {
        pushed = true;
      } else {
        pushWarning = formatGitBackupCommandResult("git push", pushedResult);
      }
    }
  }
  return {
    repositoryPath,
    ...(commit ? { commit } : {}),
    noChanges: !commit,
    pushed,
    ...(pushWarning ? { pushWarning } : {}),
    manifests,
    warnings,
  };
}

async function materializeGitBackupRef(params: {
  repositoryPath: string;
  identity: GitBackupIdentity;
  ref?: string;
}): Promise<{ commit: string; path: string; manifest: GitBackupManifest } & AsyncDisposable> {
  const repositoryPath = path.resolve(params.repositoryPath);
  await assertGitRepository(repositoryPath);
  const commit = await requireGit(repositoryPath, [
    "rev-parse",
    "--verify",
    `${params.ref?.trim() || "HEAD"}^{commit}`,
  ]);
  const scope = gitBackupScopePath(params.identity).split(path.sep).join("/");
  const entries = (
    await requireGit(repositoryPath, ["ls-tree", "-r", "-l", "-z", commit, "--", scope])
  )
    .split("\0")
    .filter(Boolean);
  const files = new Map(entries.map((entry) => [entry.slice(entry.indexOf("\t") + 1), entry]));
  const assertRegularArtifact = (file: string) => {
    const entry = files.get(file);
    if (!entry) {
      throw new Error(`Git backup ref ${commit} does not contain ${file}.`);
    }
    if (!entry.startsWith("100644 blob ") && !entry.startsWith("100755 blob ")) {
      throw new Error(`Git backup ref contains a non-regular artifact: ${file}`);
    }
    return Number(entry.slice(0, entry.indexOf("\t")).trim().split(/\s+/).at(-1));
  };
  const manifestPath = `${scope}/${GIT_BACKUP_MANIFEST}`;
  assertRegularArtifact(manifestPath);
  const manifest = parseGitBackupManifest(
    await requireGit(repositoryPath, ["show", `${commit}:${manifestPath}`]),
    manifestPath,
  );
  const artifacts = gitBackupArtifactFiles(manifest).map((file) => {
    const gitPath = `${scope}/${file.split(path.sep).join("/")}`;
    return { file: gitPath, timeout: gitBackupContentTimeout(assertRegularArtifact(gitPath)) };
  });
  const workspace = await tempWorkspace({
    rootDir: resolvePreferredOpenClawTmpDir(),
    prefix: "openclaw-git-restore-",
  });
  const outputPath = path.join(workspace.dir, scope);
  try {
    for (const { file, timeout } of artifacts) {
      const relative = file.slice(scope.length + 1);
      const destination = path.join(outputPath, relative);
      await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
      await fs.writeFile(destination, "", { flag: "wx", mode: 0o600 });
      await spawnCommand(["git", "-C", repositoryPath, "show", `${commit}:${file}`], {
        stdin: "ignore",
        stdout: { file: destination },
        buffer: { stdout: false },
        maxBuffer: { stderr: 1024 * 1024 },
        timeout,
      });
    }
    return {
      commit,
      path: outputPath,
      manifest,
      [Symbol.asyncDispose]: async () => await cleanupGitBackupWorkspace(workspace),
    };
  } catch (error) {
    await cleanupGitBackupWorkspace(workspace);
    throw error;
  }
}

export async function restoreGitBackupRef(params: {
  repositoryPath: string;
  identity: GitBackupIdentity;
  ref?: string;
  targetPath: string;
}): Promise<GitBackupRestoreResult & { commit: string }> {
  await using materialized = await materializeGitBackupRef(params);
  return {
    ...(await restoreGitBackupDirectory({
      sourcePath: materialized.path,
      targetPath: params.targetPath,
      expectedIdentity: params.identity,
    })),
    commit: materialized.commit,
  };
}

export async function verifyGitBackupRef(params: {
  repositoryPath: string;
  identity: GitBackupIdentity;
  ref?: string;
}): Promise<GitBackupRestoreResult & { commit: string }> {
  const scratch = await tempWorkspace({
    rootDir: resolvePreferredOpenClawTmpDir(),
    prefix: "openclaw-git-verify-",
  });
  try {
    await using materialized = await materializeGitBackupRef(params);
    const { manifest } = materialized;
    if (gitBackupScopePath(manifest.identity) !== gitBackupScopePath(params.identity)) {
      throw new Error("Git backup manifest database identity does not match the requested scope.");
    }
    const targetPath = scratch.path("database.sqlite");
    if (manifest.schemaVersion === 2) {
      await createLocalSnapshotProvider({
        repositoryPath: materialized.path,
        expectedPostgresSource: manifest.postgresSource,
      }).verify({ path: path.join(materialized.path, "postgres") });
      return {
        manifest,
        targetPath,
        tables: [],
        excludedTables: manifest.excludedTables,
        excludedConfigStateKeyPrefixes: manifest.excludedConfigStateKeyPrefixes,
        commit: materialized.commit,
      };
    }
    return {
      ...(await restoreGitBackupDirectory({
        sourcePath: materialized.path,
        targetPath,
        expectedIdentity: params.identity,
      })),
      commit: materialized.commit,
    };
  } finally {
    await cleanupGitBackupWorkspace(scratch);
  }
}

export async function readGitBackupLog(params: {
  repositoryPath: string;
  limit: number;
}): Promise<Array<{ commit: string; date: string; message: string }>> {
  await assertGitRepository(params.repositoryPath);
  const symbolicHead = await runGit(params.repositoryPath, ["symbolic-ref", "--quiet", "HEAD"]);
  if (symbolicHead.code === 0) {
    const headRef = symbolicHead.stdout.trim();
    const headExists = await runGit(params.repositoryPath, [
      "show-ref",
      "--verify",
      "--quiet",
      headRef,
    ]);
    if (headExists.code === 1 && headRef.startsWith("refs/heads/")) {
      return [];
    }
    if (headExists.code !== 0) {
      throw new Error(formatGitBackupCommandResult("git show-ref HEAD", headExists));
    }
  } else if (symbolicHead.code !== 1) {
    throw new Error(formatGitBackupCommandResult("git symbolic-ref HEAD", symbolicHead));
  }
  const result = await runGit(params.repositoryPath, [
    "log",
    `--max-count=${params.limit}`,
    "--pretty=format:%H%x09%cI%x09%s",
  ]);
  return requireGitCommandOutput(
    "git log",
    result,
    (command, failure) => new Error(formatGitBackupCommandResult(command, failure)),
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [commit = "", date = "", ...message] = line.split("\t");
      return { commit, date, message: message.join("\t") };
    });
}
