import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { assert, expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/users.js";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { prepareSystemAgentRunAdmission } from "../../agents/admitted-run-context.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { createOpenClawCodingToolsInternalAsync } from "../../agents/agent-tools.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
} from "../../agents/tools/gateway-caller-context.js";
import { readConfigFileSnapshot } from "../../config/config.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.sqlite-entry.js";
import type { OpenClawConfig } from "../../config/types.js";
import { validateAgentRunDelegatedAuthority } from "../../infra/agent-run-registry.js";
import { prepareExecApprovalPresentation } from "../../infra/approval-presentation.js";
import type { SystemAgentApprovalRequestPayload } from "../../infra/system-agent-approvals.js";
import { withPluginRuntimeGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { SystemAgentChatEngine } from "../../system-agent/chat-engine.js";
import {
  createSystemAgentPluginMetadataTestSnapshot,
  createSystemAgentVerifiedInferenceTestFixture,
} from "../../system-agent/system-agent.test-helpers.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createTestApprovalManager } from "../exec-approval-manager.test-support.js";
import {
  createContext,
  createOperatorClient,
} from "../server-plugin-in-process-dispatch.test-support.js";
import { systemAgentApprovalHandlers } from "./system-agent-approvals.js";
import { systemAgentHandlers } from "./system-agent.js";

// Exact config commands use the real tool, dispatch, human approval and persistent writer.
it.for([
  "long text",
  "mixed config",
  "node-host mixed config",
  "indexed args",
  "node-host indexed args",
])("preserves approval and completion ownership for a %s change", async (scenario, test) => {
  await withOpenClawTestState({ scenario: "minimal" }, async (fixture) => {
    const config: OpenClawConfig = {
      agents: {
        defaults: {
          model: "openai/gpt-5.5",
          models: { "openai/gpt-5.5": { agentRuntime: { id: "openclaw" } } },
        },
      },
      tools: { profile: "full", allow: ["openclaw"], openclaw: { autoApproveChanges: false } },
    };
    const indexed = scenario.endsWith("indexed args");
    const nodeHost = scenario.startsWith("node-host");
    const originalArgument = "synthetic-original-credential";
    if (indexed) {
      const mcp = {
        servers: {
          "secrets-docs": {
            enabled: false,
            command: "/usr/bin/true",
            args: ["--token", originalArgument],
          },
        },
      };
      if (nodeHost) {
        config.nodeHost = { mcp };
      } else {
        config.mcp = mcp;
      }
    }
    await fixture.writeConfig(config);
    setRuntimeConfigSnapshot(config);
    const sessionKey = "agent:main:approved-result";
    const sessionId = "approved-result-caller";
    replaceSessionEntrySync({ agentId: "main", sessionKey }, { sessionId, updatedAt: 1 });
    const operator = createTestOperatorAuthority({
      profileId: GATEWAY_OWNER_PROFILE_ID,
      scopes: ["operator.admin"],
    });
    const admission = prepareSystemAgentRunAdmission(
      config,
      "approved-result-run",
      "main",
      "approved-result-test",
      undefined,
      operator,
    );
    const manager = createTestApprovalManager<SystemAgentApprovalRequestPayload>(test, {
      approvalKind: "system-agent",
      resolveAllowedDecisions: (request) => request.allowedDecisions,
      validateAgentRuntimeDelegatedAuthority: validateAgentRunDelegatedAuthority,
    });
    const metadata = createSystemAgentPluginMetadataTestSnapshot(config);
    await metadata.run(async () => {
      const snapshot = await readConfigFileSnapshot();
      const inference = await createSystemAgentVerifiedInferenceTestFixture(config, snapshot);
      const engine = new SystemAgentChatEngine({
        surface: "gateway",
        operatorApprovalOnly: true,
        verifiedInference: inference.binding,
      });
      const context = createContext(
        [
          [
            "openclaw.chat",
            "operator.admin",
            "system-agent",
            systemAgentHandlers["openclaw.chat"]!,
          ],
        ],
        () => config,
      );
      context.resolveGatewayContext = () => context;
      context.systemAgentSessions = new Map([
        [
          "approved-result",
          {
            engine,
            welcome: "Welcome",
            lastUsedAt: 1,
            ownerKey: JSON.stringify(["main", sessionKey]),
          },
        ],
      ]);
      context.systemAgentApprovalManager = manager;
      context.hasExecApprovalClients = () => true;
      const requested = createDeferred();
      let applied = false;
      context.broadcast = (event, payload) => {
        if (event === "openclaw.approval.requested") {
          requested.resolve();
        }
        if (
          event === "openclaw.approval.resolved" &&
          expect.objectContaining({ applicationStatus: "applied" }).asymmetricMatch(payload)
        ) {
          applied = true;
          // The approval owner has applied the change, but the waiting RPC has not resumed yet.
          admission.close();
        }
      };
      try {
        await withPluginRuntimeGatewayContextResolver(
          () => context,
          async () => {
            const caller = createAdmittedGatewayToolCallerIdentity({
              admittedRunContext: await admission.admit("embedded"),
              agentId: "main",
              sessionKey,
            });
            await withGatewayToolCallerIdentity(caller, async () => {
              const tools = await createOpenClawCodingToolsInternalAsync({
                config,
                agentId: "main",
                sessionKey,
                sessionId,
                workspaceDir: fixture.workspaceDir,
                senderIsOwner: true,
                pluginExecutionAuthority: operator,
                toolConstructionPlan: {
                  includeBaseCodingTools: false,
                  includeShellTools: false,
                  includeChannelTools: false,
                  includeOpenClawTools: true,
                  includePluginTools: false,
                },
              });
              const tool = tools.find((entry) => entry.name === "openclaw");
              assert(tool);
              const configPath =
                scenario === "long text"
                  ? "messages.responsePrefix"
                  : `${nodeHost ? "nodeHost.mcp" : "mcp"}.servers.secrets-docs${indexed ? ".args[1]" : ""}`;
              const value =
                scenario === "long text"
                  ? "x".repeat(650) + "\u202E_COMPLETE_PROPOSAL_END"
                  : indexed
                    ? "synthetic-argv-secret"
                    : {
                        enabled: false,
                        command: "/usr/bin/true",
                        args: ["--token", "synthetic-argv-secret", "COMPLETE_COMMAND_END"],
                        env: { TOKEN: "synthetic-hidden-value" },
                      };
              const readValue = async () => {
                const written = JSON.parse(await fs.readFile(fixture.configPath, "utf8"));
                return scenario === "long text"
                  ? written.messages?.responsePrefix
                  : indexed
                    ? (nodeHost ? written.nodeHost?.mcp : written.mcp)?.servers?.["secrets-docs"]
                        ?.args?.[1]
                    : (nodeHost ? written.nodeHost?.mcp : written.mcp)?.servers?.["secrets-docs"];
              };
              const proposalHash = createHash("sha256")
                .update(
                  JSON.stringify({
                    kind: "config-set",
                    path: configPath,
                    value: JSON.stringify(value),
                  }),
                )
                .digest("hex");
              const pending = tool.execute("approve-config-change", {
                message: `config set ${configPath} ${JSON.stringify(value)}`,
                sessionId: "approved-result",
              });
              try {
                if (indexed) {
                  const result = await withinTest(
                    awaitGateBeforeSettlement(
                      pending,
                      requested.promise,
                      "indexed argv must be declined before an approval is published",
                    ),
                    test.signal,
                  );
                  expect(result.details).toMatchObject({
                    reply: expect.stringContaining("openclaw config set locally"),
                  });
                  expect(JSON.stringify(result)).not.toContain("synthetic-argv-secret");
                  expect(await manager.listPendingRecords()).toEqual([]);
                  expect(applied).toBe(false);
                  expect(await readValue()).toBe(originalArgument);
                  return;
                }
                await withinTest(
                  awaitGateBeforeSettlement(
                    requested.promise,
                    pending,
                    "human approval was not requested",
                  ),
                  test.signal,
                );
                const [record] = await manager.listPendingRecords();
                assert(record);
                if (scenario === "long text") {
                  expect(record.request.description).toContain(JSON.stringify(value));
                } else {
                  expect(record.request.description).not.toContain("COMPLETE_COMMAND_END");
                }
                expect(record.request.description).not.toContain("synthetic-argv-secret");
                expect(record.request.proposalHash).toBe(proposalHash);
                const respond = vi.fn();
                await systemAgentApprovalHandlers["openclaw.approval.list"]!({
                  req: { type: "req", id: "review", method: "openclaw.approval.list" },
                  params: {},
                  respond,
                  client: createOperatorClient({
                    profileId: GATEWAY_OWNER_PROFILE_ID,
                    scopes: ["operator.admin"],
                  }),
                  context,
                  isWebchatConnect: () => false,
                });
                const evidence = respond.mock.calls[0]?.[1] as Array<{
                  id: string;
                  request: SystemAgentApprovalRequestPayload;
                }>;
                expect(evidence[0]?.id).toBe(record.id);
                expect(evidence[0]?.request.proposalHash).toBe(proposalHash);
                expect(evidence[0]?.request.description).toContain(
                  scenario === "long text" ? "COMPLETE_PROPOSAL_END" : "COMPLETE_COMMAND_END",
                );
                expect(evidence[0]?.request.description).not.toContain("synthetic-hidden-value");
                expect(evidence[0]?.request.description).not.toContain("synthetic-argv-secret");
                const presentation = prepareExecApprovalPresentation(
                  "system-agent",
                  record.request,
                  record.request.allowedDecisions,
                );
                if (scenario === "long text") {
                  expect(presentation).toMatchObject({
                    kind: "system-agent",
                    proposalHash,
                    description: expect.stringMatching(/… \[truncated; review full request\]$/u),
                  });
                }
                expect(await readValue()).toBeUndefined();
                await manager.resolve(record.id, "allow-once", "human-operator");
                const result = await pending;
                expect(applied).toBe(true);
                expect(await readValue()).toEqual(value);
                expect(result.details).toMatchObject({
                  reply: expect.stringContaining("done: config.set"),
                });
              } finally {
                for (const record of await manager.listPendingRecords()) {
                  await manager.resolve(record.id, "deny", "test-cleanup");
                }
                await manager.drain();
                await Promise.allSettled([pending]);
              }
            });
          },
        );
      } finally {
        admission.close();
        await engine.dispose();
      }
    }, config);
  });
});
