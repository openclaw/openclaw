import { CLIENT_CREDENTIAL_SOURCE_TABLES } from "../infra/client-credential-schema.js";
import { AGENT_TRAJECTORY_STORAGE_SCHEMA_VERSION } from "./openclaw-agent-db-contract.js";
import { AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION } from "./openclaw-agent-recipient-authority-schema.js";
import {
  CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION,
  MEETING_TRANSCRIPT_START_TIME_SCHEMA_VERSION,
} from "./openclaw-state-db-contract.js";

/** Destination versions, declared only with proof through the complete migration runner. */
export const SCHEMA_MIGRATION_BACKUP_TABLES: Record<
  "agent" | "state",
  Readonly<Partial<Record<number, readonly string[]>>>
> = {
  agent: {
    [AGENT_TRAJECTORY_STORAGE_SCHEMA_VERSION]: [
      "trajectory_runtime_events",
      "sqlite_stat1",
      "sqlite_stat4",
    ],
    27: ["context_engine_turn_outbox", "sqlite_stat1", "sqlite_stat4"],
    28: [
      "transcript_event_identities",
      "session_windows",
      "memory_entry_origins",
      "sqlite_stat1",
      "sqlite_stat4",
    ],
    29: ["session_nodes", "session_reactions", "sqlite_stat1", "sqlite_stat4"],
    31: ["memory_index_sources", "memory_index_chunks"],
    // PostgreSQL-only function replacement; SQLite advances metadata only.
    32: [],
    // PostgreSQL-only derived vector projection; SQLite advances metadata only.
    33: [],
    // PostgreSQL-only index ordering; SQLite advances metadata only.
    34: [],
    // PostgreSQL-only partial-index ordering; SQLite advances metadata only.
    35: [],
    // PostgreSQL-only exact-path index; SQLite advances metadata only.
    36: [],
    37: ["session_transcript_cold_archive_chunks"],
    // PostgreSQL-only full-text token split; SQLite advances metadata only.
    38: [],
    // The table definition changes; rollback retains it without rebuilding indexes/statistics.
    39: ["transcript_events"],
    // New receipt table only; existing session data is not rewritten.
    40: ["session_creation_operations"],
    // Empty companion only; transcript payloads and the active projection stay untouched.
    41: ["session_transcript_active_event_facts"],
    // Empty ranking table; migration does not scan or rewrite transcripts.
    42: ["agent_tool_usage"],
    // Pending input columns and legacy retirement facts change together.
    43: ["session_pending_inputs"],
    44: ["session_members"],
    // Only the node definition changes; existing nodes are not rewritten.
    45: ["session_nodes"],
    // PostgreSQL-only transcript trigger replacement; SQLite advances metadata only.
    46: [],
    // PostgreSQL search-only migration; SQLite advances metadata only.
    47: [],
    // Continuation: recipient authority is a strict reader-floor step.
    [AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION]: ["session_recipient_authority"],
  },
  state: {
    [CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION]: [
      ...CLIENT_CREDENTIAL_SOURCE_TABLES,
      "sqlite_stat1",
      "sqlite_stat4",
    ],
    [MEETING_TRANSCRIPT_START_TIME_SCHEMA_VERSION]: [
      "meeting_transcript_sessions",
      "worker_environments",
    ],
    26: ["session_state_heads", "sqlite_stat1", "sqlite_stat4"],
    27: ["acp_replay_events", "skill_usage", "state_leases", "sqlite_stat1", "sqlite_stat4"],
    28: [
      "github_publication_requests",
      "github_personal_publication_requests",
      "github_repository_publication_requests",
    ],
    // Only shared-state version and content metadata change.
    30: [],
    31: [
      "local_workspace_projections",
      "local_workspace_manifest_nodes",
      "sqlite_stat1",
      "sqlite_stat4",
    ],
    // PostgreSQL-only index ordering; SQLite advances metadata only.
    32: [],
    // PostgreSQL-only partial-index ordering; SQLite advances metadata only.
    33: [],
    // Default cron identity is one machine-state binding; existing partition rows stay untouched.
    34: ["config_machine_state"],
    35: [
      "local_workspace_projections",
      // Online conversion later removes these retained pre-v35 rows.
      "local_workspace_manifest_nodes",
      "local_workspace_tree_packs",
      "local_workspace_source_path_sets",
    ],
    36: [
      "claw_installs",
      "template_installs",
      "claw_workspace_files",
      "template_workspace_files",
      "claw_package_refs",
      "template_package_refs",
      "claw_cron_refs",
      "template_cron_refs",
      "claw_mcp_server_refs",
      "template_mcp_server_refs",
      "agent_provenance",
      "sqlite_stat1",
      "sqlite_stat4",
    ],
    37: ["worker_environments"],
    38: ["session_repository_workspaces", "worker_workspace_pending_results"],
    39: ["worker_environments"],
    40: ["worker_environments"],
    41: ["operator_approvals"],
    42: ["worker_session_placements"],
  },
};
