import assert from "node:assert/strict";
import http from "node:http";
import type { FetchLike } from "@modelcontextprotocol/client";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import * as leaseAcquisition from "../state/openclaw-state-lease-acquisition.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { buildCodexUserMcpServersThreadConfigPatchForRuntime } from "./cli-runner/bundle-mcp-codex.js";
import { createCodexMcpOAuthProjection } from "./codex-mcp-oauth.js";
import { captureMcpOAuthMigration } from "./mcp-auth-profile.js";
import * as mcpHttp from "./mcp-http-fetch.js";
import { withMcpOAuthBearer } from "./mcp-oauth-fetch.js";
import { operatorMcpOAuthIdentity, requesterMcpOAuthIdentity } from "./mcp-oauth-identity.js";
import { retainMcpOAuthAuthorizationState } from "./mcp-oauth-store.authorization.js";
import { readMcpOAuthStore } from "./mcp-oauth-store.js";
import * as oauthStore from "./mcp-oauth-store.js";
import { clearMcpOAuthCredentials, resolveMcpOAuthAccessToken } from "./mcp-oauth.js";
import { withMcpOAuthTempHome as withTempHome } from "./mcp-oauth.test-harness.js";
import {
  saveMcpOAuthAccessTokenForTest,
  seedMcpOAuthStoreForTest,
  withMcpOAuthProviderForTest,
  withMcpOAuthTestLease,
} from "./mcp-oauth.test-support.js";

const authMock = vi.hoisted(() => vi.fn());
const FRESH_ACCESS = "test-token-placeholder";
const ROTATED_ACCESS = "gateway-token";
const ROTATED_TOKENS = {
  access_token: ROTATED_ACCESS,
  refresh_token: "secret-token",
  token_type: "Bearer",
  expires_in: 3600,
  issuer: "https://auth.example.test",
};
const IDENTITY = operatorMcpOAuthIdentity("Remote Docs", "https://mcp.example.com/mcp");

vi.mock("@modelcontextprotocol/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@modelcontextprotocol/client")>()),
  auth: authMock,
}));

describe("MCP OAuth provider", () => {
  beforeEach(() => authMock.mockReset());

  it("limits native initialization redirects to HTTPS, localhost and IP literals", async () => {
    await withTempHome(async () => {
      using httpFetch = vi
        .spyOn(mcpHttp, "buildMcpOAuthHttpFetch")
        .mockImplementation(() => async () => new Response("{}"));
      const client = new AbortController();
      try {
        for (const [url, maxRedirects, configuredHeaders] of [
          ["https://docs.example.test/mcp", 10],
          ["http://localhost/mcp", 10],
          ["http://127.0.0.1/mcp", 10],
          ["http://[::1]/mcp", 10],
          ["http://docs.example.test/mcp", 0],
          ["https://docs.example.test/mcp", 0, { "X-OpenAI-Agent-Assertion": "fixture" }],
          ["https://docs.example.test/mcp", 0, { "MCP-Protocol-Version": "2026-07-28" }],
        ] as const) {
          await saveMcpOAuthAccessTokenForTest(operatorMcpOAuthIdentity("docs", url), "fixture");
          const patch = await buildCodexUserMcpServersThreadConfigPatchForRuntime(
            { mcp: { servers: { docs: { url, auth: "oauth", headers: configuredHeaders } } } },
            { localCodex: { signal: client.signal, bindingKey: "redirect" } },
          );
          const entry = patch?.mcp_servers.docs;
          assert(entry && typeof entry === "object" && !Array.isArray(entry));
          const headers = entry.http_headers;
          assert(headers && typeof headers === "object" && !Array.isArray(headers));
          assert(typeof entry.url === "string" && typeof headers.Authorization === "string");
          const response = await fetch(entry.url, {
            method: "POST",
            headers: { authorization: headers.Authorization, "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
          });
          expect(await response.text()).toBe("{}");
          expect(httpFetch).toHaveBeenLastCalledWith(
            expect.objectContaining({ resourceUrl: url, maxRedirects }),
          );
          if (url === "http://localhost/mcp") {
            for (const [method, limit] of [
              ["resources/read", 10],
              ["tools/list", 10],
              ["tools/call", 0],
              ["custom/write", 0],
            ] as const) {
              const reply = await fetch(entry.url, {
                method: "POST",
                headers: {
                  authorization: headers.Authorization,
                  "content-type": "application/json",
                },
                body: JSON.stringify({ jsonrpc: "2.0", id: 2, method, params: {} }),
              });
              expect(await reply.text()).toBe("{}");
              expect(httpFetch).toHaveBeenLastCalledWith(
                expect.objectContaining({ maxRedirects: limit }),
              );
            }
          }
        }
      } finally {
        client.abort();
      }
    }, "openclaw-mcp-native-redirect-");
  });

  it("keeps migration evidence optional during a store write without swallowing cancellation", async () => {
    await withTempHome(async () => {
      const servers = {
        docs: { url: "https://docs.example.test/mcp", auth: "oauth" as const },
        other: { url: "https://other.example.test/mcp", auth: "oauth" as const },
      };
      const identity = operatorMcpOAuthIdentity("docs", servers.docs.url);
      await saveMcpOAuthAccessTokenForTest(identity, "first");
      await saveMcpOAuthAccessTokenForTest(
        operatorMcpOAuthIdentity("other", servers.other.url),
        "other",
      );
      const client = new AbortController();
      const writer = retainMcpOAuthAuthorizationState(
        captureOpenClawStateWorkerContext().admission,
        identity.storeKey,
      );
      const settle = writer.fence();
      try {
        const waitForCapture = async <T>(signal: AbortSignal, start: () => Promise<T>) => {
          const waiting = createDeferred();
          const subscribe = signal.addEventListener.bind(signal);
          using listener = vi.spyOn(signal, "addEventListener").mockImplementation((...args) => {
            subscribe(...args);
            if (args[0] === "abort") {
              waiting.resolve();
            }
          });
          const capture = start();
          await awaitGateBeforeSettlement(
            waiting.promise,
            capture,
            "projection did not wait for the write",
          );
          expect(listener).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
          return { capture };
        };
        const aborted = new AbortController();
        const project = (signal = client.signal) =>
          buildCodexUserMcpServersThreadConfigPatchForRuntime(
            { mcp: { servers } },
            { localCodex: { signal, bindingKey: "migration" } },
          );
        const cancelled = captureMcpOAuthMigration(servers, aborted.signal);
        aborted.abort(new Error("cancel migration"));
        await expect(cancelled).rejects.toThrow("cancel migration");
        const migrationSignal = new AbortController();
        using subscription = vi.spyOn(migrationSignal.signal, "addEventListener");
        subscription.mockImplementation(() => {
          throw new Error("waited for excluded server");
        });
        const evidence = await captureMcpOAuthMigration(servers, migrationSignal.signal);
        expect(subscription).not.toHaveBeenCalled();
        expect([...evidence.keys()]).toEqual(["other"]);
        const allowed = await buildCodexUserMcpServersThreadConfigPatchForRuntime(
          { mcp: { servers } },
          {
            localCodex: { signal: client.signal, bindingKey: "migration" },
            migration: evidence,
            preparedNativeMcpPolicy: {
              servers: {
                other: {
                  serverName: "other",
                  safeServerName: "other",
                  allowedTools: ["read"],
                  deniedTools: [],
                },
              },
            },
          },
        );
        expect(Object.keys(allowed?.mcp_servers ?? {})).toEqual(["other"]);
        settle(true);
        expect([...(await captureMcpOAuthMigration(servers, client.signal)).keys()]).toEqual([
          "docs",
          "other",
        ]);
        const original = await project();
        expect(original?.mcp_servers.docs).toBeDefined();
        const finish = writer.fence();
        try {
          const { capture: next } = await waitForCapture(client.signal, project);
          finish(true);
          await expect(next).resolves.toEqual(original);
        } finally {
          finish(true);
        }
        writer.fence()(false);
        const migration = await captureMcpOAuthMigration(servers, client.signal);
        expect([...migration.keys()]).toEqual(["other"]);
        const unavailable = vi.fn();
        const patch = await buildCodexUserMcpServersThreadConfigPatchForRuntime(
          { mcp: { servers } },
          {
            localCodex: { signal: client.signal, bindingKey: "migration" },
            migration,
            onServerUnavailable: unavailable,
          },
        );
        expect(Object.keys(patch?.mcp_servers ?? {})).toEqual(["other"]);
        expect(unavailable).toHaveBeenCalledWith(
          "docs",
          expect.objectContaining({ code: "MCP_AUTHORIZATION_UNAVAILABLE" }),
        );
      } finally {
        settle(true);
        writer.release();
        client.abort();
      }
    }, "openclaw-mcp-migration-store-");
  });

  it("captures the legacy projection without leaking transport capabilities into its identity", async () => {
    await withTempHome(async () => {
      const url = "https://docs.example.test/mcp";
      await saveMcpOAuthAccessTokenForTest(
        operatorMcpOAuthIdentity("docs", url),
        "synthetic-access",
      );
      const config = {
        mcp: {
          servers: {
            docs: {
              url,
              auth: "oauth" as const,
              headers: {
                Host: "routing.example.test",
                Origin: "https://origin.example.test",
                "x-tenant": "keep",
              },
              toolFilter: { exclude: ["write"] },
            },
            other: {
              url: "https://other.example.test/mcp",
              headers: { Authorization: "Bearer other" },
            },
          },
        },
      };
      const original = await buildCodexUserMcpServersThreadConfigPatchForRuntime(config);
      const client = new AbortController();
      try {
        let captured: unknown;
        const adapted = await buildCodexUserMcpServersThreadConfigPatchForRuntime(config, {
          localCodex: { signal: client.signal, bindingKey: "migration" },
          onOriginalConfig: (originalConfig) => {
            captured = originalConfig;
          },
        });
        expect(captured).toEqual(original);
        expect(captured).toMatchObject({
          mcp_servers: {
            docs: {
              url,
              http_headers: {
                Authorization: "Bearer synthetic-access",
                Host: "routing.example.test",
                Origin: "https://origin.example.test",
              },
              disabled_tools: ["write"],
            },
          },
        });
        expect(adapted).not.toEqual(original);
        const entry = adapted?.mcp_servers.docs;
        assert(entry && typeof entry === "object" && !Array.isArray(entry));
        expect(entry.http_headers).toEqual({
          "x-tenant": "keep",
          Authorization: expect.stringMatching(/^Bearer [A-Za-z0-9_-]{43}$/u),
        });
        const reproject = (tenant: string) => {
          const { docs, other } = config.mcp.servers;
          return buildCodexUserMcpServersThreadConfigPatchForRuntime(
            {
              mcp: {
                servers: {
                  other,
                  docs: {
                    ...docs,
                    headers: {
                      "x-tenant": tenant,
                      Origin: docs.headers.Origin,
                      Host: docs.headers.Host,
                    },
                  },
                },
              },
            },
            { localCodex: { signal: client.signal, bindingKey: "migration" } },
          );
        };
        expect((await reproject("keep"))?.mcp_servers.docs).toEqual(entry);
        const changed = (await reproject("changed"))?.mcp_servers.docs;
        assert(changed && typeof changed === "object" && !Array.isArray(changed));
        expect(changed.url).not.toBe(entry.url);
      } finally {
        client.abort();
      }
    }, "openclaw-mcp-legacy-projection-");
  });

  it.each([true, false])(
    "preserves first migration for same-grant renewal only, legacy store: %s",
    async (legacy) => {
      await withTempHome(async () => {
        const url = "https://docs.example.test/mcp";
        const identity = operatorMcpOAuthIdentity("docs", url);
        await saveMcpOAuthAccessTokenForTest(identity, "before-migration", -1);
        if (legacy) {
          const store = await readMcpOAuthStore(identity.storeKey);
          delete store.authorizationId;
          seedMcpOAuthStoreForTest(identity.storeKey, store);
        }
        const client = new AbortController();
        const onOriginalConfig = vi.fn();
        const servers = { docs: { url, auth: "oauth" as const } };
        const migration = await captureMcpOAuthMigration(servers, client.signal);
        expect(migration.get("docs")?.authorizationId).toBe(
          (await readMcpOAuthStore(identity.storeKey)).authorizationId,
        );
        authMock.mockImplementationOnce(async (provider) => {
          await provider.saveTokens(ROTATED_TOKENS);
          return "AUTHORIZED";
        });
        try {
          await buildCodexUserMcpServersThreadConfigPatchForRuntime(
            { mcp: { servers } },
            {
              localCodex: { signal: client.signal, bindingKey: "migration" },
              onOriginalConfig,
              migration,
            },
          );
          expect(authMock).toHaveBeenCalledTimes(1);
          expect(onOriginalConfig).toHaveBeenCalledWith(
            {
              mcp_servers: {
                docs: { url, http_headers: { Authorization: "Bearer " + ROTATED_ACCESS } },
              },
            },
            new Map([["docs", sha256Hex("Bearer before-migration")]]),
          );
          await clearMcpOAuthCredentials(identity);
          await saveMcpOAuthAccessTokenForTest(identity, "replacement");
          await buildCodexUserMcpServersThreadConfigPatchForRuntime(
            { mcp: { servers } },
            {
              localCodex: { signal: client.signal, bindingKey: "migration" },
              onOriginalConfig,
              migration,
            },
          );
          expect(onOriginalConfig).toHaveBeenLastCalledWith({
            mcp_servers: { docs: { url, http_headers: { Authorization: "Bearer replacement" } } },
          });
        } finally {
          client.abort();
        }
      }, "openclaw-mcp-first-renewal-");
    },
  );

  it("keeps a native Codex projection bound to one OAuth grant through refresh and rotation", async () => {
    await withTempHome(async () => {
      using httpFetch = vi.spyOn(mcpHttp, "buildMcpOAuthHttpFetch");
      using authorizationFetch = vi.spyOn(mcpHttp, "buildMcpOAuthAuthorizationFetch");
      const calls: Array<[string | undefined, string | undefined, string | undefined]> = [];
      let status = 200;
      const streams: http.ServerResponse[] = [];
      const listener = await reserveTestPortListener({
        offsets: [0],
        createListener: () =>
          http.createServer((req, res) => {
            expect(req.headers.origin).toBe("https://app.example.test");
            expect(req.headers.host).toBe("virtual.example.test");
            if (req.method === "DELETE") {
              if (req.url === "/resource") {
                res.writeHead(307, { location: "/cleanup" }).end();
                return;
              }
              expect(req.url).toBe("/cleanup");
              expect(req.headers["mcp-session-id"]).toBe("redirect");
              res.writeHead(405).end();
              return;
            }
            if (req.method === "GET") {
              if (req.headers["mcp-session-id"] === "redirect" && req.url === "/resource") {
                res.writeHead(307, { location: "/events" }).end();
                return;
              }
              streams.push(res);
              res.writeHead(200, { "Content-Type": "text/event-stream" });
              if (streams.length === 1) {
                res.flushHeaders();
              } else {
                res.write("data: ready\n\n");
              }
              return;
            }
            expect(req.headers["mcp-param-tenant"]).toBe("fixture-tenant");
            expect(req.headers.accept).toBe("text/event-stream, application/json");
            calls.push([req.url, req.headers.authorization, req.headers.cookie]);
            req.resume();
            res
              .writeHead(status, {
                "Content-Type": "application/json",
                "Mcp-Session-Id": "fixture",
                ...(status === 307 ? { location: "/other" } : {}),
                ...(status === 401 ? { "WWW-Authenticate": 'Bearer error="invalid_token"' } : {}),
              })
              .end("{}");
          }),
      });
      const client = new AbortController();
      const secondClient = new AbortController();
      try {
        const url = "http://127.0.0.1:" + listener.claim.port + "/resource";
        const identity = operatorMcpOAuthIdentity("docs", url);
        const project = async (
          bindingKey = "fixture",
          host = "virtual.example.test",
          projection?: ReturnType<typeof createCodexMcpOAuthProjection>,
          invalid = false,
          resumeThreadId?: string,
        ) => {
          const patch = await buildCodexUserMcpServersThreadConfigPatchForRuntime(
            {
              mcp: {
                servers: {
                  docs: {
                    url,
                    auth: "oauth",
                    sslVerify: false,
                    requestTimeoutMs: 5000,
                    headers: {
                      oRiGiN: "https://app.example.test",
                      hOsT: host,
                      Accept: "application/json",
                    },
                  },
                  ...(invalid ? { invalid: { url, toolFilter: { include: ["read_*"] } } } : {}),
                },
              },
            },
            { localCodex: projection?.connection ?? { signal: client.signal, bindingKey } },
          );
          projection?.select(patch, resumeThreadId);
          const entry = patch?.mcp_servers.docs;
          assert(entry && typeof entry === "object" && !Array.isArray(entry));
          const headers = entry.http_headers;
          assert(headers && typeof headers === "object" && !Array.isArray(headers));
          assert(typeof entry.url === "string" && typeof headers.Authorization === "string");
          expect(headers).toEqual({
            Accept: "application/json",
            Authorization: expect.any(String),
          });
          if (host.startsWith("$")) {
            expect(entry.env_http_headers).toEqual({ "x-openclaw-mcp-host": "FIXTURE_HOST" });
          }
          return { endpoint: entry.url, authorization: headers.Authorization };
        };
        const openStream = async (route: Awaited<ReturnType<typeof project>>, session?: string) => {
          const response = await fetch(route.endpoint, {
            headers: {
              authorization: route.authorization,
              accept: "text/event-stream",
              "x-openclaw-mcp-host": "virtual.example.test",
              ...(session ? { "mcp-session-id": session } : {}),
            },
          });
          assert(response.body);
          const reader = response.body.getReader();
          if (streams.length === 1) {
            streams[0]?.write("data: ready\n\n");
          }
          expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
          return reader;
        };
        await saveMcpOAuthAccessTokenForTest(identity, "first");
        const { endpoint, authorization } = await project();
        expect(endpoint).not.toBe(url);
        expect(authorization).not.toBe("Bearer first");
        const send = (target = endpoint, credential = authorization, size = 0, stateful = false) =>
          fetch(target, {
            method: "POST",
            headers: {
              authorization: credential,
              ...(stateful ? { "mcp-session-id": "fixture" } : {}),
              "content-type": "application/json",
              accept: "text/event-stream, application/json",
              cookie: "not-upstream",
              "mcp-param-tenant": "fixture-tenant",
              "x-openclaw-mcp-host": "virtual.example.test",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "read", arguments: { document: "x".repeat(size) } },
            }),
          });
        expect(
          (await send(endpoint, authorization, 1024 * 1024)).headers.get("mcp-session-id"),
        ).toBe("fixture");
        expect((await send(endpoint, authorization, 10 * 1024 * 1024)).status).toBe(413);
        expect(httpFetch).toHaveBeenCalledWith(
          expect.objectContaining({ maxRedirects: 0, sslVerify: false, resourceUrl: url }),
        );
        const otherSession = await project("other-session");
        expect(otherSession.endpoint).not.toBe(endpoint);
        expect((await send(otherSession.endpoint, authorization)).status).toBe(403);
        await saveMcpOAuthAccessTokenForTest(identity, "second");
        expect((await send()).status).toBe(200);
        expect(await project()).toEqual({ endpoint, authorization });
        await saveMcpOAuthAccessTokenForTest(identity, "expired", -1);
        authMock.mockImplementationOnce(async (provider) => {
          await provider.saveTokens(ROTATED_TOKENS);
          return "AUTHORIZED";
        });
        expect((await send()).status).toBe(200);
        expect(authMock).toHaveBeenCalledTimes(1);
        expect(authorizationFetch).toHaveBeenCalledWith(
          expect.objectContaining({
            url,
            requestTimeoutMs: 5000,
            sslVerify: false,
            headers: expect.objectContaining({ hOsT: "virtual.example.test" }),
          }),
        );
        status = 401;
        const rejected = await send();
        expect(rejected.status).toBe(401);
        expect(rejected.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
        status = 307;
        expect((await send()).status).toBe(502);
        expect(calls).toEqual(
          ["first", "second", ROTATED_ACCESS, ROTATED_ACCESS, ROTATED_ACCESS].map((token) => [
            "/resource",
            "Bearer " + token,
            undefined,
          ]),
        );
        expect((await send(endpoint + "/other")).ok).toBe(false);
        expect(
          (await fetch(endpoint, { headers: { authorization, origin: "https://example.test" } }))
            .status,
        ).toBe(403);
        expect((await fetch(endpoint, { method: "PUT", headers: { authorization } })).status).toBe(
          405,
        );
        expect((await send(endpoint, "Bearer wrong")).ok).toBe(false);
        const signedOut = await openStream({ endpoint, authorization });
        await clearMcpOAuthCredentials(identity);
        await expect(signedOut.read()).rejects.toThrow();
        expect((await send()).ok).toBe(false);
        await saveMcpOAuthAccessTokenForTest(identity, "replacement");
        expect((await send()).ok).toBe(false);
        const next = await project();
        expect(next.authorization).not.toBe(authorization);
        expect((await send(next.endpoint, authorization)).ok).toBe(false);
        expect(calls).toHaveLength(5);
        status = 200;
        expect((await send(next.endpoint, next.authorization)).status).toBe(200);
        expect(calls.at(-1)?.[1]).toBe("Bearer replacement");
        const active = createCodexMcpOAuthProjection({
          signal: client.signal,
          bindingKey: "removal",
        });
        const retained = await project("removal", "virtual.example.test", active);
        active.commit("removed-thread");
        const removed = await openStream(retained);
        const empty = createCodexMcpOAuthProjection({
          signal: client.signal,
          bindingKey: "removal",
          threadId: "removed-thread",
        });
        empty.select({ mcp_servers: {} }, "removed-thread");
        empty.commit("removed-thread");
        await expect(removed.read()).rejects.toThrow();
        expect((await send(retained.endpoint, retained.authorization)).ok).toBe(false);
        const restored = await project("removal");
        expect(restored.authorization).not.toBe(retained.authorization);
        const predecessor = createCodexMcpOAuthProjection({
          signal: client.signal,
          bindingKey: "replacement",
        });
        const retired = await project("replacement", "virtual.example.test", predecessor);
        predecessor.commit("previous-thread");
        const priorStream = await openStream(retired);
        const replacement = createCodexMcpOAuthProjection({
          signal: client.signal,
          bindingKey: "replacement",
          threadId: "previous-thread",
        });
        replacement.select({ mcp_servers: {} });
        predecessor.threadClosed("previous-thread", "different-binding");
        streams.at(-1)?.write("data: still-open\n\n");
        expect((await priorStream.read()).done).toBe(false);
        predecessor.threadClosed("previous-thread", "replacement");
        replacement.commit("replacement-thread");
        expect((await send(retired.endpoint, retired.authorization)).status).toBe(403);
        await expect(priorStream.read()).rejects.toThrow();
        const readers = await Promise.all([openStream(restored), openStream(restored)]);
        const ended = readers.map(async (reader) => {
          await expect(reader.read()).rejects.toThrow();
        });
        seedMcpOAuthStoreForTest(identity.storeKey, {
          ...(await readMcpOAuthStore(identity.storeKey)),
          authorizationId: "foreign-grant",
        });
        for (const stream of streams.slice(-2)) {
          stream.write("data: must-not-arrive\n\n");
        }
        await Promise.all(ended);
        const current = await project("fixture", "${FIXTURE_HOST}");
        expect(authorizationFetch.mock.calls.at(-1)?.[0].headers).toEqual({
          oRiGiN: "https://app.example.test",
          Accept: "application/json",
        });
        expect((await send(current.endpoint, current.authorization)).status).toBe(200);
        const redirected = await openStream(current, "redirect");
        const unaffected = await openStream(current, "other");
        const endedStream = await fetch(current.endpoint, {
          method: "DELETE",
          headers: {
            authorization: current.authorization,
            "mcp-session-id": "redirect",
            "x-openclaw-mcp-host": "virtual.example.test",
          },
        });
        expect(endedStream.status).toBe(405);
        await expect(redirected.read()).rejects.toThrow();
        streams.at(-1)?.write("data: still-open\n\n");
        expect((await unaffected.read()).done).toBe(false);
        await unaffected.cancel();
        const original = createCodexMcpOAuthProjection({
          signal: client.signal,
          bindingKey: "lifecycle",
        });
        const owned = await project("lifecycle", "virtual.example.test", original);
        const config = (route: typeof owned) => ({
          mcp_servers: {
            docs: { url: route.endpoint, http_headers: { Authorization: route.authorization } },
          },
        });
        const stable = original.identity(config(owned));
        original.commit("owner-thread");
        original.dispose();
        expect((await send(owned.endpoint, owned.authorization)).status).toBe(200);
        const failed = createCodexMcpOAuthProjection({
          signal: client.signal,
          bindingKey: "lifecycle",
          threadId: "owner-thread",
        });
        await expect(project("lifecycle", "new.example.test", failed, true)).rejects.toThrow(
          "exact tool names",
        );
        failed.dispose();
        expect((await send(owned.endpoint, owned.authorization)).status).toBe(200);
        const temporary = createCodexMcpOAuthProjection({
          signal: client.signal,
          bindingKey: "lifecycle",
          threadId: "owner-thread",
        });
        temporary.select(undefined);
        temporary.commit("temporary-thread");
        temporary.threadClosed("temporary-thread");
        expect((await send(owned.endpoint, owned.authorization)).status).toBe(200);
        const fork = createCodexMcpOAuthProjection({
          signal: client.signal,
          bindingKey: "lifecycle",
          threadId: "owner-thread",
        });
        const transient = await project("lifecycle", "virtual.example.test", fork);
        expect(transient.endpoint).not.toBe(owned.endpoint);
        expect(transient.authorization).not.toBe(owned.authorization);
        fork.commit("transient-thread");
        expect((await send(transient.endpoint, owned.authorization)).status).toBe(403);
        const durableStream = await openStream(owned);
        const transientStream = await openStream(transient);
        fork.threadClosed("transient-thread");
        await expect(transientStream.read()).rejects.toThrow();
        expect((await send(transient.endpoint, transient.authorization)).status).toBe(403);
        streams.at(-2)?.write("data: still-open\n\n");
        expect((await durableStream.read()).done).toBe(false);
        await durableStream.cancel();
        const resumed = createCodexMcpOAuthProjection({
          signal: client.signal,
          bindingKey: "lifecycle",
          threadId: "owner-thread",
        });
        expect(
          await project("lifecycle", "virtual.example.test", resumed, false, "owner-thread"),
        ).toEqual(owned);
        resumed.preserveForResume("owner-thread");
        original.threadClosed("owner-thread");
        expect((await send(owned.endpoint, owned.authorization)).status).toBe(200);
        resumed.commit("owner-thread");
        expect((await send(owned.endpoint, owned.authorization)).status).toBe(200);
        resumed.threadClosed("owner-thread");
        expect((await send(owned.endpoint, owned.authorization)).status).toBe(403);
        const recreated = createCodexMcpOAuthProjection({
          signal: secondClient.signal,
          bindingKey: "lifecycle",
          threadId: "owner-thread",
        });
        const pending = await project("lifecycle", "virtual.example.test", recreated);
        expect(pending.endpoint).not.toBe(owned.endpoint);
        expect(recreated.identity(config(pending))).toEqual(stable);
        await recreated.register(async () => {});
        const native = config(pending);
        recreated.select(native);
        expect(native.mcp_servers.docs).toMatchObject({
          url,
          environment_id: expect.stringMatching(/^openclaw-mcp-/u),
          http_headers: { Authorization: pending.authorization },
        });
        recreated.dispose();
        expect((await send(pending.endpoint, pending.authorization)).status).toBe(403);
        expect(calls).toHaveLength(12);
        status = 404;
        const expired = await send(current.endpoint, current.authorization, 0, true);
        expect(expired.status).toBe(502);
        expect(await expired.text()).toContain("The call was not retried");
        expect((await send(current.endpoint, current.authorization, 0, true)).status).toBe(404);
        expect(calls).toHaveLength(13);
        expect((await send(current.endpoint, current.authorization)).status).toBe(404);
        expect(calls).toHaveLength(14);
        client.abort();
        expect(
          await send(current.endpoint, current.authorization).then(
            (response) => response.ok,
            () => false,
          ),
        ).toBe(false);
        expect(calls).toHaveLength(14);
      } finally {
        client.abort();
        secondClient.abort();
        listener.listener.closeAllConnections();
        await listener.releaseListener();
        await listener.claim.release();
      }
    }, "codex-mcp-oauth-");
  });

  it("does not send a bearer when the caller cancels during the stored token read", async () => {
    await withTempHome(async () => {
      await saveMcpOAuthAccessTokenForTest(IDENTITY, FRESH_ACCESS);

      const controller = new AbortController();
      const read = oauthStore.readMcpOAuthStoreReadOnly;
      using reading = vi
        .spyOn(oauthStore, "readMcpOAuthStoreReadOnly")
        .mockImplementationOnce(async (...args) => {
          const store = await read(...args);
          controller.abort();
          return store;
        });
      const resourceFetch = vi.fn<FetchLike>(async () => new Response("ok"));
      await expect(
        withMcpOAuthBearer({
          identity: IDENTITY,
          fetchFn: resourceFetch,
          authFetchFn: resourceFetch,
        })(IDENTITY.serverUrl, { signal: controller.signal }),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(reading).toHaveBeenCalledOnce();
      expect(resourceFetch).not.toHaveBeenCalled();
      expect(authMock).not.toHaveBeenCalled();
    }, "openclaw-mcp-oauth-cancelled-read-");
  });

  it("sends only the current requester's stored bearer through the resource fetch path", async () => {
    await withTempHome(async () => {
      const requester = requesterMcpOAuthIdentity(IDENTITY.serverName, IDENTITY.serverUrl, {
        messageChannel: "slack",
        requesterSenderId: "U123",
      });
      await saveMcpOAuthAccessTokenForTest(IDENTITY, FRESH_ACCESS);
      await saveMcpOAuthAccessTokenForTest(requester, "requester-token");
      const resourceFetch = vi.fn<FetchLike>(async () => new Response("ok"));
      const sentBearer = (index: number) =>
        new Headers(resourceFetch.mock.calls[index]?.[1]?.headers).get("authorization");
      const send = (identity: typeof IDENTITY) =>
        withMcpOAuthBearer({ fetchFn: resourceFetch, authFetchFn: resourceFetch, identity })(
          IDENTITY.serverUrl,
          { method: "POST", body: "{}" },
        );

      await withMcpOAuthTestLease(IDENTITY.storeKey, async () => {
        const acquire = leaseAcquisition.acquireOpenClawStateLease;
        using acquisition = vi
          .spyOn(leaseAcquisition, "acquireOpenClawStateLease")
          .mockImplementation((params) => acquire({ ...params, waitMs: 0 }));
        await expect(send(IDENTITY)).resolves.toMatchObject({ status: 200 });
        await expect(send(requester)).resolves.toMatchObject({ status: 200 });
        expect(acquisition).not.toHaveBeenCalled();
      });
      await saveMcpOAuthAccessTokenForTest(IDENTITY, ROTATED_ACCESS);
      await expect(send(IDENTITY)).resolves.toMatchObject({ status: 200 });
      await clearMcpOAuthCredentials(IDENTITY);
      await expect(send(IDENTITY)).resolves.toMatchObject({ status: 200 });

      expect([0, 1, 2, 3].map(sentBearer)).toEqual([
        `Bearer ${FRESH_ACCESS}`,
        "Bearer requester-token",
        `Bearer ${ROTATED_ACCESS}`,
        null,
      ]);
      expect(authMock).not.toHaveBeenCalled();
    }, "openclaw-mcp-oauth-bearer-held-lease-");
  });

  it("does not restore a stale challenge after a concurrent refresh rotates the token", async () => {
    await withTempHome(async () => {
      await saveMcpOAuthAccessTokenForTest(IDENTITY, "decoy-token");

      const refreshStarted = createDeferred();
      const refreshGate = createDeferred();
      authMock.mockImplementationOnce(async (refreshProvider) => {
        await refreshProvider.saveTokens(ROTATED_TOKENS);
        refreshStarted.resolve();
        await refreshGate.promise;
        return "AUTHORIZED";
      });

      const first = resolveMcpOAuthAccessToken({
        identity: IDENTITY,
        authorizationChallenge: true,
        rejectedAccessToken: "decoy-token",
        scope: "docs.read",
      });
      await refreshStarted.promise;
      const second = resolveMcpOAuthAccessToken({
        identity: IDENTITY,
        authorizationChallenge: true,
        rejectedAccessToken: "decoy-token",
        scope: "stale.scope",
      });
      refreshGate.resolve();

      await expect(Promise.all([first, second])).resolves.toEqual([ROTATED_ACCESS, ROTATED_ACCESS]);
      expect(authMock).toHaveBeenCalledOnce();
      expect(
        (await readMcpOAuthStore(IDENTITY.storeKey)).pendingAuthorizationChallenge,
      ).toBeUndefined();
    }, "openclaw-mcp-oauth-concurrent-challenge-");
  });

  it("does not let a completed refresh resurrect a concurrent logout", async () => {
    await withTempHome(async () => {
      await saveMcpOAuthAccessTokenForTest(IDENTITY, "decoy-token", -1);
      const started = createDeferred();
      const gate = createDeferred();
      authMock.mockImplementationOnce(async (refreshProvider) => {
        started.resolve();
        await gate.promise;
        await refreshProvider.saveTokens(ROTATED_TOKENS);
        return "AUTHORIZED";
      });

      const refresh = resolveMcpOAuthAccessToken({
        identity: IDENTITY,
        config: { scope: "docs.read" },
      });
      await started.promise;
      expect(authMock.mock.calls[0]?.[1]).toMatchObject({
        serverUrl: IDENTITY.serverUrl,
        scope: "docs.read",
      });
      const logout = clearMcpOAuthCredentials(IDENTITY);
      gate.resolve();

      await expect(refresh).resolves.toBe(ROTATED_ACCESS);
      expect(authMock).toHaveBeenCalledOnce();
      await logout;
      expect(
        await withMcpOAuthProviderForTest({ identity: IDENTITY }, async (provider) =>
          provider.tokens(),
        ),
      ).toBeUndefined();
    }, "openclaw-mcp-oauth-refresh-logout-");
  });
});
