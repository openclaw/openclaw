import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  AllowAlwaysPattern,
  ExecAsk,
  ExecSecurity,
  SystemRunApprovalPlan,
} from "./exec-approvals.js";
import { isShellWrapperExecutable, normalizeExecutableToken } from "./exec-wrapper-resolution.js";
import { normalizeSystemRunApprovalPlan } from "./system-run-approval-plan.js";
import { resolveSystemRunCommandRequest } from "./system-run-command.js";
import {
  normalizeNonEmptyString,
  normalizeStringArray,
  readNonBlankString,
} from "./system-run-normalize.js";

const SHELL_BUILTINS = new Set(
  ": . [ alias bg break builtin cd command continue echo eval exec exit export false fc fg getopts hash jobs kill printf pwd read readonly return set shift test times trap true type ulimit umask unalias unset wait".split(
    " ",
  ),
);

const BASH_BUILTINS = new Set(
  "bind caller compgen complete declare dirs disown enable help history let local logout popd pushd shopt source suspend typeset".split(
    " ",
  ),
);
const ZSH_BUILTINS = new Set(
  "autoload bindkey bye chdir declare dirs disable disown emulate enable float functions getln history integer let limit local log logout noglob popd print pushd pushln rehash sched setopt source suspend ttyctl typeset unfunction unhash unlimit unsetopt vared whence where which zcompile zle zmodload".split(
    " ",
  ),
);

const KSH_BUILTINS = new Set(
  "alarm disown enum hist let login newgrp print sleep typeset vmap vpath whence".split(" "),
);
const MKSH_BUILTINS = new Set(
  "bind global integer let local print realpath rename source suspend typeset whence".split(" "),
);
const FISH_BUILTINS = new Set(
  "abbr and argparse begin bind block breakpoint builtin case cd command commandline complete contains continue count disown echo else emit end eval exec exit false fg for function functions history if jobs math not or path printf pwd random read realpath return set set_color source status string switch test time true type ulimit wait while".split(
    " ",
  ),
);

export function isSystemRunShellBuiltin(
  token: string,
  shell: string,
  mac: boolean,
  resolvedShell?: string,
): boolean | null {
  const name = normalizeExecutableToken(shell);
  if (name === "fish") {
    return FISH_BUILTINS.has(token);
  }
  if (SHELL_BUILTINS.has(token)) {
    return true;
  }
  if (name === "mksh") {
    return MKSH_BUILTINS.has(token);
  }
  if (name === "ksh") {
    if (KSH_BUILTINS.has(token) && !MKSH_BUILTINS.has(token) && resolvedShell !== "/bin/ksh") {
      return null;
    }
    return KSH_BUILTINS.has(token);
  }
  if (name === "bash" && ["mapfile", "readarray", "compopt"].includes(token)) {
    if (!mac) {
      return true;
    }
    if (resolvedShell === "/bin/bash") {
      return false;
    }
    if (!resolvedShell) {
      return shell !== "/bin/bash";
    }
    const version = /^\/(?:opt\/homebrew|usr\/local)\/Cellar\/bash\/(\d+)\.[^/]+\/bin\/bash$/u.exec(
      resolvedShell,
    );
    return version ? Number(version[1]) >= 4 : null;
  }
  if (name === "bash" || (mac && name === "sh")) {
    return BASH_BUILTINS.has(token);
  }
  return name === "zsh" && ZSH_BUILTINS.has(token);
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

type PreparedRunPayload = {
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

export function parsePreparedSystemRunPayload(
  raw: unknown,
  requestedArgv?: readonly string[],
  requestedCwd?: string,
): PreparedRunPayload | null {
  if (!isRecord(raw)) {
    return null;
  }
  const execPolicy = normalizePreparedRunExecPolicy(raw.execPolicy);
  const allowAlwaysCoverage = normalizeAllowAlwaysCoverage(raw.allowAlwaysCoverage);
  const plan = normalizeSystemRunApprovalPlan(raw.plan);
  if (
    !plan ||
    allowAlwaysCoverage === null ||
    (requestedCwd &&
      requestedCwd !== plan.cwd &&
      (!plan.cwd ||
        !isRecord(raw.cwdResolution) ||
        raw.cwdResolution.requested !== requestedCwd ||
        raw.cwdResolution.resolved !== plan.cwd)) ||
    (requestedArgv &&
      (requestedArgv.length !== plan.argv.length ||
        requestedArgv.some((arg, index) => arg !== plan.argv[index]) ||
        !resolveSystemRunCommandRequest({ command: plan.argv, rawCommand: plan.commandText }).ok))
  ) {
    return null;
  }
  return {
    plan,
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
