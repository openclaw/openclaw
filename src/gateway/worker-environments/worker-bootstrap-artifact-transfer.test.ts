import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import * as tar from "tar/raw";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../../test/helpers/gateway-integration-fixtures.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { createGatewayAuthRateLimiter, type AuthRateLimiter } from "../auth-rate-limit.js";
import {
  classifyWorkerBootstrapArtifactTransferPath,
  WORKER_BOOTSTRAP_ARTIFACT_TRANSFER_PATH,
} from "../gateway-http-route-contracts.js";
import {
  createArtifactTransferHttpCallback,
  handleArtifactTransferHttpRequest,
} from "./artifact-transfer-http.js";
import type { ArtifactTransferCapability } from "./artifact-transfer-service.js";
import { createWorkerBootstrapArtifactTransferService } from "./worker-bootstrap-artifact-transfer-service.js";

let root: string;
let origin: string;
let server: http.Server;
let authorized: boolean;
let service: ReturnType<typeof createWorkerBootstrapArtifactTransferService>;
let rateLimiter: AuthRateLimiter | undefined;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), "openclaw-bootstrap-wire-"));
  authorized = true;
  service = createWorkerBootstrapArtifactTransferService();
  const callback = createArtifactTransferHttpCallback(service);
  server = http.createServer((req, res) => {
    void handleArtifactTransferHttpRequest({
      classifyPath: classifyWorkerBootstrapArtifactTransferPath,
      routePrefix: `${WORKER_BOOTSTRAP_ARTIFACT_TRANSFER_PATH}/artifacts/`,
      req,
      res,
      clientIp: "127.0.0.1",
      callback,
      rateLimiter,
    })
      .then((handled) => {
        if (!handled) {
          res.writeHead(418).end();
        }
      })
      .catch((error: unknown) => res.destroy(error as Error));
  });
  origin = await listenLoopback(server);
});

afterEach(async () => {
  service.closeAll();
  await closeHttpServer(server);
  rateLimiter?.dispose();
  rateLimiter = undefined;
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function prepare(contents: string | Buffer = "source-runtime") {
  const artifact = {
    tarballPath: path.join(root, "runtime.tgz"),
    tarballSha256: createHash("sha256").update(contents).digest("hex"),
    tarballBytes: Buffer.byteLength(contents),
  };
  await fs.writeFile(artifact.tarballPath, contents);
  const receipt = service.prepare({
    artifact,
    isAuthorized: () => authorized,
  });
  return {
    artifact,
    url: `${origin}/__openclaw__/worker-bootstrap/artifacts/${artifact.tarballSha256}`,
    headers: { authorization: `Bearer ${receipt.token}` },
  };
}

async function expectNotFound(response: Response) {
  expect(response.status).toBe(404);
  await expect(response.json()).resolves.toEqual({ error: "not_found" });
}

it("rejects an empty archive before granting download authority", async () => {
  await expect(prepare("")).rejects.toThrow("Worker artifact archive is invalid");
});

it("delivers an artifact only on its digest route with a header bearer", async () => {
  const { artifact, url, headers } = await prepare();
  for (const rejectedUrl of [
    url.replace(artifact.tarballSha256, "a".repeat(64)),
    `${url}?token=not-a-header`,
    `${origin}/__openclaw__/worker-bootstrap/other`,
  ]) {
    const response = await fetch(rejectedUrl, { headers });
    expect(response.headers.get("cache-control")).toBe("no-store");
    await expectNotFound(response);
  }
  expect((await fetch(url)).status).toBe(404);
  const response = await fetch(url, { headers });
  expect(response.status).toBe(200);
  expect(response.headers.get("x-openclaw-content-sha256")).toBe(artifact.tarballSha256);
  expect(response.headers.get("content-length")).toBe(String(artifact.tarballBytes));
  await expect(response.text()).resolves.toBe("source-runtime");
  expect((await fetch(`${origin}/__openclaw__/worker-bootstrap-other`)).status).toBe(418);
});

it.each(["gzip", "zstd"])(
  "serves a pinned inventory and resumable %s file archive under the same grant",
  async (compression) => {
    const pack = new tar.Pack({ gzip: true, noMtime: true, portable: true });
    const archive = buffer(pack);
    pack.add(
      new tar.WriteEntry(
        { path: "package/retained.txt", size: 8, mode: 0o644, type: "File" },
        Buffer.from("retained"),
      ),
    );
    pack.add(
      new tar.WriteEntry(
        { path: "package/changed.txt", size: 7, mode: 0o644, type: "File" },
        Buffer.from("changed"),
      ),
    );
    pack.end();
    const { url, headers } = await prepare(await archive);
    const progress = vi.fn<NonNullable<ArtifactTransferCapability["onProgress"]>>();
    const authorize = service.authorize.bind(service);
    vi.spyOn(service, "authorize").mockImplementation((request) => {
      const grant = authorize(request);
      if (grant) {
        grant.capability.onProgress = progress;
      }
      return grant;
    });
    const finish = service.finish.bind(service);
    const receive = async (init: RequestInit) => {
      const settled = Promise.withResolvers<void>();
      vi.spyOn(service, "finish").mockImplementationOnce((authorization) => {
        finish(authorization);
        settled.resolve();
      });
      const response = await fetch(url, init);
      const body = Buffer.from(await response.arrayBuffer());
      await settled.promise;
      return { response, body };
    };
    const manifestHeaders = { ...headers, "x-openclaw-artifact": "manifest" };
    expect((await fetch(url, { headers: { "x-openclaw-artifact": "manifest" } })).status).toBe(404);
    const { response, body: manifestBody } = await receive({ headers: manifestHeaders });
    expect(progress).toHaveBeenLastCalledWith(manifestBody.length, {
      representation: "manifest",
      totalBytes: manifestBody.length,
    });
    expect(response.headers.get("x-openclaw-content-sha256")).toBe(
      createHash("sha256").update(manifestBody).digest("hex"),
    );
    expect(JSON.parse(gunzipSync(manifestBody).toString("utf8"))).toEqual([
      {
        path: "package/retained.txt",
        size: 8,
        mode: process.platform === "win32" ? 0o700 : 0o644,
        sha256: createHash("sha256").update("retained").digest("hex"),
      },
      {
        path: "package/changed.txt",
        size: 7,
        mode: process.platform === "win32" ? 0o700 : 0o644,
        sha256: createHash("sha256").update("changed").digest("hex"),
      },
    ]);
    const request = {
      method: "POST",
      headers: {
        ...headers,
        "x-openclaw-artifact": "files",
        "x-openclaw-artifact-compression": compression,
        "content-type": "application/json",
      },
      body: JSON.stringify(Buffer.from([2]).toString("base64")),
    };
    const { response: selected, body: selectedBody } = await receive(request);
    expect(progress).toHaveBeenLastCalledWith(selectedBody.length, {
      representation: "files",
      totalBytes: selectedBody.length,
    });
    expect(selected.status).toBe(200);
    if (compression === "zstd") {
      expect(zstdDecompressSync(selectedBody).subarray(0, 19).toString()).toBe(
        "package/changed.txt",
      );
    }
    const entries: Array<{ path: string; data: string }> = [];
    await tar.list({
      input: selectedBody,
      async onEntry(entry) {
        entries.push({ path: entry.path, data: (await buffer(entry.body)).toString("utf8") });
      },
    });
    expect(entries).toEqual([{ path: "package/changed.txt", data: "changed" }]);
    const { response: resumed, body: resumedBody } = await receive({
      ...request,
      headers: { ...request.headers, range: "bytes=7-" },
    });
    expect(resumed.status).toBe(206);
    expect(resumed.headers.get("content-range")).toBe(
      `bytes 7-${selectedBody.length - 1}/${selectedBody.length}`,
    );
    expect(resumedBody).toEqual(selectedBody.subarray(7));
    expect(progress).toHaveBeenLastCalledWith(selectedBody.length, {
      representation: "files",
      totalBytes: selectedBody.length,
    });
    authorized = false;
    await expectNotFound(await fetch(url, request));
  },
);

it("rechecks the owner after opening the descriptor, before emitting bytes", async () => {
  const { url, headers } = await prepare();
  const open = fs.open;
  vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
    const handle = await open(...args);
    authorized = false;
    return handle;
  });
  await expectNotFound(await fetch(url, { headers }));
});

it("streams the verified descriptor even when the archive path is replaced", async () => {
  const { artifact, url, headers } = await prepare();
  const open = service.openFile.bind(service);
  vi.spyOn(service, "openFile").mockImplementationOnce(async (...args) => {
    const file = await open(...args);
    await fs.rename(artifact.tarballPath, path.join(root, "original.tgz"));
    await fs.writeFile(artifact.tarballPath, "different-data");
    return file;
  });
  const response = await fetch(url, { headers });
  expect(response.status).toBe(200);
  await expect(response.text()).resolves.toBe("source-runtime");
});

it.each(["missing", "symlink", "size"] as const)(
  "returns an opaque failure for a %s archive",
  async (change) => {
    const { artifact, url, headers } = await prepare();
    if (change === "size") {
      await fs.writeFile(artifact.tarballPath, "changed");
    } else {
      await fs.rename(artifact.tarballPath, path.join(root, "original.tgz"));
      if (change === "symlink") {
        await fs.symlink(path.join(root, "original.tgz"), artifact.tarballPath);
      }
    }
    await expectNotFound(await fetch(url, { headers }));
  },
);

it("shares the transfer authentication rate limit without exposing artifact presence", async () => {
  const { url } = await prepare();
  rateLimiter = createGatewayAuthRateLimiter(
    { maxAttempts: 1, exemptLoopback: false },
    { scheduler: createTestGatewayScheduler() },
  );
  expect((await fetch(url)).status).toBe(404);
  const limited = await fetch(url);
  expect(limited.status).toBe(429);
  expect(limited.headers.get("cache-control")).toBe("no-store");
  expect(limited.headers.get("retry-after")).toBeTruthy();
  await expect(limited.json()).resolves.toEqual({ error: "rate_limited" });
});
