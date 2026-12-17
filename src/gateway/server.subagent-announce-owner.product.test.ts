import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, expect, it } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { resetSubagentRegistryForTests } from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import {
  createSubagentModelConfig,
  findSubagentSpawnReceipt,
} from "./server.subagent-stop-settlement.product.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";

const opsPrompt = "Keep the operations turn active while research finishes.";
const parentPrompt = "Spawn the research child now.";
const childTask = "Return the isolated research result.";
const childResult = "RESEARCH_CHILD_RESULT_7d61b2";

type ChildSpawnReceipt = { childSessionKey: string; runId: string };

function buildConfig(workspace: string, modelUrl: string): OpenClawConfig {
  const config = createSubagentModelConfig(workspace, {
    baseUrl: modelUrl,
    modelId: "announce-owner",
    name: "Announce owner",
    runtime: true,
  });
  return {
    ...config,
    agents: {
      ...config.agents,
      ownership: "explicit",
      entries: { ops: {}, research: {} },
    },
    session: { scope: "global" },
    gateway: { controlUi: { enabled: false } },
  };
}

afterEach(() => resetSubagentRegistryForTests({ persist: false }));

it("delivers an idle requester's child completion to that requester while a peer global run is active", async () => {
  const started = performance.now();
  function mark(name: string) {
    process.stderr.write(
      `[subagent-announce-owner] ${name} +${Math.round(performance.now() - started)}ms\n`,
    );
  }
  const opsStarted = createDeferred();
  const releaseOps = createDeferred();
  const childStarted = createDeferred();
  const releaseChild = createDeferred();
  const childAccepted = createDeferred<ChildSpawnReceipt>();
  const requests: string[] = [];
  let opsRequests = 0;
  const reply = (response: ServerResponse, text: string, id: string) =>
    writeOpenAiResponsesText(response, { text, messageId: id, responseId: `${id}_response` });
  async function handleRequest(request: IncomingMessage, response: ServerResponse) {
    const body = await readRequestText(request);
    requests.push(body);
    if (body.includes(opsPrompt)) {
      if (++opsRequests === 1) {
        mark("peerStarted");
        opsStarted.resolve();
        await releaseOps.promise;
      }
      reply(response, "Operations turn complete.", `ops_${opsRequests}`);
      return;
    }
    if (body.includes(parentPrompt)) {
      if (body.includes(childResult)) {
        mark("requesterReceivedResult");
        reply(response, "NO_REPLY", "research_completion");
        return;
      }
      if (!body.includes("function_call_output")) {
        writeToolCall(
          response,
          "sessions_spawn",
          {
            task: childTask,
            context: "isolated",
            completionTarget: "parent",
            cleanup: "delete",
          },
          8,
          4,
        );
        return;
      }
      const childReceipt = findSubagentSpawnReceipt(JSON.parse(body) as unknown);
      if (childReceipt) {
        mark("childAccepted");
        childAccepted.resolve(childReceipt);
      }
      reply(response, "Research child accepted.", "research_parent");
      return;
    }
    if (body.includes(childTask)) {
      mark("childStarted");
      childStarted.resolve();
      await releaseChild.promise;
      reply(response, childResult, "research_child");
      return;
    }
    reply(response, "NO_REPLY", `fallback_${randomUUID()}`);
  }
  const server = await startOpenAiResponsesModelServer({
    modelId: "announce-owner",
    bindError: "Expected announce owner model server address",
    onRequest: async (request, response) => {
      try {
        await handleRequest(request, response);
      } catch (error) {
        response.destroy(error instanceof Error ? error : undefined);
      }
    },
  });
  const state = await createOpenClawTestState({ label: "subagent-announce-agent-owner" });
  const childDeleted = createDeferred();
  const parentTerminal = createDeferred();
  const parentRunId = "announce-owner-research-parent";
  let childSessionKey: string | undefined;
  mark("gatewayStart");
  const gateway = await startGatewayWithClient({
    cfg: buildConfig(state.workspaceDir, `${server.baseUrl}/v1`),
    configPath: state.configPath,
    token: "announce-owner-token",
    onEvent: (event) => {
      const payload = event.payload as
        | {
            reason?: unknown;
            runId?: unknown;
            sessionKey?: unknown;
            state?: unknown;
          }
        | undefined;
      if (
        event.event === "sessions.changed" &&
        payload?.reason === "delete" &&
        payload.sessionKey === childSessionKey
      ) {
        mark("childDeleted");
        childDeleted.resolve();
      }
      if (event.event === "chat" && payload?.state === "final" && payload.runId === parentRunId) {
        mark("parentFinal");
        parentTerminal.resolve();
      }
    },
  });
  const send = (agentId: string, message: string, idempotencyKey: string) =>
    gateway.client.request<{ runId: string }>("chat.send", {
      sessionKey: "global",
      agentId,
      message,
      idempotencyKey,
      deliver: false,
    });
  const wait = (runId: string) =>
    expect(
      gateway.client.request("agent.wait", { runId, timeoutMs: 30_000 }),
    ).resolves.toMatchObject({ status: "ok" });
  try {
    mark("gatewayConnected");
    await gateway.server.startupSettled;
    mark("gatewayReady");
    await gateway.client.request("sessions.subscribe", {});
    mark("parentSend");
    const parentAccepted = await send("research", parentPrompt, parentRunId);
    expect(parentAccepted.runId).toBe(parentRunId);
    await childStarted.promise;
    const child = await childAccepted.promise;
    childSessionKey = child.childSessionKey;
    await parentTerminal.promise;

    const opsAccepted = await send("ops", opsPrompt, "announce-owner-ops");
    await opsStarted.promise;

    releaseChild.resolve();
    mark("childReleased");
    await wait(child.runId);
    mark("childWaitFinished");
    await childDeleted.promise;

    const researchRequests = requests.filter((body) => body.includes(parentPrompt));
    expect(researchRequests.some((body) => body.includes(childResult))).toBe(true);
    releaseOps.resolve();
    mark("peerReleased");
    await wait(opsAccepted.runId);
    mark("peerWaitFinished");
    const completedOpsRequests = requests.filter((body) => body.includes(opsPrompt));
    expect(completedOpsRequests.some((body) => body.includes(childResult))).toBe(false);
    type HistoryMessage = { subagentCompletions?: unknown[] };
    mark("requesterHistoryRequested");
    const { messages } = await gateway.client.request<{ messages: HistoryMessage[] }>(
      "chat.history",
      { sessionKey: "global", agentId: "research" },
    );
    mark("requesterHistoryReceived");
    expect(messages.flatMap((message) => message.subagentCompletions ?? [])).toContainEqual(
      expect.objectContaining({ runId: child.runId, sessionKey: child.childSessionKey }),
    );
    expect(JSON.stringify(messages)).not.toContain(childResult);
    mark("requesterHistoryVerified");
  } finally {
    releaseChild.resolve();
    releaseOps.resolve();
    await disconnectGatewayClient(gateway.client);
    await gateway.server.close({ reason: "subagent announce owner proof complete" });
    await server.close();
    await state.cleanup();
    mark("cleanupFinished");
  }
});
