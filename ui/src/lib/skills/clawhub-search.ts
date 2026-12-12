import type { SkillsCategoriesResult, SkillsSearchResult } from "@openclaw/gateway-protocol";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { formatUiError } from "../format-error.ts";

export type ClawHubSearchResult = SkillsSearchResult["results"][number];

export type SkillCategoryDirectory = SkillsCategoriesResult & { error?: string };

export async function loadSkillCategories(
  client: GatewayBrowserClient,
): Promise<SkillCategoryDirectory> {
  try {
    return await client.request<SkillsCategoriesResult>("skills.categories", {});
  } catch (error) {
    // The optional taxonomy must not hold a usable, independently ranked feed.
    return { categories: [], error: formatUiError(error) };
  }
}
