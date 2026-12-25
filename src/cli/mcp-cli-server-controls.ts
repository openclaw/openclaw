import { parseStrictFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asNullableRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeStringifiedOptionalString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeCsvOrLooseStringList } from "@openclaw/normalization-core/string-normalization";

export type McpServerControlOptions = {
  auth?: string;
  oauthScope?: string;
  oauthRedirectUrl?: string;
  oauthClientMetadataUrl?: string;
  include?: string;
  exclude?: string;
  timeout?: string;
  connectTimeout?: string;
  parallel?: boolean;
  approval?: string;
  sslVerify?: string;
  clientCert?: string;
  clientKey?: string;
  probe?: boolean;
  clearTools?: boolean;
  clearTimeouts?: boolean;
  clearAuth?: boolean;
  clearTls?: boolean;
};

const BLANK_TOOL_FILTER_MESSAGE =
  "Use --clear or --clear-tools to remove the tool filter, or pass tool names/globs.";

function isBlankToolFilterValue(value: string | undefined): boolean {
  return value !== undefined && normalizeCsvOrLooseStringList(value).length === 0;
}

export function parseCsvList(value: string | undefined, label: string): string[] | undefined {
  if (isBlankToolFilterValue(value)) {
    throw new Error(`${label} must not be blank. ${BLANK_TOOL_FILTER_MESSAGE}`);
  }
  return value === undefined ? undefined : normalizeCsvOrLooseStringList(value);
}

export function setOptionalField(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  if (value !== undefined) {
    target[key] = value;
  }
}

export function applyMcpServerControls(
  server: Record<string, unknown>,
  opts: McpServerControlOptions,
  fail: (message: string) => never,
): void {
  if (isBlankToolFilterValue(opts.include)) {
    fail(`--include must not be blank. ${BLANK_TOOL_FILTER_MESSAGE}`);
  }
  if (isBlankToolFilterValue(opts.exclude)) {
    fail(`--exclude must not be blank. ${BLANK_TOOL_FILTER_MESSAGE}`);
  }
  const include =
    opts.include === undefined ? undefined : normalizeCsvOrLooseStringList(opts.include);
  const exclude =
    opts.exclude === undefined ? undefined : normalizeCsvOrLooseStringList(opts.exclude);
  if (opts.clearTools) {
    delete server.toolFilter;
  }
  if (include || exclude) {
    server.toolFilter = {
      ...asRecord(server.toolFilter),
      ...(include ? { include } : {}),
      ...(exclude ? { exclude } : {}),
    };
  }
  if (opts.clearTimeouts) {
    delete server.requestTimeoutMs;
    delete server.connectionTimeoutMs;
  }
  for (const [option, field, label] of [
    ["timeout", "requestTimeoutMs", "--timeout"],
    ["connectTimeout", "connectionTimeoutMs", "--connect-timeout"],
  ] as const) {
    const value = opts[option];
    if (value === undefined) {
      continue;
    }
    const seconds = parseStrictFiniteNumber(value);
    if (seconds === undefined || seconds <= 0) {
      fail(`${label} must be a positive number.`);
    }
    server[field] = seconds * 1_000;
  }
  if (opts.parallel === true) {
    server.supportsParallelToolCalls = true;
  } else if (opts.parallel === false) {
    delete server.supportsParallelToolCalls;
    delete server.supports_parallel_tool_calls;
  }
  const approval = opts.approval;
  if (approval !== undefined) {
    const approvalMode = normalizeLowercaseStringOrEmpty(approval);
    if (approvalMode !== "auto" && approvalMode !== "prompt" && approvalMode !== "approve") {
      fail('--approval must be "auto", "prompt", or "approve".');
    }
    server.codex = { ...asRecord(server.codex), defaultToolsApprovalMode: approvalMode };
  }
}

export function applyMcpHttpControls(
  server: Record<string, unknown>,
  opts: McpServerControlOptions,
  fail: (message: string) => never,
): void {
  if (opts.clearAuth) {
    delete server.auth;
    delete server.oauth;
  }
  const auth = normalizeLowercaseStringOrEmpty(normalizeStringifiedOptionalString(opts.auth) ?? "");
  if (auth && auth !== "oauth") {
    fail('Invalid --auth value. Use "oauth".');
  }
  if (auth) {
    server.auth = auth;
  }
  const oauth: Record<string, string> = {};
  for (const [field, input] of [
    ["scope", opts.oauthScope],
    ["redirectUrl", opts.oauthRedirectUrl],
    ["clientMetadataUrl", opts.oauthClientMetadataUrl],
  ] as const) {
    const value = input?.trim();
    if (value) {
      oauth[field] = value;
    }
  }
  if (Object.keys(oauth).length > 0) {
    server.oauth = { ...asRecord(server.oauth), ...oauth };
  }
  if (opts.clearTls) {
    for (const field of [
      "sslVerify",
      "ssl_verify",
      "clientCert",
      "client_cert",
      "clientKey",
      "client_key",
    ]) {
      delete server[field];
    }
  }
  if (opts.sslVerify !== undefined) {
    const sslVerify = normalizeLowercaseStringOrEmpty(opts.sslVerify);
    if (sslVerify !== "true" && sslVerify !== "false") {
      fail("--ssl-verify must be true or false.");
    }
    server.sslVerify = sslVerify === "true";
  }
  setOptionalField(server, "clientCert", readNonBlankString(opts.clientCert));
  setOptionalField(server, "clientKey", readNonBlankString(opts.clientKey));
}

export function applyMcpConfigureControls(
  server: Record<string, unknown>,
  opts: McpServerControlOptions & { enable?: boolean; disable?: boolean },
  fail: (message: string) => never,
): Record<string, unknown> {
  const next = { ...server };
  if (opts.enable) {
    delete next.enabled;
  }
  if (opts.disable) {
    next.enabled = false;
  }
  applyMcpServerControls(next, opts, fail);
  applyMcpHttpControls(next, opts, fail);
  return next;
}
