import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentsCreateResult } from "../../packages/gateway-protocol/src/schema/agents-create.js";
import type { ToolsEffectiveResult } from "../../packages/gateway-protocol/src/schema/tools-catalog.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { withinTest } from "../../test/helpers/promise.js";
import { createEnteredGate } from "../agents/entered-gate.test-support.js";
import { ensureAgentWorkspace } from "../agents/workspace.js";
import * as configJournal from "../config/config-journal-snapshot.js";
import { getRuntimeConfig } from "../config/config.js";
import { loadSessionEntryReadOnly } from "../config/sessions/session-accessor.js";
import { createDeferredCore } from "../shared/deferred.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { resetGatewayTestState } from "./gateway.test-support.js";
import { pairOperatorDeviceFixture } from "./paired-device.test-support.js";
import type {
  GatewayRequestHandlerOptions,
  GatewayRequestOptions,
} from "./server-methods/types.js";
import {
  connectGatewayClient,
  disconnectGatewayClient,
  startGatewayWithClient,
} from "./test-helpers.e2e.js";
import { createAuthorityGatewayTestEnv } from "./test-helpers.env.js";
import { buildMockOpenAiResponsesProvider } from "./test-openai-responses-model.js";

const observation = vi.hoisted(() => ({
  settled: (_options: GatewayRequestOptions) => {},
  configCandidateObserved: () => {},
  beforeDetachedChat: async (_options: GatewayRequestHandlerOptions) => {},
  detachedChatSettled: (_options: GatewayRequestHandlerOptions) => {},
  detachedChatResponse: (_options: GatewayRequestHandlerOptions, _ok: boolean) => {},
}));

vi.mock("./config-reload.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./config-reload.js")>();
  return {
    ...actual,
    startGatewayConfigReloader: (...args: Parameters<typeof actual.startGatewayConfigReloader>) => {
      const [options] = args;
      return actual.startGatewayConfigReloader({
        ...options,
        onConfigCandidateObserved: () => {
          options.onConfigCandidateObserved?.();
          observation.configCandidateObserved();
        },
      });
    },
  };
});

vi.mock(
  "./server/ws-connection/authenticated-request-dispatch.server-methods.runtime.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("./server/ws-connection/authenticated-request-dispatch.server-methods.runtime.js")
      >();
    return {
      ...actual,
      handleGatewayRequest: async (...args: Parameters<typeof actual.handleGatewayRequest>) => {
        const settled = observation.settled;
        try {
          return await actual.handleGatewayRequest(...args);
        } finally {
          settled(args[0]);
        }
      },
    };
  },
);

vi.mock("./server-methods/chat-send-handler.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./server-methods/chat-send-handler.js")>();
  return {
    ...actual,
    handleTrustedInternalChatSend: async (
      ...args: Parameters<typeof actual.handleTrustedInternalChatSend>
    ) => {
      const [options, onAdmissionOwned, inputOptions] = args;
      await observation.beforeDetachedChat(options);
      try {
        return await actual.handleTrustedInternalChatSend(
          {
            ...options,
            respond: (...response) => {
              observation.detachedChatResponse(options, response[0]);
              options.respond(...response);
            },
          },
          onAdmissionOwned,
          inputOptions,
        );
      } finally {
        observation.detachedChatSettled(options);
      }
    },
  };
});

afterEach(() => {
  observation.settled = () => {};
  observation.configCandidateObserved = () => {};
  observation.beforeDetachedChat = async () => {};
  observation.detachedChatSettled = () => {};
  observation.detachedChatResponse = () => {};
  vi.restoreAllMocks();
  resetGatewayTestState();
});

it(
  "admits agent creation and detached onboarding independently through public WebSocket dispatch",
  { timeout: 90_000 },
  async ({ signal }) => {
    const requests: Array<{ method: string | undefined; url: string | undefined }> = [];
    const providerWork: Promise<void>[] = [];
    const {
      listener: providerServer,
      claim,
      releaseListener,
    } = await reserveTestPortListener({
      offsets: [0],
      signal,
      createListener: () =>
        createServer((request, response) => {
          const work = (async () => {
            for await (const chunk of request) {
              void chunk;
            }
            requests.push({ method: request.method, url: request.url });
            writeOpenAiResponsesText(response, {
              text: "OK",
              messageId: `msg_${randomUUID()}`,
              responseId: `resp_${randomUUID()}`,
            });
          })();
          providerWork.push(work);
          void work.catch((error: unknown) =>
            response.destroy(error instanceof Error ? error : new Error(String(error))),
          );
        }),
    });
    try {
      const address = providerServer.address();
      if (!address || typeof address === "string") {
        throw new Error("Synthetic provider did not bind");
      }
      const provider = buildMockOpenAiResponsesProvider(
        `http://127.0.0.1:${address.port}/v1`,
        "agent-creation-authority",
      );
      await withOpenClawTestState(
        {
          label: "agent-create-inference-authority",
          env: createAuthorityGatewayTestEnv(),
        },
        async (state) => {
          const recoveryRestart = vi.fn(() => {
            throw new Error("Agent creation must complete without a recovery restart");
          });
          const { client, server, port } = await startGatewayWithClient({
            configPath: state.configPath,
            token: "synthetic-gateway-token",
            scopes: ["operator.admin"],
            hotReloadRecovery: recoveryRestart,
            cfg: {
              gateway: { mode: "local", auth: { mode: "token", token: "synthetic-gateway-token" } },
              agents: {
                entries: { ambient: {} },
                defaults: {
                  workspace: state.workspaceDir,
                  model: provider.modelRef,
                  models: {
                    [provider.modelRef]: { params: { transport: "sse", openaiWsWarmup: false } },
                  },
                },
              },
              tools: { profile: "coding", alsoAllow: ["read", "write", "exec"] },
              models: {
                mode: "replace",
                catalogRefresh: { enabled: false },
                providers: {
                  [provider.providerId]: {
                    ...provider.config,
                    agentRuntime: { id: "openclaw" },
                    request: { allowPrivateNetwork: true },
                  },
                },
              },
              plugins: { enabled: false, slots: { memory: "none" } },
              cron: { enabled: false },
              update: { checkOnStart: false },
            },
          });
          const clients: Array<Awaited<ReturnType<typeof connectGatewayClient>>> = [];
          const connectDevice = async (label: string, scopes: string[]) => {
            const { identity, issued: rotated } = await pairOperatorDeviceFixture({
              identityPath: state.path(label, "client", "credentials.sqlite"),
              scopes,
              tokenScopes: scopes,
              clientId: "test",
              clientMode: "backend",
              callerScopes: ["operator.admin"],
            });
            if (!rotated.ok) {
              throw new Error("Expected paired device token");
            }
            const connected = await connectGatewayClient({
              url: `ws://127.0.0.1:${port}`,
              mode: "backend",
              deviceIdentity: identity,
              deviceToken: rotated.entry.token,
              scopes,
            });
            clients.push(connected);
            return { connected, identity };
          };
          const createParams = (agentId: string) => ({
            agentId,
            name: "New agent",
            workspace: state.path(`${agentId}-workspace`),
            onboarding: true,
          });
          const expectNotCreated = async (agentId: string) => {
            expect(getRuntimeConfig().agents?.entries).not.toHaveProperty(agentId);
            await expect(fs.access(state.agentDir(agentId))).rejects.toMatchObject({
              code: "ENOENT",
            });
            await expect(fs.access(createParams(agentId).workspace)).rejects.toMatchObject({
              code: "ENOENT",
            });
          };
          try {
            await server.startupSettled;
            const beforeMissing = requests.length;
            await expect(
              client.request("agents.create", {
                ...createParams("bot-missing"),
                accessPreset: "inherit-main",
              }),
            ).rejects.toThrow("No agent with ID main. Choose Default or Restricted.");
            expect(requests).toHaveLength(beforeMissing);
            await expectNotCreated("bot-missing");
            const allowedIntroFinished = createDeferredCore<unknown>();
            observation.detachedChatSettled = (options) => {
              if (options.params.agentId === "bot-allowed") {
                allowedIntroFinished.resolve(options.params.idempotencyKey);
              }
            };
            const candidateObserved = createDeferredCore();
            let creationContext: GatewayRequestOptions["context"] | undefined;
            observation.settled = (options) => {
              creationContext = options.context;
            };
            await client.request("agents.list", {});
            observation.settled = () => {};
            observation.configCandidateObserved = () => candidateObserved.resolve();
            let heldPublishedWrite = false;
            const upsertSnapshot = configJournal.upsertConfigSnapshotAuditRecordAsync;
            const snapshotAudit = vi
              .spyOn(configJournal, "upsertConfigSnapshotAuditRecordAsync")
              .mockImplementation(async (...args) => {
                const [record] = args;
                if (
                  !heldPublishedWrite &&
                  record.configPath === state.configPath &&
                  isRecord(record.authoredConfig) &&
                  isRecord(record.authoredConfig.agents) &&
                  isRecord(record.authoredConfig.agents.entries) &&
                  Object.hasOwn(record.authoredConfig.agents.entries, "bot-allowed")
                ) {
                  heldPublishedWrite = true;
                  await withinTest(candidateObserved.promise, signal);
                  expect(creationContext?.isConfigReloadSettled()).toBe(false);
                }
                return await upsertSnapshot(...args);
              });
            const beforeAllowed = requests.length;
            let allowed: AgentsCreateResult;
            try {
              allowed = await client.request<AgentsCreateResult>("agents.create", {
                ...createParams("bot-allowed"),
                accessPreset: "restricted",
              });
              expect(heldPublishedWrite).toBe(true);
            } finally {
              snapshotAudit.mockRestore();
              observation.configCandidateObserved = () => {};
            }
            expect(allowed, JSON.stringify(allowed)).toMatchObject({
              agentId: "bot-allowed",
              onboarding: { status: "completed" },
            });
            expect(requests.slice(beforeAllowed)).toEqual([
              { method: "POST", url: "/v1/responses" },
            ]);
            const history = await client.request<{
              messages?: Array<{ role?: string; content?: unknown }>;
            }>("chat.history", { sessionKey: allowed.onboarding!.sessionKey });
            expect(history.messages).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  role: "assistant",
                  content: [{ type: "text", text: "Hi, I’m New agent. Happy to help." }],
                }),
              ]),
            );
            const allowedIntroRunId = await withinTest(allowedIntroFinished.promise, signal);
            const terminal = await withinTest(
              client.request("agent.wait", { runId: allowedIntroRunId, timeoutMs: 45_000 }),
              signal,
            );
            expect(terminal).toMatchObject({ status: "ok" });
            expect(requests.slice(beforeAllowed)).toEqual([
              { method: "POST", url: "/v1/responses" },
              { method: "POST", url: "/v1/responses" },
            ]);
            observation.detachedChatSettled = () => {};

            const agentId = allowed.agentId;
            const sessionKey = allowed.onboarding!.sessionKey;
            expect(loadSessionEntryReadOnly({ agentId, sessionKey })?.permissionMode).toBe(
              "read-only",
            );
            const inventory = await client.request<ToolsEffectiveResult>("tools.effective", {
              agentId,
              sessionKey,
            });
            const tools = inventory.groups.flatMap((group) => group.tools.map((tool) => tool.id));
            expect(tools).toContain("session_status");
            for (const name of ["read", "write", "edit", "apply_patch", "exec", "process"]) {
              expect(tools).not.toContain(name);
            }
            expect(await fs.readdir(allowed.workspace)).not.toContain("BOOTSTRAP.md");
            await ensureAgentWorkspace({ dir: allowed.workspace, ensureBootstrapFiles: true });
            expect(await fs.readdir(allowed.workspace)).not.toContain("BOOTSTRAP.md");

            const readOnly = await connectDevice("read-only", ["operator.read"]);
            const beforeReadOnly = [...requests];
            await expect(
              readOnly.connected.request("agents.create", createParams("bot-read-only")),
            ).rejects.toThrow("missing scope: operator.admin");
            expect(requests).toEqual(beforeReadOnly);
            await expectNotCreated("bot-read-only");

            const detachedOwner = await connectDevice("detached-owner", ["operator.admin"]);
            const detachedGate = createEnteredGate();
            const detachedFinished = createDeferredCore();
            const detachedResponses: boolean[] = [];
            observation.beforeDetachedChat = async (options) => {
              if ((options.params as { agentId?: string }).agentId === "bot-detached-revoked") {
                await detachedGate.hold();
              }
            };
            observation.detachedChatSettled = (options) => {
              if ((options.params as { agentId?: string }).agentId === "bot-detached-revoked") {
                detachedFinished.resolve();
              }
            };
            observation.detachedChatResponse = (options, ok) => {
              if ((options.params as { agentId?: string }).agentId === "bot-detached-revoked") {
                detachedResponses.push(ok);
              }
            };
            const beforeDetached = requests.length;
            try {
              const created = await detachedOwner.connected.request<AgentsCreateResult>(
                "agents.create",
                createParams("bot-detached-revoked"),
              );
              expect(created.onboarding?.status).toBe("completed");
              await withinTest(detachedGate.entered, signal);
              expect(requests.slice(beforeDetached)).toEqual([
                { method: "POST", url: "/v1/responses" },
              ]);
              await client.request("device.token.revoke", {
                deviceId: detachedOwner.identity.deviceId,
                role: "operator",
              });
              detachedGate.release();
              await withinTest(detachedFinished.promise, signal);
              expect(detachedResponses).toContain(false);
              expect(requests.slice(beforeDetached)).toEqual([
                { method: "POST", url: "/v1/responses" },
              ]);
            } finally {
              detachedGate.release();
              observation.beforeDetachedChat = async () => {};
              observation.detachedChatSettled = () => {};
              observation.detachedChatResponse = () => {};
            }
          } finally {
            for (const connected of clients) {
              await disconnectGatewayClient(connected);
            }
            await disconnectGatewayClient(client);
            await server.close({ reason: "agent creation authority proof complete" });
          }
        },
      );
    } finally {
      providerServer.closeAllConnections();
      try {
        await releaseListener();
        await Promise.all(providerWork);
      } finally {
        await claim.release();
      }
    }
  },
);
