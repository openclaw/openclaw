import { CLIENT_CREDENTIAL_SOURCE_TABLES } from "../infra/client-credential-schema.js";
import { AGENT_TRAJECTORY_STORAGE_SCHEMA_VERSION } from "./openclaw-agent-db-contract.js";
import { AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION } from "./openclaw-agent-recipient-authority-schema.js";
import { TRANSCRIPT_REPORT_RUN_TABLES } from "./openclaw-agent-transcript-report-runs-schema.js";
import { AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION } from "./openclaw-schema-versions.js";
import {
  CLIENT_CREDENTIAL_CUTOVER_SCHEMA_VERSION,
  MEETING_TRANSCRIPT_START_TIME_SCHEMA_VERSION,
} from "./openclaw-state-db-contract.js";
import { stateContinuationLineageMigration } from "./openclaw-state-db-schema-v44-continuation-lineage.js";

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
    32: [],
    33: [],
    34: [],
    35: [],
    36: [],
    37: ["session_transcript_cold_archive_chunks"],
    38: [],
    39: ["transcript_events"],
    40: ["session_creation_operations"],
    41: ["session_transcript_active_event_facts"],
    42: ["agent_tool_usage"],
    43: ["session_pending_inputs"],
    44: ["session_members"],
    45: ["session_nodes"],
    46: [],
    47: [],
    48: ["trajectory_archive_runs", "trajectory_archive_state"],
    49: [],
    [AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION]: TRANSCRIPT_REPORT_RUN_TABLES,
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
    30: [],
    31: [
      "local_workspace_projections",
      "local_workspace_manifest_nodes",
      "sqlite_stat1",
      "sqlite_stat4",
    ],
    32: [],
    33: [],
    34: ["config_machine_state"],
    35: [
      "local_workspace_projections",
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
    43: [
      "meeting_transcript_sessions",
      "meeting_transcript_utterances",
      "meeting_transcript_summaries",
      "sqlite_stat1",
      "sqlite_stat4",
    ],
    [stateContinuationLineageMigration.version]: stateContinuationLineageMigration.tables,
  },
};
