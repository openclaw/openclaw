import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { areDiagnosticsEnabledForProcess } from "../infra/diagnostic-events.js";
import {
  isIncognitoSessionKey,
  isValidAgentId,
  parseAgentSessionKey,
} from "../routing/session-key.js";
import { diagnosticLogger as diag } from "./diagnostic-runtime.js";

type SessionDiagnosticContext = {
  cronJobId?: string;
  cronRunId?: string;
  cronJobName?: string;
};

type SessionDiagnosticTarget = {
  sessionKey?: string;
};

async function withSessionDiagnosticContext(
  params: SessionDiagnosticTarget,
  consume: (context: SessionDiagnosticContext) => void,
): Promise<void> {
  const sessionKey = params.sessionKey?.trim();
  const parsed = parseAgentSessionKey(sessionKey);
  if (
    !sessionKey ||
    !parsed ||
    !isValidAgentId(parsed.agentId) ||
    isIncognitoSessionKey(sessionKey)
  ) {
    consume({});
    return;
  }
  const [kind, cronJobId, ...rest] = parsed.rest.split(":");
  const runIndex = rest.indexOf("run");
  const context: SessionDiagnosticContext =
    kind === "cron" && cronJobId
      ? { cronJobId, cronRunId: runIndex >= 0 ? rest[runIndex + 1] : undefined }
      : {};
  if (context.cronJobId) {
    try {
      const { prepareCronJobNameResolver } = await import("../cron/store/job-name.js");
      const resolveName = await prepareCronJobNameResolver([context.cronJobId]);
      context.cronJobName = resolveName(context.cronJobId);
    } catch {}
  }
  consume(context);
}

function formatSessionDiagnosticFields(context: SessionDiagnosticContext): string {
  const quote = (value: string) => {
    const oneLine = value.replace(/\s+/g, " ").trim();
    const bounded = oneLine.length > 140 ? `${truncateUtf16Safe(oneLine, 137)}...` : oneLine;
    return `"${bounded.replace(/["\\]/g, "\\$&")}"`;
  };
  return [
    context.cronJobId ? `cronJobId=${context.cronJobId}` : "",
    context.cronRunId ? `cronRunId=${context.cronRunId}` : "",
    context.cronJobName ? `cronJob=${quote(context.cronJobName)}` : "",
  ]
    .filter(Boolean)
    .join(" ");
}

export function logWithSessionDiagnosticContext(
  params: SessionDiagnosticTarget & {
    level: "debug" | "warn";
    format: (fields: string) => string;
  },
): Promise<void> | undefined {
  if (!areDiagnosticsEnabledForProcess() || !diag.isEnabled(params.level)) {
    return undefined;
  }
  return withSessionDiagnosticContext(params, (context) => {
    diag[params.level](params.format(formatSessionDiagnosticFields(context)));
  });
}
