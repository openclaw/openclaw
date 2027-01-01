import type { OpenClawConfig } from "../../config/types.openclaw.js";

export type PreparedTalkSessionTarget = Readonly<{
  agentId: string;
  sessionKey: string;
  canonicalKey: string;
  storePath: string;
  assertCurrent(cfg: OpenClawConfig): void;
}>;
