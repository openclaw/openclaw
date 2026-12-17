import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { resolveExecutablePath } from "../../src/infra/executable-path.js";
import { resolveTestNodeExecPath } from "../../src/test-utils/node-process.js";

export function requireNodeTool(command: "node" | "npm"): string {
  if (command === "node") {
    return resolveTestNodeExecPath();
  }
  const bundled = path.join(
    path.dirname(resolveTestNodeExecPath()),
    process.platform === "win32" ? "npm.cmd" : "npm",
  );
  const executable = existsSync(bundled) ? bundled : resolveExecutablePath(command);
  if (!executable) {
    throw new Error(`Node tool fixture requires ${command} on PATH.`);
  }
  return path.resolve(executable);
}

export function stripNodeTypeScriptTypes(source: string): string {
  return execFileSync(
    requireNodeTool("node"),
    [
      "--disable-warning=ExperimentalWarning",
      "--input-type=module",
      "--eval",
      'import { readFileSync } from "node:fs"; import { stripTypeScriptTypes } from "node:module"; process.stdout.write(stripTypeScriptTypes(readFileSync(0, "utf8")));',
    ],
    { encoding: "utf8", input: source },
  );
}
