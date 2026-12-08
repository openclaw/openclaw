import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import * as queueLifecycle from "../auto-reply/reply/queue/lifecycle.js";
import { patchSessionEntryCore, replaceSessionEntry } from "../config/sessions/session-accessor.js";
import { flushLogger, setLoggerOverride } from "../logging/logger.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import {
  createProductState,
  productModelConfig,
  productProvider,
} from "./server.chat-product.test-support.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

it(
  "reports the active policy comparison and retains the refused steer as a follow-up",
  { timeout: 90_000 },
  async ({ signal }) => {
    const state = await createProductState("steering-policy-diagnostic");
    const reached = createDeferred();
    const release = createDeferred();
    const enqueued = createDeferred();
    const followupReached = createDeferred<string>();
    const errors: unknown[] = [];
    const initialText = "Hold the original turn.";
    const followupText = "Run this as a follow-up.";
    let count = 0;
    const server = productProvider(errors, async (body, response) => {
      if (++count === 1) {
        reached.resolve();
        await release.promise;
      } else {
        followupReached.resolve(body);
      }
      writeOpenAiResponsesText(response, {
        text: "Done.",
        messageId: randomUUID(),
        responseId: randomUUID(),
      });
    });
    const enqueue = queueLifecycle.markFollowupRunEnqueued;
    const observeQueue = vi
      .spyOn(queueLifecycle, "markFollowupRunEnqueued")
      .mockImplementation((run) => {
        const result = enqueue(run);
        if (result) {
          enqueued.resolve();
        }
        return result;
      });
    const logPath = state.path("steering.log");
    setLoggerOverride({ file: logPath, level: "warn", consoleLevel: "silent" });
    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    try {
      const provider = buildMockOpenAiResponsesProvider(
        await listenProvider(server),
        "steering-policy",
      );
      const model = productModelConfig(state.workspaceDir, provider);
      gateway = await startGatewayWithClient({
        cfg: {
          agents: { defaults: model.defaults },
          models: model.models,
          plugins: { enabled: false, slots: { memory: "none" } },
          tools: { profile: "coding", codeMode: { enabled: false }, toolSearch: false },
        },
        configPath: state.configPath,
        token: randomUUID(),
        scopes: ["operator.admin"],
      });
      await gateway.server.startupSettled;
      const { client } = gateway;
      const sessionKey = "agent:main:subagent:steering-policy";
      const scope = { agentId: "main", sessionKey };
      const sessionId = randomUUID();
      await replaceSessionEntry(scope, {
        sessionId,
        updatedAt: Date.now(),
        spawnDepth: 1,
        spawnedBy: "agent:main:main",
        inheritedToolPolicyVersion: 1,
        inheritedToolAllow: ["read", "exec"],
      });
      const send = (message: string) =>
        client.request<{ runId: string }>("chat.send", {
          sessionKey,
          message,
          queueMode: "steer",
          idempotencyKey: randomUUID(),
        });
      const first = await send(initialText);
      await withinTest(reached.promise, signal);
      await patchSessionEntryCore(scope, () => ({ inheritedToolDeny: ["exec"] }));
      const followup = await send(followupText);
      await withinTest(enqueued.promise, signal);
      expect(count).toBe(1);
      release.resolve();
      const body = await withinTest(followupReached.promise, signal);
      expect(body).toContain(followupText);
      await flushLogger();
      const log = (await readFile(logPath, "utf8"))
        .split("\n")
        .filter((line) =>
          line.includes("chat steering rejected; falling back to follow-up dispatch"),
        )
        .map((line) => JSON.parse(line) as unknown);
      expect(log).toContainEqual(
        expect.objectContaining({
          "1": expect.objectContaining({
            reason: "tool_authority_mismatch",
            activeRunId: first.runId,
            runId: followup.runId,
            error: "Active turn policy does not match the active execution",
          }),
        }),
      );
      expect(errors).toEqual([]);
    } finally {
      release.resolve();
      try {
        if (gateway) {
          await disconnectGatewayClient(gateway.client);
          await gateway.server.close({ reason: "steering policy proof complete" });
        }
      } finally {
        await closeProvider(server);
        observeQueue.mockRestore();
        setLoggerOverride(null);
        await state.cleanup();
      }
    }
  },
);
