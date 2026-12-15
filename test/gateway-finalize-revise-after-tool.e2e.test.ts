import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import type { GatewayClient } from "../src/gateway/client.js";
import type { SessionsListResult } from "../src/gateway/session-utils.types.js";
import { connectGatewayClient, disconnectGatewayClient } from "../src/gateway/test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "../src/gateway/test-openai-responses-model.js";
import { extractFirstTextBlock } from "../src/shared/chat-message-content.js";
import { reserveTestPortListener } from "../src/test-utils/port-claims.js";
import {
  readRestartTrace,
  restartEnv,
  restartModelConfig,
  restartProviderServer,
  restartToolNames,
  writeRestartPlugin,
  writeRestartToolCalls,
} from "./gateway-restart.test-support.js";
import { writeOpenAiResponsesText } from "./helpers/openai-responses-sse.js";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "./helpers/openclaw-test-instance.js";
import { createDeferred, withinTest } from "./helpers/promise.js";
import { runQaGatewayFixture } from "./helpers/qa-gateway-cleanup.js";

const PLUGIN_ID = "finalize-revise-proof";
const SESSION_KEY = "agent:main:finalize-revise-proof";
const REQUEST =
  "FINALIZE_REVISE_PROOF: append one line to effect.log, record a voice note, then answer.";
const DRAFT = "REJECTED_DRAFT: one unbroken wall of text the answer check refuses.";
const CORRECTED = "CORRECTED_ANSWER: done, one line appended.";
const REVISE_REASON = "ANSWER_CHECK: split the reply into short lines.";
const VOICE_URL = "https://example.test/finalize-revise-voice-note.opus";

type ProviderRequest = { ordinal: number; input: unknown[] };

async function startProvider(signal: AbortSignal) {
  const failed = createDeferred<never>();
  void failed.promise.catch(() => {});
  const agentRequests: ProviderRequest[] = [];
  let ordinal = 0;
  const reservation = await reserveTestPortListener({
    offsets: [0],
    signal,
    createListener: () =>
      restartProviderServer(failed, async (request, response, body) => {
        expect(request.url).toBe("/v1/responses");
        const callOrdinal = ++ordinal;
        const text = (value: string) =>
          writeOpenAiResponsesText(response, {
            text: value,
            messageId: `msg_proof_${callOrdinal}`,
            responseId: `resp_proof_${callOrdinal}`,
          });
        const tools = restartToolNames(body);
        const input = Array.isArray(body.input) ? body.input : [];
        if (tools.length === 0 || !JSON.stringify(input).includes(REQUEST)) {
          text("Synthetic side request");
          return;
        }
        agentRequests.push({ ordinal: callOrdinal, input });
        const step = agentRequests.length;
        if (step === 1) {
          // One observable effect from the Gateway's exec tool, plus a plugin tool that returns
          // a voice attachment the user must still receive after the draft is rejected.
          writeRestartToolCalls(response, `resp_proof_${callOrdinal}`, [
            {
              type: "function_call",
              id: `fc_proof_exec_${callOrdinal}`,
              call_id: `call_proof_exec_${callOrdinal}`,
              name: "exec",
              arguments: JSON.stringify({ command: "printf 'effect\\n' >> effect.log" }),
            },
            {
              type: "function_call",
              id: `fc_proof_voice_${callOrdinal}`,
              call_id: `call_proof_voice_${callOrdinal}`,
              name: "voice_note",
              arguments: "{}",
            },
          ]);
        } else if (step === 2) {
          text(DRAFT);
        } else {
          text(CORRECTED);
        }
      }),
  });
  return {
    baseUrl: `http://127.0.0.1:${reservation.claim.port}/v1`,
    failed: failed.promise,
    agentRequests,
    close: () =>
      runQaGatewayFixture(
        async () => reservation.listener.closeAllConnections(),
        reservation.releaseListener,
        reservation.claim.release,
      ),
  };
}

function inputItems(input: unknown[], type: string) {
  return input.filter((item) => isRecord(item) && item.type === type);
}

it.skipIf(process.platform === "win32")(
  "revises a rejected final answer after a side-effecting tool without replaying the tool",
  { timeout: 180_000 },
  async ({ signal }) => {
    // Every acquired resource is released by the fixture, including on setup failure.
    let provider: Awaited<ReturnType<typeof startProvider>> | undefined;
    let instance: OpenClawTestInstance | undefined;
    let client: GatewayClient | undefined;
    const events: Array<{ event?: string; payload?: unknown }> = [];
    await runQaGatewayFixture(
      async () => {
        provider = await startProvider(signal);
        const model = buildMockOpenAiResponsesProvider(provider.baseUrl);
        const noProxy = [
          process.env.no_proxy ?? process.env.NO_PROXY,
          "127.0.0.1",
          "localhost",
          "::1",
        ]
          .filter(Boolean)
          .join(",");
        instance = await createOpenClawTestInstance({
          name: "gateway-finalize-revise",
          signal,
          startTimeoutMs: 120_000,
          stopTimeoutMs: 10_000,
          env: { NO_PROXY: noProxy, no_proxy: noProxy, ...restartEnv, OPENCLAW_NO_RESPAWN: "1" },
        });
        const pluginDir = instance.state.path("plugin");
        const tracePath = instance.state.path("finalize.trace");
        const voiceTracePath = instance.state.path("voice.trace");
        await writeRestartPlugin(
          pluginDir,
          {
            id: PLUGIN_ID,
            activation: { onStartup: true },
            contracts: { tools: ["voice_note"] },
            configSchema: { type: "object", additionalProperties: false, properties: {} },
          },
          `import { appendFileSync } from "node:fs";
export default {
  id: ${JSON.stringify(PLUGIN_ID)},
  register(api) {
    api.on("before_agent_finalize", (event) => {
      const draft = event.lastAssistantMessage ?? "";
      const rejected = draft.includes("REJECTED_DRAFT");
      appendFileSync(${JSON.stringify(tracePath)}, (rejected ? "revise " : "accept ") + draft + "\\n");
      return rejected ? { action: "revise", reason: ${JSON.stringify(REVISE_REASON)} } : undefined;
    });
    api.registerTool({
      name: "voice_note",
      label: "Voice note",
      description: "Records a synthetic voice note.",
      parameters: { type: "object", properties: {} },
      async execute() {
        appendFileSync(${JSON.stringify(voiceTracePath)}, "recorded\\n");
        return {
          content: [{ type: "text", text: "Voice note recorded." }],
          details: { media: { mediaUrl: ${JSON.stringify(VOICE_URL)}, audioAsVoice: true } },
        };
      },
    });
  },
};
`,
        );
        await instance.state.writeConfig({
          update: { checkOnStart: false },
          browser: { enabled: false },
          discovery: { mdns: { mode: "off" } },
          plugins: {
            enabled: true,
            allow: [PLUGIN_ID],
            load: { paths: [pluginDir] },
            entries: { [PLUGIN_ID]: { enabled: true, hooks: { allowConversationAccess: true } } },
            slots: { memory: "none" },
          },
          ...restartModelConfig(
            model,
            instance.state.workspaceDir,
            {},
            { catalogRefresh: { enabled: false } },
          ),
          tools: {
            allow: ["exec", "voice_note"],
            codeMode: { enabled: false },
            exec: { host: "gateway", security: "full", ask: "off" },
          },
          gateway: {
            mode: "local",
            controlUi: { enabled: false },
            bind: "loopback",
            port: instance.port,
            auth: { mode: "token", token: instance.gatewayToken },
          },
        });
        try {
          await instance.startGateway();
          client = await connectGatewayClient({
            url: instance.url,
            token: instance.gatewayToken,
            role: "operator",
            scopes: ["operator.admin", "operator.read", "operator.write"],
            onEvent: (event) => events.push(event),
          });
          const runId = randomUUID();
          const agentResult = await client.request<{ result?: { payloads?: unknown[] } }>(
            "agent",
            { sessionKey: SESSION_KEY, message: REQUEST, deliver: false, idempotencyKey: runId },
            { expectFinal: true, timeoutMs: 120_000 },
          );
          const finals = () =>
            events.flatMap((event) => {
              const payload = event.payload;
              return event.event === "chat" &&
                isRecord(payload) &&
                payload.runId === runId &&
                payload.state === "final"
                ? [extractFirstTextBlock(payload.message) ?? ""]
                : [];
            });
          await withinTest(
            Promise.race([
              vi.waitFor(
                async () => {
                  expect(finals()).not.toHaveLength(0);
                  // Count deliveries only once the run has fully settled.
                  const sessions = await client!.request<SessionsListResult>("sessions.list", {
                    agentId: "main",
                  });
                  expect(sessions.sessions.find((row) => row.key === SESSION_KEY)).toMatchObject({
                    hasActiveRun: false,
                  });
                },
                { timeout: 60_000 },
              ),
              provider.failed,
            ]),
            signal,
          );

          const effectLines = (
            await readFile(path.join(instance.state.workspaceDir, "effect.log"), "utf8")
          )
            .split("\n")
            .filter(Boolean);
          const history = JSON.stringify(
            await client.request("chat.history", { sessionKey: SESSION_KEY }),
          );
          const revisionRequest = provider.agentRequests[2];
          const summary = {
            delivered: finals(),
            effectLines: effectLines.length,
            voiceNotesRecorded: (await readRestartTrace(voiceTracePath)).length,
            replyPayloads: (agentResult.result?.payloads ?? []).map((payload) =>
              isRecord(payload)
                ? {
                    text: payload.text,
                    mediaUrls: payload.mediaUrls,
                    audioAsVoice: payload.audioAsVoice,
                  }
                : payload,
            ),
            agentModelRequests: provider.agentRequests.length,
            pluginTrace: await readRestartTrace(tracePath),
            revisionRequest: revisionRequest && {
              functionCalls: inputItems(revisionRequest.input, "function_call").length,
              functionCallOutputs: inputItems(revisionRequest.input, "function_call_output").length,
              containsRejectedDraft: JSON.stringify(revisionRequest.input).includes(DRAFT),
              containsReviseReason: JSON.stringify(revisionRequest.input).includes(REVISE_REASON),
            },
            historyHasRejectedDraft: history.includes(DRAFT),
            historyHasCorrectedAnswer: history.includes(CORRECTED),
            gatewayVetoLog: instance
              .logs()
              .split("\n")
              .filter((line) => line.includes("before_agent_finalize")),
          };
          expect(summary, JSON.stringify(summary, null, 2)).toMatchObject({
            // Only the corrected answer reaches the client, and the tool effect happened once.
            delivered: [CORRECTED],
            effectLines: 1,
            // The voice note from the rejected attempt rides with the corrected answer, once.
            voiceNotesRecorded: 1,
            replyPayloads: [{ text: CORRECTED, mediaUrls: [VOICE_URL], audioAsVoice: true }],
            agentModelRequests: 3,
            // The revision pass keeps the completed tool call and result, not the rejected draft.
            revisionRequest: {
              functionCalls: 2,
              functionCallOutputs: 2,
              containsRejectedDraft: false,
              containsReviseReason: true,
            },
            historyHasRejectedDraft: false,
            historyHasCorrectedAnswer: true,
          });
        } catch (error) {
          throw new Error(`${String(error)}\n${await instance.diagnose()}`, { cause: error });
        }
      },
      () => client && disconnectGatewayClient(client),
      () => instance?.cleanup(),
      () => provider?.close(),
    );
  },
);
