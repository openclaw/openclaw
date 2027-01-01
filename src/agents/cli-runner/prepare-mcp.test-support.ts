import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import * as grants from "../../gateway/mcp-grant-store.js";
import type { resolveMcpLoopbackScopedTools } from "../../gateway/mcp-http.runtime.js";
import type {
  CliBackendExecuteV2,
  CliBackendLiveSessionHandle,
  CliBackendPlugin,
} from "../../plugins/cli-backend.types.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import {
  AUDIENCE_CHILD_KEY,
  withChildAudience,
} from "../../plugins/memory-provider-runtime.audience.test-support.js";
import type { MemoryAudience } from "../../plugins/memory-provider-types.js";
import { captureEnv, setTestEnvValue } from "../../test-utils/env.js";
import {
  getAdmittedRunDelegatedAuthority,
  prepareSystemAgentRunAdmission,
} from "../admitted-run-context.js";
import { testing as cliBackendsTesting } from "../cli-backends.test-support.js";
import {
  type createCliRunnerPrepareFixture,
  createTestMcpLoopbackClientGrant,
  createTestMcpLoopbackServer,
  createTestMcpLoopbackServerConfig,
} from "../cli-runner.test-helpers.js";
import { FailoverError } from "../failover-error.js";
import { prepareCliBundleMcpCaptureAttempt } from "./bundle-mcp.js";
import {
  acceptsCliLiveSession,
  createCliLiveSessionCapability,
  prepareCliLiveSessionStart,
} from "./cli-live-session-registry.js";
import { runCliRecovery } from "./cli-run-recovery.js";
import {
  resetCliRunnerPrepareTestDeps,
  setCliRunnerPrepareTestDeps,
} from "./prepare.test-support.js";
import type { PreparedCliRunContext, RunCliAgentParams } from "./types.js";

type McpProjectionParams = Parameters<typeof resolveMcpLoopbackScopedTools>[0];
type McpRunOverrides = Pick<RunCliAgentParams, "config" | "execOverrides" | "toolsAllow">;
const nodeConfig = (): OpenClawConfig => ({ tools: { exec: { host: "node" } } });

const runtimeOwnerToken = "loopback-owner-token";
const token = "loopback-token";
const processToken = "stable-loopback-token";
const loopbackRuntime = () => ({
  port: 31783,
  ownerToken: runtimeOwnerToken,
});

export function createCliMcpTool(name: string, label: string, description: string) {
  return {
    name,
    label,
    description,
    parameters: { type: "object", properties: {} },
    execute: vi.fn(),
  };
}

export function mockCliMcpPreparation(overrides: Record<string, unknown> = {}) {
  const mint = vi.fn(createTestMcpLoopbackClientGrant);
  const revoke = vi.fn(() => true);
  const revokeMinted = vi.fn(() => true);
  setCliRunnerPrepareTestDeps({
    isWorkspaceBootstrapPending: async () => false,
    makeBootstrapWarn: () => () => undefined,
    resolveBootstrapContextForRun: async () => ({ bootstrapFiles: [], contextFiles: [] }),
    getActiveMcpLoopbackRuntime: loopbackRuntime,
    createMcpLoopbackServerConfig: createTestMcpLoopbackServerConfig,
    mintMcpLoopbackClientGrant: mint,
    bindMcpLoopbackClientGrantAdmission: () => true,
    revokeMcpLoopbackClientGrant: revoke,
    revokeMintedMcpLoopbackClientGrant: revokeMinted,
    resolveOpenClawReferencePaths: async () => ({ docsPath: null, sourcePath: null }),
    prepareClaudeCliSkillsPlugin: async () => ({ args: [], cleanup: async () => {} }),
    getCliLiveSessionGeneration: () => undefined,
    loadManifestModelCatalog: () => [],
    ...overrides,
  });
  return { mint, revoke, revokeMinted };
}

export function registerCliMcpPreparationFailureTests({
  getFixture,
  createConfig,
}: {
  getFixture: () => ReturnType<typeof createCliRunnerPrepareFixture>;
  createConfig: () => OpenClawConfig;
}) {
  it("cleans generated Gemini MCP settings when auth preparation fails", async () => {
    const fixture = getFixture();
    let generatedSystemSettingsPath: string | undefined;
    const getActiveMcpLoopbackRuntime = vi.fn(loopbackRuntime);
    const prepareExecution = vi.fn(async (ctx: unknown) => {
      generatedSystemSettingsPath = (ctx as { env?: Record<string, string> }).env
        ?.GEMINI_CLI_SYSTEM_SETTINGS_PATH;
      throw new Error("Gemini auth profile was selected but no credential material was found");
    });
    const revokeMintedMcpLoopbackClientGrant = vi.fn(() => true);
    setRawCliBackendForPrepareTest({
      id: "google-gemini-cli",
      pluginId: "google",
      bundleMcp: true,
      bundleMcpMode: "gemini-system-settings",
      prepareExecution,
      config: {
        command: "gemini",
        args: ["--prompt", "{prompt}"],
        output: "json",
        input: "arg",
        sessionMode: "existing",
      },
    });
    setCliRunnerPrepareTestDeps({
      getActiveMcpLoopbackRuntime,
      revokeMintedMcpLoopbackClientGrant,
    });

    await expect(
      fixture.prepare({
        sessionKey: "agent:main:main",
        provider: "google-gemini-cli",
        model: "gemini-3.1-pro-preview",
        config: {},
      }),
    ).rejects.toThrow(/no credential material/);

    expect(generatedSystemSettingsPath).toBeTruthy();
    expect(fs.existsSync(generatedSystemSettingsPath ?? "")).toBe(false);
    expect(revokeMintedMcpLoopbackClientGrant).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ token: "loopback-token" }),
    );
  });

  it("cleans prepared MCP and skills plugin dirs when mid-prepare reference lookup fails", async () => {
    const fixture = getFixture();
    const { dir } = fixture.session;
    const tempEnvSnapshot = captureEnv(["TMPDIR", "TMP", "TEMP"]);
    const tempRoot = path.join(dir, "tmp");
    const skillsPluginDir = path.join(dir, "claude-skills-plugin");
    const skillsCleanup = vi.fn(async () => {
      fs.rmSync(skillsPluginDir, { recursive: true, force: true });
    });
    const revokeMintedMcpLoopbackClientGrant = vi.fn(() => true);
    fs.mkdirSync(tempRoot, { recursive: true });
    fs.mkdirSync(skillsPluginDir, { recursive: true });
    setTestEnvValue("TMPDIR", tempRoot);
    setTestEnvValue("TMP", tempRoot);
    setTestEnvValue("TEMP", tempRoot);
    const getActiveMcpLoopbackRuntime = vi.fn(loopbackRuntime);
    setCliRunnerPrepareTestDeps({
      getActiveMcpLoopbackRuntime,
      revokeMintedMcpLoopbackClientGrant,
      prepareClaudeCliSkillsPlugin: vi.fn(async () => ({
        args: ["--plugin-dir", skillsPluginDir],
        cleanup: skillsCleanup,
      })),
      resolveOpenClawReferencePaths: vi.fn(async () => {
        throw new Error("reference path lookup failed");
      }),
    });

    try {
      await expect(
        fixture.prepare({
          sessionKey: "agent:main:main",
          config: createConfig(),
        }),
      ).rejects.toThrow("reference path lookup failed");

      expect(skillsCleanup).toHaveBeenCalledOnce();
      expect(revokeMintedMcpLoopbackClientGrant).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ token: "loopback-token" }),
      );
      expect(fs.existsSync(skillsPluginDir)).toBe(false);
      expect(
        fs.readdirSync(tempRoot).filter((entry) => entry.startsWith("openclaw-cli-mcp-")),
      ).toEqual([]);
    } finally {
      tempEnvSnapshot.restore();
    }
  });
}

export function registerCliMcpPreparationTests({
  getFixture,
  createConfig,
}: {
  getFixture: () => ReturnType<typeof createCliRunnerPrepareFixture>;
  createConfig: () => OpenClawConfig;
}) {
  const setupLiveMcp = (turnOwnerToken: string) => {
    resetCliRunnerPrepareTestDeps();

    setCliRunnerPrepareTestDeps({
      isWorkspaceBootstrapPending: async () => false,
      makeBootstrapWarn: () => () => undefined,
      resolveBootstrapContextForRun: async () => ({ bootstrapFiles: [], contextFiles: [] }),
      getActiveMcpLoopbackRuntime: () => ({
        port: 31783,
        ownerToken: turnOwnerToken,
      }),
      ensureMcpLoopbackServer: createTestMcpLoopbackServer,
      createMcpLoopbackServerConfig: createTestMcpLoopbackServerConfig,
      resolveMcpLoopbackPolicyTools: () => ({ agentId: "main", tools: [] }),
      resolveMcpLoopbackScopedTools: () => ({ agentId: "main", tools: [] }),
      resolveOpenClawReferencePaths: async () => ({ docsPath: null, sourcePath: null }),
      prepareClaudeCliSkillsPlugin: async () => ({ args: [], cleanup: async () => {} }),
      loadManifestModelCatalog: () => [],
    });
    setRawCliBackendForPrepareTest({
      id: "native-cli",
      pluginId: "native-plugin",
      bundleMcp: true,
      bundleMcpMode: "claude-config-file",
      prepareExecution: () => ({ executeV2: vi.fn<CliBackendExecuteV2>() }),
      config: {
        ...createJsonlStdinBackendConfig("native-cli"),
        liveSession: "claude-stdio",
      },
    });
  };

  it.each(["released", "cleanup failed"])(
    "starts same-turn recovery only after the rejected fork retires: %s",
    async (retirement) => {
      const retryRuntime = randomUUID();
      setupLiveMcp(retryRuntime);
      const fixture = getFixture();
      const context = await fixture.prepare({
        agentId: "main",
        sessionKey: fixture.session.sessionTarget.sessionKey,
        provider: "native-cli",
        config: {},
        timeoutMs: 60_000,
        forkCliSessionOnResume: true,
      });
      context.reusableCliSession = { mode: "reuse", sessionId: "missing-checkpoint" };
      context.openClawHistoryPrompt = "original task";
      const requests: { token: string; runtimeOwnerToken: string; captureKey: string }[] = [];
      const minted = vi.spyOn(grants, "mintMcpLoopbackClientGrant");
      try {
        const run = runCliRecovery({
          context,
          executeAttempt: async (sessionId) => {
            const backend = context.preparedBackend;
            const captureKey = randomUUID();
            await prepareCliBundleMcpCaptureAttempt({ preparedBackend: backend, captureKey });
            const argv = backend.backend.args ?? [];
            const file = expectDefined(argv[argv.indexOf("--mcp-config") + 1], "Claude MCP config");
            const { headers } = JSON.parse(fs.readFileSync(file, "utf8")).mcpServers.openclaw;
            const request = {
              token: headers.Authorization.slice(7),
              runtimeOwnerToken: retryRuntime,
              captureKey: headers["x-openclaw-cli-capture-key"],
            };
            requests.push(request);
            const capture = expectDefined(backend.mcpClientGrantCapture, "capture");
            const signal = new AbortController().signal;
            await prepareCliLiveSessionStart(context, signal);
            const live = createCliLiveSessionCapability({
              context,
              argv,
              env: backend.env ?? {},
              captureKey,
              abortSignal: signal,
              beginCapture: (key) => capture.activate(expectDefined(key, "capture key"), () => {}),
              claimResources: () => async () => {
                if (retirement === "cleanup failed") {
                  throw new Error("retired process cleanup failed");
                }
              },
            });
            const handle = {
              generation: randomUUID(),
              fingerprint: live.fingerprint,
              isIdle: () => true,
              close: () => {},
              waitForExit: async () => {},
            };
            live.register(handle);
            try {
              live.activate(handle);
              const grant = grants.resolveMcpLoopbackClientGrant(request);
              expect(grant?.admittedRunContext).toBe(context.params.admittedRunContext);
              expect(grant?.context.sessionKey).toBe(fixture.session.sessionTarget.sessionKey);
              if (sessionId) {
                throw new FailoverError("fork checkpoint rejected", { reason: "session_expired" });
              }
              const retired = expectDefined(requests[0], "retired request");
              expect(request.token).not.toBe(retired.token);
              expect(grants.activateMcpLoopbackClientGrantCapture(retired)).toBe(false);
            } finally {
              live.remove(handle);
            }
          },
          finishAttempt: async () => ({ meta: { durationMs: 0 } }),
          finishDeliveredFailure: async () => undefined,
          onTerminalFailure: async () => {},
        });
        if (retirement === "cleanup failed") {
          await expect(run).rejects.toThrow("retired process cleanup failed");
          expect(minted).not.toHaveBeenCalled();
        } else {
          await run;
          expect(minted).toHaveBeenCalledOnce();
          expect(requests).toHaveLength(2);
        }
      } finally {
        minted.mockRestore();
        await context.preparedBackend.cleanup?.();
        grants.revokeMcpLoopbackClientGrantsForRuntime(retryRuntime);
      }
    },
  );

  it("revokes each minted warm turn while reusing the same process for the next turn", async () => {
    const fixture = getFixture();
    const turnOwnerToken = `minted-turn-runtime-${randomUUID()}`;
    setupLiveMcp(turnOwnerToken);
    const prepared: PreparedCliRunContext[] = [];
    const originalCaptureKey = "original-process-capture";
    const signal = new AbortController().signal;
    const prepareTurn = async (runId: string) => {
      const context = await fixture.prepare({
        agentId: "main",
        sessionKey: fixture.session.sessionTarget.sessionKey,
        provider: "native-cli",
        runId,
        config: {},
      });
      prepared.push(context);
      expect(acceptsCliLiveSession(context)).toBe(true);
      return context;
    };
    const capabilityFor = (
      context: PreparedCliRunContext,
      captureKey: string,
      requiredGeneration?: string,
    ) => {
      const capture = expectDefined(context.preparedBackend.mcpClientGrantCapture, "MCP capture");
      return createCliLiveSessionCapability({
        context,
        argv: ["native-cli", "--print"],
        env: context.preparedBackend.env ?? {},
        captureKey,
        beginCapture: (key) => capture.activate(expectDefined(key, "capture key"), () => {}),
        abortSignal: signal,
        ...(requiredGeneration ? { requiredGeneration } : {}),
      });
    };
    try {
      const first = await prepareTurn("minted-turn-first");
      const firstCapture = expectDefined(
        first.preparedBackend.mcpClientGrantCapture,
        "first capture",
      );
      const bearerToken = firstCapture.transportToken;
      const original = capabilityFor(first, originalCaptureKey);
      const close = vi.fn();
      const handle: CliBackendLiveSessionHandle = {
        generation: "minted-turn-generation",
        fingerprint: original.fingerprint,
        isIdle: () => true,
        close,
        waitForExit: async () => {},
      };
      const processGrant = {
        token: bearerToken,
        runtimeOwnerToken: turnOwnerToken,
        captureKey: originalCaptureKey,
      };
      const finish = async (context: PreparedCliRunContext) => {
        context.preparedBackend.mcpClientGrantCapture?.deactivate(originalCaptureKey);
        await context.preparedBackend.cleanup?.();
      };
      try {
        await prepareCliLiveSessionStart(first, signal);
        original.register(handle);
        original.activate(handle);
        expect(grants.resolveMcpLoopbackClientGrant(processGrant)?.context.runId).toBe(
          "minted-turn-first",
        );
        await finish(first);
        expect(grants.activateMcpLoopbackClientGrantCapture(processGrant)).toBe(false);

        const second = await prepareTurn("minted-turn-second");
        const secondCapability = capabilityFor(second, "unused-second-capture", handle.generation);
        expect(secondCapability.current()).toBe(handle);
        expect(secondCapability.fingerprint).toBe(handle.fingerprint);
        secondCapability.activate(handle);
        const secondGrant = grants.resolveMcpLoopbackClientGrant(processGrant);
        expect(secondGrant?.context.runId).toBe("minted-turn-second");
        expect(secondGrant?.admittedRunContext).toBe(second.params.admittedRunContext);
        expect(secondGrant?.isCurrent()).toBe(true);

        await finish(second);
        expect(grants.activateMcpLoopbackClientGrantCapture(processGrant)).toBe(false);
        expect(secondGrant?.isCurrent()).toBe(false);
        expect(close).not.toHaveBeenCalled();

        const third = await prepareTurn("minted-turn-third");
        const thirdCapability = capabilityFor(third, "unused-third-capture", handle.generation);
        expect(thirdCapability.current()).toBe(handle);
        expect(thirdCapability.fingerprint).toBe(handle.fingerprint);
        thirdCapability.activate(handle);
        const thirdGrant = grants.resolveMcpLoopbackClientGrant(processGrant);
        expect(thirdGrant).toMatchObject({
          captureKey: originalCaptureKey,
          context: { runId: "minted-turn-third" },
          admittedRunContext: third.params.admittedRunContext,
        });
        expect(thirdGrant?.isCurrent()).toBe(true);
        await first.preparedBackend.cleanup?.();
        await second.preparedBackend.cleanup?.();
        expect(thirdGrant?.isCurrent()).toBe(true);
        expect(thirdCapability.current()).toBe(handle);
        expect(close).not.toHaveBeenCalled();
        await finish(third);
        expect(grants.activateMcpLoopbackClientGrantCapture(processGrant)).toBe(false);
      } finally {
        original.remove(handle);
      }
    } finally {
      for (const context of prepared) {
        await context.preparedBackend.cleanup?.();
      }
      grants.revokeMcpLoopbackClientGrantsForRuntime(turnOwnerToken);
    }
  });

  it("preserves already-admitted authority through MCP grant transfer", async () => {
    const messageActionTurnCapability = "test-current-message-authority";
    const activateCapture = vi.fn(() => ({
      captureNativeToolAuthority: () => true,
      prepareWorkspaceBinding: () => {
        throw new Error("No child workspaces in this test.");
      },
    }));
    const deactivateCapture = vi.fn(() => true);
    const transferGrant = vi.fn(() => true);
    let scopedArgs: unknown;
    const { mint, revoke, revokeMinted } = mockCliMcpPreparation({
      activateMcpLoopbackClientGrantCapture: activateCapture,
      deactivateMcpLoopbackClientGrantCapture: deactivateCapture,
      transferMcpLoopbackClientGrant: transferGrant,
      resolveMcpLoopbackScopedTools: (args: unknown) => {
        scopedArgs = args;
        return {
          agentId: "main",
          tools: [createCliMcpTool("message", "Message", "Send a message")],
        };
      },
    });
    setRawCliBackendForPrepareTest({
      id: "native-cli",
      pluginId: "native-plugin",
      bundleMcp: true,
      bundleMcpMode: "codex-config-overrides",
      nativeToolMode: "none",
      config: { command: "native-cli", args: ["--print"], input: "arg", sessionMode: "existing" },
    });
    const sessionKey = "agent:main:telegram:group:chat123";
    const senderId = "canonical-sender";
    const sender = {
      senderName: "Canonical Name",
      senderUsername: "canonical-user",
      senderE164: "+15551234567",
      groupId: "chat123",
      groupChannel: "ops",
      groupSpace: "workspace-a",
    };
    const sessionEntry = { execHost: "node", execNode: "mac-a" } as const;
    const forwarded = {
      runtimePolicySessionKey: "agent:worker:discord:default:direct:canonical-sender",
      modelProvider: "anthropic",
      runId: "run-test-room-event-tools",
      execOverrides: { host: "node", security: "allowlist", ask: "always", node: "mac-b" },
      bashElevated: {
        enabled: true,
        allowed: true,
        defaultLevel: "full",
        fullAccessAvailable: false,
        fullAccessBlockedReason: "runtime",
      },
      trigger: "user",
      clientCaps: ["tool-events", "inline-widgets"],
      pinnedWidgetAuthoring: true,
      currentChannelId: "telegram:-100123:topic:42",
      currentThreadTs: "42",
      currentMessageId: "reply-message-1",
      currentInboundAudio: true,
      sourceReplyDeliveryMode: "message_tool_only",
      taskSuggestionDeliveryMode: "gateway",
      requireExplicitMessageTarget: true,
      approvalReviewerDeviceId: "reviewer-device",
      spawnedBy: "agent:main:telegram:group:parent",
    } satisfies Partial<RunCliAgentParams>;
    const { preparedBackend, params, workspaceDir, mcpDeliveryCapture, systemPrompt } =
      await getFixture().prepare({
        ...forwarded,
        ...sender,
        sessionKey,
        agentId: "worker",
        provider: "native-cli",
        messageActionTurnCapability,
        sessionEntry: sessionEntry as never,
        currentInboundEventKind: "room_event",
        messageChannel: "telegram",
        messageProvider: "discord",
        senderId,
        channelContext: {
          sender: { id: "sender-1", displayName: "not-forwarded" },
          chat: { id: "chat-1", title: "not-forwarded" },
        },
      });

    expect(preparedBackend.env).toMatchObject({
      OPENCLAW_MCP_TOKEN: token,
      OPENCLAW_MCP_CLI_CAPTURE_KEY: "",
    });
    expect(JSON.stringify(preparedBackend.env)).not.toContain(messageActionTurnCapability);
    expect(scopedArgs).toMatchObject({ messageActionTurnCapability });
    const settings = { permissionMode: undefined, toolOverrides: undefined };
    expect(mint).toHaveBeenCalledWith({
      context: {
        ...forwarded,
        ...sender,
        sessionKey,
        requesterOrigin: { ...sender, sessionKey, messageProvider: "discord", senderId },
        runtimePolicyAgentId: "worker",
        localModelLeanPreserveToolNames: ["message"],
        agentId: "main",
        sessionId: "session-test",
        workspaceDir,
        modelId: "test-model",
        messageProvider: "telegram",
        requester: {
          channel: "telegram",
          senderId: "canonical-sender",
          deviceId: "reviewer-device",
        },
        accountId: undefined,
        inboundEventKind: "room_event",
        senderIsOwner: false,
        nodeExecAllowed: true,
        execSession: sessionEntry,
        channelContext: { sender: { id: senderId }, chat: { id: "chat-1" } },
      },
      runtimeOwnerToken,
      admittedRunContext: params.admittedRunContext,
      toolPolicyConfig: {},
      sessionEventSourcePolicy: { toolsAllow: undefined, settings },
      sessionEventSteerEligible: true,
      messageActionTurnCapability,
      bindQuestionAnswerAuthority: expect.any(Function),
      toolAuth: {
        agentDir: expect.any(String),
        store: expect.objectContaining({ version: 1, profiles: {} }),
      },
    });
    const capture = preparedBackend.mcpClientGrantCapture;
    expect(capture?.transportToken).toBe(token);
    capture?.adoptProcessToken(processToken);
    const assertCurrent = () => {};
    capture?.activate("capture-test", assertCurrent);
    capture?.deactivate("capture-test");
    const transfer = { sourceToken: token, targetToken: processToken, runtimeOwnerToken };
    expect(transferGrant.mock.calls).toEqual([[transfer]]);
    const processCapture = { token: processToken, runtimeOwnerToken, captureKey: "capture-test" };
    expect(activateCapture.mock.calls).toEqual([[{ ...processCapture, assertCurrent }]]);
    expect(deactivateCapture.mock.calls).toEqual([[processCapture]]);
    capture?.revokeProcessToken();
    expect(revoke).toHaveBeenCalledExactlyOnceWith(processToken);
    expect(mcpDeliveryCapture).toBe(true);
    expect(systemPrompt).toContain("`send`: `target` + `message`; target required this turn");
    expect(systemPrompt).not.toContain("current source is default target");
    await preparedBackend.cleanup?.();
    expect(revoke).toHaveBeenCalledOnce();
    expect(revokeMinted).toHaveBeenCalledExactlyOnceWith(mint.mock.results[0]?.value);
  });

  it.each<[name: string, managed: boolean, overrides?: McpRunOverrides]>([
    ["local", true],
    ["exact tools", false, { toolsAllow: ["message"] }],
    ["global node", false, { config: nodeConfig() }],
    [
      "agent node",
      false,
      { config: { agents: { entries: { main: { tools: { exec: { host: "node" } } } } } } },
    ],
    ["run node", false, { execOverrides: { host: "node" } }],
    ["gateway over node", true, { config: nodeConfig(), execOverrides: { host: "gateway" } }],
  ])(
    "stamps managed shell into the final MCP grant for %s",
    async (_name, managed, overrides = {}) => {
      const projectTools = (scope: McpProjectionParams) => ({
        agentId: "main",
        tools: ["exec", "process", "message"]
          .filter(
            (name) =>
              !scope.context.toolsAllow ||
              scope.context.toolsAllow.includes("*") ||
              scope.context.toolsAllow.includes(name),
          )
          .map((name) => ({ name })),
      });
      const { mint } = mockCliMcpPreparation({
        resolveMcpLoopbackScopedTools: projectTools,
        resolveMcpLoopbackPolicyTools: projectTools,
      });
      setRawCliBackendForPrepareTest({
        id: "managed-cli",
        pluginId: "managed-plugin",
        bundleMcp: true,
        bundleMcpMode: "claude-config-file",
        nativeToolMode: "selectable",
        hostOwnedTools: ["exec", "process"],
        toolAvailabilityEnforcement: "execution-args",
        resolveExecutionArgs: ({ baseArgs }) => baseArgs,
        config: createJsonlStdinBackendConfig("managed-cli"),
      });
      const context = await getFixture().prepare({
        provider: "managed-cli",
        agentId: "main",
        ...overrides,
        config: { ...createConfig(), ...overrides.config },
      });
      expect(context.hostOwnedTools).toEqual(managed ? ["exec", "process"] : undefined);
      expect(mint.mock.calls[0]?.[0]?.context.toolsAllow).toEqual(
        overrides.toolsAllow ?? ["exec", "process", "message"],
      );
      if (!managed) {
        expect(context.params.cliToolAvailability?.native).toEqual([]);
      }
    },
  );

  it.each<[name: string, eligible: boolean, overrides?: McpRunOverrides]>([
    ["ordinary", true],
    ["wildcard tools", true, { toolsAllow: ["*"] }],
    ["exact tools", false, { toolsAllow: ["message"] }],
  ])(
    "carries host-owned wake steering eligibility into the MCP grant for %s",
    async (_name, eligible, overrides = {}) => {
      const projectTools = () => ({
        agentId: "main",
        tools: [createCliMcpTool("message", "Message", "Send a message")],
      });
      const { mint } = mockCliMcpPreparation({
        resolveMcpLoopbackScopedTools: projectTools,
        resolveMcpLoopbackPolicyTools: projectTools,
      });
      setRawCliBackendForPrepareTest({
        id: "managed-cli",
        pluginId: "managed-plugin",
        bundleMcp: true,
        bundleMcpMode: "claude-config-file",
        nativeToolMode: "selectable",
        hostOwnedTools: ["exec", "process"],
        toolAvailabilityEnforcement: "execution-args",
        resolveExecutionArgs: ({ baseArgs }) => baseArgs,
        config: createJsonlStdinBackendConfig("managed-cli"),
      });
      await getFixture().prepare({
        provider: "managed-cli",
        agentId: "main",
        ...overrides,
        config: { ...createConfig(), ...overrides.config },
      });
      expect(mint).toHaveBeenCalledTimes(1);
      const mintArgs = mint.mock.calls[0]?.[0];
      if (eligible) {
        expect(mintArgs).toHaveProperty("sessionEventSteerEligible", true);
      } else {
        expect(mintArgs).not.toHaveProperty("sessionEventSteerEligible");
      }
    },
  );

  it.each<[name: string, hookToolsAllow: string[] | undefined, narrowed: boolean]>([
    ["no hook allowlist", undefined, false],
    ["a wildcard hook allowlist", ["*"], false],
    ["a narrowing hook allowlist", ["exec"], true],
  ])(
    "carries before_prompt_build narrowing into the MCP grant for chained wakes with %s",
    async (_name, hookToolsAllow, narrowed) => {
      const projectTools = () => ({
        agentId: "main",
        tools: [createCliMcpTool("message", "Message", "Send a message")],
      });
      const { mint } = mockCliMcpPreparation({
        resolveMcpLoopbackScopedTools: projectTools,
        resolveMcpLoopbackPolicyTools: projectTools,
      });
      vi.mocked(getGlobalHookRunner).mockReturnValue({
        hasHooks: (hookName: string) => hookName === "before_prompt_build",
        runBeforePromptBuild: vi.fn(async () =>
          hookToolsAllow ? { toolsAllow: hookToolsAllow } : undefined,
        ),
      } as never);
      setRawCliBackendForPrepareTest({
        id: "managed-cli",
        pluginId: "managed-plugin",
        bundleMcp: true,
        bundleMcpMode: "claude-config-file",
        nativeToolMode: "selectable",
        hostOwnedTools: ["exec", "process"],
        toolAvailabilityEnforcement: "execution-args",
        resolveExecutionArgs: ({ baseArgs }) => baseArgs,
        config: createJsonlStdinBackendConfig("managed-cli"),
      });
      await getFixture().prepare({
        provider: "managed-cli",
        agentId: "main",
        config: createConfig(),
      });
      expect(mint).toHaveBeenCalledTimes(1);
      const mintArgs = mint.mock.calls[0]?.[0];
      if (narrowed) {
        expect(mintArgs).toHaveProperty("sessionEventSteerNarrowed", true);
        expect(mintArgs).not.toHaveProperty("sessionEventSteerEligible");
      } else {
        expect(mintArgs).not.toHaveProperty("sessionEventSteerNarrowed");
      }
    },
  );

  it("hands the admitted turn's memory audience to the CLI grant and releases it at run end", async () => {
    await withChildAudience(true, async ({ audience: memoryAudience }) => {
      const sessionKey = AUDIENCE_CHILD_KEY;
      const release = vi.fn();
      const resolveAudience = vi.fn(async () => ({ memoryAudience, release }));
      const { mint, revokeMinted } = mockCliMcpPreparation({
        resolveCliMcpMemoryAudience: resolveAudience,
      });
      const runBeforePromptBuild = vi.fn(async (_event: unknown, _ctx: unknown) => undefined);
      vi.mocked(getGlobalHookRunner).mockReturnValue({
        hasHooks: (hookName: string) => hookName === "before_prompt_build",
        runBeforePromptBuild,
      } as never);
      const sessionEntry = { sessionId: "session-test", chatType: "direct", updatedAt: 1 } as const;

      const context = await getFixture().prepare({
        sessionKey,
        senderIsOwner: true,
        sessionEntry,
        config: createConfig(),
      });

      expect(resolveAudience).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ sessionEntry, senderIsOwner: true }),
        { agentId: "main", sessionKey },
      );
      expect(mint).toHaveBeenCalledWith(
        expect.objectContaining({
          memoryAudience,
          context: expect.not.objectContaining({ memoryAudience: expect.anything() }),
        }),
      );
      const hookCtx = runBeforePromptBuild.mock.calls[0]?.[1] as {
        memoryAudience?: MemoryAudience;
        assertMemoryAudienceCurrent?: () => void;
      };
      expect(hookCtx.memoryAudience).toBe(memoryAudience);
      expect(() => hookCtx.assertMemoryAudienceCurrent?.()).not.toThrow();
      expect(context.memoryAudience).toBe(memoryAudience);
      expect(release).not.toHaveBeenCalled();
      await context.preparedBackend.cleanup?.();
      expect(revokeMinted).toHaveBeenCalledExactlyOnceWith(mint.mock.results[0]?.value);
      expect(release).toHaveBeenCalledOnce();
      expect(revokeMinted.mock.invocationCallOrder[0]).toBeLessThan(
        release.mock.invocationCallOrder[0] ?? 0,
      );
    });
  });

  it("admits a prepared-only scheduled run before resolving its shared turn audience", async () => {
    await withChildAudience(true, async ({ audience: memoryAudience }) => {
      const sessionKey = AUDIENCE_CHILD_KEY;
      const admission = prepareSystemAgentRunAdmission({}, "run-scheduled", "main", "cron");
      const release = vi.fn();
      const resolveAudience = vi.fn(
        async (run: { admittedRunContext?: { operationalRunInstance: unknown } }) =>
          run.admittedRunContext?.operationalRunInstance === admission.operationalRunInstance
            ? { memoryAudience, release }
            : { release },
      );
      const { mint } = mockCliMcpPreparation({ resolveCliMcpMemoryAudience: resolveAudience });
      const runBeforePromptBuild = vi.fn(async (_event: unknown, _ctx: unknown) => undefined);
      vi.mocked(getGlobalHookRunner).mockReturnValue({
        hasHooks: (hookName: string) => hookName === "before_prompt_build",
        runBeforePromptBuild,
      } as never);
      try {
        const context = await getFixture().prepare({
          runId: "run-scheduled",
          preparedRunAdmission: admission,
          sessionKey,
          sessionEntry: { sessionId: "session-test", updatedAt: 1 },
          config: createConfig(),
        });

        expect(resolveAudience).toHaveBeenCalledOnce();
        const hookCtx = runBeforePromptBuild.mock.calls[0]?.[1] as {
          memoryAudience?: MemoryAudience;
        };
        expect(hookCtx.memoryAudience).toBe(memoryAudience);
        expect(context.memoryAudience).toBe(memoryAudience);
        expect(mint).toHaveBeenCalledWith(expect.objectContaining({ memoryAudience }));
        await context.preparedBackend.cleanup?.();
        expect(release).toHaveBeenCalledOnce();
      } finally {
        admission.close();
      }
    });
  });

  it("releases the turn audience once when CLI preparation fails after resolving it", async () => {
    const release = vi.fn();
    const resolveAudience = vi.fn(async () => ({ release }));
    mockCliMcpPreparation({
      resolveCliMcpMemoryAudience: resolveAudience,
      resolveBootstrapContextForRun: async () => {
        throw new Error("bootstrap unavailable");
      },
    });

    await expect(
      getFixture().prepare({
        sessionKey: "agent:main:telegram:direct:owner",
        senderIsOwner: true,
        sessionEntry: { sessionId: "session-test", chatType: "direct", updatedAt: 1 },
        config: createConfig(),
      }),
    ).rejects.toThrow("bootstrap unavailable");
    expect(resolveAudience).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it("binds one live prepared admission to tool projection and the CLI MCP grant", async () => {
    const bindAdmission = vi.fn(() => true);
    const projectTools = vi.fn((_scope: McpProjectionParams) => ({ agentId: "main", tools: [] }));
    mockCliMcpPreparation({
      resolveMcpLoopbackScopedTools: projectTools,
      bindMcpLoopbackClientGrantAdmission: bindAdmission,
    });
    const admission = prepareSystemAgentRunAdmission(
      {},
      "run-prepared-mcp",
      "main",
      "cli-mcp-projection",
    );
    try {
      const context = await getFixture().prepare({
        runId: "run-prepared-mcp",
        preparedRunAdmission: admission,
        config: createConfig(),
      });

      try {
        const { admittedRunContext } = context.params;
        expect(admittedRunContext.operationalRunInstance).toBe(admission.operationalRunInstance);
        expect(projectTools.mock.calls[0]?.[0].admittedRunContext).toBe(admittedRunContext);
        expect(getAdmittedRunDelegatedAuthority(admittedRunContext)).toBeDefined();
        expect(bindAdmission.mock.calls).toEqual([
          [{ token, runtimeOwnerToken, admittedRunContext, skillEnv: {} }],
        ]);
      } finally {
        await context.preparedBackend.cleanup?.();
      }
    } finally {
      admission.close();
    }
  });
}

export function setRawCliBackendForPrepareTest(backend: CliBackendPlugin & { pluginId: string }) {
  cliBackendsTesting.setDepsForTest({
    resolvePluginSetupCliBackend: () => undefined,
    resolveRuntimeCliBackends: () => [backend],
  });
}

export function createJsonlStdinBackendConfig(command: string): CliBackendPlugin["config"] {
  return { command, args: ["--print"], output: "jsonl", input: "stdin", sessionMode: "existing" };
}
