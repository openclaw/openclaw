import { createHash } from "node:crypto";
import { isRecord } from "../../packages/normalization-core/src/record-coerce.ts";
import type { OpenClawConfig } from "../../src/config/types.openclaw.ts";
import { readOwnNestedToolActivity } from "../../src/sessions/nested-tool-activity.ts";
import { GatewaySessionRowEvents } from "../../ui/src/api/gateway-session-row-events.ts";

export async function createTeamStressCommittedReceiptReader(
  config: OpenClawConfig,
  env: NodeJS.ProcessEnv,
) {
  const [
    { bindSessionTranscriptStoreScope },
    { readSessionMessageByIdAsync },
    { setRuntimeConfigSnapshot },
  ] = await Promise.all([
    import("../../src/config/sessions/session-accessor.transcript-target.js"),
    import("../../src/gateway/session-transcript-readers.js"),
    import("../../src/config/runtime-snapshot.js"),
  ]);
  setRuntimeConfigSnapshot(config);
  return async (sessionKey: string, sessionId: string, messageId: string) => {
    const scope = bindSessionTranscriptStoreScope({ sessionKey, sessionId, env }, config);
    const result = await readSessionMessageByIdAsync(scope, messageId, {
      allowResetArchiveFallback: true,
    });
    return result.found && !result.oversized ? result.message : undefined;
  };
}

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
    !accepted.runId.trim() ||
    typeof accepted.childSessionKey !== "string" ||
    !accepted.childSessionKey.startsWith("agent:main:subagent:") ||
    !accepted.childSessionKey.slice("agent:main:subagent:".length).trim()
  ) {
    throw invalid();
  }
  return { runId: accepted.runId, childSessionKey: accepted.childSessionKey };
}

const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

function hasBodyContent(value: unknown, nestedDisplay = false): boolean {
  if (typeof value === "string") {
    return true;
  }
  if (!Array.isArray(value)) {
    return false;
  }
  return value.every((block: unknown) => {
    if (!isRecord(block)) {
      return false;
    }
    switch (block.type) {
      case "text":
        return typeof block.text === "string";
      case "thinking":
        return typeof block.thinking === "string";
      case "toolCall":
        return (
          nonempty(block.id) &&
          nonempty(block.name) &&
          Object.hasOwn(block, "arguments") &&
          (nestedDisplay ? block.arguments !== undefined : isRecord(block.arguments))
        );
      case "toolResult":
        return (
          nonempty(block.toolCallId) &&
          nonempty(block.toolName) &&
          (block.isError === undefined || typeof block.isError === "boolean") &&
          hasBodyContent(block.content)
        );
      case "image":
        return (
          nonempty(block.mimeType) &&
          (nonempty(block.data) ||
            (!Object.hasOwn(block, "data") &&
              block.omitted === true &&
              typeof block.bytes === "number" &&
              Number.isSafeInteger(block.bytes) &&
              block.bytes >= 0))
        );
      default:
        return false;
    }
  });
}

function bodyProjectionHash(message: Record<string, unknown>) {
  return createHash("sha256").update(JSON.stringify(message)).digest("hex");
}

function nestedToolBody(message: Record<string, unknown>) {
  const details = message.details;
  if (isRecord(details) && Object.hasOwn(details, "result")) {
    return isRecord(details.result) && hasBodyContent(details.result.content) ? details : undefined;
  }
  if (Array.isArray(message.content)) {
    return message.content.find(
      (block: unknown): block is Record<string, unknown> =>
        isRecord(block) && block.type === "toolResult" && hasBodyContent(block.content),
    );
  }
  return undefined;
}

function optionalFrameEnvelope(payload: Record<string, unknown>): boolean {
  return (
    typeof payload.messageId === "string" &&
    isRecord(payload.session) &&
    (payload.sessionId === undefined || nonempty(payload.sessionId)) &&
    (payload.session.sessionId === undefined || nonempty(payload.session.sessionId)) &&
    !(
      payload.sessionId !== undefined &&
      payload.session.sessionId !== undefined &&
      payload.sessionId !== payload.session.sessionId
    ) &&
    payload.session.incognito !== true &&
    (Object.hasOwn(payload, "hasActiveRun")
      ? payload.hasActiveRun === true
      : payload.session.hasActiveRun === true) &&
    (payload.session.hasActiveRun === undefined || payload.session.hasActiveRun === true) &&
    typeof payload.sessionKey === "string" &&
    !payload.sessionKey.includes(":cron:")
  );
}

function classifyMessageReceipt(
  payload: Record<string, unknown>,
  committed = false,
): "body-omitted" | "malformed" | "required-frame" | "optional-frame" | "unverified-frame" {
  const message = payload.message;
  if (!isRecord(message)) {
    return Object.hasOwn(payload, "message") ? "malformed" : "body-omitted";
  }
  const nested = message.role === "custom" && message.customType === "openclaw.nested-tool.v1";
  const projected = nested && !committed && !Object.hasOwn(message, "details");
  if (projected) {
    if (!Array.isArray(message.content) || message.content.length !== 2) {
      return "malformed";
    }
    const call = isRecord(message.content[0]) ? message.content[0] : undefined;
    const result = isRecord(message.content[1]) ? message.content[1] : undefined;
    if (
      call?.type !== "toolCall" ||
      result?.type !== "toolResult" ||
      call.id !== result.toolCallId ||
      call.name !== result.toolName ||
      typeof result.isError !== "boolean"
    ) {
      return "malformed";
    }
  }
  if (Object.hasOwn(message, "content") && !hasBodyContent(message.content, nested)) {
    return "malformed";
  }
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
  const receipt = nested
    ? committed
      ? readOwnNestedToolActivity(message)?.details
      : nestedToolBody(message)
    : hasBodyContent(message.content) && message;
  if (!receipt) {
    return "malformed";
  }
  if (
    typeof receipt.toolName !== "string" ||
    !receipt.toolName.trim() ||
    typeof receipt.toolCallId !== "string" ||
    !receipt.toolCallId.trim() ||
    (receipt.isError !== undefined && typeof receipt.isError !== "boolean")
  ) {
    return "malformed";
  }
  const eligibility = projected
    ? receipt
    : nested
      ? isRecord(message.details)
        ? message.details
        : undefined
      : receipt;
  if (eligibility?.isError !== undefined && typeof eligibility.isError !== "boolean") {
    return "malformed";
  }
  return eligibility !== undefined &&
    eligibility.toolName === receipt.toolName &&
    eligibility.toolCallId === receipt.toolCallId &&
    eligibility.isError !== true &&
    !eligibility.subagentCompletions &&
    !eligibility.subagentCollectionErrors &&
    optionalFrameEnvelope(payload) &&
    typeof receipt.toolName === "string" &&
    receipt.toolName.length > 0 &&
    receipt.toolName !== "agents_wait" &&
    receipt.toolName !== "sessions_spawn" &&
    receipt.isError !== true &&
    !receipt.subagentCompletions &&
    !receipt.subagentCollectionErrors &&
    !message.subagentCompletions &&
    !message.subagentCollectionErrors
    ? projected
      ? "unverified-frame"
      : "optional-frame"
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
  const requiredFrameWitnesses = new Set<string>();
  const publicationSessions = new Map<string, string>();
  const identityFailures = new Set<string>();
  const rowDecoders = new Map<number, GatewaySessionRowEvents>();
  let rowBaselineFailed = false;
  const committedReceiptCandidates = new Map<string, Record<string, unknown>>();
  const bodyProjections = new Map<string, Map<string, number[]>>();
  const bodyFailures = new Map<string, string>();
  const injected = new Map<string, number[]>();
  const expectedInjections = new Set<string>();
  const foregroundEvents = new Set<string>();
  let observingSessions = false;
  let sealed = false;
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
  function assertRoundEvents() {
    if (rowBaselineFailed) {
      throw new Error("incomplete foreground fanout: missing session row baseline");
    }
    for (const key of requiredEventKeys) {
      for (const event of ["session.message", "sessions.changed"]) {
        if (!foregroundEvents.has(JSON.stringify([key, event]))) {
          throw new Error(`missing foreground ${event}: ${key}`);
        }
      }
    }
  }
  function rememberCommittedReceipt(
    identity: string,
    payload: Record<string, unknown>,
    wireReceipt?: Record<string, unknown>,
  ) {
    const session = isRecord(payload.session) ? payload.session : undefined;
    const sessionId = payload.sessionId ?? session?.sessionId;
    if (!optionalFrameEnvelope(payload) || !nonempty(sessionId)) {
      requiredFrameWitnesses.add(identity);
      return;
    }
    if (!committedReceiptCandidates.has(identity)) {
      committedReceiptCandidates.set(identity, {
        sessionKey: payload.sessionKey,
        sessionId,
        messageId: payload.messageId,
        session: { incognito: session?.incognito, hasActiveRun: session?.hasActiveRun },
        ...(Object.hasOwn(payload, "hasActiveRun") ? { hasActiveRun: payload.hasActiveRun } : {}),
        ...(wireReceipt
          ? {
              wireReceipt: {
                toolName: wireReceipt.toolName,
                toolCallId: wireReceipt.toolCallId,
                isError: wireReceipt.isError,
              },
            }
          : {}),
      });
    }
  }
  return {
    endRound() {
      assertRoundEvents();
      requiredEventKeys.clear();
      foregroundEvents.clear();
    },
    seal() {
      sealed = true;
    },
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
    resetClient(client: number) {
      rowDecoders.delete(client);
    },
    observe(
      client: number,
      event: string,
      wirePayload: Record<string, unknown> | undefined,
      observation: { record?: boolean } = {},
    ) {
      let decoder = rowDecoders.get(client);
      if (!decoder) {
        decoder = new GatewaySessionRowEvents();
        rowDecoders.set(client, decoder);
      }
      const projected = decoder.project({ event, payload: wirePayload });
      if (sealed || observation.record === false) {
        return projected;
      }
      if (projected.missingBaseline) {
        rowBaselineFailed = true;
        return projected;
      }
      const payload = isRecord(projected.event.payload) ? projected.event.payload : undefined;
      if (
        (event !== "session.message" && event !== "sessions.changed") ||
        typeof payload?.sessionKey !== "string"
      ) {
        return projected;
      }
      const sessionKey = payload.sessionKey;
      const rowId = isRecord(payload.session) ? payload.session.sessionId : undefined;
      const incarnation = payload.sessionId ?? rowId;
      if (observingSessions || injectionSessions.has(sessionKey)) {
        const identity =
          typeof payload.messageId === "string"
            ? messageKey(sessionKey, payload.messageId)
            : undefined;
        const prior = identity === undefined ? undefined : publicationSessions.get(identity);
        if (
          (payload.sessionId !== undefined && !nonempty(payload.sessionId)) ||
          (rowId !== undefined && !nonempty(rowId)) ||
          (payload.sessionId !== undefined && rowId !== undefined && payload.sessionId !== rowId) ||
          (nonempty(incarnation) && prior !== undefined && prior !== incarnation)
        ) {
          if (identity !== undefined) {
            identityFailures.add(identity);
          }
          if (observingSessions) {
            bodyFailures.set(sessionKey, "conflicting session incarnations");
          }
        } else if (identity !== undefined && nonempty(incarnation)) {
          publicationSessions.set(identity, incarnation);
        }
      }
      if (foregroundKeys.has(sessionKey)) {
        lastWorkloadEventAt = performance.now();
      }
      if (observingSessions) {
        let receipts = sessionReceipts.get(sessionKey);
        if (!receipts) {
          receipts = new Map();
          sessionReceipts.set(sessionKey, receipts);
        }
        if (requiredEventKeys.has(sessionKey)) {
          foregroundEvents.add(JSON.stringify([sessionKey, event]));
        }
        const identity = JSON.stringify([
          sessionKey,
          typeof payload.messageId === "string" ? undefined : incarnation,
          event,
          payload.messageId,
          payload.messageSeq,
          payload.reason,
          payload.phase,
          payload.ts,
        ]);
        record(receipts, identity, client);
        if (
          event === "sessions.changed" &&
          payload.phase === "message" &&
          typeof payload.messageId === "string" &&
          options.optionalRosterClient
        ) {
          rememberCommittedReceipt(identity, payload);
        }
        if (event === "session.message" && (options.requiresBody || options.optionalRosterClient)) {
          const kind = classifyMessageReceipt(payload);
          if (kind === "required-frame" || !optionalFrameEnvelope(payload)) {
            requiredFrameWitnesses.add(identity);
          }
          if (kind === "malformed") {
            bodyFailures.set(sessionKey, "malformed delivered message body");
          }
          if (
            (options.requiresBody
              ? options.requiresBody(client, sessionKey)
              : !options.optionalRosterClient?.(client, sessionKey)) &&
            kind === "body-omitted" &&
            !bodyFailures.has(sessionKey)
          ) {
            bodyFailures.set(sessionKey, "required viewer received a bodyless message");
          }
          const projection =
            (kind === "required-frame" ||
              kind === "optional-frame" ||
              kind === "unverified-frame") &&
            isRecord(payload.message)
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
          if (
            kind === "unverified-frame" &&
            options.optionalRosterClient &&
            isRecord(payload.message)
          ) {
            const receipt = nestedToolBody(payload.message);
            if (receipt) {
              rememberCommittedReceipt(identity, payload, receipt);
            }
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
      return projected;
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
    async verifyCommittedReceipts(
      readMessage: (sessionKey: string, sessionId: string, messageId: string) => Promise<unknown>,
    ) {
      for (const [identity, payload] of committedReceiptCandidates) {
        const key = payload.sessionKey as string;
        const counts = sessionReceipts.get(key)?.get(identity);
        if (!foregroundKeys.has(key) || !counts || requiredFrameWitnesses.has(identity)) {
          continue;
        }
        const max = Math.max(...counts);
        if (
          !counts.some(
            (count, client) => count < max && options.optionalRosterClient?.(client, key),
          )
        ) {
          continue;
        }
        const message = await readMessage(
          key,
          payload.sessionId as string,
          payload.messageId as string,
        );
        if (!isRecord(message)) {
          continue;
        }
        if (isRecord(payload.wireReceipt)) {
          const committed = readOwnNestedToolActivity(message)?.details;
          if (
            message.display === false ||
            !committed ||
            committed.toolName !== payload.wireReceipt.toolName ||
            committed.toolCallId !== payload.wireReceipt.toolCallId ||
            committed.isError !== payload.wireReceipt.isError
          ) {
            continue;
          }
        } else if (message.display !== false) {
          continue;
        }
        if (classifyMessageReceipt({ ...payload, message }, true) === "optional-frame") {
          optionalFrameWitnesses.set(identity, [...counts]);
        }
      }
      committedReceiptCandidates.clear();
    },
    assertComplete() {
      assertRoundEvents();
      for (const key of foregroundKeys) {
        const bodyFailure = bodyFailures.get(key);
        if (bodyFailure) {
          throw new Error(`incomplete foreground fanout: ${bodyFailure}`);
        }
        for (const [identity, counts] of sessionReceipts.get(key) ?? []) {
          const required = counts.findIndex(
            (_, client) => !options.optionalRosterClient?.(client, key),
          );
          const projections = bodyProjections.get(identity);
          if ((projections?.size ?? 0) > 1) {
            throw new Error(
              "incomplete foreground fanout: required message body lost or delivered bodies disagree",
            );
          }
          for (const bodyCounts of projections?.values() ?? []) {
            const requiredCounts = bodyCounts.filter((_, i) =>
              options.requiresBody
                ? options.requiresBody(i, key)
                : !options.optionalRosterClient?.(i, key),
            );
            const witnessed = Math.max(...bodyCounts);
            if (requiredCounts.some((count) => count !== witnessed)) {
              throw new Error("incomplete foreground fanout: required message body lost");
            }
          }
          const optional = requiredFrameWitnesses.has(identity)
            ? undefined
            : optionalFrameWitnesses.get(identity);
          if (required < 0 && optional && optional.every((count) => count <= 1)) {
            const strict = counts[0]! - optional[0]!;
            if (
              counts.every((count, client) => {
                const optionalCount = optional[client]!;
                return count - optionalCount === strict;
              })
            ) {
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
        if (identityFailures.has(identity)) {
          throw new Error("incomplete chat.inject fanout: conflicting session incarnations");
        }
        const counts = injected.get(identity);
        if (!counts || counts.some((count) => count !== 1)) {
          throw new Error(`incomplete chat.inject fanout ${identity}: ${JSON.stringify(counts)}`);
        }
      }
      foregroundKeys.clear();
      requiredEventKeys.clear();
      sessionReceipts.clear();
      optionalFrameWitnesses.clear();
      requiredFrameWitnesses.clear();
      publicationSessions.clear();
      identityFailures.clear();
      committedReceiptCandidates.clear();
      bodyProjections.clear();
      bodyFailures.clear();
      foregroundEvents.clear();
      injected.clear();
      expectedInjections.clear();
    },
  };
}
