import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import type {
  ChatMetadataReadParams,
  ChatMetadataResult,
  ChatMetadataSessionEntry,
} from "./chat-metadata-contract.js";

export type ChatStartupProjectionReadParams = {
  agentId: string;
  sessionKey?: string;
  sessionEntry?: ChatMetadataSessionEntry;
  turnModel?: ChatMetadataReadParams["turnModel"];
  readPolicy?: "current" | "ready";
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
