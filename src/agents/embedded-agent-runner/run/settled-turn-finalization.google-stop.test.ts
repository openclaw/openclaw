import { once } from "node:events";
import fs from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAgentLoop } from "../../../../packages/agent-core/src/agent-loop.js";
import type {
  AgentMessage,
  AgentTool,
  StreamFn,
} from "../../../../packages/agent-core/src/types.js";
import { streamGoogle } from "../../../../packages/ai/src/providers/google.js";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { replaceSessionEntry } from "../../../config/sessions/session-accessor.js";
import { useTempSessionsFixture } from "../../../config/sessions/test-helpers.js";
import type { Message, Model } from "../../../llm/types.js";
import {
  appendSessionTranscriptMessageByIdentity,
  readVisibleSessionTranscriptMessageEntries,
} from "../../../plugin-sdk/session-transcript-runtime.js";
import { prepareSystemAgentRunAdmission } from "../../admitted-run-context.js";
import {
  buildEmbeddedRunnerAssistant,
  createResolvedEmbeddedRunnerModel,
} from "../../test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { resolveSettledTurnFinalizationRequest } from "./incomplete-turn-recovery.js";
import { prepareTerminalWithSettledTurnFinalization } from "./settled-turn-finalization.js";
import {
  createSettledFinalizationTestInput,
  createSettledProviderFailureAttempt,
  projectSettledProviderFailureAttempt,
} from "./settled-turn-finalization.test-support.js";
import { resolveEmbeddedRunAttemptTerminalState } from "./terminal-outcome.js";

const PROHIBITED_CONTENT_MESSAGE =
  "Google generation stopped (PROHIBITED_CONTENT): The model output could not be generated.";

function toLlmMessages(items: AgentMessage[]): Message[] {
  return items.filter(
    (message): message is Message =>
      message.role === "user" || message.role === "assistant" || message.role === "toolResult",
  );
}

function writeGoogleSse(response: ServerResponse, candidate: Record<string, unknown>): void {
  response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  const chunk = {
    candidates: [{ index: 0, ...candidate }],
    usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 },
  };
  response.end(`data: ${JSON.stringify(chunk)}\r\n\r\n`);
}

const toolCallCandidate = {
  content: { role: "model", parts: [{ functionCall: { name: "write", args: {} } }] },
  finishReason: "STOP",
};
const prohibitedCandidate = {
  content: { role: "model", parts: [{ text: "Planning the summary", thought: true }] },
  finishReason: "PROHIBITED_CONTENT",
};
const answerCandidate = {
  content: { role: "model", parts: [{ text: "Settings changed once." }] },
  finishReason: "STOP",
};

describe("settled-turn finalization after a Google generation stop", () => {
  it.each([
    { message: PROHIBITED_CONTENT_MESSAGE, captures: true },
    { message: "Google generation stopped (SAFETY)", captures: true },
    { message: "Google generation stopped (MALFORMED_FUNCTION_CALL): bad call", captures: true },
    { message: "Google generation stopped", captures: false },
    { message: "Request blocked: PROHIBITED_CONTENT", captures: false },
    { message: "upstream said: Google generation stopped (SAFETY)", captures: false },
  ])("admits '$message' to the tool-free finalizer=$captures", ({ message, captures }) => {
    const messages = [
      { role: "user" as const, content: "Change the setting", timestamp: 0 },
      buildEmbeddedRunnerAssistant({
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "call-write", name: "write", arguments: {} }],
      }),
      makeTextToolResult("call-write", "write", "Setting changed", false, 1),
      buildEmbeddedRunnerAssistant({ stopReason: "error", errorMessage: message }),
    ];
    const attempt = projectSettledProviderFailureAttempt(
      createSettledProviderFailureAttempt({ terminal: { kind: "ok" }, messagesSnapshot: messages }),
    );
    expect(attempt.settledTurnFinalizationContext).toEqual(
      captures ? { source: "openclaw-transcript", messages } : undefined,
    );
  });

  it.each([false, true])(
    "leaves a structured provider refusal terminal (refusal diagnostic=%s)",
    (refusal) => {
      const stopped = buildEmbeddedRunnerAssistant({
        stopReason: "error",
        errorMessage: PROHIBITED_CONTENT_MESSAGE,
        ...(refusal
          ? {
              diagnostics: [
                {
                  type: "provider_refusal" as const,
                  timestamp: 1,
                  details: { provider: "gemini", category: "safety" },
                },
              ],
            }
          : {}),
      });
      const messages = [
        { role: "user" as const, content: "Change the setting", timestamp: 0 },
        buildEmbeddedRunnerAssistant({
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "call-write", name: "write", arguments: {} }],
        }),
        makeTextToolResult("call-write", "write", "Setting changed", false, 1),
        stopped,
      ];
      const attempt = projectSettledProviderFailureAttempt(
        createSettledProviderFailureAttempt({
          terminal: { kind: "ok" },
          messagesSnapshot: messages,
        }),
      );
      const request = resolveSettledTurnFinalizationRequest({
        runParams: {
          sessionId: "session-settled",
          runId: "run-settled",
          trigger: "user",
          terminalReplyExpectation: "required",
        } as never,
        attempt,
        activeErrorContext: { provider: "gemini", model: "gemini-4-neon" },
        modelApi: "google-generative-ai",
        executionContract: undefined,
        payloadsWithToolMedia: [],
        hasTerminalToolPresentation: false,
        terminalState: resolveEmbeddedRunAttemptTerminalState({ attempt, assistant: stopped }),
        settledTurnFinalizationAvailable: true,
      });
      // Refusal ownership stays with the terminal-error policy; only an unclassified
      // generation stop reaches the tool-free finalizer.
      if (refusal) {
        expect(request).toBeNull();
      } else {
        expect(request).toContain("Do not call tools in this step.");
      }
    },
  );

  const fixture = useTempSessionsFixture("settled-google-stop-loopback-");
  let admission: ReturnType<typeof prepareSystemAgentRunAdmission>;
  beforeEach(() => {
    admission = prepareSystemAgentRunAdmission({}, "run-settled", "main", "loopback-finalizer");
  });
  afterEach(() => admission.close());

  it.each([
    { provider: "google", finalizerStopped: false },
    // A plugin-owned provider id on the same Generate Content API.
    { provider: "gemini", finalizerStopped: false },
    { provider: "gemini", finalizerStopped: true },
  ])(
    "recovers $provider once without rerunning tools (finalizer stopped=$finalizerStopped)",
    async ({ provider, finalizerStopped }) => {
      const requests: Array<{ tools?: unknown[] }> = [];
      const server = createServer((request, response) => {
        request.setEncoding("utf8");
        let body = "";
        request.on("data", (chunk: string) => {
          body += chunk;
        });
        request.on("end", () => {
          requests.push(JSON.parse(body));
          writeGoogleSse(
            response,
            requests.length === 1
              ? toolCallCandidate
              : requests.length === 2 || finalizerStopped
                ? prohibitedCandidate
                : answerCandidate,
          );
        });
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      try {
        const address = server.address();
        if (!address || typeof address === "string") {
          throw new Error("Missing loopback address");
        }
        const resolved = createResolvedEmbeddedRunnerModel(provider, "gemini-4-neon", {
          baseUrl: `http://127.0.0.1:${address.port}/v1beta`,
        });
        const model: Model = {
          ...resolved.model,
          input: ["text"],
          reasoning: false,
          api: "google-generative-ai",
          provider,
        };
        const apiKey = "synthetic-loopback-key";
        const target = {
          agentId: "main",
          sessionId: "session-settled",
          sessionKey: "agent:main:settled",
          storePath: path.join(fs.realpathSync(fixture.sessionsDir()), "sessions.json"),
        };
        await replaceSessionEntry(target, { sessionId: target.sessionId, updatedAt: 1 });
        const persist = (message: AgentMessage) =>
          appendSessionTranscriptMessageByIdentity({ ...target, config: {}, message });
        const setting = path.join(fixture.sessionsDir(), "setting.txt");
        const execute = vi.fn(async () => {
          fs.appendFileSync(setting, "changed\n");
          return { content: [{ type: "text" as const, text: "Setting changed" }], details: {} };
        });
        const tool: AgentTool = {
          name: "write",
          label: "Write",
          description: "Change the setting",
          parameters: Type.Object({}),
          execute,
        };
        const stream: StreamFn = (requestModel, context, options) =>
          streamGoogle(requestModel as Model<"google-generative-ai">, context, options);
        const itemLifecycle = { startedCount: 0, completedCount: 0, activeCount: 0 };
        const messages = await runAgentLoop(
          [{ role: "user", content: "Change the setting, then summarize.", timestamp: 1 }],
          { systemPrompt: "Change once.", messages: [], tools: [tool] },
          { model, apiKey, convertToLlm: toLlmMessages },
          async (event) => {
            if (event.type === "tool_execution_start") {
              itemLifecycle.startedCount++;
              itemLifecycle.activeCount++;
            }
            if (event.type === "tool_execution_end") {
              itemLifecycle.completedCount++;
              itemLifecycle.activeCount--;
            }
            if (event.type === "message_end") {
              await persist(event.message);
            }
          },
          undefined,
          stream,
        );
        const assistant = messages.at(-1);
        if (assistant?.role !== "assistant") {
          throw new Error("Missing stopped provider response");
        }
        // The real Google stream reports the finish-reason stop as a failed generation.
        expect(assistant.stopReason).toBe("error");
        expect(assistant.errorMessage).toMatch(/^Google generation stopped \(PROHIBITED_CONTENT\)/);
        expect(execute).toHaveBeenCalledOnce();
        const prefix = await readVisibleSessionTranscriptMessageEntries(target);
        expect(prefix.some((entry) => entry.message.role === "toolResult")).toBe(true);

        const toolCallId = messages
          .flatMap((message) => (message.role === "assistant" ? message.content : []))
          .find((block) => block.type === "toolCall")?.id;
        const attempt = projectSettledProviderFailureAttempt(
          createSettledProviderFailureAttempt({
            terminal: { kind: "ok" },
            sessionIdUsed: target.sessionId,
            messagesSnapshot: messages,
            toolMetas: [{ toolName: "write", toolCallId, isError: false, replaySafe: false }],
            itemLifecycle,
          }),
        );
        expect(attempt.settledTurnFinalizationContext).toMatchObject({
          source: "openclaw-transcript",
        });
        const input = createSettledFinalizationTestInput(
          attempt,
          await admission.admit("embedded"),
        );
        const modelIdentity = { provider: model.provider, model: model.id };
        Object.assign(input.terminalBase.runParams, { trigger: "user", config: {} });
        Object.assign(input.terminalBase, modelIdentity, { activeErrorContext: modelIdentity });
        input.finalization.modelApi = model.api;
        Object.assign(input.finalization.preparedAttempt, resolved, {
          model,
          config: {},
          provider: model.provider,
          modelId: model.id,
          resolvedApiKey: apiKey,
          agentId: target.agentId,
          sessionKey: target.sessionKey,
          sessionTarget: target,
          authProfileStore: { version: 1, profiles: {} },
        });
        const finalize = vi.fn<NonNullable<typeof input.finalization.harness.finalizeSettledTurn>>(
          async ({ attempt: prepared }) => {
            expect(prepared).toMatchObject({ disableTools: true });
            const response = await stream(
              model,
              {
                systemPrompt: prepared.prompt,
                messages: toLlmMessages(messages),
                tools: prepared.disableTools ? [] : [tool],
              },
              { apiKey, signal: prepared.abortSignal },
            );
            const answer = await response.result();
            await persist(answer);
            return { assistant: answer, assistantTranscriptOwned: true };
          },
        );
        input.finalization.harness.finalizeSettledTurn = finalize;
        const runAttempt = vi.spyOn(input.finalization.harness, "runAttempt");

        const result = await prepareTerminalWithSettledTurnFinalization(input);

        expect(finalize).toHaveBeenCalledOnce();
        expect(runAttempt).not.toHaveBeenCalled();
        // The tool ran once; the finalizer request carried no tools.
        expect(execute).toHaveBeenCalledOnce();
        expect(fs.readFileSync(setting, "utf8")).toBe("changed\n");
        expect(requests.map((request) => request.tools?.length ?? 0)).toEqual([1, 1, 0]);
        if (finalizerStopped) {
          // A second stop keeps the original failure for the side-effect notice.
          expect(result.finalizationOutcome).not.toBe("answered");
          expect(result.prepared.payloadsWithToolMedia).toEqual([
            expect.objectContaining({ isError: true }),
          ]);
          return;
        }
        expect(result.finalizationOutcome).toBe("answered");
        expect(result.prepared.payloadsWithToolMedia).toEqual([
          expect.objectContaining({ text: "Settings changed once." }),
        ]);
        expect(result.prepared.payloadsWithToolMedia?.[0]?.isError).not.toBe(true);
        const transcript = await readVisibleSessionTranscriptMessageEntries(target);
        expect(transcript.slice(0, prefix.length)).toEqual(prefix);
        expect(transcript).toHaveLength(prefix.length + 1);
      } finally {
        server.closeAllConnections();
        await promisify(server.close.bind(server))();
      }
    },
  );
});
