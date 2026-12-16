import { createHash } from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { LruCache } from "../infra/lru-cache.js";
import { diagnosticLogger as diag } from "../logging/diagnostic-runtime.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type {
  ReplyOperation,
  SessionControllerInput,
  SessionControllerEntry,
} from "./session-controller.contracts.js";
import * as controllerStorage from "./session-controller.storage.js";
import type { SessionTarget } from "./session-controller.target.js";

const AMBIGUITY_REMINDER_MS = 60_000;
type AmbiguityWarning = { membership: string; warnedAt: number };
const warningsByLookup = new LruCache<LruCache<AmbiguityWarning>>(256);

// Cap retained text even for unusually long selectors or large sets of conflicting owners.
function warningToken(value: string): string {
  return value.length <= 1024 ? value : createHash("sha256").update(value, "utf16le").digest("hex");
}

export function reportSessionControllerAmbiguity(
  field: "sessionKey" | "sessionId",
  key: string,
  matches: readonly SessionControllerEntry[],
  target?: SessionTarget,
): void {
  if (matches.length < 2 && !warningsByLookup.size) {
    return;
  }
  const lookup = warningToken(`${target ? "scoped:" : ""}${field}=${key}`);
  let warnings = warningsByLookup.get(lookup);
  if (!warnings) {
    if (matches.length < 2) {
      return;
    }
    warnings = new LruCache<AmbiguityWarning>(8);
    warningsByLookup.set(lookup, warnings);
  }
  // A store can select additional aliases and resolve independently of a key-only lookup.
  const scope = target
    ? warningToken(
        JSON.stringify([
          target.storeScope,
          target.agentId ? normalizeAgentId(target.agentId) : null,
          [...new Set(target.aliases)].toSorted(),
        ]),
      )
    : "";
  if (matches.length < 2) {
    warnings.delete(scope);
    if (!warnings.size) {
      warningsByLookup.delete(lookup);
    }
    return;
  }
  const entryIds = matches
    .map((entry) => entry.id)
    .toSorted()
    .join(",");
  const membership = warningToken(entryIds);
  const now = performance.now();
  const previous = warnings.get(scope);
  if (previous?.membership === membership && now - previous.warnedAt < AMBIGUITY_REMINDER_MS) {
    return;
  }
  warnings.set(scope, { membership, warnedAt: now });
  diag.warn(`ambiguous session controller identity: ${field}=${key} entryIds=${entryIds}`);
}

/** Reads logical identity from an exact reserved or adopted controller source. */
export function getSessionControllerSourceIdentity(input: SessionControllerInput): Readonly<{
  sessionId: string;
  sessionKey: string;
  agentId?: string;
  storePath?: string;
}> {
  const operation = input.claim?.operation;
  const target = input.target ?? input.mailbox.owner.target;
  return {
    sessionId: operation?.sessionId ?? input.sourceSessionId ?? input.target?.incarnation ?? "",
    sessionKey: operation?.key ?? input.target?.sessionKey ?? input.mailbox.key,
    agentId: operation?.agentId ?? input.target?.agentId,
    ...(target ? { storePath: target.physicalStorePath ?? target.storeScope } : {}),
  };
}

export function getSessionControllerEntryForOperation(
  operation: ReplyOperation,
): SessionControllerEntry {
  const entry = controllerStorage.controllerEntryByOperation.get(operation);
  if (!entry) {
    throw new Error("Operation has no controller owner");
  }
  return entry;
}
export function isCurrentSessionControllerOperation(operation: ReplyOperation): boolean {
  const entry = controllerStorage.controllerEntryByOperation.get(operation);
  return (
    entry !== undefined &&
    controllerStorage.sessionControllers.get(entry.id) === entry &&
    entry.active === operation
  );
}

export function assertSessionControllerOperation(operation: ReplyOperation): void {
  if (
    !isCurrentSessionControllerOperation(operation) ||
    operation.result ||
    operation.abortSignal.aborted
  ) {
    throw new Error("Session turn no longer owns controller admission");
  }
}

export type ReplyRunIdentityResolution =
  | { kind: "none" }
  | { kind: "one"; operation: ReplyOperation }
  | { kind: "ambiguous"; operations: ReplyOperation[] };

export function hasSessionControllerIdentity(sessionId: string): boolean {
  const id = normalizeOptionalString(sessionId);
  return Boolean(
    id &&
    [...controllerStorage.sessionControllers.values()].some(
      (entry) => entry.aliases.has(id) || entry.active?.hasOwnedSessionId(id) === true,
    ),
  );
}

/** Session IDs can overlap across stores or reused incarnations. Key lookup can
 * also overlap while logicalAliases, updateSessionKey moves, and updateSessionId
 * lineage retain old and new identities. */
export function resolveReplyRunForCurrentSessionId(sessionId: string): ReplyRunIdentityResolution {
  const id = normalizeOptionalString(sessionId);
  if (!id) {
    return { kind: "none" };
  }
  const matches = [...controllerStorage.sessionControllers.values()].filter(
    (entry) => entry.active?.hasOwnedSessionId(id) === true,
  );
  reportSessionControllerAmbiguity("sessionId", id, matches);
  if (matches.length === 0) {
    return { kind: "none" };
  }
  if (matches.length === 1) {
    return { kind: "one", operation: matches[0]!.active! };
  }
  return { kind: "ambiguous", operations: matches.map((entry) => entry.active!) };
}
