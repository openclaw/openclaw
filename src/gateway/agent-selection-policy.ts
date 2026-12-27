import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { ModelsListResult } from "../../packages/gateway-protocol/src/schema/model-catalog.js";
import type { ModelRef } from "../agents/model-ref-shared.js";
import type { ModelVisibilityPolicy } from "../agents/model-visibility-policy.js";
import { ToolAuthorizationError } from "../agents/tool-input-error.js";

export function resolveAgentSelectionPolicy(
  visibility: ModelVisibilityPolicy,
  primary: ModelRef | undefined,
): ModelsListResult["modelSelectionPolicy"] {
  if (!primary || visibility.allows(primary)) {
    return undefined;
  }
  let defaultModel: string | null = null;
  try {
    const selection = visibility.resolveSelection({ ...primary, routeResolution: "resolved" });
    if (selection) {
      defaultModel = buildModelCatalogRef(selection.provider, selection.model);
    }
  } catch (error) {
    if (!(error instanceof ToolAuthorizationError)) {
      throw error;
    }
  }
  return { restricted: true, defaultModel };
}
