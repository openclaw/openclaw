import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { json } from "node:stream/consumers";
import { afterEach, expect, it } from "vitest";
import { disconnectGatewayClient } from "../src/gateway/test-helpers.e2e.js";
import { writeRestartToolCalls } from "./gateway-restart.test-support.js";
import { connectProofClient } from "./helpers/gateway-integration-fixtures.js";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
  type OpenAiResponsesModelServer,
} from "./helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "./helpers/openclaw-test-instance.js";

type CapturedRequest = { input?: unknown[] };

const instances: OpenClawTestInstance[] = [];
const modelServers: OpenAiResponsesModelServer[] = [];

afterEach(async () => {
  await Promise.allSettled(instances.splice(0).map((instance) => instance.cleanup()));
  await Promise.allSettled(modelServers.splice(0).map((server) => server.close()));
});

async function setupResponsesProof(
  modelId: string,
  options: {
    name: string;
    reasoning: boolean;
    toolProfile: "coding" | "minimal";
    env?: Record<string, string | undefined>;
    respond(response: ServerResponse, sequence: number): void;
  },
) {
  const requests: CapturedRequest[] = [];
  const server = await startOpenAiResponsesModelServer({
    modelId,
    bindError: "Responses proof model server did not bind",
    onRequest: async (request, response) => {
      requests.push((await json(request)) as CapturedRequest);
      options.respond(response, requests.length);
    },
  });
  modelServers.push(server);
  const instance = await createOpenClawTestInstance({
    name: options.name,
    config: createOpenAiResponsesModelConfig({
      baseUrl: server.baseUrl,
      providerId: modelId,
      modelId,
      reasoning: options.reasoning,
      toolProfile: options.toolProfile,
    }),
    env: {
      OPENCLAW_SKIP_PROVIDERS: undefined,
      OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
      ...options.env,
    },
  });
  instances.push(instance);
  return {
    instance,
    modelServer: { ...server, requests },
    connect: () =>
      connectProofClient(instance, {
        role: "operator",
        scopes: ["operator.admin", "operator.read", "operator.write"],
      }),
  };
}

const VISIBLE_MARKER = "NO_OP_WRITE_VISIBLE_ANSWER";

it(
  "Gateway no-op mutation continuation returns a visible answer after the first tool call is a no-op write",
  { timeout: 180_000 },
  async () => {
    const { instance, modelServer, connect } = await setupResponsesProof("no-op-proof", {
      name: "gateway-no-op-mutation",
      reasoning: false,
      toolProfile: "coding",
      respond: (response, sequence) => {
        if (sequence === 1) {
          writeToolResponse(response);
        } else {
          writeOpenAiResponsesText(response, {
            text: VISIBLE_MARKER,
            messageId: "msg_no_op_visible",
            responseId: "resp_no_op_visible",
          });
        }
      },
    });
    const notePath = path.join(instance.homeDir, ".openclaw", "workspace", "note.txt");
    await fs.mkdir(path.dirname(notePath), { recursive: true });
    await fs.writeFile(notePath, "done\n", "utf8");
    await instance.startGateway();

    const client = await connect();
    try {
      const runId = randomUUID();
      const response = await client.request<{
        runId?: string;
        status?: string;
        result?: { payloads?: Array<{ text?: string }> };
      }>(
        "agent",
        {
          sessionKey: "agent:main:no-op-proof",
          message: "Write note.txt with exactly done, then report the result.",
          deliver: false,
          idempotencyKey: runId,
        },
        { expectFinal: true, timeoutMs: 120_000 },
      );

      expect(response).toMatchObject({
        status: "ok",
        runId,
        result: {
          payloads: expect.arrayContaining([expect.objectContaining({ text: VISIBLE_MARKER })]),
        },
      });
      expect(modelServer.requests).toHaveLength(2);
      expect(JSON.stringify(modelServer.requests[1]?.input)).toContain("function_call_output");
      expect(JSON.stringify(modelServer.requests[1]?.input)).toContain("No changes made");
      await expect(fs.readFile(notePath, "utf8")).resolves.toBe("done\n");
    } finally {
      await disconnectGatewayClient(client);
    }
  },
);

function writeToolResponse(response: ServerResponse): void {
  const item = {
    type: "function_call",
    id: "fc_no_op_write",
    call_id: "call_no_op_write",
    name: "write",
    arguments: JSON.stringify({ path: "note.txt", content: "done\n" }),
    status: "completed",
  };
  writeRestartToolCalls(response, "resp_no_op_write", [item], {
    argumentEvent: "done",
    usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
  });
}
