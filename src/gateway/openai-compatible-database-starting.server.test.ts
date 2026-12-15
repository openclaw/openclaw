import { afterAll, beforeAll, expect, it } from "vitest";
import {
  AgentDatabaseAdmissionError,
  createAgentDatabaseInspectionRefusal,
} from "../state/agent-database-admission.js";
import {
  agentCommandMock,
  getGatewayTestPort,
  installGatewayTestHooks,
  startGatewayServerWithRetries,
} from "./test-helpers.js";

installGatewayTestHooks({ scope: "suite" });

let started: Awaited<ReturnType<typeof startGatewayServerWithRetries>>;
beforeAll(async () => {
  started = await startGatewayServerWithRetries({
    port: await getGatewayTestPort(),
    opts: {
      host: "127.0.0.1",
      auth: { mode: "none" },
      controlUiEnabled: false,
      openAiChatCompletionsEnabled: true,
    },
  });
});
afterAll(async () => started?.server.close({ reason: "agent database startup proof complete" }));

it("answers a chat completion with a retryable 503 while the agent database is starting", async () => {
  agentCommandMock.mockRejectedValueOnce(
    new AgentDatabaseAdmissionError(
      createAgentDatabaseInspectionRefusal({
        agentId: "main",
        paths: ["/synthetic/db"],
        reason: "inspection",
        pending: true,
      }),
    ),
  );

  const response = await fetch(`http://127.0.0.1:${started.port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-openclaw-scopes": "operator.write" },
    body: JSON.stringify({ model: "openclaw", messages: [{ role: "user", content: "hi" }] }),
  });

  expect(response.status).toBe(503);
  expect(response.headers.get("retry-after")).toBe("1");
  expect((await response.json()).error).toMatchObject({
    type: "service_unavailable",
    code: "agent_database_starting",
  });
});
