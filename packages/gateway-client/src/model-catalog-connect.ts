import type { GATEWAY_CLIENT_CAPS } from "@openclaw/gateway-protocol/client-info";
import type { GATEWAY_SERVER_CAPS, ConnectParams } from "@openclaw/gateway-protocol/frame-guards";

const MODEL_CATALOG_SNAPSHOT: typeof GATEWAY_CLIENT_CAPS.MODEL_CATALOG_SNAPSHOT =
  "model-catalog-snapshot" satisfies typeof GATEWAY_SERVER_CAPS.MODEL_CATALOG_SNAPSHOT;

const MODEL_CATALOG_REVISION: typeof GATEWAY_CLIENT_CAPS.MODEL_CATALOG_REVISION =
  "model-catalog-revision" satisfies typeof GATEWAY_SERVER_CAPS.MODEL_CATALOG_REVISION;

/** A requested snapshot opts in only after the server advertises its connect field. */
export function resolveModelCatalogConnect(params: {
  modelCatalog?: ConnectParams["modelCatalog"];
  knownModelCatalogRevision?: ConnectParams["knownModelCatalogRevision"];
  caps?: readonly string[];
  serverCapabilities: readonly string[];
}): Pick<ConnectParams, "modelCatalog" | "knownModelCatalogRevision" | "caps"> {
  const modelCatalog = params.serverCapabilities.includes(MODEL_CATALOG_SNAPSHOT)
    ? params.modelCatalog
    : undefined;
  const caps = params.caps?.filter(
    (cap) => cap !== MODEL_CATALOG_SNAPSHOT && cap !== MODEL_CATALOG_REVISION,
  );
  if (modelCatalog === undefined) {
    return { caps };
  }
  const revision = params.serverCapabilities.includes(MODEL_CATALOG_REVISION);
  return {
    modelCatalog,
    ...(revision ? { knownModelCatalogRevision: params.knownModelCatalogRevision } : {}),
    caps: [...(caps ?? []), MODEL_CATALOG_SNAPSHOT, ...(revision ? [MODEL_CATALOG_REVISION] : [])],
  };
}
