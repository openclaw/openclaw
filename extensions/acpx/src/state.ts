import {
  asFiniteNumber,
  asOptionalObjectRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";

export const ACPX_PROCESS_LEASE_NAMESPACE = "process-leases";
export const ACPX_PROCESS_LEASE_MAX_ENTRIES = 4096;

export const ACPX_GATEWAY_INSTANCE_NAMESPACE = "gateway-instance";
export const ACPX_GATEWAY_INSTANCE_KEY = "current";
export const ACPX_GATEWAY_INSTANCE_MAX_ENTRIES = 1;

export const ACPX_CONTEXT_ENGINE_BINDING_NAMESPACE = "context-engine-bindings";
export const ACPX_CONTEXT_ENGINE_BINDING_MAX_ENTRIES = 4096;

export type AcpContextEngineBinding = {
  schemaVersion: 1;
  engineId: string;
  mode: "thread_bootstrap";
  epoch: string;
  fingerprint?: string;
  state: "pending" | "acked";
  acpSessionId?: string;
  updatedAtMs: number;
};

export function normalizeAcpContextEngineBinding(
  value: unknown,
): AcpContextEngineBinding | undefined {
  const record = asOptionalObjectRecord(value);
  const engineId = normalizeOptionalString(record?.engineId);
  const epoch = normalizeOptionalString(record?.epoch);
  const updatedAtMs = asFiniteNumber(record?.updatedAtMs);
  if (
    !record ||
    record.schemaVersion !== 1 ||
    !engineId ||
    record.mode !== "thread_bootstrap" ||
    !epoch ||
    (record.state !== "pending" && record.state !== "acked") ||
    updatedAtMs === undefined
  ) {
    return undefined;
  }
  const fingerprint = normalizeOptionalString(record.fingerprint);
  const acpSessionId = normalizeOptionalString(record.acpSessionId);
  return {
    schemaVersion: 1,
    engineId,
    mode: "thread_bootstrap",
    epoch,
    ...(fingerprint ? { fingerprint } : {}),
    state: record.state,
    ...(acpSessionId ? { acpSessionId } : {}),
    updatedAtMs: Math.trunc(updatedAtMs),
  };
}

export type AcpxGatewayInstanceRecord = {
  instanceId: string;
  createdAt: number;
};

export function normalizeAcpxGatewayInstanceRecord(
  value: unknown,
): AcpxGatewayInstanceRecord | undefined {
  const record = asOptionalObjectRecord(value);
  const instanceId = normalizeOptionalString(record?.instanceId);
  if (!instanceId) {
    return undefined;
  }
  return {
    instanceId,
    createdAt: Math.trunc(asFiniteNumber(record?.createdAt) ?? 0),
  };
}
