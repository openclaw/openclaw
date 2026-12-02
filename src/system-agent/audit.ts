// OpenClaw audit helpers persist approved local-state changes.
import { randomUUID } from "node:crypto";
import { hashConfigRaw } from "../config/io.read-helpers.js";
import type { ConfigFileSnapshot } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSqliteAuditRecordWriter } from "../infra/sqlite-audit-record-store.async.js";
import { redactSecrets } from "../logging/redact.js";
import type { ActivateSetupInferenceParams } from "./setup-inference-core.js";

/**
 * Append-only audit log helpers for OpenClaw writes.
 *
 * Discovery and read-only commands stay quiet; persistent operations append a
 * SQLite entry under the shared state directory with config hashes and redacted details.
 */
export type SystemAgentAuditEntry = {
  timestamp: string;
  operation: string;
  summary: string;
  configPath?: string;
  configHashBefore?: string | null;
  configHashAfter?: string | null;
  details?: Record<string, unknown>;
};

export const SYSTEM_AGENT_AUDIT_SCOPE = "system-agent-audit";
export const SYSTEM_AGENT_AUDIT_MAX_ENTRIES = 50_000;
export const SYSTEM_AGENT_AUDIT_STORE_LABEL =
  "SQLite diagnostic_events/system-agent-audit state (latest 50000 rows)";

/** Append one OpenClaw audit entry and return its SQLite owner label. */
export async function appendSystemAgentAuditEntry(
  entry: Omit<SystemAgentAuditEntry, "timestamp">,
  opts: { env?: NodeJS.ProcessEnv } = {},
): Promise<string> {
  const record = redactSecrets({
    timestamp: new Date().toISOString(),
    ...entry,
  } satisfies SystemAgentAuditEntry);
  await createSqliteAuditRecordWriter<SystemAgentAuditEntry>({
    scope: SYSTEM_AGENT_AUDIT_SCOPE,
    maxEntries: SYSTEM_AGENT_AUDIT_MAX_ENTRIES,
    env: opts.env,
  }).register(`${record.timestamp}:${randomUUID()}`, record, Date.parse(record.timestamp));
  return SYSTEM_AGENT_AUDIT_STORE_LABEL;
}

/** Record the nonsecret outcome of verifying one setup candidate. */
export async function recordSetupInferenceVerification(
  params: Pick<
    ActivateSetupInferenceParams,
    "surface" | "recordSetupAudit" | "kind" | "automaticSetup" | "runtime"
  >,
  before: Pick<ConfigFileSnapshot, "path" | "raw">,
  modelRef: string,
): Promise<string | undefined> {
  if (params.surface !== "gateway" || params.recordSetupAudit === false) {
    return undefined;
  }
  const { readConfigFileSnapshot } = await import("../config/config.js");
  const after = await readConfigFileSnapshot().catch(() => null);
  try {
    await appendSystemAgentAuditEntry({
      operation: "openclaw.setup",
      summary: "Verified an AI access candidate through OpenClaw setup",
      configPath: after?.path ?? before.path,
      configHashBefore: hashConfigRaw(before.raw),
      configHashAfter: after ? hashConfigRaw(after.raw) : null,
      details: {
        modelRef,
        inferenceKind: params.kind,
        ...(params.automaticSetup ? { source: "automatic-setup" } : {}),
      },
    });
  } catch (error) {
    const warning = `Inference was verified, but OpenClaw could not record its audit entry: ${formatErrorMessage(error)}`;
    params.runtime.error?.(warning);
    return warning;
  }
  return undefined;
}
