import fs from "node:fs/promises";
import path from "node:path";
import { canonicalPathFromExistingAncestor } from "@openclaw/fs-safe/advanced";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { parseBunCliLauncher, renderBunCliLauncher } from "../../scripts/lib/bun-cli-launcher.mjs";
import { ignoreMissingPath as ignoreMissingUpdateCandidateFile } from "./errno.js";
import { hasErrnoCode } from "./errors.js";
import { isPathInside } from "./path-guards.js";
import {
  hasInnerExpansion,
  joinLeadingExpansion,
  readShellLauncherWords,
  rewriteShellLauncher,
  splitLeadingExpansion,
} from "./update-launcher-shell.js";
import { createRuntimePathLookup } from "./update-runtime-path-index.js";

export type RuntimeRelocation = {
  sourceRoot: string;
  destinationRoot: string;
  sourceAliases?: string[];
};

type PreparedRuntimeRelocations = {
  rules: readonly RuntimeRelocation[];
  find: (value: string) => { root: string; relocation: RuntimeRelocation } | undefined;
};
type RuntimeRelocations = readonly RuntimeRelocation[] | PreparedRuntimeRelocations;

const windowsLauncherRelativePath =
  /(\$(?:basedir_abs|basedir_win|basedir)[/\\]|%~dp0\\)([^"\r\n]+)/gu;
const SHELL_BASEDIR = new Set(["basedir", "basedir_abs", "basedir_win"]);

function usesPhysicalBasedir(content: string): boolean {
  return /^[ \t]*basedir_abs=/mu.test(content);
}

export async function resolveLauncherShellFile(file: string, content: string): Promise<string> {
  return usesPhysicalBasedir(content)
    ? path.join(await fs.realpath(path.dirname(file)), path.basename(file))
    : file;
}

function isWindowsLauncher(file: string): boolean {
  return /\.(?:cmd|ps1)$/iu.test(file);
}

function readShellRelativeTargets(content: string): string[] {
  const targets: string[] = [];
  for (const word of readShellLauncherWords(content)) {
    const leading = splitLeadingExpansion(word.value);
    if (
      leading &&
      SHELL_BASEDIR.has(leading.name) &&
      leading.rest.startsWith("/") &&
      !hasInnerExpansion(leading.rest)
    ) {
      targets.push(leading.rest.slice(1));
    }
  }
  return targets;
}

export async function resolveRuntimeLauncherTargets(
  file: string,
  entryName: string,
  knownContent?: string,
): Promise<string[]> {
  const content = knownContent ?? (await fs.readFile(file, "utf8"));
  const bunLauncher = parseBunCliLauncher(content);
  if (bunLauncher) {
    return [bunLauncher.entryPath];
  }
  const base = path.dirname(await resolveLauncherShellFile(file, content));
  const relatives = isWindowsLauncher(file)
    ? [...content.matchAll(windowsLauncherRelativePath)]
        .map((match) => match[2]!.replaceAll("\\", path.sep))
        .filter((relative) => !/[$%]/u.test(relative))
    : readShellRelativeTargets(content);
  return relatives
    .filter((relative) => path.basename(relative) === entryName)
    .map((relative) => path.resolve(base, relative));
}

export async function verifyRuntimeLauncher(
  file: string,
  entryName: string,
): Promise<"verified" | "unknown-format"> {
  if ((await fs.lstat(file)).isSymbolicLink()) {
    await fs.stat(file);
    return "verified";
  }
  const targets = await resolveRuntimeLauncherTargets(file, entryName);
  if (targets.length === 0) {
    return "unknown-format";
  }
  for (const target of new Set(targets)) {
    await fs.access(target);
  }
  return "verified";
}

export function prepareRuntimeRelocations(
  relocations: RuntimeRelocations,
): PreparedRuntimeRelocations {
  if ("rules" in relocations) {
    return relocations;
  }
  return {
    rules: relocations,
    find: createRuntimePathLookup(
      relocations.flatMap((relocation) =>
        [relocation.sourceRoot, ...(relocation.sourceAliases ?? [])].map(
          (root) => [root, { root, relocation }] as const,
        ),
      ),
    ),
  };
}

export function relocateRuntimePath(value: string, relocations: RuntimeRelocations): string {
  if ("rules" in relocations) {
    const match = relocations.find(value);
    return match
      ? path.join(match.relocation.destinationRoot, path.relative(match.root, value))
      : value;
  }
  for (const relocation of relocations) {
    const root = [relocation.sourceRoot, ...(relocation.sourceAliases ?? [])].find((candidate) =>
      isPathInside(candidate, value),
    );
    if (root) {
      return path.join(relocation.destinationRoot, path.relative(root, value));
    }
  }
  return value;
}

async function isOptionalPackageLink(file: string): Promise<boolean> {
  const parent = path.dirname(file);
  const modules = path.basename(parent).startsWith("@") ? path.dirname(parent) : parent;
  if (path.basename(modules) !== "node_modules") {
    return false;
  }
  const name = path.relative(modules, file).split(path.sep).join("/");
  const owner = path.dirname(modules);
  const roots = [owner];
  if (path.basename(path.dirname(owner)) === ".pnpm") {
    for (const entry of await fs.readdir(modules, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) {
        continue;
      }
      const directory = path.join(modules, entry.name);
      if (entry.name.startsWith("@")) {
        for (const child of await fs.readdir(directory, { withFileTypes: true })) {
          if (child.isDirectory()) {
            roots.push(path.join(directory, child.name));
          }
        }
      } else {
        roots.push(directory);
      }
    }
  }
  for (const root of roots) {
    const content = await fs
      .readFile(path.join(root, "package.json"), "utf8")
      .catch(ignoreMissingUpdateCandidateFile);
    const manifest: unknown = content === undefined ? undefined : JSON.parse(content);
    if (
      isRecord(manifest) &&
      isRecord(manifest.optionalDependencies) &&
      typeof manifest.optionalDependencies[name] === "string"
    ) {
      return true;
    }
  }
  return false;
}

export async function relocateRuntimeSymlink(
  file: string,
  sourceFile: string,
  destinationFile: string,
  relocations: RuntimeRelocations,
  assertBeforeMutation?: () => void,
): Promise<void> {
  const link = await fs.readlink(file);
  const target = relocateRuntimePath(path.resolve(path.dirname(sourceFile), link), relocations);
  const replacement = path.isAbsolute(link)
    ? target
    : path.relative(path.dirname(destinationFile), target) || ".";
  if (replacement === link) {
    return;
  }
  let type: "junction" | "file" = "file";
  if (process.platform === "win32") {
    try {
      type = (await fs.stat(sourceFile)).isDirectory() ? "junction" : "file";
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT") || !(await isOptionalPackageLink(sourceFile))) {
        throw error;
      }
      assertBeforeMutation?.();
      await fs.unlink(file);
      return;
    }
  }
  assertBeforeMutation?.();
  await fs.unlink(file);
  assertBeforeMutation?.();
  await fs.symlink(type === "junction" ? target : replacement, file, type);
}

export async function relocateRuntimeLauncher(
  file: string,
  sourceFile: string,
  destinationFile: string,
  relocations: RuntimeRelocations,
  assertBeforeMutation?: () => void,
): Promise<void> {
  const prepared = prepareRuntimeRelocations(relocations);
  const original = await fs.readFile(file, "utf8");
  const bunLauncher = parseBunCliLauncher(original);
  let content: string;
  if (bunLauncher) {
    content = renderBunCliLauncher({
      bunPath: relocateRuntimePath(bunLauncher.bunPath, prepared),
      entryPath: relocateRuntimePath(bunLauncher.entryPath, prepared),
    });
  } else {
    const sourceDir = path.dirname(sourceFile);
    const destinationDir = path.dirname(destinationFile);
    const shellBase = usesPhysicalBasedir(original)
      ? await canonicalPathFromExistingAncestor(destinationDir)
      : destinationDir;
    const inPlace = sourceDir === destinationDir;
    const relocateRelative = (relative: string, destinationBase: string) => {
      const sourceTarget = path.resolve(sourceDir, relative);
      const relocated = relocateRuntimePath(sourceTarget, prepared);
      const target =
        isPathInside(sourceDir, sourceTarget) && !(inPlace && relocated !== sourceTarget)
          ? path.resolve(destinationBase, path.relative(sourceDir, sourceTarget))
          : relocated;
      return path.relative(destinationBase, target);
    };
    const relocateAbsolute = (value: string, forwardSlashes = false) => {
      let next = value;
      const spell = (root: string) => (forwardSlashes ? root.replaceAll("\\", "/") : root);
      const separator = forwardSlashes ? "/" : path.sep;
      for (const relocation of prepared.rules) {
        for (const sourceRoot of [relocation.sourceRoot, ...(relocation.sourceAliases ?? [])]) {
          const destination = `${spell(relocation.destinationRoot)}${separator}`;
          next = next.replaceAll(`${spell(sourceRoot)}${separator}`, () => destination);
        }
      }
      return next;
    };
    const relocateAbsoluteEverySpelling = (value: string) =>
      path.sep === "\\" ? relocateAbsolute(relocateAbsolute(value), true) : relocateAbsolute(value);
    if (isWindowsLauncher(destinationFile) || isWindowsLauncher(file)) {
      content = original.replace(
        windowsLauncherRelativePath,
        (match, prefix: string, relative: string) => {
          if (/[$%]/u.test(relative)) {
            return match;
          }
          const destinationBase = prefix.startsWith("$basedir") ? shellBase : destinationDir;
          const replacement = relocateRelative(
            relative.replaceAll("\\", path.sep),
            destinationBase,
          );
          return `${prefix}${prefix.startsWith("%") ? replacement.replaceAll("/", "\\") : replacement.replaceAll("\\", "/")}`;
        },
      );
      content = relocateAbsoluteEverySpelling(content);
    } else {
      content = rewriteShellLauncher(
        original,
        (word) => {
          const leading = splitLeadingExpansion(word.value);
          if (
            leading &&
            SHELL_BASEDIR.has(leading.name) &&
            leading.rest.startsWith("/") &&
            !hasInnerExpansion(leading.rest)
          ) {
            const replacement = relocateRelative(leading.rest.slice(1), shellBase);
            const posix = path.sep === "\\" ? replacement.replaceAll("\\", "/") : replacement;
            return joinLeadingExpansion(leading.name, `/${posix}`);
          }
          return relocateAbsoluteEverySpelling(word.value);
        },
        (line) => relocateAbsoluteEverySpelling(line),
      );
    }
  }
  if (content !== original) {
    assertBeforeMutation?.();
    await fs.writeFile(file, content);
  }
}

export async function readRuntimeModulesManifest(file: string) {
  const original = await fs
    .readFile(file, "utf8")
    .catch((error: unknown) => ignoreMissingUpdateCandidateFile(error) ?? null);
  if (original === null) {
    return null;
  }
  const manifest: unknown = parseYaml(original);
  return isRecord(manifest) ? { original, manifest } : null;
}

async function relocateModulesManifest(
  file: string,
  sourceFile: string,
  destinationFile: string,
  relocations: RuntimeRelocations,
  assertBeforeMutation?: () => void,
): Promise<void> {
  const contents = await readRuntimeModulesManifest(file);
  if (!contents) {
    return;
  }
  const { original, manifest } = contents;
  let changed = false;
  for (const key of ["virtualStoreDir", "storeDir"]) {
    const value = manifest[key];
    if (typeof value === "string") {
      const target = relocateRuntimePath(
        path.resolve(path.dirname(sourceFile), value),
        relocations,
      );
      const replacement = path.isAbsolute(value)
        ? target
        : path.relative(path.dirname(destinationFile), target);
      if (replacement !== value) {
        manifest[key] = replacement;
        changed = true;
      }
    }
  }
  if (changed) {
    const content = original.trimStart().startsWith("{")
      ? `${JSON.stringify(manifest, null, 2)}\n`
      : stringifyYaml(manifest);
    assertBeforeMutation?.();
    await fs.writeFile(file, content);
  }
}

export function resolveRuntimeFileRelocator(file: string) {
  if (path.basename(file) === ".modules.yaml") {
    return relocateModulesManifest;
  }
  if (path.basename(path.dirname(file)) === ".bin" && !file.endsWith(".exe")) {
    return relocateRuntimeLauncher;
  }
  return undefined;
}

export async function relocateRuntimeTree(
  root: string,
  sourceRoot: string,
  destinationRoot: string,
  relocations: RuntimeRelocations,
): Promise<void> {
  const prepared = prepareRuntimeRelocations(relocations);
  if ((await fs.lstat(root)).isSymbolicLink()) {
    await relocateRuntimeSymlink(root, sourceRoot, destinationRoot, prepared);
    return;
  }
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    const relocate = entry.isDirectory()
      ? relocateRuntimeTree
      : entry.isSymbolicLink()
        ? relocateRuntimeSymlink
        : entry.isFile()
          ? resolveRuntimeFileRelocator(file)
          : undefined;
    if (relocate) {
      await relocate(
        file,
        path.join(sourceRoot, entry.name),
        path.join(destinationRoot, entry.name),
        prepared,
      );
    }
  }
}
