import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { cpus, loadavg, tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import {
  closeBoardDatabases,
  createTestBoardStore,
  readBoardHtml,
} from "../boards/board-store.test-support.js";
import { handleBoardHttpRequest } from "./board-http.js";
import { createBoardViewTicket } from "./board-view-ticket.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

type RawResponse = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  elapsedMs: number;
};

const stateDir = mkdtempSync(path.join(tmpdir(), "openclaw-board-http-proof-"));
const sessionKey = "agent:main:main";
const widgetName = "proof-widget";
const targetBytes = 1024 * 1024;
// SAFETY: The loopback proof only consumes the test-initialized context resolver.
const gatewayContext = {} as GatewayRequestContext;
const resolveGatewayContext = () => gatewayContext;
gatewayContext.resolveGatewayContext = resolveGatewayContext;
const authority = { gatewayContext, resolveGatewayContext };
const store = createTestBoardStore({ stateDir });
let widgetDocumentReads = 0;
const routeStore = new Proxy(store, {
  get(target, property) {
    if (property === "useWidgetDocument") {
      return (...args: Parameters<typeof target.useWidgetDocument>) => {
        widgetDocumentReads += 1;
        return target.useWidgetDocument(...args);
      };
    }
    const value = Reflect.get(target, property, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});
let server: Server | undefined;

function makeHtml(size: number): string {
  let html = "<!doctype html><main>";
  for (let index = 0; html.length < size - 128; index += 1) {
    html += `<section class="widget-panel" data-index="${index}"><h2>Panel ${index % 32}</h2><p>Current dashboard widget content is ready.</p></section>`;
  }
  return html.padEnd(size, " ").slice(0, size);
}

function requestRaw(
  baseUrl: string,
  ticket: string,
  options: { method?: "GET" | "HEAD"; encoding?: string; ifNoneMatch?: string } = {},
): Promise<RawResponse> {
  const url = new URL(
    `/__openclaw__/board/${encodeURIComponent(sessionKey)}/${widgetName}/index.html?bt=${encodeURIComponent(ticket)}`,
    baseUrl,
  );
  const headers: Record<string, string> = {};
  if (options.encoding) {
    headers["Accept-Encoding"] = options.encoding;
  }
  if (options.ifNoneMatch) {
    headers["If-None-Match"] = options.ifNoneMatch;
  }
  const startedAt = process.hrtime.bigint();
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: options.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer | string) =>
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
      );
      res.on("error", reject);
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks),
          elapsedMs: Number(process.hrtime.bigint() - startedAt) / 1_000_000,
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

async function makeTicket(html: string) {
  await store.putWidget({ sessionKey, name: widgetName, content: { kind: "html", html } });
  const document = await readBoardHtml(store, { sessionKey }, widgetName);
  assert.ok(document, "the real BoardStore must return the saved widget document");
  return createBoardViewTicket({
    sessionKey,
    name: widgetName,
    revision: document.revision,
    viewGeneration: document.viewGeneration,
    authority,
  }).ticket;
}

function percentile(samples: number[], fraction: number): number {
  const sorted = [...samples].toSorted((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)] ?? 0;
}

function summarize(samples: RawResponse[]) {
  const elapsed = samples.map((sample) => sample.elapsedMs);
  const bytes = samples.map((sample) => sample.body.length);
  return {
    count: samples.length,
    bodyBytes: { samples: bytes, median: percentile(bytes, 0.5), p95: percentile(bytes, 0.95) },
    elapsedMs: {
      samples: elapsed.map((value) => Number(value.toFixed(3))),
      median: Number(percentile(elapsed, 0.5).toFixed(3)),
      p95: Number(percentile(elapsed, 0.95).toFixed(3)),
      spread: Number((Math.max(...elapsed) - Math.min(...elapsed)).toFixed(3)),
    },
  };
}

try {
  const html = makeHtml(targetBytes);
  assert.equal(Buffer.byteLength(html, "utf8"), targetBytes);
  const ticket = await makeTicket(html);
  server = createServer((req, res) => {
    void handleBoardHttpRequest(req, res, {
      store: routeStore,
      resolveGatewayContext: () => gatewayContext,
    }).then(
      (handled) => {
        if (!handled) {
          res.statusCode = 404;
          res.end("unhandled");
        }
      },
      (error: unknown) =>
        res.destroy(error instanceof Error ? error : new Error("proof request failed")),
    );
  });
  const baseUrl = await listenLoopback(server);

  const coldIdentity = await requestRaw(baseUrl, ticket, { encoding: "identity" });
  const coldGzip = await requestRaw(baseUrl, ticket, { encoding: "gzip" });
  assert.equal(coldIdentity.status, 200);
  assert.equal(coldGzip.status, 200);
  assert.equal(coldIdentity.body.length, targetBytes);
  if (coldGzip.headers["content-encoding"] === "gzip") {
    assert.deepEqual(gunzipSync(coldGzip.body), Buffer.from(html));
  }

  await requestRaw(baseUrl, ticket, { encoding: "identity" });
  await requestRaw(baseUrl, ticket, { encoding: "gzip" });
  const warmSamples: Record<"identity" | "gzip", RawResponse[]> = { identity: [], gzip: [] };
  for (let index = 0; index < 10; index += 1) {
    const encoding = index % 2 === 0 ? "identity" : "gzip";
    const response = await requestRaw(baseUrl, ticket, { encoding });
    assert.equal(response.status, 200);
    warmSamples[encoding].push(response);
  }

  const etag = typeof coldGzip.headers.etag === "string" ? coldGzip.headers.etag : undefined;
  const conditional = await requestRaw(baseUrl, ticket, {
    encoding: "gzip",
    ...(etag ? { ifNoneMatch: etag } : {}),
  });
  const head = await requestRaw(baseUrl, ticket, { method: "HEAD", encoding: "gzip" });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);

  const staleTicketStatus = await (async () => {
    const freshTicket = await makeTicket(`${html.slice(0, -1)}x`);
    assert.equal((await requestRaw(baseUrl, freshTicket, { encoding: "gzip" })).status, 200);
    return (
      await requestRaw(baseUrl, ticket, {
        encoding: "gzip",
        ifNoneMatch: etag ?? '"baseline-no-validator"',
      })
    ).status;
  })();

  const requireCompression = process.env.EXPECT_BOARD_COMPRESSION === "1";
  if (requireCompression) {
    assert.equal(coldGzip.headers["content-encoding"], "gzip");
    assert.ok(coldGzip.body.length <= coldIdentity.body.length * 0.25);
    assert.ok(typeof etag === "string", "compressed HTML must have an ETag");
    assert.equal(conditional.status, 304);
    assert.equal(conditional.body.length, 0);
    assert.equal(
      staleTicketStatus,
      401,
      "ticket authorization must precede conditional revalidation",
    );
    assert.equal(head.headers["content-encoding"], "gzip");
    assert.equal(head.headers["content-length"], coldGzip.headers["content-length"]);
    assert.ok(String(head.headers.vary).toLowerCase().includes("accept-encoding"));
  } else {
    assert.equal(coldGzip.headers["content-encoding"], undefined);
    assert.equal(etag, undefined);
    assert.equal(conditional.status, 200);
    assert.equal(staleTicketStatus, 401);
  }

  console.log(
    JSON.stringify(
      {
        proof:
          "real handleBoardHttpRequest loopback HTTP path backed by SQLite BoardStore and signed view ticket",
        workload: {
          documentBytes: targetBytes,
          cold: { identity: summarize([coldIdentity]), gzipRequest: summarize([coldGzip]) },
          warm: {
            identity: summarize(warmSamples.identity),
            gzipRequest: summarize(warmSamples.gzip),
          },
          widgetDocumentReads,
        },
        representation: {
          gzipContentEncoding: coldGzip.headers["content-encoding"] ?? "identity",
          gzipContentLength: coldGzip.headers["content-length"] ?? null,
          etag: etag ?? null,
          conditionalStatus: conditional.status,
          headContentEncoding: head.headers["content-encoding"] ?? "identity",
          headContentLength: head.headers["content-length"] ?? null,
          staleTicketStatus,
        },
        savings: {
          gzipRequestBodyRatio: Number(
            (coldGzip.body.length / coldIdentity.body.length).toFixed(4),
          ),
        },
        host: {
          loadAverage: loadavg().map((value) => Number(value.toFixed(2))),
          logicalCpus: cpus().length,
        },
      },
      null,
      2,
    ),
  );
} finally {
  if (server) {
    await closeHttpServer(server);
  }
  await closeBoardDatabases();
  rmSync(stateDir, { recursive: true, force: true });
}
