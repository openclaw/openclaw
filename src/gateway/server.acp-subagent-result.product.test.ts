import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { getAcpSessionManager } from "../acp/control-plane/manager.js";
import {
  INTERNAL_RUNTIME_CONTEXT_BEGIN,
  INTERNAL_RUNTIME_CONTEXT_END,
} from "../agents/internal-runtime-context.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { mutateSubagentRuns } from "../agents/subagents/registry/subagent-registry-persistence.js";
import { resumeSubagentRun } from "../agents/subagents/registry/subagent-registry.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import { readSessionQueuedInputPage } from "../config/sessions/session-pending-input-history.js";
import { resolveSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target.js";
import { resolveSessionStorePathForScope } from "../config/sessions/session-store-path.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import { continueSessionQueuedInputs } from "./queued-chat-inputs.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { createGatewayBackgroundTestEnv } from "./test-helpers.env.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

const PLUGIN_ID = "acpx";
const TOKEN = "acp-subagent-result-test-token";
const TOOL = "fixture_lookup";
const AGENT = Symbol.for("acp-subagent-result-agent");

type AgentTurn = { sessionKey: string; text: string; tools: string[] };
type FakeAgent = {
  turns: AgentTurn[];
  answers: Map<string, string>;
  failing: Set<string>;
  declining: Set<string>;
};

const PLUGIN_SOURCE = `const {
  registerAcpRuntimeBackend,
  unregisterAcpRuntimeBackend,
  tryDispatchAcpReplyHook,
} = require("openclaw/plugin-sdk/acp-runtime");
const agent = () => globalThis[Symbol.for("acp-subagent-result-agent")];
module.exports = {
  id: "${PLUGIN_ID}",
  register(api) {
    const runtime = {
      ownerAwareSessions: 1,
      async ensureSession(input) {
        return {
          agentId: input.agentId,
          sessionKey: input.sessionKey,
          backend: "${PLUGIN_ID}",
          runtimeSessionName: input.sessionKey,
          backendSessionId: "fixture-" + input.sessionKey,
        };
      },
      getCapabilities: () => ({ controls: [] }),
      async *runTurn({ handle, text, host }) {
        const { sessionKey } = handle;
        const loopback = await host?.openToolLoopback?.({ tools: "plugin" });
        agent().turns.push({ sessionKey, text, tools: [...(loopback?.toolNames ?? [])] });
        if (agent().failing.delete(sessionKey)) throw new Error("The ACP agent crashed.");
        yield { type: "text_delta", text: agent().answers.get(sessionKey) };
        yield { type: "done", stopReason: "end_turn" };
      },
      async cancel() {},
      async close() {},
    };
    api.registerTool({
      name: "${TOOL}",
      label: "Fixture lookup",
      description: "Look up a fixture value.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      execute: async () => ({ content: [{ type: "text", text: "found" }] }),
    });
    api.registerService({
      id: "${PLUGIN_ID}",
      start() { registerAcpRuntimeBackend({ id: "${PLUGIN_ID}", runtime }); },
      stop() { unregisterAcpRuntimeBackend("${PLUGIN_ID}"); },
    });
    api.on(
      "reply_dispatch",
      (event, context) =>
        agent().declining.has(event.sessionKey) ? undefined : tryDispatchAcpReplyHook(event, context),
      { eligibleDispatchKinds: ["acp"] },
    );
  },
};
`;

it("hands a helper's result to its ACP parent", { timeout: 180_000 }, async () => {
  const state = await createOpenClawTestState({
    label: "acp-subagent-result",
    env: {
      ...createGatewayBackgroundTestEnv(TOKEN),
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      OPENCLAW_GATEWAY_TOKEN: undefined,
      OPENCLAW_GATEWAY_PASSWORD: undefined,
    },
  });
  await using cleanup = new AsyncDisposableStack();
  cleanup.defer(() => state.cleanup());
  const agent: FakeAgent = {
    turns: [],
    answers: new Map(),
    failing: new Set(),
    declining: new Set(),
  };
  Reflect.set(globalThis, AGENT, agent);
  cleanup.defer(() => {
    Reflect.deleteProperty(globalThis, AGENT);
  });
  const nativeInputs: string[] = [];
  const providerServer = createServer((request, response) => {
    void (async () => {
      nativeInputs.push(await readRequestText(request));
      writeOpenAiResponsesText(response, {
        text: "The built-in agent read it.",
        messageId: `native-message-${nativeInputs.length}`,
        responseId: `native-response-${nativeInputs.length}`,
      });
    })().catch((error: unknown) => response.writeHead(500).end(String(error)));
  });
  cleanup.defer(() => closeProvider(providerServer));
  const native = buildMockOpenAiResponsesProvider(
    await listenProvider(providerServer),
    "native-default",
  );
  await state.writeJson("acp-plugin/package.json", {
    name: PLUGIN_ID,
    type: "commonjs",
    peerDependencies: { openclaw: ">=2026.9.5" },
    openclaw: { extensions: ["./index.cjs"] },
  });
  await state.writeJson("acp-plugin/openclaw.plugin.json", {
    id: PLUGIN_ID,
    activation: { onStartup: true },
    contracts: { tools: [TOOL] },
    configSchema: { type: "object", additionalProperties: false, properties: {} },
  });
  await state.writeText("acp-plugin/index.cjs", PLUGIN_SOURCE);
  const cfg: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      defaults: {
        workspace: state.workspaceDir,
        skipBootstrap: true,
        model: { primary: native.modelRef },
        models: {
          [native.modelRef]: {
            agentRuntime: { id: "openclaw" },
            params: { transport: "sse", openaiWsWarmup: false },
          },
        },
      },
      entries: {
        main: { runtime: { type: "acp", acp: { agent: "cursor", backend: PLUGIN_ID } } },
      },
    },
    acp: {
      enabled: true,
      backend: PLUGIN_ID,
      allowedAgents: ["cursor"],
      stream: { deliveryMode: "live" },
    },
    models: {
      mode: "replace",
      providers: {
        [native.providerId]: { ...native.config, request: { allowPrivateNetwork: true } },
      },
    },
    plugins: {
      enabled: true,
      allow: [PLUGIN_ID],
      load: { paths: [state.statePath("acp-plugin")] },
      entries: { [PLUGIN_ID]: { enabled: true } },
      slots: { memory: "none" },
    },
    tools: { toolSearch: false, toolsBySender: { "id:guest": { deny: [TOOL] } } },
    gateway: { auth: { mode: "token", token: TOKEN } },
  };
  let resolveGatewayContext: GatewayContextResolver | undefined;
  const kernelModule = await import("./server-kernel.js");
  const createKernel = kernelModule.createGatewayKernel;
  const kernelSpy = vi
    .spyOn(kernelModule, "createGatewayKernel")
    .mockImplementation(async (...args) => {
      const kernel = await createKernel(...args);
      resolveGatewayContext = kernel.resolvePluginGatewayContext;
      return kernel;
    });
  cleanup.defer(() => kernelSpy.mockRestore());
  const liveEvents: string[] = [];
  const gateway = await startGatewayWithClient({
    cfg,
    configPath: state.configPath,
    token: TOKEN,
    scopes: ["operator.admin", "operator.read", "operator.write"],
    onEvent: (event) => {
      liveEvents.push(JSON.stringify(event));
    },
  });
  cleanup.defer(async () => {
    try {
      await disconnectGatewayClient(gateway.client);
    } finally {
      await gateway.server.close({ reason: "ACP helper result proof complete" });
    }
  });
  await gateway.server.startupSettled;

  const openChat = async (name: string, answer: string) => {
    const sessionKey = `agent:main:acp:${name}`;
    agent.answers.set(sessionKey, answer);
    const { sessionEntry } = await getAcpSessionManager().initializeSession({
      cfg,
      agentId: "main",
      sessionKey,
      agent: "cursor",
      backendId: PLUGIN_ID,
      mode: "persistent",
    });
    return { sessionKey, sessionId: sessionEntry.sessionId };
  };
  const history = async (sessionKey: string) =>
    JSON.stringify(
      (await gateway.client.request<{ messages: unknown[] }>("chat.history", { sessionKey }))
        .messages,
    );
  const count = (text: string, part: string) => text.split(part).length - 1;
  const finishHelper = async (
    name: string,
    answer: string,
    overrides: Partial<SubagentRunRecord> = {},
    prepare?: (sessionKey: string) => void,
    whileUnread?: (chat: { sessionKey: string; sessionId: string }) => Promise<void>,
  ) => {
    const { sessionKey, sessionId } = await openChat(name, answer);
    prepare?.(sessionKey);
    const runId = `helper-${name}`;
    const resultText = `Result of ${name}.`;
    const row = createSubagentRunRecord({
      runId,
      childSessionKey: `agent:main:subagent:${runId}`,
      childAgentId: "main",
      requesterSessionKey: sessionKey,
      requesterAgentId: "main",
      requesterSourcePolicy: { sender: {} },
      completionRequesterSessionId: sessionId,
      label: "Weather check",
      startedAt: Date.now() - 5_000,
      endedAt: Date.now(),
      outcome: { status: "ok" },
      expectsCompletionMessage: true,
      completion: {
        required: true,
        resultText,
        terminalReply: { disposition: "visible", text: resultText },
      },
      ...overrides,
    });
    await mutateSubagentRuns([runId], () => ({
      value: undefined,
      postimages: new Map([[runId, row]]),
    }));
    const saved = subagentRuns.get(runId);
    if (!saved || !resolveGatewayContext) {
      throw new Error("Missing the finished helper");
    }
    bindGatewayContextResolver(saved, resolveGatewayContext);
    resumeSubagentRun(runId);
    await whileUnread?.({ sessionKey, sessionId });
    await expect
      .poll(() => subagentRuns.get(runId)?.delivery?.status, { timeout: 30_000 })
      .toBe("delivered");
    const consumedPrivately = subagentRuns.get(runId)?.delivery?.consumedPrivately;
    subagentRuns.delete(runId);
    return {
      consumedPrivately,
      sessionKey,
      resultText,
      turns: agent.turns.filter((turn) => turn.sessionKey === sessionKey),
      history: await history(sessionKey),
      native: nativeInputs.filter((input) => input.includes(resultText)).length,
      live: liveEvents.filter((event) => event.includes(sessionKey)).join("\n"),
    };
  };

  const normal = await finishHelper("normal", "It will rain today.");
  expect.soft(normal.turns).toHaveLength(1);
  expect.soft(normal.turns[0]?.tools).toContain(TOOL);
  const prompt = normal.turns[0]?.text ?? "";
  expect.soft(prompt.startsWith("[OpenClaw subagent result]\n")).toBe(true);
  expect.soft(count(prompt, normal.resultText)).toBe(1);
  expect.soft(prompt).toContain("Weather check");
  expect.soft(prompt).toContain("not a new user request");
  expect.soft(prompt).not.toContain(INTERNAL_RUNTIME_CONTEXT_BEGIN);
  expect.soft(prompt).not.toContain(INTERNAL_RUNTIME_CONTEXT_END);
  expect.soft(count(normal.history, "It will rain today.")).toBe(1);
  expect.soft(normal.history).not.toContain(normal.resultText);
  expect.soft(normal.native).toBe(0);

  const declined = await finishHelper("declined", "unused", {}, (sessionKey) =>
    agent.declining.add(sessionKey),
  );
  expect.soft(declined.turns).toEqual([]);
  expect.soft(declined.native).toBe(1);
  expect.soft(declined.consumedPrivately).toBeUndefined();
  expect.soft(count(declined.history, "The built-in agent read it.")).toBe(1);

  for (const [name, requesterSourcePolicy] of Object.entries({
    "tool-list": { sender: {}, toolsAllow: ["session_status"] },
    "read-only": { sender: {}, settings: { permissionMode: "read-only" } },
    sender: { sender: { messageProvider: "webchat", senderId: "guest" } },
  })) {
    const restricted = await finishHelper(name, `Answer for ${name}.`, { requesterSourcePolicy });
    expect.soft(restricted.turns, name).toHaveLength(1);
    expect.soft(restricted.turns[0]?.tools, name).not.toContain(TOOL);
    expect.soft(count(restricted.history, `Answer for ${name}.`), name).toBe(1);
  }

  const hidden = await finishHelper("private", "Only for the parent.", {
    completionTarget: "parent",
  });
  expect.soft(hidden.turns).toHaveLength(1);
  expect.soft(hidden.history).not.toContain("Only for the parent.");
  expect.soft(hidden.live).not.toContain("Only for the parent.");
  expect.soft(hidden.consumedPrivately).toBeUndefined();

  const readByBuiltIn = await finishHelper(
    "private-declined",
    "unused",
    { completionTarget: "parent" },
    (sessionKey) => agent.declining.add(sessionKey),
  );
  expect.soft(readByBuiltIn.native).toBe(1);
  expect.soft(readByBuiltIn.consumedPrivately).toBe(true);

  const liveUntilFinal = async (sessionKey: string) => {
    const events = () => liveEvents.filter((event) => event.includes(sessionKey));
    await expect
      .poll(() => events().some((event) => event.includes('"state":"final"')), { timeout: 30_000 })
      .toBe(true);
    return events().join("\n");
  };
  const silent = await finishHelper("silent", "NO_REPLY");
  expect.soft(silent.turns).toHaveLength(1);
  expect.soft(JSON.parse(silent.history)).toHaveLength(1);
  expect.soft(silent.history).toContain("subagent_completion");
  expect.soft(silent.history).not.toContain("NO_REPLY");
  expect.soft(await liveUntilFinal(silent.sessionKey)).not.toContain("NO_REPLY");

  const silentPerson = await openChat("silent-person", "NO_REPLY");
  await gateway.client.request("chat.send", {
    sessionKey: silentPerson.sessionKey,
    message: "Hello.",
    idempotencyKey: "silent-person-message",
  });
  expect.soft(await liveUntilFinal(silentPerson.sessionKey)).not.toContain("NO_REPLY");

  const failed = await finishHelper("failed", "Answered after the crash.", {}, (sessionKey) =>
    agent.failing.add(sessionKey),
  );
  expect.soft(failed.turns).toHaveLength(2);
  expect.soft(failed.turns[1]?.text).toContain(failed.resultText);
  expect.soft(failed.native).toBe(0);
  expect.soft(count(failed.history, "The ACP agent crashed.")).toBe(1);
  expect.soft(count(failed.history, "Answered after the crash.")).toBe(1);

  const replayed = await finishHelper(
    "replayed",
    "Read after the restart.",
    {},
    undefined,
    async (chat) => {
      const agentId = "main";
      const target = {
        ...chat,
        agentId,
        storePath: resolveSqliteTargetFromSessionStorePath(
          resolveSessionStorePathForScope({ agentId, sessionKey: chat.sessionKey }, cfg),
          { agentId },
        ).path,
      };
      await expect
        .poll(async () => (await readSessionQueuedInputPage(target)).rows.length, { interval: 20 })
        .toBe(1);
      const context = resolveGatewayContext?.();
      if (!context) {
        throw new Error("Missing the Gateway context");
      }
      await continueSessionQueuedInputs(context, target, {
        signal: new AbortController().signal,
        assertCurrent() {},
      });
    },
  );

  const { sessionKey } = await openChat("person", "Hello back.");
  await gateway.client.request("chat.send", {
    sessionKey,
    message: "Hello.",
    idempotencyKey: "person-message",
  });
  await expect
    .poll(async () => count(await history(sessionKey), "Hello back."), { timeout: 30_000 })
    .toBe(1);
  expect
    .soft(agent.turns.filter((turn) => turn.sessionKey === sessionKey))
    .toEqual([{ sessionKey, text: "Hello.", tools: expect.arrayContaining([TOOL]) }]);
  await delay(2_000);
  expect
    .soft(agent.turns.filter((turn) => turn.sessionKey === replayed.sessionKey))
    .toHaveLength(1);
});
