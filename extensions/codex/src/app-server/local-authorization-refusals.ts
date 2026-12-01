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
  for (let i = fresh.length - 1; i >= 0; i -= 1) {
    const entry = fresh[i]!;
    if (entry.message !== query.message) {
      continue;
    }
    if (entry.threadId) {
      if (query.threadId !== entry.threadId) {
        continue;
      }
      if (entry.turnId && query.turnId && query.turnId !== entry.turnId) {
        continue;
      }
    }
    return true;
  }
  return false;
}
