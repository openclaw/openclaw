import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  getAdmittedRunDelegatedAuthority,
  prepareSystemAgentRunAdmission,
} from "../agents/admitted-run-context.js";
import { isAgentToolExecutionAvailable } from "../agents/agent-tool-availability.js";
import { buildCliMcpGrantContext } from "../agents/cli-runner/mcp-grant-context.js";
import type { RunCliAgentParams } from "../agents/cli-runner/types.js";
import { createAdmittedHostCapabilityTestFixture } from "../agents/harness/host-capability.test-support.js";
import { removeSpillFiles } from "../agents/sessions/tools/private-temp-file.js";
import { resolveSpawnRequesterConversationTarget } from "../agents/spawn-requester-origin.js";
import { createAgentToolsSandboxContext } from "../agents/test-helpers/agent-tools-sandbox-context.js";
import { createHostSandboxFsBridge } from "../agents/test-helpers/host-sandbox-fs-bridge.js";
import {
  getGatewayToolCallerIdentity,
  wrapToolWithGatewayCallerIdentity,
} from "../agents/tools/gateway-caller-context.js";
import * as gatewayTools from "../agents/tools/gateway.js";
import * as inProcessGateway from "../agents/tools/in-process-gateway.js";
import * as spawnTools from "../agents/tools/sessions-spawn-tool.js";
import { setRuntimeConfigSnapshot } from "../config/io.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  claimAgentRunApprovalAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../infra/agent-run-registry.js";
import {
  registerComputerUseProvider,
  type ComputerUseProvider,
} from "../plugins/computer-use-registration.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import type { OpenClawPluginNodeHostCommand } from "../plugins/types.node-host.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createChannelTestPluginBase,
  createDirectOutboundTestAdapter,
  createTestRegistry,
} from "../test-utils/channel-plugins.js";
import { useSessionStoreTempDirs } from "../test-utils/session-state-cleanup.js";
import { computerCapabilities } from "./desktop/computer.test-support.js";
import { resolveMcpRequestContext } from "./mcp-http.request.js";
import {
  resolveMcpLoopbackPolicyTools,
  resolveMcpLoopbackScopedTools,
} from "./mcp-http.runtime.js";
import { registerGatewayToolFinalEffectTests } from "./tool-resolution.effects.test-support.js";
import { resolveGatewayScopedTools } from "./tool-resolution.js";

const { guardedFetch } = vi.hoisted(() => ({ guardedFetch: vi.fn() }));
vi.mock("../agents/tools/web-guarded-fetch.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/tools/web-guarded-fetch.js")>()),
  fetchWithWebToolsNetworkGuard: guardedFetch,
}));

async function resolveTools(overrides: Partial<Parameters<typeof resolveGatewayScopedTools>[0]>) {
  return await resolveGatewayScopedTools({
    cfg: {},
    sessionKey: "agent:main:main",
    surface: "loopback",
    ...overrides,
  });
}
const toolNames = (result: { tools: { name: string }[] }) => result.tools.map(({ name }) => name);

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const sessionDirs = useSessionStoreTempDirs(afterEach, "openclaw-gateway-media-session-");
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/BsAAAAASUVORK5CYII=",
  "base64",
);

beforeEach(() => setRuntimeConfigSnapshot({}));

it.each([
  ["webchat", false, "callable"],
  ["whatsapp", false, "refused"],
  ["webchat", true, "absent"],
] as const)("gates ask_user in %s (deny: %s): %s", async (messageProvider, deny, expected) => {
  const result = await resolveTools({
    cfg: {
      plugins: { enabled: false },
      tools: { allow: ["ask_user"], deny: deny ? ["ask_user"] : [] },
    },
    messageProvider,
    senderIsOwner: true,
  });
  const askUser = result.tools.find((tool) => tool.name === "ask_user");
  if (expected === "absent") {
    expect(askUser).toBeUndefined();
    return;
  }
  assert(askUser);
  expect(isAgentToolExecutionAvailable(askUser)).toBe(expected === "callable");
  if (expected === "refused") {
    const refused = await askUser.execute("whatsapp-question", { question: "Which one?" });
    expect(JSON.stringify(refused.content)).toContain("Ask the question in your reply instead.");
  }
});

it("forwards CLI MCP progressCardVisibleInChat=false into the loopback progress_card tool", async () => {
  vi.spyOn(inProcessGateway, "callInProcessGatewayTool").mockResolvedValueOnce({
    card: {
      sessionKey: "agent:main:main",
      markdown: "Building",
      steps: [{ step: "Run tests", status: "in_progress" }],
      revision: 1,
      updatedAt: 1,
    },
  });
  const grant = buildCliMcpGrantContext({
    run: {
      sessionKey: "agent:main:main",
      workspaceDir: "/workspace",
      messageProvider: "whatsapp",
      progressCardVisibleInChat: false,
      senderIsOwner: true,
    } as RunCliAgentParams,
    config: {},
    requireExplicitMessageTarget: false,
    agentId: "main",
    modelProvider: "anthropic",
    modelId: "claude-opus-4-6",
  });
  const result = await resolveMcpLoopbackScopedTools({
    cfg: {
      plugins: { enabled: false },
      tools: { allow: ["progress_card"] },
    },
    context: grant,
  });
  const progressCard = result.tools.find((tool) => tool.name === "progress_card");
  assert(progressCard);
  const receipt = await progressCard.execute("cli-whatsapp-card", {
    markdown: "Building",
    plan: [{ step: "Run tests", status: "in_progress" }],
  });
  expect(receipt.details).toMatchObject({ visibleInChat: false });
  expect(JSON.stringify(receipt.content)).toContain("not visible in this chat surface");
});

it("retains a computer execution across MCP catalog rebuilds and releases it with its run", async () => {
  const cfg = { plugins: { enabled: false }, tools: { allow: ["computer"] } };
  const admissions = ["computer-first", "computer-next"].map((runId) =>
    prepareSystemAgentRunAdmission(cfg, runId, "main", "mcp-computer-test"),
  );
  const contexts = await Promise.all(admissions.map((admission) => admission.admit("embedded")));
  const closed = contexts.map(() => createDeferredCore());
  const opens: string[] = [];
  const closes: string[] = [];
  const commands = new Map<string, OpenClawPluginNodeHostCommand>();
  const restrictedActions = [
    "browser_set_input_files",
    "browser_download",
    "get_recording_state",
    "start_recording",
    "stop_recording",
    "replay_trajectory",
  ] as const;
  const capabilities: ReturnType<ComputerUseProvider["capabilities"]> = {
    ...computerCapabilities(
      { id: "fixture", label: "Fixture", generation: "computer-generation" },
      ["screenshot", "list_windows", ...restrictedActions],
    ),
    features: { recording: true, agentCursor: false, multiDisplay: false },
  };
  registerComputerUseProvider(
    { registerNodeHostCommand: (command) => commands.set(command.command, command) },
    {
      id: "fixture",
      label: "Fixture",
      capabilities: () => capabilities,
      isAvailable: () => true,
      openExecution: async ({ executionId }) => {
        opens.push(executionId);
        return {
          snapshot: async () =>
            JSON.stringify({
              format: "png",
              displayFrameId: "fixture-frame",
              base64:
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
            }),
          act: async () => JSON.stringify({ ok: true }),
          close: async (reason) => {
            closes.push(reason);
          },
        };
      },
    },
  );
  const transport = vi
    .spyOn(gatewayTools, "callGatewayTool")
    .mockImplementation(async <T>(method: string, _options: unknown, request?: unknown) => {
      let response: unknown;
      if (method === "node.list") {
        response = {
          nodes: [
            {
              nodeId: "computer-node",
              platform: "linux",
              connected: true,
              commands: [...commands.keys()],
              computerUse: capabilities,
            },
          ],
        };
      } else if (method === "computer.status") {
        response = { configured: false, available: false };
      } else if (method === "node.invoke") {
        assert(isRecord(request) && isRecord(request.params), "Malformed fixture node invocation");
        const command = commands.get(String(request.command));
        assert(command, "Unexpected node command");
        const params = request.params;
        if (params.action === "__close_execution") {
          expect(getGatewayToolCallerIdentity()).toBeUndefined();
        }
        response = { payload: JSON.parse(await command.handle(JSON.stringify(params))) };
        if (params.action === "__close_execution") {
          const index = contexts.findIndex(
            (context) => context.operationalRunInstance.instanceId === params.executionId,
          );
          closed[index]?.resolve();
        }
      } else {
        throw new Error(`Unexpected Gateway method: ${method}`);
      }
      return response as T;
    });
  const expectOrdinaryActions = (parameters: unknown) => {
    for (const action of restrictedActions) {
      expect(parameters).not.toMatchObject({
        properties: { action: { enum: expect.arrayContaining([action]) } },
      });
    }
  };
  const resolveComputer = async (index: number) => {
    const admittedRunContext = contexts[index]!;
    const resolved = await resolveMcpLoopbackScopedTools({
      cfg,
      admittedRunContext,
      context: {
        sessionKey: "agent:main:computer",
        senderIsOwner: true,
        runId: admittedRunContext.operationalRunInstance.runId,
        toolsAllow: ["computer"],
        modelHasVision: true,
      },
    });
    const computer = resolved.tools.find((tool) => tool.name === "computer");
    assert(computer, "MCP computer tool was not available");
    return wrapToolWithGatewayCallerIdentity(computer, {
      agentId: "main",
      sessionKey: "agent:main:computer",
      operationalRunInstance: admittedRunContext.operationalRunInstance,
      approvalAuthority: getAdmittedRunDelegatedAuthority(admittedRunContext),
    });
  };
  try {
    const first = await resolveComputer(0);
    await first.execute("first-observation", { action: "screenshot", target: "node" });
    expectOrdinaryActions(first.parameters);
    const approval = claimAgentRunApprovalAuthority(
      getAdmittedRunDelegatedAuthority(contexts[0]!)!,
      [],
    );
    releaseAgentRunDelegatedAuthority(approval);
    await first.execute("after-approval", { action: "screenshot" });
    expect(closes).toEqual([]);
    const rebuilt = await resolveComputer(0);
    await rebuilt.execute("rebuilt-observation", { action: "screenshot", target: "node" });
    expectOrdinaryActions(rebuilt.parameters);
    expect(opens).toEqual([contexts[0]!.operationalRunInstance.instanceId]);
    admissions[0]!.close();
    await closed[0]!.promise;
    const next = await resolveComputer(1);
    await next.execute("next-observation", { action: "screenshot", target: "node" });
    expect(opens).toEqual(contexts.map((context) => context.operationalRunInstance.instanceId));
    admissions[1]!.close();
    await closed[1]!.promise;
    expect(closes).toEqual(["run-ended", "run-ended"]);
  } finally {
    admissions.forEach((admission) => admission.close());
    await commands.get("screen.snapshot")?.onDisconnect?.();
    transport.mockRestore();
  }
});

it("keeps the parent room when spawning from a threaded CLI turn", async () => {
  using spawn = vi.spyOn(spawnTools, "createSessionsSpawnTool");
  await resolveTools({
    messageProvider: "matrix",
    currentConversationOrigin: "run-bound-grant",
    currentChannelId: "!room:example.org",
    currentThreadTs: "t-123",
  });
  expect(resolveSpawnRequesterConversationTarget(spawn.mock.calls[0]?.[0] ?? {})).toEqual({
    to: "!room:example.org",
    threadId: "t-123",
  });
});

it("adds the message tool for Telegram room delivery", async () => {
  const registry = captureActivePluginRegistrySnapshot();
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "telegram",
        source: "test",
        plugin: {
          ...createChannelTestPluginBase({ id: "telegram" }),
          outbound: createDirectOutboundTestAdapter({ channel: "telegram" }),
        },
      },
    ]),
  );
  try {
    const result = await resolveTools({
      cfg: { tools: { profile: "minimal" } },
      sessionKey: "agent:main:telegram:group:-100123",
      messageProvider: "telegram",
      inboundEventKind: "room_event",
    });
    expect(toolNames(result)).toContain("message");
  } finally {
    restoreActivePluginRegistrySnapshot(registry);
  }
});

it("rejects collector mode after gateway policy removes its reader", async () => {
  const result = await resolveTools({
    cfg: {
      agents: { entries: { main: {} } },
      tools: { profile: "coding" },
      gateway: { tools: { deny: ["agents_wait"] } },
    },
  });
  const spawn = result.tools.find((tool) => tool.name === "sessions_spawn");
  expect(spawn).toBeDefined();
  expect(toolNames(result)).not.toContain("agents_wait");
  expect(spawn?.parameters).not.toHaveProperty("properties.collect");
  await expect(spawn!.execute("uncollectable", { task: "inspect", collect: true })).rejects.toThrow(
    "Collector results are unavailable",
  );
});

it("keeps default-agent credentials out of unbound gateway calls", async () => {
  const cfg = { agents: { defaults: { imageModel: { primary: "openai/gpt-5.4-mini" } } } };
  const unbound = await resolveTools({ cfg });
  const grantBound = await resolveTools({ cfg, agentDir: "/agents/cli" });
  expect(toolNames(unbound)).not.toContain("view_image");
  expect(toolNames(grantBound)).toContain("view_image");
});

it.each([
  ["unset", {}],
  ["explicit false", { fs: { workspaceOnly: false } }],
] as const)(
  "reads outside images through gateway-resolved view_image with workspaceOnly %s",
  async (_name, toolsConfig) => {
    const workspaceDir = tempDirs.make("openclaw-gateway-media-workspace-");
    const outsideDir = tempDirs.make("openclaw-gateway-media-outside-");
    const outside = path.join(outsideDir, "outside.png");
    await fs.writeFile(outside, png);

    const result = await resolveTools({
      cfg: {
        plugins: { enabled: false },
        tools: { profile: "coding", ...toolsConfig },
        agents: {
          defaults: { imageModel: { primary: "anthropic/deepseek-v4.1-flash" } },
        },
      },
      admittedReadAllowed: true,
      workspaceDir,
      agentDir: tempDirs.make("openclaw-gateway-media-agent-"),
      modelHasVision: true,
      senderIsOwner: true,
    });
    const image = result.tools.find((tool) => tool.name === "view_image");
    assert(image, "Expected view_image");

    const output = await image.execute("outside-image", { path: outside });
    expect(output.content).toContainEqual(
      expect.objectContaining({ type: "image", mimeType: "image/png" }),
    );
  },
);

it("keeps gateway-resolved view_image inside an explicit workspace-only policy", async () => {
  const workspaceDir = tempDirs.make("openclaw-gateway-media-workspace-");
  const outsideDir = tempDirs.make("openclaw-gateway-media-outside-");
  const outside = path.join(outsideDir, "outside.png");
  await fs.writeFile(outside, png);

  const result = await resolveTools({
    cfg: {
      plugins: { enabled: false },
      tools: { profile: "coding", fs: { workspaceOnly: true } },
      agents: {
        defaults: { imageModel: { primary: "anthropic/deepseek-v4.1-flash" } },
      },
    },
    admittedReadAllowed: true,
    workspaceDir,
    agentDir: tempDirs.make("openclaw-gateway-media-agent-"),
    modelHasVision: true,
    senderIsOwner: true,
  });
  const image = result.tools.find((tool) => tool.name === "view_image");
  assert(image, "Expected view_image");

  await expect(image.execute("outside-image", { path: outside })).rejects.toThrow(
    /not under an allowed directory/i,
  );
});

it("does not expand host media when the gateway caller cannot read", async () => {
  const workspaceDir = tempDirs.make("openclaw-gateway-media-workspace-");
  const outsideDir = tempDirs.make("openclaw-gateway-media-outside-");
  const outside = path.join(outsideDir, "outside.png");
  await fs.writeFile(outside, png);

  const result = await resolveTools({
    cfg: {
      plugins: { enabled: false },
      tools: { profile: "coding", deny: ["read"] },
      agents: {
        defaults: { imageModel: { primary: "anthropic/deepseek-v4.1-flash" } },
      },
    },
    admittedReadAllowed: true,
    workspaceDir,
    agentDir: tempDirs.make("openclaw-gateway-media-agent-"),
    modelHasVision: true,
    senderIsOwner: true,
  });
  const image = result.tools.find((tool) => tool.name === "view_image");
  assert(image, "Expected view_image");

  await expect(image.execute("outside-image", { path: outside })).rejects.toThrow(
    /not under an allowed directory/i,
  );
});

it("does not expand host media when a subagent inherits a read denial", async () => {
  const workspaceDir = tempDirs.make("openclaw-gateway-media-workspace-");
  const outsideDir = tempDirs.make("openclaw-gateway-media-outside-");
  const outside = path.join(outsideDir, "outside.png");
  await fs.writeFile(outside, png);
  const storePath = path.join(sessionDirs.make(), "sessions.json");
  const sessionKey = "agent:main:subagent:media-read-denied";
  await replaceSessionEntry({ storePath, sessionKey }, {
    sessionId: `${sessionKey}-session`,
    updatedAt: Date.now(),
    spawnedBy: "agent:main:main",
    spawnDepth: 1,
    subagentRole: "orchestrator",
    subagentControlScope: "children",
    inheritedToolPolicyVersion: 1,
    inheritedToolDeny: ["read"],
  } as SessionEntry);

  const result = await resolveTools({
    cfg: {
      session: { store: storePath },
      plugins: { enabled: false },
      tools: { profile: "coding" },
      agents: {
        defaults: { imageModel: { primary: "anthropic/deepseek-v4.1-flash" } },
      },
    },
    sessionKey,
    admittedReadAllowed: true,
    workspaceDir,
    agentDir: tempDirs.make("openclaw-gateway-media-agent-"),
    modelHasVision: true,
    senderIsOwner: true,
  });
  const image = result.tools.find((tool) => tool.name === "view_image");
  assert(image, "Expected view_image");

  await expect(image.execute("outside-image", { path: outside })).rejects.toThrow(
    /not under an allowed directory/i,
  );
});

it("keeps host media roots closed without explicit read authority", async () => {
  const workspaceDir = tempDirs.make("openclaw-gateway-media-workspace-");
  const outsideDir = tempDirs.make("openclaw-gateway-media-outside-");
  const outside = path.join(outsideDir, "outside.png");
  await fs.writeFile(outside, png);

  const result = await resolveTools({
    cfg: {
      plugins: { enabled: false },
      tools: { profile: "coding" },
      agents: {
        defaults: { imageModel: { primary: "anthropic/deepseek-v4.1-flash" } },
      },
    },
    workspaceDir,
    agentDir: tempDirs.make("openclaw-gateway-media-agent-"),
    modelHasVision: true,
    senderIsOwner: true,
  });
  const image = result.tools.find((tool) => tool.name === "view_image");
  assert(image, "Expected view_image");

  await expect(image.execute("outside-image", { path: outside })).rejects.toThrow(
    /not under an allowed directory/i,
  );
});

it("keeps standalone attach media roots closed despite permissive agent read policy", async () => {
  const workspaceDir = tempDirs.make("openclaw-gateway-media-workspace-");
  const outsideDir = tempDirs.make("openclaw-gateway-media-outside-");
  const outside = path.join(outsideDir, "outside.png");
  await fs.writeFile(outside, png);
  const cfg: OpenClawConfig = {
    plugins: { enabled: false },
    tools: { profile: "coding" },
    agents: {
      defaults: { imageModel: { primary: "anthropic/deepseek-v4.1-flash" } },
    },
  };
  const context = resolveMcpRequestContext(new IncomingMessage(new Socket()), cfg, {
    senderIsOwner: false,
    boundSessionKey: "agent:main:main",
  });
  const result = await resolveTools({
    ...context,
    cfg,
    nativeCronCreatorToolAllowlist: undefined,
    toolsAllow: ["view_image"],
    workspaceDir,
    agentDir: tempDirs.make("openclaw-gateway-media-agent-"),
    modelHasVision: true,
  });
  const image = result.tools.find((tool) => tool.name === "view_image");
  assert(image, "Expected view_image");

  await expect(image.execute("outside-image", { path: outside })).rejects.toThrow(
    /not under an allowed directory/i,
  );
});

it("keeps host media readable when the CLI tool grant omits read", async () => {
  const workspaceDir = tempDirs.make("openclaw-gateway-media-workspace-");
  const outsideDir = tempDirs.make("openclaw-gateway-media-outside-");
  const outside = path.join(outsideDir, "outside.png");
  await fs.writeFile(outside, png);

  const result = await resolveTools({
    cfg: {
      plugins: { enabled: false },
      tools: { profile: "coding" },
      agents: {
        defaults: { imageModel: { primary: "anthropic/deepseek-v4.1-flash" } },
      },
    },
    toolsAllow: ["view_image"],
    admittedReadAllowed: true,
    workspaceDir,
    agentDir: tempDirs.make("openclaw-gateway-media-agent-"),
    modelHasVision: true,
    senderIsOwner: true,
  });
  const image = result.tools.find((tool) => tool.name === "view_image");
  assert(image, "Expected view_image");

  const output = await image.execute("outside-image", { path: outside });
  expect(output.content).toContainEqual(
    expect.objectContaining({ type: "image", mimeType: "image/png" }),
  );
});

it("does not expand host media when the admitted CLI run withholds read", async () => {
  const workspaceDir = tempDirs.make("openclaw-gateway-media-workspace-");
  const outsideDir = tempDirs.make("openclaw-gateway-media-outside-");
  const outside = path.join(outsideDir, "outside.png");
  await fs.writeFile(outside, png);

  const result = await resolveTools({
    cfg: {
      plugins: { enabled: false },
      tools: { profile: "coding" },
      agents: {
        defaults: { imageModel: { primary: "anthropic/deepseek-v4.1-flash" } },
      },
    },
    toolsAllow: ["view_image"],
    admittedReadAllowed: false,
    workspaceDir,
    agentDir: tempDirs.make("openclaw-gateway-media-agent-"),
    modelHasVision: true,
    senderIsOwner: true,
  });
  const image = result.tools.find((tool) => tool.name === "view_image");
  assert(image, "Expected view_image");

  await expect(image.execute("outside-image", { path: outside })).rejects.toThrow(
    /not under an allowed directory/i,
  );
});

it("keeps sandboxed gateway-resolved view_image out of host directories", async () => {
  const workspaceDir = tempDirs.make("openclaw-gateway-media-workspace-");
  const outsideDir = tempDirs.make("openclaw-gateway-media-outside-");
  const outside = path.join(outsideDir, "outside.png");
  await fs.writeFile(outside, png);
  const sandboxRoot = tempDirs.make("openclaw-gateway-media-sandbox-");
  const preparedSandbox = createAgentToolsSandboxContext({
    workspaceDir: sandboxRoot,
    fsBridge: createHostSandboxFsBridge(sandboxRoot),
  });

  const result = await resolveTools({
    cfg: {
      plugins: { enabled: false },
      tools: { profile: "coding" },
      agents: {
        defaults: {
          sandbox: { mode: "all" },
          imageModel: { primary: "anthropic/deepseek-v4.1-flash" },
        },
      },
    },
    preparedSandbox,
    admittedReadAllowed: true,
    workspaceDir,
    agentDir: tempDirs.make("openclaw-gateway-media-agent-"),
    modelHasVision: true,
    senderIsOwner: true,
  });
  const image = result.tools.find((tool) => tool.name === "view_image");
  assert(image, "Expected view_image");

  await expect(image.execute("outside-image", { path: outside })).rejects.toThrow(
    /Path escapes sandbox root|not under an allowed directory/i,
  );
});

it("keeps unknown and disabled model vision distinct in loopback tools", async () => {
  const cfg = { tools: { allow: ["computer"] } };
  for (const modelHasVision of [undefined, false]) {
    const result = await resolveMcpLoopbackScopedTools({
      cfg,
      context: {
        sessionKey: "agent:main:vision-context",
        senderIsOwner: true,
        modelHasVision,
      },
    });
    expect(toolNames(result).includes("computer")).toBe(modelHasVision !== false);
  }
});

it.each(["worker", "main"])(
  "binds runtime policy to %s without reassigning the session",
  async (agent) => {
    const resolving = resolveTools({
      cfg: {
        plugins: { enabled: false },
        agents: {
          ownership: "explicit",
          entries: {
            main: { tools: { profile: "full" } },
            worker: { tools: { profile: "coding" } },
          },
        },
      },
      agentId: "main",
      runtimePolicySessionKey: "agent:worker:main",
      runtimePolicyAgentId: agent,
      senderIsOwner: true,
    });
    if (agent === "main") {
      await expect(resolving).rejects.toThrowError(
        expect.objectContaining({ code: "AGENT_SELECTION_REQUIRED" }),
      );
      return;
    }
    const result = await resolving;
    expect(result.agentId).toBe("main");
    expect(result.tools.find((tool) => tool.name === "gateway")?.parameters).toHaveProperty(
      "properties.action.enum",
      ["update.run", "restart", "update.cleanup"],
    );
  },
);

it.each([
  ["policy group", resolveMcpLoopbackPolicyTools, ["group:fs"], ["ls", "read"]],
  ["exact ls", resolveMcpLoopbackScopedTools, ["ls"], ["ls"]],
  ["exact group", resolveMcpLoopbackScopedTools, ["group:fs"], []],
] as const)(
  "materializes %s without widening its cap",
  async (_label, resolve, toolsAllow, expected) => {
    const scope = {
      cfg: {
        plugins: { enabled: false },
        tools: { profile: "minimal" as const, alsoAllow: ["ls", "read"] },
      },
      context: {
        sessionKey: "agent:main:cron:listing-surface",
        workspaceDir: path.join(os.tmpdir(), "openclaw-listing-surface"),
        senderIsOwner: true,
        toolsAllow: [...toolsAllow],
      },
    };
    const allowed = await resolve(scope);
    expect(toolNames(allowed)).toEqual(expected);
    const denied = await resolve({
      ...scope,
      cfg: { ...scope.cfg, tools: { ...scope.cfg.tools, deny: ["ls"] } },
    });
    expect(toolNames(denied)).toEqual(expected.filter((name) => name !== "ls"));
  },
);

it("keeps managed shell tools subject to explicit denies", async () => {
  const cfg = {
    plugins: { enabled: false },
    tools: { profile: "coding", deny: ["exec", "process"] },
  } satisfies OpenClawConfig;
  const context = { sessionKey: "agent:main:managed-shell", workspaceDir: os.tmpdir() };
  const projected = await resolveMcpLoopbackScopedTools({
    cfg,
    context,
    defaultMediatedToolNames: ["exec", "process"],
  });
  const toolsAllow = toolNames(projected);
  const granted = await resolveMcpLoopbackScopedTools({
    cfg,
    context: { ...context, toolsAllow },
  });
  for (const result of [projected, granted]) {
    expect(toolNames(result).filter((name) => ["exec", "process", "read"].includes(name))).toEqual(
      [],
    );
  }
});

it("applies sandbox tool denies to sandboxed loopback turns", async () => {
  const result = await resolveTools({
    cfg: {
      agents: { defaults: { sandbox: { mode: "all" } } },
      tools: { sandbox: { tools: { deny: ["sessions_list"] } } },
    },
  });
  const names = toolNames(result);
  expect(names).not.toContain("sessions_list");
  expect(names).toContain("sessions_history");
});

it("keeps mediated filesystem tools on the prepared sandbox bridge", async () => {
  const host = tempDirs.make("openclaw-mediated-host-");
  const root = tempDirs.make("openclaw-mediated-sandbox-");
  const outside = path.join(host, "outside.txt");
  await fs.writeFile(outside, "host-only-secret");
  await fs.writeFile(path.join(root, "inside.txt"), "sandbox-content");
  const cfg: OpenClawConfig = {
    plugins: { enabled: false },
    agents: { defaults: { sandbox: { mode: "all" } } },
    tools: { profile: "coding" },
  };
  const scope = {
    cfg,
    context: { sessionKey: "agent:main:contained", workspaceDir: host, senderIsOwner: true },
    defaultMediatedToolNames: ["read", "write", "ls"],
  };
  expect(toolNames(await resolveMcpLoopbackScopedTools(scope))).not.toContain("read");
  const preparedSandbox = createAgentToolsSandboxContext({
    workspaceDir: root,
    fsBridge: createHostSandboxFsBridge(root),
  });
  const projected = await resolveMcpLoopbackScopedTools({ ...scope, preparedSandbox });
  const granted = await resolveMcpLoopbackScopedTools({
    ...scope,
    preparedSandbox,
    context: { ...scope.context, toolsAllow: toolNames(projected) },
  });
  const read = granted.tools.find((tool) => tool.name === "read");
  const write = granted.tools.find((tool) => tool.name === "write");
  assert(read);
  assert(write);
  expect(JSON.stringify(await read.execute("inside", { path: "inside.txt" }))).toContain(
    "sandbox-content",
  );
  await expect(read.execute("outside", { path: outside })).rejects.toThrow();
  await write.execute("allowed-write", { path: "created.txt", content: "allowed" });
  expect(await fs.readFile(path.join(root, "created.txt"), "utf8")).toBe("allowed");
  await expect(fs.stat(path.join(host, "created.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("bounds an owner's loopback file tools to the session root of a mode-set session", async () => {
  const root = tempDirs.make("openclaw-mode-root-");
  const outside = path.join(tempDirs.make("openclaw-mode-out-"), "x.txt");
  await fs.writeFile(outside, "outside\n");
  const context = { sessionKey: "agent:main:mode-owner", workspaceDir: root, senderIsOwner: true };
  const readOutside = async (sessionPermissionPolicy?: { mode: "read-only"; root: string }) => {
    const { tools } = await resolveMcpLoopbackScopedTools({
      cfg: { plugins: { enabled: false } },
      context: { ...context, ...(sessionPermissionPolicy ? { sessionPermissionPolicy } : {}) },
      defaultMediatedToolNames: ["read", "write"],
    });
    const read = tools.find((tool) => tool.name === "read");
    assert(read);
    const outcome = await Promise.resolve(read.execute("call-1", { path: outside })).then(
      (result) => JSON.stringify(result),
      (error: unknown) => String(error),
    );
    return { outcome, names: toolNames({ tools }) };
  };
  const bounded = await readOutside({ mode: "read-only", root });
  expect(bounded.outcome).toContain("escapes");
  expect(bounded.names).not.toContain("write");
  expect((await readOutside()).outcome).toContain("outside");
});

registerGatewayToolFinalEffectTests();

it.runIf(process.platform !== "win32").each(["loopback", "harness"])(
  "recovers a native session's exec output through its rebuilt %s read tool",
  async (surface) => {
    const root = tempDirs.make("openclaw-loopback-output-");
    const sessionId = randomUUID();
    const context = {
      sessionKey: "agent:main:" + sessionId,
      sessionId,
      workspaceDir: root,
      senderIsOwner: true,
    };
    const cfg: OpenClawConfig = {
      plugins: { enabled: false },
      tools: {
        fs: { workspaceOnly: true },
        exec: { host: "gateway", security: "full", ask: "off" },
      },
    };
    const resolve = async (session = context) => {
      if (surface === "harness") {
        const host = await createAdmittedHostCapabilityTestFixture({
          ...session,
          agentId: "main",
          runId: randomUUID(),
          config: cfg,
        });
        onTestFinished(() => {
          host.closeHost();
          host.closeAdmission();
        });
        return {
          tools: await host.hostCapabilities.createToolSurfaceAsync!({
            ...session,
            agentId: "main",
            config: cfg,
          }),
        };
      }
      return resolveMcpLoopbackScopedTools({
        cfg,
        context: session,
        defaultMediatedToolNames: ["exec", "read", "write"],
      });
    };
    onTestFinished(() => removeSpillFiles({ agentId: "main", sessionId }));
    const exec = (await resolve()).tools.find((tool) => tool.name === "exec");
    assert(exec);
    const output = await exec.execute("large-output", {
      command: "seq 1 50000",
      yieldMs: 10000,
    });
    const text = output.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join("\n");
    const file = /Full output: (\S+)/.exec(text)?.[1];
    assert(file, "large exec output advertises its full output file");
    onTestFinished(() => fs.rm(file, { force: true }));
    const tools = (await resolve()).tools;
    const read = tools.find((tool) => tool.name === "read");
    const write = tools.find((tool) => tool.name === "write");
    assert(read);
    assert(write);
    const page = await read.execute("recover-output", { path: file, offset: 25000, limit: 2 });
    expect(JSON.stringify(page.content)).toContain("25000\\n25001");
    const peer = (
      await resolve({ ...context, sessionKey: "agent:main:other", sessionId: randomUUID() })
    ).tools.find((tool) => tool.name === "read");
    assert(peer);
    await expect(peer.execute("other-session", { path: file })).rejects.toThrow(/escapes/);
    await expect(
      write.execute("mutate-output", { path: file, content: "changed" }),
    ).rejects.toThrow(/escapes/);
  },
);

it.runIf(process.platform !== "win32")(
  "recovers a native session's web_fetch output through its loopback read tool",
  async () => {
    const root = tempDirs.make("openclaw-loopback-fetch-");
    const sessionId = randomUUID();
    onTestFinished(() => removeSpillFiles({ agentId: "main", sessionId }));
    guardedFetch.mockImplementation(async () => ({
      response: new Response(`${"fetched line\n".repeat(2_000)}FETCH_TAIL\n`, {
        headers: { "content-type": "text/plain" },
      }),
      finalUrl: "https://example.com/large",
      release: async () => {},
    }));
    const { tools } = await resolveMcpLoopbackScopedTools({
      cfg: {
        plugins: { enabled: false },
        tools: { fs: { workspaceOnly: true }, web: { fetch: { maxChars: 1_000 } } },
      },
      context: { sessionKey: `agent:main:${sessionId}`, sessionId, workspaceDir: root },
      defaultMediatedToolNames: ["read"],
    });
    const fetched = await tools
      .find((tool) => tool.name === "web_fetch")!
      .execute("fetch", { url: "https://example.com/large" });
    const file = (fetched.details as { spill?: { path: string } }).spill?.path;
    assert(file);
    const page = await tools
      .find((tool) => tool.name === "read")!
      .execute("read", { path: file, offset: 1_990, limit: 50 });
    expect(JSON.stringify(page.content)).toContain("FETCH_TAIL");
  },
);
