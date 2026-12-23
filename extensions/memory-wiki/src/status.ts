import fs from "node:fs/promises";
import path from "node:path";
import { createPermitPool, runTasksWithConcurrency } from "openclaw/plugin-sdk/concurrency-runtime";
import { listActiveMemoryPublicArtifacts } from "openclaw/plugin-sdk/memory-host-core";
import { pathExists } from "openclaw/plugin-sdk/security-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OpenClawConfig } from "../api.js";
import { listMemoryWikiPageFiles } from "./bounded-walk.js";
import { filterMemoryWikiBridgeArtifacts, resolveMemoryWikiVaultAgentId } from "./bridge.js";
import type { ResolvedMemoryWikiConfig } from "./config.js";
import { FRONTMATTER_PATTERN } from "./frontmatter-source.js";
import { parseWikiMarkdown } from "./markdown.js";
import { probeObsidianCli } from "./obsidian.js";
import { WIKI_PAGE_GROUPS, type WikiPageKind } from "./wiki-page-kinds.js";

const STATUS_WARNING_FIXES = {
  "vault-missing": "Run `openclaw wiki init` to create the vault layout.",
  "obsidian-cli-missing": "Install the official Obsidian CLI or disable `obsidian.useOfficialCli`.",
  "bridge-disabled":
    "Enable `plugins.entries.memory-wiki.config.bridge.enabled` or switch vaultMode away from `bridge`.",
  "bridge-artifacts-missing":
    "Use a memory plugin that exports public artifacts, create/import memory artifacts first, or switch the wiki back to isolated mode.",
  "unsafe-local-disabled":
    "Enable `unsafeLocal.allowPrivateMemoryCoreAccess` or switch vaultMode away from `unsafe-local`.",
  "unsafe-local-paths-missing":
    "Add explicit `unsafeLocal.paths` entries before running unsafe-local imports.",
  "unsafe-local-without-mode":
    "Disable private memory-core access unless you explicitly want unsafe-local mode.",
};

type MemoryWikiStatusWarning = {
  code: keyof typeof STATUS_WARNING_FIXES;
  message: string;
};

export type MemoryWikiStatus = Awaited<ReturnType<typeof resolveMemoryWikiStatus>>;

export type MemoryWikiDoctorReport = ReturnType<typeof buildMemoryWikiDoctorReport>;

type MemoryWikiStatusOptions = {
  appConfig?: OpenClawConfig;
  callerAgentId?: string;
};

function createEmptyVaultCounts() {
  const pageCounts: Record<WikiPageKind, number> = {
    entity: 0,
    concept: 0,
    source: 0,
    synthesis: 0,
    report: 0,
  };
  const sourceCounts = {
    native: 0,
    bridge: 0,
    bridgeEvents: 0,
    unsafeLocal: 0,
    other: 0,
  };
  return { pageCounts, sourceCounts };
}

const LARGE_WIKI_PAGE_BYTES = 512 * 1024;

async function collectVaultCounts(vaultPath: string) {
  const largeReads = createPermitPool(2);
  const { pageCounts, sourceCounts } = createEmptyVaultCounts();
  for (const { dir, kind } of WIKI_PAGE_GROUPS) {
    await runTasksWithConcurrency({
      tasks: (await listMemoryWikiPageFiles(vaultPath, dir)).map(
        ({ relativePath, size }) =>
          async () => {
            const release = size > LARGE_WIKI_PAGE_BYTES ? await largeReads.acquire() : null;
            let frontmatter: Record<string, unknown>;
            try {
              const raw = await fs.readFile(path.join(vaultPath, relativePath), "utf8");
              const markdown =
                size > LARGE_WIKI_PAGE_BYTES ? (raw.match(FRONTMATTER_PATTERN)?.[0] ?? "") : raw;
              frontmatter = parseWikiMarkdown(markdown).frontmatter;
            } catch {
              return;
            } finally {
              release?.();
            }
            pageCounts[kind] += 1;
            if (kind !== "source") {
              return;
            }
            const sourceType = normalizeOptionalString(frontmatter.sourceType);
            if (sourceType === "memory-bridge-events") {
              sourceCounts.bridgeEvents += 1;
            } else if (sourceType === "memory-bridge") {
              sourceCounts.bridge += 1;
            } else if (
              normalizeOptionalString(frontmatter.provenanceMode) === "unsafe-local" ||
              sourceType === "memory-unsafe-local"
            ) {
              sourceCounts.unsafeLocal += 1;
            } else if (!sourceType) {
              sourceCounts.native += 1;
            } else {
              sourceCounts.other += 1;
            }
          },
      ),
      limit: 16,
      errorMode: "stop",
      throwOnError: true,
    });
  }
  return { pageCounts, sourceCounts };
}

export async function resolveMemoryWikiStatus(
  config: ResolvedMemoryWikiConfig,
  options?: MemoryWikiStatusOptions,
) {
  const agentId = resolveMemoryWikiVaultAgentId(config);
  const vaultExists = await pathExists(config.vault.path);
  const bridgePublicArtifactCount =
    options?.appConfig &&
    config.vaultMode === "bridge" &&
    config.bridge.enabled &&
    config.bridge.readMemoryArtifacts
      ? filterMemoryWikiBridgeArtifacts({
          config,
          callerAgentId: options.callerAgentId,
          artifacts: await listActiveMemoryPublicArtifacts({
            cfg: options.appConfig,
          }),
        }).length
      : null;
  const obsidianProbe = await probeObsidianCli();
  const counts = vaultExists
    ? await collectVaultCounts(config.vault.path)
    : createEmptyVaultCounts();

  const rules: Array<[boolean, MemoryWikiStatusWarning["code"], string]> = [
    [!vaultExists, "vault-missing", "Wiki vault has not been initialized yet."],
    [
      config.obsidian.enabled && config.obsidian.useOfficialCli && !obsidianProbe.command,
      "obsidian-cli-missing",
      "Obsidian CLI is enabled in config but `obsidian` is not available on PATH.",
    ],
    [
      config.vaultMode === "bridge" && !config.bridge.enabled,
      "bridge-disabled",
      "vaultMode is `bridge` but bridge.enabled is false.",
    ],
    [
      config.vaultMode === "bridge" &&
        config.bridge.enabled &&
        config.bridge.readMemoryArtifacts &&
        bridgePublicArtifactCount === 0,
      "bridge-artifacts-missing",
      "Bridge mode is enabled but the active memory plugin is not exporting any public memory artifacts yet.",
    ],
    [
      config.vaultMode === "unsafe-local" && !config.unsafeLocal.allowPrivateMemoryCoreAccess,
      "unsafe-local-disabled",
      "vaultMode is `unsafe-local` but private memory-core access is disabled.",
    ],
    [
      config.vaultMode === "unsafe-local" &&
        config.unsafeLocal.allowPrivateMemoryCoreAccess &&
        config.unsafeLocal.paths.length === 0,
      "unsafe-local-paths-missing",
      "unsafe-local access is enabled but no private paths are configured.",
    ],
    [
      config.vaultMode !== "unsafe-local" && config.unsafeLocal.allowPrivateMemoryCoreAccess,
      "unsafe-local-without-mode",
      "Private memory-core access is enabled outside unsafe-local mode.",
    ],
  ];

  return {
    vaultScope: config.vault.scope,
    agentId,
    vaultMode: config.vaultMode,
    renderMode: config.vault.renderMode,
    vaultPath: config.vault.path,
    vaultExists,
    bridge: config.bridge,
    bridgePublicArtifactCount,
    obsidianCli: {
      enabled: config.obsidian.enabled,
      requested: config.obsidian.enabled && config.obsidian.useOfficialCli,
      available: obsidianProbe.available,
      command: obsidianProbe.command,
    },
    unsafeLocal: {
      allowPrivateMemoryCoreAccess: config.unsafeLocal.allowPrivateMemoryCoreAccess,
      pathCount: config.unsafeLocal.paths.length,
    },
    pageCounts: counts.pageCounts,
    sourceCounts: counts.sourceCounts,
    warnings: rules.flatMap(([matches, code, message]) => (matches ? [{ code, message }] : [])),
  };
}

export function buildMemoryWikiDoctorReport(status: MemoryWikiStatus) {
  const fixes = status.warnings.map((warning) => ({
    code: warning.code,
    message: STATUS_WARNING_FIXES[warning.code],
  }));
  return {
    healthy: status.warnings.length === 0,
    warningCount: status.warnings.length,
    status,
    fixes,
  };
}

export function renderMemoryWikiStatus(
  status: MemoryWikiStatus,
  text: (value: string) => string = String,
): string {
  const lines = [
    `Wiki vault mode: ${text(status.vaultMode)}`,
    `Vault scope: ${text(status.vaultScope)}${status.agentId ? ` (${text(status.agentId)})` : ""}`,
    `Vault: ${status.vaultExists ? "ready" : "missing"} (${text(status.vaultPath)})`,
    `Render mode: ${text(status.renderMode)}`,
    `Obsidian CLI: ${status.obsidianCli.available ? "available" : "missing"}${status.obsidianCli.requested ? " (requested)" : ""}`,
    `Bridge: ${status.bridge.enabled ? "enabled" : "disabled"}${status.bridgePublicArtifactCount !== null ? ` (${status.bridgePublicArtifactCount} exported artifact${status.bridgePublicArtifactCount === 1 ? "" : "s"})` : ""}`,
    `Unsafe local: ${status.unsafeLocal.allowPrivateMemoryCoreAccess ? `enabled (${status.unsafeLocal.pathCount} paths)` : "disabled"}`,
    `Pages: ${status.pageCounts.source} sources, ${status.pageCounts.entity} entities, ${status.pageCounts.concept} concepts, ${status.pageCounts.synthesis} syntheses, ${status.pageCounts.report} reports`,
    `Source provenance: ${status.sourceCounts.native} native, ${status.sourceCounts.bridge} bridge, ${status.sourceCounts.bridgeEvents} bridge-events, ${status.sourceCounts.unsafeLocal} unsafe-local, ${status.sourceCounts.other} other`,
  ];

  if (status.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const warning of status.warnings) {
      lines.push(`- ${text(warning.message)}`);
    }
  }

  return lines.join("\n");
}

export function renderMemoryWikiDoctor(
  report: MemoryWikiDoctorReport,
  text: (value: string) => string = String,
): string {
  const lines = [
    report.healthy ? "Wiki doctor: healthy" : `Wiki doctor: ${report.warningCount} issue(s) found`,
    "",
    renderMemoryWikiStatus(report.status, text),
  ];

  if (report.fixes.length > 0) {
    lines.push("", "Suggested fixes:");
    for (const fix of report.fixes) {
      lines.push(`- ${text(fix.message)}`);
    }
  }

  return lines.join("\n");
}
