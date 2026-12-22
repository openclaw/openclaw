import { randomBytes } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import { resolveOpenClawStateDirForDatabasePath } from "../state/openclaw-state-db.paths.js";

function realpathIfPresent(target: string): string | undefined {
  try {
    return fsSync.realpathSync.native(target);
  } catch {
    return undefined;
  }
}

function managedGenerationOf(
  releases: string,
  packageRoot: string,
): { generation: string } | undefined {
  const resolvedReleases = realpathIfPresent(releases);
  const resolvedPackage = realpathIfPresent(packageRoot);
  if (!resolvedReleases || !resolvedPackage) {
    return undefined;
  }
  // A generation keeps its package at `lib/node_modules/openclaw` or `node_modules/openclaw`.
  if (!resolvedPackage.startsWith(`${resolvedReleases}${path.sep}`)) {
    return undefined;
  }
  const [generation, ...packagePath] = path
    .relative(resolvedReleases, resolvedPackage)
    .split(path.sep);
  if (
    !generation ||
    generation.startsWith(".") ||
    packagePath.length < 2 ||
    packagePath.at(-1) !== "openclaw" ||
    packagePath.at(-2) !== "node_modules"
  ) {
    return undefined;
  }
  return { generation };
}

/**
 * Keeps the generation this child serves from reclaimed while it runs. The node
 * launcher drops a matching lease for its own runtime; a supervisor started
 * from a package without that support still holds its generation through this
 * lease. A lease left behind by a dead process is ignored by the reader.
 */
export function acquireManagedNodeRuntimeLease(params: {
  /** The state database path the launcher handed to this managed child. */
  databasePath: string;
  /** The running OpenClaw package; defaults to the executable's package root. */
  packageRoot?: string;
}): () => void {
  const packageRoot = params.packageRoot ?? path.dirname(path.resolve(process.argv[1] ?? ""));
  if (!packageRoot) {
    return () => {};
  }
  const releases = path.join(
    resolveOpenClawStateDirForDatabasePath(params.databasePath),
    "node-runtime",
    "releases",
  );
  const managed = managedGenerationOf(releases, packageRoot);
  if (!managed) {
    return () => {};
  }
  const directory = path.join(releases, ".leases", managed.generation);
  const lease = path.join(directory, `${process.pid}-unknown-${randomBytes(4).toString("hex")}`);
  try {
    fsSync.mkdirSync(directory, { recursive: true });
    fsSync.writeFileSync(lease, "");
  } catch (error) {
    // A missing lease only loses protection for this generation; serving still wins.
    process.stderr.write(`openclaw: could not record the node runtime lease: ${String(error)}\n`);
    return () => {};
  }
  return () => {
    try {
      fsSync.rmSync(lease, { force: true });
    } catch (error) {
      process.stderr.write(
        `openclaw: could not release the node runtime lease: ${String(error)}\n`,
      );
    }
  };
}
