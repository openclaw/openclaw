import type {
  ModelsListResult,
  ModelsListParams,
} from "../../../packages/gateway-protocol/src/schema/model-catalog.js";
import type { RuntimeAuthMaterialization } from "../../agents/auth-profiles/runtime-materializations.js";
import type {
  createModelCatalogDecisions,
  ModelCatalogDecisionParams,
} from "../../agents/model-catalog-decisions.js";
import type { ModelCatalogSnapshot } from "../../agents/model-catalog.types.js";
import type { createOpenAIModelRoutesResolver } from "../../agents/openai-model-routes.js";
import type { ResolvedPublishedModelCatalogOwner } from "../../agents/prepared-model-catalog.types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CurrentReadAuthority } from "../../shared/current-read-authority.js";
import type { ChatMetadataReadParams } from "./chat-metadata-contract.js";
import type { GatewayRequestContext } from "./shared-types.js";

export type GatewayModelCatalogContext = Pick<
  GatewayRequestContext,
  "getRuntimeConfig" | "loadGatewayModelCatalogSnapshot"
> & {
  logGateway: Pick<GatewayRequestContext["logGateway"], "debug">;
};

type ModelsListCatalogSource =
  | { kind: "gateway"; context: GatewayModelCatalogContext }
  | {
      kind: "published";
      owner: ResolvedPublishedModelCatalogOwner & {
        authMaterializations: readonly RuntimeAuthMaterialization[];
      };
    };

export type BuildModelsListResultParams = {
  source: ModelsListCatalogSource;
  agentId?: string;
  requesterProfileId?: string;
  readScope?: ChatMetadataReadParams;
  publicationScope?: Pick<
    ChatMetadataReadParams,
    "isCurrent" | "assertCurrent" | "withCurrent" | "beforeRequest"
  >;
  preparationAuthority?: CurrentReadAuthority;
  bindAccountLinks?: PreparedModelsListRequest["bindAccountLinks"];
  params: ModelsListParams;
  waitForCatalogRefresh?: true;
  /** Stops for two turns, as one is too short for WebSocket requests. Refreshes again once if the catalog is replaced. */
  yieldBetweenSteps?: boolean;
  includeManualSelection?: boolean;
  preloadedCatalog?: {
    agentId: string;
    config: OpenClawConfig;
    snapshot: ModelCatalogSnapshot;
  };
  catalogProjector?: ReturnType<typeof createModelCatalogDecisions>;
  preloadedOnly?: boolean;
  routeResolverFactory?: typeof createOpenAIModelRoutesResolver;
};

export type PreparedModelsListRequest = {
  agentId: string;
  params: ModelsListParams;
  waitForCatalogRefresh?: true;
  includeManualSelection?: boolean;
  requesterProfileId?: string;
  readScope?: ChatMetadataReadParams;
  bindAccountLinks?: (isCurrent: () => boolean) => void;
};

export function usesRequesterModelDefaults({
  params,
  readScope,
}: Pick<PreparedModelsListRequest, "params" | "readScope">) {
  return params.view !== "provider-config" && !readScope?.sessionKey && !readScope?.sessionEntry;
}

export const preparedRecordingCatalog = new WeakMap<
  ModelsListResult["models"],
  { projector: ReturnType<typeof createModelCatalogDecisions>; params: ModelCatalogDecisionParams }
>();
