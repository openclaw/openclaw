export type GatewayRestartIntent = {
  reason?: string;
  // Process-local correlation. Null means distinct update runs coalesced.
  updateRunId?: string | null;
  force?: boolean;
  waitMs?: number;
  // Process-local only: a native worker wedge cannot recover in the same process.
  requireFreshProcess?: true;
  // Process-local only: persisted restart requests cannot delegate successor ownership.
  successorOwner?: {
    kind: "managed-update-handoff";
    handoffId: string;
    installRoot: string;
    updateRunId?: string;
  };
};

export type GatewayRestartHandoffRestartKind = "full-process" | "update-process";
export type GatewayRestartHandoffSource =
  | "config-write"
  | "gateway-update"
  | "operator-restart"
  | "plugin-change"
  | "signal"
  | "unknown";
export type GatewayRestartHandoffSupervisorMode = "launchd" | "systemd" | "schtasks" | "external";

export type GatewayRestartHandoff = {
  kind: "gateway-supervisor-restart-handoff";
  version: 1;
  intentId: string;
  pid: number;
  processInstanceId?: string;
  createdAt: number;
  expiresAt: number;
  reason?: string;
  source: GatewayRestartHandoffSource;
  restartKind: GatewayRestartHandoffRestartKind;
  supervisorMode: GatewayRestartHandoffSupervisorMode;
  restartTrace?: {
    startedAt: number;
    lastAt: number;
  };
};
