import type { SessionRecoveryTopic } from "../config/sessions/session-transcript-search.types.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

type Recovery = { query: string; topic: SessionRecoveryTopic };
const recoveries = resolveGlobalSingleton<WeakMap<object, Recovery>>(
  Symbol.for("openclaw.inProcessSessionRecovery"),
  () => new WeakMap(),
);

export function bindSessionRecovery(
  params: { agentId: string; limit: number; query: string },
  topic: SessionRecoveryTopic,
) {
  const request = Object.freeze({
    agentId: params.agentId,
    limit: params.limit,
    sessionKeys: [topic.sessionKey],
  });
  recoveries.set(request, { query: params.query, topic: Object.freeze({ ...topic }) });
  return request;
}

export function readSessionRecovery(params: unknown) {
  return typeof params === "object" && params !== null ? recoveries.get(params) : undefined;
}
