#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript/ast";
import { serverFS } from "typescript/fs";
import {
  collectSourceFiles,
  collectStronglyConnectedComponents,
} from "./lib/import-cycle-graph.ts";
import { formatNativeTypeScriptDiagnostics } from "./lib/native-typescript-diagnostics.mts";
import { createNativeTypeScriptProjectAsync } from "./lib/native-typescript.mts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const scanRoots = ["src", "extensions", "ui"] as const;
const sourceExtensions = [".ts", ".tsx"] as const;
const ignoredPathPartPattern =
  /(^|\/)(node_modules|dist|build|coverage|\.artifacts|\.git|assets)(\/|$)/;

function collectStaticModuleSpecifiers(sourceFile: ts.SourceFile): ts.StringLiteral[] {
  return sourceFile.imports.filter((specifier): specifier is ts.StringLiteral => {
    if (!ts.isStringLiteral(specifier) || specifier.pos < 0) {
      return false;
    }
    const parent = specifier.parent;
    return (
      (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) &&
      parent.moduleSpecifier === specifier
    );
  });
}

async function createImportGraph(files: readonly string[]): Promise<Map<string, string[]>> {
  const configFileName = path
    .join(repoRoot, "tsconfig.madge-import-cycles.json")
    .split(path.sep)
    .join("/");
  const absoluteToRepoPath = new Map(
    files.map((file): [string, string] => [path.resolve(repoRoot, file), file]),
  );
  const batchSize = 256;
  let batchFiles = files.slice(0, batchSize);
  const readConfig = () =>
    JSON.stringify({
      extends: "./tsconfig.json",
      compilerOptions: { noResolve: true },
      files: batchFiles.map((file) => path.resolve(repoRoot, file)),
      include: [],
      exclude: [],
    });
  const session = await createNativeTypeScriptProjectAsync({
    cwd: repoRoot,
    configFileName,
    fs: {
      directoryExists: serverFS.useOS,
      getAccessibleEntries: serverFS.useOS,
      realpath: serverFS.useOS,
      stat: serverFS.useOS,
      writeFile: serverFS.useOS,
      removeFile: serverFS.useOS,
      readFile: (file) => (file === configFileName ? readConfig() : serverFS.useOS),
      fileExists: (file) => (file === configFileName ? true : serverFS.useOS),
    },
  });
  try {
    let snapshot = session.snapshot;
    const repoPaths = new Map<string, string>();
    const importedPaths = new Map<string, string[]>();
    for (let offset = 0; offset === 0 || offset < files.length; offset += batchSize) {
      if (offset > 0) {
        batchFiles = files.slice(offset, offset + batchSize);
        const previous = snapshot;
        snapshot = await previous.update({
          fileNotifications: { changed: [configFileName] },
          ensurePrograms: true,
        });
        await previous.dispose();
        session.api.clearSourceFileCache();
      }
      const project = snapshot.getConfiguredProject(configFileName);
      if (!project) {
        throw new Error("Native TypeScript did not open the import-cycle batch");
      }
      const diagnostics = await project.program.getConfigFileParsingDiagnostics();
      if (diagnostics.length) {
        throw new Error(formatNativeTypeScriptDiagnostics(diagnostics));
      }
      for (const file of batchFiles) {
        const sourceFile = await project.program.getSourceFile(path.resolve(repoRoot, file));
        if (!sourceFile) {
          throw new Error(`Native TypeScript did not load import-cycle input ${file}`);
        }
        const repoPath = absoluteToRepoPath.get(path.resolve(sourceFile.fileName));
        if (repoPath) {
          repoPaths.set(sourceFile.path, repoPath);
        }
        const resolved = await Promise.all(
          collectStaticModuleSpecifiers(sourceFile).map((specifier) =>
            project.program.getResolvedModuleFromModuleSpecifier(specifier, sourceFile.fileName),
          ),
        );
        importedPaths.set(
          file,
          resolved.flatMap((module) =>
            module
              ? [
                  project.program.getCanonicalFileName(
                    path.resolve(module.resolvedFileName).split(path.sep).join("/"),
                  ),
                ]
              : [],
          ),
        );
        session.api.clearSourceFileCache();
      }
    }
    return new Map(
      [...importedPaths].map(([file, imports]) => [
        file,
        imports
          .flatMap((importedPath) => {
            const repoPath = repoPaths.get(importedPath);
            return repoPath ? [repoPath] : [];
          })
          .toSorted((left, right) => left.localeCompare(right)),
      ]),
    );
  } finally {
    await session.close();
  }
}

async function main(): Promise<number> {
  const files = scanRoots.flatMap((root) =>
    collectSourceFiles(path.join(repoRoot, root), {
      repoRoot,
      sourceExtensions,
      shouldSkipRepoPath: (repoPath) => ignoredPathPartPattern.test(repoPath),
    }),
  );
  const graph = await createImportGraph(files);
  const cycles = collectStronglyConnectedComponents(graph);

  console.log(`Madge import cycle check: ${cycles.length} cycle(s).`);
  if (cycles.length === 0) {
    return 0;
  }

  console.error("\nMadge circular dependencies:");
  for (const [index, cycle] of cycles.entries()) {
    console.error(`\n# cycle ${index + 1}`);
    console.error(`  ${cycle.join("\n  -> ")}`);
  }
  console.error(
    "\nBreak the cycle or extract a leaf contract instead of routing through a barrel.",
  );
  return 1;
}

process.exitCode = await main();
