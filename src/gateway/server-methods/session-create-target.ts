import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  type SessionsCreateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSessionCreateCatalogSelectionError } from "../session-create-model-selection.js";
import { resolveSessionCreateAgentId } from "../session-request-agent.js";
import { respondError } from "./response.js";
import { resolveRegisteredCatalogCreateTarget } from "./session-catalog.js";
import { resolveSessionCreateInitialTurn } from "./session-create-initial-turn.js";
import { resolveSessionRepositoryCreation } from "./session-create-project.js";
import type { RespondFn } from "./types.js";

export function resolveSessionCreateTarget(
  cfg: OpenClawConfig,
  p: SessionsCreateParams,
  parentSessionKey: string | undefined,
  respond: RespondFn,
) {
  const catalogId = normalizeOptionalString(p.catalogId);
  const catalogError = resolveSessionCreateCatalogSelectionError(p);
  if (catalogError) {
    respond(false, undefined, catalogError);
    return undefined;
  }
  const explicitlyRequestedKey = normalizeOptionalString(p.key);
  const explicitlyRequestedAgent = resolveSessionCreateAgentId(cfg, {
    key: explicitlyRequestedKey,
    agentId: p.agentId,
    parentSessionKey,
  });
  if (!explicitlyRequestedAgent.ok) {
    respond(false, undefined, explicitlyRequestedAgent.error);
    return undefined;
  }
  const catalogTarget = catalogId
    ? resolveRegisteredCatalogCreateTarget(catalogId, explicitlyRequestedAgent.agentId, cfg)
    : undefined;
  if (catalogTarget && !catalogTarget.ok) {
    respond(
      false,
      undefined,
      errorShape(
        catalogTarget.unknownCatalog ? ErrorCodes.INVALID_REQUEST : ErrorCodes.UNAVAILABLE,
        catalogTarget.message,
      ),
    );
    return undefined;
  }
  const initialTurn = resolveSessionCreateInitialTurn(p);
  if (!initialTurn) {
    respondError(
      respond,
      ErrorCodes.INVALID_REQUEST,
      "sessions.create attachments require usable content",
    );
    return undefined;
  }

  const repositoryCreation = resolveSessionRepositoryCreation(p, initialTurn.hasInitialTurn);
  if (!repositoryCreation.ok) {
    respond(false, undefined, repositoryCreation.error);
    return undefined;
  }
  const repository = repositoryCreation.value;
  return {
    catalogId,
    explicitlyRequestedKey,
    explicitlyRequestedAgent,
    catalogTarget,
    initialTurn,
    repository,
  };
}
