import path from "node:path";
import { isExecutableFile, resolveExecutableFromPathEnv } from "./executable-path.js";
import { resolveEnvironmentValue } from "./process-env.js";

export type NodeNpm = { command: string; node: string };

export function resolveNodeNpm(node: string, env: NodeJS.ProcessEnv): NodeNpm {
  const windows = process.platform === "win32";
  const sibling = path.join(path.dirname(node), windows ? "npm.cmd" : "npm");
  if (isExecutableFile(sibling, { env })) {
    return { command: sibling, node };
  }
  const entries = (resolveEnvironmentValue(env, "PATH") ?? "")
    .split(path.delimiter)
    .map((entry) => (windows ? entry.replace(/^"(.*)"$/, "$1").trim() : entry));
  const extensions = { PATHEXT: ".EXE;.CMD" };
  const command = resolveExecutableFromPathEnv("npm", entries, extensions, {
    includeExtensionless: false,
    cwd: process.cwd(),
    useCache: false,
  });
  return { command: command ?? sibling, node };
}
