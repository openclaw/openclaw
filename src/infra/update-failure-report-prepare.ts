/** Sanitizes and prepares one explicitly reviewed update-failure report. */
import { isIP } from "node:net";
import { constants } from "node:os";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import {
  publicConfigIssueMessage,
  redactPublicSupportConfigKey,
  redactPublicSupportDiagnosticLine,
  redactPublicSupportVersion,
  redactSupportString,
  type SupportRedactionContext,
} from "../logging/diagnostic-support-redaction.js";
import { classifyUpdateOutcome } from "../shared/update-outcome-classification.js";
import { UPDATE_FOREIGN_DESTINATION_REASON } from "../shared/update-outcome.js";
import { truncateUtf8Prefix } from "../utils/utf8-truncate.js";
import { VERSION } from "../version.js";
import { sha256Hex } from "./crypto-digest.js";
import { prepareGithubIssue, type PreparedGithubIssue } from "./github-issue.js";
import { PACKAGE_REFUSAL_CODES } from "./package-update-refusal.js";
import { normalizeUpdateChannel } from "./update-channels.js";
import { normalizeUpdateDoctorLintFindings } from "./update-doctor-lint.js";
import {
  formatUpdateFailureFact,
  selectUpdateFailureReportSteps,
  UPDATE_DESTINATION_RECOVERY,
} from "./update-failure-facts-format.js";
import { normalizeUpdateFailureFacts } from "./update-failure-facts.js";
import { isPublicUpdateFailureCode } from "./update-failure-public-codes.js";
import { projectPublicUpdateFailureIdentifiers } from "./update-failure-public-identifiers.js";
import {
  formatNpmFailureFacts,
  isPublicReleaseVersion,
  isPublicUpdateSelector,
  publicNpmPackageSpec,
} from "./update-npm-failure.js";
import {
  updatePreflightDetailMessage,
  UPDATE_HANDOFF_BEFORE_TRANSFER_DETAIL,
} from "./update-preflight-details.js";
import { classifyUpdateRunCause } from "./update-run-cause.js";
import {
  LEGACY_UPDATE_RUN_ADVISORY,
  LEGACY_UPDATE_RUN_EXPIRED_REASON,
} from "./update-run-legacy-expiry.js";
import type { UpdateRunRecord } from "./update-run-record.js";
import { readUpdateRunReportHealth } from "./update-run-report-health.js";
import {
  formatUpdateRunRecovery,
  formatUpdateRunCurrentHealth,
  formatUpdateRunIdentity,
  updateRunReportInputFromResult,
} from "./update-run-report.js";
import { updateRunStepKey } from "./update-run-step-key.js";
import { isFailedUpdateStep, updateRunWarningMessages } from "./update-run-step.js";
import type { UpdateRunResult } from "./update-runner-types.js";
import { resolvePublicUpdateStepId } from "./update-step-identity.js";
import type { UpdateStepResult } from "./update-step-result.js";

const UPDATE_REPORT_BODY_MAX_BYTES = 16_000;
const UPDATE_REPORT_FIELD_MAX_BYTES = 512;

export type PreparedUpdateFailureReport = PreparedGithubIssue & {
  attemptId: string;
  previewDigest: string;
  savedReportPath: string;
  url?: string;
};

export type UpdateFailureReportInput = {
  attemptId: string;
  error?: string;
  result: UpdateRunResult;
  action?: "cli";
  recordedRun?: Pick<UpdateRunRecord, "runId" | "steps"> &
    Partial<Pick<UpdateRunRecord, "trigger" | "reason" | "target" | "after" | "verification">>;
  target?: string;
};

type UpdateFailureReportContext = SupportRedactionContext;

function redactDiagnosticLines(value: string): string {
  // An unquoted final path component and trailing prose are grammatically
  // indistinguishable. Treat only the physical line containing a path as
  // private instead of guessing at a filename boundary.
  const privatePathLine =
    /\$OPENCLAW_STATE_DIR[\\/]|(?:^|[^\p{L}\p{N}._~-])(?:\/+|\\+|[A-Za-z]:[\\/]|~[\\/])/u;
  return value
    .split(/(\r\n|[\n\r\u2028\u2029])/u)
    .map((line) => {
      if (/^(?:\r\n|[\n\r\u2028\u2029])$/u.test(line)) {
        return line;
      }
      if (privatePathLine.test(line)) {
        return "[redacted-path]";
      }
      // Scalar codes/refs are useful evidence; arbitrary prose or shell syntax
      // can contain a command and private arguments from any executable.
      return /[\s"'`;$|&<>(){}[\]*?\\]/u.test(line.trim()) ? "[redacted-command]" : line;
    })
    .join("");
}

function sanitizeReportField(
  value: unknown,
  context: UpdateFailureReportContext,
  maxBytes = UPDATE_REPORT_FIELD_MAX_BYTES,
): string {
  const text =
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
      ? String(value)
      : "unknown";
  const redacted = redactSupportString(redactDiagnosticLines(text), context);
  return truncateUtf8Prefix(redacted.trim(), maxBytes);
}

function sanitizeFactIdentifier(value: string, context: UpdateFailureReportContext): string {
  const stepId = resolvePublicUpdateStepId(value);
  if (stepId) {
    return stepId;
  }
  // DNS names are not check/reason/plugin identifiers. Numeric versions remain public facts.
  return isIP(value) ||
    (/^(?:[\p{L}\p{N}-]+\.)+[\p{L}][\p{L}\p{N}-]*(?::\d+)?$/u.test(value) &&
      !isPublicReleaseVersion(value))
    ? "[redacted-host]"
    : sanitizeReportField(value, context);
}

type ReportedFailedStep = Pick<
  UpdateStepResult,
  "name" | "exitCode" | "termination" | "failureFacts" | "stderrTail"
> & { detail?: string; signal?: string | null };

function resolveFailedSteps(input: UpdateFailureReportInput): ReportedFailedStep[] {
  const direct = new Map(input.result.steps.map((step) => [updateRunStepKey(step.name), step]));
  const recorded = input.recordedRun?.runId === input.attemptId ? input.recordedRun.steps : [];
  const recordedNames = new Set(recorded.map((step) => updateRunStepKey(step.step)));
  // The ledger orders recovery after the initial failure; measured results enrich it in place.
  return [
    ...Array.from(direct.values()).filter(
      (step) => isFailedUpdateStep(step) && !recordedNames.has(updateRunStepKey(step.name)),
    ),
    ...recorded.flatMap((step): ReportedFailedStep[] => {
      const measured = direct.get(updateRunStepKey(step.step));
      if (measured ? !isFailedUpdateStep(measured) : step.status !== "failed") {
        return [];
      }
      // Compact sentinel steps must not erase diagnostics already recorded by the run owner.
      return [
        {
          name: measured?.name ?? step.step,
          exitCode: measured?.exitCode ?? step.exitCode ?? null,
          failureFacts: measured?.failureFacts?.length ? measured.failureFacts : step.failureFacts,
          detail: step.detail,
          termination: measured?.termination ?? step.termination,
          signal: measured?.signal ?? step.signal,
          stderrTail: measured?.stderrTail?.trim() ? measured.stderrTail : step.stderrTail,
        },
      ];
    }),
  ];
}

// Fork versions, custom tags and build IDs can name private projects or hosts; publish the
// release shapes OpenClaw writes and a placeholder otherwise.
function publicCommit(value: string): string {
  return /^[0-9a-f]{7,64}$/u.test(value) ? value : "[redacted-sha]";
}

function publicBuildId(value: string): string {
  const version =
    /^(.+?)-(?:release-)?[0-9a-f]{12}-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d(?:\.\d+)?Z$/u.exec(value)?.[1];
  return version && isPublicReleaseVersion(version) ? value : "[redacted-build]";
}

function resolveUpdateTarget(
  input: UpdateFailureReportInput,
  context: UpdateFailureReportContext,
): string {
  const explicit =
    input.target?.trim() ||
    input.recordedRun?.target?.sha ||
    input.recordedRun?.target?.version ||
    input.recordedRun?.target?.tag ||
    input.recordedRun?.target?.channel;
  if (explicit) {
    // update.run records these two display forms from validated campaign facts.
    // Revalidate their scalar payloads before adding the fixed display words.
    const version = explicit.startsWith("version ") ? explicit.slice("version ".length) : null;
    if (version && isPublicReleaseVersion(version)) {
      return `version ${sanitizeReportField(version, context)}`;
    }
    const channel = explicit.endsWith(" channel")
      ? normalizeUpdateChannel(explicit.slice(0, -" channel".length))
      : null;
    if (channel) {
      return `${channel} channel`;
    }
    return /^[0-9a-f]{7,64}$/u.test(explicit) || isPublicUpdateSelector(explicit)
      ? explicit
      : input.recordedRun?.target?.sha === explicit
        ? "[redacted-sha]"
        : "[redacted-tag]";
  }
  return truncateUtf8Prefix(
    `exact target unavailable; mode: ${sanitizeReportField(resolveUpdateMode(input), context)}`,
    UPDATE_REPORT_FIELD_MAX_BYTES,
  );
}

function resolveUpdateMode(input: UpdateFailureReportInput): string {
  return input.result.mode === "unknown"
    ? (input.recordedRun?.target?.kind ?? "unknown")
    : input.result.mode;
}

function resolveRecoveryOutcome(
  { verification, steps }: ReturnType<typeof updateRunReportInputFromResult>,
  context: UpdateFailureReportContext,
): string {
  const recovery = verification.recovery;
  const observation = steps.findLast((step) => step.step === "gateway recovery verification");
  return (
    formatUpdateRunRecovery(
      {
        ...verification,
        recovery: recovery?.serviceRestartSafe
          ? { ...recovery, version: redactPublicSupportVersion(recovery.version) }
          : recovery,
        runningVersion: verification.runningVersion
          ? redactPublicSupportVersion(verification.runningVersion)
          : undefined,
      },
      observation && {
        exitCode: observation.exitCode,
        failureFacts: observation.failureFacts?.map((fact) => ({
          check: fact.check,
          code: isPublicUpdateFailureCode(fact.code) ? fact.code : "gateway-probe-failed",
        })),
      },
      sanitizeReportField(recovery?.reason ?? "not-recorded", context, 96),
    ) ??
    (verification.rollbackOutcome?.status === "not-needed" &&
    verification.rollbackOutcome.reason === UPDATE_HANDOFF_BEFORE_TRANSFER_DETAIL
      ? UPDATE_HANDOFF_BEFORE_TRANSFER_DETAIL
      : undefined) ??
    (steps.some(
      (step) => step.step === "finalize:package-rollback-not-needed" && step.status === "skipped",
    )
      ? "package rollback not needed: no package mutation"
      : "not recorded")
  );
}

async function renderBoundedDiagnostics(
  input: UpdateFailureReportInput,
  context: UpdateFailureReportContext,
  steps: ReportedFailedStep[],
): Promise<string[]> {
  const diagnostics = [
    `Result: ${input.result.status}`,
    `Update mode: ${sanitizeReportField(resolveUpdateMode(input), context)}`,
    `Reason code: ${sanitizeReportField(input.result.reason ?? "unknown", context)}`,
    // A closed enum: the one diagnostic line that redaction never hides.
    `Cause: ${classifyUpdateRunCause({
      status: input.result.status === "error" ? "failed" : "succeeded",
      reason: input.result.reason,
      facts: steps.flatMap((step) => step.failureFacts ?? []),
    })}`,
  ];
  if (input.error?.trim()) {
    diagnostics.push(
      `Error: ${truncateUtf8Prefix(redactPublicSupportDiagnosticLine(input.error, context), 200)}`,
    );
  }
  if (input.result.reason === LEGACY_UPDATE_RUN_EXPIRED_REASON) {
    diagnostics.push(`Advisory: ${LEGACY_UPDATE_RUN_ADVISORY}`);
  }
  if (input.result.reason === UPDATE_FOREIGN_DESTINATION_REASON) {
    diagnostics.push(`Next step: ${UPDATE_DESTINATION_RECOVERY}`);
  }
  for (const finding of normalizeUpdateDoctorLintFindings(
    input.result.steps.flatMap((step) => step.doctorLintFindings ?? []),
    context.env,
  )) {
    const { check } = await projectPublicUpdateFailureIdentifiers({
      check: finding.checkId,
      code: "doctor-failed",
    });
    const severity =
      finding.severity === "warning" || finding.severity === "info" ? finding.severity : "error";
    diagnostics.push(
      `Doctor lint ${severity} [${check}]: ${redactPublicSupportDiagnosticLine([finding.requirement, finding.message].filter(Boolean).join(": "), context)}`,
    );
  }
  // Reviewed identity facts also bind consent when the run ID stays the same.
  for (const [label, identity] of [
    ["Before", input.result.before],
    ["After", input.result.after],
  ] as const) {
    if (identity?.version) {
      diagnostics.push(
        `${label} version: ${isPublicReleaseVersion(identity.version) ? identity.version : "[redacted-version]"}`,
      );
    }
    if (identity?.sha) {
      diagnostics.push(`${label} sha: ${publicCommit(identity.sha)}`);
    }
  }
  if (input.result.after?.buildId) {
    diagnostics.push(`After build: ${publicBuildId(input.result.after.buildId)}`);
  }
  for (const step of selectUpdateFailureReportSteps(steps)) {
    const phase = sanitizeFactIdentifier(step.name, context);
    const signal =
      step.signal && Object.hasOwn(constants.signals, step.signal) ? step.signal : null;
    const termination = step.termination
      ? `, termination ${step.termination}${signal ? ` (${signal})` : ""}`
      : "";
    const message = [
      ...(step.failureFacts ?? []).flatMap((fact) => [fact.message, fact.code]),
      step.detail,
      step.stderrTail,
    ]
      .filter(Boolean)
      .join("\n");
    const facts = normalizeUpdateFailureFacts(step.failureFacts ?? [], context.env);
    const refused = PACKAGE_REFUSAL_CODES.some((code) => facts.some((f) => f.code === code));
    const npm = facts.find(
      (fact) => (fact.check === "npm" || fact.check === "bun") && fact.npmErrorCode,
    );
    const publicFacts = await Promise.all(
      facts.map(async (fact) => {
        const identifiers = await projectPublicUpdateFailureIdentifiers(fact);
        const affectedKey = fact.affectedKey
          ? redactPublicSupportConfigKey(fact.affectedKey, context.redactConfigPathSegment)
          : undefined;
        const issueKind = publicConfigIssueMessage({
          path: fact.affectedKey ?? "",
          message: fact.message ?? "",
        });
        const publicMessage =
          affectedKey &&
          (fact.code === "invalid-config" ||
            fact.code === "candidate-config-failed" ||
            issueKind !== "Invalid configuration field")
            ? issueKind
            : (updatePreflightDetailMessage(fact.code) ??
              redactPublicSupportDiagnosticLine(fact.message ?? "", context));
        return {
          ...identifiers,
          affectedKey,
          ...(fact.location ? { location: fact.location } : {}),
          ...(fact.destination ? { destination: fact.destination } : {}),
          ...(fact.leaseLoss ? { leaseLoss: fact.leaseLoss } : {}),
          ...(!refused ? { message: publicMessage } : {}),
        };
      }),
    );
    const diagnostic = refused
      ? "[redacted-diagnostic]"
      : npm
        ? [npm.npmErrorCode, publicNpmPackageSpec(npm.packageSpec)].filter(Boolean).join(" ")
        : truncateUtf8Prefix(
            [
              ...new Set(
                [
                  redactPublicSupportDiagnosticLine(message, context),
                  ...publicFacts
                    .filter((fact) => fact.message && fact.message !== "[redacted-diagnostic]")
                    .map(
                      (fact) =>
                        `${fact.affectedKey ? `${fact.affectedKey}: ` : ""}${fact.message}${fact.pluginId && fact.pluginId !== "[redacted-plugin]" ? `: ${fact.pluginId}` : ""}`,
                    ),
                ]
                  .flatMap((line) => line.split("; "))
                  .filter((line) => line && line !== "[redacted-diagnostic]"),
              ),
            ].join("; "),
            200,
          ) || "[redacted-diagnostic]";
    const exit = `exit ${step.exitCode ?? "unknown"}`;
    const publicDetail = diagnostic === "[redacted-diagnostic]" ? undefined : diagnostic;
    const detail = !publicDetail
      ? exit
      : step.exitCode == null
        ? publicDetail
        : `${exit} (${publicDetail})`;
    diagnostics.push(`Failed phase ${phase}: ${detail}${termination}`);
    diagnostics.push(...formatNpmFailureFacts(facts));
    diagnostics.push(
      ...publicFacts
        // Projection can rename the check; npm facts are already summarized above.
        .filter((_fact, index) => facts[index]?.check !== "npm" && facts[index]?.check !== "bun")
        .map(formatUpdateFailureFact),
    );
    if (
      !refused &&
      publicFacts.some(
        (fact, index) => facts[index]?.message && fact.message !== facts[index]?.message,
      )
    ) {
      diagnostics.push("Details retained locally in `openclaw update status --json`.");
    }
  }
  return diagnostics;
}

/** Builds the exact sanitized body the user must review before submission. */
export async function prepareUpdateFailureReport(
  request: UpdateFailureReportInput,
  options: { env?: NodeJS.ProcessEnv; stateDir?: string } = {},
): Promise<PreparedUpdateFailureReport> {
  if (!request.attemptId.trim()) {
    throw new Error("Update report attempt identity is required.");
  }
  if (classifyUpdateOutcome(request.result) !== "failed") {
    throw new Error("Only a final failed update can be reported.");
  }
  const recordedRun =
    request.recordedRun?.runId === request.attemptId ? request.recordedRun : undefined;
  const input = {
    ...request,
    recordedRun,
    result: {
      ...request.result,
      reason: request.result.reason ?? recordedRun?.reason ?? undefined,
      after: request.result.after ?? recordedRun?.after,
    },
  };
  const env = options.env ?? process.env;
  const stateDir = options.stateDir ?? resolveStateDir(env);
  const { buildConfigSchemaCore, classifyConfigSchemaPathSegment } =
    await import("../config/schema.js");
  const schema = buildConfigSchemaCore();
  const context: UpdateFailureReportContext = {
    env,
    stateDir,
    redactConfigPathSegment: (parentParts, segment) => {
      // Runtime admission reports the package's engine field, outside the config schema.
      if (
        (parentParts.length === 0 && segment === "engines") ||
        (parentParts.length === 1 && parentParts[0] === "engines" && segment === "node")
      ) {
        return segment;
      }
      const kind = classifyConfigSchemaPathSegment(schema, parentParts, segment);
      if (kind === "property" || kind === "array-index") {
        return segment;
      }
      return kind === "record-key" || kind === "invalid-record-key" ? "<id>" : "<key>";
    },
  };
  const version = sanitizeReportField(VERSION, context);
  const platform = sanitizeReportField(`${process.platform}/${process.arch}`, context);
  const target = resolveUpdateTarget(input, context);
  const steps = resolveFailedSteps(input);
  const phase = sanitizeFactIdentifier(steps.at(-1)?.name ?? "not-recorded", context);
  const projection = updateRunReportInputFromResult(input.result, recordedRun);
  const recovery = resolveRecoveryOutcome(projection, context);
  const rollback = input.result.rollbackOutcome ?? recordedRun?.verification?.rollbackOutcome;
  const action = recordedRun?.trigger ?? input.action;
  const installation = recordedRun?.target?.installationMethod;
  const verification =
    input.result.verification || recordedRun?.verification ? projection.verification : undefined;
  const identity = verification
    ? formatUpdateRunIdentity(verification, projection.after)
    : undefined;
  const currentHealth = verification
    ? await readUpdateRunReportHealth(verification, { env })
    : undefined;
  const warnings = [
    ...new Set([
      ...(await Promise.all(
        (input.result.postUpdate?.plugins?.warnings ?? []).slice(-3).map(async (warning) => {
          const { code, pluginId } = await projectPublicUpdateFailureIdentifiers({
            check: "plugin-convergence",
            code: warning.reason,
            pluginId: warning.pluginId,
          });
          const diagnostic = redactPublicSupportDiagnosticLine(
            [warning.errorCode, warning.message].filter(Boolean).join("\n"),
            context,
          );
          return `Plugin convergence (${code})${pluginId ? `; plugin ${pluginId}` : ""}: ${diagnostic}`;
        }),
      )),
      ...updateRunWarningMessages([
        ...(recordedRun?.steps ?? []),
        ...updateRunReportInputFromResult(input.result).steps,
      ])
        .slice(-3)
        .map((message) => redactPublicSupportDiagnosticLine(message, context)),
    ]),
  ];
  const bodyWithoutMarker = [
    "# OpenClaw update failure report",
    "",
    "This report was explicitly reviewed and confirmed in OpenClaw.",
    "",
    `- OpenClaw version: ${version}`,
    `- Platform: ${platform}`,
    `- Node version: ${sanitizeReportField(process.versions.node ?? "unknown", context)}`,
    ...(action
      ? [
          `- Update action: ${action === "cli" ? "CLI command: openclaw update" : action === "campaign" ? "automatic update campaign" : `Gateway RPC: update.run (${action})`}`,
        ]
      : []),
    ...(installation ? [`- Installation method: ${installation}`] : []),
    `- Update target: ${target}`,
    `- Failed phase: ${phase}`,
    ...(rollback
      ? [
          // The reason can carry a restore error's text; it stays in the local record.
          `- Rollback outcome: ${{ "not-needed": "not needed", "not-attempted": "not attempted", succeeded: "attempted; succeeded", failed: "attempted; failed" }[rollback.status]}`,
        ]
      : []),
    ...(recovery !== "not recorded" || !rollback ? [`- Recovery outcome: ${recovery}`] : []),
    ...(identity ? [`- Recorded verification: ${identity}`] : []),
    ...(currentHealth
      ? [
          `- ${formatUpdateRunCurrentHealth(
            currentHealth.kind === "responding"
              ? {
                  ...currentHealth,
                  version: redactPublicSupportVersion(currentHealth.version),
                }
              : currentHealth,
          )}`,
          "- Recovery and verification above describe the update attempt, not a current instruction to stop or restart the Gateway.",
        ]
      : []),
    ...(warnings.length ? ["", "## Warnings", "", ...warnings.map((line) => `- ${line}`)] : []),
    "",
    "## Bounded diagnostics",
    "",
    ...(await renderBoundedDiagnostics(input, context, steps)).map((line) => `- ${line}`),
    "",
  ].join("\n");
  const reconciliationMarker = `openclaw-update-report:${sha256Hex(`${input.attemptId}\0${bodyWithoutMarker}`)}`;
  const body = truncateUtf8Prefix(
    bodyWithoutMarker.replace(
      "This report was explicitly reviewed and confirmed in OpenClaw.\n",
      `This report was explicitly reviewed and confirmed in OpenClaw.\n\n<!-- ${reconciliationMarker} -->\n`,
    ),
    UPDATE_REPORT_BODY_MAX_BYTES,
  );
  const title = truncateUtf8Prefix(`Update failure: ${phase} (${version})`, 200).replace(
    /\s+/gu,
    " ",
  );
  const issue = prepareGithubIssue({ title, body });
  return {
    ...issue,
    attemptId: input.attemptId,
    previewDigest: sha256Hex(issue.body),
    savedReportPath: path.join(stateDir, "update-reports", `${sha256Hex(input.attemptId)}.md`),
    ...(issue.browserFallback.status === "available" ? { url: issue.browserFallback.url } : {}),
  };
}
