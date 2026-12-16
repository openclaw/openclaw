import type { IconName } from "../../components/solid/icon.tsx";
import type { SystemsInventoryRow } from "./systems-data.ts";
import { systemMeasurements } from "./systems-telemetry.ts";

/** The Gateway host and paired nodes are machines; workers run on top of one. */
export function isMachine(row: SystemsInventoryRow): boolean {
  return row.environment.id === "gateway" || row.environment.type === "node";
}

/** Device-folder workers carry `device:<nodeId>` as their profile. */
export function workerHostId(row: SystemsInventoryRow): string | undefined {
  const worker = row.environment.worker;
  return worker?.providerId === "device" && worker.profileId?.startsWith("device:")
    ? `node:${worker.profileId.slice("device:".length)}`
    : undefined;
}

/** Latest moment the machine was heard from; pairing records only refresh `lastSeenAtMs` on connect. */
export function lastSeenAt(row: SystemsInventoryRow): number | undefined {
  const seen = [
    row.environment.lastSeenAtMs,
    row.node?.lastSeenAtMs,
    row.node?.hostStats?.updatedAtMs,
  ].filter((value): value is number => typeof value === "number");
  return seen.length ? Math.max(...seen) : undefined;
}

export function busyPercent(row: SystemsInventoryRow): number | undefined {
  const stats = systemMeasurements(row);
  const load = stats?.loadAverage?.[0];
  return stats && load !== undefined && stats.cpuCount > 0
    ? Math.min(100, Math.round((load / stats.cpuCount) * 100))
    : undefined;
}

/**
 * Sessions on a machine, including the ones placed in workspaces on it. Retained (reclaimed or
 * failed) placements are history: kept for a machine's own list, left out of fleet counts.
 */
export function machineSessions(
  machine: SystemsInventoryRow,
  rows: readonly SystemsInventoryRow[],
  options: { retained?: boolean } = {},
): SystemsInventoryRow["sessions"] {
  const seen = new Set<string>();
  return [machine, ...rows.filter((row) => workerHostId(row) === machine.environment.id)].flatMap(
    (row) =>
      row.sessions.filter(
        (relation) =>
          (options.retained || relation.kind !== "retained-placement") &&
          !seen.has(relation.session.key) &&
          seen.add(relation.session.key),
      ),
  );
}

export type SystemsAbility = {
  id: "commands" | "files" | "browser" | "screen" | "models" | "mcp" | "agents" | "camera";
  icon: IconName;
};

const ABILITIES: readonly (SystemsAbility & { match: (name: string) => boolean })[] = [
  {
    id: "commands",
    icon: "squareTerminal",
    match: (name) => name === "system.run" || name === "tools",
  },
  {
    id: "files",
    icon: "folder",
    match: (name) => name === "file" || name.startsWith("fs.") || name === "workspace",
  },
  {
    id: "browser",
    icon: "globe",
    match: (name) => name === "browser" || name.startsWith("browser."),
  },
  { id: "screen", icon: "monitor", match: (name) => name.startsWith("desktop.") },
  {
    id: "models",
    icon: "cpu",
    match: (name) => name === "local-inference" || name.startsWith("ollama."),
  },
  { id: "mcp", icon: "plug", match: (name) => name === "mcp" || name.startsWith("mcp.") },
  {
    id: "agents",
    icon: "bot",
    match: (name) =>
      name === "agent.run" || name === "claude-sessions" || name.startsWith("anthropic.claude."),
  },
  {
    id: "camera",
    icon: "camera",
    match: (name) => name === "camera" || name.startsWith("camera.") || name === "photos",
  },
];

/** Groups the raw capability and command names a machine advertises into plain abilities. */
export function systemAbilities(row: SystemsInventoryRow): SystemsAbility[] {
  const names = [
    ...(row.environment.capabilities ?? []),
    ...(row.environment.invocableCommands ?? []),
    ...(row.node?.commands ?? []),
  ];
  return ABILITIES.filter(
    (ability) =>
      names.some((name) => ability.match(name)) ||
      (ability.id === "screen" && row.environment.desktop === true),
  ).map(({ id, icon }) => ({ id, icon }));
}

export function formatUptime(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) {
    return `${Math.max(1, minutes)} m`;
  }
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.floor(hours / 24)} d`;
}
