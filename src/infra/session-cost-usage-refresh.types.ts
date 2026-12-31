import type { SessionActorStorageBinding } from "../config/sessions/session-actor-storage-binding.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { SessionCostUsageRollupRow } from "./session-cost-usage-cache.kernel.js";

export type UsageCostRefreshRequest = {
  agentId: string;
  config?: OpenClawConfig;
  storePath: string;
  databasePath?: string;
  env?: NodeJS.ProcessEnv;
  sessionActor?: SessionActorStorageBinding;
  sessionFiles?: string[];
  rebuildRows?: SessionCostUsageRollupRow[];
  staleFiles?: number;
  coalesce?: boolean;
  publish?: boolean;
};
