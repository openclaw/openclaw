import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import type { Command } from "commander";
import { colorize, isRich, theme } from "../../packages/terminal-core/src/theme.js";
import { captureRuntimeConfigAsyncReader, readConfigFileSnapshot } from "../config/config.js";
import { defaultRuntime, ExitError } from "../runtime.js";
import { runSecurityAuditCore } from "../security/audit.js";
import { fixSecurityFootguns } from "../security/fix.js";
import { shortenHomeInString, shortenHomePath } from "../utils.js";
import { formatCliCommand } from "./command-format.js";
import { resolveCommandSecretRefsViaGateway } from "./command-secret-gateway.js";
import { getSecurityAuditCommandSecretTargetIds } from "./command-secret-targets.js";
import { formatDocsHelp, formatHelpExamples } from "./help-format.js";
import { ensureConfigReady } from "./program/config-guard.js";

type SecurityAuditOptions = {
  json?: boolean;
  deep?: boolean;
  fix?: boolean;
  auth?: string;
  token?: string;
  password?: string;
};

export function registerSecurityCli(program: Command) {
  const security = program
    .command("security")
    .description("Audit local config and state for common security foot-guns")
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          ["openclaw security audit", "Run a local security audit."],
          [
            "openclaw security audit --deep",
            "Include best-effort live Gateway checks and plugin-owned security audit collectors.",
          ],
          ["openclaw security audit --deep --token <token>", "Use explicit token for deep check."],
          [
            "openclaw security audit --deep --password <password>",
            "Use explicit password for deep check.",
          ],
          [
            "openclaw security audit --auth password --password <password>",
            "Audit a runtime-only password-mode Gateway secret.",
          ],
          ["openclaw security audit --fix", "Apply safe remediations and file-permission fixes."],
          ["openclaw security audit --json", "Output machine-readable JSON."],
        ])}\n${formatDocsHelp("/cli/security")}`,
    );

  security
    .command("audit")
    .description("Audit config + local state for common security foot-guns")
    .option("--deep", "Attempt live Gateway checks and plugin-owned collector checks", false)
    .option(
      "--auth <mode>",
      'Runtime gateway auth mode ("none"|"token"|"password"|"trusted-proxy")',
    )
    .option("--token <token>", "Use explicit gateway token for deep check auth")
    .option("--password <password>", "Use explicit gateway password for deep check auth")
    .option("--fix", "Apply safe fixes (tighten defaults + chmod state/config)", false)
    .option("--json", "Print JSON", false)
    .action(async (opts: SecurityAuditOptions) => {
      const rawAuthMode = normalizeOptionalLowercaseString(opts.auth);
      const authMode =
        rawAuthMode === "none" ||
        rawAuthMode === "token" ||
        rawAuthMode === "password" ||
        rawAuthMode === "trusted-proxy"
          ? rawAuthMode
          : undefined;
      if (rawAuthMode && !authMode) {
        throw new Error(
          'Invalid --auth value. Expected "none", "token", "password", or "trusted-proxy".',
        );
      }
      const token = normalizeOptionalString(opts.token);
      const password = normalizeOptionalString(opts.password);
      // Explicit runtime auth overrides must include the matching credential.
      if (authMode === "token" && !token) {
        throw new Error("Invalid --auth token: pass --token <token> for audit auth override.");
      }
      if (authMode === "password" && !password) {
        throw new Error(
          "Invalid --auth password: pass --password <password> for audit auth override.",
        );
      }
      const auditGatewayAuthOverride: Parameters<
        typeof runSecurityAuditCore
      >[0]["auditGatewayAuthOverride"] = authMode
        ? { mode: authMode, ...(token ? { token } : {}), ...(password ? { password } : {}) }
        : undefined;
      await ensureConfigReady({
        runtime: defaultRuntime,
        commandPath: ["security", "audit"],
        suppressDoctorStdout: opts.json,
        beforeStatePreparation: async (snapshot) => {
          if (!snapshot || snapshot.valid) {
            return true;
          }
          const { collectHooksRootPathFinding } = await import("../security/audit-extra.sync.js");
          const finding = collectHooksRootPathFinding(snapshot.sourceConfig.hooks);
          if (!finding) {
            return true;
          }
          // Report the repair without activating or auditing the rejected runtime config.
          defaultRuntime.error(
            "Security audit incomplete: fix the invalid config and rerun the audit.",
          );
          if (opts.json) {
            defaultRuntime.writeJson({
              ts: Date.now(),
              summary: { critical: 1, warn: 0, info: 0 },
              findings: [finding],
              secretDiagnostics: [],
            });
          } else {
            defaultRuntime.log([finding.checkId, finding.title, finding.remediation].join("\n"));
          }
          throw new ExitError(78);
        },
      });
      const fixResult = opts.fix ? await fixSecurityFootguns() : null;

      const sourceConfig = fixResult?.configWritten
        ? (await readConfigFileSnapshot()).config
        : await captureRuntimeConfigAsyncReader()();
      const { resolvedConfig: cfg, diagnostics: secretDiagnostics } =
        await resolveCommandSecretRefsViaGateway({
          config: sourceConfig,
          commandName: "security audit",
          targetIds: getSecurityAuditCommandSecretTargetIds(),
          mode: "read_only_status",
        });
      const report = await runSecurityAuditCore({
        config: cfg,
        sourceConfig,
        deep: Boolean(opts.deep),
        includeFilesystem: true,
        deepProbeAuth:
          token || password
            ? {
                ...(token ? { token } : {}),
                ...(password ? { password } : {}),
              }
            : undefined,
        auditGatewayAuthOverride,
      });

      if (opts.json) {
        defaultRuntime.writeJson(
          fixResult
            ? { fix: fixResult, report, secretDiagnostics }
            : { ...report, secretDiagnostics },
        );
        return;
      }

      const rich = isRich();
      const heading = (text: string) => (rich ? theme.heading(text) : text);
      const muted = (text: string) => (rich ? theme.muted(text) : text);

      const lines: string[] = [];
      lines.push(heading("OpenClaw security audit"));
      const summary = [
        colorize(rich, theme.error, `${report.summary.critical} critical`),
        colorize(rich, theme.warn, `${report.summary.warn} warn`),
        colorize(rich, theme.muted, `${report.summary.info} info`),
      ].join(" · ");
      lines.push(muted(`Summary: ${summary}`));
      if ((report.suppressedFindings?.length ?? 0) > 0) {
        lines.push(muted(`Suppressed: ${report.suppressedFindings?.length ?? 0} configured`));
      }
      lines.push(muted(`Run deeper: ${formatCliCommand("openclaw security audit --deep")}`));
      for (const diagnostic of secretDiagnostics) {
        lines.push(muted(`[secrets] ${diagnostic}`));
      }

      if (fixResult) {
        lines.push(muted(`Fix: ${formatCliCommand("openclaw security audit --fix")}`));
        if (
          fixResult.errors.length === 0 &&
          fixResult.changes.length === 0 &&
          fixResult.actions.every((a) => !a.ok)
        ) {
          lines.push(muted("Fixes: no changes applied"));
        } else {
          lines.push("");
          lines.push(heading("FIX"));
          for (const change of fixResult.changes) {
            lines.push(muted(`  ${shortenHomeInString(change)}`));
          }
          for (const action of fixResult.actions) {
            const command =
              action.kind === "chmod"
                ? `chmod ${action.mode.toString(8).padStart(3, "0")} ${shortenHomePath(action.path)}`
                : shortenHomeInString(action.command);
            if (action.ok) {
              lines.push(muted(`  ${command}`));
            } else if (action.skipped) {
              lines.push(muted(`  skip ${command} (${action.skipped})`));
            } else if (action.error) {
              lines.push(muted(`  ${command} failed: ${action.error}`));
            }
          }
          for (const err of fixResult.errors) {
            lines.push(muted(`  error: ${shortenHomeInString(err)}`));
          }
        }
      }

      for (const [severity, style] of [
        ["critical", theme.error],
        ["warn", theme.warn],
        ["info", theme.muted],
      ] as const) {
        const list = report.findings.filter((finding) => finding.severity === severity);
        if (list.length === 0) {
          continue;
        }
        const label = colorize(rich, style, severity.toUpperCase());
        lines.push("");
        lines.push(heading(label));
        for (const f of list) {
          lines.push(`${theme.muted(f.checkId)} ${f.title}`);
          lines.push(`  ${f.detail}`);
          if (f.remediation?.trim()) {
            lines.push(`  ${muted(`Fix: ${f.remediation.trim()}`)}`);
          }
        }
      }

      defaultRuntime.log(lines.join("\n"));
    });
}
