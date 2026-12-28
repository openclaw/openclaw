import fs from "node:fs";
import path from "node:path";
import { isPathInside } from "../infra/path-guards.js";
import { SQLITE_STAGING_TOKEN_FILES } from "../infra/sqlite-staging-token.js";
import { readSqliteDatabaseAdmissionIdentity } from "../infra/sqlite-worker-identity.js";
import type {
  PluginNativeNamespaceFact,
  PluginSourceAdmissionReceipt,
} from "./plugin-source-admission.types.js";
import { resolvePluginSourceCapturesDirectory } from "./plugin-source-capture-path.js";

const relocation =
  "OpenClaw could not verify earlier capture storage inside this plugin. Restart the Gateway to reclaim unused captures. Reinstall the plugin from a clean source directory outside the configured capture storage, then reload it.";

export function retainedPluginGenerationOutputs(
  receipts: readonly PluginSourceAdmissionReceipt[],
  stateDir: string,
  boundary: string,
  entries?: readonly string[],
) {
  // Never query state storage for unrelated packages. The installation owner's
  // records identify candidates, but only the live directory and token can exclude one.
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
  if (!candidates.size) {
    return undefined;
  }
  const owned: Array<[string, PluginNativeNamespaceFact]> = [];
  const managedParents = new Set<string>();
  for (const [root, fact] of candidates) {
    // Reclamation is normal. A missing directory grants no exclusion. A
    // substituted directory or junction must never inherit the old receipt.
    const dir = fs.lstatSync(root, { bigint: true, throwIfNoEntry: false });
    if (!dir) {
      continue;
    }
    const physicalParent = fs.realpathSync.native(resolvePluginSourceCapturesDirectory(stateDir));
    const ordinaryParent = resolvePluginSourceCapturesDirectory(fs.realpathSync.native(stateDir));
    if (
      !fact.redirectedGeneration &&
      (path.relative(physicalParent, path.dirname(root)) ||
        !path.relative(physicalParent, ordinaryParent))
    ) {
      continue;
    }
    assertGeneration(root, fact, physicalParent, entries);
    owned.push([root, fact]);
    managedParents.add(physicalParent);
  }
  return (file: string) => {
    const match = owned.find(([root]) => isPathInside(root, file));
    if (!match) {
      // Replacing an installed receipt can leave its previous output awaiting
      // startup reclamation. An ambiguous subtree is neither input nor exempt.
      if (
        managedParents.has(path.dirname(file)) &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(path.basename(file)) &&
        fs.lstatSync(file, { throwIfNoEntry: false })?.isDirectory() &&
        fs.lstatSync(path.join(file, "native"), { throwIfNoEntry: false })?.isDirectory() &&
        fs
          .lstatSync(path.join(file, SQLITE_STAGING_TOKEN_FILES[0]), { throwIfNoEntry: false })
          ?.isFile()
      ) {
        throw new Error(relocation);
      }
      return false;
    }
    // A source scan and its later consistency check may straddle a replacement.
    assertGeneration(
      match[0],
      match[1],
      fs.realpathSync.native(resolvePluginSourceCapturesDirectory(stateDir)),
      entries,
    );
    return true;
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
