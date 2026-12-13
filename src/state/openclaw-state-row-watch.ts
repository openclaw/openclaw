// Rows whose committed changes revoke a prepared placement grant. Each column listed is one the
// grant validation reads; other columns (heartbeats, cursors, turn claims) leave it valid.
export const placementGrantWatchedRows = [
  {
    table: "operator_approvals",
    key: "approval_id",
    columns: ["status", "decision", "runtime_epoch"],
  },
  {
    table: "worker_session_placements",
    key: "session_id",
    columns: [
      "agent_id",
      "session_key",
      "state",
      "execution_mode",
      "environment_id",
      "transition_generation",
      "active_owner_epoch",
      "remote_workspace_dir",
      "terminal_reason",
      "terminal_at_ms",
      "recovery_error",
    ],
  },
  {
    table: "worker_environments",
    key: "environment_id",
    columns: ["state", "node_device_id", "owner_epoch", "attached_session_ids_json"],
  },
] as const;

// The table names keep these exact scopes distinct from session and caller-certified keys.
export function sqliteWatchedRowScope(table: string, key: string): string {
  return JSON.stringify([table, key]);
}

export type OpenClawStateWatchedRow = readonly [
  table: (typeof placementGrantWatchedRows)[number]["table"],
  key: string,
];
