import type { OpenClawConfig } from "../config/types.openclaw.js";
import { listDirectoryTreeStrict } from "../infra/directory-walk.js";
import { lstatIfExists } from "../infra/path-existence.js";
import { resolveSqliteDatabaseFilePaths } from "../infra/sqlite-files.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { shortenHomeInString } from "../utils.js";
import {
  captureCleanupPath,
  existingPaths,
  isUnsafeRemovalTarget,
  cleanupEntryMayRemoveUnlistedLink,
  collectCleanupPathDependencies,
  isCleanupEntryInside,
  type CleanupPathEntry,
} from "./cleanup-path-dependencies.js";
import { prepareAgentSessionCleanup } from "./cleanup-session-stores.js";

export async function assertSelectedCleanupEntryCurrent(expected: CleanupPathEntry): Promise<void> {
  const current = await captureCleanupPath(expected.requested);
  if (
    current.entry !== expected.entry ||
    current.parent !== expected.parent ||
    !expected.stat ||
    !current.stat ||
    current.stat.dev !== expected.stat.dev ||
    current.stat.ino !== expected.stat.ino ||
    current.stat.mode !== expected.stat.mode
  ) {
    throw new Error(
      `Cannot remove selected path ${shortenHomeInString(expected.requested)} because it changed after cleanup planning. Stop concurrent path changes and retry.`,
    );
  }
}

async function assertCredentialsPreserveResetData(
  credentials: CleanupPathEntry,
  workspaces: readonly string[],
  databases: readonly string[],
  registryAvailable: boolean,
) {
  const retained = await existingPaths([
    ...new Set([...workspaces, ...databases.flatMap(resolveSqliteDatabaseFilePaths)]),
  ]);
  const dependencies = await collectCleanupPathDependencies(retained);
  if (
    dependencies.entries.some(({ entry }) => isCleanupEntryInside(credentials.entry, entry)) ||
    dependencies.inputs.some(({ links }) =>
      links.some(
        (link) => link.kind === "unlisted" && cleanupEntryMayRemoveUnlistedLink(credentials, link),
      ),
    )
  ) {
    throw new Error(
      `Cannot remove credentials at ${shortenHomeInString(credentials.requested)} because a workspace or database depends on this path. Check OPENCLAW_OAUTH_DIR and select a separate credentials directory before retrying.`,
    );
  }
  if (!registryAvailable) {
    const suffixes = resolveSqliteDatabaseFilePaths(".sqlite");
    const possibleDatabase = (name: string) =>
      suffixes.some((suffix) => name.toLowerCase().endsWith(suffix));
    const conflict = credentials.stat?.isDirectory()
      ? (await listDirectoryTreeStrict(credentials.entry)).some(
          ({ dirent }) => dirent.isFile() && possibleDatabase(dirent.name),
        )
      : credentials.stat?.isFile() && possibleDatabase(credentials.entry);
    if (conflict) {
      throw new Error(
        "Cannot verify which agent databases to keep because the registry is unavailable. Check OPENCLAW_OAUTH_DIR and select a credentials directory without SQLite files before retrying.",
      );
    }
  }
}

// Extended stable does not have partial reset. Inspect the registry without repairing or
// migrating it, under the same ownership as session discovery and credential removal.
async function retainedResetDatabases(cfg: OpenClawConfig) {
  const { resolveConfiguredAgentDatabaseCandidatePaths } =
    await import("../config/sessions/targets.js");
  const { preflightOpenClawDatabaseSchemas } =
    await import("../state/openclaw-database-preflight.js");
  const { inspectDatabaseCandidatePresence } =
    await import("../state/openclaw-database-preflight-targets.js");
  const env = process.env;
  const configuredAgentDatabaseCandidatePaths = resolveConfiguredAgentDatabaseCandidatePaths(cfg, {
    env,
  });
  const state = resolveOpenClawStateSqlitePath(env);
  const present = inspectDatabaseCandidatePresence(state).status === "present";
  const paths = [state, ...configuredAgentDatabaseCandidatePaths];
  let registryAvailable = false;
  const schemas = await preflightOpenClawDatabaseSchemas(
    {
      env,
      preserveSourceArtifacts: true,
      configuredAgentDatabaseCandidatePaths,
      onRegisteredAgentDatabases: (targets) => {
        registryAvailable = present;
        paths.push(...targets.map(({ path }) => path));
      },
    },
    "runtime",
  );
  for (const refusal of schemas.agentRefusals ?? []) {
    paths.push(...refusal.paths);
  }
  paths.push(...[...schemas.incompatible, ...schemas.indeterminate].map(({ path }) => path));
  return { paths, registryAvailable };
}

export async function prepareResetCredentials(cleanup: {
  cfg: OpenClawConfig;
  oauthDir: string;
  workspaceDirs: readonly string[];
}) {
  const credentials = (await lstatIfExists(cleanup.oauthDir, "ENOENT"))
    ? await captureCleanupPath(cleanup.oauthDir)
    : undefined;
  let sessions;
  if (credentials?.stat) {
    if (isUnsafeRemovalTarget(credentials.entry)) {
      throw new Error(`Refusing to remove unsafe path: ${shortenHomeInString(cleanup.oauthDir)}`);
    }
    const { paths, registryAvailable } = await retainedResetDatabases(cleanup.cfg);
    sessions = await prepareAgentSessionCleanup(cleanup.cfg);
    await assertCredentialsPreserveResetData(
      credentials,
      cleanup.workspaceDirs,
      [
        ...paths,
        ...sessions.candidates.map((candidate) => candidate.path),
        ...(sessions.recoveryExclusions?.databasePaths ?? []),
      ],
      registryAvailable,
    );
  }
  return { credentials, sessions };
}
