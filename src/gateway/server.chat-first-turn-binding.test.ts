import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { sessionManagerReloadTranscriptCohort } from "../agents/sessions/session-manager-core.js";
import { SessionManager } from "../agents/sessions/session-manager.js";
import {
  loadExactSessionEntryReadOnly,
  loadTranscriptEvents,
} from "../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as execRequest from "../infra/exec-request-context.js";
import { requireActivePluginRegistry } from "../plugins/runtime.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import { reportGitHubPublicationTranscript } from "./github-publication-transcript.js";
import {
  createProductState,
  productModelConfig,
  productProvider,
} from "./server.chat-product.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it("binds native chat.send through stop, resume, and completed-turn follow-up", async () => {
  const state = await createProductState("first-turn-binding");
  const runId = "first-native-turn";
  const sessionKey = "agent:main:first-turn-binding";
  const partial = "This is the first native assistant partial.";
  const providerResponse = createDeferred<ServerResponse>();
  const providerClosed = createDeferred();
  const firstDelta = createDeferred();
  const terminal = createDeferred();
  const persistedPartial = createDeferred();
  const requestBodies: string[] = [];
  const providerServer = createServer((request, response) => {
    void (async () => {
      requestBodies.push(await readRequestText(request));
      if (requestBodies.length > 1) {
        writeOpenAiResponsesText(response, {
          text: "The same conversation resumed.",
          messageId: `resumed-message-${requestBodies.length}`,
          responseId: `resumed-response-${requestBodies.length}`,
        });
        return;
      }
      response.once("close", () => providerClosed.resolve());
      providerResponse.resolve(response);
    })().catch((error: unknown) => response.writeHead(500).end(String(error)));
  });
  let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined = undefined;
  const lifecycle: Array<{ phase?: unknown; sessionId?: unknown; aborted?: unknown }> = [];
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => state.cleanup());
  cleanup.defer(async () => {
    if (gateway) {
      await disconnectGatewayClient(gateway.client);
      await gateway.server.close({ reason: "first-turn binding test cleanup" });
    }
  });
  cleanup.defer(() => closeProvider(providerServer));
  const provider = buildMockOpenAiResponsesProvider(
    await listenProvider(providerServer),
    "first-turn",
  );
  const modelConfig = productModelConfig(state.workspaceDir, provider);
  const cfg = {
    cron: { enabled: false },
    agents: { defaults: modelConfig.defaults },
    models: modelConfig.models,
    plugins: { slots: { memory: "none" } },
    tools: { profile: "minimal" },
    gateway: { auth: { mode: "token", token: "first-turn-test" } },
  } satisfies OpenClawConfig;
  gateway = await startGatewayWithClient({
    cfg,
    configPath: state.configPath,
    token: "first-turn-test",
    scopes: ["operator.admin", "operator.read", "operator.write"],
    onEvent: (event) => {
      const payload = event.payload;
      if (!isRecord(payload) || payload.runId !== runId) {
        return;
      }
      if (
        event.event === "session.message" &&
        payload.sessionKey === sessionKey &&
        isRecord(payload.message) &&
        payload.message.role === "assistant"
      ) {
        persistedPartial.resolve();
      }
      if (event.event === "chat" && payload.state === "delta") {
        firstDelta.resolve();
      }
      if (event.event === "chat" && payload.state === "aborted") {
        terminal.resolve();
      }
      if (event.event === "agent" && payload.stream === "lifecycle") {
        lifecycle.push({
          ...(isRecord(payload.data) ? payload.data : {}),
          sessionId: payload.sessionId,
        });
      }
    },
  });
  const historyForSession = () =>
    gateway!.client.request<{
      sessionId: string;
      sessionInfo: { activeLeafEntryId: string | null };
    }>("chat.history", { sessionKey });
  expect(loadExactSessionEntryReadOnly({ sessionKey })?.entry).toBeUndefined();
  await gateway.client.request("sessions.messages.subscribe", { key: sessionKey });
  expect(
    await gateway.client.request("chat.send", {
      sessionKey,
      message: "Start a reply and wait for Stop.",
      idempotencyKey: runId,
    }),
  ).toMatchObject({ runId, status: "started" });
  const response = await providerResponse.promise;
  const sessionId = expectDefined(
    loadExactSessionEntryReadOnly({ sessionKey })?.entry.sessionId,
    "native session",
  );
  expect(sessionId).not.toBe(runId);
  const requestOwners = execRequest.activeExecRequestOwners(
    { runId, sessionKey, sessionId, agentId: "main" },
    () => true,
  );
  expect(requestOwners).toMatchObject([
    {
      identity: {
        runId,
        sessionId,
        ownerConnId: expect.any(String),
      },
    },
  ]);
  expect(execRequest.activeExecRequestOwners({ runId, sessionId: runId }, () => true)).toEqual([]);
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: {
        type: "message",
        id: "first-message",
        role: "assistant",
        content: [],
        status: "in_progress",
      },
    },
    {
      type: "response.output_text.delta",
      item_id: "first-message",
      output_index: 0,
      content_index: 0,
      delta: partial,
    },
  ]) {
    response.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  await firstDelta.promise;
  expect(lifecycle).toContainEqual(expect.objectContaining({ phase: "start", sessionId }));
  const history = await historyForSession();
  expect(history).toMatchObject({
    sessionId,
    sessionInfo: { activeLeafEntryId: expect.any(String) },
  });
  const transcriptScope = { sessionKey, sessionId, agentId: "main" };
  const stopParams = {
    sessionKey,
    message: "/stop",
    sessionId: history.sessionId,
    expectedLeafEntryId: history.sessionInfo.activeLeafEntryId,
  };
  await expect(
    gateway.client.request("chat.send", {
      ...stopParams,
      idempotencyKey: "stop-first-native-turn",
    }),
  ).resolves.toMatchObject({ ok: true, aborted: true, runIds: [runId] });
  expect(requestOwners[0]?.signal.aborted).toBe(true);
  await terminal.promise;
  await providerClosed.promise;
  expect
    .soft(loadExactSessionEntryReadOnly({ sessionKey })?.entry, JSON.stringify(lifecycle))
    .toMatchObject({
      sessionId,
      status: "killed",
      abortedLastRun: true,
    });
  await vi.waitFor(() =>
    expect(lifecycle).toContainEqual(
      expect.objectContaining({
        phase: "end",
        status: "cancelled",
        aborted: true,
        stopReason: "stop",
        sessionId,
      }),
    ),
  );
  await persistedPartial.promise;
  const events = await loadTranscriptEvents(transcriptScope);
  expect(events).toContainEqual(
    expect.objectContaining({
      message: expect.objectContaining({
        openclawDisplayContent: [{ type: "text", text: partial }],
        openclawAbort: { aborted: true, origin: "stop-command", runId },
      }),
    }),
  );
  expect(requestBodies).toHaveLength(1);
  const currentHistory = await historyForSession();
  expect(currentHistory.sessionId).toBe(sessionId);
  const nextRunId = "resume-after-stop";
  expect(
    await gateway.client.request("chat.send", {
      sessionKey,
      sessionId,
      expectedLeafEntryId: currentHistory.sessionInfo.activeLeafEntryId,
      message: "Continue this conversation.",
      idempotencyKey: nextRunId,
    }),
  ).toMatchObject({ runId: nextRunId, status: "started" });
  expect(await gateway.client.request("agent.wait", { runId: nextRunId })).toMatchObject({
    status: "ok",
  });
  expect(requestBodies).toHaveLength(2);
  const completedHistory = await historyForSession();
  const followupRunId = "follow-up-after-completion";
  expect(
    await gateway.client.request("chat.send", {
      sessionKey,
      sessionId,
      expectedLeafEntryId: completedHistory.sessionInfo.activeLeafEntryId,
      message: "Follow up after the completed reply.",
      idempotencyKey: followupRunId,
    }),
  ).toMatchObject({ runId: followupRunId, status: "started" });
  expect(await gateway.client.request("agent.wait", { runId: followupRunId })).toMatchObject({
    status: "ok",
  });
  expect(requestBodies).toHaveLength(3);
  expect(requestBodies[2]).toContain("Continue this conversation.");
  expect(requestBodies[2]).toContain("The same conversation resumed.");
  expect(await loadTranscriptEvents(transcriptScope)).toEqual(expect.arrayContaining(events));
  expect(loadExactSessionEntryReadOnly({ sessionKey })?.entry).toMatchObject({ sessionId });
});

it("button and typed Stop reach native work from each agent's first chat and spare another chat's", async () => {
  const state = await createProductState("first-chat-native-stop");
  const providerErrors: unknown[] = [];
  const providerServer = productProvider(providerErrors, (_body, response) => {
    writeOpenAiResponsesText(response, {
      text: "The server is running.",
      messageId: randomUUID(),
      responseId: randomUUID(),
    });
  });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => state.cleanup());
  cleanup.defer(() => closeProvider(providerServer));
  const custody = new Map<string, execRequest.ExecRequestCustody>();
  const originalTurn = execRequest.withExecRequestTurn;
  const captureTurn = vi
    .spyOn(execRequest, "withExecRequestTurn")
    .mockImplementation(<T>(params: Parameters<typeof originalTurn>[0], run: () => Promise<T>) =>
      originalTurn(params, async () => {
        const captured = execRequest.captureExecRequestCustody(params.identity);
        if (captured && params.identity.runId) {
          custody.set(params.identity.runId, captured);
        }
        return run();
      }),
    );
  cleanup.defer(() => captureTurn.mockRestore());
  const model = productModelConfig(
    state.workspaceDir,
    buildMockOpenAiResponsesProvider(await listenProvider(providerServer), "first-chat-stop"),
  );
  const token = "first-chat-native-stop";
  const { client, server } = await startGatewayWithClient({
    cfg: {
      cron: { enabled: false },
      agents: {
        ownership: "explicit",
        defaults: model.defaults,
        entries: { main: {}, helper: {} },
      },
      models: model.models,
      plugins: { slots: { memory: "none" } },
      tools: { profile: "minimal" },
      // With the Control UI on, startup already creates each configured agent's database.
      gateway: { auth: { mode: "token", token }, controlUi: { enabled: false } },
    },
    configPath: state.configPath,
    token,
    scopes: ["operator.admin", "operator.read", "operator.write"],
  });
  cleanup.defer(async () => {
    await disconnectGatewayClient(client);
    await server.close({ reason: "first chat native Stop test cleanup" });
  });
  const start = async (agentId: string, name: string) => {
    const sessionKey = `agent:${agentId}:${name}-chat`;
    const runId = `start-${agentId}-${name}`;
    await client.request("chat.send", {
      sessionKey,
      message: `Start the ${name} server.`,
      idempotencyKey: runId,
    });
    expect(await client.request("agent.wait", { runId })).toMatchObject({ status: "ok" });
    return {
      sessionKey,
      requestCustody: expectDefined(custody.get(runId), `${name} request custody`),
      cancel: vi.fn(),
    };
  };
  const startFirst = async (agentId: string) => {
    expect(existsSync(resolveOpenClawAgentSqlitePath({ agentId }))).toBe(false);
    return start(agentId, "first");
  };
  const button = await startFirst("main");
  const typed = await startFirst("helper");
  const other = await start("main", "other");
  const hooks = requireActivePluginRegistry().agentHarnesses;
  const registration = {
    pluginId: "core",
    source: "runtime",
    harness: {
      id: "first-chat-native-stop",
      label: "Native Stop fixture",
      supports: () => ({ supported: false }),
      runAttempt: async () => {
        throw new Error("No inference in cancellation fixture");
      },
      withDescendantCancellation: (params, run) =>
        run(async () => {
          const selected = [button, typed, other].filter((work) =>
            params.acceptsRequest(work.requestCustody),
          );
          selected.forEach((work) => work.cancel());
          return { killed: selected.length, cancelledRequesters: [] };
        }),
    },
  } satisfies (typeof hooks)[number];
  hooks.push(registration);
  cleanup.defer(() => {
    hooks.splice(hooks.indexOf(registration), 1);
  });

  await client.request("sessions.abort", { key: button.sessionKey, userInitiated: true });
  await vi.waitFor(() => expect(button.cancel).toHaveBeenCalledOnce(), { timeout: 10_000 });
  expect(typed.cancel).not.toHaveBeenCalled();

  await client.request("chat.send", {
    sessionKey: typed.sessionKey,
    message: "/stop",
    idempotencyKey: "typed-stop",
  });
  await vi.waitFor(() => expect(typed.cancel).toHaveBeenCalledOnce(), { timeout: 10_000 });
  expect(button.cancel).toHaveBeenCalledOnce();
  expect(other.cancel).not.toHaveBeenCalled();
  expect(providerErrors).toEqual([]);
});

it("answers a follow-up when a GitHub publication receipt arrives during startup", async () => {
  const state = await createProductState("publication-during-chat-startup");
  const sessionKey = "agent:main:publication-during-chat-startup";
  const requests: string[] = [];
  const providerErrors: unknown[] = [];
  const providerServer = productProvider(providerErrors, (body, response) => {
    const index = requests.push(body);
    writeOpenAiResponsesText(response, {
      text: index === 1 ? "The draft is underway." : "The follow-up was answered.",
      messageId: `message-${index}`,
      responseId: `response-${index}`,
    });
  });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => state.cleanup());
  cleanup.defer(() => closeProvider(providerServer));
  const provider = buildMockOpenAiResponsesProvider(
    await listenProvider(providerServer),
    "receipt",
  );
  const model = productModelConfig(state.workspaceDir, provider);
  const token = "publication-startup-test";
  const requestId = "publication-receipt-during-follow-up";
  const liveReceipts: unknown[] = [];
  const { client, server } = await startGatewayWithClient({
    cfg: {
      cron: { enabled: false },
      agents: { defaults: model.defaults },
      models: model.models,
      plugins: { slots: { memory: "none" } },
      tools: { profile: "minimal" },
      gateway: { auth: { mode: "token", token } },
    },
    configPath: state.configPath,
    token,
    scopes: ["operator.admin", "operator.read", "operator.write"],
    onEvent: ({ event, payload }) => {
      if (
        event === "session.message" &&
        isRecord(payload) &&
        isRecord(payload.message) &&
        payload.message.responseId === `github-publication:${requestId}`
      ) {
        liveReceipts.push(payload);
      }
    },
  });
  cleanup.defer(async () => {
    await disconnectGatewayClient(client);
    await server.close({ reason: "publication startup test cleanup" });
  });
  const send = async (message: string, runId: string) => {
    expect(
      await client.request("chat.send", { sessionKey, message, idempotencyKey: runId }),
    ).toMatchObject({ runId, status: "started" });
    return client.request("agent.wait", { runId });
  };
  const initialRunId = "turn-that-requested-publication";
  expect(await send("Open a draft for the change.", initialRunId)).toMatchObject({ status: "ok" });
  const entry = expectDefined(loadExactSessionEntryReadOnly({ sessionKey })?.entry, "session");
  await client.request("sessions.messages.subscribe", { key: sessionKey });
  const receiptUrl = "https://github.com/example/repository/pull/1";
  const atReplay = createDeferred();
  const publication = atReplay.promise.then(() =>
    reportGitHubPublicationTranscript(
      () => import("./session-utils.js"),
      {
        markReportedAsync: async () => {},
        readReportLifecycleAsync: async () => entry.lifecycleRevision ?? null,
      },
      {
        agentId: "main",
        sessionKey,
        sessionId: entry.sessionId,
        runId: initialRunId,
        result: {
          status: "published",
          requestId,
          repository: "example/repository",
          branch: "draft-change",
          url: receiptUrl,
          headCommit: "a".repeat(40),
        },
      },
    ),
  );
  const reload = SessionManager.prototype[sessionManagerReloadTranscriptCohort];
  const gate = vi.spyOn(SessionManager.prototype, sessionManagerReloadTranscriptCohort);
  cleanup.defer(() => {
    gate.mockRestore();
  });
  gate.mockImplementation(async function (this: SessionManager, ...args) {
    if (args[0].sessionKey === sessionKey) {
      atReplay.resolve();
      await publication;
    }
    return reload.apply(this, args);
  });

  const followUp = "Does this cover every case?";
  const outcome = await send(followUp, "follow-up-during-publication");
  await vi.waitFor(() =>
    expect(liveReceipts).toEqual([
      expect.objectContaining({ sessionKey, runId: initialRunId, messageId: expect.any(String) }),
    ]),
  );
  const history = await client.request<{ messages: unknown[] }>("chat.history", { sessionKey });
  const messages = history.messages.map((message) => JSON.stringify(message));
  expect(messages.filter((message) => message.includes(receiptUrl))).toHaveLength(1);
  expect(outcome).toMatchObject({ status: "ok" });
  expect(requests).toHaveLength(2);
  const request = expectDefined(requests[1], "follow-up provider request");
  expect(request).toContain(followUp);
  expect(request.split(receiptUrl)).toHaveLength(2);
  expect(request.indexOf(receiptUrl)).toBeGreaterThan(request.indexOf(followUp));
  expect(messages.filter((message) => message.includes(followUp))).toHaveLength(1);
  expect(
    messages.filter((message) => message.includes("The follow-up was answered.")),
  ).toHaveLength(1);
  expect(providerErrors).toEqual([]);
});
