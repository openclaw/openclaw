// Markdown debug report for one update run, built where the egress redactor can see the
// host's home and state directories. The Control UI previews it before the user copies it.
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { UpdateRunRecord } from "../../packages/gateway-protocol/src/schema/update-runs.js";
import { resolveStateDir } from "../config/paths.js";
import {
  redactSupportString,
  type SupportRedactionContext,
} from "../logging/diagnostic-support-redaction.js";
import { truncateUtf8Prefix } from "../utils/utf8-truncate.js";
import { VERSION } from "../version.js";
import { projectUpdateRunTiming, type UpdateRunSpan } from "./update-run-timing.js";

const UPDATE_RUN_DEBUG_REPORT_MAX_BYTES = 8 * 1024;
const STDERR_TAIL_MAX_CHARS = 2 * 1024;
const TRUNCATED = "[truncated]";

// Public package and source hosts help triage; any other host can name private infrastructure.
const PUBLIC_HOSTS: Record<string, true> = {
  "registry.npmjs.org": true,
  "github.com": true,
  "codeload.github.com": true,
};
const URL_HOST_RE = /\b([a-z][a-z0-9+.-]*:\/\/)((?:[^\s/@]*@)?)(\[[0-9a-f:.]+\]|[^\s/:?#@]+)/giu;
const IPV4_RE = /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/gu;
// Colon-separated hex groups; a "::" or all eight groups keeps times like 10:43:22 readable.
const IPV6_RE = /(?<![\w:])(?:[0-9a-f]{0,4}:){2,8}[0-9a-f]{0,4}(?![\w:])/giu;
// Resolver errors name the host without a URL.
const RESOLVER_HOST_RE = /\b(ENOTFOUND|EAI_AGAIN|getaddrinfo \w+) ([a-z0-9-]+(?:\.[a-z0-9-]+)+)/giu;

function redact(value: string, context: SupportRedactionContext): string {
  return redactSupportString(value, context, { maxLength: Number.MAX_SAFE_INTEGER })
    .replace(URL_HOST_RE, (match, scheme: string, userinfo: string, host: string) =>
      PUBLIC_HOSTS[host.toLowerCase()] ? match : `${scheme}${userinfo}<redacted-host>`,
    )
    .replace(RESOLVER_HOST_RE, "$1 <redacted-host>")
    .replace(IPV4_RE, "<redacted-ip>")
    .replace(IPV6_RE, (match) =>
      match.includes("::") || match.split(":").length >= 8 ? "<redacted-ip>" : match,
    );
}

function cell(value: string | number | null | undefined): string {
  return value === null || value === undefined || value === ""
    ? "—"
    : String(value)
        .replace(/\|/gu, "\\|")
        .replace(/[\r\n]+/gu, " ");
}

function spanMs(span: UpdateRunSpan): string {
  return span.state === "measured"
    ? String(span.ms)
    : span.state === "open"
      ? "open"
      : span.state === "skew"
        ? "— (clock skew)"
        : "—";
}

function fenced(text: string): string[] {
  const fence = text.includes("```") ? "````" : "```";
  return [fence, text, fence];
}

export function buildUpdateRunDebugReport(
  run: UpdateRunRecord,
  options: { env?: NodeJS.ProcessEnv; stateDir?: string } = {},
): string {
  const env = options.env ?? process.env;
  const context: SupportRedactionContext = {
    env,
    stateDir: options.stateDir ?? resolveStateDir(env),
  };
  const text = (value: string | null | undefined) =>
    value === null || value === undefined ? undefined : redact(value, context);
  const timing = projectUpdateRunTiming(run);
  const admission =
    run.admission?.checks ??
    run.origin.admission?.checks ??
    run.origin.candidateAdmission?.facts.checks ??
    [];
  const identity = (side: UpdateRunRecord["before"]) =>
    [side.version, side.sha?.slice(0, 12), side.buildId].map(text).filter(Boolean).join(" · ") ||
    "unknown";
  const head = [
    "## OpenClaw update debug report",
    "",
    `- Run ID: \`${run.runId}\``,
    `- Trigger: ${run.trigger}`,
    `- Phase: ${run.phase}`,
    `- Status: ${run.status}${run.reason ? ` (${text(run.reason)})` : ""}`,
    `- Before: ${identity(run.before)}`,
    `- After: ${identity(run.after)}`,
    `- Target: channel ${text(run.target.channel) ?? "unknown"}, kind ${run.target.kind ?? "unknown"}, installation method ${run.target.installationMethod ?? "unknown"}, version ${text(run.target.version ?? run.target.tag) ?? "unknown"}`,
    `- Updater: ${timing.updater === "release" ? "release-managed" : "in-place"}`,
    `- Admission checks: ${admission.length ? admission.map((check) => `${text(check.name)} ${check.status}`).join(", ") : "not recorded"}`,
    `- Gateway: OpenClaw ${VERSION}, ${process.platform}/${process.arch}, Node ${process.versions.node}`,
    `- Total ms: ${spanMs(timing.total)}`,
    `- Downtime ms: ${timing.downtime ? spanMs(timing.downtime) : "not recorded"}`,
    "",
    "| Step | Status | Duration ms | Exit code | Termination | Signal |",
    "| --- | --- | --- | --- | --- | --- |",
    ...[...timing.phases.flatMap((phase) => [phase, ...phase.children]), ...timing.unplaced].map(
      (timed) => {
        const step = run.steps.find((entry) => entry.step === timed.step);
        return `| ${cell(text(timed.step))} | ${timed.status} | ${spanMs(timed.span)} | ${cell(step?.exitCode)} | ${cell(step?.termination)} | ${cell(text(step?.signal))} |`;
      },
    ),
  ];
  const facts = run.steps.flatMap((step) =>
    (step.failureFacts ?? []).map((fact) =>
      [
        `- ${cell(text(step.step))}: ${cell(text(fact.code))}`,
        fact.message ? `message ${cell(text(fact.message))}` : "",
        fact.npmErrorCode ? `npm ${fact.npmErrorCode}` : "",
        fact.packageSpec ? `package ${cell(text(fact.packageSpec))}` : "",
        fact.pluginId ? `plugin ${cell(text(fact.pluginId))}` : "",
      ]
        .filter(Boolean)
        .join(", "),
    ),
  );
  if (facts.length) {
    head.push("", "### Failure facts", "", ...facts);
  }
  const fixed = head.join("\n");
  // Release-update failures persist their command output as the step's detail, not stderrTail.
  // Redact the whole output before cutting it: a cut can drop the scheme that marks a host.
  const tails = run.steps.flatMap((step) => {
    const output = (step.stderrTail?.trim() ? step.stderrTail : step.detail)?.trimEnd();
    return step.status === "failed" && output
      ? [
          {
            step: text(step.step) ?? step.step,
            tail: sliceUtf16Safe(redact(output, context), -STDERR_TAIL_MAX_CHARS),
          },
        ]
      : [];
  });
  // Newest output explains the failure; the oldest tails give up their bytes first.
  let budget = UPDATE_RUN_DEBUG_REPORT_MAX_BYTES - Buffer.byteLength(fixed) - 1;
  const blocks: string[] = [];
  for (const { step, tail } of tails.toReversed()) {
    const heading = `\n\n### stderr: ${step}\n\n`;
    const frame = Buffer.byteLength(heading + fenced("").join("\n")) + TRUNCATED.length + 2;
    if (budget <= frame) {
      blocks.unshift(`\n\n### stderr: ${step}\n\n${TRUNCATED}`);
      break;
    }
    const whole = Buffer.byteLength(tail) <= budget - frame;
    const body = whole
      ? tail
      : `${TRUNCATED}\n${sliceUtf16Safe(tail, -Math.max(0, budget - frame - TRUNCATED.length))}`;
    const block = heading + fenced(body).join("\n");
    blocks.unshift(block);
    budget -= Buffer.byteLength(block);
    if (!whole) {
      break;
    }
  }
  const report = `${fixed}${blocks.join("")}\n`;
  return Buffer.byteLength(report) <= UPDATE_RUN_DEBUG_REPORT_MAX_BYTES
    ? report
    : `${truncateUtf8Prefix(report, UPDATE_RUN_DEBUG_REPORT_MAX_BYTES - TRUNCATED.length - 1)}\n${TRUNCATED}`;
}
