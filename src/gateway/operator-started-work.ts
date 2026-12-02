import { matchesSessionTranscriptAddress } from "../config/sessions/transcript-store-identity.js";
import {
  matchesOperatorStartedWork,
  type OperatorStartedWorkSelector,
  type SessionWriteStartFacts,
} from "../infra/exec-request-context.js";
import { GatewayRequestAuthorityExpiredError } from "../infra/operator-authority-error.js";
import type { GatewayAccessGrantRef } from "../plugins/gateway-access-policy.types.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import type { ChatRef } from "../sessions/chat-ref.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { captureGatewayScopeMatcher } from "./session-runtime-scope.js";

export type SessionReadStartFacts = Pick<SessionWriteStartFacts, "scopes" | "principalKind">;

type StartedWork = {
  profileId: string;
  gatewayAccessGrant?: GatewayAccessGrantRef | null;
  session?: ChatRef & { sessionId: string };
  sessionRead?: SessionReadStartFacts;
  controller: AbortController;
};
const active = resolveGlobalSingleton(
  Symbol.for("openclaw.operatorStartedWork"),
  () => new Set<StartedWork>(),
);

/** Retain the requester recorded by admission. Permission writers own cancellation. */
export function registerOperatorStartedWork(params: {
  resolveGatewayContext?: GatewayContextResolver;
  profileId: string;
  gatewayAccessGrant?: GatewayAccessGrantRef | null;
  session?: ChatRef & { sessionId: string };
  sessionRead?: SessionReadStartFacts;
}) {
  const work: StartedWork = { ...params, controller: new AbortController() };
  bindGatewayContextResolver(work, params.resolveGatewayContext);
  active.add(work);
  return {
    signal: work.controller.signal,
    release: () => {
      active.delete(work);
    },
  };
}

/** Called only after the named-person permission write commits; never reads authority. */
export function cancelOperatorStartedWork(
  params: OperatorStartedWorkSelector & {
    resolveGatewayContext?: GatewayContextResolver;
    session?: ChatRef & { sessionId: string };
    lostReadAccess?: (facts: SessionReadStartFacts) => boolean;
  },
): void {
  const matchesGateway = captureGatewayScopeMatcher(params.resolveGatewayContext);
  for (const work of active) {
    if (!matchesOperatorStartedWork(params, work) || !matchesGateway(work)) {
      continue;
    }
    const target = params.session;
    if (target && !matchesSessionTranscriptAddress(work.session, target)) {
      continue;
    }
    if (work.sessionRead && params.lostReadAccess?.(work.sessionRead) === false) {
      continue;
    }
    active.delete(work);
    work.controller.abort(new GatewayRequestAuthorityExpiredError());
  }
}
