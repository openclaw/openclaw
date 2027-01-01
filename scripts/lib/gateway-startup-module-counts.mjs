import { appendFileSync } from "node:fs";
import module from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** @param {string} url @param {string} [root] Measured source or package root. */
export function classifyLoadedModule(url, root) {
  const relativePath =
    root === undefined
      ? undefined
      : path.relative(root, fileURLToPath(url)).split(path.sep).join("/");
  const withinRoot =
    relativePath !== undefined &&
    relativePath !== ".." &&
    !relativePath.startsWith("../") &&
    !path.isAbsolute(relativePath);
  const pathname = withinRoot ? `/${relativePath}` : new URL(url).pathname;
  const dependency = pathname.split("/node_modules/").at(-1);
  if (dependency !== pathname) {
    return dependency.startsWith("@")
      ? dependency.split("/").slice(0, 2).join("/")
      : dependency.split("/").slice(0, 1).join("/");
  }
  if (root !== undefined && !withinRoot) {
    return "core";
  }
  // Gateway benchmarks may target an external --entry without knowing its root.
  const extension =
    root === undefined
      ? pathname.match(/\/dist\/extensions\/([^/]+)(?:\/|$)/u)
      : pathname.match(/^\/(?:dist\/|dist-runtime\/)?extensions\/([^/]+)(?:\/|$)/u);
  return extension ? `extensions/${extension[1]}` : "core";
}

/**
 * Counts loaded modules, not every filesystem read or native asset.
 * @param {string} text
 * @param {string} [root] Measured source or package root.
 * @returns {{ files: number, groups: Record<string, number> }}
 */
export function summarizeGatewayModuleLoads(text, root) {
  const modules = new Map();
  for (const line of text.split("\n").filter(Boolean)) {
    const { url } = JSON.parse(line);
    const pathname = new URL(url).pathname;
    modules.set(pathname, classifyLoadedModule(url, root));
  }
  /** @type {Map<string, number>} */
  const groups = new Map();
  for (const group of modules.values()) {
    groups.set(group, (groups.get(group) ?? 0) + 1);
  }
  return { files: modules.size, groups: Object.fromEntries(groups) };
}

const output = process.env.OPENCLAW_BENCH_MODULE_COUNTS;
if (output) {
  module.registerHooks({
    load(url, context, next) {
      const result = next(url, context);
      if (url.startsWith("file:")) {
        appendFileSync(output, `${JSON.stringify({ url })}\n`);
      }
      return result;
    },
  });
}
