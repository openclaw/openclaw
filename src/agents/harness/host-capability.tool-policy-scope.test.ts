import { afterEach, expect, it, vi } from "vitest";
import { createVerifiedDiscordSourceScope } from "../../channels/inbound-event/verified-requester-source.js";
import { clearRuntimeConfigSnapshot, setRuntimeConfigSnapshot } from "../../config/config.js";
import { resetAgentRunRegistryForTest } from "../../infra/agent-run-registry.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { withSessionControllerOwner } from "../../sessions/session-controller.context.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { noteSteeringHandoff } from "../../sessions/session-controller.original-reply.js";
import * as pluginTools from "../openclaw-plugin-tools.js";
import { createStubTool } from "../test-helpers/agent-tool-stubs.js";
import { createPluginOnlyToolConstructionPlan } from "../test-helpers/tool-construction-plan.js";
import { getGatewayToolCallerIdentity } from "../tools/gateway-caller-context.js";
import { createAdmittedHostCapabilityTestFixture } from "./host-capability.test-support.js";
import { resolveAgentHarnessBeforePromptBuildResult } from "./prompt-compaction-hook-helpers.js";

const KEY = "agent:main:main";
const hosts: Array<Awaited<ReturnType<typeof createAdmittedHostCapabilityTestFixture>>> = [];

afterEach(() => {
  for (const host of hosts.splice(0)) {
    host.closeHost();
    host.closeAdmission();
  }
  vi.restoreAllMocks();
  resetGlobalHookRunner();
  resetAgentRunRegistryForTest();
  clearRuntimeConfigSnapshot();
});

async function observeHostTool(
  hostScope: "conversation" | "turn" | undefined,
  steerEligible?: boolean,
  promptHook?: { toolsAllow?: string[] },
) {
  setRuntimeConfigSnapshot({});
  let identity: ReturnType<typeof getGatewayToolCallerIdentity>;
  vi.spyOn(pluginTools, "resolveOpenClawPluginToolsForOptions").mockReturnValue([
    {
      ...createStubTool("file_fetch"),
      execute: async () => {
        identity = getGatewayToolCallerIdentity();
        return { content: [], details: {} };
      },
    },
  ]);
  const host = await createAdmittedHostCapabilityTestFixture({
    runId: `run-${hostScope ?? "unset"}`,
    agentId: "main",
    sessionId: "main-session",
    sessionKey: KEY,
    workspaceDir: "/workspace",
  });
  hosts.push(host);
  host.setToolPolicyScope(hostScope, steerEligible);
  const pluginOptions = {
    toolPolicyScope: "conversation",
    sessionEventSteerEligible: true,
  } as Record<string, unknown>;
  const tools =
    host.hostCapabilities.createToolSurface?.({
      ...pluginOptions,
      sessionKey: KEY,
      runSessionKey: KEY,
      runtimeToolAllowlist: ["file_fetch"],
      includeCoreTools: false,
      toolConstructionPlan: createPluginOnlyToolConstructionPlan(),
    }) ?? [];
  if (promptHook) {
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "before_prompt_build", handler: () => promptHook }]),
    );
    await host.runWithScope(() =>
      resolveAgentHarnessBeforePromptBuildResult({
        prompt: "hello",
        developerInstructions: { build: () => "base" },
        messages: [],
        ctx: { runId: `run-${hostScope ?? "unset"}`, sessionKey: KEY },
      }),
    );
  }
  await tools.find((tool) => tool.name === "file_fetch")?.execute("tool-call", {});
  expect(identity?.sessionEventToolsAllow).toEqual(expect.arrayContaining(["file_fetch"]));
  return identity;
}

it.for([
  { hostScope: "conversation", scoped: true },
  { hostScope: "turn", scoped: undefined },
  { hostScope: undefined, scoped: undefined },
] as const)("uses the host-prepared $hostScope policy scope", async ({ hostScope, scoped }) => {
  expect((await observeHostTool(hostScope))?.sessionEventToolsAllowSessionScoped).toBe(scoped);
});

it.for([
  { hostScope: "conversation", steerEligible: true, eligible: true },
  { hostScope: "conversation", steerEligible: false, eligible: undefined },
  { hostScope: "conversation", steerEligible: undefined, eligible: undefined },
  { hostScope: "turn", steerEligible: true, eligible: undefined },
  { hostScope: undefined, steerEligible: true, eligible: undefined },
] as const)(
  "uses only the host-prepared steering fact ($hostScope, $steerEligible)",
  async ({ hostScope, steerEligible, eligible }) => {
    const identity = await observeHostTool(hostScope, steerEligible);
    expect(identity?.sessionEventSteerEligible).toBe(eligible);
  },
);

it.for([
  { name: "no hook allowlist", toolsAllow: undefined, eligible: true },
  { name: "a wildcard hook allowlist", toolsAllow: ["*"], eligible: true },
  { name: "a narrowing hook allowlist", toolsAllow: ["file_fetch"], eligible: undefined },
  { name: "an empty hook allowlist", toolsAllow: [], eligible: undefined },
] as const)(
  "settles host-created tool steering after before_prompt_build with $name",
  async ({ toolsAllow, eligible }) => {
    const identity = await observeHostTool(
      "conversation",
      true,
      toolsAllow ? { toolsAllow: [...toolsAllow] } : {},
    );
    expect(identity?.sessionEventSteerEligible).toBe(eligible);
  },
);

it.for([
  { name: "no hook allowlist", steerEligible: false, toolsAllow: undefined, narrowed: undefined },
  {
    name: "a wildcard hook allowlist",
    steerEligible: false,
    toolsAllow: ["*"],
    narrowed: undefined,
  },
  {
    name: "a narrowing hook allowlist",
    steerEligible: false,
    toolsAllow: ["file_fetch"],
    narrowed: true,
  },
  {
    name: "a narrowing hook allowlist on an eligible turn",
    steerEligible: true,
    toolsAllow: ["file_fetch"],
    narrowed: true,
  },
] as const)(
  "reports prompt narrowing to chained wakes with $name",
  async ({ steerEligible, toolsAllow, narrowed }) => {
    const identity = await observeHostTool(
      "conversation",
      steerEligible,
      toolsAllow ? { toolsAllow: [...toolsAllow] } : {},
    );
    expect(identity?.sessionEventSteerNarrowed).toBe(narrowed);
  },
);

it.each(["steering", "closure"] as const)("withholds harness Discord proof after %s", async (end) => {
  setRuntimeConfigSnapshot({});
  const sessionId = "harness-source-test";
  const operation = createReplyOperation({ sessionId, sessionKey: KEY, resetTriggered: false });
  const source = {
    version: 1,
    provider: "discord",
    accountId: "test-account",
    senderId: "test-sender",
    channelId: "test-channel",
    guildId: "test-guild",
    channelType: 0,
  } as const;
  const scope = createVerifiedDiscordSourceScope(source);
  const observe = vi.fn();
  vi.spyOn(pluginTools, "resolveOpenClawPluginToolsForOptions").mockImplementation(({ options }) => [
    {
      ...createStubTool("file_fetch"),
      execute: async () => {
        observe(options?.readVerifiedDiscordSource?.());
        return { content: [], details: {} };
      },
    },
  ]);
  try {
    const host = await withSessionControllerOwner(operation, () =>
      createAdmittedHostCapabilityTestFixture({
        runId: "harness-source-test",
        agentId: "main",
        sessionId,
        sessionKey: KEY,
        workspaceDir: "/workspace",
        verifiedDiscordSourceScope: scope,
      }),
    );
    hosts.push(host);
    const tools = host.hostCapabilities.createToolSurface?.({
      sessionKey: KEY,
      runSessionKey: KEY,
      runtimeToolAllowlist: ["file_fetch"],
      includeCoreTools: false,
      toolConstructionPlan: createPluginOnlyToolConstructionPlan(),
    });
    const tool = tools?.find((candidate) => candidate.name === "file_fetch");
    expect(tool).toBeDefined();
    await tool!.execute("first", {});
    expect(observe).toHaveBeenLastCalledWith(source);
    if (end === "steering") {
      noteSteeringHandoff(operation);
      await tool!.execute("second", {});
      expect(observe).toHaveBeenLastCalledWith(undefined);
    } else {
      host.closeHost();
      expect(scope.read()).toBeUndefined();
    }
  } finally {
    operation.complete();
    await operation.ownerSettlement;
  }
});
