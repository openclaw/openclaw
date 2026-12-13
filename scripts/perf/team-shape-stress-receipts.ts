import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";

export function parseStressSpawnReceipt(text: string) {
  const invalid = () => new Error("stress subagent spawn did not return an accepted native child");
  let receipt: unknown;
  try {
    receipt = JSON.parse(text);
  } catch {
    throw invalid();
  }
  const accepted = isRecord(receipt) && receipt.status === "completed" ? receipt.value : receipt;
  if (
    !isRecord(accepted) ||
    accepted.status !== "accepted" ||
    accepted.context !== "isolated" ||
    accepted.completionTarget !== "parent" ||
    typeof accepted.runId !== "string" ||
    typeof accepted.childSessionKey !== "string" ||
    !accepted.childSessionKey.startsWith("agent:main:subagent:")
  ) {
    throw invalid();
  }
  return { runId: accepted.runId, childSessionKey: accepted.childSessionKey };
}

// Trust only a body-bearing observation. Missing or ambiguous projections keep strict parity.
function isOptionalToolBody(event: string, payload: Record<string, unknown>) {
  const message = payload.message;
  if (
    event !== "session.message" ||
    typeof payload.messageId !== "string" ||
    !isRecord(payload.session) ||
    payload.session.incognito === true ||
    !(payload.hasActiveRun === true || payload.session.hasActiveRun === true) ||
    typeof payload.sessionKey !== "string" ||
    payload.sessionKey.includes(":cron:") ||
    !isRecord(message)
  ) {
    return false;
  }
  const receipt =
    message.role === "toolResult"
      ? message
      : message.customType === "openclaw.nested-tool.v1"
        ? message.details
        : undefined;
  return (
    isRecord(receipt) &&
    typeof receipt.toolName === "string" &&
    receipt.toolName !== "agents_wait" &&
    receipt.toolName !== "sessions_spawn" &&
    receipt.isError === false &&
    !receipt.subagentCompletions &&
    !receipt.subagentCollectionErrors
  );
}
export function createTeamStressFanoutReceipts(
  clientCount: number,
  injectionKeys: string[],
  options: {
    optionalRosterClient?: (client: number, sessionKey: string) => boolean;
    requiresBody?: (client: number, sessionKey: string) => boolean;
  } = {},
) {
  const foregroundKeys = new Set<string>();
  const requiredEventKeys = new Set<string>();
  const injectionSessions = new Set(injectionKeys);
  const sessionReceipts = new Map<string, Map<string, number[]>>();
  const optionalToolBodies = new Map<string, number[]>();
  const missingRequiredBody = new Set<string>();
  const injected = new Map<string, number[]>();
  const expectedInjections = new Set<string>();
  const foregroundEvents = new Set<string>();
  let observingSessions = false;
  let lastWorkloadEventAt = performance.now();
  const messageKey = (sessionKey: string, messageId: string) =>
    JSON.stringify([sessionKey, messageId]);
  function record(receipts: Map<string, number[]>, key: string, client: number) {
    let counts = receipts.get(key);
    if (!counts) {
      counts = Array<number>(clientCount).fill(0);
      receipts.set(key, counts);
    }
    counts[client]!++;
  }
  function pendingInjections() {
    return [...expectedInjections].filter((identity) => {
      const counts = injected.get(identity);
      return !counts || counts.some((count) => count === 0);
    });
  }
  return {
    trackForeground(keys: string[], requireEvents = true) {
      observingSessions = true;
      lastWorkloadEventAt = performance.now();
      for (const key of keys) {
        foregroundKeys.add(key);
        if (requireEvents) {
          requiredEventKeys.add(key);
        }
      }
    },
    observe(client: number, event: string, payload: Record<string, unknown> | undefined) {
      if (
        (event !== "session.message" && event !== "sessions.changed") ||
        typeof payload?.sessionKey !== "string"
      ) {
        return;
      }
      const sessionKey = payload.sessionKey;
      if (foregroundKeys.has(sessionKey)) {
        lastWorkloadEventAt = performance.now();
      }
      if (observingSessions) {
        let receipts = sessionReceipts.get(sessionKey);
        if (!receipts) {
          receipts = new Map();
          sessionReceipts.set(sessionKey, receipts);
        }
        foregroundEvents.add(JSON.stringify([sessionKey, event]));
        const identity = JSON.stringify([
          sessionKey,
          event,
          payload.messageId,
          payload.reason,
          payload.phase,
          payload.ts,
        ]);
        record(receipts, identity, client);
        if (
          event === "session.message" &&
          options.requiresBody?.(client, sessionKey) &&
          !isRecord(payload.message)
        ) {
          missingRequiredBody.add(sessionKey);
        }
        if (options.optionalRosterClient && isOptionalToolBody(event, payload)) {
          record(optionalToolBodies, identity, client);
        }
      }
      if (
        event === "session.message" &&
        injectionSessions.has(sessionKey) &&
        typeof payload.messageId === "string"
      ) {
        const identity = messageKey(sessionKey, payload.messageId);
        record(injected, identity, client);
        if (expectedInjections.has(identity)) {
          lastWorkloadEventAt = performance.now();
        }
      }
    },
    expectInjection(sessionKey: string, messageId: string) {
      expectedInjections.add(messageKey(sessionKey, messageId));
      lastWorkloadEventAt = performance.now();
    },
    pendingInjections,
    isDrained(requireWorkloadQuiet = true) {
      return (
        (!requireWorkloadQuiet || performance.now() - lastWorkloadEventAt >= 1000) &&
        pendingInjections().length === 0
      );
    },
    assertComplete() {
      for (const key of requiredEventKeys) {
        for (const event of ["session.message", "sessions.changed"]) {
          if (!foregroundEvents.has(JSON.stringify([key, event]))) {
            throw new Error(`missing foreground ${event}: ${key}`);
          }
        }
      }
      for (const key of foregroundKeys) {
        if (missingRequiredBody.has(key)) {
          throw new Error(
            "incomplete foreground fanout: required viewer received a bodyless message",
          );
        }
        for (const [identity, counts] of sessionReceipts.get(key) ?? []) {
          const required = counts.findIndex(
            (_, client) => !options.optionalRosterClient?.(client, key),
          );
          const witness = Math.max(0, required);
          const expected = counts[witness]!;
          const optional = required < 0 ? 0 : (optionalToolBodies.get(identity)?.[witness] ?? 0);
          if (
            !expected ||
            counts.some(
              (count, client) =>
                count > expected ||
                count < expected - (options.optionalRosterClient?.(client, key) ? optional : 0),
            )
          ) {
            throw new Error(`incomplete foreground fanout ${identity}: ${JSON.stringify(counts)}`);
          }
        }
      }
      for (const identity of expectedInjections) {
        const counts = injected.get(identity);
        if (!counts || counts.some((count) => count !== 1)) {
          throw new Error(`incomplete chat.inject fanout ${identity}: ${JSON.stringify(counts)}`);
        }
      }
      foregroundKeys.clear();
      requiredEventKeys.clear();
      sessionReceipts.clear();
      optionalToolBodies.clear();
      missingRequiredBody.clear();
      foregroundEvents.clear();
      injected.clear();
      expectedInjections.clear();
    },
  };
}
