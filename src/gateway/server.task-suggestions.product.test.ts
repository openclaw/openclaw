import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  closeProvider,
  listenProvider,
  writeToolCall,
} from "./gateway-provider-fixture.test-support.js";
import {
  createProductState,
  productModelConfig,
  productProvider,
} from "./server.chat-product.test-support.js";
import {
  connectGatewayClient,
  disconnectGatewayClient,
  startGatewayWithClient,
} from "./test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it(
  "delivers model-proposed task cards through signed native Windows chat and agent requests",
  { timeout: 90_000 },
  async () => {
    const state = await createProductState("windows-task-suggestions");
    vi.stubEnv("OPENCLAW_TEST_FAST", "0");
    const failures: unknown[] = [];
    const toolSurfaces: string[][] = [];
    const cards: Array<Record<string, unknown>> = [];
    const terminals = new Map<string, ReturnType<typeof createDeferredCore<unknown>>>();
    const providerServer = productProvider(failures, (body, response) => {
      const request: unknown = JSON.parse(body);
      if (!isRecord(request) || !Array.isArray(request.tools) || !Array.isArray(request.input)) {
        throw new Error("Expected a serialized Responses request");
      }
      const surface = request.tools.filter(isRecord).map((tool) => String(tool.name));
      toolSurfaces.push(surface);
      if (
        !surface.includes("suggest_task") ||
        request.input.some((item) => isRecord(item) && item.type === "function_call_output")
      ) {
        writeOpenAiResponsesText(response, {
          text: "Recorded the follow-up.",
          messageId: randomUUID(),
          responseId: randomUUID(),
        });
      } else {
        writeToolCall(response, "suggest_task", {
          title: "Inspect the synthetic follow-up",
          prompt: "Inspect the synthetic follow-up without starting work automatically.",
          tldr: "Keep the separate follow-up visible without starting it.",
          cwd: state.workspaceDir,
        });
      }
    });
    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    let backendClient: Awaited<ReturnType<typeof connectGatewayClient>> | undefined;
    try {
      const provider = buildMockOpenAiResponsesProvider(
        await listenProvider(providerServer),
        "windows-task-tools",
      );
      const model = productModelConfig(state.workspaceDir, provider);
      gateway = await startGatewayWithClient({
        cfg: {
          agents: { defaults: { ...model.defaults, utilityModel: "", sandbox: { mode: "off" } } },
          models: model.models,
          plugins: { enabled: false, slots: { memory: "none" } },
          tools: { codeMode: false, toolSearch: false },
          gateway: { auth: { mode: "token", token: "synthetic-windows-task-suggestions" } },
        },
        configPath: state.configPath,
        token: "synthetic-windows-task-suggestions",
        clientName: "gateway-client",
        mode: "ui",
        scopes: ["operator.admin", "operator.read", "operator.write"],
        caps: ["task-suggestions"],
        onEvent(event) {
          const payload = event.payload;
          if (!isRecord(payload)) {
            return;
          }
          if (
            event.event === "task.suggestion" &&
            payload.action === "created" &&
            isRecord(payload.suggestion)
          ) {
            cards.push(payload.suggestion);
          }
          if (
            event.event === "chat" &&
            typeof payload.runId === "string" &&
            (payload.state === "final" || payload.state === "error")
          ) {
            terminals.get(payload.runId)?.resolve(payload.errorMessage ?? "");
          }
        },
      });
      await gateway.server.startupSettled;
      backendClient = await connectGatewayClient({
        url: `ws://127.0.0.1:${gateway.port}`,
        token: "synthetic-windows-task-suggestions",
        clientName: "gateway-client",
        mode: "backend",
        scopes: ["operator.admin", "operator.read", "operator.write"],
        caps: ["task-suggestions"],
        onEvent(event) {
          const payload = event.payload;
          if (
            event.event === "chat" &&
            isRecord(payload) &&
            typeof payload.runId === "string" &&
            (payload.state === "final" || payload.state === "error")
          ) {
            terminals.get(payload.runId)?.resolve(payload.errorMessage ?? "");
          }
        },
      });
      // Interleave distinct callers on one backend to expose cross-client tool-surface caching.
      for (const { client, method, taskUi } of [
        { client: gateway.client, method: "chat.send", taskUi: true },
        { client: backendClient, method: "chat.send", taskUi: false },
        { client: gateway.client, method: "agent", taskUi: true },
      ] as const) {
        const sessionKey = `agent:main:windows-task-${taskUi ? "ui" : "backend"}-${method}`;
        await client.request("sessions.create", { key: sessionKey });
        const requestStart = toolSurfaces.length;
        const runId = randomUUID();
        const terminal = createDeferredCore<unknown>();
        terminals.set(runId, terminal);
        await client.request(
          method,
          { sessionKey, message: "Flag the separate synthetic follow-up.", idempotencyKey: runId },
          { expectFinal: method === "agent" },
        );
        if (method === "chat.send") {
          expect(await terminal.promise).toBe("");
        }
        const surfaces = toolSurfaces.slice(requestStart);
        expect(surfaces).toHaveLength(taskUi ? 2 : 1);
        for (const surface of surfaces) {
          expect(surface.includes("suggest_task")).toBe(taskUi);
          expect(surface.includes("dismiss_task")).toBe(taskUi);
        }
        const listed = await client.request<{
          suggestions: Array<{ id: string; sessionKey: string; title: string }>;
        }>("taskSuggestions.list", { sessionKey });
        if (!taskUi) {
          expect(listed.suggestions).toEqual([]);
          expect(cards.filter((card) => card.sessionKey === sessionKey)).toEqual([]);
          continue;
        }
        expect(listed.suggestions).toHaveLength(1);
        expect(listed.suggestions[0]).toMatchObject({
          sessionKey,
          title: "Inspect the synthetic follow-up",
        });
        expect(cards).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: listed.suggestions[0]!.id, sessionKey }),
          ]),
        );
        await client.request("taskSuggestions.dismiss", {
          taskId: listed.suggestions[0]!.id,
        });
      }
      expect(failures).toEqual([]);
      expect(toolSurfaces).toHaveLength(5);
    } finally {
      if (backendClient) {
        await disconnectGatewayClient(backendClient);
      }
      if (gateway) {
        await disconnectGatewayClient(gateway.client);
        await gateway.server.close({ reason: "native Windows task suggestion proof complete" });
      }
      await closeProvider(providerServer);
      vi.unstubAllEnvs();
      await state.cleanup();
    }
  },
);
