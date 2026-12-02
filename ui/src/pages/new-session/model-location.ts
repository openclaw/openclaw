import {
  buildModelCatalogRef,
  parseModelCatalogRef,
} from "@openclaw/model-catalog-core/model-catalog-refs";
import { containsAsciiControlCharacter } from "@openclaw/normalization-core/string-normalization";
import { routeSearch } from "../../app-route-paths.ts";
import { newSessionLocationFromSearch, type NewSessionRouteData } from "./location.ts";

function requestedModel(value: string | null): string | undefined {
  if (!value || value.length > 2048 || containsAsciiControlCharacter(value)) {
    return undefined;
  }
  const parsed = parseModelCatalogRef(value);
  return parsed ? buildModelCatalogRef(parsed.provider, parsed.modelId) : undefined;
}

export function newSessionModelSearch(agentId: string, model: string): string {
  return routeSearch({ agent: agentId, model: requestedModel(model) });
}

export function newSessionModelLocationFromSearch(
  search: string,
): Pick<NewSessionRouteData, "agentId" | "catalogId" | "group" | "requestedModel"> {
  const location = newSessionLocationFromSearch(search);
  const model = location.catalogId
    ? undefined
    : requestedModel(new URLSearchParams(search).get("model"));
  return model ? { ...location, requestedModel: model } : location;
}
