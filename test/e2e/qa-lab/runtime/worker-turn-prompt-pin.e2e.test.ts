import path from "node:path";
import { expect, it } from "vitest";
import { createQaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import type { OpenClawConfig } from "../../../../src/config/types.openclaw.js";
import { loadOrCreateDeviceIdentity } from "../../../../src/infra/device-identity.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { runQaGatewayTestFixture } from "../../../helpers/qa-gateway-test-lifetime.js";
import { MODEL_REF, PROOF_TIMEOUT_MS } from "./cloud-worker-midturn-loss-fixture.js";
import {
  closeNativeProvider,
  createNativeProvider,
  listenNativeProvider,
  nativeModel,
  writeNativeCompletion,
} from "./native-provider-proof-fixture.js";
import {
  closeWireServer,
  connectWireClient,
  createPairedNodeWorkerHost,
  createPublishedWireWorkspace,
  pendingWireInput,
  startPairedNodeWorkerGateway,
  wireMessageText,
  type PairedNodeWorkerHost,
} from "./paired-node-worker-wire-fixture.js";

const [providerId, modelId] = MODEL_REF.split("/");
type ChatRequest = { messages: Array<{ role: string; content?: unknown; tool_call_id?: string }> };

it("finds the worker command before trailing context without replaying an answered turn", () => {
  const command = { role: "user", content: [{ type: "text", text: "PIN-EDIT" }] };
  const context = {
    role: "user",
    content: "OpenClaw runtime context:\n## Project Memory\n(removed)",
  };
  const turn = [command, context];
  expect(pendingWireInput(turn)).toContain("PIN-EDIT");
  const answered = [...turn, { role: "assistant" }, { role: "tool", content: "edit-ok" }];
  expect(pendingWireInput([...answered, context])).not.toContain("PIN-EDIT");
  expect(pendingWireInput([...turn, { role: "assistant", content: "OK" }, context])).not.toContain(
    "PIN-EDIT",
  );
});

it.skipIf(process.platform === "win32")(
  "keeps a worker session's system prompt across a workspace instruction change",
  async (context) => {
    const gatewayOwner = createQaGatewayChild();
    const requests: ChatRequest[] = [];
    const provider = createNativeProvider(
      async (_request, response, body) => {
        const parsed = JSON.parse(body) as ChatRequest;
        requests.push(parsed);
        if (pendingWireInput(parsed.messages).includes("PIN-EDIT")) {
          writeNativeCompletion(
            response,
            `pin-${requests.length}`,
            modelId!,
            {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "edit-agents",
                  type: "function",
                  function: {
                    name: "exec",
                    arguments: JSON.stringify({
                      command:
                        "printf '\\n- PIN-RULE: answer briefly.\\n' >> AGENTS.md && printf 'edit-ok\\n'",
                    }),
                  },
                },
              ],
            },
            "tool_calls",
          );
          return;
        }
        writeNativeCompletion(response, `pin-${requests.length}`, modelId!, "OK");
      },
      (_error, response) => response.destroy(),
    );
    let published: Awaited<ReturnType<typeof createPublishedWireWorkspace>> | undefined;
    let node: PairedNodeWorkerHost | undefined;
    let operator: Awaited<ReturnType<typeof connectWireClient>> | undefined;
    await runQaGatewayTestFixture(
      context,
      async ({ createTempDir }) => {
        const root = createTempDir("worker-prompt-pin-");
        const providerBaseUrl = await listenNativeProvider(provider);
        published = await createPublishedWireWorkspace(root, [
          { path: "AGENTS.md", content: "# Rules\n- Be brief.\n" },
        ]);
        const identity = loadOrCreateDeviceIdentity({
          env: { ...process.env, OPENCLAW_STATE_DIR: path.join(root, "node-state") },
        });
        const config: OpenClawConfig = {
          models: {
            providers: {
              [providerId!]: {
                apiKey: "synthetic-worker-pin-key",
                api: "openai-completions",
                baseUrl: providerBaseUrl,
                models: [
                  nativeModel(modelId!, {
                    maxTokens: 128,
                    reasoning: true,
                    thinkingLevelMap: { medium: "medium" },
                  }),
                ],
              },
            },
          },
        };
        const gateway = await startPairedNodeWorkerGateway({
          owner: gatewayOwner,
          providerBaseUrl: "http://127.0.0.1:1",
          nativeWorkerDeviceId: identity.deviceId,
          mutateConfig: (gatewayConfig) => ({
            ...gatewayConfig,
            models: {
              ...gatewayConfig.models,
              providers: { ...gatewayConfig.models?.providers, ...config.models?.providers },
            },
          }),
          command: {
            executablePath: process.execPath,
            argsPrefix: [path.resolve("dist/index.js")],
            tempParentDir: root,
          },
        });
        operator = await connectWireClient({ gateway, role: "operator", identity: null });
        await operator.request("sessions.subscribe", {});
        node = await createPairedNodeWorkerHost({
          gateway,
          operator,
          root,
          capacity: 1,
          nodeConfig: config,
        });
        const key = "agent:qa:worker-prompt-pin";
        await operator.request("sessions.create", {
          key,
          agentId: "qa",
          worktree: true,
          worktreeName: "worker-prompt-pin",
          worktreeBaseRef: "main",
          cwd: published.source,
        });
        await operator.request(
          "sessions.dispatch",
          { key, profileId: "native" },
          { timeoutMs: PROOF_TIMEOUT_MS },
        );
        const turn = async (runId: string, message: string) => {
          await operator!.request("chat.send", {
            sessionKey: key,
            message,
            deliver: false,
            idempotencyKey: runId,
          });
          let result: { status: string };
          do {
            result = await operator!.request<{ status: string }>(
              "agent.wait",
              { runId, timeoutMs: PROOF_TIMEOUT_MS },
              { timeoutMs: PROOF_TIMEOUT_MS + 5000 },
            );
          } while (result.status === "pending");
          expect(result.status).toBe("ok");
          await node!.waitForWorkersIdle();
        };
        await turn("pin-1", "Reply OK");
        const first = requests.length;
        await turn("pin-2", "PIN-EDIT the workspace rules");
        const second = requests.length;
        const edits = requests
          .slice(first)
          .flatMap((request) => request.messages)
          .filter((message) => message.role === "tool" && message.tool_call_id === "edit-agents");
        expect(edits.map((message) => wireMessageText(message).trim())).toEqual(["edit-ok"]);
        await turn("pin-3", "Reply OK again");
        const third = requests.length;
        await turn("pin-4", "Reply OK once more");
        const system = requests[0]!.messages[0];
        expect(wireMessageText(system)).toContain("Be brief.");
        for (const request of requests) {
          expect(request.messages[0]).toEqual(system);
        }
        const beforeEdit = requests[second - 1]!.messages;
        expect(
          requests[second]!.messages.slice(0, beforeEdit.length),
          "the turn after the edit keeps the cached prefix",
        ).toEqual(beforeEdit);
        const sent = requests[third - 1]!.messages;
        const header = "System prompt update. The sections below replace";
        const ruleUpdates = (messages: ChatRequest["messages"]) =>
          messages.filter((message) => {
            const content = wireMessageText(message);
            return content.includes(header) && content.includes("PIN-RULE");
          });
        const carriers = ruleUpdates(sent);
        expect(carriers, "the edit arrives once").toHaveLength(1);
        const carrier = wireMessageText(carriers[0]!);
        expect(carrier).toContain("OpenClaw runtime context:");
        expect(carrier).toContain("PIN-RULE");
        expect(carrier, "the update is never merged into user text").not.toContain(
          "Reply OK again",
        );
        const user = sent.findIndex((message) =>
          wireMessageText(message).includes("Reply OK again"),
        );
        expect(
          sent.filter((message) => wireMessageText(message).includes("Reply OK again")),
        ).toHaveLength(1);
        expect(sent.indexOf(carriers[0]!), "the update follows the user prompt").toBeGreaterThan(
          user,
        );
        expect(
          ruleUpdates(requests.at(-1)!.messages),
          "a later turn still sees the persisted update",
        ).toEqual(carriers);
        expect(requests.at(-1)!.messages.slice(0, sent.length)).toEqual(sent);
      },
      async () => {
        await node?.stop();
      },
      async () => {
        await operator?.stopAndWait({ timeoutMs: 2000 });
      },
      () => stopQaGatewayFixture(gatewayOwner),
      () => closeNativeProvider(provider),
      () => (published ? closeWireServer(published.server) : undefined),
    );
  },
  PROOF_TIMEOUT_MS + 180_000,
);
