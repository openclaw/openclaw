import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { MANIFEST_KEY } from "../compat/legacy-names.js";
import type { OpenClawConfig } from "../config/config.js";
import { readRegularFile, statRegularFile } from "../infra/fs-safe.js";
import {
  collectDuplicateInstallRecordOwners,
  createInstalledPluginOwnershipResolver,
} from "../plugins/installed-plugin-package-ownership.js";
import { loadPluginRegistrySnapshot } from "../plugins/plugin-registry.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { loadSkillRootRecords } from "../skills/loading/skill-root-loader.js";
import { loadWorkspaceSkills } from "../skills/loading/workspace-skill-loader.js";
import type { SkillScanFinding } from "../skills/security/scanner.js";
import type { SecurityAuditFinding } from "./audit.types.js";
import { listInstalledPluginDirs } from "./installed-plugin-dirs.js";
import { extensionUsesSkippedScannerPath, isPathInside } from "./scan-paths.js";

type SkillScanSummary = Awaited<
  ReturnType<typeof import("../skills/security/scanner.js").scanDirectoryWithSummary>
>;

const loadSkillScannerModule = createLazyRuntimeModule(
  () => import("../skills/security/scanner.js"),
);

const MAX_PLUGIN_MANIFEST_BYTES = 1024 * 1024;
const MAX_SKILL_AUDIT_FILE_BYTES = 256_000;

async function readPluginManifestExtensions(pluginPath: string): Promise<string[]> {
  const manifestPath = path.join(pluginPath, "package.json");
  const statResult = await statRegularFile(manifestPath);
  if (statResult.missing) {
    return [];
  }
  if (statResult.stat.size > MAX_PLUGIN_MANIFEST_BYTES) {
    throw new Error(
      `Plugin manifest at ${manifestPath} is too large (${statResult.stat.size} bytes, max ${MAX_PLUGIN_MANIFEST_BYTES})`,
    );
  }

  const { buffer } = await readRegularFile({
    filePath: manifestPath,
    maxBytes: MAX_PLUGIN_MANIFEST_BYTES,
  });
  const raw = buffer.toString("utf-8");
  if (!raw.trim()) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Failed to parse plugin manifest at ${manifestPath}: ${String(err)}`, {
      cause: err,
    });
  }
  return normalizeTrimmedStringList(
    asOptionalRecord(asOptionalRecord(parsed)?.[MANIFEST_KEY])?.extensions,
  );
}

function formatCodeSafetyDetails(findings: SkillScanFinding[], rootDir: string): string {
  return findings
    .map((finding) => {
      const relPath = path.relative(rootDir, finding.file);
      const filePath =
        relPath && relPath !== "." && !relPath.startsWith("..")
          ? relPath
          : path.basename(finding.file);
      const normalizedPath = filePath.replaceAll("\\", "/");
      return `  - [${finding.ruleId}] ${finding.message} (${normalizedPath}:${finding.line})`;
    })
    .join("\n");
}

function appendCodeSafetySummaryFindings(
  findings: SecurityAuditFinding[],
  summary: SkillScanSummary,
  kind: "plugins" | "skills",
  name: string,
  rootDir: string,
  removal?: string,
  checkId = `${kind}.code_safety`,
): void {
  const skill = kind === "skills";
  const label = `${skill ? "Skill" : "Plugin"} "${name}"`;
  if (summary.truncated) {
    findings.push({
      checkId: `${checkId}.scan_truncated`,
      severity: "warn",
      title: `${label} code scan is incomplete`,
      detail: `Static code scan reached its file or directory-entry budget under ${rootDir}. Some files were not checked.`,
      remediation:
        "Review the remaining files manually; this bounded scan is not a full code audit.",
    });
  }

  const severity = summary.critical > 0 ? "critical" : summary.warn > 0 ? "warn" : undefined;
  if (!severity) {
    return;
  }
  const details = formatCodeSafetyDetails(
    summary.findings.filter((finding) => finding.severity === severity),
    rootDir,
  );
  const critical = severity === "critical";
  findings.push({
    checkId,
    severity,
    title: `${label} contains ${critical ? "dangerous" : "suspicious"} code patterns`,
    detail: `Found ${summary[severity]} ${critical ? "critical issue(s)" : "warning(s)"} in ${summary.scannedFiles} scanned file(s)${skill ? ` under ${rootDir}` : ""}:\n${details}`,
    remediation: critical
      ? skill
        ? `Review the skill source code before use. If untrusted, remove "${rootDir}".`
        : `Review the plugin source code carefully before use. ${removal}`
      : skill
        ? "Check that the behavior in flagged lines is intentional and safe."
        : "Check that the flagged code is intentional and safe.",
  });
}

async function getSkillCodeSafetySummary(params: {
  dirPath: string;
  skillFilePath: string;
}): Promise<SkillScanSummary> {
  const skillScanner = await loadSkillScannerModule();
  const [summary, skillContent] = await Promise.all([
    skillScanner.scanDirectoryWithSummary(params.dirPath),
    readRegularFile({
      filePath: params.skillFilePath,
      maxBytes: MAX_SKILL_AUDIT_FILE_BYTES,
    }).then(({ buffer }) => buffer.toString("utf-8")),
  ]);
  const skillFindings = [
    ...skillScanner.scanSkillContent(skillContent, params.skillFilePath),
    ...skillScanner.scanSource(skillContent, params.skillFilePath),
  ];

  return {
    ...summary,
    scannedFiles: summary.scannedFiles + 1,
    critical:
      summary.critical + skillFindings.filter((finding) => finding.severity === "critical").length,
    warn: summary.warn + skillFindings.filter((finding) => finding.severity === "warn").length,
    info: summary.info + skillFindings.filter((finding) => finding.severity === "info").length,
    findings: [...summary.findings, ...skillFindings],
  };
}

function pluginRemovalAdvice(id: string, recorded: boolean, conflicts: Set<string>): string {
  if (!recorded) {
    return "If untrusted, remove the plugin from your OpenClaw extensions state directory.";
  }
  if (conflicts.has(id)) {
    return "Use `openclaw plugins registry --json` to identify install records sharing this path. Resolve the conflicting install records before attempting removal.";
  }
  if (!/^[a-zA-Z0-9@_][a-zA-Z0-9@_./+-]*$/.test(id)) {
    return "Find the exact package ID in the install records with `openclaw plugins registry --json`. Run `openclaw plugins uninstall --dry-run --` followed by the ID as one shell-quoted argument. Review the preview before removing it.";
  }
  return `If untrusted, run \`openclaw plugins uninstall ${id} --dry-run\` to review the package, then rerun without --dry-run to uninstall it or detach its link.`;
}

export async function collectPluginsCodeSafetyFindings(params: {
  cfg?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  workspaceDir?: string;
  stateDir: string;
}): Promise<SecurityAuditFinding[]> {
  const findings: SecurityAuditFinding[] = [];
  const { roots, pluginInstalls, extensionsDir } = await listInstalledPluginDirs({
    env: params.env,
    stateDir: params.stateDir,
    onReadError: (err, source) => {
      findings.push({
        checkId:
          source === "extensions"
            ? "plugins.code_safety.scan_failed"
            : "plugins.code_safety.recorded.scan_failed",
        severity: "warn",
        title:
          source === "extensions"
            ? "Plugin extensions directory scan failed"
            : "Recorded plugin directory inspection failed",
        detail:
          source === "extensions"
            ? `Static code scan could not list extensions directory: ${String(err)}`
            : `Static code scan could not inspect a plugin directory: ${String(err)}`,
        remediation:
          "Check file permissions and plugin layout, then rerun `openclaw security audit --deep`.",
      });
    },
  });

  const ownership = [...roots.values()].some((entry) => entry.recorded)
    ? createInstalledPluginOwnershipResolver(
        {
          ...loadPluginRegistrySnapshot({
            env: params.env,
            config: params.cfg,
            stateDir: params.stateDir,
            workspaceDir: params.workspaceDir,
          }),
          installRecords: pluginInstalls,
        },
        params.env,
      )
    : undefined;
  const conflicts = collectDuplicateInstallRecordOwners(
    { installRecords: pluginInstalls },
    params.env,
  );
  for (const [root, { id, recorded, directoryName }] of roots) {
    const pluginPath = directoryName ? path.join(extensionsDir, directoryName) : root;
    const scanId = directoryName ? "plugins.code_safety" : "plugins.code_safety.recorded";
    const pluginName = directoryName ?? (recorded && conflicts.has(id) ? pluginPath : id);
    const lifecycle = recorded ? ownership?.resolveLifecycle(id) : undefined;
    const removal =
      lifecycle && !lifecycle.ok && !conflicts.has(id)
        ? lifecycle.error
        : pluginRemovalAdvice(id, recorded, conflicts);
    let extensionEntries: string[] = [];
    try {
      extensionEntries = await readPluginManifestExtensions(pluginPath);
    } catch (manifestErr) {
      findings.push({
        checkId: `${scanId}.manifest_parse_error`,
        severity: "warn",
        title: `Plugin "${pluginName}" has a malformed package.json`,
        detail:
          `Could not parse plugin manifest: ${String(manifestErr)}.\n` +
          "The extension entrypoint list is unavailable. Deep scan will cover the plugin directory but may miss entries declared via `openclaw.extensions`.",
        remediation: `Inspect the plugin package.json for syntax errors. ${removal}`,
      });
    }
    const forcedScanEntries: string[] = [];
    const escapedEntries: string[] = [];

    for (const entry of extensionEntries) {
      const resolvedEntry = path.resolve(pluginPath, entry);
      if (!isPathInside(pluginPath, resolvedEntry)) {
        escapedEntries.push(entry);
        continue;
      }
      if (extensionUsesSkippedScannerPath(entry)) {
        findings.push({
          checkId: `${scanId}.entry_path`,
          severity: "warn",
          title: `Plugin "${pluginName}" entry path is hidden or node_modules`,
          detail: `Extension entry "${entry}" points to a hidden or node_modules path. Deep code scan will cover this entry explicitly, but review this path choice carefully.`,
          remediation: "Prefer extension entrypoints under normal source paths like dist/ or src/.",
        });
      }
      forcedScanEntries.push(resolvedEntry);
    }

    if (escapedEntries.length > 0) {
      findings.push({
        checkId: `${scanId}.entry_escape`,
        severity: "critical",
        title: `Plugin "${pluginName}" has extension entry path traversal`,
        detail: `Found extension entries that escape the plugin directory:\n${escapedEntries.map((entry) => `  - ${entry}`).join("\n")}`,
        remediation:
          "Update the plugin manifest so all openclaw.extensions entries stay inside the plugin directory.",
      });
    }

    const summary = await loadSkillScannerModule()
      .then((skillScanner) =>
        skillScanner.scanDirectoryWithSummary(pluginPath, { includeFiles: forcedScanEntries }),
      )
      .catch((err: unknown) => {
        findings.push({
          checkId: `${scanId}.scan_failed`,
          severity: "warn",
          title: `Plugin "${pluginName}" code scan failed`,
          detail: `Static code scan could not complete: ${String(err)}`,
          remediation:
            "Check file permissions and plugin layout, then rerun `openclaw security audit --deep`.",
        });
        return null;
      });
    if (!summary) {
      continue;
    }
    appendCodeSafetySummaryFindings(
      findings,
      summary,
      "plugins",
      pluginName,
      pluginPath,
      removal,
      scanId,
    );
  }

  return findings;
}

export async function collectInstalledSkillsCodeSafetyFindings(params: {
  cfg: OpenClawConfig;
  stateDir: string;
  workspaceDir?: string;
}): Promise<SecurityAuditFinding[]> {
  const findings: SecurityAuditFinding[] = [];
  const pluginExtensionsDir = path.join(params.stateDir, "extensions");
  const scannedSkillDirs = new Set<string>();
  const [{ listAgentWorkspaceDirs, listExplicitAgentWorkspaceDirs }, { resolveSkillSource }] =
    await Promise.all([
      import("../agents/workspace-dirs.js"),
      import("../skills/loading/source.js"),
    ]);
  const workspaceDirs = new Set(params.workspaceDir ? [params.workspaceDir] : []);
  try {
    for (const workspaceDir of listAgentWorkspaceDirs(params.cfg)) {
      workspaceDirs.add(workspaceDir);
    }
  } catch {
    for (const workspaceDir of listExplicitAgentWorkspaceDirs(params.cfg)) {
      workspaceDirs.add(workspaceDir);
    }
  }
  const entries = [...workspaceDirs].flatMap((workspaceDir) =>
    loadWorkspaceSkills(workspaceDir, { config: params.cfg }),
  );
  const [{ listAgentIds }, { resolveAgentDir }, { resolvePluginMetadataSnapshotRequiredRuntime }] =
    await Promise.all([
      import("../agents/agent-scope.js"),
      import("../agents/agent-scope-config.js"),
      import("../plugins/plugin-metadata-snapshot-required.js"),
    ]);
  const env = { ...process.env, OPENCLAW_STATE_DIR: params.stateDir };
  const reportWorkshopScanFailure = (filePath: string, error: unknown) => {
    findings.push({
      checkId: "skills.code_safety.scan_failed",
      severity: "warn",
      title: "Workshop skill inventory scan failed",
      detail: `Static code scan could not inspect ${filePath}: ${String(error)}`,
      remediation:
        "Check file permissions and skill layout, then rerun `openclaw security audit --deep`.",
    });
  };
  const agentSkillsDirs = new Map<string, string>();
  try {
    const metadataSnapshot = resolvePluginMetadataSnapshotRequiredRuntime({
      workspaceDir: [...workspaceDirs][0] ?? params.stateDir,
      config: params.cfg,
      env,
    });
    for (const record of metadataSnapshot.manifestRegistry.plugins) {
      const name = record.agentSkillsDir;
      if (name && agentSkillsDirs.get(name) !== "skill-workshop") {
        agentSkillsDirs.set(name, record.id);
      }
    }
  } catch (error) {
    reportWorkshopScanFailure(path.join(params.stateDir, "agents"), error);
  }
  for (const agentId of listAgentIds(params.cfg)) {
    for (const [name, pluginId] of agentSkillsDirs) {
      entries.push(
        ...loadSkillRootRecords({
          dir: path.join(resolveAgentDir(params.cfg, agentId, env), name),
          source: "openclaw-workshop",
          pluginId,
          config: params.cfg,
          mode: "audit",
          rejectHardlinks: true,
          onDiagnostic: ({ path: filePath, message }) =>
            reportWorkshopScanFailure(filePath, message),
        }),
      );
    }
  }
  for (const entry of entries) {
    if (resolveSkillSource(entry.skill) === "openclaw-bundled") {
      continue;
    }

    const skillDir = path.resolve(entry.skill.baseDir);
    if (isPathInside(pluginExtensionsDir, skillDir)) {
      continue;
    }
    if (scannedSkillDirs.has(skillDir)) {
      continue;
    }
    scannedSkillDirs.add(skillDir);

    const skillName = entry.skill.name;
    const summary = await getSkillCodeSafetySummary({
      dirPath: skillDir,
      skillFilePath: entry.skill.filePath,
    }).catch((err: unknown) => {
      findings.push({
        checkId: "skills.code_safety.scan_failed",
        severity: "warn",
        title: `Skill "${skillName}" code scan failed`,
        detail: `Static code scan could not complete for ${skillDir}: ${String(err)}`,
        remediation:
          "Check file permissions and skill layout, then rerun `openclaw security audit --deep`.",
      });
      return null;
    });
    if (!summary) {
      continue;
    }
    appendCodeSafetySummaryFindings(findings, summary, "skills", skillName, skillDir);
  }

  return findings;
}
