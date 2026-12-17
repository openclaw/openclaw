import fs from "node:fs";
import path from "node:path";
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
import { pluginSourceStatIdentity } from "./plugin-source-file.js";
import type { PluginCapturedSourceFact } from "./plugin-source-verification.js";

export type PluginRecoveryCopyInput = {
  rootDir: string;
  boundaryRoot: string;
  references?: ReadonlyMap<string, PluginNativeArtifactFact>;
  namespaces?: ReadonlyMap<string, PluginNativeNamespaceFact>;
  /** Hashed files keyed relative to boundaryRoot; their copies inherit stat-verified trust. */
  files?: ReadonlyMap<string, PluginCapturedSourceFact>;
  measureBytes: boolean;
};
export type PluginRecoveryCaptureInput = PluginRecoveryCopyInput & {
  storage: PluginSourceCaptureStorage;
  directory?: ReturnType<typeof pluginSourceCaptureDirectory.getStore>;
};
export function* copyPluginRecoveryFiles(
  input: PluginRecoveryCopyInput,
  directory: string,
): Generator<
  Parameters<typeof fs.cpSync>,
  { copiedBytes: number; capturedIdentities: Map<string, string> },
  void
> {
  const { rootDir, boundaryRoot, references, namespaces } = input;
  const fileReferenceTargets = new Map<string, PluginNativeArtifactFact>();
  let copiedBytes = 0;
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
  // A copy of a file still at the identity it was hashed at carries those bytes; the receipt
  // checks the copy's identity instead of rereading it.
  const capturedIdentities = new Map<string, string>();
  for (const [file, fact] of input.files ?? []) {
    const copied = fs.lstatSync(path.join(directory, file), {
      bigint: true,
      throwIfNoEntry: false,
    });
    const source = fs.lstatSync(path.join(boundaryRoot, file), {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (
      copied?.isFile() &&
      source &&
      fact.capturedIdentity !== undefined &&
      pluginSourceStatIdentity(source) === fact.capturedIdentity
    ) {
      capturedIdentities.set(file, pluginSourceStatIdentity(copied));
    }
  }
  return { copiedBytes, capturedIdentities };
}
