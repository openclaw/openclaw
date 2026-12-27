import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { ChannelApprovalKind } from "openclaw/plugin-sdk/approval-handler-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { normalizeUniqueStringEntries } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  resolveLiveQaApprovalDecision,
  waitForLiveQaApprovalDecision,
} from "../../shared/live-approval-request.js";
import {
  assertApprovalDecisionResult,
  formatApprovalResultValue,
  readAcceptedApprovalRequest,
} from "../../shared/live-approval-result.js";
import type { MatrixQaObservedEvent } from "../substrate/events.js";
import {
  MATRIX_QA_DRIVER_DM_ROOM_KEY,
  resolveMatrixQaScenarioRoomId,
} from "./scenario-contract.js";
import {
  buildMatrixQaToken,
  createMatrixQaDriverScenarioClient,
  createMatrixQaScenarioClient,
  primeMatrixQaDriverScenarioClient,
  type MatrixQaScenarioContext,
} from "./scenario-runtime-shared.js";
import type { MatrixQaScenarioExecution } from "./scenario-types.js";

const MATRIX_QA_APPROVAL_ALLOW_ONCE_REACTION = "✅";
const MATRIX_QA_APPROVAL_DENY_REACTION = "❌";
const MATRIX_QA_APPROVAL_DECISION_TIMEOUT_MS = 30_000;
const MATRIX_QA_APPROVAL_LONG_COMMAND_TEXT = "matrix approval chunk fallback ".repeat(40);

type MatrixQaApprovalDecision = "allow-once" | "deny";
function assertApprovalMetadata(params: {
  event: Pick<MatrixQaObservedEvent, "approval" | "eventId">;
  expectedKind: ChannelApprovalKind;
}) {
  const approval = params.event.approval;
  if (!approval) {
    throw new Error(`approval event ${params.event.eventId} did not expose metadata`);
  }
  if (approval.kind !== params.expectedKind) {
    throw new Error(
      `approval event ${params.event.eventId} kind was ${approval.kind ?? "<missing>"} instead of ${params.expectedKind}`,
    );
  }
  if (!approval.id) {
    throw new Error(`approval event ${params.event.eventId} did not expose an approval id`);
  }
  if (approval.version !== 1) {
    throw new Error(`approval event ${params.event.eventId} did not expose version=1`);
  }
  if (approval.type !== "approval.request") {
    throw new Error(`approval event ${params.event.eventId} did not expose type=approval.request`);
  }
  if (approval.state !== "pending") {
    throw new Error(`approval event ${params.event.eventId} did not expose state=pending`);
  }
  if (!approval.allowedDecisions?.includes("deny")) {
    throw new Error(`approval event ${params.event.eventId} did not include deny`);
  }
  if (
    params.expectedKind === "exec" &&
    (!approval.allowedDecisions.includes("allow-once") || approval.hasCommandText !== true)
  ) {
    throw new Error(`approval event ${params.event.eventId} did not expose exec approval fields`);
  }
}

function isExpectedApprovalEvent(
  event: MatrixQaObservedEvent,
  params: {
    context: MatrixQaScenarioContext;
    expectedApprovalId: string;
    expectedKind: ChannelApprovalKind;
    roomId: string;
    threadRootEventId?: string;
  },
) {
  return (
    event.roomId === params.roomId &&
    event.sender === params.context.sutUserId &&
    event.type === "m.room.message" &&
    event.approval?.kind === params.expectedKind &&
    event.approval.id === params.expectedApprovalId &&
    (!params.threadRootEventId || event.relatesTo?.eventId === params.threadRootEventId)
  );
}

async function waitForApprovalEvent(params: {
  context: MatrixQaScenarioContext;
  expectedApprovalId: string;
  expectedKind: ChannelApprovalKind;
  roomId: string;
  since?: string;
  threadRootEventId?: string;
}) {
  const observedMatch = params.context.observedEvents.find((event) =>
    isExpectedApprovalEvent(event, params),
  );
  const matched = observedMatch
    ? { event: observedMatch, since: params.since }
    : await createMatrixQaScenarioClient({
        accessToken: params.context.driverAccessToken,
        baseUrl: params.context.baseUrl,
      }).waitForRoomEvent({
        observedEvents: params.context.observedEvents,
        predicate: (event) => isExpectedApprovalEvent(event, params),
        roomId: params.roomId,
        since: params.since,
        timeoutMs: params.context.timeoutMs,
      });
  assertApprovalMetadata({
    event: matched.event,
    expectedKind: params.expectedKind,
  });
  return matched;
}

async function waitForObservedApprovalEvent(params: {
  context: MatrixQaScenarioContext;
  expectedApprovalId: string;
  excludedRoomIds?: string[];
  roomIds: string[];
  timeoutMs: number;
}) {
  const client = createMatrixQaDriverScenarioClient(params.context);
  const roomIds = normalizeUniqueStringEntries(params.roomIds);
  const primaryRoomId = roomIds[0];
  if (!primaryRoomId) {
    throw new Error("Matrix approval wait requires at least one candidate room");
  }
  const excludedRoomIds = new Set(params.excludedRoomIds ?? []);
  const isExpectedObservedApproval = (event: MatrixQaObservedEvent) => {
    if (excludedRoomIds.has(event.roomId)) {
      return false;
    }
    return roomIds.some((roomId) =>
      isExpectedApprovalEvent(event, {
        ...params,
        expectedKind: "exec",
        roomId,
      }),
    );
  };
  const startedAt = Date.now();
  while (Date.now() - startedAt < params.timeoutMs) {
    const observedMatch = params.context.observedEvents.find(isExpectedObservedApproval);
    if (observedMatch) {
      assertApprovalMetadata({
        event: observedMatch,
        expectedKind: "exec",
      });
      return observedMatch;
    }
    const remainingMs = params.timeoutMs - (Date.now() - startedAt);
    if (remainingMs <= 0) {
      break;
    }
    await client.waitForOptionalRoomEvent({
      observedEvents: params.context.observedEvents,
      predicate: isExpectedObservedApproval,
      roomId: primaryRoomId,
      timeoutMs: Math.min(
        resolveTimeoutMs("plugin.qa-lab.matrix.approval.event-poll", 1_000, params.context),
        remainingMs,
      ),
    });
    await sleep(Math.min(100, Math.max(25, params.timeoutMs - (Date.now() - startedAt))));
  }
  throw new Error(
    `timed out waiting for observed Matrix approval ${params.expectedApprovalId} in ${roomIds.join(", ")}`,
  );
}

function listDriverDmApprovalCandidateRoomIds(context: MatrixQaScenarioContext) {
  const preferredRoomId = resolveMatrixQaScenarioRoomId(context, MATRIX_QA_DRIVER_DM_ROOM_KEY);
  return [
    preferredRoomId,
    ...context.topology.rooms
      .filter(
        (room) =>
          room.kind === "dm" &&
          room.memberRoles.includes("driver") &&
          room.memberRoles.includes("sut"),
      )
      .map((room) => room.roomId),
  ];
}

async function requestApproval(
  context: MatrixQaScenarioContext,
  kind: ChannelApprovalKind,
  request: Record<string, unknown>,
) {
  return await context.gatewayCall(
    `${kind}.approval.request`,
    {
      ...request,
      timeoutMs: MATRIX_QA_APPROVAL_DECISION_TIMEOUT_MS,
      twoPhase: true,
      turnSourceAccountId: context.sutAccountId,
      turnSourceChannel: "matrix",
      turnSourceTo: `room:${context.roomId}`,
    },
    {
      expectFinal: false,
      timeoutMs: resolveTimeoutMs(
        "plugin.qa-lab.matrix.approval.rpc",
        MATRIX_QA_APPROVAL_DECISION_TIMEOUT_MS + 5_000,
        context,
      ),
    },
  );
}

function requestExecApproval(params: {
  context: MatrixQaScenarioContext;
  command: string;
  id?: string;
  threadRootEventId?: string;
}) {
  return requestApproval(params.context, "exec", {
    ...(params.id ? { id: params.id } : {}),
    ask: "always",
    command: params.command,
    host: "gateway",
    security: "full",
    ...(params.threadRootEventId ? { turnSourceThreadId: params.threadRootEventId } : {}),
  });
}

async function resolveApprovalDecision(params: {
  approvalId: string;
  context: MatrixQaScenarioContext;
}) {
  return resolveLiveQaApprovalDecision({
    approvalId: params.approvalId,
    decision: "allow-once",
    gateway: { call: params.context.gatewayCall },
    kind: "exec",
    timeoutMs: resolveTimeoutMs("plugin.qa-lab.matrix.approval.resolve", 5_000, params.context),
  });
}

function assertAcceptedApprovalRequest(params: { approvalId: string; result: unknown }) {
  const id = readAcceptedApprovalRequest(params.result).id;
  if (id !== params.approvalId) {
    throw new Error(
      `accepted approval id was ${formatApprovalResultValue(id)} instead of ${params.approvalId}`,
    );
  }
}

function readAcceptedApprovalRequestId(result: unknown) {
  const id = readAcceptedApprovalRequest(result).id;
  if (typeof id !== "string" || !id.trim()) {
    throw new Error("approval request did not return an accepted approval id");
  }
  return id;
}

function buildExecApprovalCommand(params: { expectChunk?: boolean; token: string }) {
  if (!params.expectChunk) {
    return `printf ${params.token}`;
  }
  return `printf '${params.token} ${MATRIX_QA_APPROVAL_LONG_COMMAND_TEXT}'`;
}

async function runApprovalReactionScenario(params: {
  context: MatrixQaScenarioContext;
  decision: MatrixQaApprovalDecision;
  expectChunk?: boolean;
  kind?: "exec" | "plugin";
  tokenPrefix: string;
  threadRootEventId?: string;
}) {
  const { client, startSince } = await primeMatrixQaDriverScenarioClient(params.context);
  const token = buildMatrixQaToken(params.tokenPrefix);
  const kind = params.kind ?? "exec";
  let approvalId: string;
  if (kind === "plugin") {
    const accepted = await requestApproval(params.context, "plugin", {
      agentId: "qa",
      description: `Matrix plugin approval QA request ${token}`,
      pluginId: "matrix-qa-plugin",
      severity: "warning",
      title: "Matrix plugin approval QA",
      toolName: "matrix_qa_tool",
    });
    approvalId = readAcceptedApprovalRequestId(accepted);
  } else {
    const command = buildExecApprovalCommand({ expectChunk: params.expectChunk, token });
    approvalId = `qa-${token.toLowerCase()}-${randomUUID().slice(0, 8)}`;
    const accepted = await requestExecApproval({
      context: params.context,
      command,
      id: approvalId,
      threadRootEventId: params.threadRootEventId,
    });
    assertAcceptedApprovalRequest({ approvalId, result: accepted });
  }
  const approval = await waitForApprovalEvent({
    context: params.context,
    expectedApprovalId: approvalId,
    expectedKind: kind,
    roomId: params.context.roomId,
    since: startSince,
    threadRootEventId: params.threadRootEventId,
  });
  const approvalMetadata = approval.event.approval;
  if (kind === "plugin") {
    if (
      approvalMetadata?.pluginId !== "matrix-qa-plugin" ||
      approvalMetadata.toolName !== "matrix_qa_tool" ||
      approvalMetadata.severity !== "warning" ||
      approvalMetadata.agentId !== "qa"
    ) {
      throw new Error(
        `plugin approval event ${approval.event.eventId} did not expose plugin fields`,
      );
    }
  }
  if (params.expectChunk) {
    const chunk = await client.waitForRoomEvent({
      observedEvents: params.context.observedEvents,
      predicate: (event) =>
        event.roomId === params.context.roomId &&
        event.sender === params.context.sutUserId &&
        event.type === "m.room.message" &&
        event.body?.includes(token) === true &&
        event.eventId !== approval.event.eventId &&
        event.approval === undefined,
      roomId: params.context.roomId,
      timeoutMs: params.context.timeoutMs,
    });
    if (chunk.event.approval) {
      throw new Error(`chunk event ${chunk.event.eventId} unexpectedly duplicated metadata`);
    }
  }
  const reactionContext = params.context;
  const decision = params.decision;
  const roomId = reactionContext.roomId;
  const targetEventId = approval.event.eventId;
  const reactionClient = createMatrixQaDriverScenarioClient(reactionContext);
  const emoji =
    decision === "allow-once"
      ? MATRIX_QA_APPROVAL_ALLOW_ONCE_REACTION
      : MATRIX_QA_APPROVAL_DENY_REACTION;
  const isOptionReaction = (event: MatrixQaObservedEvent) =>
    event.roomId === roomId &&
    event.sender === reactionContext.sutUserId &&
    event.type === "m.reaction" &&
    event.reaction?.eventId === targetEventId &&
    event.reaction.key === emoji;
  if (!reactionContext.observedEvents.some(isOptionReaction)) {
    await reactionClient.waitForRoomEvent({
      observedEvents: reactionContext.observedEvents,
      predicate: isOptionReaction,
      roomId,
      timeoutMs: reactionContext.timeoutMs,
    });
  }
  const reactionEventId = await reactionClient.sendReaction({
    emoji,
    messageId: targetEventId,
    roomId,
  });
  await reactionClient
    .waitForRoomEvent({
      observedEvents: reactionContext.observedEvents,
      predicate: (event) =>
        event.roomId === roomId &&
        event.sender === reactionContext.driverUserId &&
        event.type === "m.reaction" &&
        event.reaction?.eventId === targetEventId &&
        event.reaction.key === emoji,
      roomId,
      timeoutMs: reactionContext.timeoutMs,
    })
    .catch((err: unknown) => {
      throw new Error(
        `Matrix approval reaction ${reactionEventId} was not observed before waiting for the gateway decision: ${String(err)}`,
      );
    });
  const result = await waitForLiveQaApprovalDecision({
    approvalId,
    gateway: { call: params.context.gatewayCall },
    kind,
    timeoutMs: resolveTimeoutMs(
      "plugin.qa-lab.matrix.approval.rpc",
      MATRIX_QA_APPROVAL_DECISION_TIMEOUT_MS + 5_000,
      params.context,
    ),
  });
  assertApprovalDecisionResult({
    approvalId,
    decision: params.decision,
    result,
  });
  return {
    details: (kind === "plugin"
      ? [
          `approval event: ${approval.event.eventId}`,
          `approval id: ${approvalMetadata?.id}`,
          `plugin id: ${approvalMetadata?.pluginId ?? "<missing>"}`,
          `tool name: ${approvalMetadata?.toolName ?? "<missing>"}`,
          `decision: allow-once`,
        ]
      : [
          `approval event: ${approval.event.eventId}`,
          `approval id: ${approvalId}`,
          `approval kind: ${approval.event.approval?.kind ?? "<missing>"}`,
          `decision: ${params.decision}`,
          `reaction event: ${reactionEventId}`,
          `reaction target: ${targetEventId}`,
        ]
    ).join("\n"),
  } satisfies MatrixQaScenarioExecution;
}

export async function runApprovalExecMetadataSingleEventScenario(context: MatrixQaScenarioContext) {
  return await runApprovalReactionScenario({
    context,
    decision: "allow-once",
    tokenPrefix: "MATRIX_QA_APPROVAL_EXEC",
  });
}

export async function runApprovalExecMetadataChunkedScenario(context: MatrixQaScenarioContext) {
  return await runApprovalReactionScenario({
    context,
    decision: "allow-once",
    expectChunk: true,
    tokenPrefix: "MATRIX_QA_APPROVAL_CHUNKED",
  });
}

export async function runApprovalDenyReactionScenario(context: MatrixQaScenarioContext) {
  return await runApprovalReactionScenario({
    context,
    decision: "deny",
    tokenPrefix: "MATRIX_QA_APPROVAL_DENY",
  });
}

export async function runApprovalThreadTargetScenario(context: MatrixQaScenarioContext) {
  const { client } = await primeMatrixQaDriverScenarioClient(context);
  const token = buildMatrixQaToken("MATRIX_QA_APPROVAL_THREAD_ROOT");
  const rootEventId = await client.sendTextMessage({
    body: `Matrix approval thread root ${token}`,
    roomId: context.roomId,
  });
  const result = await runApprovalReactionScenario({
    context,
    decision: "allow-once",
    threadRootEventId: rootEventId,
    tokenPrefix: "MATRIX_QA_APPROVAL_THREAD",
  });
  return {
    details: [result.details, `thread root event: ${rootEventId}`].join("\n"),
  } satisfies MatrixQaScenarioExecution;
}

export async function runApprovalPluginMetadataSingleEventScenario(
  context: MatrixQaScenarioContext,
) {
  return await runApprovalReactionScenario({
    context,
    decision: "allow-once",
    kind: "plugin",
    tokenPrefix: "MATRIX_QA_PLUGIN_APPROVAL",
  });
}

export async function runApprovalChannelTargetBothScenario(context: MatrixQaScenarioContext) {
  const { client, startSince } = await primeMatrixQaDriverScenarioClient(context);
  const dmRoomIds = listDriverDmApprovalCandidateRoomIds(context);
  const token = buildMatrixQaToken("MATRIX_QA_APPROVAL_BOTH");
  const approvalId = `qa-${token.toLowerCase()}-${randomUUID().slice(0, 8)}`;
  const accepted = await requestExecApproval({
    context,
    command: `printf ${token}`,
    id: approvalId,
  });
  assertAcceptedApprovalRequest({ approvalId, result: accepted });
  const channelApproval = await waitForApprovalEvent({
    context,
    expectedApprovalId: approvalId,
    expectedKind: "exec",
    roomId: context.roomId,
    since: startSince,
  });
  const dmApproval = await waitForObservedApprovalEvent({
    context,
    excludedRoomIds: [context.roomId],
    expectedApprovalId: approvalId,
    roomIds: dmRoomIds,
    timeoutMs: context.timeoutMs,
  });
  if (channelApproval.event.approval?.id !== dmApproval.approval?.id) {
    throw new Error("target=both delivered different approval ids to channel and DM");
  }
  await resolveApprovalDecision({
    approvalId,
    context,
  });
  const lateDuplicate = await client.waitForOptionalRoomEvent({
    observedEvents: context.observedEvents,
    predicate: (event) =>
      event.sender === context.sutUserId &&
      event.type === "m.room.message" &&
      event.approval?.id === approvalId &&
      event.eventId !== channelApproval.event.eventId &&
      event.eventId !== dmApproval.eventId,
    roomId: context.roomId,
    timeoutMs: resolveTimeoutMs(
      "plugin.qa-lab.matrix.observation.approval-duplicate",
      4_000,
      context,
    ),
  });
  if (lateDuplicate.matched) {
    throw new Error(`approval ${approvalId} was re-delivered after resolution`);
  }
  return {
    details: [
      `channel approval event: ${channelApproval.event.eventId}`,
      `dm approval event: ${dmApproval.eventId}`,
      `approval id: ${approvalId}`,
      `cleanup decision: allow-once`,
    ].join("\n"),
  } satisfies MatrixQaScenarioExecution;
}
