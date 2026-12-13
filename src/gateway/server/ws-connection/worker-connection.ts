import { performance } from "node:perf_hooks";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { RawData, WebSocket } from "ws";
import {
  ErrorCodes,
  PROTOCOL_VERSION,
  type WorkerConnectParams,
  type WorkerErrorShape,
  type WorkerProtocolCloseReason,
  WORKER_PROTOCOL_MAX_FRAME_ID_LENGTH,
  WORKER_PROTOCOL_MAX_METHOD_LENGTH,
  WORKER_PROTOCOL_MAX_PAYLOAD_BYTES,
  WORKER_PROTOCOL_METHODS,
  validateRequestFrame,
  validateWorkerConnectRequestFrame,
  validateWorkerTranscriptCommitParams,
} from "../../../../packages/gateway-protocol/src/index.js";
import { WORKER_TOOL_ATTEMPTS_PROTOCOL_FEATURE } from "../../../../packages/gateway-protocol/src/schema/worker-admission.js";
import { WORKER_EXEC_APPROVAL_METHOD } from "../../../../packages/gateway-protocol/src/schema/worker-exec-approval.js";
import {
  WORKER_GATEWAY_TOOL_METHODS,
  WORKER_GATEWAY_TOOLS_PROTOCOL_FEATURE,
} from "../../../../packages/gateway-protocol/src/schema/worker-gateway-tool.js";
import { WORKER_INFERENCE_METHODS } from "../../../../packages/gateway-protocol/src/schema/worker-inference.js";
import {
  WORKER_MODEL_OBSERVATION_METHOD,
  WORKER_MODEL_OBSERVATION_MAX_BYTES,
  WORKER_MODEL_OBSERVATION_MAX_PENDING,
  WORKER_MODEL_OBSERVATION_PROTOCOL_FEATURE,
} from "../../../../packages/gateway-protocol/src/schema/worker-model-observation.js";
import { WORKER_PROTOCOL_MAX_CONCURRENT_TOOLS } from "../../../../packages/gateway-protocol/src/schema/worker-protocol-primitives.js";
import {
  WORKER_PROTOCOL_MAX_TOOL_ADMISSION_PAYLOAD_BYTES,
  WORKER_TOOL_ADMISSION_CANCEL_METHOD,
  WORKER_TOOL_ADMISSION_INTERACTIVE_PROTOCOL_FEATURE,
  WORKER_TOOL_ADMISSION_METHOD,
  WORKER_TOOL_ADMISSION_PROTOCOL_FEATURE,
} from "../../../../packages/gateway-protocol/src/schema/worker-tool-admission.js";
import { WORKER_TURN_ADMISSION_METHOD } from "../../../../packages/gateway-protocol/src/schema/worker-turn-admission.js";
import {
  WORKER_TURN_STEER_PROTOCOL_FEATURE,
  WORKER_TURN_STEER_RECEIPT_METHOD,
  WORKER_TURN_STEER_RECEIPT_PROTOCOL_FEATURE,
} from "../../../../packages/gateway-protocol/src/schema/worker-turn-steer.js";
import { GATEWAY_STARTUP_RETRY_AFTER_MS } from "../../../../packages/gateway-protocol/src/startup-unavailable.js";
import { isWorkerTranscriptFrameWithinBudget } from "../../../../packages/gateway-protocol/src/worker-transcript-budget.js";
import { wantsToolAttemptEvents } from "../../../agents/tool-attempt-events.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { WORKER_TOOL_ADMISSION_TIMEOUT_MS } from "../../../infra/plugin-approvals.js";
import { rawDataByteLength } from "../../../infra/ws.js";
import {
  getGatewaySuspendAdmissionPhase,
  isGatewayRestartDraining,
  runWithGatewayIndependentRootWorkContinuation,
  tryBeginGatewayRootWorkAdmission,
} from "../../../process/gateway-work-admission.js";
import { AUTH_RATE_LIMIT_SCOPE_WORKER_ADMISSION } from "../../auth-rate-limit.js";
import { withSerializedRateLimitAttempt } from "../../rate-limit-attempt-serialization.js";
import type { GatewayConnectionWork } from "../../server-connection-work.js";
import type { WorkerConnectionIdentity } from "../../worker-environments/connection-identity.js";
import {
  getWorkerTurnModelObserver,
  getWorkerTurnToolAdmission,
  runWorkerTurnAdmissionContinuation,
} from "../../worker-environments/placement-turn-claim-events.js";
import { isReplayableWorkerTranscriptCommitError } from "../../worker-environments/transcript-commit-failure.js";
import { captureWorkerTurnSteering } from "../../worker-environments/worker-turn-run-owner.js";
import type { PublicWorkerIngressContext } from "../public-worker-ingress-context.js";
import { createWorkerFrameWriteObserver } from "../worker-frame-write.js";
import { raiseGatewayReceiverPayloadLimit } from "../ws-receiver.js";
import type { GatewayWsClient, WsHandshakePhase } from "../ws-types.js";
import type { GatewayWsMessageHandlerParams } from "./message-handler-types.js";
import {
  captureGatewayRpcReceivedAt,
  createWorkerRpcDiagnostics,
  GatewayRpcDiagnostics,
  type GatewayRpcQueueTiming,
} from "./request-diagnostics.js";
import {
  dispatchWorkerRequest,
  type WorkerConnectionService,
} from "./worker-connection-dispatch.js";
import {
  buildWorkerHello,
  workerMaxPayload,
  workerProtocolError,
} from "./worker-connection-frames.js";

type WorkerAdmissionBoundaryResult =
  | { ok: true; identity: WorkerConnectionIdentity }
  | { ok: false; reason: WorkerProtocolCloseReason | "rate-limited" | "claim-rejected" };

export type { WorkerConnectionService } from "./worker-connection-dispatch.js";

type WorkerLogger = { warn(message: string): void };
const MAX_QUEUED_WORKER_FRAMES = 16;
const MAX_QUEUED_WORKER_BYTES = 32 * 1024 * 1024;
const workerMethods = new Set<string>([
  ...WORKER_PROTOCOL_METHODS,
  ...WORKER_INFERENCE_METHODS,
  WORKER_TURN_ADMISSION_METHOD,
  WORKER_TOOL_ADMISSION_METHOD,
  WORKER_TOOL_ADMISSION_CANCEL_METHOD,
  WORKER_MODEL_OBSERVATION_METHOD,
  WORKER_TURN_STEER_RECEIPT_METHOD,
]);

type WorkerWsMessageHandlerParams = {
  socket: WebSocket;
  transport: GatewayWsClient["socket"];
  connectionWork: GatewayConnectionWork;
  connId: string;
  service?: WorkerConnectionService;
  isStartupPending?: () => boolean;
  send: GatewayWsMessageHandlerParams["send"];
  close(code?: number, reason?: string): void;
  isClosed(): boolean;
  clearHandshakeTimer(): void;
  getClient(): GatewayWsClient | null;
  setClient(client: GatewayWsClient): boolean;
  setHandshakeState(state: "pending" | "connected" | "failed"): void;
  advanceHandshakePhase(phase: WsHandshakePhase): void;
  setCloseCause(cause: string): void;
  setLastFrameMeta(meta: { type?: string; method?: string }): void;
  logGateway: Pick<GatewayWsMessageHandlerParams["logGateway"], "warn" | "debug" | "isEnabled">;
  logWsControl: WorkerLogger;
  publicAdmission?: PublicWorkerIngressContext;
};

/** Dedicated ingress handler: worker frames never enter the generic message handler. */
export function attachWorkerWsMessageHandler(params: WorkerWsMessageHandlerParams): () => void {
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let modelReportsSupported = false;
  let transcriptCommitFailed = false;
  let releaseSteerSink: (() => void) | undefined;
  const toolOperations = new Set<string>();
  const toolAdmissionOperations = new Map<string, (reason: "cancelled" | "timed_out") => boolean>();
  const connectionToolLifetime = new AbortController();
  const cleanup = () => {
    if (disposed) {
      return;
    }
    disposed = true;
    releaseSteerSink?.();
    connectionToolLifetime.abort(new Error("Worker tool connection closed"));
    clearTimeout(expiryTimer);
    toolOperations.clear();
    for (const cancel of toolAdmissionOperations.values()) {
      cancel("cancelled");
    }
    params.socket.off("message", onMessage);
  };
  const closeWorker = (code: number, reason: WorkerProtocolCloseReason) => {
    cleanup();
    params.close(code, reason);
  };
  const failConnection = (code: number, cause?: WorkerProtocolCloseReason) => {
    const admitting = !params.getClient();
    const reason = cause ?? (admitting ? "invalid-handshake" : "invalid-frame");
    if (admitting) {
      params.publicAdmission?.rateLimiter?.recordFailure(
        params.publicAdmission.clientIp,
        AUTH_RATE_LIMIT_SCOPE_WORKER_ADMISSION,
      );
      params.setHandshakeState("failed");
    }
    params.setCloseCause(reason);
    (admitting ? params.logWsControl : params.logGateway).warn(
      `worker ${admitting ? "admission" : "protocol request"} rejected reason=${reason}`,
    );
    closeWorker(code, reason);
  };
  const rejectAdmission = (rejection: {
    id: string;
    reason: WorkerProtocolCloseReason | "rate-limited";
    internalReason?: string;
    error?: WorkerErrorShape;
    code?: number;
    opaqueOnPublicIngress?: boolean;
  }) => {
    const internalReason = rejection.internalReason ?? rejection.reason;
    const wireReason: WorkerProtocolCloseReason =
      rejection.opaqueOnPublicIngress || rejection.reason === "rate-limited"
        ? "invalid-handshake"
        : rejection.reason;
    const wireError =
      rejection.error ?? workerProtocolError(wireReason, { message: "worker admission rejected" });
    params.setHandshakeState("failed");
    params.setCloseCause(internalReason);
    params.logWsControl.warn(`worker admission rejected reason=${internalReason}`);
    params.send({ type: "res", id: rejection.id, ok: false, error: wireError });
    queueMicrotask(() => closeWorker(rejection.code ?? 1008, wireReason));
  };

  const handleConnect = async (
    connect: WorkerConnectParams,
    id: string,
    admissionOpen: boolean,
  ) => {
    const helloStartedAt = performance.now();
    params.logGateway.debug("worker hello ingress", { connId: params.connId, atMs: Date.now() });
    if (!admissionOpen || params.isStartupPending?.()) {
      rejectAdmission({
        id,
        reason: "gateway-unavailable",
        error: workerProtocolError("gateway-unavailable", {
          code: ErrorCodes.UNAVAILABLE,
          message: "worker gateway unavailable",
          retryable: true,
          retryAfterMs: GATEWAY_STARTUP_RETRY_AFTER_MS,
        }),
        code: 1013,
      });
      return;
    }
    if (!params.publicAdmission) {
      rejectAdmission({
        id,
        reason: "invalid-handshake",
        internalReason: "public-ingress-context-missing",
      });
      return;
    }
    if (connect.minProtocol > PROTOCOL_VERSION || connect.maxProtocol < PROTOCOL_VERSION) {
      rejectAdmission({ id, reason: "protocol-mismatch" });
      return;
    }
    /** Serialize public credential checks and charge only failed admission attempts. */
    const workerAdmissionInput = {
      service: params.service,
      admission: connect.admission,
      publicAdmission: params.publicAdmission,
      claim: (identity: WorkerConnectionIdentity) => {
        const client: GatewayWsClient = {
          socket: params.transport,
          connect: {
            minProtocol: connect.minProtocol,
            maxProtocol: connect.maxProtocol,
            client: connect.client,
            role: "worker",
            scopes: [],
          },
          connId: params.connId,
          connectionKind: "worker",
          worker: identity,
          usesSharedGatewayAuth: false,
        };
        params.clearHandshakeTimer();
        params.advanceHandshakePhase("auth_validated");
        if (!params.setClient(client)) {
          params.setHandshakeState("failed");
          return false;
        }
        return true;
      },
    };
    const { clientIp, rateLimiter } = workerAdmissionInput.publicAdmission;
    // Admission checks the credential before environment state, so an unavailable environment
    // (Gateway starting, worker service absent, teardown) is a server-side outage, not a bad credential.
    const chargeFailure = (reason: WorkerProtocolCloseReason) => {
      if (reason !== "environment-unavailable") {
        rateLimiter?.recordFailure(clientIp, AUTH_RATE_LIMIT_SCOPE_WORKER_ADMISSION);
      }
    };
    const run = async (): Promise<WorkerAdmissionBoundaryResult> => {
      const rateCheck = rateLimiter?.check(clientIp, AUTH_RATE_LIMIT_SCOPE_WORKER_ADMISSION);
      if (rateCheck && !rateCheck.allowed) {
        return { ok: false, reason: "rate-limited" };
      }
      const credentialAdmission =
        (await workerAdmissionInput.service?.admitWorker(workerAdmissionInput.admission)) ??
        ({ ok: false, reason: "environment-unavailable" } as const);
      if (!credentialAdmission.ok) {
        chargeFailure(credentialAdmission.reason);
        return credentialAdmission;
      }
      const ownershipFailure = workerAdmissionInput.service?.validateWorkerConnection(
        credentialAdmission.identity,
      );
      if (ownershipFailure) {
        chargeFailure(ownershipFailure);
        return { ok: false, reason: ownershipFailure };
      }
      if (!workerAdmissionInput.claim(credentialAdmission.identity)) {
        return { ok: false, reason: "claim-rejected" };
      }
      rateLimiter?.reset(clientIp, AUTH_RATE_LIMIT_SCOPE_WORKER_ADMISSION);
      return credentialAdmission;
    };
    const admission = !rateLimiter
      ? await run()
      : await withSerializedRateLimitAttempt({
          ip: clientIp,
          scope: AUTH_RATE_LIMIT_SCOPE_WORKER_ADMISSION,
          run,
        });
    const admissionMs = performance.now() - helloStartedAt;
    if (!admission.ok) {
      if (admission.reason === "claim-rejected") {
        return;
      }
      rejectAdmission({ id, reason: admission.reason, opaqueOnPublicIngress: true });
      return;
    }
    if (!raiseGatewayReceiverPayloadLimit(params.socket, workerMaxPayload(admission.identity))) {
      // Worker frames may exceed the pre-auth cap; without a writable receiver
      // limit they would close mid-frame later instead of failing visibly here.
      rejectAdmission({
        id,
        reason: "gateway-unavailable",
        internalReason: "unsupported-websocket-receiver",
        error: workerProtocolError("gateway-unavailable", {
          code: ErrorCodes.UNAVAILABLE,
          message: "unsupported Gateway WebSocket receiver",
        }),
        code: 1011,
      });
      return;
    }
    const hello = buildWorkerHello(admission.identity);
    const supportsModelReports = admission.identity.protocolFeatures.includes(
      WORKER_MODEL_OBSERVATION_PROTOCOL_FEATURE,
    );
    if (supportsModelReports && getWorkerTurnModelObserver(admission.identity)) {
      hello.reportModelCalls = true;
    }
    // Paired node hosts parse the launch assignment with their own installed schema.
    // Negotiate optional observation directly with the admitted worker.
    if (
      admission.identity.sessionId !== null &&
      admission.identity.protocolFeatures.includes(WORKER_TOOL_ATTEMPTS_PROTOCOL_FEATURE) &&
      wantsToolAttemptEvents()
    ) {
      hello.observeToolAttempts = true;
    }
    const toolAdmission =
      admission.identity.sessionId !== null &&
      admission.identity.protocolFeatures.includes(WORKER_TOOL_ADMISSION_PROTOCOL_FEATURE)
        ? getWorkerTurnToolAdmission(admission.identity)
        : undefined;
    if (toolAdmission) {
      hello.admitToolCalls = true;
      if (
        admission.identity.protocolFeatures.includes(
          WORKER_TOOL_ADMISSION_INTERACTIVE_PROTOCOL_FEATURE,
        )
      ) {
        hello.admitToolCallsInteractive = true;
      }
      if (!toolAdmission.matchAll && toolAdmission.toolNames.length > 0) {
        hello.admitToolCallNames = [...toolAdmission.toolNames];
      }
    }
    if (
      admission.identity.sessionId !== null &&
      admission.identity.protocolFeatures.includes(WORKER_GATEWAY_TOOLS_PROTOCOL_FEATURE)
    ) {
      try {
        const surface = await params.service?.getToolSurface?.(admission.identity);
        if (!surface?.ok) {
          rejectAdmission({ id, reason: surface?.closeReason ?? "method-not-allowed" });
          return;
        }
        hello.toolSurface = surface.result;
      } catch {
        rejectAdmission({
          id,
          reason: "gateway-unavailable",
          error: workerProtocolError("gateway-unavailable", {
            message: "Worker tool surface is unavailable during admission",
          }),
        });
        return;
      }
    }
    if (disposed || params.isClosed() || params.getClient()?.invalidated) {
      return;
    }
    const response = { type: "res", id, ok: true, payload: hello };
    if (
      Buffer.byteLength(JSON.stringify(response), "utf8") > workerMaxPayload(admission.identity)
    ) {
      rejectAdmission({
        id,
        reason: "invalid-handshake",
        error: workerProtocolError("invalid-handshake", {
          message: "Worker tool surface exceeds the admission frame limit",
        }),
      });
      return;
    }
    modelReportsSupported = supportsModelReports;
    params.setHandshakeState("connected");
    params.advanceHandshakePhase("session_attached");
    params.advanceHandshakePhase("hello_payload_prepared");
    const sent = params.send(
      response,
      createWorkerFrameWriteObserver(params.transport, params.logGateway, "Worker hello phase", {
        connId: params.connId,
        environmentId: admission.identity.environmentId,
        runId: admission.identity.runId,
      }),
    );
    if (sent.kind === "sent") {
      params.logGateway.debug("worker hello-ok sent", {
        connId: params.connId,
        environmentId: admission.identity.environmentId,
        runId: admission.identity.runId,
        atMs: Date.now(),
        elapsedMs: performance.now() - helloStartedAt,
        admissionMs,
        bytes: sent.bytes,
      });
    }
    if (disposed || params.isClosed()) {
      return;
    }
    params.advanceHandshakePhase("ready");
    if (
      admission.identity.sessionId !== null &&
      admission.identity.protocolFeatures.includes(WORKER_TURN_STEER_PROTOCOL_FEATURE)
    ) {
      releaseSteerSink = captureWorkerTurnSteering(admission.identity)?.attach(
        (frame) => !disposed && !params.isClosed() && params.send(frame).kind === "sent",
        admission.identity.protocolFeatures.includes(WORKER_TURN_STEER_RECEIPT_PROTOCOL_FEATURE),
      );
    }
    expiryTimer = setTimeout(
      () => {
        // Credential TTL fences unattached workers. An exact durable turn may
        // remain connected (and reconnect with the same claim-bound secret)
        // until terminal ACK releases its placement claim.
        const failure = params.service?.validateWorkerConnection(admission.identity);
        if (failure) {
          closeWorker(1008, failure);
        } else if (!params.service) {
          closeWorker(1008, "credential-expired");
        }
      },
      Math.max(0, admission.identity.credentialExpiresAtMs - Date.now()),
    ).unref();
  };

  const handleMessage = async (
    data: RawData,
    admissionOpen: boolean,
    timing: GatewayRpcQueueTiming | undefined,
    preDecoded?: { value: unknown },
  ) => {
    const client = params.getClient();
    if (client?.invalidated) {
      failConnection(1008, "credential-replaced");
      return;
    }
    if (client && !admissionOpen) {
      failConnection(1013, "gateway-unavailable");
      return;
    }
    const frameBytes = rawDataByteLength(data);
    const maxFrameBytes = client?.worker
      ? workerMaxPayload(client.worker)
      : WORKER_PROTOCOL_MAX_PAYLOAD_BYTES;
    if (frameBytes > maxFrameBytes) {
      failConnection(1009);
      return;
    }
    let parsed: unknown;
    if (preDecoded) {
      parsed = preDecoded.value;
    } else {
      try {
        parsed = JSON.parse(rawDataToString(data));
      } catch {
        failConnection(1008);
        return;
      }
    }
    if (!client) {
      if (!validateWorkerConnectRequestFrame(parsed)) {
        failConnection(1008);
        return;
      }
      params.setLastFrameMeta({ type: "req", method: "connect" });
      await handleConnect(parsed.params, parsed.id, admissionOpen);
      return;
    }
    if (
      !validateRequestFrame(parsed) ||
      parsed.id.length > WORKER_PROTOCOL_MAX_FRAME_ID_LENGTH ||
      parsed.method.length > WORKER_PROTOCOL_MAX_METHOD_LENGTH
    ) {
      params.logGateway.warn("worker protocol request rejected reason=invalid-frame");
      closeWorker(1008, "invalid-frame");
      return;
    }
    const transcriptWithinBudget =
      parsed.method === "worker.transcript.commit" &&
      validateWorkerTranscriptCommitParams(parsed.params) &&
      isWorkerTranscriptFrameWithinBudget({
        ...parsed,
        method: "worker.transcript.commit",
        params: parsed.params,
      });
    const toolAdmissionWithinBudget =
      parsed.method === WORKER_TOOL_ADMISSION_METHOD &&
      frameBytes <= WORKER_PROTOCOL_MAX_TOOL_ADMISSION_PAYLOAD_BYTES;
    if (
      frameBytes > WORKER_PROTOCOL_MAX_PAYLOAD_BYTES &&
      parsed.method !== WORKER_INFERENCE_METHODS[0] &&
      parsed.method !== WORKER_TURN_ADMISSION_METHOD &&
      !toolAdmissionWithinBudget &&
      !transcriptWithinBudget
    ) {
      failConnection(1009);
      return;
    }
    if (workerMethods.has(parsed.method)) {
      params.setLastFrameMeta({ type: "req", method: parsed.method });
    }
    if (!client.worker) {
      closeWorker(1008, "environment-unavailable");
      return;
    }
    const diagnostics = createWorkerRpcDiagnostics(parsed.method, timing);
    const canSend = () =>
      !disposed && !params.isClosed() && params.getClient() === client && !client.invalidated;
    let replied = false;
    const respond = (
      ok: boolean,
      payload?: unknown,
      error?: Parameters<Parameters<typeof dispatchWorkerRequest>[0]["respond"]>[2],
    ) => {
      if (!ok && parsed.method === "worker.transcript.commit") {
        transcriptCommitFailed = true;
      }
      // An admission can answer cancellation before a slow policy returns.
      if (parsed.method === WORKER_TOOL_ADMISSION_METHOD) {
        if (replied) {
          return;
        }
        replied = true;
      }
      if (!canSend()) {
        diagnostics?.response("suppressed");
        return;
      }
      const result = params.send(
        ok
          ? { type: "res", id: parsed.id, ok, payload }
          : { type: "res", id: parsed.id, ok, error },
      );
      diagnostics?.response(
        result.kind === "sent" ? (ok ? "ok" : "error") : "unavailable",
        result.kind === "sent" ? result.bytes : undefined,
      );
    };
    // FIFO settles the commit first; a rejected input must not buy provider work.
    if (transcriptCommitFailed && parsed.method === WORKER_INFERENCE_METHODS[0]) {
      respond(false, undefined, workerProtocolError("gateway-unavailable"));
      diagnostics?.finish("rejected");
      return;
    }
    const dispatch = (signal?: AbortSignal) => {
      const invoke = () =>
        dispatchWorkerRequest({
          request: parsed,
          identity: client.worker!,
          connectionId: params.connId,
          service: params.service,
          send: (frame) => {
            if (canSend()) {
              params.send(frame);
            }
          },
          respond,
          cancelToolAdmission: (id) => toolAdmissionOperations.get(id)?.("cancelled") ?? false,
          close: closeWorker,
          warn: (message) => params.logGateway.warn(message),
          ...(signal ? { signal } : {}),
        });
      return GatewayRpcDiagnostics.runHandler(
        workerMethods.has(parsed.method) ? parsed.method : "unknown",
        invoke,
        diagnostics,
      );
    };
    const detachedOperations =
      parsed.method === WORKER_TOOL_ADMISSION_METHOD
        ? toolAdmissionOperations
        : parsed.method === "worker.computer" ||
            parsed.method === WORKER_GATEWAY_TOOL_METHODS.invoke ||
            parsed.method === WORKER_EXEC_APPROVAL_METHOD
          ? toolOperations
          : undefined;
    if (detachedOperations) {
      if (detachedOperations.has(parsed.id)) {
        failConnection(1008);
        diagnostics?.finish("rejected");
        return;
      }
      if (detachedOperations.size >= WORKER_PROTOCOL_MAX_CONCURRENT_TOOLS) {
        respond(false, undefined, workerProtocolError("gateway-unavailable"));
        diagnostics?.finish("rejected");
        return;
      }
      let signal = connectionToolLifetime.signal;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      if (detachedOperations === toolAdmissionOperations) {
        if (
          client.worker!.protocolFeatures.includes(
            WORKER_TOOL_ADMISSION_INTERACTIVE_PROTOCOL_FEATURE,
          )
        ) {
          const controller = new AbortController();
          signal = controller.signal;
          let cancelled = false;
          const cancel = (disposition: "cancelled" | "timed_out") => {
            if (cancelled || replied) {
              return false;
            }
            cancelled = true;
            clearTimeout(deadline);
            respond(true, {
              outcome: "failure",
              disposition,
              reason:
                disposition === "timed_out"
                  ? "Worker tool admission timed out"
                  : "Worker tool admission cancelled",
            });
            controller.abort();
            return true;
          };
          toolAdmissionOperations.set(parsed.id, cancel);
          deadline = setTimeout(() => cancel("timed_out"), WORKER_TOOL_ADMISSION_TIMEOUT_MS);
          deadline.unref();
        } else {
          toolAdmissionOperations.set(parsed.id, () => false);
        }
      } else {
        toolOperations.add(parsed.id);
      }
      let outcome: "returned" | "threw" = "returned";
      // Desktop input, live reads, and tool admission belong to this socket; durable session work
      // survives response-transport loss. Neither may block the heartbeat queue.
      void params.connectionWork.track(() =>
        runWithGatewayIndependentRootWorkContinuation(() => dispatch(signal), "worker:dispatch")
          .catch(() => {
            outcome = "threw";
            respond(false, undefined, workerProtocolError("gateway-unavailable"));
          })
          .finally(() => {
            // Hold the slot and request ID until the operation actually settles,
            // even if its caller has cancelled and already received a reply.
            clearTimeout(deadline);
            detachedOperations.delete(parsed.id);
            // A socket abort can follow successful execution. Record the actual
            // dispatch settlement separately from suppressed/unavailable delivery.
            diagnostics?.finish(outcome);
          }),
      );
      return;
    }
    let outcome: "returned" | "threw" = "returned";
    try {
      await dispatch();
    } catch (error) {
      outcome = "threw";
      if (parsed.method !== "worker.transcript.commit") {
        throw error;
      }
      if (isReplayableWorkerTranscriptCommitError(error)) {
        params.logGateway.warn(
          `worker transcript commit interrupted; reconnecting: ${formatErrorMessage(error)}`,
        );
        throw error;
      }
      // A settled persistence failure must not masquerade as a lost ACK and replay forever.
      params.logGateway.warn(`worker transcript commit failed: ${formatErrorMessage(error)}`);
      respond(
        false,
        undefined,
        workerProtocolError("gateway-unavailable", {
          code: ErrorCodes.UNAVAILABLE,
          message: "Worker transcript commit failed; check Gateway logs.",
          retryable: false,
        }),
      );
    } finally {
      diagnostics?.finish(outcome);
    }
  };

  let queue = Promise.resolve();
  let pendingFrames = 0;
  let pendingObservations = 0;
  let warnedObservationOverflow = false;
  let pendingBytes = 0;
  function onMessage(data: RawData) {
    // Drain already-received frames without admitting new work from an open socket.
    if (disposed || params.connectionWork.isClosing) {
      return;
    }
    const frameBytes = rawDataByteLength(data);
    // Small reports share the socket and ordering, but cannot consume the
    // ordinary RPC budget. Malformed frames still go through normal validation.
    let preDecoded: { value: unknown } | undefined;
    if (modelReportsSupported && frameBytes <= WORKER_MODEL_OBSERVATION_MAX_BYTES) {
      try {
        preDecoded = { value: JSON.parse(rawDataToString(data)) };
      } catch {
        failConnection(1008);
        return;
      }
    }
    const isObservation =
      isRecord(preDecoded?.value) &&
      preDecoded.value.type === "req" &&
      preDecoded.value.method === WORKER_MODEL_OBSERVATION_METHOD;
    if (isObservation) {
      if (pendingObservations >= WORKER_MODEL_OBSERVATION_MAX_PENDING) {
        if (!warnedObservationOverflow) {
          warnedObservationOverflow = true;
          params.logGateway.warn("worker model observation queue full");
        }
        return;
      }
      pendingObservations += 1;
    } else {
      if (
        pendingFrames >= MAX_QUEUED_WORKER_FRAMES ||
        pendingBytes + frameBytes > MAX_QUEUED_WORKER_BYTES
      ) {
        failConnection(1008);
        return;
      }
      pendingFrames += 1;
      pendingBytes += frameBytes;
    }
    const receivedAt = captureGatewayRpcReceivedAt();
    const previous = queue;
    queue = params.connectionWork.track(() =>
      previous
        .then(async () => {
          // Measure the FIFO wait from the socket callback to dispatch.
          const timing =
            receivedAt === undefined ? undefined : { receivedAt, dequeuedAt: performance.now() };
          if (disposed || params.isClosed()) {
            return;
          }
          const admission = tryBeginGatewayRootWorkAdmission("ws:worker-frame");
          if (!admission) {
            const client = params.getClient();
            const identity = client?.worker;
            const suspensionPhase = getGatewaySuspendAdmissionPhase();
            if (
              client &&
              (suspensionPhase === "draining" || suspensionPhase === "prepared") &&
              !isGatewayRestartDraining() &&
              identity?.turnClaim &&
              !client.invalidated &&
              params.service?.validateWorkerConnection(identity) === null
            ) {
              const continuation = runWorkerTurnAdmissionContinuation(identity, () =>
                handleMessage(data, true, timing, preDecoded),
              );
              if (continuation) {
                await continuation;
                return;
              }
            }
            await handleMessage(data, false, timing, preDecoded);
            return;
          }
          try {
            await admission.run(() => handleMessage(data, true, timing, preDecoded));
          } finally {
            admission.release();
          }
        })
        .catch(() => {
          if (disposed) {
            return;
          }
          failConnection(1011, "gateway-unavailable");
        })
        .finally(() => {
          if (isObservation) {
            pendingObservations -= 1;
          } else {
            pendingFrames -= 1;
            pendingBytes -= frameBytes;
          }
        }),
    );
  }
  params.socket.on("message", onMessage);
  return cleanup;
}
