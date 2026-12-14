import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { escape as escapeGlob } from "minimatch";
import { GATEWAY_SERVICE_STOP_TIMEOUT_MS } from "../infra/gateway-shutdown-budget.js";
import { splitArgsPreservingQuotes } from "./arg-split.js";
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
  const execStart = programArguments
    .map((argument) => systemdEscapeArg(argument.replaceAll("%", "%%")))
    .join(" ");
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

export function parseSystemdExecStart(value: string): string[] {
  return splitSystemdEnvironmentWords(value);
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
  return parseSystemdServiceDirectives(content).environment;
}

export function parseSystemdServiceDirectives(content: string) {
  let environment: Record<string, string> = {};
  let workingDirectory = "";
  const execStart: string[] = [];
  const bindPaths = new Set<string>();
  let section = "";
  for (const rawLine of splitSystemdLogicalLines(content)) {
    const line = rawLine.trim();
    if (line.startsWith("[")) {
      section = line;
      continue;
    }
    const separator = line.indexOf("=");
    if (section !== "[Service]" || separator <= 0) {
      continue;
    }
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (key === "WorkingDirectory") {
      workingDirectory = value.replace(/^-/, "");
    } else if (key === "BindPaths" || key === "BindReadOnlyPaths") {
      if (value) {
        bindPaths.add(key);
      } else {
        bindPaths.delete(key);
      }
    } else if (key === "ExecStart") {
      if (value) {
        execStart.push(value);
      } else {
        execStart.length = 0;
      }
    } else if (key === "Environment") {
      if (!value) {
        environment = {};
      }
      for (const assignment of parseSystemdEnvAssignments(value)) {
        environment[assignment.key] = assignment.value;
      }
    }
  }
  return { environment, workingDirectory, execStart, hasBindPaths: bindPaths.size > 0 };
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
