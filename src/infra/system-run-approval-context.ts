import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { nodeSkillDirectoryName } from "../shared/node-skill-constraints.js";
import type {
  AllowAlwaysPattern,
  ExecAsk,
  ExecSecurity,
  SystemRunApprovalPlan,
} from "./exec-approvals.js";
import { isShellWrapperExecutable, normalizeExecutableToken } from "./exec-wrapper-resolution.js";
import { isWindowsNodePlatform } from "./node-shell.js";
import { normalizeSystemRunApprovalPlan } from "./system-run-approval-plan.js";
import { resolveSystemRunCommandRequest } from "./system-run-command.js";
import {
  normalizeNonEmptyString,
  normalizeStringArray,
  readNonBlankString,
} from "./system-run-normalize.js";

const MAC_COMPANION_PROBE_TIMEOUT =
  "The macOS companion app check timed out before launch. Check that the app is responding and retry.";
const MAC_COMPANION_UNAVAILABLE =
  "The macOS companion app did not respond. Open the macOS companion app and retry.";
const MAC_COMPANION_UNANSWERED =
  "The macOS companion app did not answer the compatibility check. If you updated the node first, update the app too. Then retry the command.";

export function macCompanionProbeFailure(
  formats: { timedOut?: boolean; unanswered?: boolean } | null | undefined,
) {
  if (formats === null) {
    return { hint: MAC_COMPANION_UNAVAILABLE, flags: { appProbeUnavailable: true } };
  }
  if (formats?.timedOut) {
    return { hint: MAC_COMPANION_PROBE_TIMEOUT, flags: { appProbeTimedOut: true } };
  }
  if (formats?.unanswered) {
    return { hint: MAC_COMPANION_UNANSWERED, flags: { appProbeUnanswered: true } };
  }
  return undefined;
}

function parseMacCompanionSupport(raw: Record<string, unknown>) {
  if (raw.appProbeTimedOut === true) {
    return { companionRetryHint: MAC_COMPANION_PROBE_TIMEOUT };
  }
  if (raw.appProbeUnavailable === true) {
    return { companionRetryHint: MAC_COMPANION_UNAVAILABLE };
  }
  if (raw.appProbeUnanswered === true) {
    return { companionRetryHint: MAC_COMPANION_UNANSWERED };
  }
  return {
    appSupportsCwdArgvV2: raw.appSupportsCwdArgvV2 === true,
    appSupportsCallerAllowlist: raw.appSupportsCallerAllowlist === true,
  };
}

export function isStaticMacShellPayload(payload: string): boolean {
  return /^(?:[^\\'"$`*?[\]<>|&;\n{}()#~!]|\\[^\n]|'[^']*'|"(?:[^"\\$`]|\\[$`"\\])*")*$/u.test(
    payload,
  );
}

const MAC_DISPATCH_CARRIERS = new Set(
  "arch busybox bun bunx caffeinate chrt deno doas env flock ionice nice nohup npm npx pnpm sandbox-exec script setsid stdbuf sudo taskset time timeout toybox xcrun yarn".split(
    " ",
  ),
);

const MAC_INTERPRETERS = new Set(
  "awk bun deno find gawk gmake gsed lua make mawk nawk node nodejs osascript perl php pypy pypy3 python python2 python3 r rscript ruby sed xargs".split(
    " ",
  ),
);

export function isReusableMacTarget(...paths: (string | undefined)[]): boolean {
  return paths.every((name) => {
    if (!name) {
      return true;
    }
    const token = name
      .trim()
      .replace(/^.*[\\/]/su, "")
      .toLowerCase()
      .replace(/\.exe$/u, "");
    const unversioned = token.replace(/-?\d+(?:\.\d+)*$/u, "");
    return (
      !isShellWrapperExecutable(name) &&
      !MAC_DISPATCH_CARRIERS.has(normalizeExecutableToken(name)) &&
      !MAC_INTERPRETERS.has(token) &&
      !(unversioned.length >= 2 && MAC_INTERPRETERS.has(unversioned))
    );
  });
}

export type PreparedRunExecPolicy = {
  security: ExecSecurity;
  ask: ExecAsk;
  launcherSatisfied?: boolean;
};

export type NodeAllowAlwaysCoverage = {
  complete: boolean;
  patterns: AllowAlwaysPattern[];
  windowsScriptBinding?: string;
  dispatch?: { invocation: string; target: string; binding: string }[];
};

export type PreparedRunPayload = {
  plan: SystemRunApprovalPlan;
  legacyCwd?: "normalized" | "unconfirmed" | "full-only";
  execHost?: "app";
  appSupportsCwdArgvV2?: boolean;
  appSupportsCallerAllowlist?: boolean;
  companionRetryHint?: string;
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
    return {
      security,
      ask,
      ...(typeof raw.launcherSatisfied === "boolean"
        ? { launcherSatisfied: raw.launcherSatisfied }
        : {}),
    };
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

function resolveLegacyWorkdir(requested: string, platform?: string | null): string | undefined {
  if (requested.includes("\0")) {
    return undefined;
  }
  if (isWindowsNodePlatform(platform)) {
    const parts = requested.split(/[\\/]/u);
    const unc =
      parts[0] === "" &&
      parts[1] === "" &&
      [parts[2], parts[3]].every(
        (part) => part && part !== "." && part !== ".." && !/[<>:"|?*]/u.test(part),
      );
    return unc || /^[A-Za-z]:[\\/]/u.test(requested) ? path.win32.resolve(requested) : undefined;
  }
  return requested.startsWith("/") && (platform === "linux" || !requested.startsWith("//"))
    ? path.posix.resolve(requested)
    : undefined;
}

function matchRelativeWorkdir(
  requested: string,
  prepared: string,
  platform?: string | null,
): "parent" | "suffix" | null {
  const target = isWindowsNodePlatform(platform) ? path.win32 : path.posix;
  const drive = target.parse(requested).root;
  if (drive && prepared.slice(0, drive.length).toLowerCase() !== drive.toLowerCase()) {
    return null;
  }
  const parts = target
    .normalize(requested)
    .slice(drive.length)
    .split(target.sep)
    .filter((part) => part && part !== ".");
  const suffix = parts.filter((part) => part !== "..").join(target.sep);
  if (
    resolveLegacyWorkdir(prepared, platform) !== prepared ||
    (suffix && !prepared.endsWith(target.sep + suffix))
  ) {
    return null;
  }
  return parts.includes("..") ? "parent" : "suffix";
}

export function parsePreparedSystemRunPayload(
  raw: unknown,
  requestedArgv?: readonly string[],
  request?: {
    nodeId: string;
    workdir?: string;
    security: ExecSecurity;
    ask: ExecAsk;
    strictInlineEval?: boolean;
    platform?: string | null;
  },
): PreparedRunPayload | null {
  if (!isRecord(raw)) {
    return null;
  }
  const execPolicy = normalizePreparedRunExecPolicy(raw.execPolicy);
  const allowAlwaysCoverage = normalizeAllowAlwaysCoverage(raw.allowAlwaysCoverage);
  const plan = normalizeSystemRunApprovalPlan(raw.plan);
  if (!plan || allowAlwaysCoverage === null) {
    return null;
  }
  let legacyCwd: PreparedRunPayload["legacyCwd"];
  if (request?.workdir) {
    const { workdir, platform } = request;
    const { cwd } = plan;
    const skill = workdir.startsWith("node://");
    if (
      !cwd ||
      (skill &&
        (!nodeSkillDirectoryName(workdir, request.nodeId) ||
          resolveLegacyWorkdir(cwd, platform) !== cwd))
    ) {
      return null;
    }
    const resolution = raw.cwdResolution;
    if (resolution !== undefined) {
      if (
        !isRecord(resolution) ||
        resolution.requested !== workdir ||
        resolution.resolved !== cwd
      ) {
        return null;
      }
    } else if (!skill) {
      const target = isWindowsNodePlatform(platform) ? path.win32 : path.posix;
      const askEnabled =
        request.ask !== "off" || (execPolicy !== undefined && execPolicy.ask !== "off");
      const fullAccess =
        request.security === "full" &&
        execPolicy?.security === "full" &&
        request.ask !== "always" &&
        execPolicy.ask !== "always" &&
        !plan.mutableFileOperand;
      const resolved = resolveLegacyWorkdir(workdir, platform);
      const absoluteParent =
        target.isAbsolute(workdir) &&
        workdir.split(target === path.win32 ? /[\\/]/u : "/").includes("..");
      if (resolved === cwd) {
        if (absoluteParent) {
          legacyCwd = "normalized";
        }
      } else if (askEnabled && target === path.win32 && /^[\\/](?![\\/])/u.test(workdir)) {
        const drive = cwd.match(/^[A-Za-z]:/u)?.[0];
        if (!drive || resolveLegacyWorkdir(drive + workdir, platform) !== cwd) {
          return null;
        }
        legacyCwd = "unconfirmed";
      } else if ((askEnabled || request.strictInlineEval) && !target.isAbsolute(workdir)) {
        const match = matchRelativeWorkdir(workdir, cwd, platform);
        const fullOnly = match === "parent" || !askEnabled;
        if (!match || (fullOnly && !fullAccess)) {
          return null;
        }
        legacyCwd = fullOnly ? "full-only" : "unconfirmed";
      } else if (
        (platform === "linux" && cwd.startsWith("/run/") && resolved === `/var${cwd}`) ||
        ((platform === "darwin" || platform === "macos") &&
          resolved &&
          /^\/(?:tmp|var|etc)\//u.test(resolved) &&
          `/private${resolved}` === cwd)
      ) {
        if (platform === "linux" || absoluteParent) {
          legacyCwd = execPolicy?.security === "allowlist" ? "normalized" : "unconfirmed";
        }
      } else if (
        (absoluteParent || workdir !== cwd) &&
        !(
          !askEnabled &&
          !request.strictInlineEval &&
          fullAccess &&
          (path.posix.isAbsolute(cwd) || path.win32.isAbsolute(cwd))
        )
      ) {
        return null;
      }
    }
  }
  if (
    requestedArgv &&
    (requestedArgv.length !== plan.argv.length ||
      requestedArgv.some((arg, index) => arg !== plan.argv[index]) ||
      !resolveSystemRunCommandRequest({ command: plan.argv, rawCommand: plan.commandText }).ok)
  ) {
    return null;
  }
  return {
    plan,
    ...(legacyCwd ? { legacyCwd } : {}),
    ...(raw.execHost === "app" ? { execHost: raw.execHost, ...parseMacCompanionSupport(raw) } : {}),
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
