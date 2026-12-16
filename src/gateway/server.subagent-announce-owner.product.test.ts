import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, expect, it, vi } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withTestTimeout } from "../../test/helpers/promise.js";
import { resetSubagentRegistryForTests } from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { readSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { hasLiveAgentRunContext } from "../infra/agent-run-registry.js";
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
  const opsStarted = createDeferred();
  const releaseOps = createDeferred();
  const childStarted = createDeferred();
  const releaseChild = createDeferred();
  const childAccepted = createDeferred<ChildSpawnReceipt | undefined>();
  const requests: string[] = [];
  let opsRequests = 0;
  const reply = (response: ServerResponse, text: string, id: string) =>
    writeOpenAiResponsesText(response, { text, messageId: id, responseId: `${id}_response` });
  async function handleRequest(request: IncomingMessage, response: ServerResponse) {
    const body = await readRequestText(request);
    requests.push(body);
    // Hold the peer turn at the provider so requester activity overlaps deterministically.
    if (body.includes(opsPrompt)) {
      if (++opsRequests === 1) {
        opsStarted.resolve();
        await releaseOps.promise;
      }
      reply(response, "Operations turn complete.", `ops_${opsRequests}`);
      return;
    }
    if (body.includes(parentPrompt)) {
      // A private completion returns to the same research transcript through a new agent turn.
      if (body.includes(childResult)) {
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
      childAccepted.resolve(childReceipt);
      reply(response, "Research child accepted.", "research_parent");
      return;
    }
    if (body.includes(childTask)) {
      // Finish the child only after the parent is idle and the peer agent is active.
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
  const parentRunId = "announce-owner-research-parent";
  const gateway = await startGatewayWithClient({
    cfg: buildConfig(state.workspaceDir, `${server.baseUrl}/v1`),
    configPath: state.configPath,
    token: "announce-owner-token",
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
    await gateway.server.startupSettled;
    // Establish the research requester and its private child through public Gateway ingress.
    const parentAccepted = await send("research", parentPrompt, parentRunId);
    expect(parentAccepted.runId).toBe(parentRunId);
    const child = await withTestTimeout(
      childAccepted.promise,
      30_000,
      "Research parent never returned the spawn tool output",
    );
    if (!child) {
      throw new Error("Research parent did not receive an accepted child receipt");
    }
    await withTestTimeout(
      childStarted.promise,
      30_000,
      "Research child never reached the provider",
    );
    // A chat frame is not a settlement barrier. Observe this exact run, not the shared bare key.
    await wait(parentRunId);
    await vi.waitUntil(() => !hasLiveAgentRunContext(parentRunId), { timeout: 30_000 });
    const readChild = () =>
      readSessionEntryReadOnlyInWorker({ agentId: "research", sessionKey: child.childSessionKey });
    expect(await readChild()).toBeDefined();

    // Keep a different agent's identical bare key active while the child completes.
    const opsAccepted = await send("ops", opsPrompt, "announce-owner-ops");
    await withTestTimeout(opsStarted.promise, 30_000, "Ops peer never reached the provider");

    releaseChild.resolve();
    await wait(child.runId);
    // Prove deletion of the previously observed row, even if a change notification was missed.
    // Gateway-wide idle would deadlock here: the ops provider is deliberately still blocked.
    await vi.waitUntil(async () => (await readChild()) === undefined, { timeout: 30_000 });

    const researchRequests = requests.filter((body) => body.includes(parentPrompt));
    expect(researchRequests.some((body) => body.includes(childResult))).toBe(true);
    releaseOps.resolve();
    await wait(opsAccepted.runId);
    const completedOpsRequests = requests.filter((body) => body.includes(opsPrompt));
    expect(completedOpsRequests.some((body) => body.includes(childResult))).toBe(false);
    // History records the completion receipt, never the private child result.
    type HistoryMessage = { subagentCompletions?: unknown[] };
    const { messages } = await gateway.client.request<{ messages: HistoryMessage[] }>(
      "chat.history",
      { sessionKey: "global", agentId: "research" },
    );
    expect(messages.flatMap((message) => message.subagentCompletions ?? [])).toContainEqual(
      expect.objectContaining({ runId: child.runId, sessionKey: child.childSessionKey }),
    );
    expect(JSON.stringify(messages)).not.toContain(childResult);
  } finally {
    releaseChild.resolve();
    releaseOps.resolve();
    await disconnectGatewayClient(gateway.client);
    await gateway.server.close({ reason: "subagent announce owner proof complete" });
    await server.close();
    await state.cleanup();
  }
});
