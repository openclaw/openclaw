import fs from "node:fs";
import { builtinModules, createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as ts from "typescript/ast";
import { API } from "typescript/sync";
import { SANDBOX_DOC_PAGES } from "../../src/agents/sandbox-docs.ts";
import { collectModuleReferencesFromSource } from "./guard-inventory-utils.mjs";
import { resolveTsxImport } from "./local-check-runtime.mts";
import { resolveInstalledNativeTypeScriptCompiler } from "./native-typescript.mts";
import { isRecord } from "./record-shared.mjs";
import { createRuntimeImportGraph } from "./runtime-import-closure.mts";
import { resolveSqliteSchemaAssetInputs } from "./sqlite-schema-assets.mts";
import { STATE_SCHEMA_GENERATOR_INPUTS } from "./state-schema-inline-plugin.mts";
import { resolveWorkerDeployGeneratorInputs } from "./worker-deploy-build-plugin.mts";

const sourceFilePattern = /\.(?:[cm]?[jt]sx?)$/u;
const builtins = new Set([...builtinModules, ...builtinModules.map((name) => `node:${name}`)]);
const portablePath = (root: string, file: string) => {
  const relative = path.relative(root, file);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    ? relative.split(path.sep).join("/")
    : file;
};

function dynamicEdgeExpressions(sourceFile: ts.SourceFile) {
  const expressions: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.arguments[0] !== undefined &&
      ((node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        !ts.isStringLiteralLikeNode(node.arguments[0])) ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require" &&
          !ts.isStringLiteralLikeNode(node.arguments[0])))
    ) {
      expressions.push(node.arguments[0].getText(sourceFile));
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return expressions;
}

export function resolveTsdownDeclarationGeneratorInputs(
  rootDir: string,
  generatorEntry: string,
  configEntry = "tsdown.config.ts",
) {
  const root = fs.realpathSync(rootDir);
  const nativeManifest = createRequire(path.join(root, "package.json")).resolve(
    "typescript/package.json",
  );
  const nativeManifestJson: unknown = JSON.parse(fs.readFileSync(nativeManifest, "utf8"));
  const nativeExports =
    isRecord(nativeManifestJson) && isRecord(nativeManifestJson.exports)
      ? nativeManifestJson.exports
      : {};
  const nativeExport = (name: string) => {
    const target = nativeExports[name];
    if (typeof target !== "string") {
      throw new Error(`Missing native TypeScript export: ${name}`);
    }
    return path.join(path.dirname(nativeManifest), target);
  };
  const dynamicOwners = new Map<string, { expressions: string[]; targets: string[] }>([
    ["scripts/lib/dist-artifact-lock.mts", { expressions: ["script"], targets: [generatorEntry] }],
    [
      "scripts/lib/local-check-runtime.mts",
      {
        expressions: ['inputs.assert(path.join(nativeRoot, "lib/getExePath.js"))'],
        targets: [nativeManifest, path.join(path.dirname(nativeManifest), "lib/getExePath.js")],
      },
    ],
    [
      "scripts/lib/native-declaration-emitter.mts",
      {
        expressions: ["compilerModuleUrl"],
        targets: [nativeManifest, nativeExport("./async"), nativeExport("./fs")],
      },
    ],
    [
      "scripts/lib/native-typescript.mts",
      {
        expressions: ['path.join(path.dirname(packageJson), "lib/getExePath.js")'],
        targets: [nativeManifest, path.join(path.dirname(nativeManifest), "lib/getExePath.js")],
      },
    ],
    [
      "scripts/lib/native-typescript-toolchain.mts",
      {
        expressions: ["executableResolver"],
        targets: [nativeManifest, path.join(path.dirname(nativeManifest), "lib/getExePath.js")],
      },
    ],
    [
      "scripts/lib/tsdown-declaration-writer.mts",
      {
        expressions: ['pathToFileURL(path.join(root, "tsdown.config.ts")).href'],
        targets: ["tsdown.config.ts"],
      },
    ],
    [
      "scripts/lib/tsx-cli-shim.mjs",
      {
        expressions: ["resolveTsxImport(SHIM_CHECKOUT_ROOT)"],
        targets: [fileURLToPath(resolveTsxImport(root))],
      },
    ],
    [
      "scripts/tsdown-build.mts",
      {
        expressions: ["liveGatewayDistFenceHref"],
        targets: [generatorEntry],
      },
    ],
  ]);
  using parser: { api?: API; [Symbol.dispose](): void } = {
    [Symbol.dispose]() {
      this.api?.close();
    },
  };
  const entryFiles = [
    generatorEntry,
    "scripts/tsx.mjs",
    "scripts/lib/tsdown-declaration-generator-inputs.mts",
    configEntry,
  ];
  const explicitSources = [...dynamicOwners.values()]
    .flatMap((owner) => owner.targets)
    .filter((file) => !file.includes("node_modules") && sourceFilePattern.test(file));
  using graph = createRuntimeImportGraph(root, [...entryFiles, ...explicitSources], {
    sourceImports: true,
    includeTypeOnlyImports: true,
    includeDynamicImports: true,
    includeCommonJs: true,
  });
  const files = new Map<string, string>();
  const visited = new Set<string>();

  const visit = (input: string, compilerSource = false) => {
    const requested = input.startsWith("file:") ? fileURLToPath(input) : input;
    const absolute = fs.realpathSync(path.resolve(root, requested));
    const id = portablePath(root, absolute);
    files.set(id, absolute);
    if (
      compilerSource ||
      visited.has(id) ||
      id === absolute ||
      id.split("/").includes("node_modules") ||
      !sourceFilePattern.test(absolute)
    ) {
      return;
    }
    visited.add(id);
    const source = fs.readFileSync(absolute, "utf8");
    using retainedSource = (parser.api ??= new API({
      cwd: root,
      tsserverPath: resolveInstalledNativeTypeScriptCompiler().executable,
    })).createSourceFile(absolute, source);
    const sourceFile = retainedSource.sourceFile;
    const expressions = dynamicEdgeExpressions(sourceFile);
    const owner = dynamicOwners.get(id);
    if (
      JSON.stringify(expressions) !== JSON.stringify(owner?.expressions ?? []) ||
      (expressions.length > 0 && !owner?.targets.length)
    ) {
      throw new Error(`Unresolved dynamic module edges in ${id}: ${JSON.stringify(expressions)}`);
    }
    if (owner) {
      owner.targets.forEach((target) => visit(target));
    }
    for (const reference of collectModuleReferencesFromSource(sourceFile)) {
      if (reference.kind === "import-meta-url") {
        const target = path.resolve(path.dirname(absolute), reference.specifier);
        if (fs.statSync(target).isDirectory()) {
          if (portablePath(root, fs.realpathSync(target)) !== "") {
            throw new Error(`Unowned import.meta directory in ${id}:${reference.line}`);
          }
        } else {
          const targetIsCompilerSource =
            id === "scripts/lib/managed-handoff-build-config.mts" &&
            [
              "../../src/shared/freebsd-process-identity.ts",
              "../../src/infra/update-managed-service-handoff-native-loader.ts",
              "../../src/infra/package-update-activation-native-loader.ts",
            ].includes(reference.specifier);
          visit(target, targetIsCompilerSource);
        }
        continue;
      }
      if (builtins.has(reference.specifier)) {
        continue;
      }
      const exact = reference.specifier.startsWith(".")
        ? path.resolve(path.dirname(absolute), reference.specifier)
        : undefined;
      const resolved =
        exact && fs.existsSync(exact) && fs.statSync(exact).isFile()
          ? exact
          : graph.dependencies(absolute).find((edge) => edge.specifier === reference.specifier)
              ?.resolvedFileName;
      if (!resolved) {
        throw new Error(
          `Unresolved ${reference.kind} in ${id}:${reference.line}: ${reference.specifier}`,
        );
      }
      const canonical = fs.realpathSync(resolved);
      const relative = path.relative(root, canonical);
      if (
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative) &&
        !relative.split(path.sep).includes("node_modules")
      ) {
        visit(canonical);
      }
    }
  };

  entryFiles.forEach((entry) => visit(entry));
  return [
    "package.json",
    "pnpm-lock.yaml",
    "tsconfig.json",
    ...[...files.entries()]
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([, file]) => file),
    ...SANDBOX_DOC_PAGES.map(({ file }) => file),
    ...STATE_SCHEMA_GENERATOR_INPUTS,
    ...resolveSqliteSchemaAssetInputs(root),
    ...resolveWorkerDeployGeneratorInputs(root),
    fs.realpathSync(path.resolve(root, "node_modules/tree-sitter-bash/LICENSE")),
    fs.realpathSync(path.resolve(root, "node_modules/highlight.js/LICENSE")),
  ];
}
