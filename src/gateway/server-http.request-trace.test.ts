import { writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  closeHttpServer,
  listenLoopback,
} from "../../test/helpers/gateway-integration-fixtures.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  getRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { registerDiagnosticTracePropagationBridge } from "../infra/diagnostic-trace-propagation.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import {
  AgentDatabaseAdmissionError,
  createAgentDatabaseInspectionRefusal,
  preparePendingAgentDatabase,
  recordAgentDatabaseAdmissions,
} from "../state/agent-database-admission.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { buildControlUiSessionEntryUrl } from "./control-ui-session-entry-path.js";
import { createHooksConfig } from "./hooks-test-helpers.js";
import { createGatewayHttpServer } from "./server-http.js";
import { AUTH_TOKEN } from "./server-http.test-harness.js";
import { createGatewayRequestContext } from "./server-request-context.js";
import { makeContextParams } from "./server-request-context.test-support.js";
import { createGatewayTestRegistry } from "./server/__tests__/test-utils.js";
import { createHooksRequestHandler } from "./server/hooks-request-handler.js";
import { createGatewayPluginRequestHandler } from "./server/plugins-http.js";
import { bindSessionRowProjection } from "./session-row-projection-access.js";
import { createSessionRowProjection } from "./session-row-projection.js";
import { createGatewayRuntimeStateForTest } from "./test-helpers.server-runtime-state.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const unhandledError = "[gateway-http] unhandled error in request handler:";
function spyError() {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  onTestFinished(() => spy.mockRestore());
  return spy;
}

function createServer(options: Partial<Parameters<typeof createGatewayHttpServer>[0]>) {
  return createGatewayHttpServer({
    clients: new Set(),
    controlUiEnabled: false,
    controlUiBasePath: "",
    resolvedAuth: { mode: "none", allowTailscale: false },
    getRuntimeConfig: () => ({}),
    handleHooksRequest: async () => false,
    ...options,
  });
}

async function listen(options: Parameters<typeof createServer>[0]): Promise<string> {
  const server = createServer(options);
  onTestFinished(() => closeHttpServer(server));
  return await listenLoopback(server);
}

function observeHttpSpanEnds() {
  const end = vi.fn();
  onTestFinished(
    registerDiagnosticTracePropagationBridge({
      resolveTraceContext: () => undefined,
      startGatewayHttpSpan: (_trace, _method, _scheme, route) => (status, failed) =>
        end(status, failed, route.template),
    }),
  );
  return end;
}

it("retains matched HTTP routes on plugin auth, hook transform and restart failures", async () => {
  const end = observeHttpSpanEnds();
  const hooks = createHooksConfig();
  hooks.basePath = "/private-hooks";
  const modulePath = join(tempDirs.make("hook-route-"), "transform.mjs");
  await writeFile(modulePath, 'export default () => { throw new Error("transform failed"); };');
  hooks.mappings.push({
    id: "trigger",
    matchPath: "private-trigger",
    action: "wake",
    transform: { modulePath },
  });
  const registry = createGatewayTestRegistry({
    httpRoutes: [
      {
        pluginId: "test",
        source: "fixture",
        path: "/private-exact",
        auth: "gateway",
        match: "exact",
        handler: () => false,
      },
      {
        pluginId: "test",
        source: "fixture",
        path: "/api/channels/private-prefix",
        auth: "gateway",
        match: "prefix",
        handler: () => false,
      },
    ],
  });
  const logHooks = createSubsystemLogger("test/hook-route");
  using warn = vi.spyOn(logHooks, "warn").mockImplementation(() => {});
  const hooksConfig = vi.fn(() => hooks);
  const runtime = await createGatewayRuntimeStateForTest(registry, {
    logHooks,
    resolvedAuth: AUTH_TOKEN,
    getResolvedAuth: () => AUTH_TOKEN,
    hooksConfig,
  });
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        runtime.wss.close(() => resolve());
      }),
  );
  const origin = await listenLoopback(runtime.httpServer);
  const check = async (
    pathname: string,
    status: number,
    route?: string,
    headers?: Record<string, string>,
  ) => {
    end.mockClear();
    const response = await fetch(origin + pathname + "?secret=private-query", {
      method: "POST",
      headers: { "x-openclaw-token": hooks.token, ...headers },
      body: "{}",
    });
    await response.text();
    expect.soft(response.status, pathname).toBe(status);
    expect.soft(end.mock.calls, pathname).toEqual([[status, false, route]]);
  };
  await check("/private-exact", 401, "/{pluginRoute}");
  await check("/api/channels/private-prefix/private-id", 401, "/{pluginRoute}/{path}");
  await check("/api/channels/unknown", 401);
  const forwarded = { "x-forwarded-for": "203.0.113.99" };
  await check("/private-exact", 403, "/{pluginRoute}", forwarded);
  await check("/api/channels/private-prefix/private-id", 403, "/{pluginRoute}/{path}", forwarded);
  await check("/api/channels/unknown", 403, undefined, forwarded);
  hooksConfig.mockReturnValueOnce({ ...hooks, basePath: "/hooks" });
  await check("/hooks/wake", 404);
  await check("/private-hooks/private-trigger", 500, "/{hookBase}/{name}");
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("transform failed"));
  onTestFinished(() => resetGatewayWorkAdmission());
  markGatewayRestartDraining();
  await check("/private-hooks/wake", 503, "/{hookBase}/wake");
  await check("/private-hooks/agent", 503, "/{hookBase}/agent");
  await check("/private-hooks/unknown", 503);
});

it("reports only the matched HTTP route template at response finish", async () => {
  const previous = getRuntimeConfigSnapshot();
  onTestFinished(() =>
    previous ? setRuntimeConfigSnapshot(previous) : clearRuntimeConfigSnapshot(),
  );
  setRuntimeConfigSnapshot({});
  const end = observeHttpSpanEnds();
  const log = createSubsystemLogger("test/http-route");
  const hooks = createHooksConfig();
  hooks.mappings.push({
    id: "example",
    matchPath: "private-trigger",
    action: "wake",
    wakeMode: "now",
    textTemplate: "wake",
  });
  const origin = await listen({
    openAiChatCompletionsEnabled: true,
    openResponsesEnabled: true,
    handleHooksRequest: createHooksRequestHandler({
      scheduler: createTestGatewayScheduler("fake-timers"),
      getHooksConfig: () => hooks,
      bindHost: "127.0.0.1",
      port: 18789,
      logHooks: log,
      dispatchWakeHook: () => ({ eventOutcome: "queued" }),
      dispatchAgentHook: () => {
        throw new Error("unexpected agent dispatch");
      },
    }),
    shouldEnforcePluginGatewayAuth: () => false,
    handlePluginRequest: createGatewayPluginRequestHandler({
      log,
      registry: createGatewayTestRegistry({
        httpRoutes: [
          {
            pluginId: "private-plugin",
            source: "fixture",
            path: "/private-prefix",
            match: "prefix",
            auth: "plugin",
            handler: (req, res) => {
              if (req.url?.includes("decline")) {
                return false;
              }
              res.writeHead(202).end();
              return true;
            },
          },
          {
            pluginId: "private-plugin",
            source: "fixture",
            path: "/private-registration",
            match: "exact",
            auth: "plugin",
            handler: (_req, res) => {
              res.writeHead(204).end();
            },
          },
        ],
      }),
    }),
  });
  for (const [path, status, route] of [
    ["/hooks/wake", 200, "/hooks/wake"],
    ["/hooks/agent?token=private-token", 400, "/hooks/agent"],
    ["/hooks/private-trigger", 200, "/hooks/{name}"],
    ["/hooks/no-match", 404, undefined],
    ["/v1/chat/completions", 405, "/v1/chat/completions"],
    ["/v1/responses", 405, "/v1/responses"],
    ["/v1/embeddings", 405, "/v1/embeddings"],
    ["/v1/models", 200, "/v1/models"],
    ["/v1/models/", 400, undefined],
    ["/v1/models/openclaw%2Fprivate-id", 404, "/v1/models/{id}"],
    ["/private-registration", 204, "/{pluginRoute}"],
    ["/private-prefix", 202, "/{pluginRoute}/{path}"],
    ["/private-prefix/private-id", 202, "/{pluginRoute}/{path}"],
    ["/private-prefix%2Fprivate-id", 202, undefined],
    ["/private-prefix/decline", 404, undefined],
    ["/unknown/private-id", 404, undefined],
  ] as const) {
    const response = await fetch(
      origin + path + (path.includes("?") ? "" : "?secret=private-query"),
      path.startsWith("/hooks/")
        ? {
            method: "POST",
            headers: { "x-openclaw-token": hooks.token },
            body: JSON.stringify({ text: "private-content" }),
          }
        : path.startsWith("/v1/models")
          ? { headers: { "x-openclaw-scopes": "operator.read" } }
          : { method: "PUT" },
    );
    await response.text();
    expect.soft(response.status, path).toBe(status);
    expect.soft(end.mock.lastCall?.[2], path).toBe(route);
    expect.soft(end, path).toHaveBeenCalledOnce();
    end.mockClear();
  }
  onTestFinished(() => resetGatewayWorkAdmission());
  markGatewayRestartDraining();
  const rejected = await fetch(origin + "/v1/responses", { method: "POST" });
  await rejected.text();
  expect(rejected.status).toBe(503);
  expect(end.mock.calls).toEqual([[503, false, "/v1/responses"]]);
});

it("omits the plugin template when canonical dispatch reaches a rejected path alias", async () => {
  const end = observeHttpSpanEnds();
  const origin = await listen({
    shouldEnforcePluginGatewayAuth: () => false,
    handlePluginRequest: createGatewayPluginRequestHandler({
      log: createSubsystemLogger("test/http-route"),
      registry: createGatewayTestRegistry({
        httpRoutes: [
          {
            pluginId: "a2a",
            source: "a2a-gateway",
            path: "/a2a/v1",
            match: "exact",
            auth: "plugin",
            handler: (req, res) => {
              const pathname = new URL(req.url ?? "/", "http://example.test").pathname;
              res.writeHead(pathname === "/a2a/v1" ? 401 : 404).end("plugin response");
              return true;
            },
          },
          {
            pluginId: "line",
            source: "fixture",
            path: "/line/media/",
            match: "prefix",
            auth: "plugin",
            handler: (_req, res) => {
              res.writeHead(404).end("plugin response");
            },
          },
        ],
      }),
    }),
  });
  const mediaId = "000000000000000000000000";
  for (const [method, path, status, template] of [
    ["POST", "/a2a/v1", 401, "/{pluginRoute}"],
    ["POST", "/a2a/v1/", 404, undefined],
    ["POST", "/A2A/v1", 404, undefined],
    ["GET", `/line/media/${mediaId}`, 404, "/{pluginRoute}/{path}"],
    ["GET", `/LINE/media/${mediaId}`, 404, undefined],
    ["GET", "/line/media", 404, undefined],
  ] as const) {
    const response = await fetch(origin + path + "?probe=private-query", { method });
    expect(await response.text(), path).toBe("plugin response");
    expect(response.status, path).toBe(status);
    expect.soft(end.mock.calls, path).toEqual([[status, false, template]]);
    end.mockClear();
  }
});

it("retries a protected session-entry probe after background agent preparation", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const cfg = { agents: { entries: { main: {}, worker: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const refusal = createAgentDatabaseInspectionRefusal({
      agentId: "worker",
      paths: ["/private/worker/openclaw-agent.sqlite"],
      reason: "Startup inspection and preparation are pending",
      pending: true,
    });
    recordAgentDatabaseAdmissions([refusal], { source: "startup" });
    const projection = await createSessionRowProjection({ cfg });
    const context = bindSessionRowProjection(
      createGatewayRequestContext(makeContextParams()),
      () => projection,
    );
    using errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const server = createServer({
      controlUiEnabled: true,
      resolvedAuth: { mode: "token", token: "test-token", allowTailscale: false },
      getRuntimeConfig: () => cfg,
      getGatewayRequestContext: () => context,
    });
    try {
      const url = `${await listenLoopback(server)}${buildControlUiSessionEntryUrl("/chat/worker/absent", "")}&probe=1`;
      const headers = {
        authorization: "Bearer test-token",
        "x-openclaw-scopes": "operator.admin",
      };
      const pending = await fetch(url, { headers });
      expect(pending.status).toBe(503);
      expect(pending.headers.get("retry-after")).toBe("1");
      expect(await pending.text()).toBe("Agent database is starting. Please retry.");
      expect(errorLog).not.toHaveBeenCalled();

      await preparePendingAgentDatabase(refusal, { assertCurrent() {} }, async () => {});
      const recovered = await fetch(url, { headers });
      expect(recovered.status).toBe(403);
      await recovered.text();
    } finally {
      await closeHttpServer(server);
      projection.dispose();
      recordAgentDatabaseAdmissions([], { source: "startup" });
    }
  });
});

it.each([
  ["completed", false],
  ["destroyed", false],
  ["completed", true],
  ["partial", true],
] as const)("honors %s response ownership (route throws: %s)", async (kind, throws) => {
  const body = throws ? (kind === "partial" ? "partial" : "complete") : "already finished";
  const errorLog = throws ? spyError() : undefined;
  const laterRoute = vi.fn(async () => true);
  const origin = await listen({
    handleHooksRequest: async (_req, res) => {
      if (kind === "destroyed") {
        res.destroy();
      } else {
        res[kind === "partial" ? "write" : "end"](body);
      }
      if (throws) {
        throw new Error(`route failed after ${kind} response`);
      }
      return false;
    },
    handleWatchNodeRequest: throws ? undefined : laterRoute,
  });
  const routePath = throws ? "/hooks/test" : "/api/nodes/watch/example";
  const response = fetch(
    `${origin}${routePath}`,
    throws ? { signal: AbortSignal.timeout(1_000) } : undefined,
  );
  if (kind === "completed") {
    const result = await response;
    expect(result.status).toBe(200);
    expect(await result.text()).toBe(body);
  } else {
    await expect(response.then((result) => result.text())).rejects.toMatchObject({
      name: "TypeError",
    });
  }
  if (errorLog) {
    expect(errorLog).toHaveBeenCalledWith(unhandledError, expect.any(Error));
  } else {
    expect(laterRoute).not.toHaveBeenCalled();
  }
});

it.each([
  ["hook", "unexpected"],
  ["plugin", "unexpected"],
  ["hook", "pending"],
  ["plugin", "pending"],
  ["hook", "inspection-failed"],
  ["plugin", "inspection-failed"],
] as const)("resets staged %s metadata (%s)", async (owner, failureKind) => {
  const pending = failureKind === "pending";
  const statusText = pending ? "Service Unavailable" : "Internal Server Error";
  const body = pending ? "Agent database is starting. Please retry." : statusText;
  const failure =
    failureKind === "unexpected"
      ? new Error("route failed before writing a response")
      : new AgentDatabaseAdmissionError(
          createAgentDatabaseInspectionRefusal({
            agentId: "worker",
            paths: ["/private/worker/openclaw-agent.sqlite"],
            reason: "Private inspection details",
            pending,
          }),
        );
  const headers = {
    "Content-Length": "1000",
    "Content-Encoding": "gzip",
    "Transfer-Encoding": "chunked",
    Trailer: "Digest",
    "Cache-Control": "public, max-age=31536000",
    "Content-Disposition": "attachment; filename=report.txt",
    "Content-Range": "bytes 0-99/1000",
    "Content-Language": "fr",
    "Content-Location": "/report.txt",
    ETag: '"report-version"',
    "Last-Modified": "Wed, 26 Aug 2026 12:00:00 GMT",
  };
  const errorLog = spyError();
  const route = async (_req: IncomingMessage, res: ServerResponse) => {
    for (const [name, value] of Object.entries(headers)) {
      res.setHeader(name, value);
    }
    res.statusMessage = "Download Ready";
    res.setHeader("Access-Control-Allow-Origin", "https://example.test");
    throw failure;
  };
  const warn = vi.fn();
  const handlePluginRequest = createGatewayPluginRequestHandler({
    registry: createGatewayTestRegistry({
      httpRoutes: [
        {
          pluginId: "route",
          source: "route",
          path: "/failure",
          auth: "plugin",
          match: "exact",
          handler: route,
        },
      ],
    }),
    log: { warn } as unknown as Parameters<typeof createGatewayPluginRequestHandler>[0]["log"],
  });
  const origin = await listen({
    handleHooksRequest: owner === "hook" ? route : async () => false,
    handlePluginRequest: owner === "plugin" ? handlePluginRequest : undefined,
    shouldEnforcePluginGatewayAuth: () => false,
  });
  const response = await fetch(`${origin}/failure`, {
    signal: AbortSignal.timeout(1_000),
  });

  expect(response.status).toBe(pending ? 503 : 500);
  expect(response.statusText).toBe(statusText);
  expect(await response.text()).toBe(body);
  expect(response.headers.get("retry-after")).toBe(pending ? "1" : null);
  expect(errorLog).toHaveBeenCalledTimes(!pending && owner === "hook" ? 1 : 0);
  expect(warn).toHaveBeenCalledTimes(!pending && owner === "plugin" ? 1 : 0);
  expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  expect(response.headers.get("content-length")).toBe(String(Buffer.byteLength(body)));
  expect.soft(response.headers.get("cache-control")).toBe("no-store");
  for (const header of Object.keys(headers).filter(
    (name) => !["Content-Length", "Cache-Control"].includes(name),
  )) {
    expect(response.headers.get(header), header).toBeNull();
  }
  expect(response.headers.get("access-control-allow-origin")).toBe("https://example.test");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
});

it("preserves plugin route ownership when plugin dispatch fails", async () => {
  const errorLog = spyError();
  const handlePluginRequest = vi.fn(async () => {
    throw new Error("plugin route dispatch failed");
  });
  const origin = await listen({ handlePluginRequest });
  const response = await fetch(`${origin}/plugin-failure`);

  expect(response.status).toBe(500);
  expect(await response.text()).toBe("Internal Server Error");
  expect(handlePluginRequest).toHaveBeenCalledOnce();
  expect(errorLog).toHaveBeenCalledWith(
    unhandledError,
    expect.objectContaining({ message: "plugin route dispatch failed" }),
  );
});
