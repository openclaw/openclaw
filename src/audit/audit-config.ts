import type { OpenClawConfig } from "../config/types.openclaw.js";

export type AuditMessageMode = "off" | "direct" | "all";

export function isAuditLedgerEnabled(cfg: OpenClawConfig | undefined): boolean {
  return cfg?.logging?.audit?.enabled !== false;
}

export function isExecutionIdentityCollectionEnabled(cfg: OpenClawConfig | undefined): boolean {
  return isAuditLedgerEnabled(cfg) && cfg?.logging?.audit?.executionIdentity === true;
}

export function resolveAuditMessageMode(cfg: OpenClawConfig | undefined): AuditMessageMode {
  return cfg?.logging?.audit?.messages ?? "off";
}
