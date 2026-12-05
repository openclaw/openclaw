import type { GATEWAY_CLIENT_CAPS } from "@openclaw/gateway-protocol/client-info";
import type { GATEWAY_SERVER_CAPS, ConnectParams } from "@openclaw/gateway-protocol/frame-guards";

const MODEL_CATALOG_SNAPSHOT: typeof GATEWAY_CLIENT_CAPS.MODEL_CATALOG_SNAPSHOT =
  "model-catalog-snapshot" satisfies typeof GATEWAY_SERVER_CAPS.MODEL_CATALOG_SNAPSHOT;

const MODEL_CATALOG_REVISION: typeof GATEWAY_CLIENT_CAPS.MODEL_CATALOG_REVISION =
  "model-catalog-revision" satisfies typeof GATEWAY_SERVER_CAPS.MODEL_CATALOG_REVISION;

const MODEL_CATALOG_RELEASE: typeof GATEWAY_CLIENT_CAPS.MODEL_CATALOG_RELEASE =
  "model-catalog-release" satisfies typeof GATEWAY_SERVER_CAPS.MODEL_CATALOG_RELEASE;

/** A requested snapshot opts in only after the server advertises its connect field. */
export function resolveModelCatalogConnect(params: {
  modelCatalog?: ConnectParams["modelCatalog"];
  deferModelCatalog?: boolean;
  knownModelCatalogRevision?: ConnectParams["knownModelCatalogRevision"];
  caps?: readonly string[];
  serverCapabilities: readonly string[];
}): Pick<ConnectParams, "modelCatalog" | "knownModelCatalogRevision" | "caps"> {
  const modelCatalog = params.serverCapabilities.includes(MODEL_CATALOG_SNAPSHOT)
    ? params.modelCatalog
    : undefined;
  const caps = params.caps?.filter(
    (cap) =>
      cap !== MODEL_CATALOG_SNAPSHOT &&
      cap !== MODEL_CATALOG_REVISION &&
      cap !== MODEL_CATALOG_RELEASE,
  );
  if (modelCatalog === undefined) {
    return { caps };
  }
  const revision = params.serverCapabilities.includes(MODEL_CATALOG_REVISION);
  return {
    modelCatalog,
    ...(revision ? { knownModelCatalogRevision: params.knownModelCatalogRevision } : {}),
    caps: [
      ...(caps ?? []),
      MODEL_CATALOG_SNAPSHOT,
      ...(revision ? [MODEL_CATALOG_REVISION] : []),
      ...(params.deferModelCatalog && params.serverCapabilities.includes(MODEL_CATALOG_RELEASE)
        ? [MODEL_CATALOG_RELEASE]
        : []),
    ],
  };
}
