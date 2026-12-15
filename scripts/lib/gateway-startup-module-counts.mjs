import { appendFileSync } from "node:fs";
import module from "node:module";

/** @param {string} url */
export function classifyLoadedModule(url) {
  const pathname = new URL(url).pathname;
  const dependency = pathname.split("/node_modules/").at(-1);
  if (dependency !== pathname) {
    return dependency.startsWith("@")
      ? dependency.split("/").slice(0, 2).join("/")
      : dependency.split("/")[0];
  }
  const extension = pathname.match(/\/(?:dist\/|dist-runtime\/)?extensions\/([^/]+)\//u);
  return extension ? `extensions/${extension[1]}` : "core";
}

/**
 * Counts loaded modules, not every filesystem read or native asset.
 * @param {string} text
 * @returns {{ files: number, groups: Record<string, number> }}
 */
export function summarizeGatewayModuleLoads(text) {
  const modules = new Map();
  for (const line of text.split("\n").filter(Boolean)) {
    const { url } = JSON.parse(line);
    const pathname = new URL(url).pathname;
    modules.set(pathname, classifyLoadedModule(url));
  }
  /** @type {Record<string, number>} */
  const groups = {};
  for (const group of modules.values()) {
    groups[group] = (groups[group] ?? 0) + 1;
  }
  return { files: modules.size, groups };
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
