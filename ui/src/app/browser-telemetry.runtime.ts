import {
  BaseTransport,
  faro,
  getTransportBody,
  getWebInstrumentations,
  initializeFaro,
  type OTELApi,
  type TransportItem,
  TransportItemType,
} from "@grafana/faro-web-sdk";
import { TracingInstrumentation } from "@grafana/faro-web-tracing";
import {
  GatewayPayloadLimitError,
  GatewayProtocolRequestError,
} from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { type ChatReplyStage, setGatewayRequestTracer } from "../api/gateway-request-trace.ts";
import { routeIdFromPath } from "../app-route-paths.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { listen } from "../lib/reactive/listener.ts";
import { resolveUiTimeoutMs } from "../lib/ui-timeouts.ts";
import {
  BROWSER_TELEMETRY_EXPORT_METHOD,
  BROWSER_TELEMETRY_OFF_REASON,
} from "./browser-telemetry.ts";
import type { ApplicationGateway } from "./gateway.ts";
import { CONTROL_UI_INTERACTIONS_METHOD } from "./interaction-timing.ts";

type Tracer = ReturnType<OTELApi["trace"]["getTracer"]>;
type Span = ReturnType<Tracer["startSpan"]>;
type Context = ReturnType<OTELApi["context"]["active"]>;

// Same numeric values as @opentelemetry/api's SpanKind.CLIENT and SpanStatusCode.ERROR.
const SPAN_KIND_CLIENT = 2;
const SPAN_STATUS_ERROR = 2;
/** A click owns requests that start within this window of it or of its previous request. */
const INTERACTION_IDLE_MS = 250;
const INTERACTION_MAX_MS = 10_000;
const CHAT_REPLY_MAX_MS = 120_000;
/** Faro sends each record on its own, so the reconnect queue counts records, not sends. */
const MAX_QUEUED_ITEMS = 200;
const MAX_BATCHED_ITEMS = 50;

/** Drops query and fragment: the Control UI reads tokens from both. */
function withoutUrlSecrets(url: string): string {
  return url.split(/[?#]/u, 1)[0] ?? "";
}

type Interaction = {
  name: string;
  attributes: Record<string, string>;
  startTime: number;
  span?: Span;
  context?: Context;
  open: number;
  reservations: number;
  lastEnd: number;
  accepting: boolean;
  idle?: ReturnType<typeof setTimeout>;
  cap?: ReturnType<typeof setTimeout>;
};

type InteractionClaim = { context?: Context; release: () => void };
type InteractionReservation = {
  consume: () => InteractionClaim | undefined;
  release: () => void;
};

/**
 * Parents Gateway requests on the click, Enter or submit that started them. The interaction span
 * exists only once a request starts, so typing and idle clicks export nothing. A send reserved
 * inside that window retains its parent while asynchronous preparation runs, up to the same cap.
 * It ends one idle window after its last request, extended to cover main-thread long tasks
 * (Chromium only) that overlap it, so rendering the result stays inside the trace.
 * Accepted edge case: a request started by a push event inside the window joins that click.
 */
function createInteractionTracker(
  basePath: string,
  getTracer: () => Tracer | undefined,
  otel: () => OTELApi | undefined,
) {
  const interactionMaxMs = resolveUiTimeoutMs("ui.telemetry.interaction", INTERACTION_MAX_MS);
  let current: Interaction | undefined;
  const activeInteractions = new Set<Interaction>();
  const longTasks: Array<{ start: number; end: number }> = [];
  const recordLongTasks = (entries: PerformanceEntryList) => {
    for (const entry of entries) {
      const start = performance.timeOrigin + entry.startTime;
      longTasks.push({ start, end: start + entry.duration });
    }
    // No interaction outlives its cap plus one idle window.
    const horizon = Date.now() - interactionMaxMs - INTERACTION_IDLE_MS;
    while (longTasks[0] && longTasks[0].end < horizon) {
      longTasks.shift();
    }
  };
  const longTaskObserver =
    typeof PerformanceObserver !== "undefined" &&
    PerformanceObserver.supportedEntryTypes.includes("longtask")
      ? new PerformanceObserver((list) => recordLongTasks(list.getEntries()))
      : undefined;
  longTaskObserver?.observe({ type: "longtask" });
  const finish = (interaction: Interaction, settledAt = interaction.lastEnd) => {
    if (!activeInteractions.delete(interaction)) {
      return;
    }
    let endTime = settledAt;
    const { span } = interaction;
    interaction.accepting = false;
    interaction.span = undefined;
    clearTimeout(interaction.idle);
    clearTimeout(interaction.cap);
    if (current === interaction) {
      current = undefined;
    }
    if (!span) {
      return;
    }
    if (longTaskObserver) {
      recordLongTasks(longTaskObserver.takeRecords());
      let count = 0;
      let total = 0;
      let max = 0;
      // A late idle timer must not pull in tasks that started after the interaction settled.
      const deadline = settledAt + INTERACTION_IDLE_MS;
      for (const task of longTasks) {
        if (task.end > interaction.startTime && task.start < deadline) {
          count += 1;
          total += task.end - task.start;
          max = Math.max(max, task.end - task.start);
          endTime = Math.max(endTime, task.end);
        }
      }
      span.setAttributes({
        "ui.longtask.count": count,
        "ui.longtask.total_ms": Math.round(total),
        "ui.longtask.max_ms": Math.round(max),
      });
    }
    span.end(endTime);
  };
  const settleLater = (interaction: Interaction) => {
    clearTimeout(interaction.idle);
    interaction.idle = setTimeout(() => {
      interaction.idle = undefined;
      if (interaction.open === 0 && interaction.reservations === 0) {
        finish(interaction);
      } else {
        interaction.accepting = false;
      }
    }, INTERACTION_IDLE_MS);
  };
  const begin = (event: Event) => {
    if (current) {
      current.accepting = false;
      if (current.open === 0 && current.reservations === 0) {
        finish(current);
      }
    }
    const target = event.target instanceof Element ? event.target : null;
    const control = target?.closest("button, a, [role], input, select, textarea, form") ?? target;
    const role = control?.getAttribute("role");
    const now = Date.now();
    const interaction: Interaction = {
      name: `ui.${event.type}`,
      attributes: {
        "ui.interaction.type": event.type,
        "ui.route": routeIdFromPath(window.location.pathname, basePath) ?? "unknown",
        ...(control ? { "ui.target.tag": control.tagName.toLowerCase() } : {}),
        ...(role ? { "ui.target.role": role } : {}),
      },
      startTime: now,
      open: 0,
      reservations: 0,
      lastEnd: now,
      accepting: true,
    };
    current = interaction;
    activeInteractions.add(interaction);
    // A request still open at the cap keeps its own span; the click ends at the cutoff.
    interaction.cap = setTimeout(
      () => finish(interaction, interaction.open > 0 ? Date.now() : interaction.lastEnd),
      interactionMaxMs,
    );
    settleLater(interaction);
  };
  const onKeydown = (event: KeyboardEvent) => {
    if (event.key === "Enter" && !event.repeat && !event.isComposing) {
      begin(event);
    }
  };
  const stopClick = listen(document, "click", begin, true);
  const stopSubmit = listen(document, "submit", begin, true);
  const stopKeydown = listen(document, "keydown", onKeydown, true);
  const contextFor = (interaction: Interaction) => {
    const tracer = getTracer();
    const api = otel();
    if (!activeInteractions.has(interaction) || !tracer || !api) {
      return undefined;
    }
    if (!interaction.span) {
      interaction.span = tracer.startSpan(interaction.name, {
        startTime: interaction.startTime,
        attributes: interaction.attributes,
      });
      interaction.context = api.trace.setSpan(api.context.active(), interaction.span);
    }
    return interaction.context;
  };
  const retain = (interaction: Interaction) => {
    interaction.open += 1;
    let released = false;
    return () => {
      if (released) {
        return;
      }
      released = true;
      interaction.open -= 1;
      if (!activeInteractions.has(interaction) || interaction.open > 0) {
        return;
      }
      interaction.lastEnd = Date.now();
      // The idle tail also catches long tasks that render the result.
      settleLater(interaction);
    };
  };
  /** The open interaction, with its span started, while it still admits work. */
  const admitting = () => {
    const interaction = current;
    return interaction?.accepting && contextFor(interaction) ? interaction : undefined;
  };
  return {
    /** Claims the open interaction for one request and returns the parent context to use. */
    claim(): InteractionClaim {
      const interaction = admitting();
      if (!interaction) {
        return { release: () => {} };
      }
      const release = retain(interaction);
      // Admission closes one idle window after the last claim, even while this request is slow.
      settleLater(interaction);
      return {
        context: interaction.context,
        release,
      };
    },
    /** Reserves one send without exporting a span unless that send actually starts. */
    reserve(): InteractionReservation | undefined {
      const interaction = current;
      if (!interaction?.accepting) {
        return undefined;
      }
      interaction.reservations += 1;
      let released = false;
      const release = () => {
        if (released) {
          return;
        }
        released = true;
        interaction.reservations -= 1;
        if (
          activeInteractions.has(interaction) &&
          interaction.open === 0 &&
          interaction.reservations === 0 &&
          interaction.idle === undefined
        ) {
          finish(interaction);
        }
      };
      let consumed = false;
      return {
        consume: () => {
          if (consumed) {
            return undefined;
          }
          consumed = true;
          const context = contextFor(interaction);
          if (!context) {
            release();
            return undefined;
          }
          const releaseRequest = retain(interaction);
          release();
          if (current === interaction && interaction.accepting) {
            settleLater(interaction);
          }
          return { context, release: releaseRequest };
        },
        release,
      };
    },
    /** Parent context for work that outlives the interaction but belongs to its trace. */
    parent(): Context | undefined {
      return admitting()?.context;
    },
    /** Trace context for errors raised while an interaction is open. */
    activeTraceContext(): { trace_id: string; span_id: string } | undefined {
      const interaction = current;
      if (!interaction || (interaction.open === 0 && interaction.idle === undefined)) {
        return undefined;
      }
      const span = interaction.span;
      if (!span?.isRecording()) {
        return undefined;
      }
      const { traceId, spanId } = span.spanContext();
      return { trace_id: traceId, span_id: spanId };
    },
    stop() {
      stopClick();
      stopSubmit();
      stopKeydown();
      longTaskObserver?.disconnect();
      for (const interaction of activeInteractions) {
        finish(interaction);
      }
    },
  };
}

/**
 * Sends Faro records over the authenticated Gateway socket. Records wait in a bounded queue while
 * the socket reconnects, so errors and reconnect spans raised during a disconnect still arrive.
 */
class GatewayRelayTransport extends BaseTransport {
  readonly name = "openclaw:gateway-relay";
  readonly version = "1";
  readonly #queue: TransportItem[][] = [];
  #queuedItems = 0;
  #flushing = false;
  #disabled = false;

  constructor(
    private readonly gateway: ApplicationGateway,
    private readonly onTracingOff: () => void,
  ) {
    super();
  }

  #trimQueue(): void {
    while (this.#queuedItems > MAX_QUEUED_ITEMS && this.#queue.length > 1) {
      this.#queuedItems -= this.#queue.shift()?.length ?? 0;
    }
  }

  disable(): void {
    this.#disabled = true;
    this.#queue.length = 0;
    this.#queuedItems = 0;
  }

  send(items: TransportItem | TransportItem[]): void {
    if (this.#disabled) {
      return;
    }
    const batch = Array.isArray(items) ? items : [items];
    this.#queue.push(batch);
    this.#queuedItems += batch.length;
    this.#trimQueue();
    void this.flush();
  }

  async flush(): Promise<void> {
    const { snapshot } = this.gateway;
    const { client } = snapshot;
    if (
      this.#flushing ||
      this.#disabled ||
      !client ||
      !canCallGatewayMethod(snapshot, BROWSER_TELEMETRY_EXPORT_METHOD, "operator.write")
    ) {
      return;
    }
    this.#flushing = true;
    let combine = true;
    try {
      // The batch in flight leaves the queue, so overflow evicts only unsent batches.
      for (let batch = this.#queue.shift(); batch !== undefined; batch = this.#queue.shift()) {
        const batches = [batch];
        let count = batch.length;
        const type = batch[0]?.type;
        if (
          combine &&
          type !== TransportItemType.TRACE &&
          batch.every((item) => item.type === type)
        ) {
          const meta = JSON.stringify(batch[0]?.meta);
          for (
            let next = this.#queue[0];
            next &&
            count + next.length <= MAX_BATCHED_ITEMS &&
            next.every((item) => item.type === type && JSON.stringify(item.meta) === meta);
            next = this.#queue[0]
          ) {
            this.#queue.shift();
            batches.push(next);
            count += next.length;
          }
        }
        this.#queuedItems -= count;
        try {
          await client.request(BROWSER_TELEMETRY_EXPORT_METHOD, getTransportBody(batches.flat()));
        } catch (error) {
          if (!(error instanceof GatewayProtocolRequestError) || error.retryable) {
            // Disconnects and retryable refusals keep the records for the next connection.
            if (!this.#disabled) {
              this.#queue.unshift(...batches);
              this.#queuedItems += count;
              this.#trimQueue();
            }
            if (error instanceof GatewayPayloadLimitError && batches.length > 1) {
              combine = false;
              continue;
            }
            return;
          }
          if (asOptionalRecord(error.details)?.reason === BROWSER_TELEMETRY_OFF_REASON) {
            this.disable();
            this.onTracingOff();
            return;
          }
          // The relay refused this batch for good (for example, over its size limits).
        }
      }
    } finally {
      this.#flushing = false;
    }
  }

  override isBatched(): boolean {
    return true;
  }
}

export function startBrowserTelemetry(params: {
  gateway: ApplicationGateway;
  basePath: string;
  sampleRate: number;
  appVersion: string | null;
  /** Called once when the Gateway reports that Control UI tracing is off. */
  onTracingOff: () => void;
}): () => void {
  const transport = new GatewayRelayTransport(params.gateway, params.onTracingOff);
  const otel = () => faro.api.getOTEL();
  const tracer = () => otel()?.trace.getTracer("openclaw-control-ui");
  let interactions: ReturnType<typeof createInteractionTracker> | undefined;
  initializeFaro({
    app: {
      name: "openclaw-control-ui",
      ...(params.appVersion ? { version: params.appVersion } : {}),
    },
    transports: [transport],
    // Faro runs beforeSend when a batch flushes; sending each item at once binds errors to the
    // interaction open when they were raised. The relay transport queues for the socket itself.
    batching: { enabled: false },
    sessionTracking: { samplingRate: params.sampleRate },
    // Console output can contain message content; only errors, vitals, sessions and spans leave.
    instrumentations: [
      ...getWebInstrumentations({ captureConsole: false }),
      new TracingInstrumentation({ omitTraceContextForUnsampledSessions: true }),
    ],
    beforeSend: (item) => {
      if (item.meta.page?.url) {
        item.meta.page = { ...item.meta.page, url: withoutUrlSecrets(item.meta.page.url) };
      }
      const payload = asOptionalRecord(item.payload);
      if (item.type !== TransportItemType.TRACE && payload && !payload.trace) {
        const trace = interactions?.activeTraceContext();
        if (trace) {
          payload.trace = trace;
        }
      }
      return item;
    },
  });
  interactions = createInteractionTracker(params.basePath, tracer, otel);
  const replies = createChatReplyTracker(
    tracer,
    otel,
    () => interactions?.parent(),
    () => interactions?.reserve(),
  );
  const connection = createConnectionTracker(params.gateway, tracer);
  setGatewayRequestTracer({
    request: (method) => {
      const activeTracer = tracer();
      if (
        !interactions ||
        !activeTracer ||
        method === BROWSER_TELEMETRY_EXPORT_METHOD ||
        method === CONTROL_UI_INTERACTIONS_METHOD
      ) {
        return undefined;
      }
      const send = method === "chat.send" ? replies.takeSend() : undefined;
      const interaction = send?.interaction ?? interactions.claim();
      const span = activeTracer.startSpan(
        `gateway.rpc ${method}`,
        {
          kind: SPAN_KIND_CLIENT,
          attributes: { "rpc.system": "openclaw-gateway", "rpc.method": method },
        },
        interaction.context ?? send?.context,
      );
      // Unsampled sessions send no trace context; the Gateway keeps its own sampling decision.
      if (!span.isRecording()) {
        span.end();
        interaction.release();
        return undefined;
      }
      const { traceId, spanId } = span.spanContext();
      return {
        traceparent: `00-${traceId}-${spanId}-01`,
        end: ({ ok, errorCode }) => {
          // The client cancels superseded requests and silence probes by design.
          if (errorCode === "CLIENT_ABORTED") {
            span.setAttribute("rpc.outcome", "aborted");
            if (send) {
              replies.observe(send.runId, "aborted");
            }
          } else if (!ok) {
            span.setStatus({ code: SPAN_STATUS_ERROR });
            if (errorCode) {
              span.setAttribute("rpc.error_code", errorCode);
            }
          }
          span.end();
          interaction.release();
        },
      };
    },
    chatReply: replies.observe,
    captureChatSend: replies.captureSend,
  });
  const stopObservingGateway = params.gateway.subscribe(() => {
    connection.observe();
    void transport.flush();
  });
  return () => {
    setGatewayRequestTracer(undefined);
    stopObservingGateway();
    replies.stop();
    transport.disable();
    interactions?.stop();
    interactions = undefined;
    faro.pause();
    faro.instrumentations.remove(...faro.instrumentations.instrumentations);
  };
}

/**
 * `ui.chat.reply` covers the wait the user sees after Send: from `chat.send` to the run's first
 * streamed output, or its end when nothing streams. It joins the trace of the Send interaction.
 * A send without one (an outbox resend after reconnect) parents its `chat.send` RPC instead, and
 * that RPC settles the wait as aborted when the client cancels the send.
 */
function createChatReplyTracker(
  getTracer: () => Tracer | undefined,
  otel: () => OTELApi | undefined,
  parent: () => Context | undefined,
  reserve: () => InteractionReservation | undefined,
) {
  const open = new Map<string, { span: Span; cap: ReturnType<typeof setTimeout> }>();
  const reservations = new Map<string, InteractionReservation>();
  // chat.send starts its RPC synchronously after reporting `sent`; this hands it the reply.
  let pendingSend: { runId: string; context?: Context; interaction?: InteractionClaim } | undefined;
  const contextOf = (span: Span) => {
    const api = otel();
    return api ? api.trace.setSpan(api.context.active(), span) : undefined;
  };
  const end = (runId: string, outcome: string) => {
    reservations.get(runId)?.release();
    reservations.delete(runId);
    if (pendingSend?.runId === runId) {
      pendingSend.interaction?.release();
      pendingSend = undefined;
    }
    const reply = open.get(runId);
    if (!reply) {
      return;
    }
    open.delete(runId);
    clearTimeout(reply.cap);
    reply.span.setAttribute("ui.chat.outcome", outcome);
    if (outcome === "error") {
      reply.span.setStatus({ code: SPAN_STATUS_ERROR });
    }
    reply.span.end();
  };
  return {
    captureSend: (runId: string): (() => void) | undefined => {
      if (reservations.has(runId)) {
        return undefined;
      }
      const reservation = reserve();
      if (!reservation) {
        return undefined;
      }
      reservations.set(runId, reservation);
      return () => {
        if (reservations.get(runId) === reservation) {
          reservations.delete(runId);
          reservation.release();
        }
      };
    },
    observe: (runId: string, stage: ChatReplyStage) => {
      if (stage === "accepted") {
        open.get(runId)?.span.addEvent("accepted");
        return;
      }
      if (stage !== "sent") {
        end(runId, stage === "delta" ? "first_output" : stage);
        return;
      }
      pendingSend?.interaction?.release();
      pendingSend = undefined;
      const reservation = reservations.get(runId);
      reservations.delete(runId);
      const tracer = getTracer();
      // A resend of the same run keeps the wait that started with the first send.
      const existing = open.get(runId);
      if (existing) {
        reservation?.release();
        pendingSend = { runId, context: contextOf(existing.span) };
        return;
      }
      if (!tracer) {
        reservation?.release();
        return;
      }
      const interaction = reservation?.consume();
      const span = tracer.startSpan("ui.chat.reply", {}, interaction?.context ?? parent());
      if (!span.isRecording()) {
        span.end();
        interaction?.release();
        return;
      }
      pendingSend = { runId, context: contextOf(span), interaction };
      open.set(runId, {
        span,
        cap: setTimeout(
          () => end(runId, "timeout"),
          resolveUiTimeoutMs("ui.telemetry.chat-reply", CHAT_REPLY_MAX_MS),
        ),
      });
    },
    takeSend() {
      const send = pendingSend;
      pendingSend = undefined;
      return send;
    },
    stop() {
      for (const reservation of reservations.values()) {
        reservation.release();
      }
      reservations.clear();
      pendingSend?.interaction?.release();
      pendingSend = undefined;
      for (const { cap } of open.values()) {
        clearTimeout(cap);
      }
      open.clear();
    },
  };
}

/** `ui.gateway.connect` covers each reconnect as the user feels it: from losing the Gateway to connected. */
function createConnectionTracker(gateway: ApplicationGateway, getTracer: () => Tracer | undefined) {
  let pending: { span: Span; retries: Set<number>; errorCode?: string } | undefined;
  return {
    observe() {
      const { phase, reconnectAt, lastErrorCode } = gateway.snapshot;
      if (phase === "connected") {
        if (pending) {
          pending.span.setAttributes({
            "ui.gateway.reconnect": true,
            "ui.gateway.retries": pending.retries.size,
            ...(pending.errorCode ? { "ui.gateway.error_code": pending.errorCode } : {}),
          });
          pending.span.end();
          pending = undefined;
        }
        return;
      }
      if (phase === "stopped") {
        return;
      }
      const tracer = getTracer();
      if (!pending && tracer) {
        // Telemetry starts once connected, so every observed connect is a reconnect.
        pending = {
          span: tracer.startSpan("ui.gateway.connect", { root: true }),
          retries: new Set(),
        };
      }
      if (!pending) {
        return;
      }
      if (reconnectAt !== undefined) {
        pending.retries.add(reconnectAt);
      }
      if (lastErrorCode) {
        pending.errorCode = lastErrorCode;
      }
    },
  };
}
