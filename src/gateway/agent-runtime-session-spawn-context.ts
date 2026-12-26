import type { ProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { SessionPermissionMode } from "../../packages/gateway-protocol/src/schema/sessions-row.js";
import type { SessionEntry } from "../config/sessions/types.js";

export type AgentRuntimeSpawnModelAutoSelection = {
  model: string;
  hasFallbackOrigin: boolean;
  authProfileOverrideSource?: "auto";
};

export type AgentRuntimeSessionSpawnContext = {
  requesterProfileId?: string;
  gitContributorProfileId?: string;
  requesterSenderIsOwner?: boolean;
  completionOwnerSessionKey?: string;
  createdIndependently?: true;
  resolvedModel?: ProviderModelRef;
  inheritedPermissionMode?: SessionPermissionMode;
  inheritedToolPolicy: {
    version: 1;
    telegramPostingRestrictions?: SessionEntry["inheritedTelegramPostingRestrictions"];
    allow: string[];
    deny: string[];
    delegatedToolPolicy?: SessionEntry["delegatedToolPolicy"];
  };
  spawnModelAutoSelection?: AgentRuntimeSpawnModelAutoSelection;
};
