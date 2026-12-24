import { promises as fs } from "node:fs";
import path from "node:path";
import type { SourceFile } from "typescript/ast";
import { API } from "typescript/sync";
import { resolveInstalledNativeTypeScriptCompiler } from "./native-typescript.mts";
import { resolveRepoRoot } from "./repo-root.mjs";
import { collectTypeScriptFilesFromRoots, resolveSourceRoots } from "./ts-guard-utils.mts";

type CallsiteGuardParams = {
  importMetaUrl: string;
  sourceRoots: string[];
  extraTestSuffixes?: string[];
  skipRelativePath?: (relativePath: string) => boolean;
  shouldParseSource?: (content: string) => boolean;
  findCallLines: (content: string, filePath: string, sourceFile: SourceFile) => number[];
  allowCallsite?: (callsite: string) => boolean;
  header: string;
  footer?: string;
  sortViolations?: boolean;
};

export async function runCallsiteGuard(params: CallsiteGuardParams): Promise<void> {
  const repoRoot = resolveRepoRoot(params.importMetaUrl);
  const sourceRoots = resolveSourceRoots(repoRoot, params.sourceRoots);
  const files = await collectTypeScriptFilesFromRoots(sourceRoots, {
    extraTestSuffixes: params.extraTestSuffixes,
  });
  const violations: string[] = [];
  using parser: { api?: API; [Symbol.dispose](): void } = {
    [Symbol.dispose]() {
      this.api?.close();
    },
  };
  for (const filePath of files) {
    const relPath = path.relative(repoRoot, filePath).replaceAll(path.sep, "/");
    if (params.skipRelativePath?.(relPath)) {
      continue;
    }
    const content = await fs.readFile(filePath, "utf8");
    if (params.shouldParseSource?.(content) === false) {
      continue;
    }
    using source = (parser.api ??= new API({
      cwd: repoRoot,
      tsserverPath: resolveInstalledNativeTypeScriptCompiler().executable,
    })).createSourceFile(filePath, content);
    for (const line of params.findCallLines(content, filePath, source.sourceFile)) {
      const callsite = `${relPath}:${line}`;
      if (params.allowCallsite?.(callsite)) {
        continue;
      }
      violations.push(callsite);
    }
  }

  if (violations.length === 0) {
    return;
  }

  console.error(params.header);
  const output = params.sortViolations === false ? violations : violations.toSorted();
  for (const violation of output) {
    console.error(`- ${violation}`);
  }
  if (params.footer) {
    console.error(params.footer);
  }
  process.exitCode = 1;
}
