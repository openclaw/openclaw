import fsSync from "node:fs";
import fs from "node:fs/promises";
import {
  createServer,
  request,
  ServerResponse,
  type IncomingMessage,
  type Server,
} from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { collectControlUiPerformanceMetrics } from "../../scripts/check-control-ui-performance.mts";
import * as httpFixtures from "../../test/helpers/gateway-integration-fixtures.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { compressControlUiAssetOnRequest } from "../../ui/config/control-ui-gzip.ts";
import { WorkerTaskPool } from "../infra/worker-task-pool.js";
import type { ControlUiFileRead } from "./control-ui-file.js";
import { startControlUiFixture } from "./control-ui-fixture.test-support.js";
import { handleControlUiHttpRequest } from "./control-ui.js";
import type { ControlUiRootState } from "./server-control-ui-root.js";

const assetBody = Buffer.from('console.log("conditional fixture");\n');
const lazyBody = Buffer.from(assetBody.toString().repeat(512));
const modifiedAt = new Date("2024-01-01T00:00:00.000Z");
const lastModified = modifiedAt.toUTCString();
const laterModifiedSince = new Date("2024-01-02T00:00:00.000Z").toUTCString();
const earlierModifiedSince = new Date("2023-12-31T00:00:00.000Z").toUTCString();
type Headers = Record<string, string | string[]>;
const since = (value: string | string[]): Headers => ({ "If-Modified-Since": value });
const conditionalCases: [string, Headers, number][] = [
  ["HTTP-date rejects ISO timestamp", since("2024-01-02T00:00:00.000Z"), 200],
  ["rejects duplicate dates", since([laterModifiedSince, earlierModifiedSince]), 200],
  ["equal date", since(lastModified), 304],
  ["older date", since(earlierModifiedSince), 200],
  [
    "quoted star supersedes date",
    { ...since(lastModified), "If-None-Match": '"client,*,tag"' },
    200,
  ],
  ["wildcard supersedes date", { ...since(earlierModifiedSince), "If-None-Match": "*" }, 304],
];

function requestAsset(
  url: string,
  method: "GET" | "HEAD",
  headers: Headers = {},
): Promise<{ response: IncomingMessage; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers, agent: false }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () => resolve({ response, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

afterEach(() => vi.restoreAllMocks());

describe.each([
  { kind: "bundled", basePath: "", cacheControl: "public, max-age=31536000, immutable" },
  { kind: "resolved", basePath: "/dashboard", cacheControl: "no-cache" },
] as const)("$kind $basePath conditional HTTP", ({ kind, basePath, cacheControl }) => {
  const tempDirs = createTempDirTracker();
  let server: Server | undefined;
  let assetUrl: string;
  let baseUrl: string;
  let rootState: ControlUiRootState;

  beforeAll(async () => {
    const root = tempDirs.make("openclaw-ui-conditional-");
    const write = async (filename: string, body: string | Buffer, date?: Date) => {
      const target = path.join(root, filename);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, body);
      if (date) {
        await fs.utimes(target, date, date);
      }
    };
    await write("assets/app-fixture.js", assetBody, modifiedAt);
    await write("assets/app-fixture.js.gz", gzipSync(assetBody));
    await write("assets/app-fixture.js.br", brotliCompressSync(assetBody));
    await write("assets/selected.js", assetBody);
    await write("assets/selected.js.gz", gzipSync(assetBody));
    await write("assets/selected.js.br", brotliCompressSync(assetBody));
    await write("assets/shared-Br123456.js", assetBody);
    await write("assets/shared-Br123456.js.br", brotliCompressSync(assetBody));
    await write("assets/shared-Id123456.js", assetBody);
    await write("assets/cold.js", assetBody);
    for (const name of ["get", "head", "forbidden", "absent", "excluded"]) {
      await write(`assets/cold-${name}-A1234567.js`, assetBody);
    }
    for (const publicAsset of ["themes/absolutely.css", "sw.js"]) {
      await write(publicAsset, assetBody, modifiedAt);
    }
    await write("sw.js.br", brotliCompressSync(assetBody));
    await write(
      "index.html",
      `<html data-openclaw-control-ui-build-id="source-build"><head><script>const fragment = 'href="unfinished';</script><script src="./assets/app-fixture.js"></script><link href="./assets/app.css"><link rel="icon" href="./favicon.svg"><link rel="icon" href="${basePath}/favicon-32.png"></head></html>`,
    );
    rootState = {
      kind,
      path: root,
      realPath: root,
      ...(kind === "bundled" ? { publicAssetBuildId: "fixture-build" } : {}),
    };
    server = createServer((req, res) => {
      res.setHeader(
        "X-Test-If-Modified-Since-Count",
        String(req.headersDistinct["if-modified-since"]?.length ?? 0),
      );
      void handleControlUiHttpRequest(req, res, {
        basePath,
        config: {},
        root: rootState,
      }).catch((error: unknown) => {
        res.statusCode = 500;
        res.end(error instanceof Error ? error.message : String(error));
      });
    });
    baseUrl = `${await httpFixtures.listenLoopback(server)}${basePath}`;
    assetUrl = `${baseUrl}/assets/app-fixture.js`;
  });

  if (kind === "bundled" && basePath === "") {
    it("skips absent sidecar work across cold HTTP representations", async () => {
      const read = vi.spyOn(WorkerTaskPool.prototype, "run");
      const list = vi.spyOn(fsSync.promises, "readdir");
      for (const [name, method, accept, status, tasks] of [
        ["get", "GET", "br, gzip", 200, 1],
        ["head", "HEAD", "br, gzip", 200, 1],
        ["forbidden", "GET", "br, gzip, identity;q=0", 406, 1],
        ["missing", "GET", "br, gzip, identity;q=0", 404, 1],
      ] as const) {
        read.mockClear();
        const { response, body } = await requestAsset(
          `${baseUrl}/assets/cold-${name}-A1234567.js`,
          method,
          { "Accept-Encoding": accept },
        );
        expect(response.statusCode).toBe(status);
        expect(response.headers["content-encoding"]).toBeUndefined();
        if (status === 200) {
          expect(response.headers.vary).toBe("Accept-Encoding");
          expect(response.headers["content-length"]).toBe(String(assetBody.byteLength));
          expect(body).toEqual(method === "GET" ? assetBody : Buffer.alloc(0));
        }
        expect(read).toHaveBeenCalledTimes(tasks);
      }
      expect(list).toHaveBeenCalledOnce();
      read.mockClear();
      expect(
        (
          await requestAsset(`${baseUrl}/assets/cold-get-A1234567.js`, "GET", {
            "Accept-Encoding": "br, gzip",
          })
        ).body,
      ).toEqual(assetBody);
      expect(read).not.toHaveBeenCalled();
      expect(list).toHaveBeenCalledOnce();
    });

    it.each([
      ["absent", "br, gzip, identity;q=0"],
      ["excluded", "*;q=0"],
    ])("reuses the %s asset's 406 while rechecking unknown paths", async (name, accept) => {
      const read = vi.spyOn(WorkerTaskPool.prototype, "run");
      const headers = { "Accept-Encoding": accept };
      for (const expectedReads of [1, 0]) {
        read.mockClear();
        expect(
          (await requestAsset(`${baseUrl}/assets/cold-${name}-A1234567.js`, "GET", headers))
            .response.statusCode,
        ).toBe(406);
        expect(read).toHaveBeenCalledTimes(expectedReads);
        read.mockClear();
        expect(
          (await requestAsset(`${baseUrl}/assets/unavailable-${name}-A1234567.js`, "GET", headers))
            .response.statusCode,
        ).toBe(404);
        expect(read).toHaveBeenCalledOnce();
      }
    });

    it("shares lazy gzip across requests without writing sidecars or changing identity", async () => {
      const root = tempDirs.make("control-ui-lazy-");
      const file = "assets/lazy-AbCd1234.js";
      await fs.mkdir(path.join(root, "assets"));
      await fs.writeFile(path.join(root, file), lazyBody);
      await fs.utimes(path.join(root, file), modifiedAt, modifiedAt);
      await fs.writeFile(path.join(root, "assets/gzip.list"), file);
      await fs.writeFile(
        path.join(root, "index.html"),
        `<script type="module" src="./${file}"></script>`,
      );
      await fs.writeFile(path.join(root, "assets/style.css"), "body{}");
      const { startup } = collectControlUiPerformanceMetrics(root);
      await using fixture = await startControlUiFixture({
        root: { kind, path: root, realPath: root },
      });
      const url = `${fixture.origin}/${file}`;
      const headers = { "Accept-Encoding": "gzip, identity;q=0" };
      const sent = vi.spyOn(ServerResponse.prototype, "end");
      const [first, second] = await Promise.all([
        requestAsset(url, "GET", headers),
        requestAsset(url, "GET", { "Accept-Encoding": "br;q=0, gzip" }),
      ]);
      for (const { response, body } of [first, second]) {
        expect(response.statusCode).toBe(200);
        expect(response.headers).toMatchObject({
          "content-encoding": "gzip",
          "cache-control": cacheControl,
          "last-modified": lastModified,
          vary: "Accept-Encoding",
        });
        expect(gunzipSync(body)).toEqual(lazyBody);
        expect(startup.js.servedGzipBytes).toBe(body.length);
        expect(startup.js.gzipBytes).toBe(body.length);
      }
      const read = vi.spyOn(WorkerTaskPool.prototype, "run");
      const head = await requestAsset(url, "HEAD", headers);
      expect(head.response.headers["content-length"]).toBe(String(first.body.length));
      expect(head.body.length).toBe(0);
      expect(
        (await requestAsset(url, "GET", { ...headers, ...since(lastModified) })).response
          .statusCode,
      ).toBe(304);
      await requestAsset(url, "GET", headers);
      const buffers = sent.mock.calls.map(([body]) => body).filter((body) => Buffer.isBuffer(body));
      expect(buffers).toHaveLength(3);
      expect(new Set(buffers).size).toBe(1);
      expect(read).not.toHaveBeenCalled();
      expect((await requestAsset(url, "GET", { "Accept-Encoding": "gzip;q=0" })).body).toEqual(
        lazyBody,
      );
      await expect(fs.access(path.join(root, `${file}.gz`))).rejects.toMatchObject({
        code: "ENOENT",
      });
    });

    it("compresses each asset only with the encodings whose list names it", async () => {
      const root = tempDirs.make("control-ui-lazy-br-");
      const file = "assets/lazy-Br0t1234.js";
      const brotliOnly = "assets/route-Br0t1234.js";
      const unlisted = "assets/plain-Br0t1234.js";
      await fs.mkdir(path.join(root, "assets"));
      for (const name of [file, brotliOnly, unlisted]) {
        await fs.writeFile(path.join(root, name), lazyBody);
        await fs.utimes(path.join(root, name), modifiedAt, modifiedAt);
      }
      await fs.writeFile(path.join(root, "assets/brotli.list"), `${file}\n${brotliOnly}`);
      await fs.writeFile(path.join(root, "assets/gzip.list"), file);
      await using fixture = await startControlUiFixture({
        root: { kind, path: root, realPath: root },
      });
      const get = (name: string, accept: string, method: "GET" | "HEAD" = "GET") =>
        requestAsset(`${fixture.origin}/${name}`, method, { "Accept-Encoding": accept });
      const read = vi.spyOn(WorkerTaskPool.prototype, "run");
      const [first, shared] = await Promise.all([
        get(file, "gzip, deflate, br, zstd"),
        get(file, "gzip, deflate, br, zstd"),
      ]);
      const compressions = () =>
        read.mock.calls.flatMap(([input]) => (input as ControlUiFileRead).compress ?? []);
      expect(compressions()).toEqual(["br"]);
      for (const { response, body } of [first, shared]) {
        expect(response.statusCode).toBe(200);
        expect(response.headers).toMatchObject({
          "content-encoding": "br",
          "cache-control": cacheControl,
          "last-modified": lastModified,
          vary: "Accept-Encoding",
        });
        expect(brotliDecompressSync(body)).toEqual(lazyBody);
      }
      read.mockClear();
      expect((await get(file, "br, gzip")).body).toEqual(first.body);
      expect((await get(file, "br", "HEAD")).response.headers["content-length"]).toBe(
        String(first.body.length),
      );
      expect(read).not.toHaveBeenCalled();
      const gzip = await get(file, "gzip");
      expect(gzip.response.headers["content-encoding"]).toBe("gzip");
      expect(gunzipSync(gzip.body)).toEqual(lazyBody);
      expect((await get(file, "br;q=0.5, gzip")).response.headers["content-encoding"]).toBe("gzip");
      read.mockClear();
      const gzipClient = await get(brotliOnly, "gzip");
      expect(gzipClient.response.headers["content-encoding"]).toBeUndefined();
      expect(gzipClient.body).toEqual(lazyBody);
      expect(compressions()).toEqual([]);
      for (const accept of ["br, gzip", "gzip, br;q=0.5, identity;q=0.1"]) {
        const { response, body } = await get(brotliOnly, accept);
        expect(response.headers["content-encoding"]).toBe("br");
        expect(brotliDecompressSync(body)).toEqual(lazyBody);
      }
      expect(compressions()).toEqual(["br"]);
      const plain = await get(unlisted, "br, gzip");
      expect(plain.response.headers["content-encoding"]).toBeUndefined();
      expect(plain.body).toEqual(lazyBody);
    });

    it("revalidates cold indexed assets without compressing them", async () => {
      const root = tempDirs.make("control-ui-cold-304-");
      const file = "assets/lazy-C0ld1234.js";
      await fs.mkdir(path.join(root, "assets"));
      await fs.writeFile(path.join(root, file), lazyBody);
      await fs.utimes(path.join(root, file), modifiedAt, modifiedAt);
      await fs.writeFile(path.join(root, "assets/brotli.list"), file);
      await using fixture = await startControlUiFixture({
        root: { kind, path: root, realPath: root },
      });
      const url = `${fixture.origin}/${file}`;
      const read = vi.spyOn(WorkerTaskPool.prototype, "run");
      const compressions = () =>
        read.mock.calls.filter(([input]) => (input as { compress?: string }).compress).length;
      for (const method of ["GET", "HEAD"] as const) {
        const { response, body } = await requestAsset(url, method, {
          "Accept-Encoding": "br, gzip",
          "If-Modified-Since": lastModified,
        });
        expect(response.statusCode).toBe(304);
        expect(body).toHaveLength(0);
      }
      expect(compressions()).toBe(0);
      const head = await requestAsset(url, "HEAD", { "Accept-Encoding": "br, gzip" });
      expect(compressions()).toBe(1);
      const changed = await requestAsset(url, "GET", {
        "Accept-Encoding": "br, gzip",
        "If-Modified-Since": new Date(modifiedAt.getTime() - 60_000).toUTCString(),
      });
      expect(changed.response.statusCode).toBe(200);
      expect(brotliDecompressSync(changed.body)).toEqual(lazyBody);
      expect(head.response.headers).toMatchObject({
        "content-encoding": "br",
        "content-length": String(changed.body.length),
      });
      expect(compressions()).toBe(1);
    });

    it("keeps public content immutable across builds and revalidates changed versions", async () => {
      if (rootState.kind !== "bundled") {
        throw new Error("Expected bundled test root");
      }
      const firstHash = "a".repeat(64);
      const secondHash = "b".repeat(64);
      const asset = `${baseUrl}/themes/absolutely.css`;
      try {
        for (const buildId of [
          `build-a-${firstHash}`,
          `build-b-${firstHash}`,
          `build-c-${secondHash}`,
        ]) {
          rootState.publicAssetBuildId = buildId;
          const version = buildId === `build-c-${secondHash}` ? secondHash : firstHash;
          const document = await requestAsset(baseUrl, "GET");
          expect(document.body.toString()).toContain(
            `data-openclaw-control-ui-build-id="${buildId}"`,
          );
          expect(document.body.toString()).toContain(`href="/favicon.svg?v=${version}"`);
          for (const currentVersion of [version, buildId]) {
            const current = await requestAsset(`${asset}?v=${currentVersion}`, "GET");
            expect(current.body).toEqual(assetBody);
            expect(current.response.headers["cache-control"]).toBe(
              "public, max-age=31536000, immutable",
            );
          }
        }
        for (const version of [firstHash, `build-a-${firstHash}`, `build-b-${firstHash}`]) {
          const stale = await requestAsset(`${asset}?v=${version}`, "GET");
          expect(stale.response.headers["cache-control"]).toBe("no-cache");
        }
      } finally {
        rootState.publicAssetBuildId = "fixture-build";
      }
    });

    it.each([
      { file: "shared-Br123456.js", encoding: "br" },
      { file: "shared-Id123456.js", encoding: "identity" },
    ])(
      "shares a bundled $encoding body across different client preferences",
      async ({ file, encoding }) => {
        const read = vi.spyOn(WorkerTaskPool.prototype, "run");
        const sent = vi.spyOn(ServerResponse.prototype, "end");
        const get = async (accept: string) => {
          const { response, body } = await requestAsset(`${baseUrl}/assets/${file}`, "GET", {
            "Accept-Encoding": accept,
          });
          expect(response.statusCode).toBe(200);
          expect(response.headers.vary).toBe("Accept-Encoding");
          expect(response.headers["content-encoding"]).toBe(encoding === "br" ? "br" : undefined);
          expect(encoding === "br" ? brotliDecompressSync(body) : body).toEqual(assetBody);
        };
        await Promise.all([get("br, gzip"), get("br")]);
        await get("br, gzip");
        await get("br");
        const bodies = sent.mock.calls.flatMap(([chunk]) =>
          Buffer.isBuffer(chunk) ? [chunk] : [],
        );
        expect(bodies).toHaveLength(4);
        const uniqueBodies = new Set(bodies);
        const workerBodyReads = read.mock.calls.filter(
          ([input]) => (input as ControlUiFileRead).readBody,
        ).length;
        const retainedBytes = Array.from(uniqueBodies).reduce(
          (sum, body) => sum + body.byteLength,
          0,
        );
        const observation = { workerBodyReads, uniqueBuffers: uniqueBodies.size, retainedBytes };
        expect(observation, JSON.stringify(observation)).toEqual({
          workerBodyReads: 1,
          uniqueBuffers: 1,
          retainedBytes:
            encoding === "br" ? brotliCompressSync(assetBody).byteLength : assetBody.byteLength,
        });
      },
    );

    it("reads only negotiated bodies while alternating cold encoding preferences", async () => {
      const read = vi.spyOn(WorkerTaskPool.prototype, "run");
      for (const [accept, encoding, bodyReads] of [
        ["br, gzip", "br", 1],
        ["gzip, br;q=0.5", "gzip", 2],
        ["identity", "identity", 3],
        ["br, gzip", "br", 3],
      ] as const) {
        const { response, body } = await requestAsset(`${baseUrl}/assets/selected.js`, "GET", {
          "Accept-Encoding": accept,
        });
        expect(response.headers["content-encoding"]).toBe(
          encoding === "identity" ? undefined : encoding,
        );
        expect(
          encoding === "br"
            ? brotliDecompressSync(body)
            : encoding === "gzip"
              ? gunzipSync(body)
              : body,
        ).toEqual(assetBody);
        expect(
          read.mock.calls.filter(([input]) => (input as ControlUiFileRead).readBody),
        ).toHaveLength(bodyReads);
      }
    });

    it("serves warm representations and admits cold files without main-thread filesystem work", async () => {
      await requestAsset(assetUrl, "GET");
      const operations = [
        "openSync",
        "readSync",
        "readFileSync",
        "lstatSync",
        "statSync",
        "fstatSync",
        "realpathSync",
      ] as const;
      const spies = operations.map((operation) => vi.spyOn(fsSync, operation));
      for (const encoding of ["br", "gzip"] as const) {
        const response = await requestAsset(assetUrl, "GET", { "Accept-Encoding": encoding });
        expect(response.response.headers["content-encoding"]).toBe(encoding);
        expect((encoding === "br" ? brotliDecompressSync : gunzipSync)(response.body)).toEqual(
          assetBody,
        );
        const head = await requestAsset(assetUrl, "HEAD", { "Accept-Encoding": encoding });
        expect(head.body.byteLength).toBe(0);
        expect(head.response.headers["content-length"]).toBe(String(response.body.byteLength));
        const unchanged = await requestAsset(assetUrl, "GET", {
          "Accept-Encoding": encoding,
          "If-Modified-Since": lastModified,
        });
        expect(unchanged.response.statusCode).toBe(304);
      }
      expect((await requestAsset(`${baseUrl}/assets/cold.js`, "GET")).body).toEqual(assetBody);
      for (const spy of spies) {
        expect(spy).not.toHaveBeenCalled();
      }
    });
  }

  afterAll(async () => {
    try {
      if (server?.listening) {
        const activeServer = server;
        await promisify(activeServer.close.bind(activeServer))();
      }
    } finally {
      tempDirs.cleanup();
    }
  });

  describe.each(["GET", "HEAD"] as const)("%s", (method) => {
    it.each(["gzip", "br"] as const)(
      "negotiates bundled worker %s while retaining revalidation",
      async (encoding) => {
        const headers = { "Accept-Encoding": encoding };
        const { response, body } = await requestAsset(
          `${baseUrl}/sw.js?v=fixture-build`,
          method,
          headers,
        );
        const encoded = kind === "bundled";
        expect(response.statusCode).toBe(200);
        expect(response.headers).toMatchObject({
          "cache-control": "no-cache",
          "last-modified": lastModified,
          vary: "Accept-Encoding",
        });
        expect(response.headers["content-encoding"]).toBe(encoded ? encoding : undefined);
        const expected = encoded
          ? encoding === "br"
            ? brotliCompressSync(assetBody)
            : Buffer.from(compressControlUiAssetOnRequest(assetBody, "gzip"))
          : assetBody;
        expect(response.headers["content-length"]).toBe(String(expected.byteLength));
        expect(body).toEqual(method === "HEAD" ? Buffer.alloc(0) : expected);
        const unchanged = await requestAsset(`${baseUrl}/sw.js?v=fixture-build`, method, {
          ...headers,
          "If-Modified-Since": lastModified,
        });
        expect(unchanged.response.statusCode).toBe(304);
        expect(unchanged.response.headers["cache-control"]).toBe("no-cache");
        expect(unchanged.body.byteLength).toBe(0);
      },
    );

    it.each(["gzip", "br", ""])(
      "serves the original without sidecars (Accept-Encoding: %s)",
      async (encoding) => {
        const { response, body } = await requestAsset(
          `${baseUrl}/assets/cold.js`,
          method,
          encoding ? { "Accept-Encoding": encoding } : {},
        );
        expect(response.statusCode).toBe(200);
        expect(response.headers["content-encoding"]).toBeUndefined();
        expect(response.headers["content-length"]).toBe(String(assetBody.byteLength));
        expect(body).toEqual(method === "GET" ? assetBody : Buffer.alloc(0));
      },
    );

    it.each(["themes/absolutely.css", "sw.js"])(
      "versions public %s only for the active bundled build",
      async (asset) => {
        for (const query of ["", "?v=", "?v=old-build", "?v=fixture-build"]) {
          for (const conditional of [false, true]) {
            const { response, body } = await requestAsset(
              `${baseUrl}/${asset}${query}`,
              method,
              conditional ? { "If-Modified-Since": lastModified } : {},
            );
            const immutable =
              kind === "bundled" && asset !== "sw.js" && query === "?v=fixture-build";
            expect(response.statusCode).toBe(conditional ? 304 : 200);
            expect(response.headers["cache-control"]).toBe(
              immutable ? "public, max-age=31536000, immutable" : "no-cache",
            );
            expect(response.headers["last-modified"]).toBe(lastModified);
            expect(body).toEqual(!conditional && method === "GET" ? assetBody : Buffer.alloc(0));
          }
        }
      },
    );

    it("keeps versioned documents revalidating and missing public files uncached", async () => {
      const document = await requestAsset(`${baseUrl}/index.html?v=fixture-build`, method, {});
      expect(document.response.statusCode).toBe(200);
      expect(document.response.headers["cache-control"]).toBe("no-cache");
      if (method === "GET") {
        const html = document.body.toString();
        expect(html).toContain(`<script>const fragment = 'href="unfinished';</script>`);
        expect(html).toContain(`src="${basePath}/assets/app-fixture.js"`);
        expect(html).toContain(`href="${basePath}/assets/app.css"`);
        expect(html).not.toContain("source-build");
        expect(html.includes('data-openclaw-control-ui-build-id="fixture-build"')).toBe(
          kind === "bundled",
        );
        const version = kind === "bundled" ? "?v=fixture-build" : "";
        for (const icon of ["favicon.svg", "favicon-32.png"]) {
          expect(html).toContain(`href="${basePath}/${icon}${version}"`);
        }
      }
      for (const asset of ["/themes/missing.css?v=fixture-build", "/assets/missing-A1234567.js"]) {
        const missing = await requestAsset(`${baseUrl}${asset}`, method);
        expect(missing.response.statusCode).toBe(404);
        expect(missing.response.headers["cache-control"]).toBe("no-store");
      }
    });

    it.each(conditionalCases)("%s", async (_name, headers, status) => {
      const { response, body } = await requestAsset(assetUrl, method, headers);

      if (Array.isArray(headers["If-Modified-Since"])) {
        expect(response.headers["x-test-if-modified-since-count"]).toBe("2");
      }
      expect(response.statusCode, `TZ=${process.env.TZ ?? "system"}`).toBe(status);
      expect(response.headers).toMatchObject({
        "last-modified": lastModified,
        "cache-control": cacheControl,
        vary: "Accept-Encoding",
      });
      expect(response.headers.etag).toBeUndefined();
      expect(response.headers["content-length"]).toBe(
        status === 304 ? undefined : String(assetBody.length),
      );
      expect(body).toEqual(status === 200 && method === "GET" ? assetBody : Buffer.alloc(0));
    });

    it("rejects unacceptable encodings before evaluating conditional headers", async () => {
      const { response, body } = await requestAsset(assetUrl, method, {
        "If-None-Match": "*",
        "If-Modified-Since": laterModifiedSince,
        "Accept-Encoding": "identity;q=0, *;q=0",
      });

      expect(response.statusCode).toBe(406);
      expect(response.headers).toMatchObject({
        "cache-control": "no-store",
        vary: "Accept-Encoding",
        "content-length": String(Buffer.byteLength("Not Acceptable")),
      });
      expect(response.headers["last-modified"]).toBeUndefined();
      expect(response.headers.etag).toBeUndefined();
      expect(body.toString()).toBe(method === "GET" ? "Not Acceptable" : "");
    });
  });
});
