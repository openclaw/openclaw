import { isDeepStrictEqual } from "node:util";
import {
  createMigrationItem,
  summarizeMigrationItems,
  createMigrationConfigPatchItem,
  createMigrationManualItem,
  hasMigrationConfigPatchConflict,
  isSafeMigrationConfigPath,
} from "openclaw/plugin-sdk/migration";
import {
  canonicalizeConfiguredMcpServer,
  resolvePlannedMigrationTargets,
} from "openclaw/plugin-sdk/migration-runtime";
import type {
  MigrationItem,
  MigrationPlan,
  MigrationProviderContext,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  asNonArrayRecord,
  isRecord,
  readNonBlankString,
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
  value: McpServer;
  unsupported: McpServer;
};

const mcpFields = new Set([
  "command",
  "args",
  "env",
  "cwd",
  "workingDirectory",
  "url",
  "type",
  "transport",
  "headers",
  "connectionTimeoutMs",
]);

function withMcpDefaults(server: McpServer): McpServer {
  if (typeof server.command === "string" && server.url === undefined) {
    return { transport: "stdio", args: [], env: {}, ...server };
  }
  return typeof server.url === "string" ? { transport: "sse", headers: {}, ...server } : server;
}

function comparableMcpSettings({ value, unsupported }: McpDefinition) {
  return { settings: withMcpDefaults(value), unsupported };
}

async function collectMcpSources(source: ClaudeSource, additionalSources: Set<string>) {
  const sources = new Map<string, McpDefinition[]>();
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
      const fields = Object.entries(settings);
      const entry = {
        sourceId,
        sourceLabel,
        sourcePath,
        value: canonicalizeConfiguredMcpServer(
          Object.fromEntries(fields.filter(([key]) => mcpFields.has(key))),
        ),
        unsupported: Object.fromEntries(fields.filter(([key]) => !mcpFields.has(key))),
      };
      const group = sources.get(name);
      if (group) {
        group.push(entry);
      } else {
        sources.set(name, [entry]);
      }
    }
  };
  const projectMcp = await readJsonObject(source.projectMcpPath, additionalSources);
  add(
    "project-mcp",
    "project .mcp.json",
    source.projectMcpPath,
    projectMcp.mcpServers ?? projectMcp,
  );

  const claudeJson = await readJsonObject(source.userClaudeJsonPath, additionalSources);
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

  const desktopConfig = await readJsonObject(source.desktopConfigPath, additionalSources);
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
      `Claude state was not found at ${source.root}. If it lives elsewhere, pass its path with --from (openclaw migrate) or --import-source (openclaw onboard).`,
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
    for (const [name, definitions] of await collectMcpSources(source, additionalSources)) {
      const [first, ...others] = definitions.filter(({ value }) => Object.keys(value).length > 0);
      const omitted = new Set(definitions.flatMap(({ unsupported }) => Object.keys(unsupported)));
      if (omitted.size) {
        const labels = ["timeout", "alwaysLoad", "oauth", "headersHelper"].filter((key) =>
          omitted.has(key),
        );
        if (labels.length < omitted.size) {
          labels.push("other unsupported fields");
        }
        sourceWarnings.push(
          `Review "${name}" in Claude. OpenClaw skips ${labels.join(", ")} for this MCP server.`,
        );
      }
      if (!first) {
        continue;
      }
      additionalSources.delete(first.sourcePath);
      const path = ["mcp", "servers"];
      const supported = isSafeMigrationConfigPath([...path, name]);
      const settings = comparableMcpSettings(first);
      const saved =
        supported && ctx.overwrite && others.length === 0
          ? ctx.config.mcp?.servers?.[name]
          : undefined;
      let reason: string | undefined;
      let recommendation: string | undefined;
      if (!supported) {
        reason = `OpenClaw migration cannot import an MCP server named "${name}". Rename it in Claude and retry.`;
      } else if (
        others.some((other) => !isDeepStrictEqual(comparableMcpSettings(other), settings))
      ) {
        const recovery = "Add the one you want with openclaw mcp set.";
        recommendation = `The settings for "${name}" differ. ${recovery}`;
        reason = `Claude MCP server "${name}" was not imported because its settings differ between ${[first, ...others].map(({ sourceLabel }) => sourceLabel).join(" and ")}. ${recovery}`;
      } else if (
        (readNonBlankString(saved?.url) && readNonBlankString(first.value.command)) ||
        (readNonBlankString(saved?.command) && readNonBlankString(first.value.url))
      ) {
        reason = `Importing "${name}" would combine a local command and a remote URL. Use openclaw mcp set to replace the saved server.`;
      }
      if (reason) {
        items.push(
          createMigrationManualItem({
            id: `manual:mcp-server:${sanitizeName(name)}`,
            source: first.sourcePath,
            message: reason,
            recommendation: recommendation ?? reason,
          }),
        );
        continue;
      }
      const patch = { [name]: first.value };
      const exists = hasMigrationConfigPatchConflict(ctx.config, path, patch);
      const matchedMultipleSources = others.length > 0;
      let message = `Import Claude MCP server "${name}" from ${first.sourceLabel}.`;
      if (ctx.overwrite && exists) {
        message = matchedMultipleSources
          ? `Replace saved MCP server "${name}" in full. This removes settings missing from Claude, including saved OAuth settings.`
          : `Merge Claude settings into saved MCP server "${name}". Keep other settings.`;
      }
      items.push(
        createMigrationConfigPatchItem({
          id: `config:mcp-server:${sanitizeName(first.sourceId)}:${sanitizeName(name)}`,
          source: first.sourcePath,
          target: `mcp.servers.${name}`,
          path,
          value: patch,
          message,
          conflict: !ctx.overwrite && exists,
          details: {
            sourceLabel: first.sourceLabel,
            redactValue: true,
            ...(matchedMultipleSources ? { matchedMultipleSources } : {}),
          },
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
