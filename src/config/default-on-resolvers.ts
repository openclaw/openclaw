import type { OpenClawConfig } from "./types.openclaw.js";

// Runtime readers for booleans that are on unless explicitly set to false.
// Settings hints for these paths are checked against them in schema.inherited-defaults.test.ts.

export function isControlUiConfigEnabled(cfg: OpenClawConfig): boolean {
  return cfg.gateway?.controlUi?.enabled !== false;
}

export function isUpdateCheckOnStartEnabled(cfg: OpenClawConfig): boolean {
  return cfg.update?.checkOnStart !== false;
}

export function isAcpDispatchConfigEnabled(cfg: OpenClawConfig): boolean {
  return cfg.acp?.dispatch?.enabled !== false;
}

export function isDefaultCompactionEnabled(cfg: OpenClawConfig | undefined): boolean {
  return cfg?.agents?.defaults?.compaction?.enabled !== false;
}

export function isAgentToAgentConfigEnabled(cfg: OpenClawConfig): boolean {
  return cfg.tools?.agentToAgent?.enabled !== false;
}

export function isTranscriptsConfigEnabled(cfg: OpenClawConfig | undefined): boolean {
  return cfg?.transcripts?.enabled !== false;
}
