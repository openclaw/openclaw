import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import type { ChatMetadataResult, ChatMetadataSessionEntry } from "./chat-metadata-contract.js";

export type ChatStartupProjectionReadParams = {
  agentId: string;
  sessionKey?: string;
  sessionEntry?: ChatMetadataSessionEntry;
  readPolicy?: "current" | "ready" | "on-demand";
};

export type ChatStartupProjectionResult = {
  commandsRevision?: string;
  metadata?: Pick<
    ChatMetadataResult,
    "commands" | "swarmEnabled" | "requiredWorkerInferenceProfileId"
  >;
  sessionModelCatalog?: ModelCatalogEntry[];
  defaultModelCatalog?: ModelCatalogEntry[];
};
