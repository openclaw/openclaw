import { registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveGlobalSingleton } from "../src/shared/global-singleton.js";

export const nativeSdkTestGraph = resolveGlobalSingleton(
  Symbol.for("openclaw.nativeSdkTestGraph"),
  () => ({ generation: 0, installed: false }),
);

// Node's ESM cache outlives require.cache and Vitest's evaluated modules. A native
// SDK facade can also be supplied directly by the plugin loader's alias hook.
export function trackNativeSdkTestGraph(root: string): void {
  if (nativeSdkTestGraph.installed || process.versions.bun) {
    return;
  }
  const source = pathToFileURL(path.join(root, "src") + path.sep).href;
  const packages = pathToFileURL(path.join(root, "packages") + path.sep).href;
  const sdk = new URL("plugin-sdk/", source).href;
  const parameter = "openclaw-test-sdk";
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      // SDK facades can reach the same host module directly or through a workspace package.
      if (!result.url.startsWith(source) && !result.url.startsWith(packages)) {
        return result;
      }
      const parent = context.parentURL;
      const inherited = parent?.includes(parameter)
        ? new URL(parent).searchParams.get(parameter)
        : null;
      if (inherited === null && !parent?.startsWith(sdk) && !result.url.startsWith(sdk)) {
        return result;
      }
      // Late imports from a retired graph must not borrow a newer file's owners.
      const url = new URL(result.url);
      url.searchParams.set(parameter, inherited ?? String(nativeSdkTestGraph.generation));
      return { ...result, url: url.href };
    },
  });
  nativeSdkTestGraph.installed = true;
}
