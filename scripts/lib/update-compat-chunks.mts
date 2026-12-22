import fs from "node:fs";
import path from "node:path";
import * as ts from "typescript/ast";
import { packageActivationRuntimeEntrypoint } from "../../src/infra/package-update-activation-runtime-assets.ts";
import { managedHandoffRuntimeEntrypoint } from "../../src/infra/update-managed-service-handoff-runtime-assets.ts";
import { bundledModuleRegions } from "./bundled-module-regions.mjs";
import { createNativeTypeScriptParser } from "./native-typescript.mts";
import { controlUiBuildSiblingPid } from "./output-root-guard.mjs";
import { isRecord as object } from "./record-shared.mjs";
import { parseReleaseVersion } from "./release-version.mjs";
import {
  getStandaloneRuntimeProcessOutputOptions,
  standaloneRuntimeProcessBuildEntries,
} from "./runtime-process-core-build-entries.mts";
import {
  isUpdateCompatibilityChunk,
  UPDATE_COMPATIBILITY_CHUNK_HEADER,
} from "./update-compat-contract.mjs";
import {
  ModuleGraph,
  moduleSourceRegions,
  type UpdateCompatibilityOrigin,
} from "./update-compat-module-graph.mts";

export { isUpdateCompatibilityChunk } from "./update-compat-contract.mjs";
const HASHED_CHUNK = /-[A-Za-z0-9_-]{8}\.m?js$/;
const POST_SWAP_OWNER =
  /^src\/(?:cli\/update-cli\/|daemon\/|cli\/runtime-cleanup(?:-scope)?\.ts$|infra\/deferred-plugin-migrations\.ts$)/;
const STANDALONE_CHUNK_PREFIXES = Object.keys(standaloneRuntimeProcessBuildEntries).flatMap(
  (name) => {
    const { chunkFileNames } = getStandaloneRuntimeProcessOutputOptions(name);
    return chunkFileNames ? [chunkFileNames.split("[name]", 1)[0]!] : [];
  },
);

// These verified releases coalesced lifecycle declarations under the cache module's region.
// Keep this provenance correction only while those releases remain in the supported upgrade window.
const COALESCED_REGISTRY_RELEASES = [
  {
    version: "2026.9.1",
    buildId: "2026.9.1-release-ad6fe23aecb9-2026-09-03T15-04-19.382Z",
    commit: "ad6fe23aecb9b833d68139b0ddc9f239b894d2f1",
    integrity:
      "sha512-0Ve0631CdgkJDwd4NNG1BawIdF5yCL2sO+Tts8amStw+H6vKURTj0K4rOa4+hFpJk1Dnw5LyKl5twzwX1VtA2w==",
    chunk: "registry-lifecycle-CzoxN0g_.js",
  },
  {
    version: "2026.9.2",
    buildId: "2026.9.2-release-3928bad9badf-2026-09-05T15-22-41.651Z",
    commit: "3928bad9badfcb6c7d140530435e806fb8092190",
    integrity:
      "sha512-M6C7UsnX815nv26qBJFYGe6aGzv+ftZLRzV6S9oRXUtXg2Yn67eVntpssT94kgkquKVSeUxerUg0j1ONp4WYQg==",
    chunk: "registry-lifecycle-D1ErazNK.js",
  },
  {
    version: "2026.9.3",
    buildId: "2026.9.3-release-1391f7cd2d40-2026-09-08T07-46-00.264Z",
    commit: "1391f7cd2d40ab5bbcf2f5f831d3a64f520e72d7",
    integrity:
      "sha512-CzDHMeHdnjlIZ76ZyBb1lvLO4H/yBIMYXupFGGBN87x0853y3hg5nLAnKfxSKqLzqhbUKqy9ebDRAWWV4t8aew==",
    chunk: "registry-lifecycle-BxSg6w0a.mjs",
  },
  {
    version: "2026.9.4",
    buildId: "2026.9.4-release-3a9d69db306c-2026-09-10T22-53-16.719Z",
    commit: "3a9d69db306cd7f081e06254cb89c4bcc14a7107",
    integrity:
      "sha512-lTQpEEe1Xm3u2PCHaPEr+vP8paGk1vLdHuzdItsNToaLI6hAqRVvgJYg+GxukJhETJp4tPy/S1Gftl4KuB8n7A==",
    chunk: "registry-lifecycle-Dbi3yP7o.mjs",
  },
];

// These published warmups discarded the namespaces. Keep the hashed modules and
// every other fallback export; other imports still contribute their own requirements.
const WORKER_PRELOAD_RELEASES = [
  {
    version: "2026.10.1-beta.1",
    buildId: "2026.10.1-beta.1-release-6830fe76b3db-2026-10-05T09-04-21.530Z",
    commit: "6830fe76b3db05ad59e8ff7f0f872d4e2639a1fe",
    integrity:
      "sha512-W0sRPDFaNYDprNBEbdRNz55CwaETVGla3yuD0A2bp+ccpTLnmBo7lcY042YeWedf6ofkT0JBidpMc6iC7/dhug==",
    importer: "deferred-plugin-migrations-CnLNWy3s.mjs",
    worker: "openclaw-state-worker-store-Be0fi-vV.mjs",
    lease: "plugin-lifecycle-lease-B6Jhh8-l.mjs",
  },
  {
    version: "2026.10.1-beta.2",
    buildId: "2026.10.1-beta.2-release-c58cf3afa079-2026-10-06T22-13-14.441Z",
    commit: "c58cf3afa0793257a8127ae868d5e159da6d9d0a",
    integrity:
      "sha512-PUWDnnOWy8pJoaBsmU4GkAQ6ZFqG3Iit7beL60io3kPoLimd66Gah6HKHKgFcgd1Clq/hm+YpzEjEGiXKuVBOQ==",
    importer: "deferred-plugin-migrations-CnLNWy3s.mjs",
    worker: "openclaw-state-worker-store-Be0fi-vV.mjs",
    lease: "plugin-lifecycle-lease-B6Jhh8-l.mjs",
  },
  {
    version: "2026.10.1",
    buildId: "2026.10.1-release-e178c39e9aae-2026-10-10T17-54-10.792Z",
    commit: "e178c39e9aae3fa440735217f9aef9574f286677",
    integrity:
      "sha512-C072/lxy83KP1nMCnJbipr4O+EtIR9XXbjzQFM+ol7VE5ci2MkKk5XTxfSG70jxpEVaGFeXcEmObHxR/ZHLdHw==",
    importer: "deferred-plugin-migrations-CUu546uX.mjs",
    worker: "openclaw-state-worker-store-Dlf-3TxV.mjs",
    lease: "plugin-lifecycle-lease-D5gD5d-i.mjs",
  },
  {
    version: "2026.10.2",
    buildId: "2026.10.2-release-b8952d477f0c-2026-10-11T22-38-10.004Z",
    commit: "b8952d477f0c932d8ddc6da5c89cab5a169b6ff1",
    integrity:
      "sha512-FuLLF+WI12ypwQ0r+pcKDcmB+kXus5N4QClaKEnaAn6GN4I1AitkOhwv0GFl2rVKpvuUBDQWIfglHNy6Trv/EQ==",
    importer: "deferred-plugin-migrations-DtqETF3J.mjs",
    worker: "openclaw-state-worker-store-D2eETWDK.mjs",
    lease: "plugin-lifecycle-lease-CucEVOnG.mjs",
  },
  {
    version: "2026.10.3",
    buildId: "2026.10.3-release-59cb44796b0f-2026-10-13T07-33-17.552Z",
    commit: "59cb44796b0f1f0daa0e37af8b1495abb45d9bc1",
    integrity:
      "sha512-ncl6LntMlf76K39LFhVrDXQTbaGNAG5j52f7PL5P8vIn0knWmCrvfAe9DHMslFq+47HeOWBH2CBYQH8zEb+UAA==",
    importer: "deferred-plugin-migrations-B0Hvfw0R.mjs",
    worker: "openclaw-state-worker-store-CR9GvnS_.mjs",
    lease: "plugin-lifecycle-lease-CnlpkqaP.mjs",
  },
  {
    version: "2026.10.4",
    buildId: "2026.10.4-release-383c124cc32f-2026-10-15T17-18-22.749Z",
    commit: "383c124cc32ffee3f8e56f549b88da94d269a4af",
    integrity:
      "sha512-+FH0StZF1tlTazM7JJGY6JePeJmhFNSRByi2Q3jXPRiLO7o4dJh2xa9Vy4Dk8Cd2ic8B7Zkf5NfEaCCWUkgqnQ==",
    importer: "deferred-plugin-migrations-by1ypkxx.mjs",
    worker: "openclaw-state-worker-store-RW5P1VzC.mjs",
    lease: "plugin-lifecycle-lease-D_2q8UjY.mjs",
  },
  {
    version: "2026.10.5",
    buildId: "2026.10.5-release-1b58cb9a1b4f-2026-10-18T17-23-40.943Z",
    commit: "1b58cb9a1b4f4353e1add63c8506db4d890962e8",
    integrity:
      "sha512-9rCuXMweqVKZIK3KBtGcLzesz9G6+FmQ30lvwomRhmcNWDcOtlBoqdLbPditoJMuTP55jPqXpt1AA0L8tSzFHg==",
    importer: "deferred-plugin-migrations-oPAOg6Gs.mjs",
    worker: "openclaw-state-worker-store-DyxE_4hz.mjs",
    lease: "plugin-lifecycle-lease-C4cgpNrr.mjs",
  },
  {
    version: "2026.10.6",
    buildId: "2026.10.6-release-fe06181dc5ec-2026-10-22T08-54-27.830Z",
    commit: "fe06181dc5ecc01cf8904abbfc26925925efefbc",
    integrity:
      "sha512-jSpQPa2Jw5rG0J2GC07j9+qHtVYIuoHjgccU88JeS+p7188sBCnvIJeuaiNPHj1zsWkuHcBv443QiEUh7qrxwA==",
    importer: "deferred-plugin-migrations-CPWCvS-a.mjs",
    worker: "openclaw-state-worker-store-CZqyEJAl.mjs",
    lease: "plugin-lifecycle-lease-Du1n4Ts-.mjs",
  },
  {
    version: "2026.10.7",
    buildId: "2026.10.7-release-157d8c2bc3ea-2026-10-24T02-45-17.235Z",
    commit: "157d8c2bc3ea2fa183afdc11088e69690bf8e64e",
    integrity:
      "sha512-iiZO+kFFBgQvxm17wn3Sc/MSC/GQu01PubAFVNA2Nn736HOHUbR0ra7a9NeW9wpjq3kDkSJ1RB7dTP+qVJFXig==",
    importer: "deferred-plugin-migrations-DtQiMjDx.mjs",
    worker: "openclaw-state-worker-store-D__V7vbD.mjs",
    lease: "plugin-lifecycle-lease-BiT3O9Q3.mjs",
  },
  {
    version: "2026.10.8",
    buildId: "2026.10.8-release-dc2523e5a5c7-2026-10-27T05-21-21.733Z",
    commit: "dc2523e5a5c7a309517fd7fa834add938231d526",
    integrity:
      "sha512-fWOIOOyddIBqeuPz82DBCdY5kNl1yD51qebAHnxlTN7SmVoH5/WSIudR/N1zDhcIIksgJXe6ZgGy5ngSRxZOrQ==",
    importer: "deferred-plugin-migrations-DJpWKt08.mjs",
    worker: "openclaw-state-worker-store-XwqNjOeR.mjs",
    lease: "plugin-lifecycle-lease-Dk0sqRol.mjs",
  },
  {
    version: "2026.10.9",
    buildId: "2026.10.9-release-8b18b5578f66-2026-10-29T11-14-29.241Z",
    commit: "8b18b5578f66eab1501cba4cef2310d88bfb9a41",
    integrity:
      "sha512-KbIl0/7an0/nKBo92FnJg7LFcEpFVQyOgSRfHNE9yxELg1Ebql7BmBsdLL+1dDOLZnQtuwjt6Hy45CCrmYdJNA==",
    importer: "deferred-plugin-migrations-DiP5orVE.mjs",
    worker: "openclaw-state-worker-store-x5r3Lkjl.mjs",
    lease: "plugin-lifecycle-lease-DCNQD_-Y.mjs",
  },
];
const RETIRED_WORKER_EXPORTS = new Set([
  "inspectOpenClawStateDatabase",
  "inspectOpenClawStateDatabaseGeneration",
  "prepareOpenClawStateWorkerRuntime",
]);

function isDiscardedWorkerPreload(
  node: ts.CallExpression,
  source: string,
  release: (typeof WORKER_PRELOAD_RELEASES)[number],
) {
  const array = node.parent;
  if (!ts.isArrayLiteralExpression(array) || array.elements[0] !== node) {
    return false;
  }
  const call = array.parent;
  if (!ts.isCallExpression(call) || !ts.isAwaitExpression(call.parent)) {
    return false;
  }
  const statement = call.parent.parent;
  if (!ts.isExpressionStatement(statement) || !ts.isBlock(statement.parent)) {
    return false;
  }
  const fn = statement.parent.parent;
  // Fail closed on any change to the published Promise.all expression, including
  // optional calls, wrappers, spread arguments, or different sibling imports.
  return (
    ts.isFunctionDeclaration(fn) &&
    fn.name?.text === "prepareDeferredPluginMigrationRuntime" &&
    source.slice(statement.getStart(), statement.end) ===
      [
        "await Promise.all([",
        `\t\timport("./${release.worker}"),`,
        `\t\timport("./${release.lease}"),`,
        "\t\tprepareOpenClawStateLeaseWorkerRuntime()",
        "\t]);",
      ].join("\n")
  );
}

type UpdateCompatibilityChunk = {
  path: string;
  imports: Array<{ importer: string; owner: string; exports: string[] }>;
  exports: Array<{ exported: string; origin: UpdateCompatibilityOrigin }>;
};
export type UpdateCompatibilityRelease = {
  version: string;
  buildId: string;
  commit: string;
  integrity: string;
  schemaVersions?: unknown;
  chunks: UpdateCompatibilityChunk[];
};
export type UpdateCompatibilityInventory = {
  schemaVersion: 1;
  releases: UpdateCompatibilityRelease[];
};

function portable(value: string): string {
  return value.split(path.sep).join("/");
}

function moduleFiles(root: string): string[] {
  const standaloneEntries = Object.keys(standaloneRuntimeProcessBuildEntries);
  const standaloneFiles = new Set([
    ...standaloneEntries.map((name) => `${name}.js`),
    managedHandoffRuntimeEntrypoint.distWorkerPath,
    packageActivationRuntimeEntrypoint.distWorkerPath,
  ]);
  const independentDirectories = new Set([
    "config-doctor",
    "state-retention",
    "native-hook-relay",
    ...standaloneEntries,
  ]);
  const files: string[] = [];
  const visit = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      const relative = portable(path.relative(root, file));
      // Independent graphs cannot supply updater bridges or record copied updater imports.
      if (
        standaloneFiles.has(relative) ||
        independentDirectories.has(relative) ||
        STANDALONE_CHUNK_PREFIXES.some((prefix) => relative.startsWith(prefix))
      ) {
        continue;
      }
      if (entry.isDirectory()) {
        // The UI publishes its independent browser graph by renaming these trees.
        if (
          directory === root &&
          (entry.name === "control-ui" || controlUiBuildSiblingPid(entry.name) !== null)
        ) {
          continue;
        }
        // Plugin outputs and installed dependencies are independent runtime graphs.
        if (!["node_modules", "extensions", "plugin-sdk"].includes(entry.name)) {
          visit(file);
        }
      } else if (entry.isFile() && /\.m?js$/.test(entry.name)) {
        files.push(file);
      }
    }
  };
  visit(root);
  return files.toSorted();
}

function ownerAt(
  regions: ReturnType<typeof moduleSourceRegions>,
  offset: number,
): string | undefined {
  let owner: string | undefined;
  for (const match of regions) {
    if (match.index > offset) {
      break;
    }
    owner = match.owner;
  }
  return owner;
}

function isPostSwapImport(owner: string, node: ts.CallExpression): boolean {
  // The wizard starts the update, and cleanup-scope prepares its resources
  // before running the command. Only its final drain can follow replacement.
  if (owner === "src/cli/update-cli/wizard.ts") {
    return false;
  }
  if (owner !== "src/cli/runtime-cleanup-scope.ts") {
    return true;
  }
  for (let ancestor: ts.Node = node; ancestor.parent; ancestor = ancestor.parent) {
    if (ts.isTryStatement(ancestor.parent) && ancestor.parent.finallyBlock === ancestor) {
      return true;
    }
  }
  return false;
}

function consumedPromiseAllExports(node: ts.CallExpression): string[] | undefined {
  const array = node.parent;
  if (
    !ts.isArrayLiteralExpression(array) ||
    !array.elements.every(
      (element) =>
        ts.isCallExpression(element) &&
        element.expression.kind === ts.SyntaxKind.ImportKeyword &&
        element.arguments.length === 1 &&
        ts.isStringLiteralLikeNode(element.arguments[0]!),
    )
  ) {
    return undefined;
  }
  const call = array.parent;
  if (
    !ts.isCallExpression(call) ||
    call.questionDotToken ||
    call.arguments.length !== 1 ||
    !ts.isPropertyAccessExpression(call.expression) ||
    call.expression.questionDotToken ||
    !ts.isIdentifier(call.expression.expression) ||
    call.expression.expression.text !== "Promise" ||
    call.expression.name.text !== "all" ||
    !ts.isAwaitExpression(call.parent)
  ) {
    return undefined;
  }
  const declaration = call.parent.parent;
  if (
    !ts.isVariableDeclaration(declaration) ||
    declaration.initializer !== call.parent ||
    !ts.isArrayBindingPattern(declaration.name) ||
    declaration.name.elements.length !== array.elements.length
  ) {
    return undefined;
  }
  const names: string[][] = [];
  for (const element of declaration.name.elements) {
    if (
      !ts.isBindingElement(element) ||
      element.dotDotDotToken ||
      element.initializer ||
      !element.name ||
      !ts.isObjectBindingPattern(element.name) ||
      element.name.elements.length === 0
    ) {
      return undefined;
    }
    const exports: string[] = [];
    for (const binding of element.name.elements) {
      const name = binding.propertyName ?? binding.name;
      if (
        binding.dotDotDotToken ||
        binding.initializer ||
        !binding.name ||
        !name ||
        !ts.isIdentifier(binding.name) ||
        !ts.isIdentifier(name)
      ) {
        return undefined;
      }
      exports.push(name.text);
    }
    names.push(exports);
  }
  return names[array.elements.indexOf(node)];
}

function consumedExports(node: ts.CallExpression): string[] | undefined {
  let expression: ts.Node = node;
  let awaited = false;
  while (
    ts.isAwaitExpression(expression.parent) ||
    ts.isParenthesizedExpression(expression.parent)
  ) {
    awaited ||= ts.isAwaitExpression(expression.parent);
    expression = expression.parent;
  }
  // A direct import() is a Promise; its properties are not namespace exports.
  if (!awaited) {
    return consumedPromiseAllExports(node);
  }
  const parent = expression.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === expression) {
    return [parent.name.text];
  }
  if (
    ts.isElementAccessExpression(parent) &&
    parent.expression === expression &&
    ts.isStringLiteralLikeNode(parent.argumentExpression)
  ) {
    return [parent.argumentExpression.text];
  }
  if (
    ts.isVariableDeclaration(parent) &&
    parent.initializer === expression &&
    ts.isObjectBindingPattern(parent.name)
  ) {
    const names: string[] = [];
    for (const element of parent.name.elements) {
      const name = element.propertyName ?? element.name;
      if (element.dotDotDotToken || !name || !ts.isIdentifier(name)) {
        return undefined;
      }
      names.push(name.text);
    }
    return names;
  }
  return undefined;
}

/** Record the package's emitted imports, without executing any package code. */
const PATH_GUARD = { module: "@openclaw/fs-safe/path", symbol: "isPathInside" };

function chunkOrigin(graph: ModuleGraph, file: string, exported: string) {
  const binding = graph.binding(file, exported);
  if (
    binding?.kind === "external" &&
    binding.external === PATH_GUARD.module &&
    binding.symbol === PATH_GUARD.symbol
  ) {
    return PATH_GUARD;
  }
  return binding?.origin;
}

export function recordUpdateCompatibilityRelease(params: {
  packageDir: string;
  integrity: string;
}): UpdateCompatibilityRelease {
  const packageDir = path.resolve(params.packageDir);
  const distDir = path.join(packageDir, "dist");
  const packageJson = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
  const build = JSON.parse(fs.readFileSync(path.join(distDir, "build-info.json"), "utf8"));
  if (
    packageJson.name !== "openclaw" ||
    packageJson.version !== build.version ||
    typeof build.buildId !== "string" ||
    typeof build.commit !== "string" ||
    !/^sha512-[A-Za-z0-9+/]+=*$/.test(params.integrity)
  ) {
    throw new Error(
      "Update compatibility inventory requires an OpenClaw release build and npm SHA-512 integrity",
    );
  }
  const matchesRelease = (
    release: Pick<UpdateCompatibilityRelease, "version" | "buildId" | "commit" | "integrity">,
  ) =>
    release.version === packageJson.version &&
    release.buildId === build.buildId &&
    release.commit === build.commit &&
    release.integrity === params.integrity;
  const historicalRegistryChunk = COALESCED_REGISTRY_RELEASES.find(matchesRelease)?.chunk;
  const preload = WORKER_PRELOAD_RELEASES.find(matchesRelease);
  using parser = createNativeTypeScriptParser({ cwd: packageDir });
  const graph = new ModuleGraph(parser);
  const chunks = new Map<string, UpdateCompatibilityChunk>();
  for (const file of moduleFiles(distDir)) {
    const source = fs.readFileSync(file, "utf8");
    if (
      !source.includes("import(") ||
      ![...bundledModuleRegions(source)].some(
        ([, owner]) => owner !== undefined && POST_SWAP_OWNER.test(owner),
      )
    ) {
      continue;
    }
    const sourceFile = parser.parseSourceFile(file, source);
    const regions = moduleSourceRegions(sourceFile);
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const owner = ownerAt(regions, node.getStart());
        if (owner && POST_SWAP_OWNER.test(owner) && isPostSwapImport(owner, node)) {
          const specifier = node.arguments[0];
          if (!specifier || !ts.isStringLiteralLikeNode(specifier)) {
            // This inventory bridges literal dist imports. Computed package
            // assets retain their package owner's installation contract.
            return;
          }
          if (specifier.text.startsWith(".")) {
            const target = path.resolve(path.dirname(file), specifier.text);
            const relative = portable(path.relative(distDir, target));
            if (relative.startsWith("../")) {
              throw new Error(`Post-swap import escapes dist: ${relative}`);
            }
            const importer = portable(path.relative(distDir, file));
            const consumed = consumedExports(node);
            let names = consumed ?? graph.names(target);
            if (
              consumed === undefined &&
              preload &&
              owner === "src/infra/deferred-plugin-migrations.ts" &&
              importer === preload.importer &&
              relative === preload.worker &&
              isDiscardedWorkerPreload(node, source, preload)
            ) {
              names = names.filter((name) => {
                if (!RETIRED_WORKER_EXPORTS.has(name)) {
                  return true;
                }
                const origin = chunkOrigin(graph, target, name);
                return (
                  origin?.module !== "src/state/openclaw-state-worker-store.ts" ||
                  origin.symbol !== name
                );
              });
            }
            const chunk = chunks.get(relative) ?? { path: relative, imports: [], exports: [] };
            chunk.imports.push({
              importer,
              owner,
              exports: names.toSorted(),
            });
            for (const exported of names) {
              if (chunk.exports.some((entry) => entry.exported === exported)) {
                continue;
              }
              let origin = chunkOrigin(graph, target, exported);
              if (!origin) {
                throw new Error(
                  `Cannot trace ${relative} export ${exported} to its release source`,
                );
              }
              if (
                relative === historicalRegistryChunk &&
                exported === "markPluginRegistryRetired" &&
                origin.module === "src/plugins/loader-cache-state.ts" &&
                origin.symbol === "markPluginRegistryRetired"
              ) {
                origin = { module: "src/plugins/registry-lifecycle.ts", symbol: origin.symbol };
              }
              chunk.exports.push({ exported, origin });
            }
            chunks.set(relative, chunk);
          }
        }
      }
      node.forEachChild(visit);
    };
    visit(sourceFile);
  }
  return {
    version: packageJson.version,
    buildId: build.buildId,
    commit: build.commit,
    integrity: params.integrity,
    schemaVersions: packageJson.openclaw?.schemaVersions,
    chunks: [...chunks.values()]
      .toSorted((a, b) => a.path.localeCompare(b.path))
      .map((chunk) => ({
        path: chunk.path,
        imports: chunk.imports,
        exports: chunk.exports.toSorted((a, b) => a.exported.localeCompare(b.exported)),
      })),
  };
}

function safeRelative(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !value.includes("\\") &&
    !path.posix.isAbsolute(value) &&
    !value.split("/").includes("..")
  );
}
function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z_$][\w$]*$/.test(value);
}

export function readUpdateCompatibilityInventory(file: string): UpdateCompatibilityInventory {
  const value: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
  return parseUpdateCompatibilityInventory(value, file);
}

export function parseUpdateCompatibilityInventory(
  value: unknown,
  file = "update compatibility inventory",
): UpdateCompatibilityInventory {
  if (
    !object(value) ||
    value.schemaVersion !== 1 ||
    !Array.isArray(value.releases) ||
    value.releases.length < 1
  ) {
    throw new Error(`Invalid update compatibility inventory: ${file}`);
  }
  const releases: UpdateCompatibilityRelease[] = value.releases.map((release) => {
    if (
      !object(release) ||
      typeof release.version !== "string" ||
      typeof release.buildId !== "string" ||
      typeof release.commit !== "string" ||
      typeof release.integrity !== "string" ||
      !Array.isArray(release.chunks)
    ) {
      throw new Error(`Invalid release in ${file}`);
    }
    const chunks: UpdateCompatibilityChunk[] = release.chunks.map((chunk) => {
      if (
        !object(chunk) ||
        !safeRelative(chunk.path) ||
        !/\.m?js$/.test(chunk.path) ||
        !Array.isArray(chunk.imports) ||
        !Array.isArray(chunk.exports) ||
        chunk.imports.length === 0 ||
        chunk.exports.length === 0
      ) {
        throw new Error(`Invalid chunk in ${file}`);
      }
      const imports = chunk.imports.map((entry) => {
        if (
          !object(entry) ||
          !safeRelative(entry.importer) ||
          !safeRelative(entry.owner) ||
          !Array.isArray(entry.exports) ||
          !entry.exports.every(identifier)
        ) {
          throw new Error(`Invalid import in ${file}`);
        }
        return { importer: entry.importer, owner: entry.owner, exports: entry.exports };
      });
      const exports = chunk.exports.map((entry) => {
        if (
          !object(entry) ||
          !identifier(entry.exported) ||
          !object(entry.origin) ||
          !safeRelative(entry.origin.module) ||
          !identifier(entry.origin.symbol)
        ) {
          throw new Error(`Invalid export in ${file}`);
        }
        return {
          exported: entry.exported,
          origin: { module: entry.origin.module, symbol: entry.origin.symbol },
        };
      });
      for (const entry of imports) {
        for (const name of entry.exports) {
          if (!exports.some((exported) => exported.exported === name)) {
            throw new Error(`Missing recorded export ${chunk.path}:${name} in ${file}`);
          }
        }
      }
      return { path: chunk.path, imports, exports };
    });
    return {
      version: release.version,
      buildId: release.buildId,
      commit: release.commit,
      integrity: release.integrity,
      schemaVersions: release.schemaVersions,
      chunks,
    };
  });
  const versions = new Set<string>();
  for (const release of releases) {
    if (
      parseReleaseVersion(release.version)?.version !== release.version ||
      versions.has(release.version)
    ) {
      throw new Error(`Invalid or duplicate release version ${release.version} in ${file}`);
    }
    versions.add(release.version);
  }
  collectRequiredCompatibilityChunks(releases);
  return { schemaVersion: 1, releases };
}

function collectRequiredCompatibilityChunks(
  releases: UpdateCompatibilityRelease[],
): UpdateCompatibilityChunk[] {
  const requiredByPath = new Map<string, UpdateCompatibilityChunk>();
  const exportVersions = new Map<string, string>();
  for (const release of releases) {
    for (const chunk of release.chunks) {
      const merged = requiredByPath.get(chunk.path) ?? {
        path: chunk.path,
        imports: [],
        exports: [],
      };
      for (const entry of chunk.exports) {
        const previous = merged.exports.find((candidate) => candidate.exported === entry.exported);
        const key = `${chunk.path}:${entry.exported}`;
        if (
          previous &&
          (previous.origin.module !== entry.origin.module ||
            previous.origin.symbol !== entry.origin.symbol)
        ) {
          throw new Error(
            `Release inventories disagree about ${key}: ${exportVersions.get(key)} uses ${previous.origin.module}:${previous.origin.symbol}; ${release.version} uses ${entry.origin.module}:${entry.origin.symbol}`,
          );
        }
        if (!previous) {
          merged.exports.push(entry);
          exportVersions.set(key, release.version);
        }
      }
      requiredByPath.set(chunk.path, merged);
    }
  }
  return [...requiredByPath.values()];
}

// Older updaters import these after package activation, while their module cache still
// holds the older release's dependency instances. Their bridges run the current export
// in a worker so current code never links against those cached modules.
const ISOLATED_COMPATIBILITY_ORIGINS = new Set([
  "src/cli/update-cli/update-command-fresh-doctor.ts:runUpdateFinalizationDoctorInFreshProcess",
  "src/cli/update-cli/update-command-failure-recovery.ts:verifyUpdateFailureRecovery",
  "src/infra/update-triage.ts:prepareUpdateFailureTriage",
]);
// Released recovery paths load these owners' imports after activation; keep them isolated.
const POST_ACTIVATION_RECOVERY_OWNERS = new Set([
  "src/cli/update-cli/update-command-service-recovery.ts",
  "src/cli/update-cli/update-command-triage.ts",
  "src/cli/update-cli/update-finalization-lifecycle.ts",
]);
export const ISOLATED_COMPATIBILITY_BRIDGE = "update-compat-isolated-bridge.mjs";

const STABLE_10_1_CLEANUP_FACADE = "runtime-cleanup-DlrF_x2c.mjs";
const STABLE_10_1_CLEANUP_OWNER = "runtime-cleanup-Dowg583v.mjs";

export function listUpdateCompatibilityChunkPaths(
  inventory: UpdateCompatibilityInventory,
): string[] {
  return [
    ...new Set(
      inventory.releases.flatMap((release) => [
        ...release.chunks
          .filter((chunk) => HASHED_CHUNK.test(chunk.path))
          .map((chunk) => chunk.path),
        ...(release.version === "2026.10.1" ? [STABLE_10_1_CLEANUP_OWNER] : []),
      ]),
    ),
  ].toSorted();
}

/** The recorded immutable updater predates leased handoffs and always denied authority.
 * This export is emitted inline, not imported from the current runtime. Remove it when
 * that updater leaves the supported first-hop upgrade window.
 */
export function isInlineUpdateCompatibilityExport(origin: UpdateCompatibilityOrigin): boolean {
  return (
    origin.module === "src/infra/update-managed-service-handoff-current.ts" &&
    origin.symbol === "isImmutableManagedServiceUpdateHandoffProcess"
  );
}

/** Follow the old owner's current lexical binding when its implementation moves. */
export function resolveUpdateCompatibilityOrigin(
  origin: UpdateCompatibilityOrigin,
  sourceDir: string,
  graph: ModuleGraph,
): UpdateCompatibilityOrigin {
  const file = path.join(sourceDir, origin.module);
  if (!fs.existsSync(file)) {
    return origin;
  }
  const resolved = graph.localOrigin(file, origin.symbol) ?? graph.origin(file, origin.symbol);
  if (resolved) {
    return resolved;
  }
  const info = graph.info(file);
  if (info.imports.has(origin.symbol) || info.exports.has(origin.symbol)) {
    throw new Error(`Cannot resolve current source binding ${origin.module}:${origin.symbol}`);
  }
  // The published 9.36 lease dispatcher moved in 5b4fdfcb22cf without a runtime
  // re-export, to keep storage independent of dispatch. Preserve its recorded ABI
  // only while 9.36 remains in the supported first-hop inventory.
  if (
    origin.module === "src/state/openclaw-state-lease-worker-storage.ts" &&
    origin.symbol === "runWithOpenClawStateLeaseWorker"
  ) {
    const operation = path.join(sourceDir, "src/state/openclaw-state-lease-worker-operation.ts");
    if (fs.existsSync(operation)) {
      return graph.origin(operation, origin.symbol) ?? origin;
    }
  }
  return origin;
}

/** Generate only recorded hashed paths; existing public entrypoints remain build-owned. */
export function writeUpdateCompatibilityChunks(params: {
  distDir: string;
  sourceDir: string;
  inventory: UpdateCompatibilityInventory;
  dryRun?: boolean;
}): string[] {
  const distDir = path.resolve(params.distDir);
  using parser = createNativeTypeScriptParser({ cwd: params.sourceDir });
  const graph = new ModuleGraph(parser);
  const sourceGraph = new ModuleGraph(parser, params.sourceDir);
  const required = collectRequiredCompatibilityChunks(params.inventory.releases);
  const origins = new Map<string, UpdateCompatibilityOrigin>();
  for (const chunk of required) {
    for (const entry of chunk.exports) {
      const origin = resolveUpdateCompatibilityOrigin(entry.origin, params.sourceDir, sourceGraph);
      origins.set(`${entry.origin.module}:${entry.origin.symbol}`, origin);
    }
  }
  const isolated = (origin: UpdateCompatibilityOrigin) => {
    const current = origins.get(`${origin.module}:${origin.symbol}`)!;
    return ISOLATED_COMPATIBILITY_ORIGINS.has(`${current.module}:${current.symbol}`);
  };
  for (const release of params.inventory.releases) {
    for (const chunk of release.chunks) {
      for (const imported of chunk.imports) {
        if (!POST_ACTIVATION_RECOVERY_OWNERS.has(imported.owner)) {
          continue;
        }
        for (const name of imported.exports) {
          const entry = chunk.exports.find((candidate) => candidate.exported === name);
          if (entry && !isolated(entry.origin)) {
            throw new Error(
              `${release.version} recovery import ${chunk.path}:${name} from ${imported.owner} must run isolated; add ${entry.origin.module}:${entry.origin.symbol} to ISOLATED_COMPATIBILITY_ORIGINS`,
            );
          }
        }
      }
    }
  }
  const ownerModules = new Set([...origins.values()].map((origin) => origin.module));
  const candidates = new Map<string, Map<string, { file: string; exported: string }>>();
  for (const file of moduleFiles(distDir)) {
    const relative = portable(path.relative(distDir, file));
    const source = fs.readFileSync(file, "utf8");
    if (
      isUpdateCompatibilityChunk(source) ||
      ![...bundledModuleRegions(source)].some(
        ([, owner]) => owner !== undefined && ownerModules.has(owner),
      )
    ) {
      continue;
    }
    for (const exported of graph.names(file)) {
      const binding = graph.binding(file, exported);
      const origin = binding?.origin;
      if (!binding || binding.kind !== "file" || !origin) {
        continue;
      }
      const key = `${origin.module}:${origin.symbol}`;
      const matches = candidates.get(key) ?? new Map<string, { file: string; exported: string }>();
      const bindingKey = `${binding.file}:${binding.symbol}`;
      const previous = matches.get(bindingKey);
      // Prefer the declaration's own export; sorted files/names break alias ties.
      if (!previous || (file === binding.file && previous.file !== relative)) {
        matches.set(bindingKey, { file: relative, exported });
      }
      candidates.set(key, matches);
    }
  }
  const outputs = new Map<string, string>();
  for (const chunk of required) {
    const destination = path.join(distDir, chunk.path);
    const existing =
      fs.existsSync(destination) &&
      !isUpdateCompatibilityChunk(fs.readFileSync(destination, "utf8"));
    if (existing) {
      const names = graph.names(destination);
      for (const entry of chunk.exports) {
        if (!names.includes(entry.exported)) {
          throw new Error(
            `Existing update compatibility target ${chunk.path} lacks ${entry.exported}`,
          );
        }
        if (HASHED_CHUNK.test(chunk.path)) {
          const actual = chunkOrigin(graph, destination, entry.exported);
          const expected = origins.get(`${entry.origin.module}:${entry.origin.symbol}`)!;
          if (actual?.module !== expected.module || actual?.symbol !== expected.symbol) {
            throw new Error(
              `Existing update compatibility target ${chunk.path}:${entry.exported} has no equivalent source origin`,
            );
          }
        }
      }
      continue;
    }
    if (!HASHED_CHUNK.test(chunk.path)) {
      throw new Error(
        `Missing public update compatibility target ${chunk.path}; restore its canonical build output`,
      );
    }
    const lines = [UPDATE_COMPATIBILITY_CHUNK_HEADER];
    const isolatedCount = chunk.exports.filter((entry) => isolated(entry.origin)).length;
    if (isolatedCount > 0 && isolatedCount !== chunk.exports.length) {
      throw new Error(
        `Cannot bridge ${chunk.path}: isolated and in-process exports cannot share one module`,
      );
    }
    if (isolatedCount > 0) {
      let bridge = portable(
        path.relative(path.dirname(destination), path.join(distDir, ISOLATED_COMPATIBILITY_BRIDGE)),
      );
      if (!bridge.startsWith(".")) {
        bridge = `./${bridge}`;
      }
      lines.push(`import { isolatedUpdateCompatExport } from ${JSON.stringify(bridge)};`);
      outputs.set(
        ISOLATED_COMPATIBILITY_BRIDGE,
        `${UPDATE_COMPATIBILITY_CHUNK_HEADER}\n${fs.readFileSync(new URL("./update-compat-isolated-bridge.mjs", import.meta.url), "utf8")}`,
      );
    }
    for (const entry of chunk.exports) {
      if (isInlineUpdateCompatibilityExport(entry.origin)) {
        lines.push(`export async function ${entry.exported}() { return false; }`);
        continue;
      }
      const origin = origins.get(`${entry.origin.module}:${entry.origin.symbol}`)!;
      if (origin.module === PATH_GUARD.module && origin.symbol === PATH_GUARD.symbol) {
        lines.push(
          `export { ${origin.symbol} as ${entry.exported} } from ${JSON.stringify(origin.module)};`,
        );
        continue;
      }
      const matches = [...(candidates.get(`${origin.module}:${origin.symbol}`)?.values() ?? [])];
      const match = matches[0];
      if (matches.length !== 1 || !match) {
        throw new Error(
          `Cannot bridge ${chunk.path} export ${entry.exported} (${entry.origin.module}:${entry.origin.symbol}): ${matches.length ? `ambiguous current exports ${matches.map((candidate) => `${candidate.file}:${candidate.exported}`).join(", ")}` : "no equivalent current export"}`,
        );
      }
      let specifier = portable(
        path.relative(path.dirname(destination), path.join(distDir, match.file)),
      );
      if (!specifier.startsWith(".")) {
        specifier = `./${specifier}`;
      }
      if (
        chunk.path === STABLE_10_1_CLEANUP_FACADE &&
        entry.exported === "runCliDisposerAfterPending"
      ) {
        // Published 10.1 loads the queue owner before updating, then imports this
        // facade after replacement. Resolve through that original URL so Node uses
        // its cached disposer queue, not the candidate's empty queue. Keep the owner
        // path resolver-visible until upgrades from 10.1 are no longer supported.
        const owner = path.join(distDir, STABLE_10_1_CLEANUP_OWNER);
        if (!fs.existsSync(owner) || isUpdateCompatibilityChunk(fs.readFileSync(owner, "utf8"))) {
          outputs.set(
            STABLE_10_1_CLEANUP_OWNER,
            `${UPDATE_COMPATIBILITY_CHUNK_HEADER}\nexport { ${match.exported} as i } from ${JSON.stringify(specifier)};\n`,
          );
        }
        lines.push(
          "// 10.1's already-loaded owner must drain its original pending disposer queue.",
          `export { i as runCliDisposerAfterPending } from "./${STABLE_10_1_CLEANUP_OWNER}";`,
        );
      } else if (isolatedCount > 0) {
        lines.push(
          `export const ${entry.exported} = isolatedUpdateCompatExport(import.meta.url, ${JSON.stringify(specifier)}, ${JSON.stringify(match.exported)});`,
        );
      } else {
        lines.push(
          `export { ${match.exported} as ${entry.exported} } from ${JSON.stringify(specifier)};`,
        );
      }
    }
    const contents = `${lines.join("\n")}\n`;
    outputs.set(chunk.path, contents);
  }
  // Finish all mappings before writing any compatibility output.
  if (params.dryRun) {
    return [...outputs.keys()].toSorted();
  }
  for (const [relative, contents] of outputs) {
    const destination = path.join(distDir, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    if (!fs.existsSync(destination) || fs.readFileSync(destination, "utf8") !== contents) {
      fs.writeFileSync(destination, contents);
    }
  }
  return [...outputs.keys()].toSorted();
}
