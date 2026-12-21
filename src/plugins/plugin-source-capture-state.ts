import fs from "node:fs";
import path from "node:path";
import { hasErrnoCode } from "../infra/errno.js";
import { clearPluginSourceCaptureModuleCache } from "./native-module-require.js";

export function createPluginSourceCaptureState(owner: {
  directory: string;
  outputRoot?: string;
  assertAvailable?(): void;
  dispose(): void;
  disposeAsync(): Promise<void>;
}) {
  const { directory } = owner;
  const additions = new Set<string>();
  const captureFailures = new Map<string, unknown>();
  let disposed = false;
  const acquire = <T>(capture: () => T) => {
    owner.assertAvailable?.();
    if (disposed) {
      throw new Error("Plugin module capture has been disposed");
    }
    try {
      const value = capture();
      return { value, additions: [...additions] };
    } catch (error) {
      for (const filename of additions) {
        captureFailures.set(filename, error);
      }
      throw error;
    } finally {
      additions.clear();
    }
  };
  const assertModuleAvailable = (filename: string) => {
    owner.assertAvailable?.();
    if (captureFailures.has(filename)) {
      throw captureFailures.get(filename);
    }
  };
  const beginDisposal = () => {
    disposed = true;
    clearPluginSourceCaptureModuleCache(directory);
    captureFailures.clear();
  };
  return {
    additions,
    capture: acquire,
    assertModuleAvailable,
    directory,
    outputRoot: owner.outputRoot,
    linkHost: (hostRoot: string, verifyOnly = false) => {
      assertModuleAvailable(directory);
      if (disposed) {
        throw new Error("Plugin module capture has been disposed");
      }
      const modules = path.join(directory, "node_modules");
      const parent = fs.lstatSync(modules, { throwIfNoEntry: false });
      if (parent && !parent.isDirectory()) {
        throw new Error(`Plugin host link parent is outside its captured source: ${modules}`);
      }
      const link = path.join(modules, "openclaw");
      const entry = fs.lstatSync(link, { throwIfNoEntry: false });
      if (entry?.isSymbolicLink()) {
        try {
          if (fs.realpathSync(link) === hostRoot) {
            return;
          }
        } catch (error) {
          if (!hasErrnoCode(error, "ENOENT")) {
            throw error;
          }
        }
      }
      if (verifyOnly || (entry && !entry.isSymbolicLink())) {
        throw new Error(`Plugin host link does not resolve to its prepared host: ${link}`);
      }
      if (!parent) {
        fs.mkdirSync(modules, { recursive: true, mode: 0o700 });
      }
      if (entry) {
        fs.unlinkSync(link);
      }
      fs.symlinkSync(hostRoot, link, "junction");
    },
    dispose: () => {
      beginDisposal();
      owner.dispose();
    },
    disposeAsync: async () => {
      beginDisposal();
      await owner.disposeAsync();
    },
  };
}
