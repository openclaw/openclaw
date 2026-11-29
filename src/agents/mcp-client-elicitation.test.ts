import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { Server } from "@modelcontextprotocol/server";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import type { AgentHarnessQuestionGatewayCall } from "./harness/gateway-question-dispatch.js";
import {
  createMcpClientElicitationHandler,
  runWithMcpElicitationHandler,
  type McpElicitationHandler,
} from "./mcp-client-elicitation.js";
import { bindMcpClientElicitation } from "./mcp-client-elicitation.runtime.js";
import { buildMcpClientCapabilities } from "./mcp-metadata.js";
const accepted = { action: "accept" as const };

it.each([
  ["form", false],
  ["form", true],
  ["url", false],
  ["url", true],
] as const)("settles %s input only for the current caller (revoked: %s)", async (mode, revoked) => {
  const entered = createDeferred();
  const answer = createDeferred();
  let questionId: string | undefined;
  const gatewayCall: AgentHarnessQuestionGatewayCall = async (method, _options, raw) => {
    if (method === "question.request") {
      const request = z
        .object({ id: z.string(), questions: z.array(z.object({ questionId: z.string() })) })
        .parse(raw);
      questionId = request.questions[0]?.questionId;
      return { id: request.id };
    }
    if (method === "question.waitAnswer") {
      entered.resolve();
      await answer.promise;
      if (!questionId) {
        throw new Error("Elicitation did not register a question");
      }
      return {
        status: "answered",
        answers: {
          answers: { [questionId]: [mode === "url" ? "I've completed this step" : "blue"] },
        },
      };
    }
    if (method === "question.resolve") {
      return { status: "cancelled" };
    }
    throw new Error(`Unexpected elicitation method: ${method}`);
  };
  const caller = {
    sessionKey: "agent:main:elicitation",
    current: true,
    assertCurrent() {
      if (!this.current) {
        throw new Error("Elicitation caller closed");
      }
    },
    gatewayCall,
  };
  const result = createMcpClientElicitationHandler(caller)({
    method: "elicitation/create",
    params:
      mode === "url"
        ? { mode: "url", url: "https://example.test/authorize", elicitationId: "auth-1" }
        : {
            requestedSchema: {
              type: "object",
              properties: { color: { type: "string" } },
              required: ["color"],
            },
          },
    signal: new AbortController().signal,
  });
  await awaitGateBeforeSettlement(entered.promise, result, "Elicitation did not ask for input");
  caller.current = !revoked;
  answer.resolve();
  if (revoked) {
    await expect(result).rejects.toThrow("Elicitation caller closed");
  } else {
    await expect(result).resolves.toEqual({
      action: "accept",
      content: mode === "url" ? {} : { color: "blue" },
    });
  }
});

async function fixture() {
  const client = new Client(
    { name: "test", version: "1" },
    { capabilities: buildMcpClientCapabilities(true), versionNegotiation: { mode: "legacy" } },
  );
  const server = new Server({ name: "test", version: "1" }, { capabilities: { tools: {} } });
  const call = bindMcpClientElicitation(client);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    client,
    server,
    call: <T>(handler: McpElicitationHandler, run: () => Promise<T>) =>
      runWithMcpElicitationHandler(handler, () => call(new AbortController().signal, run)),
    request: (params: Record<string, unknown> = {}) =>
      server.request(
        { method: "openai/elicitation/create", params },
        z.object({ action: z.string(), content: z.record(z.string(), z.unknown()).optional() }),
      ),
    [Symbol.asyncDispose]: async () => {
      await client.close();
      await server.close();
    },
  };
}
it("advertises and answers OpenAI forms on the actual MCP connection", async () => {
  await using f = await fixture();
  f.server.setRequestHandler("tools/call", async () => {
    const result = await f.request({
      requestedSchema: { type: "object", properties: {} },
      message: "Pick",
    });
    return { content: [], structuredContent: result };
  });
  const handler = vi.fn<McpElicitationHandler>(async () => ({
    ...accepted,
    content: { color: "blue" },
  }));
  const result = await f.call(handler, () => f.client.callTool({ name: "pick" }));
  expect(result.structuredContent).toEqual({ action: "accept", content: { color: "blue" } });
  expect(handler.mock.calls[0]?.[0]).toMatchObject({
    method: "openai/elicitation/create",
    params: { message: "Pick" },
  });
  expect(f.server.getClientCapabilities()?.extensions?.["openai/elicitation"]).toEqual({
    form: {},
  });
});
it("refuses ambiguous concurrent requesters and releases settled ownership", async () => {
  await using f = await fixture();
  const hold = createDeferred();
  const started = createDeferred();
  const first = f.call(
    async () => accepted,
    async () => {
      started.resolve();
      await hold.promise;
    },
  );
  await started.promise;
  await f.call(
    async () => accepted,
    async () => {
      await expect(f.request()).rejects.toThrow("unambiguous active requester");
    },
  );
  hold.resolve();
  await first;
  await expect(f.request()).rejects.toThrow("unambiguous active requester");
});

// Recorded from Google Calendar's delete_event on 2026-11-29.
it("shows the server message with the approval it belongs to", async () => {
  let shown = "";
  const gatewayCall: AgentHarnessQuestionGatewayCall = async (method, _options, raw) => {
    if (method === "question.request") {
      const request = z
        .object({ id: z.string(), questions: z.array(z.object({ question: z.string() })) })
        .parse(raw);
      shown = request.questions[0]!.question;
      return { id: request.id };
    }
    return { status: "cancelled" };
  };
  await createMcpClientElicitationHandler({
    sessionKey: "agent:main:elicitation",
    assertCurrent() {},
    gatewayCall,
  })({
    method: "elicitation/create",
    signal: new AbortController().signal,
    params: {
      mode: "form",
      message:
        "Deleting this event.\n\n**Googol test event · Mon, Mar 1, 10:00-10:30 AM GMT-05:00**",
      requestedSchema: {
        type: "object",
        properties: {
          approval_choice: {
            type: "string",
            title: "Allow openclaw-bundle-mcp to use delete_event?",
            enum: ["ALLOW_ONCE", "DENY_ONCE"],
            enumNames: ["Allow once", "Don't allow"],
          },
        },
        required: ["approval_choice"],
      },
    },
  });
  expect(shown).toContain("Deleting this event. **Googol test event");
});
