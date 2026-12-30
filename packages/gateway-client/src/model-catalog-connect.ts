import type { GATEWAY_CLIENT_CAPS } from "@openclaw/gateway-protocol/client-info";
import type { GATEWAY_SERVER_CAPS, ConnectParams } from "@openclaw/gateway-protocol/frame-guards";

const MODEL_CATALOG_SNAPSHOT: typeof GATEWAY_CLIENT_CAPS.MODEL_CATALOG_SNAPSHOT =
  "model-catalog-snapshot" satisfies typeof GATEWAY_SERVER_CAPS.MODEL_CATALOG_SNAPSHOT;

type ModelCatalogConnect = Pick<
  ConnectParams,
  "modelCatalog" | "caps" | "knownModelCatalogRevision"
>;

export function resolveModelCatalogConnect(params: {
  modelCatalog?: ConnectParams["modelCatalog"];
  knownModelCatalogRevision?: string;
  caps?: readonly string[];
  serverCapabilities: readonly string[];
}): ModelCatalogConnect {
  const result: ModelCatalogConnect = {
    caps: params.caps?.filter((cap) => cap !== MODEL_CATALOG_SNAPSHOT),
  };
  if (params.serverCapabilities.includes(MODEL_CATALOG_SNAPSHOT)) {
    const modelCatalog = params.modelCatalog;
    if (modelCatalog !== undefined) {
      result.modelCatalog = modelCatalog;
      (result.caps ??= []).push(MODEL_CATALOG_SNAPSHOT);
      if (
        params.serverCapabilities.includes(
          "model-catalog-revision" satisfies typeof GATEWAY_SERVER_CAPS.MODEL_CATALOG_REVISION,
        )
      ) {
        result.knownModelCatalogRevision = params.knownModelCatalogRevision;
      }
    }
  }
  return result;
}
