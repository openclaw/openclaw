import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { brotliCompress, brotliDecompressSync, gzip, gunzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { observeHostDataSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import {
  readBoardHtml,
  createTestBoardStore,
  closeBoardDatabases,
} from "../boards/board-store.test-support.js";
import { handleBoardHttpRequest } from "./board-http.js";
import { BOARD_VIEW_TICKET_TTL_MS, createBoardViewTicket } from "./board-view-ticket.js";
import { sendControlUiHtmlBody } from "./control-ui-static.js";
import { markGatewayIngressTransport } from "./ingress-attribution.js";
import { createRemoteControlUiIngressTestContext } from "./remote-control-ui.test-support.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

vi.mock("node:zlib", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:zlib")>();
  return {
    ...actual,
    brotliCompress: vi.fn(actual.brotliCompress),
    gzip: vi.fn(actual.gzip),
  };
});

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return { ...actual, createHash: vi.fn(actual.createHash) };
});

const stateDir = mkdtempSync(path.join(tmpdir(), "openclaw-board-http-"));
const store = createTestBoardStore({ stateDir });
const mainSession = { sessionKey: "agent:main:main", agentId: "main" };
const nowMs = 1_800_000_000_000;
const statusHtml = "<!doctype html><p>Status 界</p>";
const gatewayA = {} as GatewayRequestContext;
const gatewayB = {} as GatewayRequestContext;
let gatewayAActive = true;
let requestGatewayContext: GatewayRequestContext | undefined = gatewayA;
let server: Server;
let baseUrl: string;
function authorityFor(
  context: GatewayRequestContext,
  resolveGatewayContext: NonNullable<GatewayRequestContext["resolveGatewayContext"]> = () =>
    context,
) {
  context.resolveGatewayContext = resolveGatewayContext;
  return { gatewayContext: context, resolveGatewayContext };
}
const gatewayAAuthority = authorityFor(gatewayA, () => (gatewayAActive ? gatewayA : undefined));
const gatewayBAuthority = authorityFor(gatewayB);

type RawHttpResponse = {
  status: number;
  headers: IncomingHttpHeaders;
  body: Buffer;
};

class CapturedResponse {
  statusCode = 200;
  headers = new Map<string, string | number | string[]>();
  body = Buffer.alloc(0);

  setHeader(name: string, value: string | number | string[]) {
    this.headers.set(name.toLowerCase(), value);
  }

  removeHeader(name: string) {
    this.headers.delete(name.toLowerCase());
  }

  end(body?: string | Uint8Array) {
    this.body = body === undefined ? Buffer.alloc(0) : Buffer.from(body);
  }
}

async function compressControlUiIndex(
  body: string,
  options: Parameters<typeof sendControlUiHtmlBody>[4] = {},
) {
  const response = new CapturedResponse();
  await sendControlUiHtmlBody(
    { method: "GET", headers: { "accept-encoding": "gzip" } } as IncomingMessage,
    response as unknown as ServerResponse,
    body,
    undefined,
    options,
  );
  return response.body;
}

beforeAll(async () => {
  await putHtml("status", statusHtml);
  await putHtml("grantable", "<script>pending()</script>", {
    declared: { netOrigins: ["https://example.com"] },
  });
  server = createServer((req, res) => {
    void handleBoardHttpRequest(req, res, {
      store,
      nowMs,
      resolveGatewayContext: () => requestGatewayContext,
    }).then(
      (handled) => {
        if (!handled) {
          res.statusCode = 404;
          res.end("unhandled");
        }
      },
      (error: unknown) =>
        res.destroy(new Error("Board HTTP test request failed", { cause: error })),
    );
  });
  baseUrl = await listenLoopback(server);
});

afterAll(async () => {
  await closeHttpServer(server);
  await closeBoardDatabases();
  rmSync(stateDir, { recursive: true, force: true });
});

function putHtml(
  name: string,
  html: string,
  options: Partial<Parameters<typeof store.putWidget>[0]> = {},
) {
  return store.putWidget({
    sessionKey: mainSession.sessionKey,
    name,
    content: { kind: "html", html },
    ...options,
  });
}

async function ticketFor(
  name: string,
  options: Partial<Parameters<typeof createBoardViewTicket>[0]> = {},
): Promise<string> {
  const target = { sessionKey: mainSession.sessionKey, ...options };
  const document = await readBoardHtml(store, target, name);
  if (!document) {
    throw new Error(`missing HTML widget: ${name}`);
  }
  return createBoardViewTicket({
    ...target,
    name,
    revision: document.revision,
    viewGeneration: document.viewGeneration,
    nowMs,
    authority: gatewayAAuthority,
    ...options,
  }).ticket;
}

function request(name: string, init: { method?: string; ticket?: string }) {
  const query = init.ticket ? `?bt=${encodeURIComponent(init.ticket)}` : "";
  const url = `${baseUrl}/__openclaw__/board/agent%3Amain%3Amain/${name}/index.html${query}`;
  return fetch(url, { method: init.method, headers: { "accept-encoding": "identity" } });
}

function requestRaw(
  name: string,
  options: {
    ticket: string;
    method?: "GET" | "HEAD";
    acceptEncoding?: string;
    ifNoneMatch?: string;
    sessionKey?: string;
  },
): Promise<RawHttpResponse> {
  const sessionKey = options.sessionKey ?? mainSession.sessionKey;
  const url = new URL(
    `${baseUrl}/__openclaw__/board/${encodeURIComponent(sessionKey)}/${name}/index.html?bt=${encodeURIComponent(options.ticket)}`,
  );
  const headers: Record<string, string> = {};
  if (options.acceptEncoding) {
    headers["accept-encoding"] = options.acceptEncoding;
  }
  if (options.ifNoneMatch) {
    headers["if-none-match"] = options.ifNoneMatch;
  }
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
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

describe("board widget HTTP", () => {
  it("keeps four widget encodes from evicting a warm Control UI index", async () => {
    const gzipCalls = vi.mocked(gzip);
    const initialCalls = gzipCalls.mock.calls.length;
    const index = "<!doctype html><main>stable Control UI index</main>";
    const byteLength = vi.spyOn(Buffer, "byteLength");
    let compressedIndex = Buffer.alloc(0);
    try {
      await compressControlUiIndex(index, { head: true, conditional: true });
      expect(byteLength).not.toHaveBeenCalledWith(index, "utf8");
      compressedIndex = await compressControlUiIndex(index);
      expect(byteLength).not.toHaveBeenCalledWith(index, "utf8");
    } finally {
      byteLength.mockRestore();
    }
    expect(gunzipSync(compressedIndex).toString("utf8")).toBe(index);
    expect(gzipCalls).toHaveBeenCalledTimes(initialCalls + 1);

    for (let widgetIndex = 0; widgetIndex < 4; widgetIndex += 1) {
      const name = `compression-cache-${widgetIndex}`;
      const html = `<main>saved widget ${widgetIndex}</main>`;
      await putHtml(name, html);
      const ticket = await ticketFor(name);
      const response = await requestRaw(name, { ticket, acceptEncoding: "gzip" });
      expect(response.status).toBe(200);
      expect(gunzipSync(response.body).toString("utf8")).toBe(html);
    }
    expect(gzipCalls).toHaveBeenCalledTimes(initialCalls + 5);

    expect(gunzipSync(await compressControlUiIndex(index)).toString("utf8")).toBe(index);
    expect(gzipCalls).toHaveBeenCalledTimes(initialCalls + 5);
  });

  it("uses the stored widget digest for conditional responses", async () => {
    const ticket = await ticketFor("status");
    const document = await readBoardHtml(store, mainSession, "status");
    expect(document).toBeDefined();
    if (!document) {
      throw new Error("missing HTML widget: status");
    }
    const etag = `W/"${Buffer.from(document.sha256, "hex").toString("base64url")}"`;
    const hash = vi.mocked(createHash);
    hash.mockClear();

    const response = await requestRaw("status", {
      ticket,
      acceptEncoding: "gzip",
      ifNoneMatch: etag,
    });

    expect(response.status).toBe(304);
    expect(response.headers.etag).toBe(etag);
    expect(response.body).toHaveLength(0);
    expect(hash).not.toHaveBeenCalled();
  });

  it("explains accepted encodings when refusing a widget request", async () => {
    const ticket = await ticketFor("status");

    const response = await requestRaw("status", {
      ticket,
      acceptEncoding: "gzip;q=0, br;q=0, identity;q=0",
    });

    expect(response.status).toBe(406);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers.vary?.toString().toLowerCase()).toContain("accept-encoding");
    expect(response.body.toString("utf8")).toBe(
      "Not Acceptable. Supported encodings are gzip, Brotli (br), and identity.",
    );
  });

  it("does not cache compressed Incognito widget HTML", async () => {
    const incognito = {
      sessionKey: "agent:main:dashboard:incognito-widget-cache",
      agentId: "main",
    };
    const name = "incognito-widget-cache";
    const html = "<main>private widget</main>";
    const document = {
      html,
      revision: 1,
      sha256: "a".repeat(64),
      viewGeneration: "b".repeat(32),
      grantState: "none" as const,
    };
    const ticket = createBoardViewTicket({
      ...incognito,
      name,
      revision: document.revision,
      viewGeneration: document.viewGeneration,
      nowMs,
      authority: gatewayAAuthority,
    }).ticket;
    const read = store.useWidgetDocument.bind(store);
    const readSpy = vi
      .spyOn(store, "useWidgetDocument")
      .mockImplementation((target, widgetName, consume) => {
        if (target.sessionKey === incognito.sessionKey && widgetName === name) {
          return Promise.resolve(consume(document));
        }
        return read(target, widgetName, consume);
      });
    const gzipCalls = vi.mocked(gzip);
    const initialCalls = gzipCalls.mock.calls.length;

    try {
      for (let requestIndex = 0; requestIndex < 2; requestIndex += 1) {
        const response = await requestRaw(name, {
          ticket,
          acceptEncoding: "gzip",
          sessionKey: incognito.sessionKey,
        });
        expect(response.status).toBe(200);
        expect(gunzipSync(response.body).toString("utf8")).toBe(html);
      }

      expect(gzipCalls).toHaveBeenCalledTimes(initialCalls + 2);
    } finally {
      readSpy.mockRestore();
    }
  });

  it.each(["gzip", "br"] as const)(
    "reports the encoded length for repeated cold large %s HEAD requests without caching the body",
    async (encoding) => {
      const name = `cold-head-widget-${encoding}`;
      const html = `<main>${name}${"x".repeat(1024 * 1024 + 1)}</main>`;
      await putHtml(name, html);
      const ticket = await ticketFor(name);
      const compressionCalls = encoding === "gzip" ? vi.mocked(gzip) : vi.mocked(brotliCompress);
      const initialCalls = compressionCalls.mock.calls.length;
      let contentLength: string | undefined;

      for (let requestIndex = 0; requestIndex < 2; requestIndex += 1) {
        const response = await requestRaw(name, {
          ticket,
          method: "HEAD",
          acceptEncoding: encoding,
        });

        expect(response.status).toBe(200);
        expect(response.headers["content-encoding"]).toBe(encoding);
        expect(response.headers["content-length"]).toBeDefined();
        expect(response.headers["content-length"]).toMatch(/^\d+$/);
        if (contentLength === undefined) {
          contentLength = String(response.headers["content-length"]);
        } else {
          expect(response.headers["content-length"]).toBe(contentLength);
        }
        expect(response.body).toHaveLength(0);
      }

      expect(contentLength).toBeDefined();
      const getResponse = await requestRaw(name, { ticket, acceptEncoding: encoding });
      expect(getResponse.headers["content-encoding"]).toBe(encoding);
      expect(getResponse.headers["content-length"]).toBe(contentLength);
      expect(getResponse.body).toHaveLength(Number(contentLength));
      expect(compressionCalls).toHaveBeenCalledTimes(initialCalls + 2);
    },
  );

  it("keeps the byte count for a cold large identity HEAD response", async () => {
    const name = "cold-head-widget-identity";
    const html = `<main>${"x".repeat(1024 * 1024 + 1)}</main>`;
    await putHtml(name, html);
    const ticket = await ticketFor(name);
    const gzipCalls = vi.mocked(gzip);
    const initialCalls = gzipCalls.mock.calls.length;

    const response = await requestRaw(name, {
      ticket,
      method: "HEAD",
      acceptEncoding: "identity",
    });

    expect(response.status).toBe(200);
    expect(response.headers["content-encoding"]).toBeUndefined();
    expect(response.headers["content-length"]).toBe(String(Buffer.byteLength(html)));
    expect(response.body).toHaveLength(0);
    expect(gzipCalls).toHaveBeenCalledTimes(initialCalls);
  });

  it("fences direct-listener replay of an ingress ticket when its grant ends", async () => {
    const grant = new AbortController();
    const ingress = createRemoteControlUiIngressTestContext({ signal: grant.signal });
    const ticket = await ticketFor("status", {
      authority: { ...gatewayAAuthority, remoteIngressPrincipal: ingress.resolvePrincipal() },
    });
    expect((await request("status", { ticket })).status).toBe(200);
    grant.abort();
    expect((await request("status", { ticket })).status).toBe(503);
  });
  it("binds global widget tickets to their canonical session and selected owner", async () => {
    for (const agentId of ["main", "work"]) {
      await putHtml("global-status", `<p>${agentId}</p>`, {
        sessionKey: "global",
        agentId,
      });
    }
    for (const agentId of ["main", "work"]) {
      const target = { sessionKey: "global", agentId };
      const ticket = await ticketFor("global-status", target);
      const read = (owner: string) =>
        fetch(
          `${baseUrl}/__openclaw__/board/agent%3A${owner}%3Aglobal/global-status/index.html?bt=${encodeURIComponent(ticket)}`,
        );
      const response = await read(agentId);
      expect(response.status).toBe(200);
      await expect(response.text()).resolves.toBe(`<p>${agentId}</p>`);
      expect((await read(agentId === "main" ? "work" : "main")).status).toBe(401);
    }
  });

  it("serves a ticket only through its issuing live Gateway", async () => {
    gatewayAActive = true;
    requestGatewayContext = gatewayA;
    const ticket = await ticketFor("status");
    expect((await request("status", { ticket })).status).toBe(200);

    requestGatewayContext = gatewayB;
    expect((await request("status", { ticket })).status).toBe(503);
    const replacementTicket = await ticketFor("status", { authority: gatewayBAuthority });
    expect((await request("status", { ticket: replacementTicket })).status).toBe(200);

    requestGatewayContext = gatewayA;
    gatewayAActive = false;
    expect((await request("status", { ticket })).status).toBe(503);
    gatewayAActive = true;
  });

  it.each([
    ["status", 200, statusHtml, "text/html; charset=utf-8"],
    ["%E0%A4%A", 404, "Not Found", "text/plain; charset=utf-8"],
  ] as const)("preserves GET/HEAD metadata for %s", async (name, status, html, contentType) => {
    for (const method of ["GET", "HEAD"] as const) {
      const ticket = status === 200 ? await ticketFor(name) : undefined;
      const host = observeHostDataSql();
      let response: Response;
      try {
        response = await request(name, { method, ticket });
        expect(
          host.queries.filter((sql) => /\bfrom\s+"?board_(?:tabs|widgets)"?\b/iu.test(sql)),
        ).toEqual([]);
      } finally {
        host.restore();
      }
      const body = Buffer.from(await response.arrayBuffer());

      expect(response.status).toBe(status);
      expect(response.headers.get("content-type")).toBe(contentType);
      expect(response.headers.get("content-length")).toBe(String(Buffer.byteLength(html)));
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
      expect(body).toEqual(method === "GET" ? Buffer.from(html) : Buffer.alloc(0));

      if (status === 200) {
        const csp = response.headers.get("content-security-policy");
        expect(csp).toContain("default-src 'none'");
        expect(csp).toContain("connect-src 'none'");
        expect(csp).toContain("webrtc 'block'");
        expect(csp).toContain("sandbox allow-scripts");
        expect(response.headers.get("cache-control")).toBe("no-cache");
      }
    }
  });

  it("compresses saved widget HTML and revalidates only after ticket authorization", async () => {
    const targetBytes = 1024 * 1024;
    const end = "</main>";
    const row =
      '<section class="panel"><h2>Dashboard widget</h2><p>Current state ready.</p></section>';
    let html = "<!doctype html><main>";
    while (
      Buffer.byteLength(html, "utf8") + Buffer.byteLength(row, "utf8") <=
      targetBytes - end.length
    ) {
      html += row;
    }
    html = `${html.padEnd(targetBytes - end.length, " ")}${end}`;
    expect(Buffer.byteLength(html, "utf8")).toBe(targetBytes);
    await putHtml("large", html);
    const ticket = await ticketFor("large");
    let staleEtag: string | undefined;

    for (const [encoding, decompress] of [
      ["gzip", gunzipSync],
      ["br", brotliDecompressSync],
    ] as const) {
      const response = await requestRaw("large", { ticket, acceptEncoding: encoding });
      expect(response.status).toBe(200);
      expect(response.headers["content-encoding"]).toBe(encoding);
      expect(response.headers.vary?.toString().toLowerCase()).toContain("accept-encoding");
      expect(response.headers["cache-control"]).toBe("no-cache");
      expect(response.headers["content-length"]).toBe(String(response.body.length));
      expect(response.body.length).toBeLessThan(targetBytes * 0.25);
      expect(decompress(response.body)).toEqual(Buffer.from(html));

      const etag = response.headers.etag;
      if (typeof etag !== "string") {
        throw new Error("compressed widget response did not include an ETag");
      }
      expect(etag).toMatch(/^W\/"/u);
      expect(staleEtag === undefined ? etag : etag === staleEtag).toBeTruthy();
      staleEtag ??= etag;
      const notModified = await requestRaw("large", {
        ticket,
        acceptEncoding: encoding,
        ifNoneMatch: etag,
      });
      expect(notModified.status).toBe(304);
      expect(notModified.body).toEqual(Buffer.alloc(0));
      expect(notModified.headers.etag).toBe(etag);

      const head = await requestRaw("large", { ticket, method: "HEAD", acceptEncoding: encoding });
      expect(head.status).toBe(200);
      expect(head.headers["content-encoding"]).toBe(encoding);
      expect(head.headers["content-length"]).toBe(response.headers["content-length"]);
      expect(head.body).toEqual(Buffer.alloc(0));
    }

    await putHtml("large", `${html.slice(0, -1)}x`);
    const stale = await requestRaw("large", {
      ticket,
      acceptEncoding: "gzip",
      ifNoneMatch: staleEtag,
    });
    expect(stale.status).toBe(401);
    const replacementTicket = await ticketFor("large");
    const replacement = await requestRaw("large", {
      ticket: replacementTicket,
      acceptEncoding: "gzip",
    });
    expect(replacement.status).toBe(200);
    expect(replacement.headers.etag).not.toBe(staleEtag);
  });

  it("finishes admitted widget compression after an ingress policy change", async () => {
    const html = `<main>${"x".repeat(1024 * 1024)}</main>`;
    await putHtml("admission-once", html);
    let admitted = true;
    const ingress = createRemoteControlUiIngressTestContext({
      assertCurrent() {
        if (!admitted) {
          throw new Error("ingress policy changed");
        }
      },
    });
    const ticket = await ticketFor("admission-once", {
      authority: {
        ...gatewayAAuthority,
        remoteIngressPrincipal: ingress.resolvePrincipal(),
      },
    });
    const read = store.useWidgetDocument.bind(store);
    const readSpy = vi
      .spyOn(store, "useWidgetDocument")
      .mockImplementationOnce((target, name, consume) =>
        read(target, name, (document) => {
          queueMicrotask(() => {
            admitted = false;
          });
          return consume(document);
        }),
      );
    server.prependOnceListener("request", (req) => {
      markGatewayIngressTransport(req, { kind: "remote-forwarded", context: ingress });
    });

    try {
      const response = await requestRaw("admission-once", { ticket, acceptEncoding: "gzip" });
      expect(response.status).toBe(200);
      expect(response.headers["content-encoding"]).toBe("gzip");
      expect(gunzipSync(response.body).toString("utf8")).toBe(html);
      expect(admitted).toBe(false);
    } finally {
      readSpy.mockRestore();
    }
  });

  it("rejects garbage and expired tickets before reading the store", async () => {
    const expired = await ticketFor("status", { nowMs: nowMs - BOARD_VIEW_TICKET_TTL_MS - 1 });
    const valid = await ticketFor("status");
    const readSpy = vi.spyOn(store, "useWidgetDocument");
    for (const ticket of [undefined, "garbage", `${valid.slice(0, -1)}x`, expired]) {
      const response = await request("status", { ticket });
      expect(response.status).toBe(401);
      expect(response.headers.get("access-control-allow-origin")).toBe("*");
    }
    expect(readSpy).not.toHaveBeenCalled();
    readSpy.mockRestore();
  });

  it("withholds delayed HTML when the serving Gateway retires during its read", async () => {
    const ticket = await ticketFor("status");
    const started = createDeferred();
    const release = createDeferred();
    const read = store.useWidgetDocument.bind(store);
    const readSpy = vi.spyOn(store, "useWidgetDocument").mockImplementationOnce(async (...args) => {
      started.resolve();
      await release.promise;
      return await read(...args);
    });
    const pending = request("status", { ticket });
    try {
      await started.promise;
      gatewayAActive = false;
      release.resolve();
      const response = await pending;
      expect(response.status).toBe(503);
      expect(await response.text()).toBe("Service Unavailable");
    } finally {
      release.resolve();
      await pending;
      gatewayAActive = true;
      readSpy.mockRestore();
    }
  });

  it("serves the admitted widget snapshot while a queued removal is applied", async () => {
    await putHtml("handoff", "handoff");
    const ticket = await ticketFor("handoff");
    const removed = createDeferred();
    const read = store.useWidgetDocument.bind(store);
    const readSpy = vi
      .spyOn(store, "useWidgetDocument")
      .mockImplementationOnce((target, name, consume) =>
        read(target, name, (document) => {
          queueMicrotask(() => {
            void store.applyOps(target, [{ kind: "widget_remove", name }]).then(() => {
              removed.resolve();
            }, removed.reject);
          });
          return consume(document);
        }),
      );
    try {
      const response = await requestRaw("handoff", { ticket, acceptEncoding: "gzip" });
      await removed.promise;
      expect(response.status).toBe(200);
      expect(response.headers["content-encoding"]).toBe("gzip");
      expect(gunzipSync(response.body).toString("utf8")).toBe("handoff");
      await removed.promise;
      expect(await readBoardHtml(store, mainSession, "handoff")).toBeUndefined();
    } finally {
      readSpy.mockRestore();
    }
  });

  it("withholds declared widget bytes until the operator grants them", async () => {
    const ticket = await ticketFor("grantable");
    expect((await request("grantable", { ticket })).status).toBe(401);

    await store.grant(
      mainSession,
      "grantable",
      "granted",
      1,
      (await store.getSnapshot(mainSession)).widgets.find((widget) => widget.name === "grantable")
        ?.instanceId,
    );
    const response = await request("grantable", { ticket });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain(
      "connect-src https://example.com",
    );
    await expect(response.text()).resolves.toBe("<script>pending()</script>");
  });

  it.each([false, true])("invalidates old widget tickets, recreated=%s", async (recreated) => {
    const name = recreated ? "recreated" : "revisioned";
    await putHtml(name, "<p>old</p>");
    const stale = await ticketFor(name);
    if (recreated) {
      await store.applyOps(mainSession, [{ kind: "widget_remove", name }]);
    }
    const html = recreated ? "<p>old</p>" : "<p>two</p>";
    await putHtml(name, html);
    expect((await request(name, { ticket: stale })).status).toBe(401);
    const current = await request(name, {
      ticket: await ticketFor(name, { revision: recreated ? 1 : 2 }),
    });
    expect(current.status).toBe(200);
    await expect(current.text()).resolves.toBe(html);
  });

  it("allows GET and HEAD only", async () => {
    const response = await request("status", { method: "POST", ticket: await ticketFor("status") });
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET, HEAD");
  });
});
