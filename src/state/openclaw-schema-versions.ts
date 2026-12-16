import { isRecord } from "@openclaw/normalization-core/record-coerce";

export const AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION = 41;
export const AGENT_TOOL_USAGE_SCHEMA_VERSION = 42;
export const AGENT_PENDING_INPUT_ENDINGS_SCHEMA_VERSION = 43;
export const AGENT_MEMBER_ACCESS_SCHEMA_VERSION = 44;
export const AGENT_ARCHIVE_UNDO_SCHEMA_VERSION = 45;
export const AGENT_TRANSCRIPT_SEARCH_OVERFLOW_SCHEMA_VERSION = 46;
export const AGENT_SEARCH_CASE_SCHEMA_VERSION = 47;
export const AGENT_TRAJECTORY_ARCHIVE_SCHEMA_VERSION = 48;
export const AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION = 49;
export const AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION = 50;

// v50 (continuation) adds same-owner lineage columns, single-agent-DB adoption/staging/fencing,
// operation-level write-ahead effect ledger, and interrupted obligation tables.
// v47 indexes PostgreSQL keywords independently of the database case locale.
// v46 keeps transcripts when PostgreSQL cannot represent their search vector.
// v49 (continuation) records durable session-key recipient-authority generations for delayed
// named returns after upstream's v48.
// v45 reserves a private archive occurrence marker without inferring authority for existing rows.
// v44 stores optional per-session invitation levels.
// v43 records pending-input endings and reserves their original-source envelope.
// v42 adds opt-in, decayed tool usage without backfilling transcripts.
// v41 keeps active transcript byte and dependency facts outside payload overflow chains.
// v40 commits durable session creation receipts with their original incarnation.
// v39 retains cold transcript navigation while payloads remain in their verified archives.
// v38 splits punctuation-joined PostgreSQL full-text tokens like SQLite FTS5.
// v37 stores cold transcript windows in ordered, independently bounded archive chunks.
// v36 indexes PostgreSQL memory exact-path candidates without changing ranking.
// v35 extends native PostgreSQL index ordering to predicate-proven non-null keys.
// v34 aligns non-null PostgreSQL index keys with default query ordering.
// v33 adds a stored PostgreSQL binary vector candidate projection.
// v32 replaces the PostgreSQL vector decoder without rewriting canonical rows.
export const OPENCLAW_AGENT_SCHEMA_VERSION = AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION;

// Agent reader floor (`schema_meta.min_reader`): the oldest agent schema whose builds may open a
// store. Every agent floor publisher calls `agentReaderFloor`; `check:schema-reader-floor` fails
// when either constant below changes, because raising a floor locks older builds out.
/** The highest agent schema whose migration step older readers cannot read; additive steps keep it. */
export const AGENT_STRICT_READER_FLOOR = 43;
/** Floor of an agent store with no floor-aware history: a fresh store, or one upgraded from below v43. */
const AGENT_SCHEMA_READER_FLOOR = 45;

/**
 * The floor an agent store publishes when it reaches `targetVersion`. A store from v43 on keeps
 * its recorded floor (or its version when none is recorded); readers before v43 ignore floors,
 * so older and fresh stores start from `AGENT_SCHEMA_READER_FLOOR`. Never above the target, and
 * never below `AGENT_STRICT_READER_FLOOR`.
 */
export function agentReaderFloor(
  previous: { version: number; minReader?: number } | undefined,
  targetVersion: number,
): number {
  const existing =
    previous && previous.version >= AGENT_PENDING_INPUT_ENDINGS_SCHEMA_VERSION
      ? (previous.minReader ?? previous.version)
      : AGENT_SCHEMA_READER_FLOOR;
  return Math.min(
    targetVersion,
    Math.max(
      existing,
      AGENT_STRICT_READER_FLOOR,
      targetVersion >= AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION
        ? AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION
        : targetVersion >= AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION
          ? AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION
          : 0,
    ),
  );
}

// v42 reserves confirmed worker-loss predecessor metadata on placements.
// v41 retains the trusted approval requester profile without inferring historical identity.
// v40 retains the original provisioning source before worker allocation and recovery.
// v39 retains worker policy and uncertain pause/resume operations across restart.
// v38 retains repository disk authority and the original authority of pending results.
// v37 retains immutable provider resource identity through environment teardown.
// v36 migrates released starter tables and provenance to canonical Template names.
// v35 replaces per-worktree workspace nodes with shared immutable trees and scan fingerprints.
// v34 binds the default cron partition independently of the state directory.
// v33 extends native PostgreSQL index ordering to predicate-proven non-null keys.
// v32 aligns non-null PostgreSQL index keys with default query ordering.
// v31 stores local workspace baselines by path and checkpoints as recoverable deltas.
// v30 fences ordinary automation timing and delivery policies from older schedulers.
// v29 moves client credentials and native socket material to the local credential owner.
// v28 retains the requested GitHub PR draft choice across recovery.
// v27 removes unused replay/skill indexes and narrows the lease-owner index.
// v26 stores session state heads directly in their composite primary-key tree.
// v25 prevents older readers from dropping recovered subagent operator restrictions.
// v24 replaces retained task indexes with ordered cron history indexes.
// v23 persists normalized meeting transcript chronology.
// v22 promotes ACP resume keys and explicit portable cursor identities.
// v21 derives meeting transcript selectors and bounded delivery retention columns.
// v20 fences possibly delivered cron completions across restart recovery.
// v19 preserves original channel-owner authorization across recovery.
// v18 binds shared GitHub publication to its original requesting authority.
// v17 records one-use prepared worker capacity and node workspace ownership.
// v16 makes Skill Workshop ownership directory-based instead of row-provenance-based.
// v15 removes redundant agent/session projections from conversation bindings.
// v14 retains unknown creator namespaces on historical cron jobs.
// v13 keeps cron jobs and subagent runs canonical in JSON, removing unused projections.
// v12 folds singleton state into config_machine_state and retires write-only cron epochs.
// v11 retires the legacy skill curator lifecycle and write-only proposal origin runs.
// v10 retires six dead tables that shipped without runtime owners.
// v9 stores in-root agent database registry paths relative to the state dir.
// v8 records cloud-placement execution mode and mode-aware turn claims.
// v7 retires the inert shared commitments table.
// v6 makes every committed shared-state table part of the canonical runtime schema.
// v5 records durable cloud-worker result refs on pending workspace fences.
// v43 (continuation) adds same-owner lineage heads/members/intents/edges, adoption receipt
// projection, convergent payload transfers, and obligation_state/owner_lineage_id columns.
export const STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION = 43;
export const OPENCLAW_STATE_SCHEMA_VERSION = STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION;

export type OpenClawSchemaVersions = {
  state: number;
  agent: number;
};

export function parseOpenClawSchemaVersions(value: unknown): OpenClawSchemaVersions | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { state, agent } = value;
  if (
    typeof state !== "number" ||
    !Number.isInteger(state) ||
    state < 0 ||
    typeof agent !== "number" ||
    !Number.isInteger(agent) ||
    agent < 0
  ) {
    return undefined;
  }
  return { state, agent };
}

export function parsePackageOpenClawSchemaVersions(
  packageJson: unknown,
): OpenClawSchemaVersions | undefined {
  if (!isRecord(packageJson)) {
    return undefined;
  }
  const openclaw = packageJson.openclaw;
  if (openclaw !== undefined) {
    if (!isRecord(openclaw)) {
      return undefined;
    }
    const schemaVersions = openclaw.schemaVersions;
    if (schemaVersions !== undefined) {
      return parseOpenClawSchemaVersions(schemaVersions);
    }
  }
  // Published OpenClaw stable releases through 2026.7.1 used schema 1 before
  // declaring it in package metadata. Unknown versions and replacement packages
  // cannot inherit that shipped contract. See database-schemas/integrity-and-recovery.
  if (packageJson.name !== "openclaw" || typeof packageJson.version !== "string") {
    return undefined;
  }
  const legacy = /^2026\.([1-7])\.([1-9]\d*)$/.exec(packageJson.version);
  if (
    !legacy ||
    !Number.isSafeInteger(Number(legacy[2])) ||
    (legacy[1] === "7" && legacy[2] !== "1")
  ) {
    return undefined;
  }
  return { state: 1, agent: 1 };
}
