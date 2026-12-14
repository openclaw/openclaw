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

function classifyMessageReceipt(
  payload: Record<string, unknown>,
): "body-omitted" | "malformed" | "required-frame" | "optional-frame" {
  const message = payload.message;
  if (!isRecord(message)) {
    return message === undefined || message === null ? "body-omitted" : "malformed";
  }
  const nested = message.role === "custom" && message.customType === "openclaw.nested-tool.v1";
  if (message.role !== "toolResult" && !nested) {
    return (message.role === "assistant" ||
      message.role === "user" ||
      message.role === "custom" ||
      message.role === "system" ||
      message.role === "tool") &&
      (hasBodyContent(message.content) || typeof message.text === "string")
      ? "required-frame"
      : "malformed";
  }
  const receipt = nested ? nestedToolBody(message) : hasBodyContent(message.content) && message;
  if (!receipt) return "malformed";
  if (
    typeof receipt.toolName !== "string" ||
    !receipt.toolName.trim() ||
    typeof receipt.toolCallId !== "string" ||
    !receipt.toolCallId.trim() ||
    typeof receipt.isError !== "boolean"
  ) {
    return "malformed";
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
    ? "optional-frame"
    : "required-frame";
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
  const optionalFrameWitnesses = new Map<string, number[]>();
  const bodyProjections = new Map<string, Map<string, number[]>>();
  const bodyFailures = new Map<string, string>();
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
          payload.messageSeq,
          payload.reason,
          payload.phase,
          payload.ts,
        ]);
        record(receipts, identity, client);
        if (event === "session.message" && (options.requiresBody || options.optionalRosterClient)) {
          const kind = classifyMessageReceipt(payload);
          if (kind === "malformed")
            bodyFailures.set(sessionKey, "malformed delivered message body");
          if (
            (options.requiresBody
              ? options.requiresBody(client, sessionKey)
              : !options.optionalRosterClient?.(client, sessionKey)) &&
            kind === "body-omitted" &&
            !bodyFailures.has(sessionKey)
          )
            bodyFailures.set(sessionKey, "required viewer received a bodyless message");
          const projection =
            (kind === "required-frame" || kind === "optional-frame") && isRecord(payload.message)
              ? bodyProjectionHash(payload.message)
              : undefined;
          if (projection) {
            let projections = bodyProjections.get(identity);
            if (!projections) {
              projections = new Map();
              bodyProjections.set(identity, projections);
            }
            record(projections, projection, client);
          }
          if (kind === "optional-frame" && options.optionalRosterClient) {
            record(optionalFrameWitnesses, identity, client);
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
        const bodyFailure = bodyFailures.get(key);
        if (bodyFailure) throw new Error(`incomplete foreground fanout: ${bodyFailure}`);
        for (const [identity, counts] of sessionReceipts.get(key) ?? []) {
          const required = counts.findIndex(
            (_, client) => !options.optionalRosterClient?.(client, key),
          );
          const projections = bodyProjections.get(identity);
          for (const bodyCounts of projections?.values() ?? []) {
            const requiredCounts = bodyCounts.filter((_, i) =>
              options.requiresBody
                ? options.requiresBody(i, key)
                : !options.optionalRosterClient?.(i, key),
            );
            if (requiredCounts.length === 0 && (projections?.size ?? 0) > 1)
              throw new Error("incomplete foreground fanout: optional delivered bodies disagree");
            const witnessed = Math.max(...bodyCounts);
            if (requiredCounts.some((count) => count !== witnessed)) {
              throw new Error("incomplete foreground fanout: required message body lost");
            }
          }
          const optional = optionalFrameWitnesses.get(identity);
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
      optionalFrameWitnesses.clear();
      bodyProjections.clear();
      bodyFailures.clear();
      foregroundEvents.clear();
      injected.clear();
      expectedInjections.clear();
    },
  };
}
