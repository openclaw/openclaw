import fs from "node:fs";
import path from "node:path";
import { isMissingPathError } from "../infra/errors.js";
import { isPathInside, relativePathEscapesRoot } from "../infra/path-guards.js";
import { SQLITE_STAGING_TOKEN_FILES } from "../infra/sqlite-staging-token.js";
import { readSqliteDatabaseAdmissionIdentity } from "../infra/sqlite-worker-identity.js";
import type {
  PluginNativeNamespaceFact,
  PluginSourceAdmissionReceipt,
} from "./plugin-source-admission.types.js";
import { resolvePluginSourceCapturesDirectory } from "./plugin-source-capture-path.js";

const relocation =
  "OpenClaw could not verify earlier capture storage inside this plugin. Reinstall the plugin from a clean source directory outside the configured capture storage, then reload it.";

const generationId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const stagingFiles = new Set<string>(SQLITE_STAGING_TOKEN_FILES);

function containsOnlyStagingFiles(root: string): boolean {
  const directory = fs.opendirSync(root);
  try {
    for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
      if (!entry.isFile() || !stagingFiles.has(entry.name)) {
        return false;
      }
    }
    return true;
  } finally {
    directory.closeSync();
  }
}

export function retainedPluginGenerationOutputs(
  receipts: readonly PluginSourceAdmissionReceipt[],
  stateDir: string,
  boundary: string,
  entries?: readonly string[],
) {
  const candidates = new Map<string, PluginNativeNamespaceFact>();
  for (const receipt of receipts) {
    for (const fact of Object.values(receipt.nativeNamespaces)) {
      const native = path.dirname(fact.capturedRoot);
      const root = path.dirname(native);
      if (path.basename(native) === "native" && isPathInside(boundary, root)) {
        if (!candidates.has(root) || fact.redirectedGeneration) {
          candidates.set(root, fact);
        }
      }
    }
  }
  const recorded = [...candidates];
  const configured = resolvePluginSourceCapturesDirectory(stateDir);
  return (file: string) => {
    const match = recorded.find(([root]) => isPathInside(root, file));
    if (match) {
      const [root, fact] = match;
      const physicalParent = fs.realpathSync.native(configured);
      if (
        !fact.redirectedGeneration &&
        (path.relative(physicalParent, path.dirname(root)) ||
          !path.relative(
            physicalParent,
            resolvePluginSourceCapturesDirectory(fs.realpathSync.native(stateDir)),
          ))
      ) {
        return false;
      }
      assertGeneration(root, fact, physicalParent, entries);
      return true;
    }
    const relative = path.relative(boundary, file);
    if (relativePathEscapesRoot(relative)) {
      return false;
    }
    const parts = relative.split(path.sep);
    for (let i = 0; i < parts.length; i++) {
      if (!generationId.test(parts[i]!)) {
        continue;
      }
      const root = path.join(boundary, ...parts.slice(0, i + 1));
      if (
        !fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ||
        !fs
          .lstatSync(path.join(root, SQLITE_STAGING_TOKEN_FILES[0]), { throwIfNoEntry: false })
          ?.isFile()
      ) {
        continue;
      }
      let physical: string;
      try {
        physical = fs.realpathSync.native(configured);
      } catch (cause) {
        if (isMissingPathError(cause)) {
          continue;
        }
        throw new Error(relocation, { cause });
      }
      if (!path.relative(physical, path.dirname(root))) {
        const hasPayload = ["native", "captures"].some((name) =>
          fs.lstatSync(path.join(root, name), { throwIfNoEntry: false })?.isDirectory(),
        );
        if (hasPayload || containsOnlyStagingFiles(root)) {
          throw new Error(relocation);
        }
      }
    }
    return false;
  };
}

function assertGeneration(
  root: string,
  fact: PluginNativeNamespaceFact,
  parent: string,
  entries?: readonly string[],
) {
  const witness = fact.redirectedGeneration;
  if (
    !witness ||
    witness.root !== root ||
    path.relative(parent, path.dirname(root)) ||
    !/^admission-[a-zA-Z0-9]{6}$/u.test(path.basename(fact.capturedRoot)) ||
    entries?.some(
      (file) => isPathInside(root, file) || isPathInside(root, fs.realpathSync.native(file)),
    )
  ) {
    throw new Error(relocation);
  }
  try {
    const dir = fs.lstatSync(root, { bigint: true });
    const token = fs.lstatSync(path.join(root, SQLITE_STAGING_TOKEN_FILES[0]), { bigint: true });
    if (
      dir.isDirectory() &&
      token.isFile() &&
      token.nlink === 1n &&
      readSqliteDatabaseAdmissionIdentity(dir) === witness.directoryIdentity &&
      readSqliteDatabaseAdmissionIdentity(token) === witness.tokenIdentity &&
      fs.realpathSync.native(fact.capturedRoot) === fact.capturedRoot &&
      fs.lstatSync(fact.capturedRoot).isDirectory()
    ) {
      return;
    }
  } catch (cause) {
    throw new Error(relocation, { cause });
  }
  throw new Error(relocation);
}
