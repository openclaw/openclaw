import net from "node:net";
import os from "node:os";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import pMap from "p-map";
import { runCommandWithTimeout } from "../process/exec.js";
import { buildPortHints } from "./ports-format.js";
import { resolveLsofCommand } from "./ports-lsof.js";
import {
  parseTcpEndpoint,
  parseTcpListenerEndpoint,
  parseWindowsNetstatListeners,
} from "./ports-netstat.js";
import { probePortUsage, probeTcpListener } from "./ports-probe.js";
import type {
  PortConnection,
  PortConnectionDirection,
  PortConnections,
  PortListener,
  PortUsage,
  PortUsageStatus,
} from "./ports-types.js";
import { resolveDiagnosticProcessEnv } from "./process-env.js";
import {
  getWindowsPowerShellExePath,
  getWindowsSystem32ExePath,
  getWindowsWmicExePath,
} from "./windows-install-roots.js";

type SocketReadResult<T extends PortListener> = {
  entries: T[];
  errors: string[];
};

// Each enrichment batch bounds its native process-metadata subprocesses.
const PORT_PROCESS_ENRICHMENT_CONCURRENCY = 20;

async function runCommandSafe(argv: string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  try {
    // env overrides alone would merge the ambient application environment back in.
    const res = await runCommandWithTimeout(argv, {
      timeoutMs: 5_000,
      baseEnv: resolveDiagnosticProcessEnv(),
      ...(signal ? { signal } : {}),
    });
    signal?.throwIfAborted();
    return {
      stdout: res.stdout,
      stderr: res.stderr,
      code: res.code ?? 1,
    };
  } catch (err) {
    signal?.throwIfAborted();
    return {
      stdout: "",
      stderr: "",
      code: 1,
      error: String(err),
    };
  }
}

function parseLsofListenerRecordsByPort(output: string): Map<number, PortListener[]> {
  const recordsByPort = new Map<number, PortListener[]>();
  let processFields: Pick<PortListener, "pid" | "command"> = {};
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    if (line.startsWith("p")) {
      const pid = parseStrictPositiveInteger(line.slice(1));
      processFields = pid !== undefined ? { pid } : {};
      continue;
    }
    if (line.startsWith("c")) {
      processFields.command = line.slice(1);
      continue;
    }
    if (line.startsWith("n")) {
      const listener = { ...processFields, address: line.slice(1) };
      const normalized = listener.address
        .replace(/^tcp\s+/i, "")
        .replace(/\s*\([^)]*\)\s*$/i, "")
        .trim();
      const port =
        normalized && !normalized.includes("->")
          ? (parseTcpEndpoint(normalized)?.port ?? null)
          : null;
      if (port !== null) {
        const records = recordsByPort.get(port) ?? [];
        records.push(listener);
        recordsByPort.set(port, records);
      }
    }
  }
  return recordsByPort;
}

function parseLsofTcpConnectionAddress(
  address: string | undefined,
): { local: { host: string; port: number }; remote: { host: string; port: number } } | null {
  const normalized = address
    ?.replace(/^tcp\s+/i, "")
    .replace(/\s*\([^)]*\)\s*$/i, "")
    .trim();
  if (!normalized?.includes("->")) {
    return null;
  }
  const [localRaw, remoteRaw] = normalized.split("->", 2);
  const local = parseTcpEndpoint(localRaw ?? "");
  const remote = parseTcpEndpoint(remoteRaw ?? "");
  return local && remote ? { local, remote } : null;
}

function resolveLocalNetworkAddresses(): Set<string> {
  const addresses = new Set(["127.0.0.1", "::1", "localhost", "0.0.0.0", "::"]);
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      addresses.add(entry.address.toLowerCase());
    }
  }
  return addresses;
}

function resolveGatewayConnectionDirection(
  address: string | undefined,
  port: number,
  localAddresses: Set<string>,
): PortConnectionDirection | undefined {
  const parsed = parseLsofTcpConnectionAddress(address);
  if (!parsed) {
    return undefined;
  }
  if (parsed.local.port === port) {
    return "server";
  }
  return parsed.remote.port === port && localAddresses.has(parsed.remote.host)
    ? "client"
    : undefined;
}

function parseLsofConnectionFieldOutput(output: string, port: number): PortConnection[] {
  const connections: PortConnection[] = [];
  const localAddresses = resolveLocalNetworkAddresses();
  let processFields: Pick<PortListener, "pid" | "command"> = {};
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith("p")) {
      const pid = parseStrictPositiveInteger(line.slice(1));
      processFields = pid !== undefined ? { pid } : {};
    } else if (line.startsWith("c")) {
      processFields.command = line.slice(1);
    } else if (line.startsWith("n")) {
      const address = line.slice(1);
      const direction = resolveGatewayConnectionDirection(address, port, localAddresses);
      if (direction) {
        connections.push({ ...processFields, address, direction });
      }
    }
  }
  return connections;
}

function* parseSsRows(output: string) {
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    // The quoted users field can contain whitespace, colons, and state names.
    const processIndex = line.indexOf("users:");
    const socketFields = (processIndex < 0 ? line : line.slice(0, processIndex))
      .trim()
      .split(/\s+/);
    const [local, remote] = socketFields.slice(-2);
    if (!local || !remote) {
      continue;
    }
    const processText = processIndex < 0 ? "" : line.slice(processIndex);
    const pid = Number.parseInt(processText.match(/pid=(\d+)/)?.[1] ?? "", 10);
    const command = processText.match(/users:\(\("([^"]+)"/)?.[1];
    yield {
      local,
      remote,
      listening: socketFields.includes("LISTEN"),
      process: {
        ...(Number.isFinite(pid) ? { pid } : {}),
        ...(command ? { command } : {}),
      },
    };
  }
}

function parseSsConnections(output: string, port: number): PortConnection[] {
  const connections: PortConnection[] = [];
  const localAddresses = resolveLocalNetworkAddresses();
  for (const row of parseSsRows(output)) {
    const address = `TCP ${row.local}->${row.remote} (ESTABLISHED)`;
    const direction = resolveGatewayConnectionDirection(address, port, localAddresses);
    if (direction) {
      connections.push({ ...row.process, address, direction });
    }
  }
  return connections;
}

async function enrichListenerProcessInfo(
  listeners: PortListener[],
  signal?: AbortSignal,
): Promise<void> {
  const pids = [...new Set(listeners.flatMap(({ pid }) => (pid ? [pid] : [])))];
  const metadata = new Map(
    await pMap(pids, async (pid) => [pid, await resolveProcessInfo(pid, signal)] as const, {
      concurrency: PORT_PROCESS_ENRICHMENT_CONCURRENCY,
      signal,
    }),
  );
  for (const listener of listeners) {
    if (listener.pid) {
      Object.assign(listener, metadata.get(listener.pid));
    }
  }
}

async function readUnixSocketOutput(
  argv: string[],
  signal?: AbortSignal,
): Promise<{
  stdout?: string;
  errors: string[];
  unavailable: boolean;
}> {
  const res = await runCommandSafe(argv, signal);
  if (res.code === 0) {
    return { stdout: res.stdout, errors: [], unavailable: false };
  }
  const stderr = res.stderr.trim();
  // lsof/ss use a quiet exit 1 for no matches; it must not trigger another collector.
  if (res.code === 1 && !res.error && !stderr) {
    return { errors: [], unavailable: false };
  }
  const detail = [stderr, res.stdout.trim()].filter(Boolean).join("\n");
  return {
    errors: [...(res.error ? [res.error] : []), ...(detail ? [detail] : [])],
    unavailable: true,
  };
}

async function readUnixSocketEntries<T extends PortListener>(
  argv: string[],
  parse: (output: string) => T[],
  signal?: AbortSignal,
  fallbackErrors?: string[],
) {
  const result = await readUnixSocketOutput(argv, signal);
  const entries = result.stdout === undefined ? [] : parse(result.stdout);
  return {
    entries,
    errors:
      fallbackErrors && entries.length === 0
        ? [...fallbackErrors, ...result.errors]
        : result.errors,
    ...(fallbackErrors ? {} : { unavailable: result.unavailable }),
  };
}

async function readUnixEstablishedConnections(
  port: number,
): Promise<SocketReadResult<PortConnection>> {
  const lsof = await resolveLsofCommand();
  const primary = await readUnixSocketEntries(
    [lsof, "-nP", `-iTCP:${port}`, "-sTCP:ESTABLISHED", "-FpFcn"],
    (output) => parseLsofConnectionFieldOutput(output, port),
  );
  if (!primary.unavailable) {
    return primary;
  }
  return await readUnixSocketEntries(
    ["ss", "-H", "-tnp", "state", "established", `( sport = :${port} or dport = :${port} )`],
    (output) => parseSsConnections(output, port),
    undefined,
    primary.errors,
  );
}

async function resolveProcessInfo(
  pid: number,
  signal?: AbortSignal,
): Promise<Pick<PortListener, "command" | "commandLine" | "user" | "ppid">> {
  if (process.platform === "win32") {
    const [command, details] = await Promise.all([
      resolveWindowsImageName(pid, signal),
      resolveWindowsProcessDetails(pid, signal),
    ]);
    return { ...(command ? { command } : {}), ...details };
  }
  // Keep usernames separate: native ps pads them by bytes on macOS and display
  // columns on Linux, and directory-service names can themselves contain spaces.
  const res = await runCommandSafe(
    ["ps", "-p", String(pid), "-ww", "-o", "ppid=", "-o", "command="],
    signal,
  );
  const userResult = await runCommandSafe(["ps", "-p", String(pid), "-o", "user="], signal);
  const fields = res.code === 0 ? /^\s*(\S+)(?:\s+([\s\S]*))?$/.exec(res.stdout) : null;
  const parentPid = Number.parseInt(fields?.[1] ?? "", 10);
  const commandLine = fields?.[2]?.trim();
  const user = userResult.code === 0 ? userResult.stdout.trim() : "";
  return {
    ...(user ? { user } : {}),
    ...(commandLine ? { commandLine } : {}),
    ...(Number.isFinite(parentPid) && parentPid > 0 ? { ppid: parentPid } : {}),
  };
}

function parseSsListeners(output: string, port: number): PortListener[] {
  const listeners: PortListener[] = [];
  for (const row of parseSsRows(output)) {
    if (row.listening && parseTcpEndpoint(row.local)?.port === port) {
      listeners.push({ ...row.process, address: row.local });
    }
  }
  return listeners;
}

async function readUnixListenerSnapshot(port?: number, signal?: AbortSignal) {
  const lsof = await resolveLsofCommand(signal);
  // Keep single-port lifecycle checks targeted; batches share one all-port scan.
  const tcpSelector = port === undefined ? "-iTCP" : `-iTCP:${port}`;
  const result = await readUnixSocketOutput(
    [lsof, "-nP", tcpSelector, "-sTCP:LISTEN", "-FpFcn"],
    signal,
  );
  return {
    recordsByPort: parseLsofListenerRecordsByPort(result.stdout ?? ""),
    errors: result.errors,
    lsofUnavailable: result.unavailable,
  };
}

async function readUnixListeners(
  port: number,
  snapshot?: Awaited<ReturnType<typeof readUnixListenerSnapshot>>,
  signal?: AbortSignal,
): Promise<SocketReadResult<PortListener>> {
  const listenerSnapshot = snapshot ?? (await readUnixListenerSnapshot(port, signal));
  if (!listenerSnapshot.lsofUnavailable) {
    const records = listenerSnapshot.recordsByPort.get(port) ?? [];
    const seen = new Set<string>();
    const listeners: PortListener[] = [];
    for (const record of records) {
      const key = `${record.pid ?? ""}\0${record.command ?? ""}\0${record.address ?? ""}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      listeners.push(record);
    }
    return { entries: listeners, errors: listenerSnapshot.errors };
  }
  return await readUnixSocketEntries(
    ["ss", "-H", "-ltnp", `sport = :${port}`],
    (output) => parseSsListeners(output, port),
    signal,
    listenerSnapshot.errors,
  );
}

function parseNetstatConnections(output: string, port: number): PortConnection[] {
  const connections: PortConnection[] = [];
  const localAddresses = resolveLocalNetworkAddresses();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !normalizeLowercaseStringOrEmpty(line).includes("established")) {
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length < 5) {
      continue;
    }
    const local = parts[1];
    const remote = parts[2];
    const pidRaw = parts.at(-1);
    if (!local || !remote || !pidRaw) {
      continue;
    }
    const address = `TCP ${local}->${remote} (ESTABLISHED)`;
    const direction = resolveGatewayConnectionDirection(address, port, localAddresses);
    if (!direction) {
      continue;
    }
    const connection: PortConnection = {
      address,
      direction,
    };
    const pid = parseStrictPositiveInteger(pidRaw);
    if (pid !== undefined) {
      connection.pid = pid;
    }
    connections.push(connection);
  }
  return connections;
}

async function resolveWindowsImageName(
  pid: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  signal?.throwIfAborted();
  const res = await runCommandSafe(
    [getWindowsSystem32ExePath("tasklist.exe"), "/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
    signal,
  );
  if (res.code !== 0) {
    return undefined;
  }
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const match = rawLine.trim().match(/^"([^"]+)","(\d+)",/);
    if (match?.[1] && match[2] === String(pid)) {
      return match[1];
    }
  }
  return undefined;
}

async function resolveWindowsProcessDetails(
  pid: number,
  signal?: AbortSignal,
): Promise<Pick<PortListener, "commandLine" | "ppid">> {
  signal?.throwIfAborted();
  const powershell = await runCommandSafe(
    [
      getWindowsPowerShellExePath(),
      "-NoProfile",
      "-Command",
      [
        `$child = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"`,
        // A Windows parent PID can be reused while its child is still listening.
        "$parent = if ($child.ParentProcessId -gt 0) { Get-Process -Id $child.ParentProcessId -ErrorAction SilentlyContinue }",
        "$ppid = if ($parent.StartTime -and $child.CreationDate -and $parent.StartTime.ToUniversalTime() -le $child.CreationDate.ToUniversalTime()) { $parent.Id }",
        "@{ commandLine = $child.CommandLine; ppid = $ppid } | ConvertTo-Json -Compress",
      ].join("; "),
    ],
    signal,
  );
  const row = powershell.code === 0 ? safeParseJsonRecord(powershell.stdout.trim()) : undefined;
  const commandLine = normalizeOptionalString(row?.commandLine);
  const ppid = parseStrictPositiveInteger(row?.ppid);
  const details = ppid ? { ppid } : {};
  if (commandLine) {
    return { ...details, commandLine };
  }

  const wmic = await runCommandSafe(
    [
      getWindowsWmicExePath(),
      "process",
      "where",
      `ProcessId=${pid}`,
      "get",
      "CommandLine",
      "/value",
    ],
    signal,
  );
  if (wmic.code !== 0) {
    return details;
  }
  for (const rawLine of wmic.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!normalizeLowercaseStringOrEmpty(line).startsWith("commandline=")) {
      continue;
    }
    const value = line.slice("commandline=".length).trim();
    return value ? { ...details, commandLine: value } : details;
  }
  return details;
}

async function readWindowsNetstatEntries<T extends PortListener>(
  ports: readonly number[],
  parse: (output: string, port: number) => T[],
  signal?: AbortSignal,
): Promise<SocketReadResult<T>[]> {
  signal?.throwIfAborted();
  const errors: string[] = [];
  const res = await runCommandSafe([getWindowsSystem32ExePath("netstat.exe"), "-ano"], signal);
  if (res.code !== 0) {
    if (res.error) {
      errors.push(res.error);
    }
    const detail = [res.stderr.trim(), res.stdout.trim()].filter(Boolean).join("\n");
    if (detail) {
      errors.push(detail);
    }
    return ports.map(() => ({ entries: [], errors }));
  }

  return ports.map((port) => ({ entries: parse(res.stdout, port), errors }));
}

async function readPortListeners(port: number, signal?: AbortSignal) {
  return process.platform === "win32"
    ? (await readWindowsNetstatEntries([port], parseWindowsNetstatListeners, signal))[0]!
    : await readUnixListeners(port, undefined, signal);
}

function listenerMatchesHost(listener: PortListener, port: number, probeHost: string) {
  const endpoint = parseTcpListenerEndpoint(listener.address);
  if (!endpoint || endpoint.port !== port) {
    return false;
  }
  const host = normalizeLowercaseStringOrEmpty(probeHost);
  if (isWildcardTcpHost(endpoint.host) || isWildcardTcpHost(host)) {
    return isSameTcpAddressFamily(endpoint.host, host);
  }
  return endpoint.host === host;
}

/** Match an app-owned launch argument only on the process listening at the requested address. */
export async function localListenerHasArgument(
  endpoint: URL,
  argument: { flag: string; value: string },
  signal?: AbortSignal,
): Promise<boolean> {
  const host = endpoint.hostname.replace(/^\[|\]$/g, "");
  if (
    (process.platform !== "darwin" && process.platform !== "win32") ||
    (host !== "127.0.0.1" && host !== "::1")
  ) {
    return false;
  }
  const port = Number(endpoint.port || (endpoint.protocol === "https:" ? 443 : 80));
  // Most Gateways have no desktop server. A TCP connect avoids spawning process inspectors there.
  const reachable = await probeTcpListener(port, host, signal);
  signal?.throwIfAborted();
  if (reachable !== "busy") {
    return false;
  }
  const { entries } = await readPortListeners(port, signal);
  signal?.throwIfAborted();
  const { readProcessCommand } = await import("@openclaw/proc-safe/inspect");
  return entries.some((listener) => {
    const pid = listener.pid;
    if (!pid || !listenerMatchesHost(listener, port, host)) {
      return false;
    }
    try {
      // Native argv retains boundaries that ps display text loses for paths containing spaces.
      const argv = readProcessCommand(pid)?.argv;
      return (
        argv?.some(
          (value, index) => value === argument.flag && argv[index + 1] === argument.value,
        ) ?? false
      );
    } catch {
      // An inaccessible or exited listener cannot establish which app owns this endpoint.
      return false;
    }
  });
}

export async function inspectPortUsage(
  port: number,
  options?: {
    probeHosts?: readonly string[];
    signal?: AbortSignal;
    deadlineMs?: number;
    knownRuntimePid?: number;
  },
): Promise<PortUsage> {
  const signal = options?.signal;
  signal?.throwIfAborted();
  const result = await readPortListeners(port, signal);
  // Exact runtime ownership is already known; other PIDs still need parent/command attribution.
  await enrichListenerProcessInfo(
    result.entries.filter(
      (listener) =>
        options?.knownRuntimePid === undefined || listener.pid !== options.knownRuntimePid,
    ),
    signal,
  );
  return buildPortUsage(port, result, options?.probeHosts, signal, options?.deadlineMs);
}

async function buildPortUsage(
  port: number,
  result: SocketReadResult<PortListener>,
  probeHosts?: readonly string[],
  signal?: AbortSignal,
  deadlineMs?: number,
): Promise<PortUsage> {
  signal?.throwIfAborted();
  let listeners = result.entries;
  const status: PortUsageStatus = probeHosts
    ? await probePortUsage(port, probeHosts, signal, deadlineMs)
    : listeners.length > 0
      ? "busy"
      : await probePortUsage(port, undefined, signal, deadlineMs);
  signal?.throwIfAborted();
  if (status !== "busy") {
    listeners = [];
  } else if (probeHosts) {
    listeners = listeners.filter((listener) =>
      probeHosts.some((host) => listenerMatchesHost(listener, port, host)),
    );
  }
  const hints = buildPortHints(listeners, port);
  if (status === "busy" && listeners.length === 0) {
    // The bind probe is authoritative; filtered diagnostics must never turn busy into free.
    hints.push(
      "Port is in use but process details are unavailable (install lsof or run as an admin user).",
    );
  }
  return {
    port,
    status,
    listeners,
    hints,
    errors: result.errors.length > 0 ? [...result.errors] : undefined,
  };
}

function isWildcardTcpHost(host: string): boolean {
  return host === "0.0.0.0" || host === "::" || host === "*";
}

function isSameTcpAddressFamily(leftHost: string, rightHost: string): boolean {
  const leftFamily = net.isIP(leftHost);
  const rightFamily = net.isIP(rightHost);
  return leftFamily === 0 || rightFamily === 0 || leftFamily === rightFamily;
}

export async function inspectPortUsages(
  ports: readonly number[],
  options?: { probeHostsByPort?: ReadonlyMap<number, readonly string[]> },
): Promise<Map<number, PortUsage>> {
  const uniquePorts = Array.from(new Set(ports));
  if (uniquePorts.length === 0) {
    return new Map();
  }
  let results: SocketReadResult<PortListener>[];
  if (process.platform === "win32") {
    results = await readWindowsNetstatEntries(uniquePorts, parseWindowsNetstatListeners);
  } else {
    const snapshot = await readUnixListenerSnapshot();
    results = await Promise.all(uniquePorts.map((port) => readUnixListeners(port, snapshot)));
  }
  await enrichListenerProcessInfo(results.flatMap(({ entries }) => entries));
  const entries = await Promise.all(
    uniquePorts.map(
      async (port, index) =>
        [
          port,
          await buildPortUsage(port, results[index]!, options?.probeHostsByPort?.get(port)),
        ] as const,
    ),
  );
  return new Map(entries);
}

export async function inspectPortConnections(port: number): Promise<PortConnections> {
  const result =
    process.platform === "win32"
      ? (await readWindowsNetstatEntries([port], parseNetstatConnections))[0]!
      : await readUnixEstablishedConnections(port);
  await enrichListenerProcessInfo(result.entries);
  return {
    port,
    connections: result.entries,
  };
}
