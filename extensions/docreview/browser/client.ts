import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import type { ReviewSnapshot } from "../src/domain/review.js";
import type { SpeechMode } from "../src/domain/speech.js";
import type { CreateAnnotationRequest, DocReviewService, ReviewStatus } from "../src/service.js";

type Result<K extends keyof DocReviewService> = Awaited<ReturnType<DocReviewService[K]>>;
type Input<K extends keyof DocReviewService> = Parameters<DocReviewService[K]>[0];
const STATUS_CONCURRENCY = 4;

/** The editor consumes the same list, review and ingest shapes on both transports. */
export function createReviewClient(host: ControlUiHost, signal: AbortSignal) {
  function write<T>(method: string, params: Record<string, unknown>) {
    signal.throwIfAborted();
    if (!host.connection.canWrite) {
      throw new Error("OpenReview is read-only.");
    }
    return host.request<T>(method, params);
  }

  return {
    async list() {
      const { documents } = await host.request<{ documents: Result<"listDocuments"> }>(
        "docreview.documents.list",
        {},
      );
      signal.throwIfAborted();
      const rows = [];
      for (let i = 0; i < documents.length; i += STATUS_CONCURRENCY) {
        const batch = documents.slice(i, i + STATUS_CONCURRENCY);
        const statuses = await Promise.all(
          batch.map(({ id }) => host.request<ReviewStatus>("docreview.status", { documentId: id })),
        );
        signal.throwIfAborted();
        for (const [index, document] of batch.entries()) {
          const { annotations, openAnnotations, verdicts } = statuses[index]!;
          rows.push({ ...document, annotations, openAnnotations, verdicts });
        }
      }
      return rows;
    },
    async review(documentId: string) {
      const params = { documentId };
      const [snapshot, read, speech] = await Promise.all([
        host.request<ReviewSnapshot>("docreview.review.snapshot", params),
        host.request<{ text?: string }>("docreview.document.read", params),
        host.request<{ mode: SpeechMode }>("docreview.speech.mode.get", params),
      ]);
      signal.throwIfAborted();
      return { ...snapshot, text: read.text, speechMode: speech.mode };
    },
    async ingest(path: string) {
      const { document, revision } = await write<Result<"ingestFromPath">>(
        "docreview.document.ingest",
        { path },
      );
      signal.throwIfAborted();
      return { documentId: document.id, name: document.name, revisionId: revision.id };
    },
    annotate: (input: CreateAnnotationRequest) =>
      write("docreview.annotations.create", { ...input, origin: "human", via: "ui" }),
    triage: (input: Input<"triage">) =>
      write("docreview.annotations.triage", { ...input, origin: "human" }),
    setSpeechMode: (input: Input<"setSpeechMode">) => write("docreview.speech.mode.set", input),
    writeBack: (input: Input<"prepareRevision">) =>
      write<Result<"prepareRevision">>("docreview.writeback.copy", input),
    verdict: (input: Input<"recordVerdict">) => write("docreview.verdict.record", input),
    export: (input: Input<"exportReview">) =>
      write<Result<"exportReview">>("docreview.export", input),
  };
}
