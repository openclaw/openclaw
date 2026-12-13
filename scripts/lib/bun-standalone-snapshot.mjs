import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  isStandalonePrivateDocumentation,
  standaloneResourceCategory,
} from "./bun-standalone-sidecar.mjs";

export const STANDALONE_RUNTIME_ROOTS = [
  "dist",
  "node_modules",
  "packages",
  "extensions",
  "skills",
  "custodian-skills",
  "docs",
];

/** Stage beside the output, which may itself be inside the checkout. */
export function createStandaloneStagingRoot(destinationRoot) {
  const parent = path.dirname(destinationRoot);
  fs.mkdirSync(parent, { recursive: true });
  const outputRoot = fs.mkdtempSync(path.join(parent, ".standalone-build-"));
  // Bun applies path aliases from the nearest tsconfig above a file, before node_modules.
  fs.writeFileSync(path.join(outputRoot, "tsconfig.json"), "{}\n");
  return outputRoot;
}

// Preserve pnpm workspace links while taking a fresh, checkout-independent snapshot.
export function copyStandaloneRuntime(sourceRoot, runtimeRoot) {
  fs.mkdirSync(runtimeRoot);
  const entries = [
    ...STANDALONE_RUNTIME_ROOTS,
    "package.json",
    "LICENSE",
    "THIRD_PARTY_NOTICES.md",
  ];
  entries.push(...fs.readdirSync(sourceRoot).filter((name) => name.endsWith(".mjs")));
  for (const entry of entries) {
    const source = path.join(sourceRoot, entry);
    const destination = path.join(runtimeRoot, entry);
    if (entry === "docs") {
      fs.cpSync(source, destination, {
        recursive: true,
        filter: (filename) => {
          const name = path.relative(sourceRoot, filename).split(path.sep).join("/");
          return (
            !isStandalonePrivateDocumentation(name) &&
            (fs.statSync(filename).isDirectory() || standaloneResourceCategory(name) !== undefined)
          );
        },
      });
      continue;
    }
    if (process.platform === "darwin") {
      const copy = spawnSync("/bin/cp", ["-cR", source, destination], { stdio: "inherit" });
      if (copy.status !== 0) {
        throw new Error(`Could not clone ${source}`);
      }
    } else {
      fs.cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
    }
  }
  fs.mkdirSync(path.join(runtimeRoot, "scripts"), { recursive: true });
  fs.copyFileSync(
    path.join(sourceRoot, "scripts/windows-cmd-helpers.mjs"),
    path.join(runtimeRoot, "scripts/windows-cmd-helpers.mjs"),
  );
}
