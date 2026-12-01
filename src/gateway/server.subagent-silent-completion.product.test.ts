import { afterEach, expect, it } from "vitest";
import { readRequestText } from "../../test/helpers/gateway-integration-fixtures.js";
import { startOpenAiResponsesModelServer } from "../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { subscribeSubagentRunChanges } from "../agents/subagents/registry/subagent-registry-publication.js";
import { listSubagentRunsForRequester } from "../agents/subagents/registry/subagent-registry-read.js";
import { resetSubagentRegistryForTests } from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { peekSystemEvents } from "../infra/system-events.js";
import { createOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { writeToolCall } from "./gateway-provider-fixture.test-support.js";
import {
  createSubagentModelConfig,
  findSubagentSpawnReceipt,
  type SpawnReceipt,
} from "./server.subagent-stop-settlement.product.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";

afterEach(() => resetSubagentRegistryForTests({ persist: false }));

it("settles silent and visible parent completions once through the real provider and registry", async () => {
  const requests: string[] = [];
  let completionReply = "NO_REPLY";
  let completionRequests = 0;
  const publicUpdate =
    "I reviewed the first pass and asked the worker to check the remaining files.";
  const privateReview = "PRIVATE_REVIEW_NOT_FOR_CHAT";
  let reportProgress = false;
  let sequence = 0;
  let parentPrompt = "";
  let childTask = "";
  let childResult = "";
  let completionTarget: "parent" | "user" = "parent";
  let releaseChild = createDeferred();
  let childAccepted = createDeferred<SpawnReceipt>();
  const model = await startOpenAiResponsesModelServer({
    modelId: "quiet-completion",
    bindError: "Expected quiet completion model server address",
    onRequest: async (request, response) => {
      const body = await readRequestText(request);
      requests.push(body);
      const reply = (text: string) => {
        const id = `quiet_${++sequence}`;
        writeOpenAiResponsesText(response, { text, messageId: id, responseId: `${id}_response` });
      };
      if (body.includes(parentPrompt)) {
        if (body.includes(childResult)) {
          completionRequests++;
          if (
            reportProgress &&
            completionRequests === 1 &&
            body.includes("send one brief update in this chat")
          ) {
            writeToolCall(response, "message", {
              action: "send",
              message: publicUpdate,
              final: false,
            });
          } else {
            // A scripted model keeps routing and transcript assertions deterministic.
            reply(
              reportProgress && completionRequests <= 2
                ? privateReview
                : completionRequests === 1
                  ? completionReply
                  : "Unexpected extra completion turn.",
            );
          }
        } else if (!body.includes("function_call_output")) {
          writeToolCall(response, "sessions_spawn", {
            task: childTask,
            context: "isolated",
            ...(completionTarget === "parent" ? { completionTarget } : {}),
            cleanup: "keep",
          });
        } else {
          const receipt = findSubagentSpawnReceipt(JSON.parse(body) as unknown);
          if (receipt) {
            childAccepted.resolve(receipt);
          }
          reply("Child accepted.");
        }
      } else {
        await releaseChild.promise;
        reply(childResult);
      }
    },
  });
  const state = await createOpenClawTestState({ label: "quiet-subagent-completion" });
  const cfg = createSubagentModelConfig(state.workspaceDir, {
    baseUrl: `${model.baseUrl}/v1`,
    modelId: "quiet-completion",
    runtime: true,
  });
  const gateway = await startGatewayWithClient({
    cfg: { ...cfg, tools: { ...cfg.tools, alsoAllow: ["message"] } },
    configPath: state.configPath,
    token: "quiet-completion-token",
  });
  await runQaGatewayFixture(
    async () => {
      await gateway.server.startupSettled;
      for (const target of ["parent", "user"] as const) {
        for (const text of [
          "NO_REPLY",
          "",
          "The child result is ready.",
          ...(target === "parent" ? [privateReview] : []),
        ]) {
          completionTarget = target;
          completionReply = text;
          reportProgress = text === privateReview;
          completionRequests = 0;
          const key = `quiet_${target}_${sequence}`;
          const sessionKey = reportProgress ? `agent:main:dashboard:${key}` : `agent:main:${key}`;
          parentPrompt = `Spawn research for ${key}.`;
          childTask = `Return research for ${key}.`;
          childResult = `CHILD_RESULT_${key}`;
          releaseChild = createDeferred();
          childAccepted = createDeferred<SpawnReceipt>();
          const params = { sessionKey, message: parentPrompt, idempotencyKey: key, deliver: false };
          const parent = reportProgress
            ? gateway.client
                .request<{ runId: string }>("chat.send", params)
                .then(({ runId }) =>
                  gateway.client.request("agent.wait", { runId, timeoutMs: 30_000 }),
                )
            : gateway.client.request("agent", params, { expectFinal: true });
          const child = await childAccepted.promise;
          await parent;
          const delivered = createDeferred();
          const observe = () => {
            if (listSubagentRunsForRequester(sessionKey)[0]?.delivery?.status === "delivered") {
              delivered.resolve();
            }
          };
          const stop = subscribeSubagentRunChanges("persistence", observe);
          try {
            releaseChild.resolve();
            observe();
            await delivered.promise;
            expect(listSubagentRunsForRequester(sessionKey)).toEqual([
              expect.objectContaining({
                runId: child.runId,
                delivery: expect.objectContaining({ status: "delivered" }),
              }),
            ]);
          } finally {
            stop();
          }
          if (!reportProgress) {
            expect(completionRequests, `${target} completion ${JSON.stringify(text)}`).toBe(1);
          }
          expect(peekSystemEvents(sessionKey).join("\n")).not.toContain("delivery is blocked");
          const history = await gateway.client.request<{
            messages: { role?: string; content?: { type?: string; text?: string }[] }[];
          }>("chat.history", { sessionKey });
          expect(JSON.stringify(history)).not.toContain("delivery is blocked");
          if (reportProgress) {
            expect(
              history.messages.filter(
                (message) =>
                  message.role === "assistant" &&
                  message.content?.some(
                    (block) => block.type === "text" && block.text === publicUpdate,
                  ),
              ),
            ).toHaveLength(1);
            expect(JSON.stringify(history)).not.toContain(privateReview);
            expect(JSON.stringify(history)).not.toContain(childResult);
            expect(completionRequests).toBe(2);
          }
          const childHistory = await gateway.client.request("chat.history", {
            sessionKey: child.childSessionKey,
          });
          expect(JSON.stringify(childHistory)).toContain(childResult);
          if (target === "user" && text) {
            expect(JSON.stringify(history)).toContain(
              text === "NO_REPLY" ? "Child accepted." : text,
            );
          }
        }
      }
      expect(requests.some((body) => body.includes("NO_REPLY is not allowed"))).toBe(false);
    },
    () => releaseChild.resolve(),
    () => disconnectGatewayClient(gateway.client),
    () => gateway.server.close({ reason: "quiet completion proof complete" }),
    () => model.close(),
    () => state.cleanup(),
  );
});
