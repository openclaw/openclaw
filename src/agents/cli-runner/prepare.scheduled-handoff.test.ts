// A scheduled run hands a turn to a busy Claude CLI session. The turn is admitted while the
// occurrence is live and starts after it ended, so CLI preparation runs under the sender's
// retired request scope. The admitted run owns the authority, not that scope.
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as channelPlugins from "../../channels/plugins/index.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { invalidateGatewayDeviceRevocation } from "../../gateway/device-revocation.js";
import {
  resolveMcpLoopbackPolicyTools,
  resolveMcpLoopbackScopedTools,
} from "../../gateway/mcp-http.runtime.js";
import { captureGatewayOperatorContinuation } from "../../gateway/operator-run-recovery.js";
import {
  pairedOperator,
  recoveryFixture,
} from "../../gateway/operator-run-recovery.test-support.js";
import { createSyntheticPluginRuntimeClient } from "../../gateway/server-plugin-runtime-client.js";
import {
  resolveEventSessionKeyForPolicy,
  resolveEventSessionRoutingPolicy,
} from "../../infra/event-session-routing.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import {
  createClaudeMcpCliBackend,
  testing as cliBackendsTesting,
} from "../cli-backends.test-support.js";
import {
  createCliRunnerPrepareFixture,
  createTestMcpLoopbackClientGrant,
} from "../cli-runner.test-helpers.js";
import {
  createJsonlStdinBackendConfig,
  mockCliMcpPreparation,
  setRawCliBackendForPrepareTest,
} from "./prepare-mcp.test-support.js";
import { prepareCliRunContext } from "./prepare.js";
import {
  resetCliRunnerPrepareTestDeps,
  setCliRunnerPrepareTestDeps,
} from "./prepare.test-support.js";

describe("CLI preparation for a turn handed off by a scheduled run", () => {
  beforeEach(() => {
    cliBackendsTesting.setDepsForTest({
      resolvePluginSetupCliBackend: () => undefined,
      resolveRuntimeCliBackends: () => [createClaudeMcpCliBackend()],
    });
    setCliRunnerPrepareTestDeps({
      isWorkspaceBootstrapPending: async () => false,
      makeBootstrapWarn: () => () => undefined,
      resolveBootstrapContextForRun: async () => ({ bootstrapFiles: [], contextFiles: [] }),
      getActiveMcpLoopbackRuntime: () => ({
        port: 31783,
        ownerToken: "loopback-owner-token",
        nonOwnerToken: "loopback-non-owner-token",
      }),
      mintMcpLoopbackClientGrant: createTestMcpLoopbackClientGrant,
      bindMcpLoopbackClientGrantAdmission: () => true,
      revokeMcpLoopbackClientGrant: () => true,
      revokeMintedMcpLoopbackClientGrant: () => true,
      resolveMcpLoopbackPolicyTools,
      resolveMcpLoopbackScopedTools,
      resolveOpenClawReferencePaths: async () => ({ docsPath: null, sourcePath: null }),
      prepareClaudeCliSkillsPlugin: async () => ({ args: [], cleanup: async () => {} }),
      getCliLiveSessionGeneration: () => undefined,
      loadManifestModelCatalog: () => [],
    });
  });

  afterEach(() => {
    clearRuntimeConfigSnapshot();
    resetCliRunnerPrepareTestDeps();
    cliBackendsTesting.resetDepsForTest();
  });

  it.each<{ revocation: string; rejection?: RegExp }>([
    { revocation: "none" },
    { revocation: "sender device removed", rejection: /operator authority changed/i },
    { revocation: "sender role changed", rejection: /operator authority changed/i },
    { revocation: "explicit stop", rejection: /agent run aborted/i },
  ])(
    "prepares the queued CLI turn after the occurrence ended ($revocation)",
    ({ revocation, rejection }) =>
      withOpenClawTestState({ scenario: "minimal" }, async ({ stateDir }) => {
        const profile = ensureProfileForEmail("scheduled-sender@example.test");
        const occurrence = await recoveryFixture(stateDir, profile.id, {
          device: pairedOperator(),
          scopes: ["operator.write"],
        });
        const sender = expectDefined(await occurrence.restore(), "scheduled sender authority");
        const fixture = createCliRunnerPrepareFixture(
          (params) => {
            setRuntimeConfigSnapshot(params.config ?? {});
            return prepareCliRunContext({ skillsSnapshot: { prompt: "", skills: [] }, ...params });
          },
          { make: () => stateDir },
        );
        // sessions_send admits the receiver with the sending run's in-process client.
        const senderClient = createSyntheticPluginRuntimeClient({
          authenticatedUserProfile: occurrence.client.authenticatedUserProfile,
          operatorRoleActor: { kind: "operator", profileId: sender.authority.profileId },
          operatorRunAuthority: sender.authority,
          agentToolCaller: { agentId: "main", sessionKey: "agent:main:cron-sender" },
          scopes: ["operator.write"],
        });
        const accepted = expectDefined(
          await captureGatewayOperatorContinuation({
            client: senderClient,
            context: occurrence.context,
          }),
          "receiver continuation",
        );
        const admission = prepareSystemAgentRunAdmission(
          {},
          "queued-cli-turn",
          "main",
          "test",
          undefined,
          accepted.authority,
        );
        try {
          occurrence.retire();
          expect(sender.authority.assertCurrent).toThrow();
          if (revocation === "sender device removed") {
            invalidateGatewayDeviceRevocation(occurrence.context, "recovery-device", "operator");
          } else if (revocation === "sender role changed") {
            setUserProfileRole(profile.id, "new-role");
          }
          const prepare = withPluginRuntimeGatewayRequestScope(
            {
              context: occurrence.context,
              client: senderClient,
              isWebchatConnect: () => false,
            },
            () =>
              fixture.prepare({
                runId: "queued-cli-turn",
                provider: "claude-cli",
                model: "opus",
                preparedRunAdmission: admission,
                ...(revocation === "explicit stop"
                  ? { abortSignal: AbortSignal.abort(new Error("agent run aborted")) }
                  : {}),
                config: {},
              }),
          );
          if (rejection) {
            // The retained continuation and the run's own Stop still end the turn.
            await expect(prepare).rejects.toThrow(rejection);
            return;
          }
          const context = await prepare;
          try {
            expect(context.params.admittedRunContext).toBeDefined();
          } finally {
            await context.preparedBackend.cleanup?.();
          }
        } finally {
          admission.close();
          accepted.release();
          sender.release();
          await fixture.settle();
        }
      }),
  );
});

describe("CLI preparation for a scheduled account", () => {
  let fixture: ReturnType<typeof createCliRunnerPrepareFixture>;

  beforeEach(() => {
    mockCliMcpPreparation({ getActiveMcpLoopbackRuntime: () => undefined });
    fixture = createCliRunnerPrepareFixture((params) => {
      setRuntimeConfigSnapshot(params.config ?? {});
      return prepareCliRunContext({ skillsSnapshot: { prompt: "", skills: [] }, ...params });
    });
  });

  afterEach(async () => {
    await fixture.cleanup();
    clearRuntimeConfigSnapshot();
    setActivePluginRegistry(createTestRegistry());
    resetCliRunnerPrepareTestDeps();
    cliBackendsTesting.resetDepsForTest();
  });

  it.each([
    { name: "the delivery channel", configured: true, messageProvider: undefined },
    {
      name: "cross-channel delivery",
      configured: false,
      messageProvider: undefined,
      messageChannel: "discord",
      sessionKey: "agent:main:telegram:direct:123",
    },
    {
      name: "a removed account",
      configured: false,
      messageProvider: undefined,
      expectedProcessStatus: "account not listed",
    },
    {
      name: "an explicit provider",
      configured: true,
      messageProvider: "slack",
      expectedProcessStatus: "plugin not loaded",
    },
  ])(
    "resolves scheduled CLI accounts with $name",
    async ({
      configured,
      messageProvider,
      expectedProcessStatus,
      messageChannel = "telegram",
      sessionKey = "agent:main:cron:scheduled-account",
    }) => {
      const config: OpenClawConfig = {
        session: { dmScope: "main" },
        channels: {
          discord: { accounts: { scheduled: {} } },
          telegram: {
            allowFrom: ["123"],
            accounts: { default: {}, ...(configured ? { scheduled: {} } : {}) },
          },
        },
      };
      const roster = {
        telegram: vi.fn((cfg: OpenClawConfig) =>
          Object.keys(cfg.channels?.telegram?.accounts ?? {}),
        ),
        discord: vi.fn((cfg: OpenClawConfig) => Object.keys(cfg.channels?.discord?.accounts ?? {})),
      };
      setActivePluginRegistry(
        createTestRegistry(
          (["telegram", "discord"] as const).map((id) => ({
            pluginId: id,
            plugin: createChannelTestPluginBase({
              id,
              config: {
                listAccountIds: roster[id],
              },
            }),
            source: "test",
          })),
          { config },
        ),
      );
      setRawCliBackendForPrepareTest({
        id: "selectable-cli",
        pluginId: "selectable-plugin",
        bundleMcp: false,
        nativeToolMode: "selectable",
        toolAvailabilityEnforcement: "execution-args",
        resolveExecutionArgs: ({ baseArgs }) => [...baseArgs],
        config: createJsonlStdinBackendConfig("selectable-cli"),
      });
      const projectTools = vi.fn((_scope: Parameters<typeof resolveMcpLoopbackPolicyTools>[0]) => ({
        agentId: "main",
        tools: [{ name: "read" }],
      }));
      setCliRunnerPrepareTestDeps({ resolveMcpLoopbackPolicyTools: projectTools });
      const scheduledToolPolicy = {
        version: 1,
        mode: "account",
        ownerSessionKey: "agent:main:maintenance",
        ownerAccountId: "scheduled",
        ownerOrigin: { kind: "local" },
      } as const;
      const prepare = () =>
        fixture.prepare({
          config,
          provider: "selectable-cli",
          sessionKey,
          messageChannel,
          messageProvider,
          toolsAllow: ["read"],
          scheduledToolPolicy,
        });
      if (expectedProcessStatus !== undefined) {
        // Stable reports one denial message for both cases. Observe the real lookup
        // to distinguish an unloaded explicit provider from a missing roster entry.
        const lookup = vi.spyOn(channelPlugins, "getLoadedChannelPlugin");
        try {
          await expect(prepare()).rejects.toThrow(
            'Scheduled account "scheduled" is unavailable. Re-add it to the channel configuration, or recreate this automation from the intended account.',
          );
          expect(lookup).toHaveBeenCalledWith(messageProvider ?? messageChannel);
          if (expectedProcessStatus === "account not listed") {
            expect(roster.telegram).toHaveReturnedWith(["default"]);
          } else {
            expect(roster.telegram).not.toHaveBeenCalled();
          }
          expect(roster.discord).not.toHaveBeenCalled();
          expect(projectTools).not.toHaveBeenCalled();
        } finally {
          lookup.mockRestore();
        }
        return;
      }
      const context = await prepare();
      expect(context.params.cliToolAvailability).toEqual({ native: [], openClaw: ["read"] });
      expect(projectTools).toHaveBeenCalledWith(
        expect.objectContaining({ context: expect.objectContaining({ toolsAllow: ["read"] }) }),
      );
      expect(context.params.scheduledToolPolicy).toEqual(scheduledToolPolicy);
      expect(context.params.senderId).toBeUndefined();
      if (messageChannel === "discord") {
        expect(
          resolveEventSessionKeyForPolicy(
            sessionKey,
            resolveEventSessionRoutingPolicy({
              cfg: context.params.config,
              sessionKey,
              channel: context.params.messageProvider,
              accountId: context.params.agentAccountId,
            }),
          ),
        ).toBe("agent:main:main");
      }
      await context.preparedBackend.cleanup?.();
    },
  );
});
