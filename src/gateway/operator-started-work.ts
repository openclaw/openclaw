import { sameSessionTranscriptStorePath } from "../config/sessions/transcript-store-identity.js";
import {
  matchesOperatorStartedWork,
  type OperatorStartedWorkSelector,
} from "../infra/exec-request-context.js";
import { GatewayRequestAuthorityExpiredError } from "../infra/operator-authority-error.js";
import type { GatewayAccessGrantRef } from "../plugins/gateway-access-policy.types.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import type { ChatRef } from "../sessions/chat-ref.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { captureGatewayScopeMatcher } from "./session-runtime-scope.js";

type StartedWork = {
  profileId: string;
  gatewayAccessGrant?: GatewayAccessGrantRef | null;
  session?: ChatRef & { sessionId: string };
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
  },
): void {
  const matchesGateway = captureGatewayScopeMatcher(params.resolveGatewayContext);
  for (const work of active) {
    if (!matchesOperatorStartedWork(params, work) || !matchesGateway(work)) {
      continue;
    }
    const target = params.session;
    if (
      target &&
      (!work.session ||
        work.session.agentId !== target.agentId ||
        work.session.sessionKey !== target.sessionKey ||
        work.session.sessionId !== target.sessionId ||
        !sameSessionTranscriptStorePath(work.session.storePath, target.storePath))
    ) {
      continue;
    }
    active.delete(work);
    work.controller.abort(new GatewayRequestAuthorityExpiredError());
  }
}
