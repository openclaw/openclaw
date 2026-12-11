import {
  GATEWAY_CLIENT_CAPS,
  GATEWAY_CLIENT_IDS,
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
import { compactEventEnvelope } from "./compact-event-envelope.js";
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
import { createSessionChangeCoalescer } from "./server-broadcast-session-coalescing.js";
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
type FrameBase = FrameFields & {
  payloadFragment: "" | Buffer;
};
type PreparedFrames = {
  fields?: FrameFields;
  snapshot?: FrameBase;
  healthSummary?: FrameBase;
  shutdownWithoutUpdate?: FrameBase;
  inlineQuestion?: FrameBase;
  toolNarration?: FrameBase;
  compactEvent?: FrameBase;
  compactDelta?: FrameBase;
  delta?: FrameBase;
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
  const delivery = createGatewayLiveTextDelivery(params);
  const sessionChanges = createSessionChangeCoalescer();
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
    deferredSessionClient?: GatewayWsClient,
  ) => {
    if (!retained && !deferredSessionClient) {
      invalidateSharedReadResponses(broadcast, event);
    }
    if (!retained && !deferredSessionClient && event === "sessions.changed") {
      // Delivery is queued here so process-local handlers run after websocket fanout returns.
      queuePluginSessionsChanged(payload);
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
    const outputOnly =
      (event === "agent" || event === "session.tool") &&
      isPlainEventPayload(payload) &&
      payload.stream === "tool" &&
      isPlainEventPayload(payload.data) &&
      payload.data.phase === "update" &&
      payload.data.outputOnly === true;
    const subscriptionRequired = event === "session.typing" || sessionSubscriptionVerified;
    let sessionSubscriberConnIdsByKey: ReadonlySet<string>[] | undefined;
    let recipientConnIds = targetConnIds;
    if (!retained && !recipientConnIds && (subscriptionRequired || unscopedConnIds)) {
      // The subscription owner supplies candidates; live authority is still checked at delivery.
      const audience = new Set(subscriptionRequired ? undefined : unscopedConnIds);
      sessionSubscriberConnIdsByKey = sessionMessageSubscribers
        ? sessionKeys.map((key) => sessionMessageSubscribers.get(key))
        : [];
      for (const subscribers of sessionSubscriberConnIdsByKey) {
        for (const connId of subscribers) {
          audience.add(connId);
        }
      }
      if (audience.size === 0) {
        return;
      }
      recipientConnIds = audience;
    }
    const isTargeted = Boolean(targetConnIds);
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
    const toolNarrationPayload = narration.prepareToolPayload(event, payload);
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
    let projectSession: ReturnType<NonNullable<typeof params.prepareSessionEventProjection>>;
    let skipSourcePayload = false;
    let sessionProjectionPrepared = false;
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
    const frameBaseFor = (value: unknown): FrameBase => ({
      ...getFrameFields(),
      payloadFragment: presencePayload
        ? ""
        : Buffer.from(
            value === payload && metadataInvalidation != null
              ? metadataInvalidation
              : serializeFrameField("payload", value),
          ),
    });
    const recipients = retained
      ? [retained.client]
      : deferredSessionClient
        ? [deferredSessionClient]
        : recipientConnIds
          ? params.clients.getByConnectionIds(recipientConnIds)
          : params.clients;
    for (const c of recipients) {
      // Closing nodes remain discoverable until their owner drains admitted lifecycle work.
      if (
        !params.clients.has(c) ||
        opts?.excludeConnIds?.has(c.connId) ||
        c.invalidated === true ||
        c.socket.readyState !== WEBSOCKET_OPEN_READY_STATE ||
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
      const questionRecipient =
        event === "question.requested" || event === "question.resolved"
          ? opts?.questionRecipient
          : undefined;
      const approvalRecipient = isTargeted ? opts?.participationApprovalRecipient : undefined;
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
        !(isTargeted && sessionSubscriptionVerified && !retained)
      ) {
        if (!sessionKeys.length || !sessionMessageSubscribers) {
          continue;
        }
        sessionSubscriberConnIdsByKey ??= sessionKeys.map((key) =>
          sessionMessageSubscribers.get(key),
        );
        if (!sessionSubscriberConnIdsByKey.some((subscribers) => subscribers.has(c.connId))) {
          // Scoped clients opt out of cross-session fanout, including critical observer announces.
          // The registry is authoritative; for cap-gated events, unscoped Control UI clients keep full fanout.
          continue;
        }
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
      if (
        !deferredSessionClient &&
        event === "sessions.changed" &&
        isPlainEventPayload(payload) &&
        c.connect.role === "operator" &&
        c.connect.client?.id === GATEWAY_CLIENT_IDS.CONTROL_UI &&
        sessionChanges.defer(
          c,
          payload,
          () =>
            broadcastInternal(
              event,
              payload,
              opts,
              targetConnIds,
              explicitPluginScope,
              undefined,
              c,
            ),
          // Prepared projections borrow a read view for synchronous fanout only.
          !opts?.prepareSessionProjection,
        )
      ) {
        continue;
      }
      // Capability and run targeting do not express current stdout interest.
      // Recheck the subscription owner even for retained/verified deliveries.
      if (
        outputOnly &&
        !sessionKeys.some((key) => sessionMessageSubscribers?.getLiveToolOutput(key).has(c.connId))
      ) {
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
      const slow = bufferedAmount > MAX_BUFFERED_BYTES;
      if (!slow) {
        reportedSlowPayloadClients.delete(c);
      } else if (!reportedSlowPayloadClients.has(c)) {
        reportedSlowPayloadClients.add(c);
        logRejectedLargePayload({
          surface: "gateway.ws.outbound_buffer",
          bytes: bufferedAmount,
          limitBytes: MAX_BUFFERED_BYTES,
          reason: opts?.dropIfSlow ? "ws_send_buffer_drop" : "ws_send_buffer_close",
        });
      }
      if (slow && opts?.dropIfSlow) {
        // Consume the seq for the dropped frame so the client's gap detector
        // sees the loss instead of a silently thinner stream.
        state.lastEventSeq = nextSeq;
        deliveryLost(c);
        continue;
      }
      if (slow) {
        deliveryLost(c);
        delivery.retireDelivery(state);
        closeGatewayTransportWithGrace(state.socket, 1008, "slow consumer");
        continue;
      }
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
            const estimator = projection?.snapshotBytes;
            const base =
              estimator && projection
                ? (prepared.delta ??= frameBaseFor(projection.delta(nextPayload)))
                : (prepared.snapshot ??= frameBaseFor(nextPayload));
            const payloadBytes = Buffer.byteLength(base.payloadFragment);
            const fieldPrefixBytes = Buffer.byteLength(',"payload":');
            prepared.fields = getFrameFields();
            prepared.reservedBytes =
              frameWithSequence(base, Number.MAX_SAFE_INTEGER, "").byteLength +
              (estimator
                ? fieldPrefixBytes + estimator(nextPayload, payloadBytes - fieldPrefixBytes)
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
          deliveryLost(c);
          log.error(
            `broadcast serialization failed for event ${event}: ${formatErrorMessage(err)}`,
          );
          return;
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
      let requesterQuestionFrame: FrameBase | undefined;
      const getDeliveryFrameBase = () => {
        if (
          isUpdateShutdown &&
          (!hasGatewayClientCap(c.connect.caps, GATEWAY_CLIENT_CAPS.SHUTDOWN_UPDATE_RUN_ID) ||
            !hasEventScope(c, GATEWAY_EVENT_UPDATE_RUN_CHANGED))
        ) {
          // Keep the ordinary transport notice compatible and the ID admin-only.
          if (!frames.shutdownWithoutUpdate) {
            const { updateRunId: _updateRunId, ...notice } = payload;
            frames.shutdownWithoutUpdate = frameBaseFor(notice);
          }
          return frames.shutdownWithoutUpdate;
        }
        if (event === "question.requested") {
          // SAFETY: Only Gateway question producers publish question.requested, using a QuestionRecord.
          const question = payload as QuestionRecord;
          if (opts?.questionRequesterSessionKey && supportsQuestionRequester(c.connect.caps)) {
            return (requesterQuestionFrame ??= frameBaseFor(
              questionForClient(question, c.connect.caps, opts.questionRequesterSessionKey(c)),
            ));
          }
          if (!hasGatewayClientCap(c.connect.caps, GATEWAY_CLIENT_CAPS.QUESTION_FORM_MESSAGE)) {
            return (frames.inlineQuestion ??= frameBaseFor(questionForClient(question)));
          }
        }
        if (
          (event === "agent" ||
            event === "session.tool" ||
            event === "session.message" ||
            event === "chat") &&
          hasGatewayClientCap(c.connect.caps, GATEWAY_CLIENT_CAPS.COMPACT_TOOL_EVENTS) &&
          isPlainEventPayload(payload) &&
          (toolNarrationPayload || isPlainEventPayload(payload.session)) &&
          !sessionKeys.some((key) =>
            sessionMessageSubscribers?.getLiveToolOutput(key).has(c.connId),
          )
        ) {
          if (!toolNarrationPayload && useDelta && projection) {
            const delta = projection.delta(payload);
            if (isPlainEventPayload(delta)) {
              return (frames.compactDelta ??= frameBaseFor(compactEventEnvelope(event, delta)));
            }
          }
          return (frames.compactEvent ??= frameBaseFor(
            compactEventEnvelope(event, toolNarrationPayload ? toolNarrationPayload() : payload),
          ));
        }
        return toolNarrationPayload && narration.isNarration(c.connId, sessionKeys)
          ? (frames.toolNarration ??= frameBaseFor(toolNarrationPayload()))
          : event === "health" && c.connect.caps?.includes(GATEWAY_CLIENT_CAPS.HEALTH_SUMMARY)
            ? (frames.healthSummary ??= frameBaseFor(
                // SAFETY: Only internal health producers can publish this reserved event.
                projectHealthSummary(payload as HealthSummary),
              ))
            : useDelta && projection
              ? (frames.delta ??= frameBaseFor(projection.delta(payload)))
              : (frames.snapshot ??= frameBaseFor(payload));
      };
      let frame: SerializedGatewayFrame | undefined;
      let delivered: SessionEventProjection["delivered"];
      let presenceDelivery: PresenceDelivery | undefined;
      try {
        if (!sessionProjectionPrepared) {
          // Headers precede source hooks and reads performed while preparing projection.
          getFrameFields();
          const canSkipSourcePayload =
            !retained &&
            (event === "session.message" || event === "sessions.changed") &&
            isPlainEventPayload(payload);
          if (!canSkipSourcePayload) {
            getDeliveryFrameBase();
          }
          projectSession = params.prepareSessionEventProjection?.(event, payload, {
            sessionKeys,
            agentId,
            singleRecipient:
              (Array.isArray(recipients) ? recipients.length : recipients.size) === 1,
            ...(opts?.prepareSessionProjection
              ? { prepareSessionProjection: opts.prepareSessionProjection }
              : {}),
          });
          skipSourcePayload = canSkipSourcePayload && projectSession !== undefined;
          sessionProjectionPrepared = true;
        }
        const watched = event === "sessions.changed" ? c.eventSessionKeys : undefined;
        if (watched?.size === 0) {
          continue;
        }
        let ancestorPayload: Record<string, unknown> | undefined;
        if (watched && !projectSession) {
          if (!isPlainEventPayload(payload)) continue;
          const matches = (row: unknown): row is Record<string, unknown> & { key: string } =>
            isPlainEventPayload(row) && typeof row.key === "string" && watched.has(row.key);
          if (
            !matches(payload) &&
            !matches(payload.session) &&
            !(typeof payload.sessionKey === "string" && watched.has(payload.sessionKey))
          ) {
            const [row, ...others] = Array.isArray(payload.ancestorSessions)
              ? payload.ancestorSessions.filter(matches)
              : [];
            const refs = Array.isArray(payload.ancestorSessionRefs)
              ? payload.ancestorSessionRefs.filter(matches)
              : [];
            if (!row) {
              // A reference certifies an unchanged ancestor, not new row data.
              continue;
            }
            ancestorPayload = {
              sessionKey: row.key,
              agentId: row.agentId,
              ts: payload.ts,
              session: row,
              ancestorSessions: others,
              ancestorSessionRefs: refs,
            };
          }
        }
        const base = skipSourcePayload ? getFrameFields() : getDeliveryFrameBase();
        let payloadFragment: FramePayload = skipSourcePayload
          ? ""
          : getDeliveryFrameBase().payloadFragment;
        if (ancestorPayload) payloadFragment = serializeFrameField("payload", ancestorPayload);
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
        if (projectSession) {
          const projected = projectSession(c);
          if (!projected) {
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
          frame = frameWithSequence(base, nextSeq, payloadFragment, recipientProfileId);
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
        deliveryLost(c);
        log.error(`broadcast serialization failed for event ${event}: ${formatErrorMessage(err)}`);
        return;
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
      state.inFlight += 1;
      const chatState =
        process.env.OPENCLAW_GATEWAY_CHAT_WRITE_TRACE === "1" &&
        event === "chat" &&
        isPlainEventPayload(payload)
          ? payload.state
          : undefined;
      const traceWrite =
        chatState === "delta" ||
        chatState === "final" ||
        chatState === "aborted" ||
        chatState === "error"
          ? (phase: "dispatch" | "callback", failed = false) =>
              log.info("chat socket write", {
                atMs: Date.now(),
                phase,
                failed,
                connId: c.connId,
                seq: nextSeq,
                state: chatState,
                frameBytes: frame.byteLength,
              })
          : undefined;
      let finished = false;
      const sent = (err?: Error) => {
        if (finished) {
          return;
        }
        finished = true;
        state.inFlight -= 1;
        traceWrite?.("callback", Boolean(err));
        // Settle each queued write callback, but retire this delivery generation only once.
        if (state.retired) {
          return;
        }
        if (err) {
          deliveryLost(c);
          delivery.retireDelivery(state);
          log.error(`broadcast send failed conn=${c.connId}: ${formatErrorMessage(err)}`, {
            event,
          });
          state.socket.terminate();
        } else {
          delivery.drain(state);
        }
      };
      try {
        // Publish the baseline before send can reenter; failures retire this transport.
        delivered?.(c);
        state.socket.batchWrites?.();
        traceWrite?.("dispatch");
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
    if (!client || client.invalidated || client.socket.readyState !== WEBSOCKET_OPEN_READY_STATE) {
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
