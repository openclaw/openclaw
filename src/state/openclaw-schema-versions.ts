import { isRecord } from "@openclaw/normalization-core/record-coerce";

export const AGENT_ACTIVE_EVENT_FACTS_SCHEMA_VERSION = 41;
export const AGENT_TOOL_USAGE_SCHEMA_VERSION = 42;
export const AGENT_PENDING_INPUT_ENDINGS_SCHEMA_VERSION = 43;
export const AGENT_MEMBER_ACCESS_SCHEMA_VERSION = 44;
export const AGENT_ARCHIVE_UNDO_SCHEMA_VERSION = 45;
export const AGENT_TRANSCRIPT_SEARCH_OVERFLOW_SCHEMA_VERSION = 46;
export const AGENT_SEARCH_CASE_SCHEMA_VERSION = 47;
export const AGENT_TRAJECTORY_ARCHIVE_SCHEMA_VERSION = 48;
export const AGENT_CACHE_PROJECTION_SCHEMA_VERSION = 49;
export const AGENT_TRANSCRIPT_REPORT_RUNS_SCHEMA_VERSION = 50;
export const AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION = 51;
export const AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION = 52;

// Continuation's steps stay above every upstream step: when upstream takes a version, only these
// numbers and the shared-state number below move.
// The lineage step adds same-owner lineage columns, single-agent-DB adoption/staging/fencing,
// operation-level write-ahead effect ledger, and interrupted obligation tables.
// The recipient-authority step records durable session-key generations for delayed named returns.
export const OPENCLAW_AGENT_SCHEMA_VERSION = AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION;

export const AGENT_STRICT_READER_FLOOR = 43;
const AGENT_SCHEMA_READER_FLOOR = 45;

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

// Continuation's shared-state step adds same-owner lineage heads/members/intents/edges, adoption receipt
// projection, convergent payload transfers, and obligation_state/owner_lineage_id columns
// after upstream's own steps. The native reader's check needs the number itself on this line.
export const OPENCLAW_STATE_SCHEMA_VERSION = 44;
export const STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION = OPENCLAW_STATE_SCHEMA_VERSION;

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
