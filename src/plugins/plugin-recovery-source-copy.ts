import fs from "node:fs";
import path from "node:path";
import { copyFileDescriptorSync } from "@openclaw/fs-safe/advanced";
import { relativePluginPathInsideRootSync } from "./path-safety.js";
import type { PluginSourceCaptureStorage } from "./plugin-instance-invocation.types.js";
import {
  createPluginNativeReferenceValidator,
  linkPluginNativeReference,
} from "./plugin-native-reference.js";
import type {
  PluginNativeArtifactFact,
  PluginNativeNamespaceFact,
} from "./plugin-source-admission.types.js";
import type { pluginSourceCaptureDirectory } from "./plugin-source-capture-context.js";
import {
  hashPluginSourceFile,
  pluginSourceStatIdentity,
  SMALL_SOURCE_COPY_BYTES,
} from "./plugin-source-file.js";
import type { PluginCapturedSourceFact } from "./plugin-source-verification.js";

export type PluginRecoveryCopyInput = {
  rootDir: string;
  boundaryRoot: string;
  references?: ReadonlyMap<string, PluginNativeArtifactFact>;
  namespaces?: ReadonlyMap<string, PluginNativeNamespaceFact>;
  /** Hashed files keyed relative to boundaryRoot; verified copies are admitted by identity. */
  files?: ReadonlyMap<string, PluginCapturedSourceFact>;
  measureBytes: boolean;
};
export type PluginRecoveryCaptureInput = PluginRecoveryCopyInput & {
  storage: PluginSourceCaptureStorage;
  directory?: ReturnType<typeof pluginSourceCaptureDirectory.getStore>;
};

function tryCloneFile(from: string, to: string): boolean {
  try {
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch {
    return false;
  }
}

function tryWriteFile(from: string, to: string, entry: fs.Stats): boolean {
  const source = fs.openSync(from, "r");
  try {
    const target = fs.openSync(to, "wx", entry.mode & 0o777);
    try {
      const created = fs.fstatSync(target);
      if (created.uid === entry.uid && created.gid === entry.gid && created.mode === entry.mode) {
        copyFileDescriptorSync(source, target);
        return true;
      }
    } finally {
      fs.closeSync(target);
    }
  } finally {
    fs.closeSync(source);
  }
  fs.unlinkSync(to);
  return false;
}

export function* copyPluginRecoveryFiles(
  input: PluginRecoveryCopyInput,
  directory: string,
): Generator<
  Parameters<typeof fs.cpSync>,
  { copiedBytes: number; hashReadBytes: number; capturedIdentities: Map<string, string> },
  void
> {
  const { rootDir, boundaryRoot, references, namespaces } = input;
  const fileReferenceTargets = new Map<string, PluginNativeArtifactFact>();
  let copiedBytes = 0;
  let smallFiles: "clone" | "write" | "tree" = process.platform === "linux" ? "clone" : "tree";
  yield [
    boundaryRoot,
    directory,
    {
      recursive: true,
      verbatimSymlinks: true,
      filter: (from, to) => {
        const fact = references?.get(from);
        if (!fact) {
          const entry = fs.lstatSync(from);
          if (input.measureBytes && entry.isFile()) {
            copiedBytes += entry.size;
          }
          if (entry.isSymbolicLink()) {
            const target = fs.readlinkSync(from);
            const relative = path.isAbsolute(target)
              ? relativePluginPathInsideRootSync(boundaryRoot, target)
              : undefined;
            const directoryLink = fs.statSync(from, { throwIfNoEntry: false })?.isDirectory();
            if (relative !== undefined || directoryLink) {
              fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
              fs.symlinkSync(
                relative === undefined
                  ? target
                  : path.relative(path.dirname(to), path.join(directory, relative)),
                to,
                directoryLink ? "junction" : "file",
              );
              return false;
            }
          }
          if (smallFiles !== "tree" && entry.isFile() && entry.size <= SMALL_SOURCE_COPY_BYTES) {
            if (smallFiles === "clone" && !tryCloneFile(from, to)) {
              smallFiles = "write";
            }
            if (smallFiles === "write" && !tryWriteFile(from, to, entry)) {
              smallFiles = "tree";
            }
            return smallFiles === "tree";
          }
          return true;
        }
        if (linkPluginNativeReference(fact.capturedPath, to, fact) !== "symlink") {
          fileReferenceTargets.set(to, fact);
        }
        return false;
      },
    },
  ];
  const assertReference = createPluginNativeReferenceValidator(directory, rootDir);
  for (const [target, fact] of fileReferenceTargets) {
    assertReference(target, fact, namespaces!.get(fact.namespace)!);
  }
  // Verify each handoff copy against the hash the preparation recorded, off the main thread,
  // so the receipt can admit the unchanged copy by identity instead of rereading it.
  const capturedIdentities = new Map<string, string>();
  // Verification runs in the broker, outside the requester's metrics, so it reports its reads.
  let hashReadBytes = 0;
  for (const [file, fact] of input.files ?? []) {
    const target = path.join(directory, file);
    if (references?.has(path.join(boundaryRoot, file))) {
      continue;
    }
    // Verification only grants a shortcut; any failure leaves the file to the receipt's full read.
    try {
      const before = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
      if (!before?.isFile()) {
        continue;
      }
      const content = hashPluginSourceFile(target, directory);
      hashReadBytes += content.sizeBytes;
      const after = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
      const identity = after && pluginSourceStatIdentity(after);
      if (
        identity &&
        content.contentHash === fact.contentHash &&
        content.sizeBytes === fact.sizeBytes &&
        pluginSourceStatIdentity(before) === identity
      ) {
        capturedIdentities.set(file, identity);
      }
    } catch {
      continue;
    }
  }
  return { copiedBytes, hashReadBytes, capturedIdentities };
}
