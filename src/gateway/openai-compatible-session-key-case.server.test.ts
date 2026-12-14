import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, expect, it } from "vitest";
import { agentCommandFromGatewayIngress } from "../agents/agent-command.js";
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
      openResponsesEnabled: true,
    },
  });
});
afterAll(async () => started?.server.close({ reason: "session key case proof complete" }));

it.each([
  { endpoint: "/v1/chat/completions", input: { messages: [{ role: "user", content: "hi" }] } },
  { endpoint: "/v1/responses", input: { input: "hi" } },
])("$endpoint reaches the model step for an uppercase session key", async ({ endpoint, input }) => {
  agentCommandMock.mockImplementationOnce(async (...args) =>
    agentCommandFromGatewayIngress(...(args as Parameters<typeof agentCommandFromGatewayIngress>)),
  );
  const timeout = new AbortController();
  try {
    const response = await Promise.race([
      fetch(`http://127.0.0.1:${started.port}${endpoint}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-openclaw-session-key": `agent:main:openai:Mixed-Case-${endpoint.split("/").at(-1)}`,
          "x-openclaw-scopes": "operator.write",
        },
        body: JSON.stringify({ model: "openclaw", ...input }),
        signal: timeout.signal,
      }),
      delay(45_000, undefined, { signal: timeout.signal }).then(() => {
        throw new Error(`${endpoint} did not answer`);
      }),
    ]);
    expect(await response.text()).toContain("Unknown model");
  } finally {
    timeout.abort();
  }
});
