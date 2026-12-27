import fs from "node:fs";
import { builtinModules, createRequire } from "node:module";
import path from "node:path";
import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import { describe, expect, it } from "vitest";
import { resolvePluginNpmRuntimeBuildPlan } from "../../../scripts/lib/plugin-npm-runtime-build.mts";
import { runtimeProcessDependencyEntrypoints } from "../../infra/runtime-process-dependency-manifest.js";
import { expectNoReaddirSyncDuring } from "../../test-utils/fs-scan-assertions.js";
import {
  listGitTrackedFiles,
  toRepoPath,
  toRepoRelativePath,
} from "../../test-utils/repo-files.js";

const EXTENSION_ROOT = "extensions";
const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const EXTENSION_RUNTIME_FILE_EXTENSIONS = new Set([".cjs", ".js", ".jsx", ".mjs", ".ts", ".tsx"]);
const BUILTIN_MODULES = new Set(builtinModules.map((moduleId) => moduleId.replace(/^node:/, "")));
const OPTIONAL_UNDECLARED_RUNTIME_IMPORTS = new Map<string, Set<string>>([
  ["extensions/discord", new Set(["@discordjs/opus"])],
  ["extensions/qa-lab", new Set(["crabline"])],
]);
const INDIRECT_RUNTIME_DEPENDENCIES = new Map<string, Set<string>>([
  ["extensions/browser", new Set(["zod"])],
  ["extensions/whatsapp", new Set(["audio-decode"])],
  ["extensions/memory-lancedb", new Set(["apache-arrow"])],
  ["extensions/memory-core", new Set(["json5"])],
  ["extensions/openai", new Set(["@shinyoshiaki/binary-data"])],
  ["extensions/slack", new Set(["undici"])],
  ["extensions/tlon", new Set(["@tloncorp/tlon-skill"])],
]);
const COMPUTED_RUNTIME_DEPENDENCIES = new Map<string, Set<string>>([
  [
    "extensions/beam",
    new Set(
      ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-arm64", "win32-x64"].map(
        (target) => `@openclaw/beam-clean-${target}`,
      ),
    ),
  ],
  ["extensions/browser", new Set(["chrome-devtools-mcp"])],
  ["extensions/lobster", new Set(["@clawdbot/lobster"])],
]);

type DependencyField =
  | "dependencies"
  | "optionalDependencies"
  | "peerDependencies"
  | "devDependencies";
type PackageManifest = Partial<Record<DependencyField, Record<string, string>>> & {
  name?: string;
  private?: boolean;
  openclaw?: {
    build?: {
      staticAssets?: Array<{ source?: string }>;
    };
  };
};

function readPackageManifest(filePath: string): PackageManifest {
  return JSON.parse(fs.readFileSync(path.resolve(REPO_ROOT, filePath), "utf8")) as PackageManifest;
}

function listTrackedFiles(root: string): string[] {
  const relativeRoot = toRepoRelativePath(REPO_ROOT, path.resolve(REPO_ROOT, root));
  const trackedFiles = listGitTrackedFiles({ repoRoot: REPO_ROOT, pathspecs: relativeRoot });
  expect(trackedFiles, "dependency scans require a Git checkout").not.toBeNull();
  return (trackedFiles ?? []).toSorted();
}

function listPackageManifests(root: string): string[] {
  return listTrackedFiles(root).filter((filePath) =>
    /^extensions\/[^/]+\/package\.json$/u.test(filePath),
  );
}

function shouldSkipRuntimeFile(filePath: string): boolean {
  const normalized = toRepoPath(filePath);
  if (
    ["/node_modules/", "/dist/", "/coverage/", "/assets/"].some((part) =>
      normalized.includes(part),
    ) ||
    normalized.endsWith("/web/vite.config.ts") ||
    normalized.endsWith("/rolldown.config.mjs")
  ) {
    return true;
  }
  return /(\.(test|spec|d)\.(ts|tsx|js|jsx|mjs|cjs)$|\/(test|tests|__tests__|test-support)\/|test-(api|helpers|support|harness|mocks|fixtures|runtime|shared|utils)|\.test-(api|helpers|support|harness|mocks|fixtures|runtime|shared|utils)|fixture-test-support|mock-setup|test-fixtures|test-runtime-mocks|\.harness\.|e2e-harness|\.mock\.|-mock\.|-mocks\.|mocks-test-support|\.fixture|\.fixtures)/.test(
    normalized,
  );
}

function listRuntimeFiles(root: string): string[] {
  const manifest = readPackageManifest(path.join(root, "package.json"));
  const staticAssetSources = (manifest.openclaw?.build?.staticAssets ?? []).flatMap((entry) => {
    const source = entry.source?.trim().replace(/^\.\/+/, "");
    if (!source || source.startsWith("../") || source.includes("/../")) {
      return [];
    }
    const filePath = toRepoPath(path.posix.join(root, source));
    return EXTENSION_RUNTIME_FILE_EXTENSIONS.has(path.extname(filePath)) &&
      !shouldSkipRuntimeFile(filePath) &&
      fs.existsSync(path.resolve(REPO_ROOT, filePath))
      ? [filePath]
      : [];
  });
  return [
    ...new Set([
      ...listTrackedFiles(root).filter(
        (filePath) =>
          EXTENSION_RUNTIME_FILE_EXTENSIONS.has(path.extname(filePath)) &&
          !shouldSkipRuntimeFile(filePath),
      ),
      ...staticAssetSources,
    ]),
  ].toSorted();
}

function readManifestText(root: string): string {
  const resolvedManifestPath = path.resolve(REPO_ROOT, root, "openclaw.plugin.json");
  return fs.existsSync(resolvedManifestPath) ? fs.readFileSync(resolvedManifestPath, "utf8") : "";
}

function packageNameForSpecifier(specifier: string): string | null {
  if (/^(?:[$./]|node:)/.test(specifier) || specifier.includes("${")) {
    return null;
  }
  if (specifier.startsWith("@")) {
    const [scope, name] = specifier.split("/");
    return scope && name ? `${scope}/${name}` : specifier;
  }
  return specifier.split("/")[0] ?? null;
}

function isTypeOnlyClause(clause: string | undefined): boolean {
  const trimmed = clause?.trim() ?? "";
  if (trimmed.startsWith("type ")) {
    return true;
  }
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return false;
  }
  return trimmed
    .slice(1, -1)
    .split(",")
    .every((part) => !part.trim() || part.trim().startsWith("type "));
}

const PROCESS_SDK = "openclaw/plugin-sdk/process-runtime";
const PROCESS_RESOLVER = "resolveRuntimeDependencyEntrypointUrl";
const processPackageSpecifiers = new Map<string, string>(
  Object.entries(runtimeProcessDependencyEntrypoints)
    .filter(([, entry]) => entry.kind === "package")
    .map(([name, entry]) => [name, entry.specifier]),
);

function collectProcessRuntimeImports(source: string): Set<string> {
  const packages = new Set<string>();
  if (source.includes(PROCESS_SDK) && source.includes(PROCESS_RESOLVER)) {
    traverse(parse(source, { sourceType: "module", plugins: ["typescript", "jsx"] }), {
      CallExpression(call) {
        const [name] = call.node.arguments;
        if (
          name?.type !== "StringLiteral" ||
          !call.get("callee").referencesImport(PROCESS_SDK, PROCESS_RESOLVER)
        ) {
          return;
        }
        const specifier = processPackageSpecifiers.get(name.value);
        const pkg = specifier && packageNameForSpecifier(specifier);
        if (pkg) {
          packages.add(pkg);
        }
      },
    });
  }
  return packages;
}

function collectRuntimeImports(filePath: string): string[] {
  const source = fs.readFileSync(path.resolve(REPO_ROOT, filePath), "utf8");
  const imports = collectProcessRuntimeImports(source);
  const importRegex =
    /(import|export)\s+([^'";]*?\s+from\s+)?["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|require\s*\(\s*["']([^"']+)["']\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = importRegex.exec(source))) {
    const clause = match[2];
    const specifier = match[3] ?? match[4] ?? match[5];
    if (!specifier || (match[1] && isTypeOnlyClause(clause))) {
      continue;
    }
    const packageName = packageNameForSpecifier(specifier);
    if (packageName) {
      imports.add(packageName);
    }
  }
  return [...imports].toSorted();
}

function dependencyNames(
  manifest: PackageManifest,
  fields: readonly DependencyField[] = ["dependencies", "optionalDependencies"],
) {
  return fields.flatMap((field) => Object.keys(manifest[field] ?? {}));
}

function runtimeDependencyNames(manifest: PackageManifest): Set<string> {
  return new Set(
    dependencyNames(manifest, ["dependencies", "optionalDependencies", "peerDependencies"]),
  );
}

function collectBundledRuntimeDependencies(root: string, manifest: PackageManifest) {
  const dependencies = new Map<string, PackageManifest>();
  const entryFiles = new Set<string>();
  const declared = runtimeDependencyNames(manifest);
  const buildDependencies = new Set(
    Object.keys(manifest.devDependencies ?? {}).filter(
      (name) => !name.startsWith("@openclaw/") && !declared.has(name),
    ),
  );
  const plan = buildDependencies.size
    ? resolvePluginNpmRuntimeBuildPlan({ repoRoot: REPO_ROOT, packageDir: root })
    : null;
  if (!plan) {
    return { dependencies, entryFiles };
  }
  const require = createRequire(path.resolve(REPO_ROOT, root, "package.json"));
  const staticAssets = (manifest.openclaw?.build?.staticAssets ?? []).flatMap((asset) =>
    asset.source ? [path.resolve(REPO_ROOT, root, asset.source)] : [],
  );
  for (const filePath of Object.values(plan.entry)) {
    if (
      staticAssets.some((asset) => filePath === asset || filePath.startsWith(`${asset}${path.sep}`))
    ) {
      continue;
    }
    entryFiles.add(toRepoPath(path.relative(REPO_ROOT, filePath)));
    for (const name of collectRuntimeImports(filePath)) {
      if (!buildDependencies.has(name) || dependencies.has(name)) {
        continue;
      }
      const packagePath = require.resolve
        .paths(name)
        ?.map((directory) => path.join(directory, name, "package.json"))
        .find((candidate) => fs.existsSync(candidate));
      if (!packagePath) {
        throw new Error(`${root} cannot resolve bundled dependency ${name}`);
      }
      dependencies.set(name, readPackageManifest(packagePath));
    }
  }
  return { dependencies, entryFiles };
}

describe("Discord dependency ownership", () => {
  it.each(
    ["package.json", ...listPackageManifests(EXTENSION_ROOT)].filter(
      (file) => file !== "extensions/discord/package.json",
    ),
  )("%s does not own Discord package dependencies", (file) => {
    const manifest = readPackageManifest(file);
    const names = [
      ...runtimeDependencyNames(manifest),
      ...Object.keys(manifest.devDependencies ?? {}),
    ];
    expect(
      names.filter((name) => /^(?:discord-api-types$|@discordjs\/|@snazzah\/)/.test(name)),
    ).toStrictEqual([]);
  });
});

describe("extension runtime dependency manifests", () => {
  it("lists extension dependency inputs from git without walking extension dirs", () => {
    expectNoReaddirSyncDuring(() => {
      const manifests = listPackageManifests(EXTENSION_ROOT);
      const runtimeFiles = listRuntimeFiles("extensions/discord");

      expect(manifests.length).toBeGreaterThan(0);
      expect(runtimeFiles.length).toBeGreaterThan(0);
    });
  });

  it("keeps published plugins independent of private workspace packages", () => {
    const manifests = listPackageManifests(EXTENSION_ROOT).map(readPackageManifest);
    const privatePackages = new Set(
      manifests.filter((manifest) => manifest.private === true).map((manifest) => manifest.name),
    );
    for (const manifest of manifests.filter((entry) => entry.private !== true)) {
      const unavailable = Object.keys(manifest.dependencies ?? {}).filter((name) =>
        privatePackages.has(name),
      );
      expect(unavailable, `${manifest.name} must have installable runtime dependencies`).toEqual(
        [],
      );
    }
  });

  it("counts process packages only for calls bound to the SDK resolver", () => {
    const source =
      'import { resolveRuntimeDependencyEntrypointUrl as resolve } from "openclaw/plugin-sdk/process-runtime";';
    expect(
      collectProcessRuntimeImports(
        source +
          '\n// resolve("chromeDevtoolsMcp", import.meta.url)\nfunction other(resolve) { resolve("chromeDevtoolsMcp"); }',
      ),
    ).toEqual(new Set());
    expect(
      collectProcessRuntimeImports(source + '\nresolve("chromeDevtoolsMcp", import.meta.url);'),
    ).toEqual(new Set(["chrome-devtools-mcp"]));
  });

  it("keeps json5 in memory-core for packaged runtime config parsing", () => {
    const manifest = readPackageManifest("extensions/memory-core/package.json");

    expect(manifest.dependencies?.json5).toBeTypeOf("string");
    expect(manifest.dependencies?.json5).not.toBe("");
  });

  for (const [extensionDir, dependencies] of COMPUTED_RUNTIME_DEPENDENCIES) {
    it(`${extensionDir} declares every computed runtime dependency`, () => {
      const manifest = readPackageManifest(path.join(extensionDir, "package.json"));
      const declared = new Set(dependencyNames(manifest));

      expect([...dependencies].filter((dependencyName) => !declared.has(dependencyName))).toEqual(
        [],
      );
    });
  }

  for (const manifestPath of listPackageManifests(EXTENSION_ROOT)) {
    const extensionDir = toRepoPath(path.dirname(manifestPath));

    it(`${extensionDir} declares exactly its runtime dependencies`, () => {
      const manifest = readPackageManifest(manifestPath);
      const declared = runtimeDependencyNames(manifest);
      const bundled = collectBundledRuntimeDependencies(extensionDir, manifest);
      const allowedOptional =
        OPTIONAL_UNDECLARED_RUNTIME_IMPORTS.get(extensionDir) ?? new Set<string>();
      const missing = new Map<string, string[]>();
      const used = new Set<string>();

      for (const filePath of listRuntimeFiles(extensionDir)) {
        for (const packageName of collectRuntimeImports(filePath)) {
          used.add(packageName);
          if (
            packageName === "openclaw" ||
            packageName.startsWith("@openclaw/") ||
            BUILTIN_MODULES.has(packageName) ||
            declared.has(packageName) ||
            (bundled.entryFiles.has(filePath) && bundled.dependencies.has(packageName)) ||
            allowedOptional.has(packageName)
          ) {
            continue;
          }
          const files = missing.get(packageName) ?? [];
          files.push(toRepoPath(filePath));
          missing.set(packageName, files);
        }
      }

      expect(Object.fromEntries(missing)).toStrictEqual({});
      const allowedIndirect = INDIRECT_RUNTIME_DEPENDENCIES.get(extensionDir) ?? new Set<string>();
      const allowedComputed = COMPUTED_RUNTIME_DEPENDENCIES.get(extensionDir) ?? new Set<string>();
      const bundledIndirect = new Map(
        [...bundled.dependencies.values()].flatMap((dependency) =>
          Object.entries({ ...dependency.dependencies, ...dependency.optionalDependencies }),
        ),
      );
      const runtimeText = listRuntimeFiles(extensionDir)
        .map((filePath) => fs.readFileSync(path.resolve(REPO_ROOT, filePath), "utf8"))
        .concat(readManifestText(extensionDir))
        .join("\n");

      const unused = dependencyNames(manifest)
        .toSorted()
        .filter(
          (dependencyName) =>
            !used.has(dependencyName) &&
            !allowedIndirect.has(dependencyName) &&
            !allowedComputed.has(dependencyName) &&
            bundledIndirect.get(dependencyName) !==
              (manifest.optionalDependencies?.[dependencyName] ??
                manifest.dependencies?.[dependencyName]) &&
            !runtimeText.includes(dependencyName),
        );

      expect(unused).toStrictEqual([]);
    });
  }
});
