// Native Node tooling imports this source without a TypeScript resolver.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runtimeProcessDependencyEntrypoints } from "./runtime-process-dependency-manifest.ts";
import { resolveRuntimeDependencyEntrypointUrl } from "./runtime-process-dependency-url.ts";

/** Runs the packaged npm CLI with the current JavaScript runtime. */
export function resolveBundledNpmCommand(args: readonly string[]): [string, string, ...string[]] {
  let cliPath: string = runtimeProcessDependencyEntrypoints.npm.specifier;
  try {
    const resolvedCliPath = fileURLToPath(
      resolveRuntimeDependencyEntrypointUrl("npm", import.meta.url),
    );
    cliPath = resolvedCliPath;
    if (!fs.statSync(resolvedCliPath).isFile()) {
      throw new Error("Not a regular file");
    }
    return [process.execPath, resolvedCliPath, ...args];
  } catch (cause) {
    throw Object.assign(
      new Error(
        `Bundled npm CLI is missing: ${cliPath}. Reinstall OpenClaw to restore npm/bin/npm-cli.js.`,
        { cause },
      ),
      { code: "BUNDLED_NPM_CLI_NOT_FOUND", name: "BundledNpmCliNotFoundError" },
    );
  }
}

/** Bun must run the packaged CLI directly; npm's executable requires Node. */
export function resolveNpmCommand(args: readonly string[]): [string, ...string[]] {
  return process.versions.bun ? resolveBundledNpmCommand(args) : ["npm", ...args];
}

/** The npm that ships with this Node, as the package updater uses it. */
export function npmBesideNode(node: string): string {
  return path.join(path.dirname(node), process.platform === "win32" ? "npm.cmd" : "npm");
}
