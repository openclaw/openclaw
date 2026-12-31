import { isDeepStrictEqual } from "node:util";
import {
  createMigrationItem,
  summarizeMigrationItems,
  createMigrationConfigPatchItem,
  createMigrationManualItem,
  hasMigrationConfigPatchConflict,
} from "openclaw/plugin-sdk/migration";
import { resolvePlannedMigrationTargets } from "openclaw/plugin-sdk/migration-runtime";
import type {
  MigrationItem,
  MigrationPlan,
  MigrationProviderContext,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  asNonArrayRecord,
  isRecord,
  normalizeLowercaseStringOrEmpty,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { readJsonObject, sanitizeName } from "./helpers.js";
import { buildMemoryItems } from "./memory.js";
import { buildSkillItems } from "./skills.js";
import { discoverClaudeSource, hasClaudeSource, type ClaudeSource } from "./source.js";

type McpServer = Record<string, unknown>;

type McpDefinition = {
  sourceId: string;
  sourceLabel: string;
  sourcePath: string;
  settings: McpServer;
};

function normalizeMcpAliases(server: McpServer): McpServer {
  const next = { ...server };
  if (typeof next.workingDirectory === "string") {
    next.cwd ??= next.workingDirectory;
    delete next.workingDirectory;
  }
  const type = normalizeLowercaseStringOrEmpty(next.type);
  if (type === "http" || type === "sse" || type === "streamable-http") {
    next.transport ??= type === "http" ? "streamable-http" : type;
    delete next.type;
  } else if (type === "stdio") {
    delete next.type;
  }
  return next;
}

function withMcpDefaults(server: McpServer): McpServer {
  if (typeof server.command === "string" && server.url === undefined) {
    return { transport: "stdio", args: [], env: {}, ...server };
  }
  return typeof server.url === "string" ? { headers: {}, ...server } : server;
}

function mapMcpServer(server: McpServer): McpServer {
  const next: McpServer = {};
  for (const key of [
    "command",
    "args",
    "env",
    "cwd",
    "url",
    "type",
    "transport",
    "headers",
    "connectionTimeoutMs",
  ]) {
    if (server[key] !== undefined) {
      next[key] = server[key];
    }
  }
  return next;
}

async function collectMcpSources(source: ClaudeSource) {
  const sources = new Map<string, [McpDefinition, ...McpDefinition[]]>();
  const add = (
    sourceId: string,
    sourceLabel: string,
    sourcePath: string | undefined,
    raw: unknown,
  ) => {
    if (!sourcePath || !isRecord(raw)) {
      return;
    }
    for (const [name, settings] of Object.entries(raw)) {
      if (!name.trim() || !isRecord(settings)) {
        continue;
      }
      const entry = { sourceId, sourceLabel, sourcePath, settings: normalizeMcpAliases(settings) };
      const group = sources.get(name);
      if (group) {
        group.push(entry);
      } else {
        sources.set(name, [entry]);
      }
    }
  };
  const projectMcp = await readJsonObject(source.projectMcpPath);
  add(
    "project-mcp",
    "project .mcp.json",
    source.projectMcpPath,
    projectMcp.mcpServers ?? projectMcp,
  );

  const claudeJson = await readJsonObject(source.userClaudeJsonPath);
  add(
    "user-claude-json",
    `user ${source.userClaudeJsonPath}`,
    source.userClaudeJsonPath,
    claudeJson.mcpServers,
  );

  if (source.projectDir) {
    const projectRecord = asNonArrayRecord(
      asNonArrayRecord(claudeJson.projects)[source.projectDir],
    );
    add(
      "user-claude-json-project",
      "project entry in ~/.claude.json",
      source.userClaudeJsonPath,
      projectRecord.mcpServers,
    );
  }

  const desktopConfig = await readJsonObject(source.desktopConfigPath);
  add("desktop", "Claude Desktop config", source.desktopConfigPath, desktopConfig.mcpServers);
  return sources;
}

function addArchiveItem(
  items: MigrationItem[],
  params: { id: string; source?: string; relativePath: string; message?: string },
): void {
  if (!params.source) {
    return;
  }
  items.push(
    createMigrationItem({
      id: params.id,
      kind: "archive",
      action: "archive",
      source: params.source,
      message:
        params.message ??
        "Archived in the migration report for manual review; not imported into live config.",
      details: { archiveRelativePath: params.relativePath },
    }),
  );
}

export async function buildClaudePlan(ctx: MigrationProviderContext): Promise<MigrationPlan> {
  const source = await discoverClaudeSource(ctx.source);
  if (!hasClaudeSource(source)) {
    throw new Error(
      `Claude state was not found at ${source.root}. Pass --from <path> if it lives elsewhere.`,
    );
  }
  const targets = resolvePlannedMigrationTargets(ctx);
  const items: MigrationItem[] = [];
  const sourceWarnings: string[] = [];
  const additionalSources = new Set<string>();
  const memoryOnly =
    ctx.itemKinds !== undefined &&
    ctx.itemKinds.length > 0 &&
    ctx.itemKinds.every((kind) => kind === "memory");
  items.push(
    ...(await buildMemoryItems({
      source,
      targets,
      overwrite: ctx.overwrite,
      includeInstructions: !memoryOnly,
    })),
  );
  if (!memoryOnly) {
    for (const [name, [first, ...others]] of await collectMcpSources(source)) {
      for (const other of others) {
        additionalSources.add(other.sourcePath);
      }
      const settings = withMcpDefaults(first.settings);
      if (others.some((other) => !isDeepStrictEqual(withMcpDefaults(other.settings), settings))) {
        items.push(
          createMigrationManualItem({
            id: `manual:mcp-server:${sanitizeName(name)}`,
            source: first.sourcePath,
            message: `Claude MCP server "${name}" was not imported because its settings differ between ${[first, ...others].map(({ sourceLabel }) => sourceLabel).join(" and ")}.`,
            recommendation: `The settings for "${name}" differ. Add the one you want with openclaw mcp set.`,
          }),
        );
        continue;
      }
      const value = mapMcpServer(first.settings);
      const omitted = Object.keys(first.settings).filter((key) => !Object.hasOwn(value, key));
      if (omitted.length) {
        const labels = ["timeout", "alwaysLoad", "oauth", "headersHelper"].filter((key) =>
          omitted.includes(key),
        );
        if (labels.length < omitted.length) {
          labels.push("other unsupported fields");
        }
        sourceWarnings.push(
          `Review "${name}" in Claude. OpenClaw skips ${labels.join(", ")} for this MCP server.`,
        );
      }
      if (Object.keys(value).length === 0) {
        continue;
      }
      const patch = { [name]: value };
      const path = ["mcp", "servers"];
      items.push(
        createMigrationConfigPatchItem({
          id: `config:mcp-server:${sanitizeName(first.sourceId)}:${sanitizeName(name)}`,
          source: first.sourcePath,
          target: `mcp.servers.${name}`,
          path,
          value: patch,
          message: `Import Claude MCP server "${name}" from ${first.sourceLabel}.`,
          conflict: !ctx.overwrite && hasMigrationConfigPatchConflict(ctx.config, path, patch),
          details: { sourceLabel: first.sourceLabel, redactValue: true },
        }),
      );
    }

    for (const settingsPath of [
      source.userSettingsPath,
      source.userLocalSettingsPath,
      source.projectSettingsPath,
      source.projectLocalSettingsPath,
    ]) {
      const settings = await readJsonObject(settingsPath);
      for (const [key, message, recommendation] of [
        [
          "hooks",
          "Claude hooks were found but are not enabled automatically.",
          "Review hook commands before recreating equivalent OpenClaw automation.",
        ],
        [
          "permissions",
          "Claude permission settings were found but are not translated automatically.",
          "Review deny and allow rules manually. Do not import broad allow rules without a policy review.",
        ],
        [
          "env",
          "Claude environment defaults were found but are not copied automatically.",
          "Move non-secret values manually and store credentials through OpenClaw credential flows.",
        ],
      ] as const) {
        if (settingsPath && settings[key] !== undefined) {
          items.push(
            createMigrationManualItem({
              id: `manual:${key}:${sanitizeName(settingsPath)}`,
              source: settingsPath,
              message,
              recommendation,
            }),
          );
        }
      }
    }

    items.push(
      ...(await buildSkillItems({
        source,
        targets,
        overwrite: ctx.overwrite,
        warnings: sourceWarnings,
      })),
    );
    for (const archivePath of source.archivePaths) {
      addArchiveItem(items, {
        id: archivePath.id,
        source: archivePath.path,
        relativePath: archivePath.relativePath,
      });
    }
    addArchiveItem(items, {
      id: "archive:CLAUDE.local.md",
      source: source.projectLocalMemoryPath,
      relativePath: "CLAUDE.local.md",
      message:
        "Claude local project memory is personal machine-local state. It is archived for manual review.",
    });
    addArchiveItem(items, {
      id: "archive:.claude/rules",
      source: source.projectRulesDir,
      relativePath: ".claude/rules",
    });
    addArchiveItem(items, {
      id: "archive:user-agents",
      source: source.userAgentsDir,
      relativePath: "agents/user",
    });
    addArchiveItem(items, {
      id: "archive:project-agents",
      source: source.projectAgentsDir,
      relativePath: "agents/project",
    });
  }

  const warnings = [
    ...sourceWarnings,
    ...(items.some((item) => item.status === "conflict")
      ? [
          "Conflicts were found. Re-run with --overwrite to replace conflicting targets after item-level backups.",
        ]
      : []),
    ...(items.some((item) => item.kind === "archive")
      ? [
          "Some Claude files are archive-only. They will be copied into the migration report for manual review, not loaded into OpenClaw.",
        ]
      : []),
    ...(items.some((item) => item.kind === "manual")
      ? ["Some Claude settings require manual review before they can be activated safely."]
      : []),
  ];
  return {
    providerId: "claude",
    source: source.root,
    target: targets.workspaceDir,
    ...(additionalSources.size ? { additionalSources: [...additionalSources] } : {}),
    summary: summarizeMigrationItems(items),
    items,
    warnings,
    nextSteps: memoryOnly ? [] : ["Run openclaw doctor after applying the migration."],
    metadata: { agentDir: targets.agentDir },
  };
}
