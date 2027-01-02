import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { Command } from "commander";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { danger } from "../globals.js";
import { formatErrorMessage, hasErrnoCode } from "../infra/errors.js";
import { decodeUtf8Input } from "../infra/utf8-input.js";
import { defaultRuntime } from "../runtime.js";
import type { SecretsApplyPlan } from "../secrets/plan.js";
import { createLazyImportLoader } from "../shared/lazy-promise.js";
import { formatCliCommand } from "./command-format.js";
import { throwExpectedCliError } from "./expected-cli-error.js";
import { rethrowExpectedCliError } from "./failure-output.js";
import { addGatewayClientOptions, callGatewayFromCli, type GatewayRpcOpts } from "./gateway-rpc.js";
import { formatDocsHelp } from "./help-format.js";
import { exitCliAfterOutput } from "./one-shot-exit.js";
import { runSecretsCommand } from "./secrets-cli-output.js";
import { registerSecretStoreCli } from "./secrets-store-cli.js";

const secretsApplyLoader = createLazyImportLoader(() => import("../secrets/apply.js"));

class SecretsPlanFileNotFoundError extends Error {}

const SECRETS_PLAN_MAX_BYTES = 16 * 1024 * 1024;

function printWarnings(
  warnings: readonly string[],
  json?: boolean,
  alreadyShown: readonly string[] = [],
): void {
  for (const warning of new Set(warnings)) {
    if (!json && alreadyShown.includes(warning)) {
      continue;
    }
    const message = terminalText`- warning: ${warning}`;
    if (json) {
      defaultRuntime.error(message);
    } else {
      defaultRuntime.log(message);
    }
  }
}

function serializePlanFile(plan: SecretsApplyPlan, pathname: string): string {
  const raw = `${JSON.stringify(plan, null, 2)}\n`;
  if (Buffer.byteLength(raw, "utf8") > SECRETS_PLAN_MAX_BYTES) {
    throw new RangeError(
      `Secrets plan exceeds ${SECRETS_PLAN_MAX_BYTES} bytes and cannot be written: ${pathname}`,
    );
  }
  return raw;
}

async function readPlanFile(pathname: string): Promise<SecretsApplyPlan> {
  const [fsModule, { readFileDescriptorBounded }, { isSecretsApplyPlan }] = await Promise.all([
    import("node:fs"),
    import("../infra/boundary-file-read.js"),
    import("../secrets/plan.js"),
  ]);
  const fsConstants = fsModule.constants as typeof fsModule.constants & { O_NONBLOCK?: number };
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
  const file = await fsModule.promises.open(pathname, openFlags).catch((err: unknown) => {
    if (hasErrnoCode(err, "ENOENT")) {
      throw new SecretsPlanFileNotFoundError(`Secrets plan file not found: ${pathname}`, {
        cause: err,
      });
    }
    throw err;
  });
  let raw: string;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) {
      throw new Error(`Secrets plan path is not a regular file: ${pathname}`);
    }
    if (stat.size > SECRETS_PLAN_MAX_BYTES) {
      throw new RangeError(
        `Secrets plan file exceeds ${SECRETS_PLAN_MAX_BYTES} bytes: ${pathname}`,
      );
    }
    const bytes = await readFileDescriptorBounded(file.fd, SECRETS_PLAN_MAX_BYTES);
    raw = decodeUtf8Input(bytes, `Secrets plan file ${pathname}`);
  } finally {
    await file.close();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Malformed JSON in secrets plan file: ${pathname}`, { cause: err });
  }
  const invalidAgentId = (index: number) => {
    throw new Error(
      `Invalid secrets plan file: ${pathname}. Set targets[${index}].agentId to the exact ID of the intended agent. List IDs with ${formatCliCommand("openclaw agents list")}.`,
    );
  };
  if (!isSecretsApplyPlan(parsed, invalidAgentId)) {
    throw new Error(
      `Invalid secrets plan file: ${pathname}. Scrub settings must be booleans inside plan.options. Generate a fresh plan with ${formatCliCommand("openclaw secrets configure --plan-out <path>")}.`,
    );
  }
  return parsed;
}

export function registerSecretsCli(program: Command): void {
  const secrets = program
    .command("secrets")
    .description("Secrets runtime controls")
    .addHelpText("after", () => formatDocsHelp("/gateway/security"));

  registerSecretStoreCli(secrets);

  addGatewayClientOptions(
    secrets
      .command("reload")
      .description("Re-resolve secret references and atomically swap runtime snapshot")
      .option("--json", "Output JSON", false),
  ).action(async (opts: GatewayRpcOpts & { json?: boolean }) => {
    const result = await runSecretsCommand(
      opts.json,
      () =>
        callGatewayFromCli("secrets.reload", opts, undefined, {
          expectFinal: false,
        }).then((reply: unknown) => {
          const warnings = isRecord(reply) && reply.ok === true ? reply.warningCount : null;
          return warnings === undefined ||
            (typeof warnings === "number" && Number.isSafeInteger(warnings) && warnings >= 0)
            ? reply
            : throwExpectedCliError(
                "OpenClaw couldn't verify the secrets reload result. Check the affected integration on the target Gateway or ask its administrator to confirm the rotation before retrying.",
              );
        }),
      (err) => {
        rethrowExpectedCliError(err);
        const raw = err instanceof Error ? err.message : String(err);
        const message = raw
          .replace(/\s*Run [`"]?openclaw doctor[`"]? for diagnostics\.?/gi, "")
          .replace(/\s+Gateway target:\s+.*$/isu, "")
          .replace(/\s+/g, " ")
          .trim()
          .replace(/[.。]+$/u, "");
        const detail = message ? `: ${message}` : "";
        defaultRuntime.error(
          danger(
            terminalText`Could not reload secrets because the Gateway did not respond${detail}. Run \`${formatCliCommand(
              "openclaw gateway status --deep",
            )}\` to inspect the active Gateway.`,
          ),
        );
      },
      1,
    );
    if (opts.json) {
      return;
    }
    const warningCount = Number(
      (result as { warningCount?: unknown } | undefined)?.warningCount ?? 0,
    );
    defaultRuntime.log(
      Number.isFinite(warningCount) && warningCount > 0
        ? `Secrets reloaded with ${warningCount} warning(s).`
        : "Secrets reloaded.",
    );
  });

  secrets
    .command("audit")
    .description("Audit plaintext secrets, unresolved refs, and precedence drift")
    .option("--check", "Exit non-zero when findings are present", false)
    .option(
      "--allow-exec",
      "Allow exec SecretRef resolution during audit (may execute provider commands)",
      false,
    )
    .option("--json", "Output JSON", false)
    .action(async (opts: { check?: boolean; json?: boolean; allowExec?: boolean }) => {
      const { report, exitCode } = await runSecretsCommand(
        opts.json,
        async () => {
          const { resolveSecretsAuditExitCode, runSecretsAudit } =
            await import("../secrets/audit.js");
          const auditReport = await runSecretsAudit({
            allowExec: Boolean(opts.allowExec),
          });
          return {
            report: auditReport,
            exitCode: resolveSecretsAuditExitCode(auditReport, Boolean(opts.check)),
          };
        },
        (err) => {
          defaultRuntime.error(
            danger(
              terminalText`Secrets audit failed: ${formatErrorMessage(err)}. Run ${formatCliCommand("openclaw doctor")} to inspect config and credential state.`,
            ),
          );
        },
        2,
        (outcome) => outcome.report,
      );
      if (!opts.json) {
        defaultRuntime.log(
          terminalText`Secrets audit: ${report.status}. plaintext=${report.summary.plaintextCount}, unresolved=${report.summary.unresolvedRefCount}, shadowed=${report.summary.shadowedRefCount}, storeResidue=${report.summary.storeResidueCount}, legacy=${report.summary.legacyResidueCount}.`,
        );
        for (const finding of report.findings.slice(0, 20)) {
          defaultRuntime.log(
            terminalText`- [${finding.code}] ${finding.file}:${finding.jsonPath} ${finding.message}`,
          );
        }
        if (report.findings.length > 20) {
          defaultRuntime.log(`... ${report.findings.length - 20} more finding(s).`);
        }
        if (report.resolution.skippedExecRefs > 0) {
          defaultRuntime.log(
            `Audit note: skipped ${report.resolution.skippedExecRefs} exec SecretRef resolvability check(s). Re-run with --allow-exec to execute exec providers during audit.`,
          );
        }
      }
      if (exitCode !== 0) {
        exitCliAfterOutput(defaultRuntime, exitCode);
      }
    });

  secrets
    .command("configure")
    .description("Interactive secrets helper (provider setup + SecretRef mapping + preflight)")
    .option("--apply", "Apply changes immediately after preflight", false)
    .option("--yes", "Skip apply confirmation prompt", false)
    .option("--providers-only", "Configure secrets.providers only, skip credential mapping", false)
    .option(
      "--skip-provider-setup",
      "Skip provider setup and only map credential fields to existing providers",
      false,
    )
    .option(
      "--agent <id>",
      "Agent id for auth-profiles targets (default: configured default agent)",
    )
    .option(
      "--allow-exec",
      "Allow exec SecretRef preflight checks (may execute provider commands)",
      false,
    )
    .option("--plan-out <path>", "Write generated plan JSON to a file (max 16 MiB)")
    .option("--json", "Output JSON", false)
    .action(
      async (opts: {
        apply?: boolean;
        yes?: boolean;
        planOut?: string;
        providersOnly?: boolean;
        skipProviderSetup?: boolean;
        agent?: string;
        allowExec?: boolean;
        json?: boolean;
      }) => {
        await runSecretsCommand(
          opts.json,
          async () => {
            const { runSecretsConfigureInteractive } = await import("../secrets/configure.js");
            const configured = await runSecretsConfigureInteractive({
              providersOnly: Boolean(opts.providersOnly),
              skipProviderSetup: Boolean(opts.skipProviderSetup),
              agentId: typeof opts.agent === "string" ? opts.agent : undefined,
              allowExecInPreflight: Boolean(opts.allowExec),
            });
            if (opts.planOut) {
              const { writeFileSync } = await import("node:fs");
              writeFileSync(opts.planOut, serializePlanFile(configured.plan, opts.planOut), "utf8");
            }

            let shouldApply = Boolean(opts.apply || opts.yes);
            if (!opts.json) {
              defaultRuntime.log(
                `Preflight: changed=${configured.preflight.changed}, files=${configured.preflight.changedFiles.length}, warnings=${configured.preflight.warningCount}.`,
              );
              printWarnings(configured.preflight.warnings);
              if (
                !configured.preflight.checks.resolvabilityComplete &&
                configured.preflight.skippedExecRefs > 0
              ) {
                defaultRuntime.log(
                  `Preflight note: skipped ${configured.preflight.skippedExecRefs} exec SecretRef resolvability check(s). Re-run with --allow-exec to execute exec providers during preflight.`,
                );
              }
              const providerUpserts = Object.keys(configured.plan.providerUpserts ?? {}).length;
              const providerDeletes = configured.plan.providerDeletes?.length ?? 0;
              defaultRuntime.log(
                `Plan: targets=${configured.plan.targets.length}, providerUpserts=${providerUpserts}, providerDeletes=${providerDeletes}.`,
              );
              if (opts.planOut) {
                defaultRuntime.log(terminalText`Plan written to ${opts.planOut}`);
              }
            }

            if (!shouldApply && !opts.json) {
              const { confirm } = await import("@clack/prompts");
              const approved = await confirm({
                message: "Apply this plan now?",
                initialValue: true,
              });
              if (typeof approved === "boolean") {
                shouldApply = approved;
              }
            }
            if (shouldApply) {
              if (!opts.yes && !opts.json) {
                const { confirm } = await import("@clack/prompts");
                const confirmed = await confirm({
                  message:
                    "This migration is one-way for migrated plaintext values. Continue with apply?",
                  initialValue: true,
                });
                if (confirmed !== true) {
                  defaultRuntime.log("Apply cancelled.");
                  return { plan: configured.plan, preflight: configured.preflight };
                }
              }
              const { runSecretsApply } = await secretsApplyLoader.load();
              const result = await runSecretsApply({
                plan: configured.plan,
                write: true,
                allowExec: Boolean(opts.allowExec),
                onWarnings: (warnings) =>
                  printWarnings(warnings, opts.json, configured.preflight.warnings),
              });
              if (!opts.json) {
                defaultRuntime.log(
                  result.changed
                    ? `Secrets applied. Updated ${result.changedFiles.length} file(s).`
                    : "Secrets apply: no changes.",
                );
              }
              return result;
            }

            return { plan: configured.plan, preflight: configured.preflight };
          },
          (err) => {
            rethrowExpectedCliError(err);
            defaultRuntime.error(
              danger(
                terminalText`Secrets configure failed: ${formatErrorMessage(err)}. Re-run ${formatCliCommand("openclaw secrets audit")} before applying changes.`,
              ),
            );
          },
          1,
        );
      },
    );

  secrets
    .command("apply")
    .description("Apply a previously generated secrets plan")
    .requiredOption("--from <path>", "Path to plan JSON (max 16 MiB)")
    .option("--dry-run", "Validate/preflight only", false)
    .option("--allow-exec", "Allow exec SecretRef checks (may execute provider commands)", false)
    .option("--json", "Output JSON", false)
    .action(
      async (opts: { from: string; dryRun?: boolean; allowExec?: boolean; json?: boolean }) => {
        const result = await runSecretsCommand(
          opts.json,
          async () => {
            const [{ runSecretsApply }, plan] = await Promise.all([
              secretsApplyLoader.load(),
              readPlanFile(opts.from),
            ]);
            return runSecretsApply({
              plan,
              write: !opts.dryRun,
              allowExec: Boolean(opts.allowExec),
              onWarnings: (warnings) => printWarnings(warnings, opts.json),
            });
          },
          (err) => {
            const message =
              err instanceof SecretsPlanFileNotFoundError ? err.message : formatErrorMessage(err);
            defaultRuntime.error(
              danger(
                terminalText`Secrets apply failed: ${message}. Re-run ${formatCliCommand("openclaw secrets apply --from <path> --dry-run")} to inspect the plan without writing.`,
              ),
            );
          },
          1,
        );
        if (opts.json) {
          return;
        }
        if (opts.dryRun) {
          printWarnings(result.warnings);
          defaultRuntime.log(
            result.changed
              ? `Secrets apply dry run: ${result.changedFiles.length} file(s) would change.`
              : "Secrets apply dry run: no changes.",
          );
          if (!result.checks.resolvabilityComplete && result.skippedExecRefs > 0) {
            defaultRuntime.log(
              `Secrets apply dry-run note: skipped ${result.skippedExecRefs} exec SecretRef resolvability check(s). Re-run with --allow-exec to execute exec providers during dry-run.`,
            );
          }
          return;
        }
        defaultRuntime.log(
          result.changed
            ? `Secrets applied. Updated ${result.changedFiles.length} file(s).`
            : "Secrets apply: no changes.",
        );
      },
    );
}
