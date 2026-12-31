import type { ModelChoice } from "../../../packages/gateway-protocol/src/schema/agents-models-skills.js";
import type { ModelsListResult } from "../../../packages/gateway-protocol/src/schema/model-catalog.js";
import type { ChatAccountSelection } from "../../../packages/gateway-protocol/src/schema/users.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { CurrentReadAuthority } from "../../shared/current-read-authority.js";
import type { UserModelAccountSelection } from "../model-account-authority.js";
import type { GatewayTurnModel } from "../session-turn-model.types.js";

export const chatMetadataSessionFields = [
  "sessionId",
  "lifecycleRevision",
  "sessionStartedAt",
  "spawnDepth",
  "agentHarnessId",
  "agentRuntimeOverride",
  "modelSelectionLocked",
  "pluginOwnerId",
  "providerOverride",
  "parentSessionKey",
  "modelOverride",
  "modelOverrideSource",
  "modelOverrideRouteResolution",
  "modelOverrideFallbackOriginProvider",
  "modelOverrideFallbackOriginModel",
  "authProfileOverride",
  "authProfileOverrideSource",
  "authProfileOverrideCompactionCount",
  "execHost",
] as const satisfies readonly (keyof SessionEntry)[];

export type ChatMetadataSessionEntry = Partial<
  Pick<SessionEntry, (typeof chatMetadataSessionFields)[number]>
>;

export function readChatMetadataSessionField(
  entry: ChatMetadataSessionEntry | undefined,
  field: (typeof chatMetadataSessionFields)[number],
) {
  return field === "agentHarnessId" && entry?.modelSelectionLocked !== true
    ? undefined
    : entry?.[field];
}

export type ChatMetadataReadParams = {
  agentId: string;
  includeModels?: boolean;
  ifRevision?: string;
  sessionKey?: string;
  storePath?: string;
  requesterProfileId?: string;
  sessionEntry?: ChatMetadataSessionEntry;
  turnModel?: GatewayTurnModel;
  workerInference?: "worker";
  isCurrent?: () => boolean;
  assertCurrent?: () => void;
  withCurrent?: CurrentReadAuthority["withCurrent"];
  beforeRequest?: () => void;
  release?: () => void;
  draftAccountSelection?: UserModelAccountSelection;
};

export type ChatMetadataResult = {
  revision?: string;
  unchanged?: true;
  commands?: unknown[];
  models?: ModelChoice[];
  modelSelectionPolicy?: ModelsListResult["modelSelectionPolicy"];
  swarmEnabled: boolean;
  runtimeSelectionLocked?: boolean;
  requiredWorkerInferenceProfileId?: string;
  accountSelection?: ChatAccountSelection;
};
