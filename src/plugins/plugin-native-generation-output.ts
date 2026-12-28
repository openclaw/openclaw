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
const unobservableParent =
  "OpenClaw could not compare the configured capture storage with this plugin directory. Retry when the storage location is readable, or reinstall the plugin from a clean source directory outside capture storage.";

const generationId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const stagingFiles = new Set<string>(SQLITE_STAGING_TOKEN_FILES);
type GenerationOutput = Pick<PluginNativeNamespaceFact, "capturedRoot" | "redirectedGeneration">;

export function collectedPluginGenerationOutputs(
  receipt: PluginSourceAdmissionReceipt | undefined,
  stateDir: string,
): PluginSourceAdmissionReceipt["priorGenerationOutputs"] {
  if (!receipt?.priorGenerationOutputs) {
    return undefined;
  }
  const collected: NonNullable<PluginSourceAdmissionReceipt["priorGenerationOutputs"]> = {};
  let parent: string;
  try {
    parent = fs.realpathSync.native(resolvePluginSourceCapturesDirectory(stateDir));
  } catch {
    return undefined;
  }
  for (const [id, witness] of Object.entries(receipt.priorGenerationOutputs)) {
    if (
      path.relative(parent, path.dirname(witness.root)) ||
      !generationId.test(path.basename(witness.root))
    ) {
      continue;
    }
    try {
      if (!fs.lstatSync(witness.root, { throwIfNoEntry: false })) {
        collected[id] = witness;
      }
    } catch {
      continue;
    }
  }
  return Object.keys(collected).length ? collected : undefined;
}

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

function isConfiguredCaptureParent(configured: string, reached: string): boolean | undefined {
  try {
    return path.relative(fs.realpathSync.native(configured), reached) === "";
  } catch (error) {
    if (isMissingPathError(error)) {
      return false;
    }
  }
  // A denied canonical name does not establish placement. Compare both physical
  // directories before treating ordinary package files as unverified storage.
  try {
    const expected = fs.statSync(configured, { bigint: true, throwIfNoEntry: false });
    if (!expected || !expected.isDirectory()) {
      return false;
    }
    const actual = fs.statSync(reached, { bigint: true });
    if (
      !actual.isDirectory() ||
      expected.dev <= 0n ||
      expected.ino <= 0n ||
      actual.dev <= 0n ||
      actual.ino <= 0n
    ) {
      return undefined;
    }
    return expected.dev === actual.dev && expected.ino === actual.ino;
  } catch {
    return undefined;
  }
}

export function retainedPluginGenerationOutputs(
  receipts: readonly PluginSourceAdmissionReceipt[],
  stateDir: string,
  boundary: string,
  entries?: readonly string[],
) {
  const candidates = new Map<string, GenerationOutput[]>();
  for (const receipt of receipts) {
    const prior = Object.entries(receipt.priorGenerationOutputs ?? {}).map(
      ([capturedRoot, redirectedGeneration]) => ({ capturedRoot, redirectedGeneration }),
    );
    for (const fact of [...prior, ...Object.values(receipt.nativeNamespaces)]) {
      const native = path.dirname(fact.capturedRoot);
      const root = path.dirname(native);
      if (path.basename(native) === "native" && isPathInside(boundary, root)) {
        const outputs = candidates.get(root);
        if (outputs) {
          outputs.push(fact);
        } else {
          candidates.set(root, [fact]);
        }
      }
    }
  }
  const recorded = [...candidates];
  const configured = resolvePluginSourceCapturesDirectory(stateDir);
  return (file: string) => {
    const match = recorded.find(([root]) => isPathInside(root, file));
    if (match) {
      const [root, facts] = match;
      const parent = path.dirname(root);
      const matches = isConfiguredCaptureParent(configured, parent);
      if (matches === undefined) {
        throw new Error(unobservableParent);
      }
      if (!facts.some((fact) => fact.redirectedGeneration)) {
        if (!matches) {
          return false;
        }
        let stateParent: string;
        try {
          stateParent = resolvePluginSourceCapturesDirectory(fs.realpathSync.native(stateDir));
        } catch (cause) {
          throw new Error(unobservableParent, { cause });
        }
        if (!path.relative(parent, stateParent)) {
          return false;
        }
        throw new Error(relocation);
      }
      if (!matches) {
        throw new Error(relocation);
      }
      assertGeneration(root, facts, entries);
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
      const matches = isConfiguredCaptureParent(configured, path.dirname(root));
      if (matches === false) {
        continue;
      }
      const hasPayload = ["native", "captures"].some((name) =>
        fs.lstatSync(path.join(root, name), { throwIfNoEntry: false })?.isDirectory(),
      );
      if (hasPayload || containsOnlyStagingFiles(root)) {
        throw new Error(matches ? relocation : unobservableParent);
      }
    }
    return false;
  };
}

function assertGeneration(root: string, facts: GenerationOutput[], entries?: readonly string[]) {
  if (
    entries?.some(
      (file) => isPathInside(root, file) || isPathInside(root, fs.realpathSync.native(file)),
    )
  ) {
    throw new Error(relocation);
  }
  try {
    const dir = fs.lstatSync(root, { bigint: true });
    const token = fs.lstatSync(path.join(root, SQLITE_STAGING_TOKEN_FILES[0]), { bigint: true });
    const directoryIdentity = readSqliteDatabaseAdmissionIdentity(dir);
    const tokenIdentity = readSqliteDatabaseAdmissionIdentity(token);
    if (
      dir.isDirectory() &&
      token.isFile() &&
      token.nlink === 1n &&
      facts.some(
        ({ capturedRoot, redirectedGeneration: witness }) =>
          witness?.root === root &&
          witness.directoryIdentity === directoryIdentity &&
          witness.tokenIdentity === tokenIdentity &&
          /^admission-[a-zA-Z0-9]{6}$/u.test(path.basename(capturedRoot)) &&
          fs.lstatSync(capturedRoot, { throwIfNoEntry: false })?.isDirectory() &&
          fs.realpathSync.native(capturedRoot) === capturedRoot,
      )
    ) {
      return;
    }
  } catch (cause) {
    throw new Error(relocation, { cause });
  }
  throw new Error(relocation);
}
