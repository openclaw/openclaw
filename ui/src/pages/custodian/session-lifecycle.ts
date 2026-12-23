import type { SystemAgentChatParams } from "@openclaw/gateway-protocol";
import type { SystemAgentPluginReference } from "@openclaw/gateway-protocol/system-agent-context";
import {
  readSystemAgentSessionInvalidatedErrorDetails,
  readSystemAgentInferenceUnavailableErrorDetails,
} from "../../../../packages/gateway-protocol/src/system-agent-error-details.ts";
import { inferBasePathFromPathname, routeIdFromPath } from "../../app-route-paths.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { canCallGatewayMethod } from "../../lib/gateway-methods.ts";

export type CustodianSessionVariant = "onboarding" | "new-agent" | "caretaker";

export function canCallCustodianChat(snapshot: ApplicationGatewaySnapshot): boolean {
  return canCallGatewayMethod(snapshot, "openclaw.chat", "operator.admin", {
    requireAdvertisement: false,
  });
}

export function sessionVariant(
  onboarding: boolean,
  newAgentIntent: boolean,
): CustodianSessionVariant {
  return onboarding ? "onboarding" : newAgentIntent ? "new-agent" : "caretaker";
}

export function custodianChatParams(
  variant: CustodianSessionVariant,
  message?: string,
  plugin?: SystemAgentPluginReference,
): Pick<SystemAgentChatParams, "welcomeVariant" | "message" | "context"> {
  const variantParams = variant === "caretaker" ? {} : { welcomeVariant: variant };
  if (message === undefined) {
    return variantParams;
  }
  const { pathname, search } = window.location;
  const route = routeIdFromPath(pathname, inferBasePathFromPathname(pathname));
  const page =
    route === "custodian" && new URLSearchParams(search).get("from") === "chat" ? "chat" : route;
  return {
    ...variantParams,
    message,
    ...(page ? { context: { page, ...(plugin ? { plugin } : {}) } } : {}),
  };
}

export function hasCustodianUserInput(params: SystemAgentChatParams): boolean {
  return (
    params.message !== undefined ||
    params.wizardAnswer !== undefined ||
    params.wizardCancel !== undefined
  );
}

export function custodianFailure(error: unknown): {
  inferenceUnavailable: boolean;
  sessionInvalidated: boolean;
} {
  const details =
    error && typeof error === "object" ? (error as { details?: unknown }).details : undefined;
  return {
    inferenceUnavailable: readSystemAgentInferenceUnavailableErrorDetails(details) !== undefined,
    sessionInvalidated: readSystemAgentSessionInvalidatedErrorDetails(details) !== undefined,
  };
}
