import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import {
  prepareSystemAgentRunAdmission,
  readAdmittedRunOperatorAuthority,
  type AdmittedRunContext,
} from "../agents/admitted-run-context.js";
import type { AnyAgentTool } from "../agents/tools/common.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getPluginInstance } from "../plugins/plugin-instance-scope.js";
import { createOwnershipRegistry } from "../plugins/registry-ownership.test-support.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../plugins/runtime.js";
import { getPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { createPluginRuntime } from "../plugins/runtime/index.js";
import { bindPluginToolCallbacks } from "../plugins/tool-factory-runtime.js";
import * as agentExecution from "../state/openclaw-agent-execution.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import { ensureCanonicalUserProfileForOpenClawIdIdentity } from "../state/user-profile-openclaw-id.js";
import { setCanonicalUserProfileRole } from "../state/user-profile-writes.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { authorizeScopedGatewayHttpRequestOrReply as authorizeHttpRequest } from "./http-auth-utils.js";
import type { authorizeScopedGatewayHttpRequestOrReply } from "./http-utils.js";
import { markGatewayIngressTransport } from "./ingress-attribution.js";
import { MEMBER_ROLE_PRESETS } from "./openclaw-id/member-role-presets.test-support.js";
import {
  setOpenClawIdTunnelPrincipalLookup,
  setOpenClawIdTunnelPrincipalResolver,
  type OpenClawIdTunnelPrincipal,
} from "./openclaw-id/tunnel-principal.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { createGatewayRequestContext } from "./server-request-context.js";
import { makeContextParams } from "./server-request-context.test-support.js";
import { gatewayProfile } from "./server/client-fixtures.test-support.js";
import * as sessionSharing from "./session-sharing-read.js";

const lifecycle = vi.hoisted(() => ({
  authorize:
    vi.fn<
      (params: {
        req: IncomingMessage;
        res: ServerResponse;
      }) => ReturnType<typeof authorizeScopedGatewayHttpRequestOrReply>
    >(),
  beforeHook: vi.fn(async (args: { params: unknown; signal?: AbortSignal }) => ({
    blocked: false as const,
    params: args.params,
  })),
  handled: vi.fn(),
  resolve: vi.fn(),
  execute: vi.fn(async (_toolCallId: string, _args: unknown, _signal?: AbortSignal) => ({
    ok: true,
  })),
}));

vi.mock("./http-utils.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./http-utils.js")>()),
  authorizeScopedGatewayHttpRequestOrReply: lifecycle.authorize,
}));

// mock-isolation: Exercise HTTP cancellation with an inert tool, without loading the plugin catalog.
vi.mock("./tool-resolution.js", () => ({
  resolveGatewayScopedTools: () => {
    lifecycle.resolve();
    return {
      agentId: "main",
      tools: [
        {
          name: "abort_probe",
          parameters: { type: "object", properties: {} },
          execute: lifecycle.execute,
        },
      ],
    };
  },
}));

vi.mock("../agents/agent-tools.before-tool-call.js", () => ({
  runBeforeToolCallHook: lifecycle.beforeHook,
}));

const { handleToolsInvokeHttpRequest } = await import("./tools-invoke-http.js");

type RequestAuth = NonNullable<
  Awaited<ReturnType<typeof authorizeScopedGatewayHttpRequestOrReply>>
>["requestAuth"];

function authorizedRequest(overrides: Partial<RequestAuth> = {}): RequestAuth {
  return {
    trustDeclaredOperatorScopes: false,
    hasCurrentClientAuthority: () => true,
    ...overrides,
  };
}

let server: ReturnType<typeof createServer> | undefined;
let serverPort = 0;
let resolveGatewayContext: GatewayContextResolver | undefined;

beforeAll(async () => {
  server = createServer((req, res) => {
    void handleToolsInvokeHttpRequest(req, res, {
      auth: { mode: "none", allowTailscale: false },
      resolveGatewayContext,
    })
      .then(() => {
        lifecycle.handled();
      })
      .catch((error: unknown) => {
        if (!res.destroyed && !res.writableEnded) {
          res.statusCode = 500;
          res.end(String(error));
        }
      });
  });

  await new Promise<void>((resolve, reject) => {
    server?.once("error", reject);
    server?.listen(0, "127.0.0.1", () => {
      const address = server?.address() as AddressInfo | null;
      serverPort = address?.port ?? 0;
      resolve();
    });
  });
});

afterAll(async () => {
  const activeServer = server;
  if (!activeServer) {
    return;
  }
  activeServer.closeAllConnections();
  await new Promise<void>((resolve) => {
    activeServer.close(() => resolve());
  });
  server = undefined;
});

beforeEach(() => {
  setRuntimeConfigSnapshot({});
  resolveGatewayContext = undefined;
  lifecycle.authorize.mockReset();
  lifecycle.authorize.mockResolvedValue({
    cfg: {},
    requestAuth: authorizedRequest(),
    operatorScopes: [],
  });
  lifecycle.beforeHook.mockClear();
  lifecycle.handled.mockReset();
  lifecycle.execute.mockReset();
  lifecycle.execute.mockResolvedValue({ ok: true });
});

afterEach(() => clearRuntimeConfigSnapshot());

function invokeAbortProbe(signal?: AbortSignal): Promise<Response> {
  return fetch(`http://127.0.0.1:${serverPort}/tools/invoke`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tool: "abort_probe", args: {} }),
    signal,
  });
}

describe("POST /tools/invoke during plugin replacement", () => {
  afterEach(() => resetPluginRuntimeStateForTest());

  // A registered plugin tool, bound exactly as tool resolution binds it.
  function registerPluginTool(id: string, name: string, execute: AnyAgentTool["execute"]) {
    const { builder, createApi } = createOwnershipRegistry(createPluginRuntime());
    const { record, api } = createApi(id, { contracts: { tools: [name] } });
    api.registerTool(() => ({
      name,
      label: name,
      description: name,
      parameters: { type: "object", properties: {} },
      execute,
    }));
    setActivePluginRegistry(builder.registry);
    const entry = builder.registry.tools[0]!;
    const tool = bindPluginToolCallbacks(
      entry,
      builder.registry,
      entry.factory({}) as AnyAgentTool,
    );
    return { tool, instance: getPluginInstance(record)! };
  }

  function serveAsProbe(tool: AnyAgentTool) {
    lifecycle.execute.mockImplementationOnce(async (...args) => {
      await tool.execute(...args);
      return { ok: true };
    });
  }

  async function expectRetryLater(response: Response) {
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("1");
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: {
        type: "unavailable",
        message: "A plugin was reloaded during this request. Please retry.",
      },
    });
  }

  // Mid-swap the old generation refuses with a pending replacement; once retired, without one.
  it.each(["replacing", "retired"] as const)(
    "answers 503 with Retry-After when the tool's plugin is %s",
    async (state) => {
      const toolBody = vi.fn(async () => ({ content: [], details: {} }));
      const { tool, instance } = registerPluginTool("replacement-fixture", "abort_probe", toolBody);
      serveAsProbe(tool);
      const settleReplacement = instance.reserveReplacement();
      instance.quiesce();
      if (state === "retired") {
        settleReplacement();
        await instance.dispose();
      }
      try {
        await expectRetryLater(await invokeAbortProbe());
        expect(toolBody).not.toHaveBeenCalled();
      } finally {
        settleReplacement();
        await instance.dispose();
      }
    },
  );

  it("answers 503 when tool resolution reaches a plugin being replaced", async () => {
    const { instance } = registerPluginTool("resolution-fixture", "abort_probe", async () => ({
      content: [],
      details: {},
    }));
    const settleReplacement = instance.reserveReplacement();
    instance.quiesce();
    lifecycle.resolve.mockImplementationOnce(() => instance.run(() => undefined));
    try {
      await expectRetryLater(await invokeAbortProbe());
      expect(lifecycle.execute).not.toHaveBeenCalled();
    } finally {
      settleReplacement();
      await instance.dispose();
    }
  });

  it("does not advise a retry when a nested tool is refused after the tool started", async () => {
    const nested = registerPluginTool("nested-fixture", "nested_probe", async () => ({
      content: [],
      details: {},
    }));
    const settleNested = nested.instance.reserveReplacement();
    nested.instance.quiesce();
    const effect = vi.fn();
    const outer = registerPluginTool("outer-fixture", "abort_probe", async (...args) => {
      effect();
      return await nested.tool.execute(...args);
    });
    serveAsProbe(outer.tool);
    try {
      const response = await invokeAbortProbe();

      expect(response.status).toBe(500);
      expect(response.headers.get("retry-after")).toBeNull();
      expect(effect).toHaveBeenCalledTimes(1);
    } finally {
      settleNested();
      await nested.instance.dispose();
      await outer.instance.dispose();
    }
  });
});

describe("POST /tools/invoke request cancellation", () => {
  it("never attaches a disconnect watcher to an unauthorized request", async () => {
    lifecycle.authorize.mockImplementationOnce(async ({ res }) => {
      res.statusCode = 401;
      res.end("unauthorized");
      return null;
    });

    const response = await invokeAbortProbe();

    expect(response.status).toBe(401);
    expect(lifecycle.execute).not.toHaveBeenCalled();
  });

  it("does not start a tool after the client disconnects during authorization", async () => {
    const authorizationStarted = createDeferred<IncomingMessage>();
    const authorizationReleased = createDeferred();

    lifecycle.authorize.mockImplementationOnce(async ({ req }) => {
      authorizationStarted.resolve(req);
      await authorizationReleased.promise;
      return {
        cfg: {},
        requestAuth: authorizedRequest(),
        operatorScopes: [],
      };
    });

    const requestController = new AbortController();
    const response = invokeAbortProbe(requestController.signal);

    try {
      const serverRequest = await authorizationStarted.promise;
      requestController.abort();
      await expect(response).rejects.toThrow();
      await expect.poll(() => serverRequest.socket.destroyed).toBe(true);

      authorizationReleased.resolve();
      await expect.poll(() => lifecycle.handled.mock.calls.length).toBe(1);
      expect(lifecycle.execute).not.toHaveBeenCalled();
    } finally {
      authorizationReleased.resolve();
      requestController.abort();
      await response.catch(() => undefined);
    }
  });

  it("revokes the tool signal after a successful request and releases its disconnect watcher", async () => {
    const revoked = vi.fn();
    lifecycle.execute.mockImplementationOnce(async (_toolCallId, _args, signal) => {
      signal?.addEventListener("abort", revoked, { once: true });
      return { ok: true };
    });
    const response = await invokeAbortProbe();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, result: { ok: true } });
    expect(lifecycle.execute).toHaveBeenCalledTimes(1);

    const toolSignal = lifecycle.execute.mock.calls[0]?.[2];
    expect(toolSignal).toBeInstanceOf(AbortSignal);
    expect(revoked).toHaveBeenCalledTimes(1);
    expect(toolSignal?.aborted).toBe(true);
    expect(lifecycle.beforeHook).toHaveBeenCalledWith(
      expect.objectContaining({ signal: toolSignal }),
    );
  });

  it("finishes an admitted tool when operator access is revoked mid-run", async () => {
    const grant = new AbortController();
    lifecycle.authorize.mockResolvedValueOnce({
      cfg: {},
      requestAuth: authorizedRequest({
        operatorAccessAuthority: {
          signal: grant.signal,
          assertCurrent: () => grant.signal.throwIfAborted(),
        },
      }),
      operatorScopes: [],
    });
    let abortedAfterRevoke: boolean | undefined;
    lifecycle.execute.mockImplementationOnce(async (_toolCallId, _args, signal) => {
      grant.abort();
      await Promise.resolve();
      abortedAfterRevoke = signal?.aborted;
      return { ok: true };
    });

    const response = await invokeAbortProbe();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, result: { ok: true } });
    expect(abortedAfterRevoke).toBe(false);
  });

  it("retains each child's admitted authority after HTTP completion and grant revocation", async () => {
    const stateOptions = { label: "http-tool-child-authority", prepareProfileCatalog: true };
    await withOpenClawTestState(stateOptions, async () => {
      const cfg: OpenClawConfig = {
        gateway: {
          roles: {
            default: "writer",
            definitions: {
              writer: {
                sessions: { others: "write" },
                agents: ["main"],
                scopes: ["operator.write"],
              },
            },
          },
        },
      };
      setRuntimeConfigSnapshot(cfg);
      const person = ensureProfileForEmail("http-tool-operator@example.test");
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      const context = createGatewayRequestContext(makeContextParams());
      resolveGatewayContext = () => context;
      context.resolveGatewayContext = resolveGatewayContext;
      const originalGrant = new AbortController();
      const replacementGrant = new AbortController();
      const requestEnded = vi.fn();
      const admissions: ReturnType<typeof prepareSystemAgentRunAdmission>[] = [];
      const captures: {
        scope: NonNullable<ReturnType<typeof getPluginRuntimeGatewayRequestScope>>;
        admitted: AdmittedRunContext;
      }[] = [];
      lifecycle.execute.mockImplementation(async () => {
        const scope = getPluginRuntimeGatewayRequestScope();
        const authority = scope?.client?.internal?.operatorRunAuthority;
        if (!scope?.signal || !scope.hasCurrentClientAuthority || !authority) {
          throw new Error("Tool did not receive the original operator authority");
        }
        expect(scope.context).toBe(context);
        expect(scope.resolveGatewayContext).toBe(resolveGatewayContext);
        expect(scope.hasCurrentClientAuthority()).toBe(true);
        scope.signal.addEventListener("abort", requestEnded, { once: true });
        const admission = prepareSystemAgentRunAdmission(
          cfg,
          `http-tool-child-${admissions.length}`,
          "main",
          "http-tool-child-test",
          undefined,
          authority,
        );
        admissions.push(admission);
        captures.push({ scope, admitted: await admission.admit("embedded") });
        return { ok: true };
      });

      try {
        for (const grant of [originalGrant, replacementGrant]) {
          lifecycle.authorize.mockResolvedValueOnce({
            cfg,
            operatorScopes: ["operator.write"],
            requestAuth: authorizedRequest({
              authMethod: "trusted-proxy",
              trustDeclaredOperatorScopes: true,
              authenticatedUserProfile: gatewayProfile(
                person.id,
                person.displayName,
                person.updatedAt,
              ),
              operatorAccessAuthority: {
                signal: grant.signal,
                assertCurrent: () => grant.signal.throwIfAborted(),
              },
            }),
          });
          const response = await invokeAbortProbe();
          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toEqual({ ok: true, result: { ok: true } });
          const capture = captures.at(-1);
          if (!capture) {
            throw new Error("Tool did not admit its child");
          }
          expect(capture.scope.signal?.aborted).toBe(true);
          expect(capture.scope.hasCurrentClientAuthority?.()).toBe(false);
          const authority = readAdmittedRunOperatorAuthority(capture.admitted);
          expect(authority).toBe(capture.scope.client?.internal?.operatorRunAuthority);
          expect(authority?.profileId).toBe(person.id);
          expect(authority?.scopes).toEqual(["operator.write"]);
          expect(authority?.signal?.aborted).not.toBe(true);
        }

        expect(requestEnded).toHaveBeenCalledTimes(2);
        const [original, replacement] = captures;
        if (!original || !replacement) {
          throw new Error("Expected children admitted by both HTTP requests");
        }
        const originalAuthority = readAdmittedRunOperatorAuthority(original.admitted);
        const replacementAuthority = readAdmittedRunOperatorAuthority(replacement.admitted);
        expect(originalAuthority?.source).not.toBe(replacementAuthority?.source);
        originalGrant.abort(new Error("Original guest grant ended"));
        expect(originalAuthority?.signal?.aborted).not.toBe(true);
        expect(readAdmittedRunOperatorAuthority(original.admitted)).toBe(originalAuthority);
        expect(replacementAuthority?.signal?.aborted).not.toBe(true);
        expect(readAdmittedRunOperatorAuthority(replacement.admitted)).toBe(replacementAuthority);
      } finally {
        for (const admission of admissions) {
          admission.close();
        }
        originalGrant.abort();
        replacementGrant.abort();
        resolveGatewayContext = undefined;
      }
    });
  });

  it("keeps an HTTP member's admitted work after membership removal but refuses another start", async () => {
    await withOpenClawTestState({ label: "http-tool-membership" }, async () => {
      const cfg: OpenClawConfig = {
        gateway: {
          roles: {
            default: "reader",
            definitions: {
              reader: { sessions: { others: "view" }, agents: "*", scopes: ["operator.read"] },
              operator: structuredClone(MEMBER_ROLE_PRESETS.operator),
            },
          },
        },
      };
      setRuntimeConfigSnapshot(cfg);
      const principal: OpenClawIdTunnelPrincipal = {
        kind: "member",
        peerKey: `iroh:${"31".repeat(32)}`,
        accountId: "acct_http_tool_operator",
        role: "operator",
      };
      const membership = new Map([[principal.peerKey, principal]]);
      setOpenClawIdTunnelPrincipalResolver(async (key) => membership.get(key));
      setOpenClawIdTunnelPrincipalLookup((key) => membership.get(key));
      let admission: ReturnType<typeof prepareSystemAgentRunAdmission> | undefined;
      let child: AdmittedRunContext | undefined;
      try {
        const person = await ensureCanonicalUserProfileForOpenClawIdIdentity({
          accountId: principal.accountId,
        });
        await setCanonicalUserProfileRole(person.id, "operator");
        using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
        const context = createGatewayRequestContext(makeContextParams());
        resolveGatewayContext = () => context;
        context.resolveGatewayContext = resolveGatewayContext;
        lifecycle.authorize.mockImplementation(async ({ req, res }) => {
          markGatewayIngressTransport(req, {
            kind: "openclaw-id-tunnel",
            peerKey: principal.peerKey,
            clientIp: "fd69:726f:6800::1",
          });
          return await authorizeHttpRequest({
            req,
            res,
            cfg,
            getRuntimeConfig: () => cfg,
            auth: { mode: "token", token: "test-token", allowTailscale: false },
            operatorMethod: "agent",
          });
        });
        using sharingProfiles = vi.spyOn(sessionSharing, "prepareSessionSharingProfiles");
        lifecycle.execute.mockImplementationOnce(async () => {
          const client = getPluginRuntimeGatewayRequestScope()?.client;
          const authority = client?.internal?.operatorRunAuthority;
          expect(client?.internal?.openclawIdPrincipal).toBe(principal);
          if (!authority) {
            throw new Error("HTTP tool did not capture its membership authority");
          }
          expect(authority.profileId).toBe(person.id);
          expect(authority.readCurrentRoleFacts?.().policy).toMatchObject({
            sessions: { others: "write" },
            scopes: expect.arrayContaining(["operator.write"]),
          });
          admission = prepareSystemAgentRunAdmission(
            cfg,
            "http-membership-child",
            "main",
            "http-membership-test",
            undefined,
            authority,
          );
          child = await admission.admit("embedded");
          return { ok: true };
        });
        const response = await invokeAbortProbe();
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({ ok: true, result: { ok: true } });
        expect(sharingProfiles.mock.calls[0]?.[0]?.internal?.openclawIdPrincipal).toBe(principal);
        if (!child) {
          throw new Error("HTTP tool did not retain its child authority");
        }
        const authority = readAdmittedRunOperatorAuthority(child);
        expect(authority).toBeDefined();
        membership.delete(principal.peerKey);
        const next = await invokeAbortProbe();
        expect(next.status).toBe(401);
        await next.arrayBuffer();
        expect(lifecycle.execute).toHaveBeenCalledOnce();
        admission?.close();
      } finally {
        admission?.close();
        resolveGatewayContext = undefined;
        setOpenClawIdTunnelPrincipalResolver(undefined);
        setOpenClawIdTunnelPrincipalLookup(undefined);
      }
    });
  });

  it("stops waiting for session database preparation when the HTTP client disconnects", async ({
    signal,
  }) => {
    const reading = createDeferred();
    const preparation = createDeferred();
    const handled = createDeferred();
    using pending = vi.spyOn(agentExecution, "getPendingOpenClawAgentDatabasePreparation");
    pending.mockImplementationOnce(() => {
      reading.resolve();
      return preparation.promise;
    });
    lifecycle.handled.mockImplementationOnce(() => handled.resolve());
    const controller = new AbortController();
    const response = invokeAbortProbe(controller.signal);
    try {
      await awaitGateBeforeSettlement(reading.promise, response, "Session lookup did not start");
      controller.abort();
      await expect(response).rejects.toThrow();
      await withinTest(handled.promise, signal);
      expect(lifecycle.execute).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      preparation.resolve();
      await response.catch(() => undefined);
    }
  });

  it("aborts the running tool when its HTTP client disconnects", async () => {
    const executionStarted = createDeferred<AbortSignal | undefined>();
    const executionReleased = createDeferred();

    lifecycle.execute.mockImplementation(async (_toolCallId, _args, signal) => {
      executionStarted.resolve(signal);
      signal?.addEventListener("abort", () => executionReleased.resolve(), { once: true });
      await executionReleased.promise;
      return { ok: true };
    });

    const requestController = new AbortController();
    const response = invokeAbortProbe(requestController.signal);

    try {
      const toolSignal = await executionStarted.promise;
      expect(toolSignal).toBeInstanceOf(AbortSignal);

      requestController.abort();
      await expect(response).rejects.toThrow();
      await expect.poll(() => toolSignal?.aborted).toBe(true);
    } finally {
      requestController.abort();
      executionReleased.resolve();
      await response.catch(() => undefined);
    }
  });

  it("does not start a tool after the client disconnects during its policy hook", async () => {
    const hookStarted = createDeferred<AbortSignal | undefined>();
    const hookReleased = createDeferred();

    lifecycle.beforeHook.mockImplementationOnce(async ({ params, signal }) => {
      hookStarted.resolve(signal);
      await hookReleased.promise;
      return { blocked: false as const, params };
    });

    const requestController = new AbortController();
    const response = invokeAbortProbe(requestController.signal);

    try {
      const hookSignal = await hookStarted.promise;
      expect(hookSignal).toBeInstanceOf(AbortSignal);

      requestController.abort();
      await expect(response).rejects.toThrow();
      await expect.poll(() => hookSignal?.aborted).toBe(true);

      hookReleased.resolve();
      await expect.poll(() => lifecycle.handled.mock.calls.length).toBe(1);
      expect(lifecycle.execute).not.toHaveBeenCalled();
    } finally {
      hookReleased.resolve();
      requestController.abort();
      await response.catch(() => undefined);
    }
  });
});
