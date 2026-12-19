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
import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { setGatewayRequestTracer } from "../api/gateway-request-trace.ts";
import { routeIdFromPath } from "../app-route-paths.ts";
import { listen } from "../lib/reactive/listener.ts";
import {
  BROWSER_TELEMETRY_EXPORT_METHOD,
  BROWSER_TELEMETRY_OFF_REASON,
} from "./browser-telemetry.ts";
import type { ApplicationGateway } from "./gateway.ts";

type Tracer = ReturnType<OTELApi["trace"]["getTracer"]>;
type Span = ReturnType<Tracer["startSpan"]>;
type Context = ReturnType<OTELApi["context"]["active"]>;

// Same numeric values as @opentelemetry/api's SpanKind.CLIENT and SpanStatusCode.ERROR.
const SPAN_KIND_CLIENT = 2;
const SPAN_STATUS_ERROR = 2;
/** A click owns requests that start within this window of it or of its previous request. */
const INTERACTION_IDLE_MS = 250;
const INTERACTION_MAX_MS = 10_000;
const MAX_QUEUED_BATCHES = 20;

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
  lastEnd: number;
  accepting: boolean;
  idle?: ReturnType<typeof setTimeout>;
  cap?: ReturnType<typeof setTimeout>;
};

/**
 * Parents Gateway requests on the click, Enter or submit that started them. The interaction span
 * exists only once a request starts inside its window, so typing and idle clicks export nothing.
 * Accepted edge case: a request started by a push event inside the window joins that click.
 */
function createInteractionTracker(
  basePath: string,
  getTracer: () => Tracer | undefined,
  otel: () => OTELApi | undefined,
) {
  let current: Interaction | undefined;
  const finish = (interaction: Interaction, endTime = interaction.lastEnd) => {
    const { span } = interaction;
    interaction.accepting = false;
    interaction.span = undefined;
    clearTimeout(interaction.idle);
    clearTimeout(interaction.cap);
    if (current === interaction) {
      current = undefined;
    }
    span?.end(endTime);
  };
  const settleLater = (interaction: Interaction) => {
    clearTimeout(interaction.idle);
    interaction.idle = setTimeout(() => {
      if (interaction.open === 0) {
        finish(interaction);
      } else {
        interaction.accepting = false;
      }
    }, INTERACTION_IDLE_MS);
  };
  const begin = (event: Event) => {
    if (current) {
      current.accepting = false;
      if (current.open === 0) {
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
      lastEnd: now,
      accepting: true,
    };
    current = interaction;
    // A request still open at the cap keeps its own span; the click ends at the cutoff.
    interaction.cap = setTimeout(() => finish(interaction, Date.now()), INTERACTION_MAX_MS);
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
  return {
    /** Claims the open interaction for one request and returns the parent context to use. */
    claim(): { context?: Context; release: () => void } {
      const interaction = current;
      const tracer = getTracer();
      const api = otel();
      if (!interaction?.accepting || !tracer || !api) {
        return { release: () => {} };
      }
      if (!interaction.span) {
        interaction.span = tracer.startSpan(interaction.name, {
          startTime: interaction.startTime,
          attributes: interaction.attributes,
        });
        interaction.context = api.trace.setSpan(api.context.active(), interaction.span);
      }
      interaction.open += 1;
      // Admission closes one idle window after the last claim, even while this request is slow.
      settleLater(interaction);
      let released = false;
      return {
        context: interaction.context,
        release: () => {
          if (released) {
            return;
          }
          released = true;
          interaction.open -= 1;
          interaction.lastEnd = Date.now();
          if (interaction.open > 0 || !interaction.span) {
            return;
          }
          if (interaction.accepting) {
            settleLater(interaction);
          } else {
            finish(interaction);
          }
        },
      };
    },
    /** Trace context for errors raised while an interaction is open. */
    activeTraceContext(): { trace_id: string; span_id: string } | undefined {
      const span = current?.span;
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
      if (current) {
        finish(current);
      }
    },
  };
}

/**
 * Sends Faro batches over the authenticated Gateway socket. Batches wait in a small queue while
 * the socket reconnects, so errors raised during a disconnect still arrive.
 */
class GatewayRelayTransport extends BaseTransport {
  readonly name = "openclaw:gateway-relay";
  readonly version = "1";
  readonly #queue: unknown[] = [];
  #flushing = false;
  #disabled = false;

  constructor(
    private readonly gateway: ApplicationGateway,
    private readonly onTracingOff: () => void,
  ) {
    super();
  }

  disable(): void {
    this.#disabled = true;
    this.#queue.length = 0;
  }

  send(items: TransportItem | TransportItem[]): void {
    if (this.#disabled) {
      return;
    }
    this.#queue.push(getTransportBody(Array.isArray(items) ? items : [items]));
    if (this.#queue.length > MAX_QUEUED_BATCHES) {
      this.#queue.shift();
    }
    void this.flush();
  }

  async flush(): Promise<void> {
    const { client, phase } = this.gateway.snapshot;
    if (this.#flushing || this.#disabled || phase !== "connected" || !client) {
      return;
    }
    this.#flushing = true;
    try {
      // The batch in flight leaves the queue, so overflow evicts only unsent batches.
      for (let batch = this.#queue.shift(); batch !== undefined; batch = this.#queue.shift()) {
        try {
          await client.request(BROWSER_TELEMETRY_EXPORT_METHOD, batch);
        } catch (error) {
          if (!(error instanceof GatewayProtocolRequestError) || error.retryable) {
            // Disconnects and retryable refusals keep the batch for the next connection.
            if (!this.#disabled) {
              this.#queue.unshift(batch);
            }
            return;
          }
          if (
            (error.details as { reason?: unknown } | undefined)?.reason ===
            BROWSER_TELEMETRY_OFF_REASON
          ) {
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
      const payload = item.payload as { trace?: unknown };
      if (item.type !== TransportItemType.TRACE && !payload.trace) {
        const trace = interactions?.activeTraceContext();
        if (trace) {
          payload.trace = trace;
        }
      }
      return item;
    },
  });
  interactions = createInteractionTracker(params.basePath, tracer, otel);
  setGatewayRequestTracer((method) => {
    const activeTracer = tracer();
    if (!interactions || !activeTracer || method === BROWSER_TELEMETRY_EXPORT_METHOD) {
      return undefined;
    }
    const interaction = interactions.claim();
    const span = activeTracer.startSpan(
      `gateway.rpc ${method}`,
      {
        kind: SPAN_KIND_CLIENT,
        attributes: { "rpc.system": "openclaw-gateway", "rpc.method": method },
      },
      interaction.context,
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
        if (!ok) {
          span.setStatus({ code: SPAN_STATUS_ERROR });
          if (errorCode) {
            span.setAttribute("rpc.error_code", errorCode);
          }
        }
        span.end();
        interaction.release();
      },
    };
  });
  const stopFlushOnReconnect = params.gateway.subscribe(() => void transport.flush());
  return () => {
    setGatewayRequestTracer(undefined);
    stopFlushOnReconnect();
    transport.disable();
    interactions?.stop();
    interactions = undefined;
    faro.pause();
    faro.instrumentations.remove(...faro.instrumentations.instrumentations);
  };
}
