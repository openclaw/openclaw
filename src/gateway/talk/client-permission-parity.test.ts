import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, assert, beforeAll, describe, expect, it, vi } from "vitest";
import { readRunExecutionGrant } from "../../agents/admitted-run-context.js";
import { createExecTool } from "../../agents/bash-tools.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { createAgentHarnessHostCapabilities } from "../../agents/harness/host-capability.js";
import { projectEffectiveExecPolicy } from "../../agents/session-permission-exec-mode.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { usePreparedGatewayShellPath } from "../../infra/gateway-shell-path.test-support.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { createPluginRuntime } from "../../plugins/runtime/index.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import {
  createOrResumeClientVoiceSession,
  flushClientVoiceSessionWrites,
} from "../../talk/client-voice-session.js";
import { clientVoiceSessionTesting } from "../../talk/client-voice-session.test-support.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import {
  captureGatewayDeviceRevocation,
  invalidateGatewayDeviceRevocation,
} from "../device-revocation.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { sharingPolicyClient } from "../session-sharing.test-utils.js";
import {
  createTalkClientAgentConsultRunner,
  prepareTalkClientControlAuthority,
} from "./client-agent-consult.js";
import { retainTalkClientRunAuthority } from "./client-run-authority.js";
import { resolveTalkAgentConsultAuthority } from "./client-tool-authority.js";
import { prepareTalkSessionTarget } from "./session-target.js";
import type { PreparedTalkSessionTarget } from "./session-target.types.js";

usePreparedGatewayShellPath();

const model = vi.hoisted(() => ({ run: vi.fn() }));
// mock-isolation: replace inference while exercising real source guards and native effects.
vi.mock("../../agents/embedded-agent.js", () => ({ runEmbeddedAgent: model.run }));

describe("authenticated Talk permission parity", () => {
  let state: OpenClawTestState;
  let config: OpenClawConfig;
  const sessionKey = "agent:main:permission-parity";
  let sessionTarget: PreparedTalkSessionTarget;
  let voiceSessionId: string;
  const client = sharingPolicyClient({ deviceId: "parity-caller", scopes: ["operator.admin"] });

  function createRunner(
    overrides: Partial<Parameters<typeof createTalkClientAgentConsultRunner>[0]>,
  ) {
    return createTalkClientAgentConsultRunner({
      config,
      sessionTarget,
      context: {
        logGateway: createSubsystemLogger("test/talk-permission-parity"),
      },
      authority: resolveTalkAgentConsultAuthority(client),
      getVoiceSessionId: () => voiceSessionId,
      initialItems: [],
      ...overrides,
    });
  }

  async function retainSource(isCurrent = () => true) {
    const context = createDirectChatContext({ getRuntimeConfig: () => config });
    const source = captureGatewayDeviceRevocation(
      context,
      { deviceId: "parity-caller", role: "operator" },
      isCurrent,
      new AbortController().signal,
      { isCurrent: () => true, subscribe: () => () => {}, dependencies: { client, context } },
    );
    const retained = await retainTalkClientRunAuthority({
      client,
      context,
      hasCurrentClientAuthority: source.isCurrent,
    });
    return { context, source, retained };
  }

  function writeSession(fields: Omit<SessionEntry, "sessionId" | "updatedAt"> = {}) {
    return replaceSessionEntry(
      { agentId: "main", sessionKey, storePath: sessionTarget.storePath },
      {
        sessionId: "parity-session",
        updatedAt: Date.now(),
        permissionMode: "full",
        execHost: "gateway",
        ...fields,
      },
    );
  }

  function execTool(runId: string) {
    return createExecTool({
      ...projectEffectiveExecPolicy({
        base: config.tools!.exec!,
        permissionPolicy: { mode: "full" },
      }),
      config,
      cwd: state.workspaceDir,
      agentId: "main",
      sessionKey,
      runId,
      allowBackground: false,
    });
  }

  beforeAll(async () => {
    state = await createOpenClawTestState({ label: "voice-permission-parity", applyEnv: true });
    config = {
      agents: {
        defaults: { model: "anthropic/claude-opus-4-6" },
        entries: { main: { workspace: state.workspaceDir } },
      },
      plugins: { enabled: false },
      tools: { exec: { host: "gateway", mode: "full" } },
    };
    await state.writeConfig(config);
    const profile = ensureProfileForEmail("talk-parity@example.test");
    client.authenticatedUserProfile = {
      profileId: profile.id,
      displayName: null,
      hasAvatar: false,
      updatedAt: 1,
    };
    sessionTarget = await prepareTalkSessionTarget(config, sessionKey);
    await writeSession();
    voiceSessionId = await createOrResumeClientVoiceSession({
      agentId: "main",
      sessionKey,
      origin: "client",
      transcriptCapable: true,
    });
    await flushClientVoiceSessionWrites({ agentId: "main", voiceSessionId });
  });
  afterAll(async () => {
    await flushClientVoiceSessionWrites({ agentId: "main", voiceSessionId });
    clientVoiceSessionTesting.reset();
    vi.restoreAllMocks();
    await state.cleanup();
  });

  it("uses configured ownership without admin and the session-pinned node/cwd", async () => {
    const ownerClient = sharingPolicyClient({
      user: "configured-owner",
      deviceId: "owner-reviewer",
      scopes: ["operator.read", "operator.write"],
    });
    const cfg: OpenClawConfig = { ...config, commands: { ownerAllowFrom: ["configured-owner"] } };
    const cwd = path.join(state.workspaceDir, "task-worktree");
    await fs.mkdir(cwd, { recursive: true });
    await writeSession({
      permissionMode: "guarded",
      spawnedCwd: cwd,
      sessionRoot: cwd,
      execHost: "node",
      execNode: "session-node",
      execCwd: "/node/task",
      delivery: normalizeSessionDeliveryState({
        context: { channel: "discord", to: "old-target", accountId: "old-account" },
      }),
    });
    model.run.mockImplementationOnce(async (params: RunEmbeddedAgentParams) => {
      expect(params).toMatchObject({
        senderIsOwner: true,
        approvalReviewerDeviceId: "owner-reviewer",
        messageProvider: "webchat",
        workspaceDir: cwd,
        cwd,
        execSession: expect.objectContaining({
          execHost: "node",
          execNode: "session-node",
          execCwd: "/node/task",
        }),
      });
      expect(readRunExecutionGrant(params)).toEqual({
        permissionMode: "guarded",
        sessionRoot: cwd,
      });
      return { payloads: [{ text: "Prepared." }], meta: {} };
    });
    const runner = createRunner({
      config: cfg,
      authority: resolveTalkAgentConsultAuthority(ownerClient),
    });
    expect(
      await runner.runArgs({
        question: "Do the requested work",
        senderIsOwner: false,
        execHost: "gateway",
        confirmationId: "model-only-yes",
      }),
    ).toEqual({ text: "Prepared." });
  });

  it("lets the consult drive the Control UI tab that holds the Talk session", async () => {
    await writeSession();
    const tab = {
      ...sharingPolicyClient({ user: "talk-tab-owner", scopes: ["operator.write"] }),
      connId: "talk-tab",
    };
    model.run.mockImplementationOnce(async (params: RunEmbeddedAgentParams) => {
      expect(params.gatewayUiCommandTarget).toEqual({
        connId: "talk-tab",
        profileId: "talk-tab-owner",
      });
      return { payloads: [{ text: "Focused." }], meta: {} };
    });
    const runner = createRunner({ authority: resolveTalkAgentConsultAuthority(tab) });
    expect(await runner.runArgs({ question: "Focus the other session" })).toEqual({
      text: "Focused.",
    });
  });

  it("finishes an admitted native effect after device revocation but refuses the next consult", async () => {
    await writeSession();
    const { context, source, retained } = await retainSource();
    const marker = path.join(state.workspaceDir, "revoked-effect");
    model.run.mockImplementationOnce(async (params: RunEmbeddedAgentParams) => {
      assert(params.preparedRunAdmission, "Missing Talk admission");
      expect(params.preparedRunAdmission.readOperatorAuthority?.()).toBeDefined();
      const admittedRunContext = await params.preparedRunAdmission.admit(
        "plugin-harness",
        "parity-native-host",
      );
      const host = createAgentHarnessHostCapabilities({
        pluginId: "parity-native-host",
        attempt: {
          runId: params.runId,
          agentId: "main",
          sessionId: params.sessionId,
          sessionKey,
          workspaceDir: state.workspaceDir,
          admittedRunContext,
        },
      });
      const [tool] = host.capabilities.bindToolSurface([execTool(params.runId)]);
      assert(tool, "Missing admitted tool");
      try {
        invalidateGatewayDeviceRevocation(context, "parity-caller", "operator");
        const result = await tool.execute("admitted-call", {
          command: "printf effect > revoked-effect",
          workdir: state.workspaceDir,
        });
        expect(result.details).toMatchObject({ status: "completed", exitCode: 0 });
        expect(await fs.readFile(marker, "utf8")).toBe("effect");
      } finally {
        host.close();
      }
      return { payloads: [{ text: "Completed." }], meta: {} };
    });
    try {
      const runner = createRunner({ context, runAuthority: retained });
      expect(await runner.runArgs({ question: "Carry out the action" })).toEqual({
        text: "Completed.",
      });
      await expect(runner.runArgs({ question: "Start another action" })).rejects.toThrow(
        /ended or changed|closed/,
      );
    } finally {
      retained.release();
      source.release();
    }
  });
  it("retains but does not accept a pending voice-creation request", async () => {
    let pendingCurrent = true;
    const { source, retained } = await retainSource(() => pendingCurrent);
    try {
      pendingCurrent = false;
      expect(source.isCurrent()).toBe(false);
      expect(() => retained.accept()).toThrow("no longer current for admission");
      pendingCurrent = true;
      retained.accept();
      pendingCurrent = false;
      expect(source.isCurrent()).toBe(true);
    } finally {
      retained.release();
      source.release();
    }
  });
  it("does not manufacture reply authority when the authenticated caller is missing", async () => {
    await expect(
      prepareTalkClientControlAuthority({
        config,
        sessionTarget,
        source: "reply",
        authority: { senderIsOwner: false },
        agentRuntime: createPluginRuntime().agent,
      }),
    ).rejects.toThrow("Talk chat caller authority is unavailable");
  });
});
