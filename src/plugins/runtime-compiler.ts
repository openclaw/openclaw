import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { resolveRuntimeWorkerArgv, resolveRuntimeWorkerEnv } from "../infra/runtime-worker-url.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

export const catalogOperations = resolveGlobalSingleton<{
  pending?: Promise<void>;
  failure?: unknown;
}>(
  Symbol.for("openclaw.controlUiPluginCatalogOperations"),
  () => ({}),
  async (state) => {
    await state.pending;
    if ("failure" in state) {
      throw state.failure;
    }
  },
  "plugin-registry",
);

export function createPluginBrowserCompiler() {
  let child: ChildProcess | undefined;
  let closed: Promise<unknown[]> | undefined;
  return {
    async imports(source: string) {
      if (!child) {
        const entry = resolveRuntimeProcessEntrypointUrl("pluginBrowserCompiler");
        child = spawn(process.execPath, resolveRuntimeWorkerArgv(entry), {
          env: resolveRuntimeWorkerEnv(entry, process.env),
          windowsHide: true,
          stdio: ["ignore", "ignore", "inherit", "ipc"],
        });
        closed = once(child, "close");
      }
      const response = once(child, "message");
      child.send!(source);
      const [imports] = await Promise.race([response, closed!]);
      if (!Array.isArray(imports)) {
        throw new Error("Browser compiler exited before replying");
      }
      // SAFETY: Our private host sends only esbuild import records; close tuples were rejected above.
      return imports as import("esbuild").Metafile["outputs"][string]["imports"];
    },
    async [Symbol.asyncDispose]() {
      try {
        if (child?.connected) {
          child.send!(false);
        }
        if (closed) {
          const [code] = await closed;
          if (code !== 0) {
            throw new Error("Browser compiler did not close cleanly");
          }
        }
      } catch (error) {
        catalogOperations.failure ??= error;
        throw error;
      }
    },
  };
}
