import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { parseDecision } from "../domain/verdict.js";
import { DocReviewError } from "../errors.js";
import { REVIEW_UI_PATH, type CreateAnnotationRequest, type DocReviewService } from "../service.js";
import { renderReviewPage } from "./page.js";

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(text);
}

function sendHtml(res: ServerResponse, html: string): void {
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(html);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.byteLength;
    if (size > MAX_BODY_BYTES) {
      throw new DocReviewError("invalid-input", "the request body is too large");
    }
    chunks.push(buffer);
  }
  if (size === 0) {
    return {};
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new DocReviewError("invalid-input", "the request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function str(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DocReviewError("invalid-input", field + " is required");
  }
  return value;
}

function annotationRequest(body: Record<string, unknown>): CreateAnnotationRequest {
  const request: CreateAnnotationRequest = {
    documentId: str(body, "documentId"),
    tool: str(body, "tool"),
    origin: "human",
    via: "ui",
  };
  if (typeof body.body === "string") {
    request.body = body.body;
  }
  if (typeof body.quote === "string") {
    request.quote = body.quote;
  }
  if (typeof body.part === "string") {
    request.part = body.part;
  }
  if (typeof body.color === "string") {
    request.color = body.color;
  }
  if (typeof body.severity === "string") {
    request.severity = body.severity;
  }
  if (typeof body.author === "string") {
    request.author = body.author;
  }
  if (typeof body.page === "number") {
    request.page = body.page;
  }
  if (typeof body.start === "number") {
    request.start = body.start;
  }
  if (typeof body.end === "number") {
    request.end = body.end;
  }
  const range = body.range;
  if (typeof range === "object" && range !== null && !Array.isArray(range)) {
    const record = range as Record<string, unknown>;
    if (typeof record.start === "number" && typeof record.end === "number") {
      request.range = { start: record.start, end: record.end };
    }
  }
  const rect = body.rect;
  if (typeof rect === "object" && rect !== null && !Array.isArray(rect)) {
    const record = rect as Record<string, unknown>;
    request.rect = {
      x: Number(record.x),
      y: Number(record.y),
      width: Number(record.width),
      height: Number(record.height),
    };
  }
  const proposal = body.proposal;
  if (typeof proposal === "object" && proposal !== null && !Array.isArray(proposal)) {
    const record = proposal as Record<string, unknown>;
    if (typeof record.replacement === "string") {
      request.proposal = {
        replacement: record.replacement,
        ...(typeof record.note === "string" ? { note: record.note } : {}),
      };
    }
  }
  return request;
}

export type ReviewHttpOptions = {
  basePath?: string;
  editorPath?: string;
  service: () => DocReviewService;
};

/**
 * Standalone OpenReview HTTP surface: the page plus the JSON endpoints it uses.
 * Registered with auth "gateway" so the route inherits the gateway token check.
 */
export function createReviewHttpHandler(options: ReviewHttpOptions) {
  const basePath = options.basePath ?? REVIEW_UI_PATH;
  const service = options.service;
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = req.method ?? "GET";
    try {
      if (path === basePath || path === basePath + "/") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "method not allowed" });
          return;
        }
        // ?review= is an alias for the canonical ?documentId= deep link; both name
        // the document a review is addressed by.
        const requestedId =
          url.searchParams.get("documentId") || url.searchParams.get("review") || "";
        sendHtml(
          res,
          renderReviewPage({
            basePath,
            editorScript: await readFile(
              options.editorPath ?? new URL("./editor.js", import.meta.url),
              "utf8",
            ),
            ...(requestedId ? { initialDocumentId: requestedId } : {}),
          }),
        );
        return;
      }
      if (!path.startsWith(basePath + "/")) {
        sendJson(res, 404, { error: "not found" });
        return;
      }
      const route = path.slice(basePath.length);
      if (route === "/api/documents" && method === "GET") {
        // The list carries the one status the page shows per row: how many
        // remarks are still open. Counts come from the status owner.
        const documents = await service().listDocuments();
        const withStatus = await Promise.all(
          documents.map(async (document) => {
            const status = await service().status(document.id);
            return {
              id: document.id,
              name: document.name,
              format: document.format,
              createdAt: document.createdAt,
              revisionId: document.revisionId,
              annotations: status.annotations,
              openAnnotations: status.openAnnotations,
              verdicts: status.verdicts,
            };
          }),
        );
        sendJson(res, 200, { documents: withStatus });
        return;
      }
      if (route === "/api/ingest" && method === "POST") {
        // The page opens a review for a file inside the configured roots; the
        // same resolveWithinRoots check as chat ingress refuses everything else
        // with a named error.
        const body = await readJsonBody(req);
        const { document, revision } = await service().ingestFromPath({ path: str(body, "path") });
        sendJson(res, 200, {
          documentId: document.id,
          name: document.name,
          revisionId: revision.id,
        });
        return;
      }
      if (route === "/api/review" && method === "GET") {
        const documentId = url.searchParams.get("documentId") ?? "";
        const snapshot = await service().snapshot(documentId);
        const { text, pages, previewError, currentRevision, origin } =
          await service().readDocument(documentId);
        if (snapshot.revisionId !== currentRevision.id) {
          sendJson(res, 409, { error: "Revision changed. Reload the review." });
          return;
        }
        sendJson(res, 200, { ...snapshot, text, pages, previewError, currentRevision, origin });
        return;
      }
      if (route === "/api/page" && method === "GET") {
        const width = url.searchParams.get("width");
        sendJson(
          res,
          200,
          await service().renderPage({
            documentId: url.searchParams.get("documentId") ?? "",
            page: Number(url.searchParams.get("page")),
            ...(width === null ? {} : { width: Number(width) }),
          }),
        );
        return;
      }
      if (route === "/api/annotations" && method === "POST") {
        const body = await readJsonBody(req);
        sendJson(res, 200, await service().createAnnotation(annotationRequest(body)));
        return;
      }
      if (route === "/api/triage" && method === "POST") {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          await service().triage({
            annotationId: str(body, "annotationId"),
            state: str(body, "state") as "pending" | "accepted" | "rejected" | "edited",
            origin: "human",
            ...(typeof body.body === "string" ? { body: body.body } : {}),
            ...(typeof body.baseBody === "string" ? { baseBody: body.baseBody } : {}),
            ...(typeof body.note === "string" ? { note: body.note } : {}),
          }),
        );
        return;
      }
      if (route === "/api/writeback" && method === "POST") {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          await service().prepareRevision({ documentId: str(body, "documentId") }),
        );
        return;
      }
      if (route === "/api/verdict" && method === "POST") {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          await service().recordVerdict({
            documentId: str(body, "documentId"),
            decision: parseDecision(body.decision),
            ...(body.acknowledgedOpenAnnotations === true
              ? { acknowledgedOpenAnnotations: true }
              : {}),
            ...(typeof body.note === "string" ? { note: body.note } : {}),
            ...(typeof body.feedback === "string" ? { feedback: body.feedback } : {}),
          }),
        );
        return;
      }
      if (route === "/api/export" && method === "GET") {
        const documentId = url.searchParams.get("documentId") ?? "";
        const format = url.searchParams.get("format") ?? "markdown";
        if (format !== "markdown" && format !== "json") {
          throw new DocReviewError("invalid-input", "format must be one of markdown, json");
        }
        sendJson(res, 200, await service().exportReview({ documentId, format }));
        return;
      }
      sendJson(res, 404, { error: "not found" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "OpenReview request failed";
      sendJson(res, error instanceof DocReviewError && error.code === "not-found" ? 404 : 400, {
        error: message,
      });
    }
  };
}
