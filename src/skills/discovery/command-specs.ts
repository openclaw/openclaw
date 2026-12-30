import fs from "node:fs";
import path from "node:path";
import { readRegularFileSync } from "@openclaw/fs-safe/advanced";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import {
  parseFrontmatterBlock,
  stripFrontmatterBlock,
} from "../../../packages/markdown-core/src/frontmatter.js";
import { canonicalizePath } from "../../agents/utils/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createDedupeCache } from "../../infra/dedupe.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { walkDirectorySync } from "../../infra/fs-safe.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { readBundleCommandPaths, readBundleNamedCommands } from "../../plugins/bundle-manifest.js";
import {
  hasExplicitPluginConfig,
  normalizePluginsConfig,
  resolveEffectivePluginActivationState,
} from "../../plugins/config-state.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import { loadPluginManifestRegistryForPluginRegistry } from "../../plugins/plugin-registry-contributions.js";
import { isPathInsideWithRealpath } from "../../security/scan-paths.js";
import { parseFrontmatterBool } from "../../shared/frontmatter.js";
import { isSkillEntrySelected } from "../loading/config.js";
import { resolveSkillTelemetrySource } from "../loading/source.js";
import { filterSkillEntries } from "../loading/workspace-skill-filter.js";
import {
  loadVisibleSkills,
  prepareWorkspaceSkillSelection,
} from "../loading/workspace-skill-loader.js";
import { resolveSkillFileHost } from "../skill-file-host.js";
import type {
  SkillEligibilityContext,
  SkillCommandSpec,
  SkillEntry,
  SkillSnapshot,
} from "../types.js";
import { resolveEffectiveAgentSkillFilter } from "./agent-filter.js";
import { resolveSkillCommandInvocation } from "./chat-command-invocation.js";
import { sanitizeSkillCommandName, SKILL_COMMAND_MAX_LENGTH } from "./command-name.js";
import { normalizeSkillFilter } from "./filter.js";
import {
  isNamedBundleCommand,
  recordNamedBundleCommand,
  recordRecoveredSkillCommand,
  recordSkillCommandFileHost,
} from "./skill-command-provenance.js";
import { isSkillPromptVisible, isSkillUserInvocable } from "./skill-index.js";

const skillsLogger = createSubsystemLogger("skills");
const skillCommandDebugOnce = createDedupeCache({ ttlMs: 0, maxSize: 1024 });
const BUNDLE_COMMAND_MAX_BYTES = 1 * 1024 * 1024;
const SKILL_COMMAND_DEDUPLICATION_LIMIT = 1000;
const bundleCommandsLogger = createSubsystemLogger("plugins/bundle-commands");

function listMarkdownFilesRecursive(rootDir: string): string[] {
  return walkDirectorySync(rootDir, {
    symlinks: "skip",
    descend: ({ name }) => !name.startsWith("."),
    include: ({ kind, name }) =>
      kind === "file" &&
      !name.startsWith(".") &&
      Boolean(normalizeOptionalLowercaseString(name)?.endsWith(".md")),
  })
    .entries.map((entry) => entry.path)
    .toSorted((a, b) => a.localeCompare(b));
}

function toDefaultCommandName(rootDir: string, filePath: string): string {
  const relativePath = path.relative(rootDir, filePath);
  const withoutExt = relativePath.replace(/\.[^.]+$/u, "");
  return withoutExt.split(path.sep).join(":");
}

function toDefaultDescription(promptTemplate: string): string {
  const lineEnd = promptTemplate.indexOf("\n");
  return (lineEnd < 0 ? promptTemplate : promptTemplate.slice(0, lineEnd)).trimEnd();
}

function logSkillCommandOnce(
  messageKey: string,
  message: string,
  meta?: Record<string, unknown>,
  level: "debug" | "trace" = "debug",
) {
  if (skillCommandDebugOnce.check(messageKey)) {
    return;
  }
  skillsLogger[level](message, meta);
}

function formatSkillCommandCandidate(base: string, index: number): string {
  const suffix = index < SKILL_COMMAND_DEDUPLICATION_LIMIT ? `_${index}` : "_x";
  return `${base.slice(0, SKILL_COMMAND_MAX_LENGTH - suffix.length)}${suffix}`;
}

function resolveUniqueSkillCommandName(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    return base;
  }
  for (let index = 2; index < SKILL_COMMAND_DEDUPLICATION_LIMIT; index += 1) {
    const candidate = formatSkillCommandCandidate(base, index);
    if (!used.has(candidate)) {
      return candidate;
    }
  }
  return formatSkillCommandCandidate(base, SKILL_COMMAND_DEDUPLICATION_LIMIT);
}

function canRecoverNamedBundleCommand(rawName: string, name: string): boolean {
  if (name === rawName) {
    return true;
  }
  const suffix = name.slice(name.lastIndexOf("_") + 1);
  const index = suffix === "x" ? SKILL_COMMAND_DEDUPLICATION_LIMIT : Number(suffix);
  return (
    Number.isInteger(index) &&
    index >= 2 &&
    index <= SKILL_COMMAND_DEDUPLICATION_LIMIT &&
    formatSkillCommandCandidate(sanitizeSkillCommandName(rawName), index) === name
  );
}

type WorkspaceSkillCommandOptions = {
  bundledSkillName?: string;
  config?: OpenClawConfig;
  managedSkillsDir?: string;
  bundledSkillsDir?: string;
  entries?: SkillEntry[];
  librarySelections?: SkillSnapshot["librarySelections"];
  agentId?: string;
  skillFilter?: string[];
  skillOverrides?: SkillSnapshot["skillOverrides"];
  includeAllowlistHidden?: boolean;
  eligibility?: SkillEligibilityContext;
  pluginMetadataSnapshot?: PluginMetadataSnapshot;
  reservedNames?: Set<string>;
  libraryOnly?: boolean;
  gatewayOnly?: boolean;
  executionWorkspaceDir?: string;
  executionWorkspaceFileHost?: "gateway";
};

function resolveCommandSkillLoadOptions(opts?: WorkspaceSkillCommandOptions) {
  return {
    bundledSkillName: opts?.bundledSkillName,
    config: opts?.config,
    managedSkillsDir: opts?.managedSkillsDir,
    bundledSkillsDir: opts?.bundledSkillsDir,
    librarySelections: opts?.librarySelections,
    agentId: opts?.agentId,
    agentSkillFilter: opts?.includeAllowlistHidden ? ("ignore" as const) : ("apply" as const),
    skillFilter: opts?.includeAllowlistHidden
      ? undefined
      : (normalizeSkillFilter(opts?.skillFilter) ??
        resolveEffectiveAgentSkillFilter(opts?.config, opts?.agentId)),
    eligibility: opts?.eligibility,
    pluginMetadataSnapshot: opts?.pluginMetadataSnapshot,
    libraryOnly: opts?.libraryOnly,
    gatewayOnly: opts?.gatewayOnly,
    executionWorkspaceDir: opts?.executionWorkspaceDir,
    executionWorkspaceFileHost: opts?.executionWorkspaceFileHost,
  };
}

export function buildWorkspaceSkillCommandSpecs(
  workspaceDir: string,
  opts?: WorkspaceSkillCommandOptions,
): SkillCommandSpec[] {
  const loadOptions = resolveCommandSkillLoadOptions(opts);
  const eligible = opts?.entries
    ? filterSkillEntries(opts.entries, loadOptions)
    : loadVisibleSkills(workspaceDir, loadOptions);
  const bundleInputs = prepareWorkspaceBundleCommands(workspaceDir, loadOptions.skillFilter, opts);
  const { specs, missingNamedCommands } = assembleWorkspaceSkillCommandSpecs(
    workspaceDir,
    eligible,
    loadOptions.skillFilter,
    bundleInputs,
    opts,
  );
  if (!missingNamedCommands) {
    return specs;
  }
  const unrestrictedOptions = resolveCommandSkillLoadOptions({
    ...opts,
    includeAllowlistHidden: true,
  });
  const unrestricted = opts?.entries
    ? filterSkillEntries(opts.entries, unrestrictedOptions)
    : loadVisibleSkills(workspaceDir, unrestrictedOptions);
  return recoverNamedCommands(
    specs,
    assembleWorkspaceSkillCommandSpecs(workspaceDir, unrestricted, undefined, bundleInputs, opts)
      .specs,
    missingNamedCommands,
  );
}

export async function prepareWorkspaceSkillCommandSpecs(
  workspaceDir: string,
  opts: Omit<WorkspaceSkillCommandOptions, "entries" | "eligibility"> & {
    eligibility: SkillEligibilityContext;
  },
  assertCurrent?: () => void,
): Promise<SkillCommandSpec[]> {
  const loadOptions = resolveCommandSkillLoadOptions(opts);
  const selection = await prepareWorkspaceSkillSelection(
    workspaceDir,
    loadOptions,
    "runtime",
    assertCurrent,
  );
  assertCurrent?.();
  const bundleInputs = prepareWorkspaceBundleCommands(workspaceDir, loadOptions.skillFilter, opts);
  const { specs, missingNamedCommands } = assembleWorkspaceSkillCommandSpecs(
    workspaceDir,
    selection.entries,
    loadOptions.skillFilter,
    bundleInputs,
    opts,
  );
  if (!missingNamedCommands) {
    return specs;
  }
  return recoverNamedCommands(
    specs,
    assembleWorkspaceSkillCommandSpecs(
      workspaceDir,
      await selection.prepareUnfiltered(),
      undefined,
      bundleInputs,
      opts,
    ).specs,
    missingNamedCommands,
  );
}

type WorkspaceSkillCommandAssembly = {
  specs: SkillCommandSpec[];
  missingNamedCommands?: ReadonlySet<string>;
};

function recoverNamedCommands(
  specs: SkillCommandSpec[],
  unrestricted: SkillCommandSpec[],
  missing: ReadonlySet<string>,
): SkillCommandSpec[] {
  return specs.concat(
    unrestricted
      .filter(
        (command) =>
          isNamedBundleCommand(command) &&
          missing.has(command.skillName) &&
          !resolveSkillCommandInvocation({
            commandBodyNormalized: `/skill ${command.name}`,
            skillCommands: specs,
          }),
      )
      .map(recordRecoveredSkillCommand),
  );
}

type BundleCommandInput = {
  kind: "directory" | "named";
  name: string;
  description: string;
  descriptionOverride?: string;
  promptTemplate: string;
  bundleFormat: "claude" | "cursor";
  sourceFilePath: string;
};

type PreparedBundleCommands = {
  inputs: readonly BundleCommandInput[];
  canonicalPaths: ReadonlyMap<string, string>;
};

function readBundleCommandSource(filePath: string) {
  let raw: string;
  try {
    raw = readRegularFileSync({
      filePath,
      maxBytes: BUNDLE_COMMAND_MAX_BYTES,
    }).buffer.toString("utf-8");
  } catch (error) {
    bundleCommandsLogger.warn(
      `skipping unreadable bundle command file ${filePath}: ${formatErrorMessage(error)}`,
    );
    return undefined;
  }
  const frontmatter = parseFrontmatterBlock(raw);
  if (!parseFrontmatterBool(frontmatter["user-invocable"], true)) {
    return undefined;
  }
  const promptTemplate = stripFrontmatterBlock(raw);
  if (!promptTemplate) {
    return undefined;
  }
  return {
    name: normalizeOptionalString(frontmatter.name),
    promptTemplate,
    description:
      normalizeOptionalString(frontmatter.description) || toDefaultDescription(promptTemplate),
  };
}

function prepareWorkspaceBundleCommands(
  workspaceDir: string,
  skillFilter: readonly string[] | undefined,
  opts?: WorkspaceSkillCommandOptions,
): PreparedBundleCommands {
  const inputs: BundleCommandInput[] = [];
  const canonicalPaths = new Map<string, string>();
  const prepared = { inputs, canonicalPaths };
  if (
    opts?.libraryOnly ||
    skillFilter?.length === 0 ||
    !hasExplicitPluginConfig(opts?.config?.plugins)
  ) {
    return prepared;
  }
  const registry = loadPluginManifestRegistryForPluginRegistry({
    workspaceDir,
    config: opts?.config,
    includeDisabled: true,
  });
  const normalizedPlugins = normalizePluginsConfig(opts?.config?.plugins);
  const namedCommands: Array<{
    command: ReturnType<typeof readBundleNamedCommands>[number];
    rootDir: string;
    bundleFormat: "claude" | "cursor";
  }> = [];
  for (const record of registry.plugins) {
    if (
      record.format !== "bundle" ||
      (record.bundleFormat !== "claude" && record.bundleFormat !== "cursor") ||
      !(record.bundleCapabilities ?? []).includes("commands")
    ) {
      continue;
    }
    const activationState = resolveEffectivePluginActivationState({
      id: record.id,
      origin: record.origin,
      channelIds: record.channels,
      config: normalizedPlugins,
      rootConfig: opts?.config,
    });
    if (!activationState.activated) {
      continue;
    }
    for (const relativeRoot of readBundleCommandPaths(record.rootDir, record.bundleFormat)) {
      const commandRoot = path.resolve(record.rootDir, relativeRoot);
      if (!fs.existsSync(commandRoot)) {
        continue;
      }
      if (!isPathInsideWithRealpath(record.rootDir, commandRoot, { requireRealpath: true })) {
        continue;
      }
      for (const filePath of listMarkdownFilesRecursive(commandRoot)) {
        const parsed = readBundleCommandSource(filePath);
        if (!parsed) {
          continue;
        }
        const name = parsed.name || toDefaultCommandName(commandRoot, filePath);
        if (!name) {
          continue;
        }
        inputs.push({
          kind: "directory",
          name,
          description: parsed.description,
          promptTemplate: parsed.promptTemplate,
          bundleFormat: record.bundleFormat,
          sourceFilePath: filePath,
        });
      }
    }
    for (const command of readBundleNamedCommands(record.rootDir, record.bundleFormat)) {
      namedCommands.push({ command, rootDir: record.rootDir, bundleFormat: record.bundleFormat });
    }
  }
  const parsedSources = new Map<string, { promptTemplate: string; description: string }>();
  for (const input of namedCommands.length > 0 ? inputs : []) {
    const sourcePath = canonicalizePath(input.sourceFilePath);
    canonicalPaths.set(input.sourceFilePath, sourcePath);
    parsedSources.set(sourcePath, {
      promptTemplate: input.promptTemplate,
      description: input.description,
    });
  }
  for (const { command, rootDir, bundleFormat } of namedCommands) {
    const filePath = path.resolve(rootDir, command.source);
    if (
      !fs.existsSync(filePath) ||
      !isPathInsideWithRealpath(rootDir, filePath, { requireRealpath: true })
    ) {
      continue;
    }
    const sourcePath = canonicalPaths.get(filePath) ?? canonicalizePath(filePath);
    canonicalPaths.set(filePath, sourcePath);
    let parsed = parsedSources.get(sourcePath);
    if (!parsed) {
      parsed = readBundleCommandSource(filePath);
      if (!parsed) {
        continue;
      }
      parsedSources.set(sourcePath, parsed);
    }
    inputs.push({
      kind: "named",
      name: command.name,
      description: command.description ?? parsed.description,
      descriptionOverride: command.description,
      promptTemplate: parsed.promptTemplate,
      bundleFormat,
      sourceFilePath: filePath,
    });
  }
  return prepared;
}

function assembleWorkspaceSkillCommandSpecs(
  workspaceDir: string,
  eligible: SkillEntry[],
  skillFilter: readonly string[] | undefined,
  bundleInputs: PreparedBundleCommands,
  opts?: WorkspaceSkillCommandOptions,
): WorkspaceSkillCommandAssembly {
  const used = new Set<string>();
  for (const reserved of opts?.reservedNames ?? []) {
    used.add(normalizeLowercaseStringOrEmpty(reserved));
    used.add(sanitizeSkillCommandName(reserved));
  }

  const specs: SkillCommandSpec[] = [];
  let hasNamedMapCommands = false;
  const claimName = (rawName: string, bundle = false) => {
    const prefix = bundle ? "bundle-" : "";
    const label = bundle ? "bundle" : "skill";
    const level = bundle ? "debug" : "trace";
    const base = sanitizeSkillCommandName(rawName);
    if (base !== rawName) {
      logSkillCommandOnce(
        `${prefix}sanitize:${rawName}:${base}`,
        `Sanitized ${label} command name "${rawName}" to "/${base}".`,
        { rawName, sanitized: `/${base}` },
        level,
      );
    }
    const unique = resolveUniqueSkillCommandName(base, used);
    if (unique !== base) {
      logSkillCommandOnce(
        `${prefix}dedupe:${rawName}:${unique}`,
        `De-duplicated ${label} command name for "${rawName}" to "/${unique}".`,
        { rawName, deduped: `/${unique}` },
        level,
      );
    }
    used.add(unique);
    return unique;
  };
  for (const entry of eligible) {
    if (
      !isSkillUserInvocable(entry) ||
      !isSkillEntrySelected(entry, undefined, opts?.skillOverrides)
    ) {
      continue;
    }
    const rawName = entry.skill.name;
    const unique = claimName(rawName);
    const description = entry.skill.description?.trim() || rawName;
    const dispatch = entry.disableCommandDispatch
      ? undefined
      : (() => {
          const readCommandField = (key: string) =>
            entry.frontmatter?.[key] ?? entry.frontmatter?.[key.replaceAll("-", "_")] ?? "";
          const kindRaw = normalizeLowercaseStringOrEmpty(readCommandField("command-dispatch"));
          if (kindRaw !== "tool") {
            return undefined;
          }

          const toolName = readCommandField("command-tool").trim();
          if (!toolName) {
            logSkillCommandOnce(
              `dispatch:missingTool:${rawName}`,
              `Skill command "/${unique}" requested tool dispatch but did not provide command-tool. Ignoring dispatch.`,
              { skillName: rawName, command: unique },
            );
            return undefined;
          }

          const argModeRaw = normalizeOptionalLowercaseString(readCommandField("command-arg-mode"));
          if (argModeRaw && argModeRaw !== "raw") {
            logSkillCommandOnce(
              `dispatch:badArgMode:${rawName}:${argModeRaw}`,
              `Skill command "/${unique}" requested tool dispatch but has unknown command-arg-mode. Falling back to raw.`,
              { skillName: rawName, command: unique, argMode: argModeRaw },
            );
          }

          return { kind: "tool", toolName, argMode: "raw" } as const;
        })();

    const spec: SkillCommandSpec = {
      name: unique,
      displayName: entry.skill.displayName ?? rawName,
      skillFile: canonicalizePath(entry.skill.filePath),
      skillName: rawName,
      description,
      modelVisible: isSkillPromptVisible(entry),
      skillSource: resolveSkillTelemetrySource(entry.skill),
      ...(entry.librarySlug ? { librarySlug: entry.librarySlug } : {}),
      ...(dispatch ? { dispatch } : {}),
    };
    const fileHost = resolveSkillFileHost(entry.skill);
    if (fileHost) {
      recordSkillCommandFileHost(spec, fileHost, workspaceDir);
    }
    specs.push(spec);
  }

  for (const command of bundleInputs.inputs) {
    if (command.kind === "named") {
      hasNamedMapCommands = true;
      const sourcePath = bundleInputs.canonicalPaths.get(command.sourceFilePath);
      const sameName = specs.find(
        (spec) =>
          spec.skillName === command.name &&
          spec.sourceFilePath &&
          sourcePath &&
          bundleInputs.canonicalPaths.get(spec.sourceFilePath) === sourcePath,
      );
      if (sameName) {
        sameName.description = command.descriptionOverride ?? sameName.description;
        continue;
      }
    }
    const name = claimName(command.name, true);
    const skillName =
      command.kind === "named" && name !== sanitizeSkillCommandName(command.name)
        ? name
        : command.name;
    if (skillFilter && !skillFilter.includes(skillName)) {
      continue;
    }
    const spec: SkillCommandSpec = {
      name,
      skillName,
      description: command.description,
      modelVisible: false,
      promptTemplate: command.promptTemplate,
      bundleFormat: command.bundleFormat,
      sourceFilePath: command.sourceFilePath,
    };
    specs.push(command.kind === "named" ? recordNamedBundleCommand(spec) : spec);
  }
  if (!hasNamedMapCommands || !skillFilter?.length) {
    return { specs };
  }
  const missing = new Set(skillFilter);
  for (const spec of specs) {
    missing.delete(spec.name);
    missing.delete(spec.skillName);
  }
  for (const name of missing) {
    if (
      resolveSkillCommandInvocation({
        commandBodyNormalized: `/skill ${name}`,
        skillCommands: specs,
      }) ||
      !bundleInputs.inputs.some(
        (command) => command.kind === "named" && canRecoverNamedBundleCommand(command.name, name),
      )
    ) {
      missing.delete(name);
    }
  }
  return { specs, missingNamedCommands: missing.size > 0 ? missing : undefined };
}
