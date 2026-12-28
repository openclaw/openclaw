import fs from "node:fs";
import path from "node:path";
import { extractErrorCode, formatErrorMessage } from "../infra/errors.js";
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
import { hashPluginSourceFile, pluginSourceCopyIdentity } from "./plugin-source-file.js";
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

/** NFS before 4.2 has no copy request, so the client sends the bytes in any case. */
function lacksServerCopy(directory: string): boolean {
  try {
    const fd = fs.openSync(directory, "r");
    try {
      const mountId = /^mnt_id:\s+(\d+)$/mu.exec(
        fs.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8"),
      )?.[1];
      return fs
        .readFileSync("/proc/self/mountinfo", "utf8")
        .split("\n")
        .some(
          (line) =>
            line.startsWith(`${mountId} `) &&
            / - nfs4? \S+ (?:\S*,)?vers=(?:3|4\.[01])(?:,|$)/u.test(line),
        );
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function tryWriteFile(from: string, to: string, entry: fs.Stats, buffer: Buffer): boolean {
  const errors: unknown[] = [];
  const attempt = (step: () => void) => {
    try {
      step();
    } catch (error) {
      errors.push(error);
    }
  };
  try {
    const source = fs.openSync(from, "r");
    try {
      if (fs.readSync(source, buffer) !== entry.size) {
        return false;
      }
      const target = fs.openSync(to, "wx", entry.mode & 0o777);
      attempt(() => {
        const stat = fs.fstatSync(target);
        if (stat.uid !== entry.uid || stat.gid !== entry.gid) {
          try {
            fs.fchownSync(target, entry.uid, entry.gid);
          } catch {
            // The tree copy ignores a refused owner as well.
          }
        }
        if (stat.mode !== entry.mode) {
          fs.fchmodSync(target, entry.mode);
        }
        fs.writeFileSync(target, buffer.subarray(0, entry.size));
      });
      attempt(() => fs.closeSync(target));
    } finally {
      attempt(() => fs.closeSync(source));
    }
  } catch {
    return false;
  }
  if (errors.length === 0) {
    return true;
  }
  attempt(() => fs.unlinkSync(to));
  const [error] = errors;
  throw Object.assign(
    new Error(`${formatErrorMessage(error)}, copy '${from}' -> '${to}'`, { cause: error }),
    {
      code: extractErrorCode(error),
    },
  );
}

export function* copyPluginRecoveryFiles(
  input: PluginRecoveryCopyInput,
  directory: string,
  writeSmallFiles = false,
): Generator<
  Parameters<typeof fs.cpSync>,
  { copiedBytes: number; hashReadBytes: number; capturedIdentities: Map<string, string> },
  void
> {
  const { rootDir, boundaryRoot, references, namespaces } = input;
  const fileReferenceTargets = new Map<string, PluginNativeArtifactFact>();
  let copiedBytes = 0;
  const buffer =
    writeSmallFiles && process.platform === "linux" && lacksServerCopy(directory)
      ? Buffer.allocUnsafe(64 * 1024 + 1)
      : undefined;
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
          return !(
            buffer &&
            entry.isFile() &&
            entry.size < buffer.length &&
            (entry.mode & 0o7000) === 0 &&
            tryWriteFile(from, to, entry, buffer)
          );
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
      const identity = before?.isFile() && pluginSourceCopyIdentity(before);
      // Without a stable identity only the receipt can verify the file it will use.
      if (!identity) {
        continue;
      }
      const content = hashPluginSourceFile(target, directory);
      hashReadBytes += content.sizeBytes;
      const after = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
      if (
        after &&
        content.contentHash === fact.contentHash &&
        content.sizeBytes === fact.sizeBytes &&
        pluginSourceCopyIdentity(after) === identity
      ) {
        capturedIdentities.set(file, identity);
      }
    } catch {
      continue;
    }
  }
  return { copiedBytes, hashReadBytes, capturedIdentities };
}
