import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { retryAsync } from "../../packages/retry/src/index.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { createSubagentRunRecord } from "../agents/subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../agents/subagents/registry/subagent-registry-memory.js";
import { resetSubagentRegistryForTests } from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { generateStoredDeviceIdentity } from "../infra/device-identity-store.js";
import { publicKeyRawBase64UrlFromPem } from "../infra/device-identity.js";
import { approveDevicePairing } from "../infra/device-pairing-approval.js";
import { captureNodePairingGeneration } from "../infra/device-pairing-node-state.js";
import { approveNodePairing, requestNodePairing } from "../infra/device-pairing-node.js";
import { requestDevicePairing } from "../infra/device-pairing.js";
import { isGatewayRestartDraining } from "../process/gateway-work-admission.js";
import { waitForSessionRunEnd } from "../sessions/session-controller.run-end.test-support.js";
import { deleteTestEnvValue } from "../test-utils/env.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { isGatewayProtocolResponseError } from "./client.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import {
  CHANNEL_BINDING_IDS,
  clearInstanceBindingProbeCoordinators,
  installInstanceBindingProbeCoordinator,
  writeChannelBindingProbePlugin,
} from "./server-plugins.lifecycle.test-fixtures.js";
import { connectGatewayClient, disconnectGatewayClient } from "./test-helpers.e2e.js";
import { kernelGatewayTestStateOptions } from "./test-helpers.env.js";

it.for([
  { method: "chat.send", earlierResult: "unread" },
  { method: "chat.send", earlierResult: "read" },
  { method: "wake", earlierResult: "read" },
] as const)(
  "resumes a new $method turn in the visible task where it was running, with its earlier result $earlierResult",
  { timeout: 180_000 },
  async ({ method, earlierResult }, { signal }) =>
    withOpenClawTestState(kernelGatewayTestStateOptions("visible-chat-restart"), async () => {
      const target = {
        agentId: "main",
        sessionKey: "agent:main:dashboard:kept-task",
        sessionId: randomUUID(),
      };
      const parent = "agent:main:main";
      const oldRun = randomUUID();
      const prompt = "Finish the remaining items in this chat.";
      const answer = "Remaining items accounted for.";
      const reached = createDeferred();
      const restartNotice = "The Gateway restarted while you were working.";
      const helperResult = "This completion ends one child run";
      const taskRequests = () =>
        fixture.requests
          .filter((body) => !body.includes(helperResult))
          .map((body) => body.includes(restartNotice));
      const fixture = createChatFixture("visible-chat-restart", {
        configure: (cfg) => ({
          ...cfg,
          agents: { defaults: { ...cfg.agents?.defaults, utilityModel: "" } },
          plugins: { slots: { memory: "none" } },
          tools: { profile: "minimal" },
        }),
        async respond(body) {
          if (body.includes(helperResult)) {
            return isGatewayRestartDraining() ? undefined : "Noted.";
          }
          if (body.includes(restartNotice)) {
            return answer;
          }
          if (body.includes(prompt)) {
            reached.resolve();
            return undefined;
          }
          throw new Error("Unexpected fixture model request");
        },
      });
      await runQaGatewayFixture(
        async () => {
          await fixture.start();
          await replaceSessionEntry(target, {
            sessionId: target.sessionId,
            updatedAt: Date.now(),
            status: "done",
            displayName: "Retained task chat",
            createdVia: "spawn",
            spawnedBy: parent,
            spawnDepth: 1,
          });
          await replaceSessionEntry(
            { agentId: target.agentId, sessionKey: parent },
            { sessionId: randomUUID(), updatedAt: Date.now(), status: "done" },
          );
          subagentRuns.set(
            oldRun,
            createSubagentRunRecord({
              runId: oldRun,
              childSessionKey: target.sessionKey,
              childAgentId: target.agentId,
              childSessionIdentity: { sessionId: target.sessionId },
              requesterSessionKey: parent,
              requesterAgentId: target.agentId,
              endedAt: 1,
              ...(earlierResult === "read"
                ? { delivery: { status: "delivered", deliveredAt: 1 } }
                : {}),
            }),
          );
          expect(
            await fixture.client.request(
              method,
              method === "wake"
                ? { mode: "now", sessionKey: target.sessionKey, text: prompt }
                : {
                    sessionKey: target.sessionKey,
                    message: prompt,
                    idempotencyKey: randomUUID(),
                  },
            ),
          ).toMatchObject(method === "wake" ? { ok: true } : { status: "started" });
          await withinTest(reached.promise, signal);
          await fixture.restart();
          await vi.waitFor(
            () => expect(taskRequests(), "interrupted turn resumed").toEqual([false, true]),
            { timeout: 20_000 },
          );
          const timeoutMs = 10_000;
          const deadline = performance.now() + timeoutMs;
          expect(
            await waitForSessionRunEnd(target.sessionId, timeoutMs),
            "resumed task settled before reading history",
          ).toBe(true);
          const readHistory = async (phase: "task" | "parent", sessionKey: string) => {
            const remaining = () => Math.floor(deadline - performance.now());
            try {
              return await retryAsync(
                async () => {
                  const budget = remaining();
                  if (budget <= 0) {
                    throw new Error("History read budget exhausted");
                  }
                  return fixture.client.request<{ messages: unknown[] }>(
                    "chat.history",
                    { sessionKey },
                    { timeoutMs: budget, signal },
                  );
                },
                {
                  attempts: Math.ceil(timeoutMs / 250),
                  minDelayMs: 0,
                  shouldRetry: (error) =>
                    isGatewayProtocolResponseError(error) &&
                    error.code === "UNAVAILABLE" &&
                    error.retryable &&
                    error.retryAfterMs !== undefined &&
                    Number.isSafeInteger(error.retryAfterMs) &&
                    error.retryAfterMs > 0 &&
                    error.retryAfterMs < remaining(),
                  retryAfterMs: (error) =>
                    isGatewayProtocolResponseError(error) ? error.retryAfterMs : undefined,
                },
              );
            } catch (error) {
              throw new Error(`${phase} chat.history failed`, { cause: error });
            }
          };
          const task = await readHistory("task", target.sessionKey);
          expect(JSON.stringify(task.messages).includes(answer), "reply in task chat").toBe(true);
          expect(taskRequests()).toEqual([false, true]);
          const parentHistory = await readHistory("parent", parent);
          expect(JSON.stringify(parentHistory.messages), "no reply in parent chat").not.toContain(
            answer,
          );
          await vi.waitFor(
            async () => {
              const { messages } = await fixture.client.request<{ messages: unknown[] }>(
                "chat.history",
                { sessionKey: parent },
              );
              if (earlierResult === "unread") {
                expect(JSON.stringify(messages), "saved result read").toContain("Noted.");
              }
              expect(JSON.stringify(messages), "no failure for a saved result").not.toContain(
                "did not resume this run",
              );
            },
            { timeout: 20_000 },
          );
          expect(fixture.errors).toEqual([]);
        },
        () => fixture.close(),
        () => resetSubagentRegistryForTests({ persist: false }),
      );
    }),
);

it(
  "keeps WebChat history and the same paired node across channel selection restarts",
  { timeout: 120_000 },
  async () =>
    withOpenClawTestState(kernelGatewayTestStateOptions("channel-restart"), async (state) => {
      const sessionKey = "agent:main:dashboard:channel-restart";
      const channelId = CHANNEL_BINDING_IDS[0];
      const pluginRoot = state.path("plugins");
      const coordinator = installInstanceBindingProbeCoordinator({ channels: true });
      coordinator.channelIds = [channelId];
      const expected: Array<{ role: string; text: string }> = [];
      const fixture = createChatFixture("channel-restart", {
        configure(cfg) {
          deleteTestEnvValue("OPENCLAW_SKIP_CHANNELS");
          deleteTestEnvValue("OPENCLAW_SKIP_PROVIDERS");
          return {
            ...cfg,
            agents: { defaults: { ...cfg.agents?.defaults, utilityModel: "" } },
            plugins: {
              allow: ["instance-binding-channels"],
              entries: { "instance-binding-channels": { enabled: true } },
              load: { paths: [pluginRoot] },
              slots: { memory: "none" },
            },
            tools: { profile: "minimal" },
          };
        },
        async respond() {
          return expected.at(-1)?.text ?? "Ready.";
        },
      });
      await runQaGatewayFixture(
        async () => {
          await writeChannelBindingProbePlugin(pluginRoot, coordinator.channelName, [channelId]);
          await fixture.start();
          const identity = generateStoredDeviceIdentity();
          const nodeId = identity.deviceId;
          const device = await requestDevicePairing({
            deviceId: nodeId,
            publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
            role: "node",
            scopes: [],
            clientId: GATEWAY_CLIENT_NAMES.NODE_HOST,
            clientMode: GATEWAY_CLIENT_MODES.NODE,
            platform: "linux",
          });
          await approveDevicePairing(device.request.requestId, { callerScopes: [] });
          const pairing = await requestNodePairing({ nodeId, platform: "linux", commands: [] });
          await approveNodePairing(pairing.request.requestId, {
            callerScopes: ["operator.pairing"],
          });
          const generation = await captureNodePairingGeneration(nodeId);
          expect(generation).not.toBeNull();

          const checkHistory = async () => {
            const { messages } = await fixture.client.request<{
              messages: Array<{ role: string; content: unknown }>;
            }>("chat.history", { sessionKey });
            let previous = -1;
            for (const { role, text } of expected) {
              const index = messages.findIndex(
                (message) =>
                  message.role === role && JSON.stringify(message.content ?? "").includes(text),
              );
              expect(index, `history position for ${role}`).toBeGreaterThan(previous);
              previous = index;
            }
          };

          for (const [phase, enabled, stopped] of [
            ["stock", undefined, [false]],
            ["disabled", false, [true]],
            ["still disabled", false, [true]],
            ["re-enabled", true, [true, false]],
          ] as const) {
            if (enabled !== undefined) {
              await fixture.restart({ channels: { [channelId]: { enabled } } });
              await vi.waitFor(checkHistory, { timeout: 10_000 });
            }
            const { client } = fixture;
            const describeNode = () => client.request("node.describe", { nodeId });
            expect(await describeNode()).toMatchObject({ nodeId, paired: true, connected: false });
            const node = await connectGatewayClient({
              ...fixture.connection,
              deviceIdentity: identity,
              role: "node",
              clientName: GATEWAY_CLIENT_NAMES.NODE_HOST,
              mode: GATEWAY_CLIENT_MODES.NODE,
              platform: "linux",
              commands: [],
            });
            try {
              const prompt = `Check ${phase}.`;
              expected.push(
                { role: "user", text: prompt },
                { role: "assistant", text: `Reply for ${phase}.` },
              );
              await sendChatAndWait(client, sessionKey, prompt);
              await vi.waitFor(checkHistory, { timeout: 10_000 });
              await vi.waitFor(() => {
                expect(coordinator.channelProof?.monitors.map((m) => m.stopped)).toEqual(stopped);
              });
              expect(await describeNode()).toMatchObject({ nodeId, paired: true, connected: true });
              expect(await captureNodePairingGeneration(nodeId)).toEqual(generation);
            } finally {
              await disconnectGatewayClient(node);
            }
          }
          expect(fixture.errors).toEqual([]);
        },
        () => fixture.close(),
        clearInstanceBindingProbeCoordinators,
      );
    }),
);
