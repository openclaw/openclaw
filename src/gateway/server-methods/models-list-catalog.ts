import { hasCurrentPreparedModelCatalogReplacement } from "../../agents/prepared-model-runtime.lifecycle.js";
import {
  withCurrentReadAuthority,
  type CurrentReadAuthority,
} from "../../shared/current-read-authority.js";
import { readPreparedCatalog } from "../server-model-catalog-auth.js";
import type { GatewayModelCatalogContext } from "./models-list-context.js";

export async function readModelsListCatalog(
  context: GatewayModelCatalogContext,
  agentId: string,
  authority?: CurrentReadAuthority,
) {
  const read = () => readPreparedCatalog(context, agentId);
  let catalog = await withCurrentReadAuthority(authority, read);
  await withCurrentReadAuthority(authority, () => {});
  if (catalog && hasCurrentPreparedModelCatalogReplacement(catalog)) {
    catalog = await withCurrentReadAuthority(authority, read);
    await withCurrentReadAuthority(authority, () => {});
  }
  return catalog;
}
