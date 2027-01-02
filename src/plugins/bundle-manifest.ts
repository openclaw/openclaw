import path from "node:path";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeUniqueSingleOrTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { validatePluginRecommendedPrompts } from "../../packages/plugin-package-contract/src/index.js";
import { matchRootFileOpenFailure } from "../infra/boundary-file-read.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isRecord } from "../utils.js";
import type { PluginBundleFormat } from "./manifest-types.js";
import type { PluginManifestActivation } from "./manifest.js";
import {
  DEFAULT_PLUGIN_ENTRY_CANDIDATES,
  normalizeManifestActivation,
  PLUGIN_MANIFEST_FILENAME,
} from "./manifest.js";
import {
  parsePluginCacheJson,
  pluginCacheExistsSync,
  pluginCacheStatSync,
  readPluginCacheFile,
} from "./plugin-cache-files.js";

const CODEX_BUNDLE_MANIFEST_RELATIVE_PATH = ".codex-plugin/plugin.json";
export const CLAUDE_BUNDLE_MANIFEST_RELATIVE_PATH = ".claude-plugin/plugin.json";
const CURSOR_BUNDLE_MANIFEST_RELATIVE_PATH = ".cursor-plugin/plugin.json";
const AGENT_BUNDLE_MANIFEST_RELATIVE_PATH = "plugin.json";
export const BUNDLE_MANIFEST_PATHS: Readonly<Record<PluginBundleFormat, string>> = {
  agent: AGENT_BUNDLE_MANIFEST_RELATIVE_PATH,
  claude: CLAUDE_BUNDLE_MANIFEST_RELATIVE_PATH,
  codex: CODEX_BUNDLE_MANIFEST_RELATIVE_PATH,
  cursor: CURSOR_BUNDLE_MANIFEST_RELATIVE_PATH,
};
const AGENT_BUNDLE_EXTENSION_NAMESPACE = "ai.openclaw";
const AGENT_BUNDLE_MANIFEST_SCHEMA = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";
const MAX_AGENT_BUNDLE_MANIFEST_BYTES = 256 * 1024;
const log = createSubsystemLogger("plugins/bundle-manifest");

type BundlePluginManifest = {
  id: string;
  name?: string;
  description?: string;
  version?: string;
  recommendedPrompts?: string[];
  skills: string[];
  settingsFiles?: string[];
  onboardingSkill?: string;
  hooks: string[];
  bundleFormat: PluginBundleFormat;
  hasImplicitRootMcp?: boolean;
  activation?: PluginManifestActivation;
  capabilities: string[];
};

function mergeBundlePathLists(...groups: string[][]): string[] {
  return [...new Set(groups.flat())];
}

function hasInlineCapabilityValue(value: unknown): boolean {
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (isRecord(value)) {
    return Object.keys(value).length > 0;
  }
  return value === true;
}

function slugifyPluginId(raw: string | undefined, rootDir: string): string {
  const fallback = path.basename(rootDir);
  const source = normalizeLowercaseStringOrEmpty(raw) || normalizeLowercaseStringOrEmpty(fallback);
  const slug = source.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return slug || "bundle-plugin";
}

function loadBundleManifestFile(params: {
  rootDir: string;
  rootRealPath?: string;
  manifestRelativePath: string;
  rejectHardlinks: boolean;
  allowMissing?: boolean;
  strictJson?: boolean;
}):
  | { ok: true; raw: Record<string, unknown>; manifestPath: string }
  | { ok: false; error: string; manifestPath: string } {
  const manifestPath = path.join(params.rootDir, params.manifestRelativePath);
  const file = readPluginCacheFile({
    rootDir: params.rootDir,
    rootRealPath: params.rootRealPath,
    relativePath: params.manifestRelativePath,
    rejectHardlinks: params.rejectHardlinks,
    maxBytes: MAX_AGENT_BUNDLE_MANIFEST_BYTES,
  });
  if (!file.ok) {
    return matchRootFileOpenFailure(file.failure, {
      path: () => {
        if (params.allowMissing) {
          return { ok: true, raw: {}, manifestPath };
        }
        return { ok: false, error: `plugin manifest not found: ${manifestPath}`, manifestPath };
      },
      fallback: (failure) => ({
        ok: false,
        error: `unsafe plugin manifest path: ${manifestPath} (${failure.reason})`,
        manifestPath,
      }),
    });
  }
  const result = parsePluginCacheJson(file, { json5: !params.strictJson });
  if (!result.ok) {
    return {
      ok: false,
      error: `failed to parse plugin manifest: ${formatErrorMessage(result.error)}`,
      manifestPath,
    };
  }
  if (!isRecord(result.value)) {
    return { ok: false, error: "plugin manifest must be an object", manifestPath };
  }
  return { ok: true, raw: result.value, manifestPath };
}

function resolveCodexComponentDirs(
  raw: Record<string, unknown>,
  rootDir: string,
  component: "skills" | "hooks",
): string[] {
  const declared = normalizeUniqueSingleOrTrimmedStringList(raw[component]);
  if (declared.length > 0) {
    return declared;
  }
  return pluginCacheExistsSync(path.join(rootDir, component)) ? [component] : [];
}

export function resolveBundleComponentPaths(
  value: unknown,
  rootDir: string,
  defaults: string[],
): string[] {
  const declared = normalizeUniqueSingleOrTrimmedStringList(value);
  const existingDefaults = defaults.filter((candidate) =>
    pluginCacheExistsSync(path.join(rootDir, candidate)),
  );
  return mergeBundlePathLists(existingDefaults, declared);
}

function resolveBundleCommandPaths(
  value: unknown,
  rootDir: string,
  format: "claude" | "cursor",
): string[] {
  const paths = resolveBundleComponentPaths(value, rootDir, [
    format === "cursor" ? ".cursor/commands" : "commands",
  ]);
  const commands = path.resolve(rootDir, "commands");
  if (
    format === "cursor" &&
    pluginCacheExistsSync(commands) &&
    !paths.some((dir) => path.resolve(rootDir, dir) === commands)
  ) {
    paths.push("commands");
  }
  return paths;
}

export function readBundleCommandPaths(rootDir: string, format: "claude" | "cursor"): string[] {
  const manifest = loadBundleManifestFile({
    rootDir,
    manifestRelativePath: BUNDLE_MANIFEST_PATHS[format],
    rejectHardlinks: true,
    allowMissing: format === "claude",
  });
  return manifest.ok ? resolveBundleCommandPaths(manifest.raw.commands, rootDir, format) : [];
}

type BundleNamedCommand = {
  name: string;
  source: string;
  description?: string;
};

function resolveBundleNamedCommands(value: unknown): BundleNamedCommand[] {
  if (!isRecord(value)) {
    return [];
  }
  return Object.entries(value).flatMap(([rawName, entry]) => {
    const name = normalizeOptionalString(rawName);
    if (!name || !isRecord(entry)) {
      return [];
    }
    const source = normalizeOptionalString(entry.source);
    if (!source) {
      return [];
    }
    const description = normalizeOptionalString(entry.description);
    return [{ name, source, ...(description ? { description } : {}) }];
  });
}

export function readBundleNamedCommands(
  rootDir: string,
  format: "claude" | "cursor",
): BundleNamedCommand[] {
  if (format !== "claude") {
    return [];
  }
  const manifest = loadBundleManifestFile({
    rootDir,
    manifestRelativePath: BUNDLE_MANIFEST_PATHS.claude,
    rejectHardlinks: true,
    allowMissing: true,
  });
  return manifest.ok ? resolveBundleNamedCommands(manifest.raw.commands) : [];
}

function resolveCursorComponents(
  raw: Record<string, unknown>,
  rootDir: string,
): Pick<BundlePluginManifest, "skills" | "capabilities"> {
  const commands = resolveBundleCommandPaths(raw.commands, rootDir, "cursor");
  const skills = mergeBundlePathLists(
    resolveBundleComponentPaths(raw.skills, rootDir, ["skills"]),
    commands,
  );
  const agents = resolveBundleComponentPaths(raw.subagents ?? raw.agents, rootDir, [
    ".cursor/agents",
  ]);
  const capabilities = [
    ...(skills.length > 0 ? ["skills"] : []),
    ...(commands.length > 0 ? ["commands"] : []),
    ...(agents.length > 0 ? ["agents"] : []),
  ];
  for (const [capability, defaultPaths] of [
    ["hooks", [".cursor/hooks.json"]],
    ["rules", [".cursor/rules"]],
    ["mcpServers", [".mcp.json", "mcp.json"]],
  ] as const) {
    if (
      hasInlineCapabilityValue(raw[capability]) ||
      defaultPaths.some((defaultPath) => pluginCacheExistsSync(path.join(rootDir, defaultPath)))
    ) {
      capabilities.push(capability);
    }
  }
  return { skills, capabilities };
}

function resolveAgentActivation(
  raw: Record<string, unknown>,
  manifestPath: string,
): PluginManifestActivation | undefined {
  if (raw.extensions === undefined) {
    return undefined;
  }
  if (!isRecord(raw.extensions)) {
    log.warn(`ignoring Agent Plugins extensions in ${manifestPath}: expected an object`);
    return undefined;
  }
  const openclawExtension = raw.extensions[AGENT_BUNDLE_EXTENSION_NAMESPACE];
  if (openclawExtension === undefined) {
    return undefined;
  }
  if (!isRecord(openclawExtension)) {
    log.warn(
      `ignoring Agent Plugins ${AGENT_BUNDLE_EXTENSION_NAMESPACE} extension in ${manifestPath}: expected an object`,
    );
    return undefined;
  }
  return normalizeManifestActivation(openclawExtension.activation);
}

export function loadBundleManifest(params: {
  rootDir: string;
  rootRealPath?: string;
  bundleFormat: PluginBundleFormat;
  rejectHardlinks?: boolean;
}):
  | { ok: true; manifest: BundlePluginManifest; manifestPath: string }
  | { ok: false; error: string; manifestPath: string } {
  const rejectHardlinks = params.rejectHardlinks ?? true;
  const manifestRelativePath =
    params.bundleFormat === "codex" ||
    params.bundleFormat === "cursor" ||
    params.bundleFormat === "agent"
      ? BUNDLE_MANIFEST_PATHS[params.bundleFormat]
      : CLAUDE_BUNDLE_MANIFEST_RELATIVE_PATH;
  const loaded = loadBundleManifestFile({
    rootDir: params.rootDir,
    ...(params.rootRealPath !== undefined ? { rootRealPath: params.rootRealPath } : {}),
    manifestRelativePath,
    rejectHardlinks,
    allowMissing: params.bundleFormat === "claude",
    strictJson: params.bundleFormat === "agent",
  });
  if (!loaded.ok) {
    return loaded;
  }

  const raw = loaded.raw;
  const interfaceRecord = isRecord(raw.interface) ? raw.interface : undefined;
  const name = normalizeOptionalString(raw.name);
  const description =
    normalizeOptionalString(raw.description) ??
    normalizeOptionalString(raw.shortDescription) ??
    normalizeOptionalString(interfaceRecord?.shortDescription);
  const version = normalizeOptionalString(raw.version);
  const manifest: BundlePluginManifest = {
    id: slugifyPluginId(name, params.rootDir),
    name,
    description,
    version,
    skills: [],
    settingsFiles: [],
    hooks: [],
    bundleFormat: params.bundleFormat,
    activation: undefined,
    capabilities: [],
  };

  if (params.bundleFormat === "agent") {
    if (raw.$schema !== AGENT_BUNDLE_MANIFEST_SCHEMA) {
      return {
        ok: false,
        error: `root plugin.json is not an Agent Plugins manifest; expected $schema ${AGENT_BUNDLE_MANIFEST_SCHEMA}`,
        manifestPath: loaded.manifestPath,
      };
    }
    if (!name) {
      return {
        ok: false,
        error: "agent plugin manifest name must be a non-empty string",
        manifestPath: loaded.manifestPath,
      };
    }
    manifest.skills = pluginCacheStatSync(path.join(params.rootDir, "skills"))?.isDirectory()
      ? ["skills"]
      : [];
    manifest.activation = resolveAgentActivation(raw, loaded.manifestPath);
    manifest.capabilities = [
      ...(manifest.skills.length > 0 ? ["skills"] : []),
      ...(pluginCacheExistsSync(path.join(params.rootDir, "mcp.json")) ? ["mcpServers"] : []),
    ];
  } else {
    manifest.activation = normalizeManifestActivation(raw.activation);
    if (params.bundleFormat === "codex") {
      manifest.skills = resolveCodexComponentDirs(raw, params.rootDir, "skills");
      manifest.hooks = resolveCodexComponentDirs(raw, params.rootDir, "hooks");
      manifest.capabilities = [
        ...(manifest.skills.length > 0 ? ["skills"] : []),
        ...(manifest.hooks.length > 0 ? ["hooks"] : []),
      ];
      for (const [capability, defaultPath] of [
        ["mcpServers", ".mcp.json"],
        ["apps", ".app.json"],
      ] as const) {
        if (
          hasInlineCapabilityValue(raw[capability]) ||
          pluginCacheExistsSync(path.join(params.rootDir, defaultPath))
        ) {
          manifest.capabilities.push(capability);
        }
      }
    } else if (params.bundleFormat === "cursor") {
      Object.assign(manifest, resolveCursorComponents(raw, params.rootDir));
      const rootMcpPath = path.resolve(params.rootDir, "mcp.json");
      if (
        pluginCacheExistsSync(rootMcpPath) &&
        !resolveBundleComponentPaths(raw.mcpServers, params.rootDir, [".mcp.json"]).some(
          (entry) => path.resolve(params.rootDir, entry) === rootMcpPath,
        )
      ) {
        manifest.hasImplicitRootMcp = true;
      }
    } else {
      Object.assign(manifest, resolveClaudeComponents(raw, params.rootDir));
    }
  }
  const extensions = isRecord(raw.extensions) ? raw.extensions : undefined;
  const openai = isRecord(extensions?.["com.openai"]) ? extensions["com.openai"] : undefined;
  const presentation =
    params.bundleFormat === "agent"
      ? isRecord(openai?.interface)
        ? openai.interface
        : undefined
      : params.bundleFormat === "codex"
        ? interfaceRecord
        : undefined;
  const defaultPrompt = presentation?.defaultPrompt;
  const prompts = validatePluginRecommendedPrompts(
    typeof defaultPrompt === "string" ? [defaultPrompt] : defaultPrompt,
  );
  if (prompts.ok && prompts.recommendedPrompts !== undefined) {
    manifest.recommendedPrompts = prompts.recommendedPrompts;
  } else if (!prompts.ok) {
    log.warn(
      `ignoring invalid bundle interface.defaultPrompt in ${loaded.manifestPath}: ${prompts.error}`,
    );
  }
  const onboardingSkill = normalizeOptionalString(openai?.onboardingSkill);
  if (onboardingSkill) {
    const relative = path.normalize(onboardingSkill);
    const packaged =
      !path.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      path.basename(relative) === "SKILL.md" &&
      manifest.skills.some((root) => {
        const fromRoot = path.relative(
          path.resolve(params.rootDir, root),
          path.resolve(params.rootDir, relative),
        );
        return (
          fromRoot !== ".." && !fromRoot.startsWith(`..${path.sep}`) && !path.isAbsolute(fromRoot)
        );
      });
    if (packaged) {
      manifest.onboardingSkill = relative;
    }
  }
  return { ok: true, manifest, manifestPath: loaded.manifestPath };
}

function resolveClaudeComponents(
  raw: Record<string, unknown>,
  rootDir: string,
): Pick<BundlePluginManifest, "skills" | "settingsFiles" | "hooks" | "capabilities"> {
  const skillRoots = resolveBundleComponentPaths(raw.skills, rootDir, ["skills"]);
  const commands = resolveBundleCommandPaths(raw.commands, rootDir, "claude");
  const agents = resolveBundleComponentPaths(raw.agents, rootDir, ["agents"]);
  const outputStyles = resolveBundleComponentPaths(raw.outputStyles, rootDir, ["output-styles"]);
  const skills = mergeBundlePathLists(skillRoots, commands, agents, outputStyles);
  const settingsFiles = pluginCacheExistsSync(path.join(rootDir, "settings.json"))
    ? ["settings.json"]
    : [];
  const hooks = resolveBundleComponentPaths(raw.hooks, rootDir, ["hooks/hooks.json"]);
  const capabilities = [
    ...(skills.length > 0 ? ["skills"] : []),
    ...(commands.length > 0 || resolveBundleNamedCommands(raw.commands).length > 0
      ? ["commands"]
      : []),
    ...(agents.length > 0 ? ["agents"] : []),
    ...(hasInlineCapabilityValue(raw.hooks) || hooks.length > 0 ? ["hooks"] : []),
    ...(hasInlineCapabilityValue(raw.mcpServers) ||
    resolveBundleComponentPaths(raw.mcpServers, rootDir, [".mcp.json"]).length > 0
      ? ["mcpServers"]
      : []),
    ...(hasInlineCapabilityValue(raw.lspServers) ||
    resolveBundleComponentPaths(raw.lspServers, rootDir, [".lsp.json"]).length > 0
      ? ["lspServers"]
      : []),
    ...(hasInlineCapabilityValue(raw.outputStyles) || outputStyles.length > 0
      ? ["outputStyles"]
      : []),
    ...(settingsFiles.length > 0 ? ["settings"] : []),
  ];
  return { skills, settingsFiles, hooks, capabilities };
}

export function detectBundleManifestFormat(rootDir: string): PluginBundleFormat | null {
  if (pluginCacheExistsSync(path.join(rootDir, CODEX_BUNDLE_MANIFEST_RELATIVE_PATH))) {
    return "codex";
  }
  if (pluginCacheExistsSync(path.join(rootDir, CURSOR_BUNDLE_MANIFEST_RELATIVE_PATH))) {
    return "cursor";
  }
  if (pluginCacheExistsSync(path.join(rootDir, CLAUDE_BUNDLE_MANIFEST_RELATIVE_PATH))) {
    return "claude";
  }
  if (pluginCacheExistsSync(path.join(rootDir, PLUGIN_MANIFEST_FILENAME))) {
    return null;
  }
  if (pluginCacheExistsSync(path.join(rootDir, AGENT_BUNDLE_MANIFEST_RELATIVE_PATH))) {
    const agentManifest = loadBundleManifestFile({
      rootDir,
      manifestRelativePath: AGENT_BUNDLE_MANIFEST_RELATIVE_PATH,
      rejectHardlinks: false,
      strictJson: true,
    });
    if (agentManifest.ok && agentManifest.raw.$schema === AGENT_BUNDLE_MANIFEST_SCHEMA) {
      return "agent";
    }
  }
  if (
    DEFAULT_PLUGIN_ENTRY_CANDIDATES.some((candidate) =>
      pluginCacheExistsSync(path.join(rootDir, candidate)),
    )
  ) {
    return null;
  }
  const manifestlessClaudeMarkers = [
    path.join(rootDir, "skills"),
    path.join(rootDir, "commands"),
    path.join(rootDir, "agents"),
    path.join(rootDir, "hooks", "hooks.json"),
    path.join(rootDir, ".mcp.json"),
    path.join(rootDir, ".lsp.json"),
    path.join(rootDir, "settings.json"),
  ];
  if (manifestlessClaudeMarkers.some((candidate) => pluginCacheExistsSync(candidate))) {
    return "claude";
  }
  return null;
}
