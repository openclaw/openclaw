import { isDeepStrictEqual } from "node:util";
import { runtimeConfigPublication } from "../config/runtime-config-publication.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createAuthorizationFactReporter } from "../logging/authorization-facts.js";
import { SessionMutationFactsUnavailableError } from "./session-sharing-incognito.js";
import { readSessionRoutingFacts, type SessionRoutingTarget } from "./session-store-key.js";

export function captureSessionMutationRouting(
  cfg: OpenClawConfig,
  changed: () => Error = () => new SessionMutationFactsUnavailableError(),
  targets?: readonly SessionRoutingTarget[],
) {
  const capturedTargets = targets?.length
    ? targets.map(({ sessionKey, agentId, preserveQualifiedAddress }) => ({
        sessionKey,
        agentId,
        preserveQualifiedAddress,
      }))
    : undefined;
  const route = readSessionRoutingFacts(cfg, capturedTargets);
  const reportChangedFacts = createAuthorizationFactReporter();
  let publication = runtimeConfigPublication.current;
  if (publication?.config !== cfg) {
    publication = undefined;
  }
  return (current: OpenClawConfig) => {
    const next = runtimeConfigPublication.current;
    // The config owner advances this revision before publishing same-object edits.
    if (next && next.config === current && next.revision === publication?.revision) {
      return;
    }
    const currentRoute = readSessionRoutingFacts(current, capturedTargets);
    if (!isDeepStrictEqual(currentRoute, route)) {
      reportChangedFacts("routing", {
        publicationState: "committed",
        before: route,
        after: currentRoute,
      });
      throw changed();
    }
    publication = next?.config === current ? next : undefined;
  };
}
