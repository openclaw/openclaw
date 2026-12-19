import { ErrorCodes, errorShape } from "openclaw/plugin-sdk/gateway-runtime";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { AnnotationOrigin, ResolutionState, TriageState } from "./domain/model.js";
import {
  parseSpeechMode,
  type SpeechGranularity,
  type SpeechMarkRef,
  type SpeechSegment,
} from "./domain/speech.js";
import type { VerdictDecision } from "./domain/verdict.js";
import { DocReviewError, docReviewErrorMessage } from "./errors.js";
import { asRecord } from "./json.js";
import { ingestOrigin } from "./origin.js";
import type { CreateAnnotationRequest, DocReviewService } from "./service.js";
import type { IngestOrigin } from "./store.js";

type GatewayClient = Parameters<
  Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1]
>[0]["client"];
type Method = (params: Record<string, unknown>, client: GatewayClient) => Promise<unknown>;

function gatewayOrigin(params: Record<string, unknown>, client: GatewayClient): IngestOrigin {
  const internal = client?.internal;
  // Only the in-process Workboard bridge may supply card context. Wire parameters
  // are not evidence of the session that sent the request.
  if (internal?.pluginRuntimeOwnerId === "workboard") {
    const origin = asRecord(params.origin) ?? {};
    return ingestOrigin(
      {
        agentId: optionalStringParam(origin, "agentId"),
        sessionKey: optionalStringParam(origin, "sessionKey"),
      },
      optionalStringParam(origin, "cardId"),
    );
  }
  return ingestOrigin(internal?.agentToolCaller ?? internal?.agentRuntimeIdentity);
}

function paramsOf(params: unknown): Record<string, unknown> {
  return asRecord(params) ?? {};
}

function stringParam(params: Record<string, unknown>, field: string): string {
  const value = params[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${field} is required`);
  }
  return value;
}

function optionalStringParam(params: Record<string, unknown>, field: string): string | undefined {
  const value = params[field];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/**
 * Canonical base64 in, bytes out. A value that does not decode back to the exact
 * string it came from is refused by name, so a mangled upload cannot silently ingest
 * different bytes than the caller sent.
 */
function bytesParam(params: Record<string, unknown>, field: string): Uint8Array {
  const value = stringParam(params, field);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(value) || value.length % 4 !== 0) {
    throw new Error(`${field} must be canonical base64`);
  }
  const bytes = Buffer.from(value, "base64");
  if (bytes.toString("base64") !== value) {
    throw new Error(`${field} must be canonical base64`);
  }
  if (bytes.byteLength === 0) {
    throw new Error(`${field} must carry bytes`);
  }
  return new Uint8Array(bytes);
}

/**
 * Gateway methods for the Control UI. Read methods need `operator.read`, everything that
 * writes needs `operator.write`, so a read-only connection cannot triage or decide.
 */
export function registerDocReviewMethods(
  api: OpenClawPluginApi,
  service: () => DocReviewService,
): void {
  const register = (
    scope: "operator.read" | "operator.write",
    method: string,
    run: Method,
  ): void => {
    api.registerGatewayMethod(
      method,
      async ({ params, respond, client }) => {
        try {
          respond(true, await run(paramsOf(params), client));
        } catch (error) {
          // The review error code travels to trusted consumers (the Workboard
          // attachment sync), which must tell "not reviewable" from "failed".
          const opts =
            error instanceof DocReviewError
              ? { details: { docReviewCode: error.code } }
              : undefined;
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.INVALID_REQUEST, docReviewErrorMessage(error), opts),
          );
        }
      },
      { scope },
    );
  };

  const read = (method: string, run: Method) => register("operator.read", method, run);
  const write = (method: string, run: Method) => register("operator.write", method, run);

  read("docreview.documents.list", async () => ({ documents: await service().listDocuments() }));
  read("docreview.status", async (params) => service().status(stringParam(params, "documentId")));
  read("docreview.document.read", async (params) =>
    service().readDocument(stringParam(params, "documentId")),
  );
  read("docreview.document.page", async (params) =>
    service().renderPage({
      documentId: stringParam(params, "documentId"),
      page: Number(params.page),
      ...(params.width === undefined ? {} : { width: Number(params.width) }),
    }),
  );
  read("docreview.annotations.list", async (params) => {
    const documentId = stringParam(params, "documentId");
    return { documentId, annotations: await service().listAnnotations(documentId) };
  });
  read("docreview.review.snapshot", async (params) =>
    service().snapshot(stringParam(params, "documentId")),
  );
  read("docreview.preannotation.status", async (params) =>
    service().preAnnotationStatus(stringParam(params, "documentId")),
  );
  read("docreview.speech.mode.get", async (params) => {
    const documentId = stringParam(params, "documentId");
    return { documentId, mode: await service().speechMode(documentId) };
  });

  write("docreview.document.ingest", async (params, client) => {
    const origin = gatewayOrigin(params, client);
    const path = stringParam(params, "path");
    const reference = optionalStringParam(params, "reference");
    const idempotencyKey = optionalStringParam(params, "idempotencyKey");
    if (idempotencyKey) {
      // An explicit key opts the caller into the content-addressed ingest: the same key
      // re-enters the same document instead of creating a second one.
      return service().ingestFromPathIdempotent({
        origin,
        path,
        ...(reference ? { reference } : {}),
        idempotencyKey,
      });
    }
    return service().ingestFromPath({
      origin,
      path,
      ...(typeof params.kind === "string" ? { kind: params.kind as "path" } : {}),
      ...(reference ? { reference } : {}),
    });
  });
  write("docreview.document.ingestBytes", async (params, client) => {
    const origin = gatewayOrigin(params, client);
    const name = stringParam(params, "name");
    const bytes = bytesParam(params, "contentBase64");
    const declaredMime = optionalStringParam(params, "declaredMime");
    const reference = optionalStringParam(params, "reference");
    const idempotencyKey = optionalStringParam(params, "idempotencyKey");
    return service().ingestBytesIdempotent({
      origin,
      name,
      bytes,
      ...(declaredMime ? { declaredMime } : {}),
      ...(reference ? { reference } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });
  });
  write("docreview.ingest.card", async (params, client) => {
    const origin = gatewayOrigin(params, client);
    if (!origin.cardId) {
      throw new Error("A Workboard review request is required");
    }
    await service().linkIngestCard(stringParam(params, "documentId"), origin);
    return { linked: true };
  });
  write("docreview.annotations.create", async (params) =>
    service().createAnnotation(params as unknown as CreateAnnotationRequest),
  );
  write("docreview.annotations.triage", async (params) =>
    service().triage({
      annotationId: stringParam(params, "annotationId"),
      state: stringParam(params, "state") as TriageState,
      origin: (params.origin === "agent" ? "agent" : "human") as AnnotationOrigin,
      ...(typeof params.note === "string" ? { note: params.note } : {}),
      ...(typeof params.body === "string" ? { body: params.body } : {}),
      ...(typeof params.baseBody === "string" ? { baseBody: params.baseBody } : {}),
      ...(typeof params.by === "string" ? { by: params.by } : {}),
    }),
  );
  write("docreview.annotations.dictate", async (params) => {
    const via = params.via;
    if (via !== "dictation" && via !== "session-audio") {
      throw new Error("via must be one of dictation, session-audio");
    }
    const range = asRecord(params.range);
    return service().dictate({
      documentId: stringParam(params, "documentId"),
      segmentId: stringParam(params, "segmentId"),
      text: stringParam(params, "text"),
      via,
      ...(typeof params.annotationId === "string" ? { annotationId: params.annotationId } : {}),
      ...(params.general === true ? { general: true } : {}),
      ...(typeof params.quote === "string" ? { quote: params.quote } : {}),
      ...(typeof range?.start === "number" && typeof range.end === "number"
        ? { range: { start: range.start, end: range.end } }
        : {}),
      ...(typeof params.part === "string" ? { part: params.part } : {}),
      ...(typeof params.start === "number" ? { start: params.start } : {}),
      ...(typeof params.end === "number" ? { end: params.end } : {}),
      ...(typeof params.capturedAt === "string" ? { capturedAt: params.capturedAt } : {}),
    });
  });
  write("docreview.annotations.reply", async (params) =>
    service().reply({
      annotationId: stringParam(params, "annotationId"),
      body: stringParam(params, "body"),
      origin: (params.origin === "agent" ? "agent" : "human") as AnnotationOrigin,
      ...(typeof params.author === "string" ? { author: params.author } : {}),
    }),
  );
  write("docreview.annotations.resolve", async (params) =>
    service().resolve({
      annotationId: stringParam(params, "annotationId"),
      resolution: (params.resolution === "done" ? "done" : "open") as ResolutionState,
      origin: (params.origin === "agent" ? "agent" : "human") as AnnotationOrigin,
      ...(typeof params.note === "string" ? { note: params.note } : {}),
      ...(typeof params.by === "string" ? { by: params.by } : {}),
    }),
  );
  write("docreview.verdict.record", async (params) =>
    service().recordVerdict({
      documentId: stringParam(params, "documentId"),
      decision: stringParam(params, "decision") as VerdictDecision,
      ...(typeof params.decidedBy === "string" ? { decidedBy: params.decidedBy } : {}),
      ...(params.acknowledgedOpenAnnotations === true ? { acknowledgedOpenAnnotations: true } : {}),
      ...(typeof params.note === "string" ? { note: params.note } : {}),
      ...(typeof params.feedback === "string" ? { feedback: params.feedback } : {}),
    }),
  );
  write("docreview.revision.prepare", async (params) =>
    service().prepareRevision({
      documentId: stringParam(params, "documentId"),
      ...(typeof params.author === "string" ? { author: params.author } : {}),
      ...(typeof params.note === "string" ? { note: params.note } : {}),
    }),
  );
  write("docreview.speech.record", async (params) =>
    service().recordSpeech({
      documentId: stringParam(params, "documentId"),
      segments: Array.isArray(params.segments) ? (params.segments as SpeechSegment[]) : [],
      ...(Array.isArray(params.marks) ? { marks: params.marks as SpeechMarkRef[] } : {}),
      ...(typeof params.granularity === "string"
        ? { granularity: params.granularity as SpeechGranularity }
        : {}),
      ...(typeof params.retentionDays === "number" ? { retentionDays: params.retentionDays } : {}),
      ...(typeof params.audioPath === "string" ? { audioPath: params.audioPath } : {}),
    }),
  );
  write("docreview.ingest.link", async (params, client) => {
    const origin = gatewayOrigin(params, client);
    const path = stringParam(params, "path");
    return service().ingestFromChat({
      origin,
      path,
      ...(typeof params.reference === "string" ? { reference: params.reference } : {}),
    });
  });
  write("docreview.speech.mode.set", async (params) => {
    const mode = parseSpeechMode(params.mode);
    if (!mode) {
      throw new Error("mode must be one of off, dictation, session");
    }
    return service().setSpeechMode({ documentId: stringParam(params, "documentId"), mode });
  });
  write("docreview.speech.prune", async (params) =>
    service().enforceSpeechRetention(stringParam(params, "documentId")),
  );
  write("docreview.writeback.copy", async (params) =>
    service().prepareRevision({
      documentId: stringParam(params, "documentId"),
      ...(typeof params.author === "string" ? { author: params.author } : {}),
      ...(typeof params.note === "string" ? { note: params.note } : {}),
    }),
  );
  write("docreview.preannotation.run", async (params) =>
    service().requestPreAnnotation(stringParam(params, "documentId")),
  );
  write("docreview.export", async (params) =>
    service().exportReview({
      documentId: stringParam(params, "documentId"),
      format: params.format === "json" ? "json" : "markdown",
    }),
  );
  write("docreview.feedback.preview", async (params) =>
    service().feedback({
      documentId: stringParam(params, "documentId"),
      ...(typeof params.note === "string" ? { note: params.note } : {}),
    }),
  );
  write("docreview.delivery.plan", async (params) => {
    const recipients = Array.isArray(params.recipients) ? params.recipients : [];
    const supportedChannels = Array.isArray(params.supportedChannels)
      ? params.supportedChannels.filter((channel): channel is string => typeof channel === "string")
      : [];
    return service().deliveryPlan({
      documentId: stringParam(params, "documentId"),
      recipients: recipients.filter(
        (entry): entry is { channel: string; address: string } =>
          asRecord(entry) !== undefined &&
          typeof (entry as { channel?: unknown }).channel === "string" &&
          typeof (entry as { address?: unknown }).address === "string",
      ),
      supportedChannels,
      ...(typeof params.note === "string" ? { note: params.note } : {}),
    });
  });
}
