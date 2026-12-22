import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import {
  ErrorCodes,
  type SessionCatalog,
  type SessionCatalogShareRoute,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  GATEWAY_STARTUP_RETRY_AFTER_MS,
  gatewayStartupUnavailableDetails,
} from "../../../packages/gateway-protocol/src/startup-unavailable.js";
import type {
  SessionCatalogCreateTarget,
  SessionCatalogProvider,
} from "../../plugins/session-catalog.js";
import { respondError } from "./response.js";
import type { GatewayRequestContext, RespondFn } from "./types.js";

export function respondMissingSessionCatalog(params: {
  method: string;
  catalogId: string;
  respond: RespondFn;
  context: Pick<GatewayRequestContext, "unavailableGatewayMethods">;
}): void {
  if (params.context.unavailableGatewayMethods?.size) {
    respondError(
      params.respond,
      ErrorCodes.UNAVAILABLE,
      `session catalog not published yet: ${params.catalogId}; gateway startup is still completing, retry`,
      {
        retryable: true,
        retryAfterMs: GATEWAY_STARTUP_RETRY_AFTER_MS,
        details: { ...gatewayStartupUnavailableDetails(), method: params.method },
      },
    );
    return;
  }
  respondError(
    params.respond,
    ErrorCodes.INVALID_REQUEST,
    `unknown session catalog: ${params.catalogId}`,
  );
}

export function catalogResult(
  provider: SessionCatalogProvider,
  shareRoute: SessionCatalogShareRoute | undefined,
  hosts: SessionCatalog["hosts"],
  error?: SessionCatalog["error"],
  createTarget?: SessionCatalogCreateTarget,
): SessionCatalog {
  return {
    id: provider.id,
    label: provider.label,
    ...(provider.requiresFreshList ? { requiresFreshList: true as const } : {}),
    capabilities: {
      ...(provider.supportsProfileRelation ? { profileRelation: true as const } : {}),
      continueSession: Boolean(provider.continueSession || provider.copyToGatewaySession),
      archive: Boolean(provider.archive),
      ...(provider.openTerminal ? { openTerminal: true } : {}),
      ...(createTarget
        ? {
            createSession: {
              model: createTarget.model,
              ...(provider.startTerminalSession ? { startTerminal: true } : {}),
            },
          }
        : {}),
      ...(provider.startTerminalSession ? { startTerminal: true } : {}),
    },
    ...(shareRoute ? { shareRoute } : {}),
    hosts,
    ...(error ? { error } : {}),
  };
}

export function catalogError(error: unknown): { code: string; message: string } {
  const record = asOptionalObjectRecord(error);
  const recordMessage = typeof record?.message === "string" ? record.message.trim() : "";
  const fallbackMessage = typeof error === "string" ? error.trim() : "";
  return {
    code: typeof record?.code === "string" && record.code ? record.code : "catalog_error",
    message: recordMessage || fallbackMessage || "session catalog provider failed",
  };
}
