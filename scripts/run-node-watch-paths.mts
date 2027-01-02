import path from "node:path";
import { SANDBOX_DOC_PAGES } from "../src/agents/sandbox-docs.ts";
import {
  BUNDLED_PLUGIN_PATH_PREFIX,
  BUNDLED_PLUGIN_ROOT_DIR,
} from "./lib/bundled-plugin-paths.mjs";
import { listGeneratedExtensionAssetSources } from "./lib/static-extension-assets.mts";

const RUN_NODE_PACKAGE_SOURCE_ROOTS = [
  "packages/ai/src",
  "packages/gateway-client/src",
  "packages/gateway-protocol/src",
  "packages/markdown-core/src",
  "packages/llm-core/src",
  "packages/media-core/src",
  "packages/media-generation-core/src",
  "packages/media-understanding-common/src",
  "packages/normalization-core/src",
  "packages/retry/src",
  "packages/worker-runtime/src",
  "packages/acp-core/src",
  "packages/terminal-core/src",
  "packages/net-policy/src",
];

export const runNodeSourceRoots = [
  "src",
  "ui/src/i18n/.i18n",
  ...RUN_NODE_PACKAGE_SOURCE_ROOTS,
  BUNDLED_PLUGIN_ROOT_DIR,
];
export const runNodeConfigFiles = [
  "tsconfig.json",
  "package.json",
  "tsdown.config.ts",
  ...SANDBOX_DOC_PAGES.map(({ file }) => file),
];
export const runNodeWatchedPaths = [...runNodeSourceRoots, ...runNodeConfigFiles];
export const extensionRestartMetadataFiles = new Set(["openclaw.plugin.json", "package.json"]);

const ignoredRunNodeRepoPathPatterns = [
  /^extensions\/[^/]+\/src\/host\/.+\/\.bundle\.hash$/u,
  /^extensions\/[^/]+\/src\/host\/.+\/[^/]+\.bundle\.js$/u,
];
const extensionSourceFilePattern = /\.(?:[cm]?[jt]sx?)$/;

export const normalizeRunNodePath = (filePath: unknown): string =>
  (typeof filePath === "string" ? filePath : "").replaceAll(path.sep, "/").replace(/^\.\/+/, "");

export const isIgnoredRunNodeSourcePath = (relativePath: string): boolean =>
  relativePath.endsWith(".test.ts") ||
  relativePath.endsWith(".test.tsx") ||
  relativePath.endsWith(".test-utils.ts") ||
  relativePath.endsWith(".test-utils.tsx") ||
  relativePath.endsWith("test-helpers.ts");

const isBuildRelevantSourcePath = (relativePath: string): boolean =>
  extensionSourceFilePattern.test(relativePath) && !isIgnoredRunNodeSourcePath(relativePath);

const isRestartRelevantExtensionPath = (relativePath: string): boolean => {
  if (extensionRestartMetadataFiles.has(path.posix.basename(relativePath))) {
    return true;
  }
  return isBuildRelevantSourcePath(relativePath);
};

const isRelevantRunNodePath = (
  repoPath: unknown,
  isRelevantBundledPluginPath: (relativePath: string) => boolean,
  generatedPluginAssetPaths: ReadonlySet<string>,
): boolean => {
  const normalizedPath = normalizeRunNodePath(repoPath);
  if (
    generatedPluginAssetPaths.has(normalizedPath) ||
    ignoredRunNodeRepoPathPatterns.some((pattern) => pattern.test(normalizedPath))
  ) {
    return false;
  }
  if (/^ui\/src\/i18n\/\.i18n\/[^/]+\.tm\.jsonl$/u.test(normalizedPath)) {
    return true;
  }
  if (runNodeConfigFiles.includes(normalizedPath)) {
    return true;
  }
  if (normalizedPath.startsWith("src/")) {
    return !isIgnoredRunNodeSourcePath(normalizedPath.slice("src/".length));
  }
  for (const sourceRoot of RUN_NODE_PACKAGE_SOURCE_ROOTS) {
    if (normalizedPath.startsWith(`${sourceRoot}/`)) {
      return !isIgnoredRunNodeSourcePath(normalizedPath.slice(sourceRoot.length + 1));
    }
  }
  if (normalizedPath.startsWith(BUNDLED_PLUGIN_PATH_PREFIX)) {
    return isRelevantBundledPluginPath(normalizedPath.slice(BUNDLED_PLUGIN_PATH_PREFIX.length));
  }
  return false;
};

export function createRunNodePathClassifier(params: { rootDir?: string } = {}) {
  const rootDir = params.rootDir ?? process.cwd();
  let generatedPluginAssetPaths = new Set<string>();

  return {
    refreshGeneratedPluginAssetPaths() {
      generatedPluginAssetPaths = new Set(listGeneratedExtensionAssetSources({ rootDir }));
    },
    isBuildRelevantRunNodePath(repoPath: unknown) {
      return isRelevantRunNodePath(repoPath, isBuildRelevantSourcePath, generatedPluginAssetPaths);
    },
    isRestartRelevantRunNodePath(repoPath: unknown) {
      return isRelevantRunNodePath(
        repoPath,
        isRestartRelevantExtensionPath,
        generatedPluginAssetPaths,
      );
    },
  };
}

type RunNodePathClassifier = ReturnType<typeof createRunNodePathClassifier>;

let defaultRunNodePathClassifier: RunNodePathClassifier | undefined;
const getDefaultRunNodePathClassifier = (): RunNodePathClassifier => {
  if (!defaultRunNodePathClassifier) {
    defaultRunNodePathClassifier = createRunNodePathClassifier();
    defaultRunNodePathClassifier.refreshGeneratedPluginAssetPaths();
  }
  return defaultRunNodePathClassifier;
};

export const isBuildRelevantRunNodePath = (repoPath: unknown): boolean =>
  getDefaultRunNodePathClassifier().isBuildRelevantRunNodePath(repoPath);

export const isRestartRelevantRunNodePath = (repoPath: unknown): boolean =>
  getDefaultRunNodePathClassifier().isRestartRelevantRunNodePath(repoPath);
