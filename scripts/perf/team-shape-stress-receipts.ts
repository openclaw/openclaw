import { createHash } from "node:crypto";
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

function hasBodyContent(value: unknown) {
  return (
    typeof value === "string" ||
    (Array.isArray(value) &&
      (value.length === 0 ||
        value.some(
          (block: unknown) =>
            isRecord(block) &&
            typeof block.type === "string" &&
            (block.type !== "text" || typeof block.text === "string"),
        )))
  );
}

function bodyProjectionHash(message: Record<string, unknown>) {
  let content = message.content ?? message.text;
  if (message.customType === "openclaw.nested-tool.v1") {
    if (isRecord(message.details) && isRecord(message.details.result)) {
      content = message.details.result.content;
    } else if (Array.isArray(content)) {
      const result = content.find((block) => isRecord(block) && block.type === "toolResult");
      content = isRecord(result) ? result.content : undefined;
    }
  }
  const receipt =
    message.customType === "openclaw.nested-tool.v1" ? nestedToolBody(message) : message;
  return hasBodyContent(content)
    ? createHash("sha256")
        .update(
          JSON.stringify([
            message.role,
            message.customType,
            receipt?.toolName,
            receipt?.toolCallId,
            receipt?.isError,
            receipt?.subagentCompletions ?? message.subagentCompletions,
            receipt?.subagentCollectionErrors ?? message.subagentCollectionErrors,
            content,
          ]),
        )
        .digest("hex")
    : undefined;
}

function nestedToolBody(message: Record<string, unknown>) {
  const details = message.details;
  if (isRecord(details) && isRecord(details.result) && hasBodyContent(details.result.content)) {
    return details;
  }
  if (Array.isArray(message.content)) {
    return message.content.find(
      (block: unknown): block is Record<string, unknown> =>
        isRecord(block) && block.type === "toolResult" && hasBodyContent(block.content),
    );
  }
  return undefined;
}

function messageBody(payload: Record<string, unknown>): "missing" | "required" | "optional" {
  const message = payload.message;
  if (!isRecord(message)) {
    return "missing";
  }
  const nested = message.role === "custom" && message.customType === "openclaw.nested-tool.v1";
  if (message.role !== "toolResult" && !nested) {
    return (message.role === "assistant" ||
      message.role === "user" ||
      message.role === "custom" ||
      message.role === "system" ||
      message.role === "tool") &&
      (hasBodyContent(message.content) || typeof message.text === "string")
      ? "required"
      : "missing";
  }
  const receipt = nested ? nestedToolBody(message) : hasBodyContent(message.content) && message;
  if (
    !receipt ||
    typeof receipt.toolName !== "string" ||
    !receipt.toolName.trim() ||
    typeof receipt.toolCallId !== "string" ||
    !receipt.toolCallId.trim() ||
    typeof receipt.isError !== "boolean"
  ) {
    return "missing";
  }
  return typeof payload.messageId === "string" &&
    isRecord(payload.session) &&
    payload.session.incognito !== true &&
    (payload.hasActiveRun === true || payload.session.hasActiveRun === true) &&
    typeof payload.sessionKey === "string" &&
    !payload.sessionKey.includes(":cron:") &&
    typeof receipt.toolName === "string" &&
    receipt.toolName.length > 0 &&
    receipt.toolName !== "agents_wait" &&
    receipt.toolName !== "sessions_spawn" &&
    receipt.isError === false &&
    !receipt.subagentCompletions &&
    !receipt.subagentCollectionErrors &&
    !message.subagentCompletions &&
    !message.subagentCollectionErrors
    ? "optional"
    : "required";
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
  const nonemptyRequiredBodies = new Map<string, Map<string, number[]>>();
  const bodyReceipts = new Map<string, number[]>();
  const missingRequiredBody = new Set<string>();
  const requiredBodyIdentities = new Set<string>();
  const messageIdentities = new Set<string>();
  const witnessedBodies = new Set<string>();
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
        if (event === "session.message" && (options.requiresBody || options.optionalRosterClient)) {
          messageIdentities.add(identity);
          const body = messageBody(payload);
          if (body === "required") requiredBodyIdentities.add(identity);
          if (body !== "missing") {
            witnessedBodies.add(identity);
            record(bodyReceipts, identity, client);
          }
          if (options.requiresBody?.(client, sessionKey) && body === "missing") {
            missingRequiredBody.add(sessionKey);
          }
          const projection =
            body !== "missing" && isRecord(payload.message)
              ? bodyProjectionHash(payload.message)
              : undefined;
          if (projection) {
            let projections = nonemptyRequiredBodies.get(identity);
            if (!projections) {
              projections = new Map();
              nonemptyRequiredBodies.set(identity, projections);
            }
            record(projections, projection, client);
          }
          if (body === "optional" && options.optionalRosterClient) {
            record(optionalToolBodies, identity, client);
          }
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
          const projections = nonemptyRequiredBodies.get(identity);
          if (messageIdentities.has(identity) && !witnessedBodies.has(identity)) {
            throw new Error("incomplete foreground fanout: message body eligibility unverified");
          }
          if (requiredBodyIdentities.has(identity)) {
            const bodies = bodyReceipts.get(identity);
            if (!bodies || bodies.some((count) => count !== Math.max(...counts))) {
              throw new Error("incomplete foreground fanout: required message body lost");
            }
          }
          for (const bodyCounts of projections?.values() ?? []) {
            const requiredCounts = bodyCounts.filter(
              (_, i) =>
                requiredBodyIdentities.has(identity) ||
                (options.requiresBody
                  ? options.requiresBody(i, key)
                  : !options.optionalRosterClient?.(i, key)),
            );
            const witnessed = Math.max(...bodyCounts);
            if (requiredCounts.some((count) => count !== witnessed)) {
              throw new Error("incomplete foreground fanout: required message body lost");
            }
          }
          const optional = optionalToolBodies.get(identity);
          if (required < 0 && optional && optional.every((count) => count <= 1)) {
            const strict = counts[0]! - optional[0]!;
            if (counts.every((count, client) => count - optional[client]! === strict)) {
              continue;
            }
          }
          const expected = counts[Math.max(0, required)]!;
          const allowance = required < 0 ? 0 : (optional?.[required] ?? 0);
          if (
            !expected ||
            counts.some(
              (count, client) =>
                count > expected ||
                (count < expected &&
                  (!options.optionalRosterClient?.(client, key) ||
                    expected - count > allowance - (optional?.[client] ?? 0))),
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
      nonemptyRequiredBodies.clear();
      bodyReceipts.clear();
      missingRequiredBody.clear();
      requiredBodyIdentities.clear();
      messageIdentities.clear();
      witnessedBodies.clear();
      foregroundEvents.clear();
      injected.clear();
      expectedInjections.clear();
    },
  };
}
