import { createChangeListeners } from "../../../../src/shared/listeners.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { gatewayPresentationScope } from "../../app/gateway-presentation-scope.ts";
import { areUiSessionKeysEquivalent } from "../../lib/sessions/session-key.ts";

type AgentChatStart = {
  sessionKey: string;
  client: GatewayBrowserClient;
  claimed: boolean;
  isCurrent: () => boolean;
  finish: () => void;
};

type AgentChatStarts = {
  pending?: AgentChatStart;
  changes: ReturnType<typeof createChangeListeners>;
};

const owners = new WeakMap<ApplicationContext, AgentChatStarts>();

function startsFor(context: ApplicationContext): AgentChatStarts {
  let owner = owners.get(context);
  if (!owner) {
    owner = { changes: createChangeListeners() };
    owners.set(context, owner);
  }
  return owner;
}

export function requestExplicitAgentStart(context: ApplicationContext, sessionKey: string): void {
  const owner = startsFor(context);
  owner.pending?.finish();
  const client = context.gateway.snapshot.client;
  if (!client || context.gateway.snapshot.phase !== "connected") {
    return;
  }
  const pathname = context.router.getState().location.pathname;
  const scope = gatewayPresentationScope(context.gateway).key;
  let retired = false;
  const stops: Array<() => void> = [];
  const request: AgentChatStart = {
    sessionKey,
    client,
    claimed: false,
    isCurrent: () =>
      !retired &&
      context.gateway.snapshot.client === client &&
      context.gateway.snapshot.phase === "connected" &&
      gatewayPresentationScope(context.gateway).key === scope &&
      context.router.getState().location.pathname === pathname,
    finish: () => {
      retired = true;
      for (const stop of stops) {
        stop();
      }
      if (owner.pending === request) {
        owner.pending = undefined;
      }
    },
  };
  owner.pending = request;
  const reconcile = () => {
    if (!request.isCurrent()) {
      request.finish();
    }
  };
  stops.push(context.gateway.subscribe(reconcile), context.router.subscribe(reconcile));
  owner.changes.publish();
}

export function subscribeExplicitAgentStart(context: ApplicationContext, notify: () => void) {
  return startsFor(context).changes.subscribe(notify);
}

export function claimExplicitAgentStart(
  context: ApplicationContext,
  sessionKey: string,
  client: GatewayBrowserClient | null,
): AgentChatStart | undefined {
  const request = startsFor(context).pending;
  if (
    !request ||
    request.claimed ||
    request.client !== client ||
    !areUiSessionKeysEquivalent(request.sessionKey, sessionKey) ||
    !request.isCurrent()
  ) {
    return undefined;
  }
  request.claimed = true;
  return request;
}

export function cancelExplicitAgentStart(
  context: ApplicationContext,
  sessionKey: string,
  client: GatewayBrowserClient | null,
): void {
  const request = startsFor(context).pending;
  if (request?.client === client && areUiSessionKeysEquivalent(request.sessionKey, sessionKey)) {
    request.finish();
  }
}
