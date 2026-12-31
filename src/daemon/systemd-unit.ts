import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { escape as escapeGlob } from "minimatch";
import { GATEWAY_SERVICE_STOP_TIMEOUT_MS } from "../infra/gateway-shutdown-budget.js";
import { scanArgsPreservingQuotes, splitArgsPreservingQuotes } from "./arg-split.js";
import type { GatewayServiceRenderArgs } from "./service-types.js";

const SYSTEMD_LINE_BREAKS = /[\r\n]/;

export function preserveSystemdUnitPolicy(
  generated: string,
  previous: string,
  keys: readonly string[] = [],
  options: { preserveExecDelegation?: boolean } = {},
): string {
  const policyKeys = options.preserveExecDelegation
    ? [...keys, "Service.Delegate", "Service.DelegateSubgroup"]
    : keys;
  if (!policyKeys.length) {
    return generated;
  }
  const keyedLines = (content: string) => {
    let section = "";
    return splitSystemdLogicalLines(content).map((line) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        section = trimmed.slice(1, -1);
      }
      const separator = trimmed.indexOf("=");
      return { line, key: separator < 0 ? "" : `${section}.${trimmed.slice(0, separator).trim()}` };
    });
  };
  const installed = keyedLines(previous);
  const retained = new Map(
    policyKeys.map((key) => [key, installed.filter((line) => line.key === key)]),
  );
  const copied = new Set<string>();
  return `${keyedLines(generated)
    .flatMap(({ line, key }) => {
      const original = retained.get(key);
      if (!original) {
        return [line];
      }
      if (!original.length) {
        if (options.preserveExecDelegation && key.startsWith("Service.Delegate")) {
          return [];
        }
        throw new Error(`Custom systemd policy ${key} disappeared before publication.`);
      }
      if (copied.has(key)) {
        return [];
      }
      copied.add(key);
      return original.map((entry) => entry.line);
    })
    .join("\n")
    .trimEnd()}\n`;
}

export const SYSTEMD_FIXED_POLICY: Readonly<Record<string, string>> = {
  "Unit.After": "network-online.target",
  "Unit.Wants": "network-online.target",
  "Unit.StartLimitBurst": "10",
  "Unit.StartLimitIntervalSec": "300",
  "Service.Restart": "always",
  "Service.RestartSec": "5",
  "Service.RestartPreventExitStatus": "78",
  "Service.TimeoutStopSec": String(GATEWAY_SERVICE_STOP_TIMEOUT_MS / 1_000),
  "Service.TimeoutStartSec": "30",
  "Service.SuccessExitStatus": "0 143",
  "Service.OOMPolicy": "continue",
  "Service.KillMode": "mixed",
  "Service.Delegate": "yes",
  "Service.DelegateSubgroup": "gateway",
  "Install.WantedBy": "default.target",
};

function renderFixedPolicy(section: string, nodeService = false): string[] {
  return Object.entries(SYSTEMD_FIXED_POLICY)
    .filter(
      ([key]) =>
        key.startsWith(`${section}.`) && !(nodeService && key.startsWith("Service.Delegate")),
    )
    .map(([key, value]) => `${key.slice(section.length + 1)}=${value}`);
}

export function refreshSystemdUnitPolicy(content: string): string {
  const lines: string[] = [];
  const sections = new Set<string>();
  let section = "";
  for (const raw of splitSystemdLogicalLines(content)) {
    const line = raw.trim();
    if (line.startsWith("[") && line.endsWith("]")) {
      lines.push(...renderFixedPolicy(section));
      section = line.slice(1, -1);
      sections.add(section);
    }
    const separator = line.indexOf("=");
    if (
      separator > 0 &&
      Object.hasOwn(SYSTEMD_FIXED_POLICY, `${section}.${line.slice(0, separator).trim()}`)
    ) {
      continue;
    }
    lines.push(raw);
  }
  lines.push(...renderFixedPolicy(section));
  for (const name of new Set(Object.keys(SYSTEMD_FIXED_POLICY).map((key) => key.split(".")[0]!))) {
    if (!sections.has(name)) {
      lines.push(`[${name}]`, ...renderFixedPolicy(name));
    }
  }
  return preserveSystemdUnitPolicy(`${lines.join("\n").trimEnd()}\n`, content, [], {
    preserveExecDelegation: true,
  });
}

function assertNoSystemdLineBreaks(value: string, label: string): void {
  if (SYSTEMD_LINE_BREAKS.test(value)) {
    throw new Error(`${label} cannot contain CR or LF characters.`);
  }
}

function systemdEscapeArg(value: string): string {
  assertNoSystemdLineBreaks(value, "Systemd unit values");
  if (value.length > 0 && !/[\s"'\\]/.test(value)) {
    return value;
  }
  const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return `"${escaped}"`;
}

function renderEnvLines(env: Record<string, string | undefined> | undefined): string[] {
  if (!env) {
    return [];
  }
  const entries = Object.entries(env).filter(
    ([key, value]) =>
      typeof value === "string" &&
      (value.trim() || key === "NODE_OPTIONS" || key === "MALLOC_ARENA_MAX"),
  );
  return entries.map(([key, value]) => {
    const rawValue = value ?? "";
    assertNoSystemdLineBreaks(key, "Systemd environment variable names");
    assertNoSystemdLineBreaks(rawValue, "Systemd environment variable values");
    const assignment = `${key}=${rawValue.trim()}`.replaceAll("%", "%%");
    return `Environment=${systemdEscapeArg(assignment)}`;
  });
}

export function renderSystemdEnvironmentFile(entry: string): string {
  assertNoSystemdLineBreaks(entry, "Systemd EnvironmentFile values");
  return `-${escapeGlob(entry).replaceAll("%", "%%")}`;
}

export function buildSystemdUnit({
  description,
  programArguments,
  workingDirectory,
  environment,
  environmentFiles,
}: GatewayServiceRenderArgs): string {
  const execStart = renderSystemdExecStart(programArguments);
  const descriptionValue = description?.trim() || "OpenClaw Gateway";
  assertNoSystemdLineBreaks(descriptionValue, "Systemd Description");
  const descriptionLine = `Description=${descriptionValue}`;
  if (workingDirectory) {
    assertNoSystemdLineBreaks(workingDirectory, "Systemd WorkingDirectory");
    const lastComponent = workingDirectory
      .split("/")
      .findLast((part) => part !== "" && part !== ".");
    if (lastComponent && /[ \t]$/u.test(lastComponent)) {
      throw new Error(
        "Systemd WorkingDirectory cannot end in spaces or tabs; choose a directory without trailing whitespace.",
      );
    }
  }
  const workingDirPath = workingDirectory?.replace(/\\$/u, "$&/.");
  const workingDirLine = workingDirPath
    ? `WorkingDirectory=${workingDirPath.replaceAll("%", "%%")}`
    : null;
  const envLines = renderEnvLines(environment);
  return [
    "[Unit]",
    descriptionLine,
    ...renderFixedPolicy("Unit"),
    "",
    "[Service]",
    `ExecStart=${execStart}`,
    ...renderFixedPolicy("Service", environment?.OPENCLAW_SERVICE_KIND === "node"),
    workingDirLine,
    ...normalizeStringEntries(environmentFiles).map(
      (entry) => `EnvironmentFile=${renderSystemdEnvironmentFile(entry)}`,
    ),
    ...envLines,
    "",
    "[Install]",
    ...renderFixedPolicy("Install"),
    "",
  ]
    .filter((line) => line !== null)
    .join("\n");
}

function renderSystemdExecStart(programArguments: readonly string[]): string {
  return programArguments
    .map((argument) => systemdEscapeArg(argument.replaceAll("%", "%%")))
    .join(" ");
}

/**
 * Replaces the effective [Service] ExecStart of an operator-edited unit. Every other line, and each
 * original argument token whose expanded value is unchanged, stays byte-for-byte.
 */
export function replaceSystemdServiceExecStart(
  content: string,
  programArguments: readonly string[],
  expand: (word: string) => string,
): string {
  // Splice only the physical lines of the last [Service] ExecStart; continuations, comments and
  // line endings elsewhere stay byte-for-byte.
  const lines = content.split("\n");
  const at = (index: number) => lines[index] ?? "";
  let section = "";
  let span: [number, number, string] | undefined;
  for (let index = 0; index < lines.length; index++) {
    const trimmed = at(index).trim();
    let end = index;
    while (
      !/^[#;]/u.test(trimmed) &&
      /(?:^|[^\\])(?:\\\\)*\\\r?$/u.test(at(end)) &&
      end + 1 < lines.length
    ) {
      end++;
      while (/^\s*[#;]/u.test(at(end)) && end + 1 < lines.length) {
        end++;
      }
    }
    // Match on the logical line, exactly as the command reader does.
    const logical = (
      splitSystemdLogicalLines(lines.slice(index, end + 1).join("\n"))[0] ?? ""
    ).trim();
    if (trimmed.startsWith("[")) {
      section = trimmed;
    } else if (section === "[Service]" && /^ExecStart[ \t]*=/u.test(logical)) {
      span = [index, end, logical];
    }
    index = end;
  }
  if (!span) {
    throw new Error("The edited service definition has no [Service] ExecStart to update.");
  }
  const eol = at(span[1]).endsWith("\r") ? "\r" : "";
  const logical = span[2];
  const value = logical.slice(logical.indexOf("=") + 1).trim();
  const tokens = parseSystemdExecStartTokens(value);
  const kept = programArguments.map((argument, index) => {
    const token = tokens[index];
    return token !== undefined && expand(token.value) === argument
      ? token.raw
      : renderSystemdExecStart([argument]);
  });
  lines.splice(span[0], span[1] - span[0] + 1, `ExecStart=${kept.join(" ")}${eol}`);
  return lines.join("\n");
}

function parseSystemdExecStartTokens(value: string) {
  return scanArgsPreservingQuotes(value, {
    escapeMode: "backslash-c-unescape",
    quoteChars: ['"', "'"],
    quoteStart: "anywhere",
  });
}

export function parseSystemdExecStart(value: string): string[] {
  return parseSystemdExecStartTokens(value).map((token) => token.value);
}

export function splitSystemdEnvironmentWords(value: string): string[] {
  return splitArgsPreservingQuotes(value, {
    escapeMode: "backslash",
    quoteChars: ['"', "'"],
    quoteStart: "item-start",
  });
}

export function parseSystemdEnvAssignments(raw: string): Array<{ key: string; value: string }> {
  return splitSystemdEnvironmentWords(raw).flatMap((entry) => {
    const assignment = entry.trim();
    const separator = assignment.indexOf("=");
    return separator <= 0
      ? []
      : [{ key: assignment.slice(0, separator).trim(), value: assignment.slice(separator + 1) }];
  });
}

export function parseSystemdInlineEnvironment(content: string): Record<string, string> {
  let environment: Record<string, string> = {};
  let section = "";
  for (const rawLine of splitSystemdLogicalLines(content)) {
    const line = rawLine.trim();
    const separator = line.indexOf("=");
    if (line.startsWith("[")) {
      section = line;
    } else if (
      section === "[Service]" &&
      separator > 0 &&
      line.slice(0, separator).trim() === "Environment"
    ) {
      const value = line.slice(separator + 1);
      if (!value.trim()) {
        environment = {};
      }
      for (const assignment of parseSystemdEnvAssignments(value)) {
        environment[assignment.key] = assignment.value;
      }
    }
  }
  return environment;
}

export function splitSystemdLogicalLines(content: string): string[] {
  const lines: string[] = [];
  let continued = "";
  for (const physicalLine of content.split(/\r?\n/)) {
    if (/^\s*[#;]/u.test(physicalLine)) {
      if (!continued) {
        lines.push(physicalLine);
      }
      continue;
    }
    const line = continued + physicalLine;
    if (/(?:^|[^\\])(?:\\\\)*\\$/u.test(line)) {
      continued = `${line.slice(0, -1)} `;
    } else {
      lines.push(line);
      continued = "";
    }
  }
  return continued ? [...lines, continued] : lines;
}

export function renderSystemdEnvAssignment(key: string, value: string): string {
  return systemdEscapeArg(`${key}=${value}`);
}
