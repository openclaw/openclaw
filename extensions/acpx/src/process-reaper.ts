import { createRequire } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isPidAlive, runExec, signalProcessTree } from "openclaw/plugin-sdk/process-runtime";
import { escapeRegExp } from "openclaw/plugin-sdk/text-utility-runtime";
import { CODEX_ACP_PACKAGE, LEGACY_CODEX_ACP_PACKAGE } from "./codex-adapter.js";
import type { AcpxAgentCommand } from "./command-line.js";
import { resolveAcpxPluginRoot, resolveOpenClawRoot } from "./config.js";
import { readAcpxProcessLeaseIdentity } from "./process-lease.js";

const requireFromHere = createRequire(import.meta.url);
const GENERATED_WRAPPER_BASENAMES = new Set([
  "codex-acp-wrapper.mjs",
  "claude-agent-acp-wrapper.mjs",
]);
const OPENCLAW_PLUGIN_DEPS_MARKER = "/plugin-runtime-deps/";
const ACPX_PROCESS_LIST_TIMEOUT_MS = 2_000;
const OWNED_ACP_PACKAGE_NAMES = [
  CODEX_ACP_PACKAGE,
  LEGACY_CODEX_ACP_PACKAGE,
  "@zed-industries/codex-acp-darwin-arm64",
  "@zed-industries/codex-acp-darwin-x64",
  "@zed-industries/codex-acp-linux-arm64",
  "@zed-industries/codex-acp-linux-x64",
  "@zed-industries/codex-acp-win32-arm64",
  "@zed-industries/codex-acp-win32-x64",
  "@agentclientprotocol/claude-agent-acp",
  "acpx",
];
const PLUGIN_DEPS_CODEX_PACKAGE_NAMES = [
  "@openai/codex",
  "@openai/codex-darwin-arm64",
  "@openai/codex-darwin-x64",
  "@openai/codex-linux-arm64",
  "@openai/codex-linux-x64",
  "@openai/codex-win32-arm64",
  "@openai/codex-win32-x64",
];
const ACP_PACKAGE_MARKERS = [
  ...OWNED_ACP_PACKAGE_NAMES.map((packageName) => `/node_modules/${packageName}/`),
  ...PLUGIN_DEPS_CODEX_PACKAGE_NAMES.map((packageName) => `/node_modules/${packageName}/`),
  "/acpx/dist/",
];

type AcpxProcessInfo = {
  pid: number;
  ppid: number;
  command: string;
};

type AcpxProcessCleanupResult = {
  terminatedPids: number[];
  skippedReason?:
    | "missing-root"
    | "ambiguous-root"
    | "not-openclaw-owned"
    | "process-list-unavailable"
    | "unsupported-platform"
    | "unverified-root";
};

type AcpxStartupReapResult = {
  terminatedPids: number[];
  skippedReason?: "unsupported-platform" | "process-list-unavailable";
};

function normalizePathLike(value: string): string {
  return value.replaceAll("\\", "/");
}

function resolvePackageRoot(packageName: string): string | undefined {
  try {
    return normalizePathLike(path.dirname(requireFromHere.resolve(`${packageName}/package.json`)));
  } catch {
    return undefined;
  }
}

function resolveOwnedAcpPackageRootCandidates(packageName: string): string[] {
  const pluginRoot = resolveAcpxPluginRoot(import.meta.url);
  const openClawRoot = resolveOpenClawRoot(pluginRoot);
  return [
    resolvePackageRoot(packageName),
    path.join(pluginRoot, "node_modules", packageName),
    path.join(openClawRoot, "node_modules", packageName),
  ].flatMap((root) => (root ? [normalizePathLike(root)] : []));
}

const OWNED_ACP_PACKAGE_ROOTS = Array.from(
  new Set(OWNED_ACP_PACKAGE_NAMES.flatMap(resolveOwnedAcpPackageRootCandidates)),
);

function commandBelongsToResolvedAcpPackage(command: string): boolean {
  return OWNED_ACP_PACKAGE_ROOTS.some((root) => command.includes(`${root}/`));
}

function commandMentionsGeneratedWrapper(command: string): boolean {
  return Array.from(GENERATED_WRAPPER_BASENAMES).some((basename) => command.includes(basename));
}

function commandContainsExactWrapperPath(command: string, wrapperPath: string): boolean {
  const expectedPath = normalizePathLike(wrapperPath);
  return new RegExp(`(?:^|[\\s"'])${escapeRegExp(expectedPath)}(?=$|[\\s"'])`).test(
    normalizePathLike(command),
  );
}

function wrapperPathBelongsToRoot(wrapperPath: string, wrapperRoot: string): boolean {
  const normalizedPath = normalizePathLike(wrapperPath);
  const normalizedRoot = normalizePathLike(wrapperRoot).replace(/\/+$/, "");
  return (
    GENERATED_WRAPPER_BASENAMES.has(path.posix.basename(normalizedPath)) &&
    normalizedPath.startsWith(`${normalizedRoot}/`)
  );
}

export function isOpenClawLeaseAwareAcpxProcessCommand(params: {
  command: AcpxAgentCommand | undefined;
  wrapperRoot?: string;
}): boolean {
  const command = normalizePathLike(
    Array.isArray(params.command) ? params.command.join(" ") : (params.command ?? ""),
  );
  const root = params.wrapperRoot
    ? `${normalizePathLike(params.wrapperRoot).replace(/\/+$/, "")}/`
    : "";
  return Array.from(GENERATED_WRAPPER_BASENAMES).some((basename) =>
    command.includes(`${root}${basename}`),
  );
}

function commandsReferToSameRootCommand(liveCommand: string, storedCommand: string | undefined) {
  if (!storedCommand?.trim()) {
    return true;
  }
  return normalizePathLike(liveCommand).trim() === normalizePathLike(storedCommand).trim();
}

function liveCommandMatchesLeaseIdentity(params: {
  command: string | undefined;
  expectedLeaseId?: string;
  expectedGatewayInstanceId?: string;
}): boolean {
  if (!params.expectedLeaseId && !params.expectedGatewayInstanceId) {
    return true;
  }
  const identity = readAcpxProcessLeaseIdentity(params.command);
  return (
    (!params.expectedLeaseId || identity?.leaseId === params.expectedLeaseId) &&
    (!params.expectedGatewayInstanceId ||
      identity?.gatewayInstanceId === params.expectedGatewayInstanceId)
  );
}

function isOpenClawOwnedAcpxProcessCommand(params: {
  command: string | undefined;
  wrapperRoot?: string;
}): boolean {
  const command = params.command?.trim();
  if (!command) {
    return false;
  }
  const normalized = normalizePathLike(command);
  if (
    isOpenClawLeaseAwareAcpxProcessCommand({
      command: normalized,
      wrapperRoot: params.wrapperRoot,
    })
  ) {
    return true;
  }
  if (commandBelongsToResolvedAcpPackage(normalized)) {
    return true;
  }
  if (!normalized.includes(OPENCLAW_PLUGIN_DEPS_MARKER)) {
    return false;
  }
  return ACP_PACKAGE_MARKERS.some((marker) => normalized.includes(marker));
}

function parseProcessList(stdout: string): AcpxProcessInfo[] {
  const processes: AcpxProcessInfo[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(?<pid>\d+)\s+(?<ppid>\d+)\s+(?<command>.+?)\s*$/.exec(line);
    const pid = match?.groups?.pid;
    const ppid = match?.groups?.ppid;
    const command = match?.groups?.command;
    if (!pid || !ppid || !command) {
      continue;
    }
    processes.push({
      pid: Number.parseInt(pid, 10),
      ppid: Number.parseInt(ppid, 10),
      command,
    });
  }
  return processes;
}

async function listPlatformProcesses(): Promise<AcpxProcessInfo[] | undefined> {
  if (process.platform === "win32") {
    return [];
  }
  try {
    const { stdout } = await runExec("ps", ["-axo", "pid=,ppid=,command="], {
      logOutput: false,
      maxBuffer: 8 * 1024 * 1024,
      timeoutMs: ACPX_PROCESS_LIST_TIMEOUT_MS,
    });
    return parseProcessList(stdout);
  } catch {
    return undefined;
  }
}

function collectProcessTree(processes: AcpxProcessInfo[], rootPid: number): AcpxProcessInfo[] {
  const childrenByParent = new Map<number, AcpxProcessInfo[]>();
  for (const processInfo of processes) {
    const children = childrenByParent.get(processInfo.ppid) ?? [];
    children.push(processInfo);
    childrenByParent.set(processInfo.ppid, children);
  }

  const root = processes.find((processInfo) => processInfo.pid === rootPid);
  const collected: AcpxProcessInfo[] = [];
  if (root) {
    collected.push(root);
  }

  const queue = [...(childrenByParent.get(rootPid) ?? [])];
  while (queue.length > 0) {
    const next = queue.shift();
    if (!next || collected.some((processInfo) => processInfo.pid === next.pid)) {
      continue;
    }
    collected.push(next);
    queue.push(...(childrenByParent.get(next.pid) ?? []));
  }

  return collected;
}

function uniquePids(processes: AcpxProcessInfo[]): number[] {
  return Array.from(
    new Set(
      processes
        .map((processInfo) => processInfo.pid)
        .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid),
    ),
  );
}

async function childAcpxProcessTree(rootPid: number, ownsRoot?: () => boolean) {
  const processes = await listPlatformProcesses();
  if (!processes) {
    return undefined;
  }
  return processes.some(
    (entry) => entry.pid === rootPid && (ownsRoot ? ownsRoot() : entry.ppid === process.pid),
  )
    ? uniquePids(collectProcessTree(processes, rootPid).toReversed())
    : [];
}

export async function terminateChildAcpxProcessTree(
  rootPid: number,
  ownsRoot: () => boolean,
): Promise<void> {
  const targets = await childAcpxProcessTree(rootPid, ownsRoot);
  if (targets && ownsRoot()) {
    await terminatePids(targets, undefined, (pid) => pid !== rootPid || ownsRoot());
  }
}

export async function forceStopAcpxWorker(
  rootPid: number,
  isCurrent: () => boolean,
): Promise<void> {
  const targets = process.platform === "darwin" ? await childAcpxProcessTree(rootPid) : [rootPid];
  if (isCurrent()) {
    for (const pid of targets ?? [rootPid]) {
      signalProcessTree(pid, targets ? "SIGKILL" : "SIGTERM", { detached: false });
    }
  }
}

async function terminatePids(
  pids: number[],
  assertCurrent: (() => void) | undefined,
  canEscalate?: (pid: number) => boolean,
): Promise<number[]> {
  const terminated: number[] = [];

  for (const pid of pids) {
    assertCurrent?.();
    try {
      process.kill(pid, "SIGTERM");
      terminated.push(pid);
    } catch {}
  }
  if (terminated.length === 0) {
    return terminated;
  }
  await delay(750);
  for (const pid of terminated) {
    assertCurrent?.();
    if ((!canEscalate || canEscalate(pid)) && isPidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  }
  return terminated;
}

export async function cleanupOpenClawOwnedAcpxProcessTree(params: {
  rootPid?: number;
  rootCommand?: string;
  expectedLeaseId?: string;
  expectedGatewayInstanceId?: string;
  wrapperRoot?: string;
  assertCurrent?: () => void;
}): Promise<AcpxProcessCleanupResult> {
  const rootPid = params.rootPid;
  if (!rootPid || rootPid <= 0 || rootPid === process.pid) {
    return { terminatedPids: [], skippedReason: "missing-root" };
  }
  if (process.platform === "win32") {
    return { terminatedPids: [], skippedReason: "unsupported-platform" };
  }

  const processes = await listPlatformProcesses();
  if (!processes) {
    return {
      terminatedPids: [],
      skippedReason: "process-list-unavailable",
    };
  }

  const listedTree = collectProcessTree(processes, rootPid);
  if (listedTree.length === 0) {
    return { terminatedPids: [], skippedReason: "unverified-root" };
  }
  const rootCommand = listedTree[0]?.command ?? params.rootCommand;
  const liveCommandWasGeneratedWrapper = commandMentionsGeneratedWrapper(
    normalizePathLike(rootCommand ?? ""),
  );
  const storedCommandWasGeneratedWrapper = commandMentionsGeneratedWrapper(
    normalizePathLike(params.rootCommand ?? ""),
  );
  if (
    (!liveCommandWasGeneratedWrapper &&
      (storedCommandWasGeneratedWrapper ||
        !commandsReferToSameRootCommand(rootCommand ?? "", params.rootCommand))) ||
    !isOpenClawOwnedAcpxProcessCommand({
      command: rootCommand,
      wrapperRoot: params.wrapperRoot,
    }) ||
    !liveCommandMatchesLeaseIdentity({
      command: rootCommand,
      expectedLeaseId: params.expectedLeaseId,
      expectedGatewayInstanceId: params.expectedGatewayInstanceId,
    })
  ) {
    return {
      terminatedPids: [],
      skippedReason: "not-openclaw-owned",
    };
  }

  const pids = uniquePids(listedTree.toReversed());
  return {
    terminatedPids: await terminatePids(pids, params.assertCurrent),
  };
}

export async function cleanupOpenClawOwnedAcpxPendingLease(params: {
  leaseId: string;
  gatewayInstanceId: string;
  wrapperRoot: string;
  wrapperPath: string;
  assertCurrent?: () => void;
}): Promise<AcpxProcessCleanupResult> {
  if (process.platform === "win32") {
    return { terminatedPids: [], skippedReason: "unsupported-platform" };
  }
  if (!params.wrapperPath || !wrapperPathBelongsToRoot(params.wrapperPath, params.wrapperRoot)) {
    return { terminatedPids: [], skippedReason: "unverified-root" };
  }

  const processes = await listPlatformProcesses();
  if (!processes) {
    return {
      terminatedPids: [],
      skippedReason: "process-list-unavailable",
    };
  }

  const matchingRoots = processes.filter(
    (processInfo) =>
      commandContainsExactWrapperPath(processInfo.command, params.wrapperPath) &&
      liveCommandMatchesLeaseIdentity({
        command: processInfo.command,
        expectedLeaseId: params.leaseId,
        expectedGatewayInstanceId: params.gatewayInstanceId,
      }),
  );
  if (matchingRoots.length === 0) {
    return { terminatedPids: [], skippedReason: "missing-root" };
  }
  if (matchingRoots.length > 1) {
    return {
      terminatedPids: [],
      skippedReason: "ambiguous-root",
    };
  }

  const listedTree = collectProcessTree(processes, matchingRoots[0]!.pid);
  const pids = uniquePids(listedTree.toReversed());
  return {
    terminatedPids: await terminatePids(pids, params.assertCurrent),
  };
}

export async function reapStaleOpenClawOwnedAcpxOrphans(params: {
  wrapperRoot: string;
  assertCurrent?: () => void;
}): Promise<AcpxStartupReapResult> {
  if (process.platform === "win32") {
    return { terminatedPids: [], skippedReason: "unsupported-platform" };
  }

  const processes = await listPlatformProcesses();
  if (!processes) {
    return { terminatedPids: [], skippedReason: "process-list-unavailable" };
  }

  const orphans = processes.filter(
    (processInfo) =>
      processInfo.ppid === 1 &&
      !readAcpxProcessLeaseIdentity(processInfo.command) &&
      isOpenClawOwnedAcpxProcessCommand({
        command: processInfo.command,
        wrapperRoot: params.wrapperRoot,
      }),
  );
  const orphanTrees = orphans.map((orphan) => collectProcessTree(processes, orphan.pid));
  const pids = uniquePids(orphanTrees.flatMap((tree) => tree.toReversed()));
  return {
    terminatedPids: await terminatePids(pids, params.assertCurrent),
  };
}
