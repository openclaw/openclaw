import { AsyncLocalStorage } from "node:async_hooks";
import { expectDefined } from "@openclaw/normalization-core";
import {
  formatDiagnosticTraceparent,
  getActiveDiagnosticTraceContext,
} from "openclaw/plugin-sdk/diagnostic-runtime";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { attachInternalToolResultAcknowledgement } from "../../packages/agent-core/src/internal-hooks.js";
import { createDeferred } from "../../test/helpers/promise.js";
import type { PreparedAgentRunAdmission } from "../agents/admitted-run-context.js";
import {
  bindCronManagementToolConstruction,
  captureCronRequesterGrantIssuer,
  createCronCreatorAuthorityCapability,
  runWithCronCreatorAuthorityCapability,
} from "../agents/cron-creator-authority-context.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import {
  getGatewayToolCallerIdentity as getToolCaller,
  withGatewayToolCallerIdentity as withToolCaller,
} from "../agents/tools/gateway-caller-context.js";
import {
  getGroupThreadTurn,
  recordGroupThreadReply,
  withGroupThreadTurn,
} from "../auto-reply/group-thread-context.js";
import {
  resolveSessionTranscriptReadFence as readTranscriptFence,
  runWithSessionTranscriptReadFence as withTranscriptFence,
} from "../config/sessions/session-transcript-read-fence.js";
import { runWithDiagnosticTraceContext } from "../infra/diagnostic-trace-context.js";
import {
  captureMcpTrace,
  registerDiagnosticTracePropagationBridge,
} from "../infra/diagnostic-trace-propagation.js";
import { readOnlyWorkerScope } from "../infra/sqlite-readonly-worker-context.js";
import { createSqliteReadOnlyWorkerScope } from "../infra/sqlite-readonly-worker.js";
import {
  getPluginRuntimeGatewayRequestScope as getGatewayScope,
  withPluginRuntimeGatewayRequestScope as withGatewayScope,
} from "../plugins/runtime/gateway-request-scope.js";
import {
  isGatewaySubordinateWorkAdmissionClosed,
  tryBeginGatewayRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { AsyncWorkScope, getAsyncWorkSignal, trackAsyncWork } from "../shared/async-work-scope.js";
import { createFirstTurnContextFixture } from "./mcp-http.context-fixture.test-support.js";

const { execute, resolveTools } = vi.hoisted(() => ({ execute: vi.fn(), resolveTools: vi.fn() }));
vi.mock("../config/io.js", () => {
  const config = {};
  return { getRuntimeConfig: () => config };
});
vi.mock("../agents/agent-tools.before-tool-call.js", () => ({
  runBeforeToolCallHook: async ({ params }: { params: unknown }) => ({ blocked: false, params }),
}));
vi.mock("./tool-resolution.js", () => ({ resolveGatewayScopedTools: resolveTools }));

import { consumeCronCreatorAuthorityGrant } from "./cron-creator-authority-grant.js";
import {
  activateMcpLoopbackClientGrantCapture,
  revokeMcpLoopbackClientGrant,
  transferMcpLoopbackClientGrant,
} from "./mcp-grant-store.js";
import * as mcp from "./mcp-http-request.test-support.js";
import { closeMcpLoopbackServer, ensureMcpLoopbackServer } from "./mcp-http.js";
import { createGatewayMethodRegistry } from "./methods/registry.js";
import {
  readOperatorToolGatewayAuthority,
  runWithOperatorToolGatewayAuthority as runWithOperatorAuthority,
} from "./operator-tool-gateway-authority.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
import { withOperatorToolGatewayAuthority as withOperatorAuthority } from "./server-plugin-in-process-authority.js";
import { dispatchGatewayMethodInProcessRaw as dispatchMethod } from "./server-plugin-in-process-dispatch.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";

const completed = { content: [{ type: "text", text: "tracked tool completed" }] };
type RuntimeClient = ReturnType<typeof createSyntheticPluginRuntimeClient>;
const executionScopes: Array<AbortSignal | undefined> = [];
const constructionScopes: Array<AbortSignal | undefined> = [];

beforeEach(() => {
  executionScopes.length = 0;
  constructionScopes.length = 0;
  execute.mockReset().mockImplementation(() => {
    executionScopes.push(getAsyncWorkSignal());
    return trackAsyncWork(() => {
      expect(isGatewaySubordinateWorkAdmissionClosed()).toBe(false);
      return completed;
    });
  });
  resolveTools.mockReset().mockImplementation(() => {
    constructionScopes.push(getAsyncWorkSignal());
    return mcp.probeTools("scope_probe", execute);
  });
});

const admissions: PreparedAgentRunAdmission[] = [];

afterEach(async () => {
  await closeMcpLoopbackServer();
  admissions.splice(0).forEach((admission) => admission.close());
});

function callTool(grant?: { token: string; captureKey: string }) {
  return mcp
    .request(mcp.runtime(), mcp.toolCall("scope_probe"), {
      ...grant,
      sessionKey: "agent:main:scope-proof",
    })
    .then(mcp.json);
}

async function startFromCaller() {
  const scope = new AsyncWorkScope();
  const admission = tryBeginGatewayRootWorkAdmission("mcp-scope-test");
  if (!admission) {
    throw new Error("Caller admission unavailable");
  }
  try {
    await admission.run(() => scope.track(ensureMcpLoopbackServer));
    return scope;
  } finally {
    admission.release();
  }
}

it.each(["operator invocation", "Gateway caller"])(
  "does not retain its listener creator's %s",
  async (source) => {
    const lifetime = new AbortController();
    const resolveGatewayContext = vi.fn();
    execute.mockImplementation(() => {
      if (source === "operator invocation") {
        const inherited = readOperatorToolGatewayAuthority();
        inherited?.signal.throwIfAborted();
        expect(inherited).toBeUndefined();
      } else {
        const scope = getGatewayScope();
        expect({
          client: scope?.client,
          resolveGatewayContext: scope?.resolveGatewayContext,
          callerAgentId: getToolCaller()?.agentId,
        }).toEqual({ client: undefined, resolveGatewayContext, callerAgentId: undefined });
      }
      return completed;
    });
    if (source === "operator invocation") {
      await runWithOperatorAuthority(
        { scopes: ["operator.write"], signal: lifetime.signal },
        ensureMcpLoopbackServer,
      );
      lifetime.abort(new Error("operator tool invocation authority expired"));
    } else {
      const client = createSyntheticPluginRuntimeClient({ scopes: ["operator.write"] });
      await withToolCaller({ agentId: "starter", sessionKey: "agent:starter:recovery" }, () =>
        withGatewayScope(
          { client, resolveGatewayContext, isWebchatConnect: () => false },
          ensureMcpLoopbackServer,
        ),
      );
    }
    expect(await callTool()).toMatchObject({ result: { ...completed, isError: false } });
    expect(execute).toHaveBeenCalledOnce();
  },
);

it("serves fresh request scopes after its replacement creator closes", async () => {
  const predecessor = await startFromCaller();
  await Promise.all([closeMcpLoopbackServer(), closeMcpLoopbackServer()]);
  await predecessor.drain();
  const creator = await startFromCaller();
  await creator.drain();
  expect(await callTool()).toMatchObject({ result: { ...completed, isError: false } });
  expect(await callTool()).toMatchObject({ result: { ...completed, isError: false } });
  expect(resolveTools).toHaveBeenCalledTimes(2);
  expect(constructionScopes.map((signal) => signal?.aborted)).toEqual([false, false]);
  expect(executionScopes.map((signal) => signal?.aborted)).toEqual([true, true]);
  expect(constructionScopes[1]).toBe(constructionScopes[0]);
  expect(new Set([creator.signal, ...constructionScopes, ...executionScopes]).size).toBe(4);
  await closeMcpLoopbackServer();
  expect(constructionScopes[0]?.aborted).toBe(true);
});

it("keeps Gateway readers while shedding the starting turn's async stores", async () => {
  const { session, receipt } = createFirstTurnContextFixture();
  const turnLocal = new AsyncLocalStorage<string>();
  const readers = createSqliteReadOnlyWorkerScope();
  const readerContext = readers.run(() => readOnlyWorkerScope.getStore());
  const observed: unknown[] = [];
  execute.mockImplementation(() => {
    observed.push([
      readTranscriptFence(session),
      turnLocal.getStore(),
      readOnlyWorkerScope.getStore(),
    ]);
    return completed;
  });
  try {
    await readers.run(() =>
      turnLocal.run("first-turn", () =>
        withTranscriptFence(receipt, () => {
          expect(readTranscriptFence(session)).toBe(receipt);
          return ensureMcpLoopbackServer();
        }),
      ),
    );
    expect(await callTool()).toMatchObject({ result: { ...completed, isError: false } });
    expect(observed).toEqual([[undefined, undefined, readerContext]]);
  } finally {
    await closeMcpLoopbackServer();
    await readers.close();
  }
});

it("keeps each CLI grant's own ceiling for an admin dispatch after a write-only starter", async () => {
  const adminDispatch = vi.fn(({ respond }: GatewayRequestHandlerOptions) =>
    respond(true, { allowed: true }),
  );
  const registry = createGatewayMethodRegistry([
    {
      name: "scope.probe",
      owner: { kind: "core", area: "scope-proof" },
      scope: "operator.admin",
      handler: adminDispatch,
    },
  ]);
  const context = createDirectChatContext({
    getRuntimeConfig: () => ({}),
    getGatewayMethodRegistry: () => registry,
  });
  const scopeFor = (client: RuntimeClient) => ({
    client,
    isWebchatConnect: () => false,
    resolveGatewayContext: () => context,
  });
  const writeOnly = createSyntheticPluginRuntimeClient({ scopes: ["operator.write"] });
  const admin = createSyntheticPluginRuntimeClient({ scopes: ["operator.admin"] });
  execute.mockImplementation(async () => {
    const result = await dispatchMethod(
      "scope.probe",
      {},
      { resolveGatewayContext: () => context },
    );
    return {
      content: [{ type: "text", text: result.ok ? "admin-dispatched" : result.error?.message }],
    };
  });
  await withGatewayScope(scopeFor(writeOnly), () =>
    withOperatorAuthority({ scopes: ["operator.write"] }, ensureMcpLoopbackServer),
  );
  const runtime = mcp.runtime();
  const admit = async (runId: string, client: RuntimeClient) => {
    const admission = mcp.prepareAdmission(runId, "mcp-scope-proof");
    admissions.push(admission);
    const admittedRunContext = await admission.admit("gateway", `gateway-${runId}`);
    return withGatewayScope(scopeFor(client), () =>
      mcp.captureGrant(
        {
          context: { sessionKey: "agent:main:scope-proof", senderIsOwner: true },
          runtimeOwnerToken: runtime.ownerToken,
          admittedRunContext,
          toolPolicyConfig: {},
        },
        `capture-${runId}`,
      ),
    );
  };
  const ownerGrant = await admit("mcp-owner", admin);
  const recoveryGrant = await admit("mcp-recovery", writeOnly);

  expect(await callTool(ownerGrant)).toMatchObject({
    result: { content: [{ text: "admin-dispatched" }], isError: false },
  });
  expect(await callTool(recoveryGrant)).toMatchObject({
    result: { content: [{ text: "missing scope: operator.admin" }] },
  });
  expect(adminDispatch).toHaveBeenCalledTimes(1);

  expect(revokeMcpLoopbackClientGrant(ownerGrant.token)).toBe(true);
  const revoked = await mcp.request(runtime, mcp.toolCall("scope_probe"), ownerGrant);
  expect(revoked.status).toBe(401);
  expect(adminDispatch).toHaveBeenCalledTimes(1);
});

it("joins accepted tool cleanup without closing a replacement listener", async () => {
  const cleanupGate = createEnteredGate();
  let cleanup: Promise<unknown> | undefined;
  execute.mockImplementationOnce(() => {
    cleanup = trackAsyncWork(async () => {
      await cleanupGate.hold();
      return trackAsyncWork(() => completed);
    });
    return completed;
  });
  await ensureMcpLoopbackServer();
  let closed = false;
  let closing: Promise<void> | undefined;
  try {
    expect(await callTool()).toMatchObject({ result: { isError: false } });
    await cleanupGate.entered;
    closing = closeMcpLoopbackServer().then(() => {
      closed = true;
    });
    await ensureMcpLoopbackServer();
    expect(await callTool()).toMatchObject({ result: { isError: false } });
    expect(closed).toBe(false);
    cleanupGate.release();
    await closing;
    await expect(cleanup).resolves.toEqual(completed);
    expect(await callTool()).toMatchObject({ result: { isError: false } });
  } finally {
    cleanupGate.release();
    await cleanup;
    await closing;
  }
});

describe("MCP HTTP keepalive", () => {
  let send: (method: "GET" | "POST", message?: unknown) => Promise<Response>;
  beforeEach(async () => {
    execute.mockReset();
    resolveTools.mockImplementation(() => mcp.probeTools("wait_probe", execute));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "performance"] });
    await ensureMcpLoopbackServer();
    const runtime = mcp.runtime();
    send = (method, message) => mcp.request(runtime, message, { method });
  });
  afterEach(async () => {
    try {
      await closeMcpLoopbackServer();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  async function within<T>(promise: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("HTTP idle timeout")), 500);
    });
    try {
      return await Promise.race([promise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  const toolCall = mcp.toolCall("wait_probe");
  const heartbeatResult = { content: [{ type: "text", text: "completed once" }] };
  async function streamClient(modelProvider = "acp-antigravity") {
    const runId = "mcp-keepalive";
    const admission = mcp.prepareAdmission(runId, "mcp-keepalive");
    admissions.push(admission);
    const grant = mcp.captureGrant(
      {
        context: { sessionKey: "agent:main:keepalive", runId, modelProvider, senderIsOwner: false },
        runtimeOwnerToken: mcp.runtime().ownerToken,
        admittedRunContext: await admission.admit("gateway", runId),
        toolPolicyConfig: {},
      },
      "keepalive-capture",
    );
    return {
      ...grant,
      accept: "application/json, text/event-stream",
      protocolVersion: "2025-03-26",
    };
  }
  const decoder = new TextDecoder();
  const readText = async (reader: ReadableStreamDefaultReader<Uint8Array>) =>
    decoder.decode((await within(reader.read())).value);

  async function drain(read: () => ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>) {
    let body = "";
    for (let chunk = await read(); !chunk.done; chunk = await read()) {
      body += decoder.decode(chunk.value);
    }
    return body;
  }

  it("disables connection reuse for consecutive completed tool calls", async () => {
    execute.mockResolvedValue(heartbeatResult);
    for (let id = 1; id <= 2; id++) {
      const response = await send("POST", { ...toolCall, id });
      expect(response.status).toBe(200);
      expect(response.headers.get("connection")).toBe("close");
      expect(await response.json()).toMatchObject({
        id,
        result: { ...heartbeatResult, isError: false },
      });
    }
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it.each(["success", "serialization-error", "notification"])(
    "keeps pending calls alive without writing notification bodies: %s",
    async (outcome) => {
      const enteredGate = createEnteredGate();
      const block = {
        ...heartbeatResult.content[0],
        ...(outcome === "serialization-error" ? { _meta: { invalid: 1n } } : {}),
      };
      execute.mockImplementation(async () => {
        await enteredGate.hold();
        return { content: [block] };
      });
      const serverTimers = vi.getTimerCount();
      const { id: _id, ...notification } = toolCall;
      const responsePromise = send("POST", outcome === "notification" ? notification : toolCall);
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        await within(enteredGate.entered);
        if (outcome === "notification") {
          expect(vi.getTimerCount()).toBe(serverTimers);
          await vi.advanceTimersByTimeAsync(60_000);
          enteredGate.release();
          const response = await within(responsePromise);
          expect(response.status).toBe(202);
          expect(response.headers.get("connection")).toBe("close");
          expect(await response.text()).toBe("");
          expect(vi.getTimerCount()).toBe(serverTimers);
          return;
        }
        expect(vi.getTimerCount()).toBe(serverTimers + 1);
        await vi.advanceTimersByTimeAsync(30_000);
        const response = await within(responsePromise);
        expect(response.headers.get("content-type")).toBe("application/json");
        expect(response.headers.get("connection")).toBe("close");
        reader = expectDefined(response.body, "response body").getReader();
        let body = await readText(reader);
        expect(body.trim()).toBe("");
        await vi.advanceTimersByTimeAsync(30_000);
        body += await readText(reader);
        expect(body.trim()).toBe("");
        enteredGate.release();
        const activeReader = reader;
        body += await drain(() => within(activeReader.read()));
        expect(JSON.parse(body)).toEqual({
          jsonrpc: "2.0",
          id: 1,
          ...(outcome === "serialization-error"
            ? { error: { code: -32603, message: "Internal error" } }
            : { result: { ...heartbeatResult, isError: false } }),
        });
        expect(execute).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(serverTimers);
      } finally {
        enteredGate.release();
        if (reader) {
          await reader.cancel();
        } else if (outcome !== "notification") {
          await (await responsePromise).body?.cancel();
        }
      }
    },
  );

  it.each(["success", "serialization-error", "oversize"])(
    "delivers a slow Antigravity POST as one event or full JSON if too large: %s",
    async (outcome) => {
      const client = await streamClient();
      const acknowledged = vi.fn();
      const block = {
        type: "text",
        text: outcome === "oversize" ? "é".repeat(17 * 512 * 1024) : "completed once",
        ...(outcome === "serialization-error" ? { _meta: { invalid: 1n } } : {}),
      };
      execute.mockImplementation(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
        return attachInternalToolResultAcknowledgement({ content: [block] }, acknowledged);
      });
      const response = await mcp.request(mcp.runtime(), toolCall, client);
      expect(response.status).toBe(200);
      const oversized = outcome === "oversize";
      expect(response.headers.get("content-type")).toBe(
        oversized ? "application/json" : "text/event-stream",
      );
      const text = await response.text();
      const body = JSON.parse(
        oversized ? text : expectDefined(/^data: ([^\n]+)\n\n$/u.exec(text)?.[1], "SSE data"),
      );
      expect(body).toMatchObject({ jsonrpc: "2.0", id: 1 });
      if (outcome === "serialization-error") {
        expect(body.error.code).toBe(-32603);
        expect(acknowledged).not.toHaveBeenCalled();
      } else {
        expect(body.result).toEqual({ content: [block], isError: false });
        expect(acknowledged).toHaveBeenCalledOnce();
      }
      expect(execute).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { name: "another grant", modelProvider: "acp-claude" },
    { name: "a batch", batch: true },
    { name: "legacy MCP", protocolVersion: "2024-11-05" },
    { name: "JSON only", accept: "application/json" },
    { name: "disabled SSE", accept: "*/*, text/event-stream;q=0" },
  ])("keeps delayed JSON for $name", async ({ modelProvider, batch, ...headers }) => {
    const client = await streamClient(modelProvider);
    execute.mockImplementation(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
      return heartbeatResult;
    });
    const response = await mcp.request(mcp.runtime(), batch ? [toolCall] : toolCall, {
      ...client,
      ...headers,
    });
    expect(response.headers.get("content-type")).toBe("application/json");
    const result = { jsonrpc: "2.0", id: 1, result: { ...heartbeatResult, isError: false } };
    const body = await response.text();
    expect(body.startsWith("\n")).toBe(true);
    expect(JSON.parse(body)).toEqual(batch ? [result] : result);
  });

  it("defers Antigravity headers past the heartbeat and serves a distinct call after cancellation", async () => {
    const client = await streamClient();
    const cancelled = createDeferred();
    const gate = createEnteredGate();
    const acknowledged = vi.fn();
    execute
      .mockImplementationOnce(async (_id, _args, signal: AbortSignal) => {
        signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
        await gate.hold();
        return attachInternalToolResultAcknowledgement({ ...heartbeatResult }, acknowledged);
      })
      .mockResolvedValue(heartbeatResult);
    const timers = vi.getTimerCount();
    const controller = new AbortController();
    const pending = mcp.request(mcp.runtime(), toolCall, { ...client, signal: controller.signal });
    try {
      await within(gate.entered);
      await vi.advanceTimersByTimeAsync(15_000);
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      await within(cancelled.promise);
      expect(vi.getTimerCount()).toBe(timers);
    } finally {
      gate.release();
    }
    const next = await mcp.request(mcp.runtime(), { ...toolCall, id: 2 }, client);
    expect(next.headers.get("content-type")).toBe("application/json");
    expect(await next.json()).toMatchObject({ id: 2, result: { isError: false } });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(acknowledged).not.toHaveBeenCalled();
  });

  it("keeps a GET notification stream alive and releases it during shutdown", async () => {
    const response = await send("GET");
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(response.headers.get("connection")).toBe("close");
    const reader = expectDefined(response.body, "notification stream").getReader();
    try {
      expect(await readText(reader)).toBe(":\n\n");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await readText(reader)).toMatch(/^(?::\n\n)+$/);
      await within(closeMcpLoopbackServer());
      const buffered = await within(drain(() => reader.read()));
      expect(buffered).toMatch(/^(?::\n\n)*$/);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
  });
});

it("keeps requester grant minting at execution when management needs a construction identity", async () => {
  await ensureMcpLoopbackServer();
  const runId = "mcp-management-and-requester";
  const admission = mcp.prepareAdmission(runId, "mcp-management-requester-proof");
  admissions.push(admission);
  const admittedRunContext = await admission.admit("gateway", runId);
  const scope = expectDefined(
    createCronCreatorAuthorityCapability(runId, { kind: "local" }, { source: "operator" }),
    "Cron run scope",
  );
  const constructionIssuers: boolean[] = [];
  resolveTools.mockImplementation(() => {
    expect(getToolCaller()?.approvalAuthority).toBeDefined();
    constructionIssuers.push(getToolCaller()?.mintCronRequesterGrant !== undefined);
    return mcp.probeTools("scope_probe", execute);
  });
  execute.mockImplementation(() => {
    const mint = expectDefined(getToolCaller()?.mintCronRequesterGrant, "execution issuer");
    const grant = mint();
    const redeemed = consumeCronCreatorAuthorityGrant(grant);
    expect(redeemed.authority).toBeUndefined();
    redeemed.assertCurrent();
    expect(() => consumeCronCreatorAuthorityGrant(grant)).toThrow(/access has ended/);
    return completed;
  });
  await runWithCronCreatorAuthorityCapability(scope, async () => {
    const grant = mcp.captureGrant(
      {
        context: { sessionKey: "agent:main:scope-proof", runId, senderIsOwner: true },
        runtimeOwnerToken: mcp.runtime().ownerToken,
        admittedRunContext,
        toolPolicyConfig: {},
        cronRequesterGrantIssuer: captureCronRequesterGrantIssuer(runId),
        withCronManagementToolConstruction: bindCronManagementToolConstruction(runId),
      },
      "management-and-requester-capture",
    );
    await mcp.json(
      await mcp.request(mcp.runtime(), { jsonrpc: "2.0", id: 1, method: "tools/list" }, grant),
    );
    expect(scope.grantTokens.size).toBe(0);
    expect(await callTool(grant)).toMatchObject({ result: { ...completed, isError: false } });
    expect(execute).toHaveBeenCalledOnce();
    expect(constructionIssuers).toEqual([false]);
    expect(scope.grantTokens.size).toBe(0);
  });
});

it("carries the CLI run's selected model to its tools, so a spawn's completion wake runs on it", async () => {
  await ensureMcpLoopbackServer();
  const runId = "mcp-run-model";
  const admission = mcp.prepareAdmission(runId, "mcp-run-model-proof");
  admissions.push(admission);
  const admittedRunContext = await admission.admit("gateway", runId);
  const requesterModel = { provider: "test-cli", model: "model-b" };
  const seen: unknown[] = [];
  execute.mockImplementation(() => {
    seen.push(getToolCaller()?.sessionEventModel);
    return completed;
  });
  const grant = mcp.captureGrant(
    {
      context: { sessionKey: "agent:main:scope-proof", runId, senderIsOwner: true, requesterModel },
      runtimeOwnerToken: mcp.runtime().ownerToken,
      admittedRunContext,
      toolPolicyConfig: {},
    },
    "run-model-capture",
  );
  expect(await callTool(grant)).toMatchObject({ result: { ...completed, isError: false } });
  expect(seen).toEqual([requesterModel]);
});

it("cancels only the originating CLI grant's already-started tool", async () => {
  await ensureMcpLoopbackServer();
  const gates = new Map<string, ReturnType<typeof createDeferred<void>>>();
  const started = new Set<string>();
  const effects: string[] = [];
  execute.mockImplementation(async (_id, input, signal: AbortSignal) => {
    const label = (input as { label: string }).label;
    started.add(label);
    await gates.get(label)!.promise;
    signal.throwIfAborted();
    effects.push(label);
    return completed;
  });
  const turns = await Promise.all(
    ["selected", "unrelated"].map(async (label) => {
      gates.set(label, createDeferred());
      const admission = mcp.prepareAdmission(`mcp-cancel-${label}`, "mcp-cancel-proof");
      admissions.push(admission);
      const admittedRunContext = await admission.admit("gateway", `gateway-${label}`);
      const lifetime = new AbortController();
      const grant = mcp.captureGrant(
        {
          context: {
            sessionKey: "agent:main:scope-proof",
            runId: `mcp-cancel-${label}`,
            senderIsOwner: false,
          },
          runtimeOwnerToken: mcp.runtime().ownerToken,
          admittedRunContext,
          toolPolicyConfig: {},
          abortSignal: lifetime.signal,
        },
        `capture-cancel-${label}`,
      );
      const pending = mcp
        .request(mcp.runtime(), mcp.toolCall("scope_probe", { label }), grant)
        .then(mcp.json);
      return { label, lifetime, pending };
    }),
  );
  try {
    await vi.waitFor(() => expect(started.size).toBe(2));
    expectDefined(turns[0], "selected turn").lifetime.abort(new Error("access removed"));
    gates.forEach((gate) => gate.resolve());
    await Promise.all(turns.map((turn) => turn.pending));
    expect(effects).toEqual(["unrelated"]);
  } finally {
    gates.forEach((gate) => gate.resolve());
    await Promise.allSettled(turns.map((turn) => turn.pending));
  }
});

describe("group turn of a command-line agent", () => {
  async function setup() {
    await ensureMcpLoopbackServer();
    const { ownerToken: runtimeOwnerToken } = mcp.runtime();
    const recorded: Record<string, Array<string | undefined>> = {};
    execute.mockImplementation(async () => {
      await Promise.resolve();
      const messageId = getGroupThreadTurn()?.messageId;
      recordGroupThreadReply({ text: `answer in ${messageId}` });
      return { content: [{ type: "text", text: messageId ?? "no group turn" }] };
    });
    return {
      recorded,
      inTurn: <T>(messageId: string, run: () => Promise<T>) =>
        withGroupThreadTurn(
          {
            turn: { agentId: "reviewer", name: "Reviewer", round: 1, messageId },
            recordReply: ({ text }) => (recorded[messageId] ??= []).push(text),
          },
          run,
        ),
      grant: async (runId: string) => {
        const admission = mcp.prepareAdmission(runId, "mcp-scope-proof");
        admissions.push(admission);
        return mcp.captureGrant(
          {
            context: { sessionKey: "agent:main:scope-proof", senderIsOwner: true },
            runtimeOwnerToken,
            admittedRunContext: await admission.admit("gateway", `gateway-${runId}`),
            toolPolicyConfig: {},
          },
          `capture-${runId}`,
        );
      },
      reuse: (session: { token: string }, next: { token: string; captureKey: string }) => {
        const reused = { token: session.token, captureKey: `${next.captureKey}-reused` };
        expect(
          transferMcpLoopbackClientGrant({
            sourceToken: next.token,
            targetToken: session.token,
            runtimeOwnerToken,
          }),
        ).toBe(true);
        expect(
          activateMcpLoopbackClientGrantCapture({ ...reused, runtimeOwnerToken }),
        ).toBeTruthy();
        return reused;
      },
    };
  }
  const answered = (text: string) => ({ result: { content: [{ text }], isError: false } });

  it("exposes only the active turn's exported traceparent inside a bridged plugin handler", async () => {
    const { grant, reuse } = await setup();
    const observed: Array<string | undefined> = [];
    const legacy: unknown[] = [];
    const optedIn: unknown[] = [];
    const trace = { traceId: "1".repeat(32), spanId: "2".repeat(16) };
    onTestFinished(
      registerDiagnosticTracePropagationBridge({
        resolveTraceContext: (active) =>
          active.spanId === trace.spanId
            ? {
                ...active,
                spanId: "3".repeat(16),
                traceFlags: "01",
                exportEligible: true,
                traceState: "vendor=value",
              }
            : undefined,
      }),
    );
    execute.mockImplementation(async () => {
      await Promise.resolve();
      observed.push(formatDiagnosticTraceparent(getActiveDiagnosticTraceContext()));
      legacy.push(captureMcpTrace(false));
      optedIn.push(captureMcpTrace(true));
      return completed;
    });
    const traced = await runWithDiagnosticTraceContext(trace, () => grant("traced"));
    expect(await callTool(traced)).toMatchObject({ result: { ...completed, isError: false } });
    const untraced = reuse(traced, await grant("untraced"));
    expect(await callTool(untraced)).toMatchObject({ result: { ...completed, isError: false } });
    const traceparent = "00-11111111111111111111111111111111-3333333333333333-01";
    expect(observed).toEqual([traceparent, undefined]);
    expect(legacy).toEqual([undefined, undefined]);
    expect(optedIn).toEqual([{ traceparent, tracestate: "vendor=value" }, undefined]);
  });

  it("records each answer in its own group, also when the next turn reuses the session", async () => {
    const { recorded, inTurn, grant, reuse } = await setup();
    const both = createDeferred();
    let ready = 0;
    const answerTogether = (id: string) =>
      inTurn(id, async () => {
        const session = await grant(id);
        if (++ready === 2) {
          both.resolve();
        }
        await both.promise;
        expect(await callTool(session)).toMatchObject(answered(id));
        return session;
      });
    const [session] = await Promise.all([answerTogether("group-a"), answerTogether("group-b")]);

    await inTurn("group-a-next", async () => {
      const reused = reuse(session, await grant("group-a-next"));
      expect(await callTool(reused)).toMatchObject(answered("group-a-next"));
    });
    const direct = reuse(session, await grant("direct"));
    expect(await callTool(direct)).toMatchObject(answered("no group turn"));

    expect(recorded).toEqual({
      "group-a": ["answer in group-a"],
      "group-b": ["answer in group-b"],
      "group-a-next": ["answer in group-a-next"],
    });
  });

  it("runs a late tool call without recording an answer in the ended or the next turn", async () => {
    const { recorded, inTurn, grant } = await setup();
    const late = await inTurn("ended", () => grant("ended"));

    await inTurn("next", async () => {
      expect(await callTool(late)).toMatchObject(answered("no group turn"));
    });

    expect(recorded).toEqual({});
  });
});
