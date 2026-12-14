import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import type { DedupeCache } from "../infra/dedupe.js";
import { formatConfigIssueLines } from "./issue-format.js";
import type { ConfigFileSnapshot, ConfigValidationIssue } from "./types.js";

export function isConfigReadFailure(
  snapshot: Pick<ConfigFileSnapshot, "issues" | "readError">,
): boolean {
  return Boolean(
    snapshot.readError || snapshot.issues.some((issue) => issue.errorCode === "CONFIG_READ_FAILED"),
  );
}

export function configFailureHeading(
  snapshot: Pick<ConfigFileSnapshot, "issues" | "readError">,
): string {
  return isConfigReadFailure(snapshot)
    ? "OpenClaw config could not be read"
    : "OpenClaw config is invalid";
}

export function formatInvalidConfigDetails(issues: ConfigValidationIssue[]): string {
  return formatConfigIssueLines(issues, "-", { normalizeRoot: true }).join("\n");
}

type InvalidConfigError = Error & {
  code: "INVALID_CONFIG";
  details?: string;
  recovery?: "doctor" | "manual";
  diagnosticEmitted?: boolean;
};

export function createInvalidConfigError(
  configPath: string,
  details: string,
  options: { recovery?: "doctor" | "manual" } = {},
): InvalidConfigError {
  return Object.assign(new Error(`Invalid config at ${configPath}:\n${details}`), {
    name: "InvalidConfigError",
    code: "INVALID_CONFIG" as const,
    details,
    recovery: options.recovery ?? "doctor",
    diagnosticEmitted: false,
  });
}

export function isInvalidConfigError(err: unknown): err is InvalidConfigError {
  return extractErrorCode(err) === "INVALID_CONFIG";
}

export function isDoctorRecoverableInvalidConfigError(err: unknown): boolean {
  return isInvalidConfigError(err) && err.recovery !== "manual";
}

export function createConfigReadError(
  snapshot: Pick<ConfigFileSnapshot, "path" | "issues">,
  details = formatInvalidConfigDetails(snapshot.issues),
): Error {
  const issue: (ConfigValidationIssue & ErrorOptions) | undefined = snapshot.issues.find(
    (candidate) => candidate.errorCode === "CONFIG_READ_FAILED",
  );
  return Object.assign(
    new Error(`Config could not be read at ${snapshot.path}:\n${details}`, { cause: issue?.cause }),
    { code: "CONFIG_READ_FAILED" },
  );
}

export function throwInvalidConfig(params: {
  configPath: string;
  issues: ConfigValidationIssue[];
  logger: Pick<typeof console, "error">;
  loggedConfigPaths: DedupeCache;
}): never {
  const details = formatInvalidConfigDetails(params.issues);
  const error = createInvalidConfigError(params.configPath, details);
  if (!params.loggedConfigPaths.peek(error.message)) {
    params.logger.error(terminalText`Invalid config at ${params.configPath}:\n` + details);
  }
  params.loggedConfigPaths.check(error.message);
  error.diagnosticEmitted = true;
  throw error;
}
