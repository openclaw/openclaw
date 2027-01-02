import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  AllowAlwaysPattern,
  ExecAsk,
  ExecSecurity,
  SystemRunApprovalPlan,
} from "./exec-approvals.js";
import { normalizeSystemRunApprovalPlan } from "./system-run-approval-plan.js";
import { resolveSystemRunCommandRequest } from "./system-run-command.js";
import {
  normalizeNonEmptyString,
  normalizeStringArray,
  readNonBlankString,
} from "./system-run-normalize.js";

export type PreparedRunExecPolicy = {
  security: ExecSecurity;
  ask: ExecAsk;
};

export type NodeAllowAlwaysCoverage = {
  complete: boolean;
  patterns: AllowAlwaysPattern[];
  windowsScriptBinding?: string;
  dispatch?: { invocation: string; target: string; binding: string }[];
};

type PreparedRunPayload = {
  wholeLoginAllowed?: true;
  loginInlineEval?: boolean;
  pty?: true;
  oneShotDirectory?: true;
  loginRule?: {
    id: string;
    binding: string;
    active: boolean;
    unique: boolean;
    scriptPath?: string;
  };
  plan: SystemRunApprovalPlan;
  execHost?: "app";
  appSupportsCwdArgvV2?: boolean;
  execPolicy?: PreparedRunExecPolicy;
  allowAlwaysCoverage?: NodeAllowAlwaysCoverage;
};

type SystemRunApprovalRuntimeContext =
  | {
      ok: true;
      plan: SystemRunApprovalPlan | null;
      argv: string[];
      cwd: string | null;
      agentId: string | null;
      sessionKey: string | null;
      commandText: string;
    }
  | {
      ok: false;
      message: string;
      details?: Record<string, unknown>;
    };

function normalizePreparedRunExecPolicy(raw: unknown): PreparedRunExecPolicy | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const { security, ask } = raw;
  if (
    (security === "deny" || security === "allowlist" || security === "full") &&
    (ask === "off" || ask === "on-miss" || ask === "always")
  ) {
    return { security, ask };
  }
  return undefined;
}

function normalizeAllowAlwaysCoverage(raw: unknown): NodeAllowAlwaysCoverage | null | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.patterns)) {
    return isRecord(raw) && "dispatch" in raw ? null : undefined;
  }
  const { windowsScriptBinding } = raw;
  if (windowsScriptBinding !== undefined && typeof windowsScriptBinding !== "string") {
    return { complete: false, patterns: [] };
  }
  const patterns = raw.patterns.flatMap((entry): AllowAlwaysPattern[] => {
    if (!isRecord(entry)) {
      return [];
    }
    const pattern = normalizeNonEmptyString(entry.pattern);
    if (!pattern) {
      return [];
    }
    const argPattern = normalizeNonEmptyString(entry.argPattern);
    return [{ pattern, ...(argPattern ? { argPattern } : {}) }];
  });
  const result: NodeAllowAlwaysCoverage = {
    complete: raw.complete === true,
    patterns,
    ...(windowsScriptBinding !== undefined ? { windowsScriptBinding } : {}),
  };
  if ("dispatch" in raw) {
    if (
      !Array.isArray(raw.dispatch) ||
      !raw.dispatch.length ||
      patterns.length !== raw.patterns.length
    ) {
      return null;
    }
    result.dispatch = [];
    const validPath = (value: unknown): value is string =>
      typeof value === "string" &&
      path.posix.isAbsolute(value) &&
      !value.includes("\0") &&
      path.posix.normalize(value) === value &&
      value.trim() === value;
    for (const entry of raw.dispatch) {
      if (
        !isRecord(entry) ||
        !validPath(entry.invocation) ||
        !validPath(entry.target) ||
        typeof entry.binding !== "string" ||
        !/^[a-f0-9]{64}$/.test(entry.binding)
      ) {
        return null;
      }
      result.dispatch.push({
        invocation: entry.invocation,
        target: entry.target,
        binding: entry.binding,
      });
    }
  }
  return result;
}

export function parsePreparedSystemRunPayload(raw: unknown): PreparedRunPayload | null {
  if (!isRecord(raw)) {
    return null;
  }
  const { loginRule } = raw;
  const execPolicy = normalizePreparedRunExecPolicy(raw.execPolicy);
  const allowAlwaysCoverage = normalizeAllowAlwaysCoverage(raw.allowAlwaysCoverage);
  const plan = normalizeSystemRunApprovalPlan(raw.plan);
  if (!plan || allowAlwaysCoverage === null) {
    return null;
  }
  return {
    plan,
    ...(plan.loginOperation && typeof raw.loginInlineEval === "boolean"
      ? { loginInlineEval: raw.loginInlineEval }
      : {}),
    ...(plan.loginOperation && raw.pty === true ? { pty: true as const } : {}),
    ...(plan.loginOperation && raw.oneShotDirectory === true
      ? { oneShotDirectory: true as const }
      : {}),
    ...(plan.loginOperation && raw.execHost !== "app" && raw.wholeLoginAllowed === true
      ? { wholeLoginAllowed: true as const }
      : {}),
    ...(plan.loginOperation &&
    isRecord(loginRule) &&
    typeof loginRule.id === "string" &&
    loginRule.id.length > 0 &&
    typeof loginRule.binding === "string" &&
    /^[a-f0-9]{64}$/u.test(loginRule.binding) &&
    typeof loginRule.active === "boolean"
      ? {
          loginRule: {
            id: loginRule.id,
            binding: loginRule.binding,
            active: loginRule.active,
            unique: loginRule.unique === true,
            ...(typeof loginRule.scriptPath === "string" && loginRule.scriptPath
              ? { scriptPath: loginRule.scriptPath }
              : {}),
          },
        }
      : {}),
    ...(raw.execHost === "app"
      ? {
          execHost: raw.execHost,
          appSupportsCwdArgvV2: raw.appSupportsCwdArgvV2 === true,
        }
      : {}),
    ...(execPolicy ? { execPolicy } : {}),
    ...(allowAlwaysCoverage ? { allowAlwaysCoverage } : {}),
  };
}

export function resolveSystemRunApprovalRequestContext(params: {
  host?: unknown;
  command?: unknown;
  commandArgv?: unknown;
  systemRunPlan?: unknown;
  cwd?: unknown;
  agentId?: unknown;
  sessionKey?: unknown;
}) {
  const host = normalizeNonEmptyString(params.host) ?? "";
  const normalizedPlan =
    host === "node" ? normalizeSystemRunApprovalPlan(params.systemRunPlan) : null;
  const fallbackArgv = normalizeStringArray(params.commandArgv);
  const fallbackCommand = typeof params.command === "string" ? params.command : "";
  const commandText = normalizedPlan?.commandText ?? fallbackCommand;
  const preview = normalizedPlan
    ? (normalizedPlan.commandPreview ?? normalizeNonEmptyString(fallbackCommand))
    : null;
  const commandPreview = preview && preview !== commandText ? preview : null;
  const cwd = normalizedPlan?.cwd ?? readNonBlankString(params.cwd) ?? null;
  const agentId = normalizedPlan?.agentId ?? normalizeNonEmptyString(params.agentId);
  const sessionKey = normalizedPlan?.sessionKey ?? normalizeNonEmptyString(params.sessionKey);
  const plan = normalizedPlan
    ? { ...normalizedPlan, commandPreview, cwd, agentId, sessionKey }
    : null;
  return {
    plan,
    commandArgv: plan?.argv ?? (fallbackArgv.length > 0 ? fallbackArgv : undefined),
    commandText,
    commandPreview,
    cwd,
    agentId,
    sessionKey,
  };
}

export function resolveSystemRunApprovalRuntimeContext(params: {
  plan?: unknown;
  command?: unknown;
  rawCommand?: unknown;
  cwd?: unknown;
  agentId?: unknown;
  sessionKey?: unknown;
}): SystemRunApprovalRuntimeContext {
  const normalizedPlan = normalizeSystemRunApprovalPlan(params.plan ?? null);
  if (normalizedPlan) {
    return {
      ok: true,
      plan: normalizedPlan,
      argv: [...normalizedPlan.argv],
      cwd: normalizedPlan.cwd,
      agentId: normalizedPlan.agentId,
      sessionKey: normalizedPlan.sessionKey,
      commandText: normalizedPlan.commandText,
    };
  }
  const command = resolveSystemRunCommandRequest({
    command: params.command,
    rawCommand: params.rawCommand,
  });
  if (!command.ok) {
    return { ok: false, message: command.message, details: command.details };
  }
  return {
    ok: true,
    plan: null,
    argv: command.argv,
    cwd: readNonBlankString(params.cwd) ?? null,
    agentId: normalizeNonEmptyString(params.agentId),
    sessionKey: normalizeNonEmptyString(params.sessionKey),
    commandText: command.commandText,
  };
}
