import {
  GATEWAY_CLIENT_CAPS,
  hasGatewayClientCap,
} from "../../packages/gateway-protocol/src/client-info.js";
import type { QuestionRecord } from "../../packages/gateway-protocol/src/schema/questions.js";
import { USER_PROFILE_ID_MAX_LENGTH } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { SystemPresence } from "../infra/system-presence.js";
import { logRejectedLargePayload } from "../logging/diagnostic-payload.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { queuePluginSessionsChanged } from "../plugins/gateway-events.js";
import { operatorScopeSatisfied } from "../shared/operator-scope-compat.js";
import { isGatewayAuthPolicyCurrent } from "./auth-policy.js";
import { GATEWAY_EVENT_UPDATE_RUN_CHANGED } from "./events.js";
import { projectHealthSummary } from "./health/presentation.js";
import type { HealthSummary } from "./health/types.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "./operator-scopes.js";
import {
  createPresenceBroadcast,
  type PreparePresenceProjection,
  type PresenceDelivery,
} from "./presence-delivery.js";
import { questionForClient, supportsQuestionRequester } from "./question-client-presentation.js";
import { SerializedGatewayFrame } from "./serialized-json.js";
import {
  createGatewayLiveTextDelivery,
  type LiveTextPublication,
  type PendingLiveText,
} from "./server-broadcast-live-text.js";
import { createGatewayNarrationDelivery } from "./server-broadcast-narration.js";
import {
  hasEventScope,
  isPublicationTransportEventAllowed,
  isPlainEventPayload,
  isSessionReadInvalidation,
  isTargetedTranscriptionEvent,
  metadataInvalidationFragment,
  resolveBroadcastSessionScope,
} from "./server-broadcast-scopes.js";
import type {
  SessionEventProjection,
  PrepareSessionEventProjection,
  GatewayBroadcastFn,
  GatewayBroadcastOpts,
  GatewayBroadcastToConnIdsFn,
  GatewayBufferedAmountFn,
  GatewayPluginEventBroadcastFn,
  GatewayPluginEventScope,
} from "./server-broadcast-types.js";
import type { SessionMessageSubscriberRegistry } from "./server-chat-state.js";
import { MAX_BUFFERED_BYTES, WEBSOCKET_OPEN_READY_STATE } from "./server-constants.js";
import type { GatewayClientRegistry } from "./server/client-registry.js";
import { closeGatewayTransportWithGrace } from "./server/connection-transport-close.js";
import { invalidateGatewayPolicyClient } from "./server/ws-policy-close.js";
import type { GatewayWsClient } from "./server/ws-types.js";
import { prepareSessionEventMetrics } from "./session-event-metrics.js";
import { invalidateSharedReadResponses } from "./shared-read-responses.js";
import { logWs, summarizeAgentEventForWsLog } from "./ws-log.js";

// Opt-in scoped clients never receive session-bearing broadcasts without an
// authoritative registry key, including malformed/sessionless agent events.
const log = createSubsystemLogger("gateway/broadcast");

type EncodedSessionPayload = readonly Buffer[];
type FramePayload = string | Buffer | EncodedSessionPayload;
type RecipientFrames = Map<string | undefined, Map<number, SerializedGatewayFrame>>;

function serializeFrameField(name: "payload" | "stateVersion", value: unknown): string;
function serializeFrameField(
  name: "payload",
  value: unknown,
  serializeSession: (() => Buffer) | undefined,
  serializeMessage?: () => Buffer,
): string | EncodedSessionPayload;
function serializeFrameField(
  name: "payload" | "stateVersion",
  value: unknown,
  serializeSession?: () => Buffer,
  serializeMessage?: () => Buffer,
): string | EncodedSessionPayload {
  // The projection owns a fresh envelope; encode its large fields separately.
  // SAFETY: serializeSession certifies a fresh, mutable record envelope.
  const envelope = serializeSession ? (value as Record<string, unknown>) : undefined;
  const projected =
    envelope && !("toJSON" in envelope) && !("toJSON" in Object.prototype) ? envelope : undefined;
  const sessionBytes = projected ? serializeSession?.() : undefined;
  const messageBytes = projected ? serializeMessage?.() : undefined;
  const session = projected?.session;
  const message = projected?.message;
  if (projected) {
    projected.session = undefined;
    if (messageBytes) {
      projected.message = undefined;
    }
  }
  let fieldJSON: string;
  try {
    fieldJSON = JSON.stringify({ [name]: value });
  } finally {
    if (projected) {
      projected.session = session;
      if (messageBytes) {
        projected.message = message;
      }
    }
  }
  if (projected && sessionBytes) {
    const separator = fieldJSON.endsWith("{}}") ? "" : ",";
    const prefix = `,${fieldJSON.slice(1, -2)}${separator}`;
    // Keep the message's byte identity so compression can reuse its deflated segment.
    return messageBytes
      ? [Buffer.from(prefix), messageBytes, sessionBytes]
      : [Buffer.from(prefix), sessionBytes];
  }
  const fragment = fieldJSON.startsWith(`{"${name}":`) ? `,${fieldJSON.slice(1, -1)}` : "";
  return serializeSession ? [Buffer.from(fragment)] : fragment;
}

type FrameFields = {
  prefix: Buffer;
  stateVersionFragment: string;
};
type PreparedFrames = {
  fields?: FrameFields;
  snapshot?: Buffer;
  healthSummary?: Buffer;
  shutdownWithoutUpdate?: Buffer;
  inlineQuestion?: Buffer;
  toolNarration?: Buffer;
  compactTool?: Buffer;
  delta?: Buffer;
  reservedBytes?: number;
};
// ws bufferedAmount includes the unmasked server frame's 2/4/10-byte header.
const MAX_SERVER_FRAME_HEADER_BYTES = 10;
// A queued recipient can grow after a merge; JSON may escape each character to six bytes.
const MAX_RECIPIENT_PROFILE_FIELD_BYTES =
  Buffer.byteLength(',"recipientProfileId":""') + USER_PROFILE_ID_MAX_LENGTH * 6;

function frameWithSequence(
  base: FrameFields,
  seq: number,
  payload: FramePayload,
  recipientProfileId?: string,
): SerializedGatewayFrame {
  const recipient =
    recipientProfileId === undefined
      ? ""
      : `,"recipientProfileId":${JSON.stringify(recipientProfileId)}`;
  const suffix = Buffer.from(`,"seq":${seq}${base.stateVersionFragment}${recipient}}`);
  if (Buffer.isBuffer(payload)) {
    return new SerializedGatewayFrame([base.prefix, payload, suffix]);
  }
  const chunks = typeof payload === "string" ? ([Buffer.from(payload)] as const) : payload;
  return new SerializedGatewayFrame([base.prefix, ...chunks, suffix]);
}

export function createGatewayBroadcaster(params: {
  clients: GatewayClientRegistry;
  preparePresenceProjection?: PreparePresenceProjection;
  prepareSessionEventProjection?: (
    event: string,
    payload: unknown,
    scope: Parameters<PrepareSessionEventProjection>[2] & {
      prepareSessionProjection?: GatewayBroadcastOpts["prepareSessionProjection"];
    },
  ) => ((client: GatewayWsClient) => SessionEventProjection | undefined) | undefined;
  sessionMessageSubscribers?: SessionMessageSubscriberRegistry;
  onSessionDeliveryLost?: (client: GatewayWsClient) => void;
  canReceiveSessionEvent?: (
    client: GatewayWsClient,
    sessionKeys: readonly string[],
    agentId?: string,
    event?: string,
    payload?: unknown,
  ) => boolean;
  onBroadcast?: (event: string, payload: unknown, opts?: GatewayBroadcastOpts) => void;
}) {
  const reportedSlowPayloadClients = new WeakSet<GatewayWsClient>();
  const deliveryLost = (client: GatewayWsClient) => {
    client.presenceSnapshot = undefined;
    params.onSessionDeliveryLost?.(client);
  };
  const isOpen = (client: GatewayWsClient) =>
    !client.invalidated && client.socket.readyState === WEBSOCKET_OPEN_READY_STATE;
  const serializationFailed = (client: GatewayWsClient, event: string, err: unknown) => {
    deliveryLost(client);
    log.error(`broadcast serialization failed for event ${event}: ${formatErrorMessage(err)}`);
  };
  const delivery = createGatewayLiveTextDelivery(params);
  const beginFrameWrite = (
    client: GatewayWsClient,
    state: ReturnType<typeof delivery.deliveryFor>,
    event: string,
  ) => {
    state.inFlight += 1;
    let finished = false;
    return (err?: Error) => {
      if (finished) {
        return;
      }
      finished = true;
      state.inFlight -= 1;
      if (state.retired) {
        return;
      }
      if (err) {
        deliveryLost(client);
        delivery.retireDelivery(state);
        log.error(`broadcast send failed conn=${client.connId}: ${formatErrorMessage(err)}`, {
          event,
        });
        state.socket.terminate();
      } else {
        delivery.drain(state);
      }
    };
  };
  const narration = createGatewayNarrationDelivery({
    ...params,
    send: (event, payload, connIds, opts) => broadcastInternal(event, payload, opts, connIds),
  });
  const isCurrent = (predicate?: () => boolean) => {
    try {
      return predicate?.() !== false;
    } catch {
      return false;
    }
  };
  const broadcastInternal = (
    event: string,
    payload: unknown,
    opts?: GatewayBroadcastOpts,
    targetConnIds?: ReadonlySet<string>,
    explicitPluginScope?: GatewayPluginEventScope,
    retained?: {
      client: GatewayWsClient;
      frames: PreparedFrames;
      publication?: LiveTextPublication;
    },
  ) => {
    if (!retained) {
      invalidateSharedReadResponses(broadcast, event);
      if (event === "sessions.changed") {
        // Delivery is queued here so process-local handlers run after websocket fanout returns.
        queuePluginSessionsChanged(payload);
      }
    }
    const live = opts?.liveText;
    const publication = retained ? retained.publication : delivery.publish(live);
    if (params.clients.size === 0 || (!retained && targetConnIds?.size === 0)) {
      return;
    }
    const { sessionKeys, agentId } = resolveBroadcastSessionScope(
      payload,
      opts?.sessionKeys,
      opts?.agentId,
    );
    let sessionEventMetrics: ReturnType<typeof prepareSessionEventMetrics> | null = null;
    const sessionSubscriptionVerified = opts?.sessionSubscriptionVerified === true;
    const unscopedConnIds = params.clients.unscopedSessionRecipients(event, payload);
    const sessionMessageSubscribers = params.sessionMessageSubscribers;
    const toolNarrationPayload = narration.prepareToolPayload(event, payload);
    const tool = toolNarrationPayload && isPlainEventPayload(payload) ? payload : undefined;
    const toolUpdate =
      tool && isPlainEventPayload(tool.data) && tool.data.phase === "update"
        ? tool.data
        : undefined;
    const outputOnly = toolUpdate?.outputOnly === true;
    const wantsToolOutput = (connId: string) =>
      sessionKeys.some((key) => sessionMessageSubscribers?.getLiveToolOutput(key).has(connId));
    const subscriptionRequired = event === "session.typing" || sessionSubscriptionVerified;
    let sessionSubscriberConnIdsByKey: ReadonlySet<string>[] | undefined;
    const subscriptions = () =>
      (sessionSubscriberConnIdsByKey ??= sessionMessageSubscribers
        ? sessionKeys.map((key) => sessionMessageSubscribers.get(key))
        : []);
    let recipientConnIds = targetConnIds;
    if (
      !retained &&
      (subscriptionRequired || unscopedConnIds) &&
      (!targetConnIds || (event === "session.tool" && !sessionSubscriptionVerified && !outputOnly))
    ) {
      // The subscription owner supplies candidates; live authority is still checked at delivery.
      const sources =
        !subscriptionRequired && unscopedConnIds
          ? [unscopedConnIds, ...subscriptions()]
          : subscriptions();
      if (
        !targetConnIds ||
        sources.reduce((size, ids) => size + ids.size, 0) < targetConnIds.size
      ) {
        const audience = new Set<string>();
        for (const ids of sources) {
          for (const connId of ids) {
            if (!targetConnIds || targetConnIds.has(connId)) {
              audience.add(connId);
            }
          }
        }
        if (audience.size === 0) {
          return;
        }
        recipientConnIds = audience;
      }
    }
    const isTargeted = Boolean(targetConnIds);
    const questionRecipient =
      event === "question.requested" || event === "question.resolved"
        ? opts?.questionRecipient
        : undefined;
    const approvalRecipient = isTargeted ? opts?.participationApprovalRecipient : undefined;
    const presencePayload =
      // SAFETY: Internal presence producers emit { presence: SystemPresence[] }; wire input cannot publish events.
      event === "presence" ? (payload as { presence: SystemPresence[] }) : undefined;
    // The bounded signal has no caller-provided serialization or model/config data.
    const metadataInvalidation = metadataInvalidationFragment(event, payload);
    // Older Control UI builds cannot render an unknown status phase.
    const modelWaitStatus =
      event === "chat" &&
      isPlainEventPayload(payload) &&
      payload.state === "status" &&
      payload.phase === "waiting_for_model";
    const isUpdateShutdown =
      event === "shutdown" && isPlainEventPayload(payload) && Object.hasOwn(payload, "updateRunId");
    let sessionReadContext: boolean | undefined;
    const hasSessionReadContext = () =>
      (sessionReadContext ??=
        (event !== "talk.event" || isTargetedTranscriptionEvent(payload, isTargeted)) &&
        ((event === "users.prefs.changed" && isTargeted) ||
          (params.canReceiveSessionEvent !== undefined &&
            sessionKeys.length > 0 &&
            sessionKeys.every((key) => key.trim().length > 0)) ||
          metadataInvalidation != null ||
          isSessionReadInvalidation(event, payload, isTargeted)));
    let projectPresence: ReturnType<typeof createPresenceBroadcast> | undefined;
    let sessionFragments: Map<unknown, string | EncodedSessionPayload> | undefined;
    let projectSession: ReturnType<
      NonNullable<typeof params.prepareSessionEventProjection>
    > | null = null;
    let deferSourcePayload: boolean | undefined;
    let outboundEventLogged = false;
    const encodedFrames = new Map<FramePayload, RecipientFrames>();
    const frames: PreparedFrames = retained?.frames ?? {};
    // Private coalescers preserve inputs; identical pending histories can share this merge.
    let mergedFrames: Map<unknown, { payload: unknown; frames: PreparedFrames }> | undefined;
    const getFrameFields = (): FrameFields =>
      (frames.fields ??= {
        prefix: Buffer.from(`{"type":"event","event":${JSON.stringify(event)}`),
        stateVersionFragment:
          opts?.stateVersion === undefined
            ? ""
            : serializeFrameField("stateVersion", opts.stateVersion),
      });
    const encodePayload = (value: unknown) =>
      Buffer.from(
        value === payload && metadataInvalidation != null
          ? metadataInvalidation
          : serializeFrameField("payload", value),
      );
    const recipients = retained
      ? [retained.client]
      : recipientConnIds
        ? params.clients.getByConnectionIds(recipientConnIds)
        : params.clients;
    const canDeferSourcePayload = () =>
      (deferSourcePayload ??=
        !retained &&
        (event === "session.message" || event === "sessions.changed") &&
        isPlainEventPayload(payload));
    const getSessionProjection = () => {
      if (projectSession === null) {
        projectSession = params.prepareSessionEventProjection?.(event, payload, {
          sessionKeys,
          agentId,
          singleRecipient:
            (Array.isArray(recipients) ? recipients.length : recipients.size) === 1,
          ...(opts?.prepareSessionProjection
            ? { prepareSessionProjection: opts.prepareSessionProjection }
            : {}),
        });
      }
      return projectSession;
    };
    for (const c of recipients) {
      // Closing nodes remain discoverable until their owner drains admitted lifecycle work.
      if (
        !params.clients.has(c) ||
        opts?.excludeConnIds?.has(c.connId) ||
        !isOpen(c) ||
        (modelWaitStatus &&
          !hasGatewayClientCap(c.connect.caps, GATEWAY_CLIENT_CAPS.MODEL_WAIT_STATUS)) ||
        (opts?.excludeClientCapability &&
          hasGatewayClientCap(c.connect.caps, opts.excludeClientCapability))
      ) {
        continue;
      }
      if (!isPublicationTransportEventAllowed(c, event, payload, opts?.stateVersion)) {
        continue;
      }
      if (
        !hasEventScope(c, event, explicitPluginScope, {
          ownRunQuestion: questionRecipient !== undefined,
          hasSessionReadContext,
          participationApprovalRecipient: approvalRecipient,
        })
      ) {
        continue;
      }
      if (
        metadataInvalidation === null &&
        !operatorScopeSatisfied(READ_SCOPE, c.connect.scopes ?? [])
      ) {
        continue;
      }
      if (questionRecipient && !isCurrent(() => questionRecipient(c))) {
        continue;
      }
      const requiresSessionSubscription =
        subscriptionRequired || unscopedConnIds?.has(c.connId) === false;
      if (
        requiresSessionSubscription &&
        !(isTargeted && sessionSubscriptionVerified && !retained) &&
        !subscriptions().some((subscribers) => subscribers.has(c.connId))
      ) {
        continue;
      }
      if (
        // The question owner consumes prepared sharing and original-source facts together.
        !questionRecipient &&
        sessionKeys.length > 0 &&
        params.canReceiveSessionEvent &&
        !params.canReceiveSessionEvent(c, sessionKeys, agentId, event, payload)
      ) {
        continue;
      }
      // Capability and run targeting do not express current stdout interest.
      // Recheck the subscription owner even for retained/verified deliveries.
      if (outputOnly && !wantsToolOutput(c.connId)) {
        continue;
      }
      // Retirement releases progress without suppressing its captured abort terminal.
      if ((retained && !isCurrent(live?.isCurrent)) || (live?.coalesce && live.group.aborted)) {
        continue;
      }
      // Narration consumes producer snapshots before the per-socket wire
      // projection below removes cumulative text from foreground appends.
      if (narration.consume(c, event, payload, sessionKeys, opts)) {
        continue;
      }
      if (!outboundEventLogged) {
        outboundEventLogged = true;
        logWs("out", "event", () => {
          const logMeta: Record<string, unknown> = {
            event,
            seq: "per-client",
            clients: params.clients.size,
            targets: targetConnIds ? targetConnIds.size : undefined,
            dropIfSlow: opts?.dropIfSlow,
            presenceVersion: opts?.stateVersion?.presence,
            healthVersion: opts?.stateVersion?.health,
          };
          if (event === "agent") {
            Object.assign(logMeta, summarizeAgentEventForWsLog(payload));
          }
          return logMeta;
        });
      }
      const state = delivery.deliveryFor(c);
      if (live && !live.coalesce) {
        delivery.drain(state, live.group);
      }
      if (state.retired) {
        continue;
      }
      const nextSeq = (state.lastEventSeq ?? 0) + 1;
      const bufferedAmount = delivery.bufferedBytes(state);
      if (bufferedAmount > MAX_BUFFERED_BYTES) {
        if (c.eventSessionKeys && canDeferSourcePayload()) {
          try {
            getFrameFields();
            const project = getSessionProjection();
            if (project && !project(c)) {
              continue;
            }
          } catch (err) {
            return serializationFailed(c, event, err);
          }
        }
        if (!reportedSlowPayloadClients.has(c)) {
          reportedSlowPayloadClients.add(c);
          logRejectedLargePayload({
            surface: "gateway.ws.outbound_buffer",
            bytes: bufferedAmount,
            limitBytes: MAX_BUFFERED_BYTES,
            reason: opts?.dropIfSlow ? "ws_send_buffer_drop" : "ws_send_buffer_close",
          });
        }
        if (opts?.dropIfSlow) {
          state.lastEventSeq = nextSeq;
          deliveryLost(c);
          continue;
        }
        deliveryLost(c);
        delivery.retireDelivery(state);
        closeGatewayTransportWithGrace(state.socket, 1008, "slow consumer");
        continue;
      }
      reportedSlowPayloadClients.delete(c);
      if (!retained && live?.coalesce && state.inFlight > 0) {
        let previous = delivery.pending(state, live.group, live.coalesce.key);
        if (previous && !isCurrent(previous.isCurrent)) {
          delivery.takePending(state, previous);
          previous = undefined;
        }
        try {
          const cached = previous ? mergedFrames?.get(previous.payload) : undefined;
          const nextPayload = cached
            ? cached.payload
            : previous
              ? live.coalesce.merge(previous.payload, payload)
              : payload;
          const prepared = cached?.frames ?? (nextPayload === payload ? frames : {});
          if (previous && !cached && nextPayload !== payload) {
            (mergedFrames ??= new Map()).set(previous.payload, {
              payload: nextPayload,
              frames: prepared,
            });
          }
          // Reserve a possible recovery snapshot without encoding its growing text.
          // Unrelated sends can advance the sequence while this entry waits to drain.
          if (prepared.reservedBytes === undefined) {
            const projection = live.projection;
            prepared.fields = getFrameFields();
            const fragment = projection?.snapshotBytes
              ? (prepared.delta ??= encodePayload(projection.delta(nextPayload)))
              : (prepared.snapshot ??= encodePayload(nextPayload));
            const payloadBytes = fragment.byteLength;
            const fieldPrefixBytes = Buffer.byteLength(',"payload":');
            prepared.reservedBytes =
              frameWithSequence(prepared.fields, Number.MAX_SAFE_INTEGER, "").byteLength +
              (projection?.snapshotBytes
                ? fieldPrefixBytes +
                  projection.snapshotBytes(nextPayload, payloadBytes - fieldPrefixBytes)
                : payloadBytes) +
              MAX_SERVER_FRAME_HEADER_BYTES +
              MAX_RECIPIENT_PROFILE_FIELD_BYTES;
          }
          const bytes = prepared.reservedBytes;
          if (
            delivery.bufferedBytes(state) - (previous?.bytes ?? 0) + bytes <=
            MAX_BUFFERED_BYTES
          ) {
            if (previous) {
              delivery.takePending(state, previous);
            }
            const queuedPublication = delivery.coalescePublication(
              publication,
              previous?.publication,
            );
            const entry: PendingLiveText = {
              group: live.group,
              key: live.coalesce.key,
              payload: nextPayload,
              bytes,
              isCurrent: live.isCurrent,
              publication: queuedPublication,
              send: () =>
                broadcastInternal(event, nextPayload, opts, targetConnIds, explicitPluginScope, {
                  client: c,
                  frames: prepared,
                  publication: queuedPublication,
                }),
            };
            delivery.enqueue(state, entry);
            continue;
          }
        } catch (err) {
          return serializationFailed(c, event, err);
        }
        // Flush the old deltas, then send this ingress unmerged under the normal slow policy.
        delivery.drain(state, live.group);
        broadcastInternal(event, payload, opts, targetConnIds, explicitPluginScope, {
          client: c,
          frames,
          publication,
        });
        continue;
      }
      // Build the frame before consuming the seq: a serialization failure
      // (circular/BigInt payload) throws identically for every client, and
      // advancing seqs for a frame that never existed would fire every gap
      // detector at once — a synchronized reconnect storm with no evidence.
      const useDelta = delivery.canSendDelta(state, live, publication);
      const projection = live?.projection;
      const getDeliveryPayload = () => {
        if (
          isUpdateShutdown &&
          (!hasGatewayClientCap(c.connect.caps, GATEWAY_CLIENT_CAPS.SHUTDOWN_UPDATE_RUN_ID) ||
            !hasEventScope(c, GATEWAY_EVENT_UPDATE_RUN_CHANGED))
        ) {
          // Keep the ordinary transport notice compatible and the ID admin-only.
          if (!frames.shutdownWithoutUpdate) {
            const { updateRunId: _updateRunId, ...notice } = payload;
            frames.shutdownWithoutUpdate = encodePayload(notice);
          }
          return frames.shutdownWithoutUpdate;
        }
        if (event === "question.requested") {
          // SAFETY: Only Gateway question producers publish question.requested, using a QuestionRecord.
          const question = payload as QuestionRecord;
          if (opts?.questionRequesterSessionKey && supportsQuestionRequester(c.connect.caps)) {
            return encodePayload(
              questionForClient(question, c.connect.caps, opts.questionRequesterSessionKey(c)),
            );
          }
          if (!hasGatewayClientCap(c.connect.caps, GATEWAY_CLIENT_CAPS.QUESTION_FORM_MESSAGE)) {
            return (frames.inlineQuestion ??= encodePayload(questionForClient(question)));
          }
        }
        if (toolNarrationPayload && narration.isNarration(c.connId, sessionKeys)) {
          return (frames.toolNarration ??= encodePayload(toolNarrationPayload()));
        }
        if (
          toolUpdate &&
          sessionMessageSubscribers &&
          hasGatewayClientCap(c.connect.caps, GATEWAY_CLIENT_CAPS.COMPACT_TOOL_EVENTS) &&
          sessionKeys.length > 0 &&
          !wantsToolOutput(c.connId)
        ) {
          // Keep event identity and row bookkeeping intact; only omit live stdout.
          const { partialResult: _partialResult, ...data } = toolUpdate;
          return (frames.compactTool ??= encodePayload({ ...tool, data }));
        }
        if (event === "health" && c.connect.caps?.includes(GATEWAY_CLIENT_CAPS.HEALTH_SUMMARY)) {
          return (frames.healthSummary ??= encodePayload(
            // SAFETY: Only internal health producers can publish this reserved event.
            projectHealthSummary(payload as HealthSummary),
          ));
        }
        return useDelta && projection
          ? (frames.delta ??= encodePayload(projection.delta(payload)))
          : (frames.snapshot ??= encodePayload(payload));
      };
      let frame: SerializedGatewayFrame | undefined;
      let delivered: SessionEventProjection["delivered"];
      let presenceDelivery: PresenceDelivery | undefined;
      try {
        // Headers precede source hooks and reads performed while preparing projection.
        const fields = getFrameFields();
        const deferred = canDeferSourcePayload();
        let payloadFragment: FramePayload =
          presencePayload || deferred ? "" : getDeliveryPayload();
        const project = getSessionProjection();
        if (presencePayload) {
          projectPresence ??= createPresenceBroadcast(
            presencePayload,
            params.preparePresenceProjection,
            serializeFrameField,
          );
          const prepared = projectPresence(c, opts?.stateVersion);
          if (typeof prepared === "string" || Buffer.isBuffer(prepared)) {
            payloadFragment = prepared;
          } else {
            presenceDelivery = prepared;
            payloadFragment = prepared.fragment;
          }
        }
        if (project) {
          const projected = project(c);
          if (projected === undefined) {
            continue;
          }
          const fragments = projected.serializeSession && (sessionFragments ??= new Map());
          const fragmentKey = projected.serializePayload ?? projected.payload;
          payloadFragment =
            fragments?.get(fragmentKey) ||
            projected.serializePayload?.() ||
            serializeFrameField(
              "payload",
              projected.payload,
              projected.serializeSession,
              projected.serializeMessage,
            );
          fragments?.set(fragmentKey, payloadFragment);
          delivered = projected.delivered;
        } else if (deferred) {
          payloadFragment = getDeliveryPayload();
        }
        // A drained write can refresh the recipient; cache only the profile at this send.
        const recipientProfileId =
          (c.connect.role ?? "operator") === "operator" ? c.preparedRecipientProfileId : undefined;
        // Reuse across interleaved audiences only after each recipient's live projection.
        let audienceFrames = encodedFrames.get(payloadFragment);
        if (!audienceFrames) {
          encodedFrames.set(payloadFragment, (audienceFrames = new Map()));
        }
        let sequenceFrames = audienceFrames.get(recipientProfileId);
        if (!sequenceFrames) {
          audienceFrames.set(recipientProfileId, (sequenceFrames = new Map()));
        }
        frame = sequenceFrames.get(nextSeq);
        if (frame === undefined) {
          frame = frameWithSequence(fields, nextSeq, payloadFragment, recipientProfileId);
          sequenceFrames.set(nextSeq, frame);
        }
        // Preserve frame snapshots before metrics inspect getter-backed payloads.
        if (sessionEventMetrics === null) {
          sessionEventMetrics = prepareSessionEventMetrics(
            event,
            payload,
            opts?.sessionEventSubscriptionKeys ?? sessionKeys,
            params.sessionMessageSubscribers,
          );
        }
      } catch (err) {
        return serializationFailed(c, event, err);
      }
      // Targeted frames ride the same per-client sequence as fanout frames:
      // an unstamped frame is invisible to the client's gap detector, so a
      // drop between two targeted sends would go unnoticed forever.
      if (c.authPolicy?.delegation && !isGatewayAuthPolicyCurrent(c.authPolicy)) {
        invalidateGatewayPolicyClient(c, {
          reason: "gateway-policy-changed",
          code: 4001,
          message: "gateway policy changed",
        });
        continue;
      }
      if (approvalRecipient && !isCurrent(() => approvalRecipient(c))) {
        continue;
      }
      state.lastEventSeq = nextSeq;
      delivery.recordReceipt(state, sessionKeys, live, publication);
      const sent = beginFrameWrite(c, state, event);
      try {
        // Publish the baseline before send can reenter; failures retire this transport.
        delivered?.(c);
        state.socket.batchWrites?.();
        const wireBytes = state.socket.send(frame, { binary: false }, sent);
        if (presenceDelivery && !state.retired) {
          c.presenceSnapshot = presenceDelivery.snapshot;
        }
        state.socket.recordEventSent?.(
          event,
          frame,
          sessionEventMetrics?.(c.connId),
          presenceDelivery?.mode ?? (presencePayload ? "legacy" : undefined),
          wireBytes,
        );
      } catch (err) {
        sent(err instanceof Error ? err : new Error(String(err)));
      }
    }
  };

  const broadcast: GatewayBroadcastFn = (event, payload, opts) => {
    params.onBroadcast?.(event, payload, opts);
    broadcastInternal(event, payload, opts);
  };

  const broadcastToConnIds: GatewayBroadcastToConnIdsFn = (event, payload, connIds, opts) =>
    broadcastInternal(event, payload, opts, connIds);

  const getBufferedAmount: GatewayBufferedAmountFn = (connId) => {
    const client = params.clients.getByConnectionId(connId);
    if (!client || !isOpen(client)) {
      return undefined;
    }
    const state = delivery.deliveryFor(client);
    // Failed compression retains ws's queued byte count after transport retirement.
    return state.retired ? undefined : delivery.bufferedBytes(state);
  };

  const broadcastPluginEvent: GatewayPluginEventBroadcastFn = (event, payload, scope) => {
    if (!event.startsWith("plugin.") || event.startsWith("plugin.approval.")) {
      throw new Error(`invalid plugin gateway event: ${event}`);
    }
    if (scope !== READ_SCOPE && scope !== WRITE_SCOPE && scope !== ADMIN_SCOPE) {
      throw new Error("invalid plugin gateway event scope");
    }
    broadcastInternal(event, payload, undefined, undefined, scope);
  };

  return {
    broadcast,
    broadcastToConnIds,
    broadcastPluginEvent,
    getBufferedAmount,
    captureChatHistoryEventSeq: delivery.captureHistoryEventSeq,
  };
}
