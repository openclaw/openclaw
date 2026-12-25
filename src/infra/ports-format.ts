import net from "node:net";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { formatCliCommand } from "../cli/command-format.js";
import { redactSensitiveArgv } from "../config/redact-argv.js";
import { splitArgsPreservingQuotes } from "../daemon/arg-split.js";
import { parseWindowsNativeCommandLine } from "../process/windows-command-line.js";
import { classifyOpenClawArgv } from "./gateway-process-argv.js";
import { parseTcpListenerEndpoint } from "./ports-netstat.js";
import type { PortListener, PortListenerKind, PortUsage } from "./ports-types.js";

function splitPortCommandLine(commandLine: string): string[] | null {
  return process.platform === "win32"
    ? parseWindowsNativeCommandLine(commandLine)
    : splitArgsPreservingQuotes(commandLine, { escapeMode: "backslash-quote-only" });
}

export function formatPortCommandLine({
  command,
  commandLine,
}: Pick<PortListener, "command" | "commandLine">): string | undefined {
  if (!commandLine) {
    return command;
  }
  const isWindows = process.platform === "win32";
  const argv = isWindows
    ? parseWindowsNativeCommandLine(commandLine)
    : commandLine.replace(/["']/g, "").trim().split(/\s+/);
  if (!argv) {
    return command;
  }
  const redacted = redactSensitiveArgv(argv);
  const firstSecret = redactSensitiveArgv(argv, "\0").findIndex(
    (arg, index) => arg !== argv[index],
  );
  if (isWindows) {
    const fullyMasked = redactSensitiveArgv(argv, "***");
    return firstSecret === -1
      ? commandLine
      : redacted
          .map((arg, index) => (/\s/.test(argv[index]!) ? fullyMasked[index] : arg))
          .join(" ");
  }
  const displayed =
    firstSecret === -1 ? commandLine : [...redacted.slice(0, firstSecret + 1), "..."].join(" ");
  return redactSensitiveArgv([displayed])[0];
}

export function classifyPortListener(listener: PortListener): PortListenerKind {
  const command = normalizeLowercaseStringOrEmpty(listener.command ?? "");
  // The inspected command identifies the listener owner. Check it before argv,
  // where a socat forward may name OpenClaw. Observed macOS output also uses `socat1`.
  if (command === "socat" || command === "socat1" || command === "socat.exe") {
    return "non_gateway";
  }
  const argv = listener.commandLine
    ? (splitPortCommandLine(listener.commandLine) ?? [])
    : [listener.command ?? ""];
  if (classifyOpenClawArgv(argv, { command: "gateway", pid: listener.pid }).kind === "openclaw") {
    return "gateway";
  }
  const executable = normalizeLowercaseStringOrEmpty(argv[0] ?? "");
  const hasSshExecutable =
    /(?:^|[/\\])ssh(?:\.exe)?$/.test(command) || /(?:^|[/\\])ssh(?:\.exe)?$/.test(executable);
  if (hasSshExecutable) {
    // The probe row already proves this process owns the queried port. Exact
    // ssh executables may get their forwards from ssh_config or host aliases.
    return "ssh";
  }
  if (
    command === "sshd" ||
    /(?:^|[/\\])sshd(?:\.exe)?$/.test(command) ||
    /(?:^|[/\\])[^/\\\s]*ssh[^/\\\s]*(?:\.exe)?$/.test(command) ||
    /(?:^|[/\\])[^/\\\s]*ssh[^/\\\s]*(?:\.exe)?$/.test(executable)
  ) {
    return "non_gateway";
  }
  return "unknown";
}

// The parser folds one mapped prefix but does not validate host syntax.
// Preserve the classification of any mapped-loopback spelling that remains.
function classifyLoopbackAddressFamily(host: string): "ipv4" | "ipv6" | null {
  if (host === "127.0.0.1" || host === "localhost") {
    return "ipv4";
  }
  if (host === "::1" || host === "::ffff:127.0.0.1") {
    return "ipv6";
  }
  return null;
}

function isWildcardAddress(host: string): boolean {
  return host === "0.0.0.0" || host === "::" || host === "*";
}

function isExpectedGatewayBindAddress(host: string): boolean {
  return classifyLoopbackAddressFamily(host) !== null || isWildcardAddress(host);
}

type ParsedGatewayListener = { pid: number; host: string };

function parsePortListeners(
  listeners: PortListener[],
  port: number,
): ParsedGatewayListener[] | null {
  const parsedListeners: ParsedGatewayListener[] = [];
  for (const listener of listeners) {
    const pid = listener.pid;
    if (typeof pid !== "number" || !Number.isFinite(pid) || typeof listener.address !== "string") {
      return null;
    }
    const address = parseTcpListenerEndpoint(listener.address);
    if (!address || address.port !== port) {
      return null;
    }
    parsedListeners.push({ pid, host: address.host });
  }
  return parsedListeners;
}

function parseGatewayListeners(
  listeners: PortListener[],
  port: number,
): ParsedGatewayListener[] | null {
  if (listeners.some((listener) => classifyPortListener(listener) !== "gateway")) {
    return null;
  }
  return parsePortListeners(listeners, port);
}

export function isDualStackLoopbackGatewayListeners(
  listeners: PortListener[],
  port: number,
): boolean {
  if (listeners.length < 2) {
    return false;
  }
  const parsed = parseGatewayListeners(listeners, port);
  return parsed !== null && parsedListenersAreDualStackLoopback(parsed);
}

function parsedListenersAreDualStackLoopback(parsed: ParsedGatewayListener[]): boolean {
  const pids = new Set(parsed.map(({ pid }) => pid));
  const families = new Set(parsed.map(({ host }) => classifyLoopbackAddressFamily(host)));
  return pids.size === 1 && !families.has(null) && families.has("ipv4") && families.has("ipv6");
}

function parsedListenersOwnSpecificIpv4WithLoopback(parsed: ParsedGatewayListener[]): boolean {
  return (
    parsed.every(({ pid }) => pid === parsed[0]?.pid) &&
    parsed.some(({ host }) => host === "127.0.0.1") &&
    parsed.some(
      ({ host }) => host !== "127.0.0.1" && net.isIP(host) === 4 && !isWildcardAddress(host),
    )
  );
}

export function isSameProcessSpecificIpv4WithLoopbackListeners(
  listeners: PortListener[],
  port: number,
  expectedSpecificHost: string,
): boolean {
  if (listeners.length !== 2) {
    return false;
  }
  const parsed = parsePortListeners(listeners, port);
  return Boolean(
    parsed &&
    parsedListenersOwnSpecificIpv4WithLoopback(parsed) &&
    parsed.some(({ host }) => host === expectedSpecificHost),
  );
}

export function isExpectedGatewayListeners(listeners: PortListener[], port: number): boolean {
  const parsed = parseGatewayListeners(listeners, port);
  if (!parsed) {
    return false;
  }
  if (parsed.length === 1) {
    return Boolean(parsed[0] && isExpectedGatewayBindAddress(parsed[0].host));
  }
  return (
    parsedListenersAreDualStackLoopback(parsed) ||
    (parsed.length === 2 && parsedListenersOwnSpecificIpv4WithLoopback(parsed))
  );
}

export function buildPortHints(listeners: PortListener[], port: number): string[] {
  if (listeners.length === 0) {
    return [];
  }
  const kinds = new Set(listeners.map((listener) => classifyPortListener(listener)));
  const hints: string[] = [];
  const expectedGatewayListeners = isExpectedGatewayListeners(listeners, port);
  if (kinds.has("gateway") && !expectedGatewayListeners) {
    hints.push(
      `Gateway already running locally. Stop it (${formatCliCommand("openclaw gateway stop")}) or use a different port.`,
    );
  }
  if (kinds.has("ssh")) {
    hints.push(
      "SSH tunnel already bound to this port. Close the tunnel or use a different local port in -L.",
    );
  }
  if (kinds.has("unknown") || kinds.has("non_gateway")) {
    hints.push("Another process is listening on this port.");
  }
  if (listeners.length > 1 && !expectedGatewayListeners) {
    hints.push(
      "Multiple listeners detected; ensure only one gateway/tunnel per port unless intentionally running isolated profiles.",
    );
  }
  return hints;
}

export function formatPortDiagnostics(diagnostics: PortUsage): string[] {
  if (diagnostics.status === "free") {
    return [`Port ${diagnostics.port} is free.`];
  }
  if (diagnostics.status === "unknown") {
    return [`Port ${diagnostics.port} availability could not be determined.`];
  }
  return [
    `Port ${diagnostics.port} is already in use.`,
    ...diagnostics.listeners.map((listener) => {
      const pid = listener.pid ? `pid ${listener.pid}` : "pid ?";
      const user = listener.user ? ` ${listener.user}` : "";
      const command = formatPortCommandLine(listener) || "unknown";
      const address = listener.address ? ` (${listener.address})` : "";
      return `- ${pid}${user}: ${command}${address}`;
    }),
    ...diagnostics.hints.map((hint) => `- ${hint}`),
  ];
}
