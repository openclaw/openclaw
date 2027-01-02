import "./system-agent-transcript.mocks.test-support.js";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expectDefined } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { createSystemAgentTool } from "../../agents/tools/system-agent-tool.js";
import { runConfigSet as runConfigSetCommand } from "../../cli/config-cli.js";
import * as configModule from "../../config/config.js";
import { createSnapshot } from "../../config/mutate.test-support.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
  resetAgentRunRegistryForTest,
  validateAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { buildResolvedApprovalView } from "../../infra/approval-view-model.js";
import { buildForwardedSystemAgentResolvedPayload } from "../../infra/exec-approval-forwarder.messages.js";
import type { GatewayScheduler } from "../../infra/gateway-scheduler.js";
import {
  SYSTEM_AGENT_APPROVAL_TIMEOUT_MS,
  type SystemAgentApprovalRequestPayload,
  type SystemAgentApprovalResolved,
} from "../../infra/system-agent-approvals.js";
import { formatChannelApprovalResolvedLabel } from "../../plugin-sdk/approval-terminal.js";
import { resetPluginStateStoreForTests } from "../../plugin-state/plugin-state-store.js";
import { createManagedPluginArtifactConsentHandler } from "../../plugins/capability-consent.js";
import { installManagedPlugin } from "../../plugins/management-mutations.js";
import { writeArtifacts } from "../../plugins/public-surface.test-support.js";
import {
  getActivePluginRegistry,
  resetPluginRuntimeStateForTest,
  setActivePluginRegistry,
} from "../../plugins/runtime.js";
import { resetCommandQueueStateForTest } from "../../process/command-queue.test-support.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { closeAgentAndStateDatabasesForTest } from "../../state/openclaw-agent-db-lifecycle.test-support.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../state/openclaw-state-db-cache.js";
import { listSystemAgentAuditEntriesForTests } from "../../system-agent/audit.test-support.js";
import { SystemAgentChatEngine } from "../../system-agent/chat-engine.js";
import {
  createSystemAgentVerifiedInferenceTestFixture,
  createSystemAgentPluginMetadataTestSnapshot,
  readLastSystemAgentAuditEntry,
  type SystemAgentPluginMetadataTestSnapshot,
} from "../../system-agent/system-agent.test-helpers.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { ExecApprovalManager } from "../exec-approval-manager.js";
import { installTestApprovalClock } from "../exec-approval-manager.test-support.js";
import { getOperatorApprovalDetailed } from "../operator-approval-store.js";
import { cancelAgentRuntimeBoundApprovals } from "./approval-run-cancellation.js";
import { runSystemAgentGatewayTask } from "./system-agent-execution.js";
import { systemAgentHandlers, type SystemAgentChatSession } from "./system-agent.js";
import type { GatewayClient, GatewayRequestContext } from "./types.js";

const { transcriptStoreMocks } = await import("./system-agent-transcript.mocks.test-support.js");
const delegation = { agentId: "main", sessionKey: "agent:main:main" };
type Caller = NonNullable<Parameters<typeof withGatewayToolCallerIdentity>[0]>;

function expectReplyParts(payload: unknown, ...parts: string[]) {
  const reply = isRecord(payload) ? payload.reply : undefined;
  for (const part of parts) {
    expect(typeof reply === "string" && reply.includes(part)).toBe(true);
  }
}

const expiredGuidance = [
  "expired without a decision",
  "approve it in the OpenClaw app",
  "Retrying alone does not approve the change",
];
const failedGuidance = ["application status is unconfirmed", "before retrying"];
const cancelledGuidance = ["approval request is no longer active", "No change was made"];

const setupInferenceMocks = vi.hoisted(() => ({ resolvePersistentApplyInference: vi.fn() }));
// mock-isolation: Exercise delegated approval without loading the machine's config CLI.
vi.mock("../../cli/config-cli.js", () => ({ runConfigSet: vi.fn() }));
// mock-isolation: Approval composition uses the real staged consent owner, not package downloads or runtime code.
vi.mock("../../plugins/management-mutations.js", () => ({ installManagedPlugin: vi.fn() }));
vi.mock("../../system-agent/setup-inference.js", () => ({
  resolvePersistentApplyInference: setupInferenceMocks.resolvePersistentApplyInference,
}));

afterEach(() => {
  resetAgentRunRegistryForTest();
});

describe("Full Access delegated chat", () => {
  const verifiedConfig: OpenClawConfig = {
    commands: { plugins: false },
    agents: { defaults: { model: "openai/gpt-5.5@openai:verified" } },
    auth: { profiles: { "openai:verified": { provider: "openai", mode: "api_key" } } },
  };
  const systemAgentTempDirs = createTempDirTracker();
  const approvalManagers: Array<{
    manager: ExecApprovalManager<SystemAgentApprovalRequestPayload>;
    databasePath: string;
  }> = [];
  let preparedInventory: SystemAgentPluginMetadataTestSnapshot | undefined;

  afterEach(async () => {
    for (const { manager, databasePath } of approvalManagers.splice(0)) {
      await manager.drain();
      await closeOpenClawStateDatabaseByPathAsync(databasePath);
    }
    vi.restoreAllMocks();
    vi.resetAllMocks();
    resetPluginStateStoreForTests();
    resetCommandQueueStateForTest();
    await closeAgentAndStateDatabasesForTest();
    vi.unstubAllEnvs();

    systemAgentTempDirs.cleanup();
  });

  async function createDelegatedChatFixture(
    scheduler: GatewayScheduler,
    source: "typed" | "model tool" | "repair" | "plugin" | "bot setting" = "typed",
    previousRun = "live",
  ) {
    const stateDir = systemAgentTempDirs.make("openclaw-full-access-change-");
    vi.stubEnv("OPENCLAW_STATE_DIR", stateDir);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", path.join(stateDir, "openclaw.json"));
    fs.writeFileSync(path.join(stateDir, "openclaw.json"), JSON.stringify(verifiedConfig));

    const metadata = (preparedInventory ??=
      createSystemAgentPluginMetadataTestSnapshot(verifiedConfig));
    const fixture = await metadata.run(() =>
      createSystemAgentVerifiedInferenceTestFixture(verifiedConfig),
    );
    setupInferenceMocks.resolvePersistentApplyInference.mockResolvedValue(
      fixture.binding.execution,
    );
    vi.mocked(runConfigSetCommand).mockReset().mockResolvedValue(undefined);
    let proposed = false;
    vi.spyOn(configModule, "readConfigFileSnapshot").mockResolvedValue({
      ...createSnapshot({ sourceConfig: verifiedConfig, hash: "verified-config", raw: null }),
      includedPaths: [],
    });
    const applyPluginRuntime = vi.fn(async () => ({
      operationId: "synthetic-plugin-application",
      generation: 7,
      pluginIds: ["consent-fixture"],
    }));
    const isChannelAccountStopped = vi.fn((_channel: string, _accountId: string) => false);
    const engine = new SystemAgentChatEngine({
      deps: { applyPluginRuntime, isChannelAccountStopped },
      operatorApprovalOnly: true,
      surface: "gateway",
      verifiedInference: fixture.binding,
      runAgentTurn: async (params) => {
        if (source === "typed" || (proposed && source !== "repair")) {
          return { text: "Config verified." };
        }
        proposed = true;
        const tool = createSystemAgentTool({
          surface: params.surface,
          approvalArmed: params.approvalArmed,
          operatorApprovalOnly: params.operatorApprovalOnly,
          proposalRef: params.session.proposalRef,
        });
        await tool.execute(
          "propose-change",
          source === "bot setting"
            ? {
                action: "channel_bot_setting",
                channel: "telegram",
                setting: "read_all_group_messages",
                value: "on",
              }
            : source === "plugin"
              ? {
                  action: "plugin_install",
                  spec: "git:github.com/example/consent-fixture@v1.0.0",
                }
              : {
                  action: "config_set",
                  path: source === "repair" ? "gateway.port" : "logging.level",
                  value:
                    source === "repair"
                      ? params.input.includes("[config-verify]")
                        ? "18789"
                        : "banana"
                      : "debug",
                },
        );
        return { text: "Change proposed." };
      },
    });
    const delegatedSession: SystemAgentChatSession = {
      engine,
      welcome: "welcome text",
      lastUsedAt: 1,
      ownerKey: JSON.stringify(["main", "agent:main:main"]),
    };
    const sessions = new Map<string, SystemAgentChatSession>([["delegate-full", delegatedSession]]);
    const approvalDatabasePath = path.join(stateDir, "approvals.sqlite");
    if (previousRun === "registration-failure") {
      fs.mkdirSync(approvalDatabasePath);
    }
    const manager = new ExecApprovalManager<SystemAgentApprovalRequestPayload>({
      scheduler,
      approvalKind: "system-agent",
      resolveAllowedDecisions: (request) => request.allowedDecisions,
      validateAgentRuntimeDelegatedAuthority: validateAgentRunDelegatedAuthority,
      persistence: {
        runtimeEpoch: "delegated-approval-test",
        databaseOptions: { path: approvalDatabasePath },
      },
    });
    approvalManagers.push({ manager, databasePath: approvalDatabasePath });
    const operationalRunInstance = createOperationalRunInstanceRef("delegated-full-run");
    const authority = claimAgentRunDelegatedAuthority(operationalRunInstance);
    const requested = createDeferred();
    const broadcast = vi.fn<GatewayRequestContext["broadcast"]>((event) => {
      if (event === "openclaw.approval.requested") {
        requested.resolve();
      }
    });
    const notifications: string[] = [];
    const publishResolved = vi.fn<(kind: string, event: SystemAgentApprovalResolved) => void>();
    const context = {
      getRuntimeConfig: () => verifiedConfig,
      systemAgentSessions: sessions,
      systemAgentApprovalManager: manager,
      broadcast,
      approvalEvents: { publishRequested: () => 0, publishResolved },
      forwardSystemAgentApprovalResolved: async (resolved: SystemAgentApprovalResolved) => {
        const payload = buildForwardedSystemAgentResolvedPayload({
          cfg: verifiedConfig,
          resolved,
          target: { channel: "telegram", to: "synthetic-reviewer" },
        });
        notifications.push(payload.text ?? "");
      },
      broadcastToConnIds: vi.fn(),
      hasExecApprovalClients: () => true,
    } as unknown as GatewayRequestContext;
    const invokeChat = async (message: string) => {
      const respond = vi.fn<(ok: boolean, payload?: unknown, error?: unknown) => void>();
      const handler = expectDefined(systemAgentHandlers["openclaw.chat"], "chat handler");
      const params = { sessionId: "delegate-full", message, delegation };
      await metadata.run(() =>
        handler({
          req: { type: "req", id: "delegate-full", method: "openclaw.chat", params },
          params,
          respond,
          context,
          client: {
            connId: "conn-test",
            connect: { device: { id: "device-test" } },
          } as GatewayClient,
          isWebchatConnect: () => false,
        }),
      );
      const [ok, payload, error] = expectDefined(respond.mock.calls[0], "chat response");
      return { ok, payload, error };
    };
    const callChat = (
      message: string,
      overrides: Partial<Caller> = {},
      observation?: AsyncWorkScope,
    ) =>
      withGatewayToolCallerIdentity({ ...delegation, operationalRunInstance, ...overrides }, () =>
        observation ? observation.track(() => invokeChat(message)) : invokeChat(message),
      );
    return {
      engine,
      manager,
      applyPluginRuntime,
      authority,
      delegatedSession,
      sessions,
      runConfigSet: vi.mocked(runConfigSetCommand),
      broadcast,
      notifications,
      publishResolved,
      callChat,
      requested,
      readApproval: (id: string) =>
        getOperatorApprovalDetailed({ id, databaseOptions: { path: approvalDatabasePath } }),
      isChannelAccountStopped,
      expectRequests: (count: number) =>
        expect(
          broadcast.mock.calls.filter(([event]) => event === "openclaw.approval.requested"),
        ).toHaveLength(count),
    };
  }

  it.each([
    "approved",
    "denied",
    "unavailable",
    "inactive",
    "stopped",
    "stopped-after-asking",
  ] as const)(
    "asks a person before changing a bot setting under Full Access: %s",
    async (outcome) => {
      const fixture = await createDelegatedChatFixture(createTestGatewayScheduler(), "bot setting");
      fixture.isChannelAccountStopped.mockReturnValue(outcome === "stopped");
      const changed = vi.fn();
      const apply = vi.fn(async (change: { assertCurrent: () => void }) => {
        change.assertCurrent();
        changed();
        return { summary: "Privacy mode is now off for @fixture_bot." };
      });
      const asks =
        outcome === "approved" || outcome === "denied" || outcome === "stopped-after-asking";
      const describeSetting = vi.fn(async () => {
        if (outcome === "unavailable") {
          throw new Error("Could not check the bot.");
        }
        return {
          accountId: "alerts",
          botId: "42",
          description: "Let @fixture_bot read every message.",
        };
      });
      const previousRegistry = getActivePluginRegistry();
      setActivePluginRegistry(
        createTestRegistry(
          outcome === "inactive"
            ? []
            : [
                {
                  pluginId: "telegram",
                  source: "test",
                  plugin: {
                    ...createChannelTestPluginBase({ id: "telegram" }),
                    botSettings: { describe: describeSetting, apply },
                  },
                },
              ],
        ),
      );
      const pending = fixture.callChat("Let the bot read all group messages", {
        fullPermission: true,
        sessionFullAccessConsent: true,
        assertAutoApproveChangesCurrent: () => {},
      });
      try {
        expect(
          await Promise.race([
            fixture.requested.promise.then(() => "requested"),
            pending.then(() => "completed"),
          ]),
        ).toBe(asks ? "requested" : "completed");
        expect(apply).not.toHaveBeenCalled();
        if (!asks) {
          expectReplyParts(
            (await pending).payload,
            "No change was made",
            {
              unavailable: "Could not check the bot",
              inactive: "telegram is not active here",
              stopped: 'account "alerts" is stopped',
            }[outcome],
          );
          expect(describeSetting).toHaveBeenCalledTimes(outcome === "inactive" ? 0 : 1);
          fixture.expectRequests(0);
          expect(fixture.engine.getPendingOperatorProposal()).toBeNull();
          return;
        }
        const record = expectDefined(
          (await fixture.manager.listPendingRecords())[0],
          "bot setting approval",
        );
        expect(record.request.description).toContain("Let @fixture_bot read every message.");
        fixture.isChannelAccountStopped.mockReturnValue(outcome === "stopped-after-asking");
        await fixture.manager.resolve(
          record.id,
          outcome === "denied" ? "deny" : "allow-once",
          "operator",
        );
        expectReplyParts(
          (await pending).payload,
          {
            approved: "Privacy mode is now off",
            denied: "Denied",
            "stopped-after-asking": 'account "alerts" is stopped',
          }[outcome],
        );
        expect(changed).toHaveBeenCalledTimes(outcome === "approved" ? 1 : 0);
        if (outcome === "approved") {
          expect(apply).toHaveBeenCalledWith(
            expect.objectContaining({ accountId: "alerts", botId: "42", enabled: true }),
          );
        }
      } finally {
        for (const record of await fixture.manager.listPendingRecords()) {
          await fixture.manager.resolve(record.id, "deny", "cleanup");
        }
        await pending;
        if (previousRegistry) {
          setActivePluginRegistry(previousRegistry);
        } else {
          resetPluginRuntimeStateForTest();
        }
      }
    },
  );

  it("uses explicit session consent for the requested standing-policy edit", async () => {
    const fixture = await createDelegatedChatFixture(createTestGatewayScheduler(), "typed");
    const pending = fixture.callChat("config set tools.openclaw.autoApproveChanges true", {
      fullPermission: true,
      sessionFullAccessConsent: true,
      assertAutoApproveChangesCurrent: () => {},
    });
    try {
      expect(
        await Promise.race([
          fixture.requested.promise.then(() => "requested"),
          pending.then(() => "completed"),
        ]),
      ).toBe("completed");
      expectReplyParts((await pending).payload, "[openclaw] done: config.set");
      expect(fixture.runConfigSet).toHaveBeenCalledOnce();
      expect(fixture.runConfigSet).toHaveBeenCalledWith(
        expect.objectContaining({ path: "tools.openclaw.autoApproveChanges", value: "true" }),
      );
      fixture.expectRequests(0);
    } finally {
      for (const record of await fixture.manager.listPendingRecords()) {
        await fixture.manager.resolve(record.id, "deny", "cleanup");
      }
      await pending;
    }
  });

  it.each([
    "apply",
    "explicit-full",
    "explicit-full-standing-capability",
    "inferred-full",
    "source-denied",
    "capabilities-denied",
    "cancelled",
    "changed-surface",
  ] as const)(
    "keeps delegated Git installation behind admitted source and capability consent decisions: %s",
    async (outcome) => {
      const fixture = await createDelegatedChatFixture(createTestGatewayScheduler(), "plugin");
      const stage = systemAgentTempDirs.make("openclaw-delegated-plugin-stage-");
      const manifest = {
        id: "consent-fixture",
        configSchema: {},
        contracts: {
          tools: ["fixture_read"],
          ...(outcome === "explicit-full-standing-capability"
            ? { conversationAccess: ["read"] }
            : {}),
        },
      };
      writeArtifacts(stage, {
        "package.json": { name: "consent-fixture", openclaw: { extensions: ["./index.js"] } },
        "openclaw.plugin.json": manifest,
        "index.js": "throw new Error('capability review must not execute plugin code');",
      });
      const committed = vi.fn();
      vi.mocked(installManagedPlugin).mockImplementation(async (params) => {
        const consent = createManagedPluginArtifactConsentHandler({
          config: verifiedConfig,
          source: "git",
          onCapabilityConsent: params.onCapabilityConsent,
        });
        await consent.onBeforePluginArtifactCommit({
          pluginId: manifest.id,
          stagedArtifactDir: stage,
          mode: "install",
        });
        params.beforePersistentApply?.();
        committed();
        const application = await params.applyRuntime?.({
          config: verifiedConfig,
          pluginIds: [manifest.id],
          reason: "install",
        });
        return {
          plugin: {
            id: manifest.id,
            name: manifest.id,
            installed: true,
            enabled: true,
            state: "enabled",
          },
          application,
        };
      });
      const controller = new AbortController();
      const pending = fixture.callChat("Please install the requested Git plugin", {
        approvalSignals: [controller.signal],
        ...(outcome.startsWith("explicit-full") || outcome === "inferred-full"
          ? {
              fullPermission: true,
              sessionFullAccessConsent: outcome.startsWith("explicit-full"),
              assertAutoApproveChangesCurrent: () => {},
            }
          : {}),
      });
      try {
        if (outcome.startsWith("explicit-full")) {
          expect(
            await Promise.race([
              fixture.requested.promise.then(() => "requested"),
              pending.then(() => "completed"),
            ]),
          ).toBe("completed");
          const result = await pending;
          expectReplyParts(
            result.payload,
            'Installed plugin "consent-fixture"',
            "Applied in Gateway generation 7",
          );
          expect(JSON.stringify(result.payload)).not.toContain("Review these capabilities");
          expect(committed).toHaveBeenCalledOnce();
          expect(fixture.applyPluginRuntime).toHaveBeenCalledOnce();
          fixture.expectRequests(0);
          const automatic = listSystemAgentAuditEntriesForTests()
            .map(({ value }) => value)
            .filter((entry) => entry.operation === "approval.automatic");
          expect(automatic).toHaveLength(2);
          for (const entry of automatic) {
            expect(entry.details).toMatchObject({ source: "session-full", decision: "allow-once" });
            expect(entry.details).not.toHaveProperty("resolvedBy");
          }
          expect(await fixture.manager.listPendingRecords()).toEqual([]);
          return;
        }
        expect(
          await Promise.race([
            fixture.requested.promise.then(() => "requested"),
            pending.then(() => "completed"),
          ]),
        ).toBe("requested");
        const source = expectDefined(
          (await fixture.manager.listPendingRecords())[0],
          "source approval",
        );
        expect(source.request.description).toContain("Git repository");
        expect(source.request.description).toContain("outside ClawHub");
        expect(source.request.description).toContain(
          "git:github.com/example/consent-fixture@v1.0.0",
        );
        expect(installManagedPlugin).not.toHaveBeenCalled();
        expect(fixture.applyPluginRuntime).not.toHaveBeenCalled();
        if (outcome === "source-denied") {
          await fixture.manager.resolve(source.id, "deny", "operator");
          expectReplyParts((await pending).payload, "Denied");
          expect(installManagedPlugin).not.toHaveBeenCalled();
          expect(committed).not.toHaveBeenCalled();
          expect(fixture.applyPluginRuntime).not.toHaveBeenCalled();
          expect(fixture.engine.getPendingOperatorProposal()).toBeNull();
          expect(await fixture.manager.listPendingRecords()).toEqual([]);
          return;
        }
        const capabilitiesRequested = createDeferred();
        const sourceApplied = createDeferred();
        fixture.broadcast.mockImplementation((event, payload) => {
          if (event === "openclaw.approval.requested") {
            capabilitiesRequested.resolve();
          }
          if (
            event === "openclaw.approval.resolved" &&
            expect
              .objectContaining({ id: source.id, applicationStatus: "applied" })
              .asymmetricMatch(payload)
          ) {
            sourceApplied.resolve();
          }
        });
        await fixture.manager.resolve(source.id, "allow-once", "operator");
        expect(
          await Promise.race([
            capabilitiesRequested.promise.then(() => "requested"),
            pending.then(() => "completed"),
          ]),
        ).toBe("requested");
        const capabilities = expectDefined(
          (await fixture.manager.listPendingRecords())[0],
          "capability approval",
        );
        expect(capabilities.request.description).toContain("fixture_read");
        expect(capabilities.request.description).toContain("Conversation access: denied");
        expect(capabilities.request.description).not.toContain("The host applies");
        expect(capabilities.request.description).not.toContain(
          "Do not request conversational approval",
        );
        expect(
          fixture.broadcast.mock.calls.some(
            ([event, payload]) =>
              event === "openclaw.approval.resolved" &&
              expect
                .objectContaining({ id: source.id, applicationStatus: "not-applied" })
                .asymmetricMatch(payload),
          ),
        ).toBe(false);
        expect(capabilities.request.proposalHash).not.toBe(source.request.proposalHash);
        expect(committed).not.toHaveBeenCalled();
        expect(fixture.applyPluginRuntime).not.toHaveBeenCalled();
        expect(await fixture.manager.resolve(source.id, "allow-once", "stale-operator")).toBe(
          false,
        );
        if (outcome === "cancelled") {
          controller.abort();
        } else {
          if (outcome === "changed-surface") {
            writeArtifacts(stage, {
              "openclaw.plugin.json": {
                ...manifest,
                contracts: { tools: ["fixture_read", "fixture_write"] },
              },
            });
          }
          await fixture.manager.resolve(
            capabilities.id,
            outcome === "capabilities-denied" ? "deny" : "allow-once",
            "operator",
          );
        }
        const result = await pending;
        if (outcome === "apply" || outcome === "inferred-full") {
          await sourceApplied.promise;
          expectReplyParts(
            result.payload,
            'Installed plugin "consent-fixture"',
            "Applied in Gateway generation 7",
          );
          expect(committed).toHaveBeenCalledOnce();
          expect(fixture.applyPluginRuntime).toHaveBeenCalledOnce();
        } else {
          expect(committed).not.toHaveBeenCalled();
          expect(fixture.applyPluginRuntime).not.toHaveBeenCalled();
          expectReplyParts(
            result.payload,
            outcome === "cancelled"
              ? "cancelled"
              : outcome === "capabilities-denied"
                ? "Denied"
                : "capabilit",
          );
        }
        fixture.expectRequests(2);
        expect(fixture.engine.getPendingOperatorProposal()).toBeNull();
        expect(await fixture.manager.listPendingRecords()).toEqual([]);
      } finally {
        for (const record of await fixture.manager.listPendingRecords()) {
          await fixture.manager.resolve(record.id, "deny", "cleanup");
        }
        await pending;
      }
    },
  );

  it.each(["apply", "closed-before", "tool-cancelled", "denied", "failed-correction"] as const)(
    "settles a separately approved correction with outcome %s",
    async (outcome) => {
      const fixture = await createDelegatedChatFixture(createTestGatewayScheduler(), "repair");
      fixture.runConfigSet.mockRejectedValueOnce(
        new Error(
          "Config validation failed: gateway.port: Invalid input: expected number, received string",
        ),
      );
      if (outcome === "failed-correction") {
        fixture.runConfigSet.mockRejectedValue(new Error("fixture correction failed"));
      }
      if (outcome === "closed-before") {
        const resolve = fixture.engine.resolveOperatorApproval.bind(fixture.engine);
        vi.spyOn(fixture.engine, "resolveOperatorApproval").mockImplementationOnce(
          async (...args) => {
            const reply = await resolve(...args);
            releaseAgentRunDelegatedAuthority(fixture.authority);
            return reply;
          },
        );
      }
      const controller = new AbortController();
      let settled = false;
      const pending = fixture
        .callChat("Set the Gateway port to banana.", {
          approvalSignals: [controller.signal],
        })
        .then((reply) => {
          settled = true;
          return reply;
        });
      try {
        await fixture.requested.promise;
        const original = expectDefined(
          (await fixture.manager.listPendingRecords())[0],
          "original approval",
        );
        const correctionRequested = createDeferred();
        fixture.broadcast.mockImplementation((event) => {
          if (event === "openclaw.approval.requested") {
            correctionRequested.resolve();
          }
        });
        expect(fixture.runConfigSet).not.toHaveBeenCalled();
        expect(await fixture.manager.resolve(original.id, "allow-once", "operator")).toBe(true);
        expect(
          await Promise.race([
            correctionRequested.promise.then(() => "requested"),
            pending.then(() => "completed"),
          ]),
        ).toBe("requested");
        const correction = expectDefined(
          (await fixture.manager.listPendingRecords())[0],
          "corrective approval",
        );
        fixture.expectRequests(2);
        expect(correction.id).not.toBe(original.id);
        expect(correction.request.proposalHash).not.toBe(original.request.proposalHash);
        await runSystemAgentGatewayTask(async () => undefined);
        expect(settled).toBe(false);
        expect(fixture.runConfigSet).toHaveBeenCalledOnce();
        expect(await fixture.manager.resolve(original.id, "allow-once", "stale-operator")).toBe(
          false,
        );
        if (outcome === "tool-cancelled" || outcome === "denied") {
          if (outcome === "tool-cancelled") {
            controller.abort();
          } else {
            expect(await fixture.manager.resolve(correction.id, "deny", "operator")).toBe(true);
          }
          expect((await pending).payload).toMatchObject({
            reply: expect.stringContaining(outcome === "denied" ? "Denied" : "cancelled"),
          });
          expect(fixture.runConfigSet).toHaveBeenCalledOnce();
          expect(fixture.engine.getPendingOperatorProposal()).toBeNull();
          expect(await fixture.manager.listPendingRecords()).toEqual([]);
          return;
        }
        expect(await fixture.manager.resolve(correction.id, "allow-once", "operator")).toBe(true);
        const result = await pending;
        expectReplyParts(result.payload, "gateway.port: Invalid input");
        if (outcome === "failed-correction") {
          expectReplyParts(result.payload, "stopped after one corrective attempt");
          fixture.expectRequests(2);
        }
        expect(fixture.runConfigSet).toHaveBeenCalledTimes(2);
        expect(fixture.runConfigSet).toHaveBeenLastCalledWith({
          path: "gateway.port",
          value: "18789",
          cliOptions: {},
          beforePersistentApply: expect.any(Function),
          onRuntimeApplication: expect.any(Function),
          onConfigWritten: expect.any(Function),
          runtime: expect.objectContaining({ log: expect.any(Function) }),
          throwOnError: false,
        });
        expect(fixture.engine.getPendingOperatorProposal()).toBeNull();
      } finally {
        for (const record of await fixture.manager.listPendingRecords()) {
          await fixture.manager.resolve(record.id, "deny", "cleanup");
        }
        await pending;
      }
    },
  );

  it.each(["applied", "correction-failed", "session-replaced"] as const)(
    "bounds Full Access repair with outcome %s",
    async (outcome) => {
      const fixture = await createDelegatedChatFixture(createTestGatewayScheduler(), "repair");
      fixture.runConfigSet.mockImplementationOnce(async () => {
        if (outcome === "session-replaced") {
          fixture.sessions.set("delegate-full", { ...fixture.delegatedSession });
        }
        throw new Error("Config validation failed: fixture write rejected");
      });
      if (outcome === "correction-failed") {
        fixture.runConfigSet.mockRejectedValue(new Error("fixture correction failed"));
      }
      const reply = fixture.callChat("Set the Gateway port to banana.", {
        assertAutoApproveChangesCurrent: () => {},
      });
      if (outcome === "session-replaced") {
        await expect(reply).rejects.toThrow(
          "This OpenClaw chat changed while the change was being saved. Check the current settings before making a new request.",
        );
      } else {
        expectReplyParts(
          (await reply).payload,
          outcome === "correction-failed"
            ? "stopped after one corrective attempt"
            : "[openclaw] done: config.set",
        );
      }
      expect(fixture.runConfigSet).toHaveBeenCalledTimes(outcome === "session-replaced" ? 1 : 2);
      expect(await fixture.manager.listPendingRecords()).toEqual([]);
      expect(fixture.engine.getPendingOperatorProposal()).toBeNull();
    },
  );

  it.each([
    ["allow", "[openclaw] done: config.set", 1, []],
    ["source-accepted-reload-off", "[openclaw] done: config.set", 1, []],
    ["restart-pending", "[openclaw] done: config.set", 1, []],
    ["superseded", "[openclaw] done: config.set", 1, []],
    ["failed", "[openclaw] done: config.set", 1, []],
    ["deny", "Denied", 0, []],
    ["expired", "expired", 0, expiredGuidance],
    ["run-cancelled", "cancelled", 0, cancelledGuidance],
    ["tool-cancelled", "cancelled", 0, cancelledGuidance],
    ["apply-failed", "failed", 1, failedGuidance],
    ["afterDecision-failed", "failed", 0, failedGuidance],
    ["gateway-close", "", 0, []],
  ] as const)(
    "keeps delegated chat pending without blocking other work until %s settles",
    async (outcome, expected, writes, guidance) => {
      const inferenceBoundary = outcome === "afterDecision-failed";
      const fixture = await createDelegatedChatFixture(
        createTestGatewayScheduler(outcome === "expired" ? "fake-timers" : undefined),
        inferenceBoundary ? "model tool" : "typed",
        "durable",
      );
      const controller = new AbortController();
      const observation = new AsyncWorkScope();
      if (outcome === "expired") {
        vi.useFakeTimers();
        installTestApprovalClock();
      }
      const applyStarted = createDeferred();
      const releaseApply = createDeferred();
      const historyStartedGate = createEnteredGate();
      const execution = await setupInferenceMocks.resolvePersistentApplyInference();
      if (outcome === "afterDecision-failed") {
        setupInferenceMocks.resolvePersistentApplyInference.mockImplementationOnce(async () => {
          applyStarted.resolve();
          await releaseApply.promise;
          if (outcome === "afterDecision-failed") {
            throw new Error("inference unavailable");
          }
          return execution;
        });
      }
      const saved =
        outcome === "allow" ||
        outcome === "source-accepted-reload-off" ||
        outcome === "restart-pending" ||
        outcome === "superseded" ||
        outcome === "failed";
      if (saved) {
        fixture.runConfigSet.mockImplementationOnce(async ({ onRuntimeApplication }) => {
          expectDefined(
            onRuntimeApplication,
            "application receipt",
          )(
            outcome === "allow"
              ? {
                  status: "deferred",
                  reason: "synthetic-private-reason",
                  appliesWhen: "synthetic-private-condition",
                }
              : outcome,
          );
        });
      } else if (outcome === "apply-failed") {
        fixture.runConfigSet.mockRejectedValueOnce(new Error("write failed"));
      }
      let sameOwner: Promise<Awaited<ReturnType<typeof fixture.callChat>>> | undefined;
      let settled = false;
      const pending = fixture
        .callChat(
          inferenceBoundary
            ? "Change the logging level to debug."
            : "config set logging.level debug",
          { approvalSignals: [controller.signal], fullPermission: true },
          observation,
        )
        .then((result) => {
          settled = true;
          return result;
        });
      try {
        await fixture.requested.promise;
        const record = expectDefined(
          (await fixture.manager.listPendingRecords())[0],
          "pending approval",
        );
        await runSystemAgentGatewayTask(async () => undefined);
        expect.soft(settled).toBe(false);
        expect(fixture.runConfigSet).not.toHaveBeenCalled();
        if (outcome === "gateway-close") {
          const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
          observation.beginClose();
          await rejected;
          await observation.drain();
          expect(await fixture.readApproval(record.id)).toMatchObject({
            outcome: "found",
            record: { status: "pending" },
          });
          expect(fixture.engine.getPendingOperatorProposal()).not.toBeNull();
          expect(fixture.runConfigSet).not.toHaveBeenCalled();
          return;
        }
        if (outcome === "allow") {
          sameOwner = fixture.callChat("Has it finished?");
          await runSystemAgentGatewayTask(async () => undefined);
          expect(await fixture.manager.listPendingRecords()).toHaveLength(1);
          transcriptStoreMocks.appendTurn.mockImplementation(historyStartedGate.wait);
        }
        if (outcome === "expired") {
          await vi.advanceTimersByTimeAsync(SYSTEM_AGENT_APPROVAL_TIMEOUT_MS);
        } else if (outcome === "run-cancelled") {
          releaseAgentRunDelegatedAuthority(fixture.authority);
          await cancelAgentRuntimeBoundApprovals({
            authority: fixture.authority,
            manager: fixture.manager,
            publish: vi.fn(),
          });
        } else if (outcome === "tool-cancelled") {
          controller.abort();
        } else {
          expect(
            await fixture.manager.resolve(
              record.id,
              outcome === "deny" ? "deny" : "allow-once",
              "operator-ui",
            ),
          ).toBe(true);
          if (outcome === "afterDecision-failed") {
            await applyStarted.promise;
            releaseApply.resolve();
          }
        }
        if (outcome === "allow") {
          await historyStartedGate.waitForEntry(
            pending,
            "approval completed before history persistence",
          );
          expect(settled).toBe(false);
          historyStartedGate.release();
        }
        const result = await pending;
        if (sameOwner) {
          expect(isDeepStrictEqual((await sameOwner).payload, result.payload)).toBe(true);
        }
        expectReplyParts(result.payload, expected, ...guidance);
        expect(
          isRecord(result.payload) &&
            !("needsApproval" in result.payload) &&
            !("proposalId" in result.payload),
        ).toBe(true);
        await vi.waitFor(() => expect(fixture.engine.getPendingOperatorProposal()).toBeNull());
        if (saved || outcome === "deny") {
          expect(await fixture.manager.resolve(record.id, "allow-once", "duplicate")).toBe(false);
          expect(fixture.notifications.length).toBe(1);
          const expectedNotice = saved
            ? `✅ OpenClaw configuration change approved and saved. See Setup for activation details.\nID: ${record.id}`
            : "❌ OpenClaw change denied. No change was made.";
          expect(fixture.notifications[0] === expectedNotice).toBe(true);
          expect(fixture.publishResolved.mock.calls.length).toBe(1);
          const event = expectDefined(fixture.publishResolved.mock.calls[0]?.[1], "approval event");
          const view = buildResolvedApprovalView(
            {
              approvalKind: "system-agent",
              id: record.id,
              request: record.request,
              createdAtMs: record.createdAtMs,
              expiresAtMs: record.expiresAtMs,
            },
            event,
          );
          expect(formatChannelApprovalResolvedLabel(view)).toBe(saved ? "Saved" : "Denied");
          expect(event.applicationStatus).toBe(saved ? "applied" : "not-applied");
          expect(event.configSaved).toBe(saved ? true : undefined);
          expect(
            fixture.broadcast.mock.calls.some(
              ([name, payload]) => name === "openclaw.approval.resolved" && payload === event,
            ),
          ).toBe(true);
        }
        expect(fixture.runConfigSet.mock.calls.length).toBe(writes);
        if (outcome === "allow" || outcome === "afterDecision-failed") {
          expect(
            transcriptStoreMocks.appendTurn.mock.calls.filter(([turn]) =>
              turn.text.includes(
                outcome === "allow" ? "[openclaw] done: config.set" : "failed to complete",
              ),
            ).length,
          ).toBe(1);
        }
      } finally {
        historyStartedGate.release();
        releaseApply.resolve();
        controller.abort();
        for (const record of await fixture.manager.listPendingRecords()) {
          await fixture.manager.expire(record.id);
        }
        await Promise.allSettled([pending]);
        await sameOwner;
        await fixture.manager.drain();
        await observation.drain();
        await fixture.engine.dispose();
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ...(["typed", "model tool"] as const).flatMap((source) =>
      (["closed", "live", "live-restricted"] as const).map((previousRun) => ({
        source,
        previousRun,
      })),
    ),
    { source: "typed" as const, previousRun: "storage-failure" as const },
    { source: "typed" as const, previousRun: "registration-failure" as const },
  ])(
    "applies Full Access via $source without inheriting a $previousRun proposal",
    async ({ source, previousRun }) => {
      const fixture = await createDelegatedChatFixture(
        createTestGatewayScheduler(),
        source,
        previousRun,
      );

      const call = await fixture.callChat(
        source === "typed" ? "config set logging.level debug" : "Change the logging level.",
        { assertAutoApproveChangesCurrent: () => {} },
      );

      expect(call.error).toBeUndefined();
      expect(call).toMatchObject({
        ok: true,
        payload: { reply: expect.stringContaining("[openclaw] done: config.set") },
      });
      expect(fixture.runConfigSet).toHaveBeenCalledOnce();
      expect(call.payload).not.toHaveProperty("needsApproval");
      expect(call.payload).not.toHaveProperty("proposalId");
      expect(await fixture.manager.listPendingRecords()).toEqual([]);
      expect(fixture.broadcast).not.toHaveBeenCalled();
      expect(fixture.engine.getPendingOperatorProposal()).toBeNull();
      expect(readLastSystemAgentAuditEntry()).toMatchObject({
        operation: "config.set",
        summary: "Set config logging.level",
      });
      expect(transcriptStoreMocks.appendTurn).toHaveBeenCalledWith(
        expect.objectContaining({
          role: "assistant",
          text: expect.stringContaining("[openclaw] done: config.set"),
        }),
      );

      const proposalCall = fixture.callChat("config set logging.level info");
      if (previousRun === "registration-failure") {
        await expect(proposalCall).rejects.toThrow(
          "SQLite worker database path must identify a regular file",
        );
        expect.soft(fixture.delegatedSession.pendingApproval).toBeUndefined();
        expect(await fixture.manager.listPendingRecords()).toEqual([]);
        expect.soft(fixture.engine.getPendingOperatorProposal()).toBeNull();
      } else {
        await fixture.requested.promise;
        expect(await fixture.manager.listPendingRecords()).toHaveLength(1);
      }
      expect(fixture.runConfigSet).toHaveBeenCalledOnce();
      const pending = (await fixture.manager.listPendingRecords())[0];
      if (previousRun === "closed") {
        releaseAgentRunDelegatedAuthority(fixture.authority);
        const pendingId = expectDefined(pending, "restricted proposal").id;
        await cancelAgentRuntimeBoundApprovals({
          authority: fixture.authority,
          manager: fixture.manager,
          publish: vi.fn(),
        });
        expect((await fixture.manager.getSnapshot(pendingId))?.status).toBe("cancelled");
      }

      const replacementRun = createOperationalRunInstanceRef("delegated-replacement-run");
      const replacementAuthority = claimAgentRunDelegatedAuthority(replacementRun);
      const previousAuthorityActive = previousRun !== "closed";
      expect(validateAgentRunDelegatedAuthority(fixture.authority)).toBe(previousAuthorityActive);
      expect(validateAgentRunDelegatedAuthority(replacementAuthority)).toBe(true);
      const readOnly = () =>
        fixture.callChat("config get logging.level", {
          operationalRunInstance: replacementRun,
          assertAutoApproveChangesCurrent: previousRun !== "live-restricted" ? () => {} : undefined,
        });
      if (previousRun === "storage-failure") {
        const forceDeny = fixture.manager.forceDenyDetailed.bind(fixture.manager);
        const storageFailure = vi
          .spyOn(fixture.manager, "forceDenyDetailed")
          .mockImplementation(async (...args) => {
            await forceDeny(...args);
            throw new Error("approval storage unavailable");
          });
        await expect(readOnly()).rejects.toThrow("approval storage unavailable");
        expect(fixture.engine.getPendingOperatorProposal()).toBeNull();
        storageFailure.mockRestore();
      }
      const readOnlyReply = await readOnly();
      expect(readOnlyReply.error).toBeUndefined();
      expect.soft(fixture.runConfigSet).toHaveBeenCalledOnce();
      expectReplyParts(readOnlyReply.payload, "logging.level: not set");
      expect(fixture.engine.getPendingOperatorProposal()).toBeNull();
      expect(await fixture.manager.listPendingRecords()).toEqual([]);
      if (pending) {
        expect(await fixture.manager.resolve(pending.id, "allow-once", "late-operator")).toBe(
          false,
        );
        expectReplyParts((await proposalCall).payload, "cancelled");
      }
      expect(validateAgentRunDelegatedAuthority(fixture.authority)).toBe(previousAuthorityActive);
    },
  );
});
