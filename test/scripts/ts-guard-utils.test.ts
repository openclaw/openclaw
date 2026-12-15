import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as ts from "typescript/ast";
import { API } from "typescript/sync";
import { describe, expect, it, vi } from "vitest";
import {
  createNativeTypeScriptParser,
  resolveInstalledNativeTypeScriptCompiler,
} from "../../scripts/lib/native-typescript.mts";
import { resolveRepoRoot } from "../../scripts/lib/repo-root.mjs";
import { visitModuleSpecifiers } from "../../scripts/lib/ts-guard-utils.mts";

describe("resolveRepoRoot", () => {
  it.each([
    "scripts/check-no-raw-channel-fetch.mts",
    "extensions/telegram/src/utils/hypothetical.mjs",
  ])("resolves the checkout from %s", (filePath) => {
    expect(resolveRepoRoot(pathToFileURL(path.resolve(filePath)).href)).toBe(path.resolve());
  });

  it("resolves an unpacked workspace without git metadata", () => {
    const root = mkdtempSync(path.join(tmpdir(), "openclaw-repo-root-"));
    try {
      mkdirSync(path.join(root, "scripts", "nested"), { recursive: true });
      writeFileSync(path.join(root, "package.json"), '{"name":"openclaw"}\n');
      writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages: []\n");

      expect(
        resolveRepoRoot(pathToFileURL(path.join(root, "scripts", "nested", "tool.mjs")).href),
      ).toBe(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("visitModuleSpecifiers", () => {
  it("skips unrelated syntax while preserving nested and escaped module references", () => {
    using parser = createNativeTypeScriptParser();
    const sourceText = String.raw`
function unrelated() {
  return [1, 2, 3].map((value) => ({ value: value * 2 }));
}
import data from "./static.js";
export { value } from "./export.js";
type Item = import("./types.js").Item;
import legacy = require("./legacy.cjs");
async function nested() {
  const common = requ\u0069re("./common.cjs");
  const dynamic = await import("./dynamic.js");
  return new \u0055RL("./asset.wasm", import.meta.url);
}
`;
    const sourceFile = parser.parseSourceFile("module.ts", sourceText);
    expect(parser.getSyntacticDiagnostics()).toEqual([]);
    const unrelated = sourceFile.statements[0];
    if (!unrelated || !ts.isFunctionDeclaration(unrelated) || !unrelated.body) {
      throw new Error("Missing unrelated function fixture");
    }
    const descend = vi.spyOn(unrelated.body, "forEachChild");
    const readText = vi.spyOn(sourceFile, "text", "get");
    try {
      const references: string[] = [];
      visitModuleSpecifiers(
        sourceFile,
        ({ kind, specifier }) => references.push(`${kind}:${specifier}`),
        {
          sourceText,
          includeCommonJs: true,
          includeImportTypes: true,
          includeImportMetaUrl: true,
        },
      );
      expect(references).toEqual([
        "import:./static.js",
        "export:./export.js",
        "dynamic-import:./types.js",
        "commonjs-require:./legacy.cjs",
        "commonjs-require:./common.cjs",
        "dynamic-import:./dynamic.js",
        "import-meta-url:./asset.wasm",
      ]);
      const defaultReferences: string[] = [];
      visitModuleSpecifiers(
        sourceFile,
        ({ kind, specifier }) => defaultReferences.push(`${kind}:${specifier}`),
        { sourceText },
      );
      expect(defaultReferences).toEqual([
        "import:./static.js",
        "export:./export.js",
        "dynamic-import:./dynamic.js",
      ]);
      expect(descend).not.toHaveBeenCalled();
      expect(readText).not.toHaveBeenCalled();
    } finally {
      descend.mockRestore();
      readText.mockRestore();
    }
  });
});

it.each(["original", "decoded", "AST-only"])(
  "preserves BOM-prefixed imports with %s input",
  (textSource) => {
    const api = new API({
      cwd: process.cwd(),
      tsserverPath: resolveInstalledNativeTypeScriptCompiler().executable,
    });
    try {
      const original = "\ufeff;import './dep.js';";
      using parsed = api.createSourceFile("bom.ts", original);
      const references: string[] = [];
      visitModuleSpecifiers(
        parsed.sourceFile,
        ({ specifier }) => references.push(specifier),
        textSource === "AST-only"
          ? undefined
          : { sourceText: textSource === "original" ? original : parsed.sourceFile.text },
      );
      expect(references).toEqual(["./dep.js"]);
    } finally {
      api.close();
    }
  },
);
