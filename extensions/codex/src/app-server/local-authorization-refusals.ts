import { defineCodexBuildState } from "../build-state.js";
import type { CodexAppServerClient } from "./client.js";
import type { CodexInferenceAuthorizationRefusal } from "./inference-dispatch.js";

const MAX_LOCAL_AUTHORIZATION_REFUSALS = 64;
const LOCAL_AUTHORIZATION_REFUSAL_TTL_MS = 60_000;

type RecordedLocalAuthorizationRefusal = CodexInferenceAuthorizationRefusal & {
  recordedAtMs: number;
};

const localAuthorizationRefusals = defineCodexBuildState(
  "openclaw.codexAppServerLocalAuthorizationRefusals",
  () => new WeakMap<CodexAppServerClient, RecordedLocalAuthorizationRefusal[]>(),
)();

function pruneLocalAuthorizationRefusals(
  entries: RecordedLocalAuthorizationRefusal[],
  nowMs: number,
): RecordedLocalAuthorizationRefusal[] {
  const fresh = entries.filter(
    (entry) => nowMs - entry.recordedAtMs <= LOCAL_AUTHORIZATION_REFUSAL_TTL_MS,
  );
  return fresh.length > MAX_LOCAL_AUTHORIZATION_REFUSALS
    ? fresh.slice(-MAX_LOCAL_AUTHORIZATION_REFUSALS)
    : fresh;
}

/** Record a host-owned local proxy authorization refusal for this Codex client. */
export function recordCodexLocalAuthorizationRefusal(
  client: CodexAppServerClient,
  refusal: CodexInferenceAuthorizationRefusal,
  nowMs = Date.now(),
): void {
  const existing = localAuthorizationRefusals.get(client) ?? [];
  localAuthorizationRefusals.set(
    client,
    pruneLocalAuthorizationRefusals([...existing, { ...refusal, recordedAtMs: nowMs }], nowMs),
  );
}

/** Check whether the host local proxy recently emitted this exact authorization refusal. */
export function hasCodexLocalAuthorizationRefusal(
  client: CodexAppServerClient,
  query: { message: string; threadId?: string; turnId?: string },
  nowMs = Date.now(),
): boolean {
  const existing = localAuthorizationRefusals.get(client);
  if (!existing || existing.length === 0) {
    return false;
  }
  const fresh = pruneLocalAuthorizationRefusals(existing, nowMs);
  if (fresh.length !== existing.length) {
    localAuthorizationRefusals.set(client, fresh);
  }
  return fresh.some((entry) => {
    if (entry.refusalId) {
      return (
        query.message === `${entry.message} [${entry.refusalId}]` &&
        (!entry.threadId || entry.threadId === query.threadId) &&
        (!entry.turnId || entry.turnId === query.turnId)
      );
    }
    return (
      entry.message === query.message &&
      Boolean(entry.threadId) &&
      entry.threadId === query.threadId &&
      Boolean(entry.turnId) &&
      entry.turnId === query.turnId
    );
  });
}
