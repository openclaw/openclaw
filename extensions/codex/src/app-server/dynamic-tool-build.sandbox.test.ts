import fs from "node:fs/promises";
import path from "node:path";
import "./dynamic-tool-build.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { resolveAgentHarnessBeforePromptBuildResult } from "openclaw/plugin-sdk/agent-harness-runtime";
import { gateAgentToolExecution } from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import {
  createMockPluginRegistry,
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { createRemoteShellSandboxFsBridge } from "openclaw/plugin-sdk/sandbox";
import { createSandboxTestContext } from "openclaw/plugin-sdk/test-fixtures";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isCodexDynamicToolCallable } from "./dynamic-tool-availability.js";
import { shouldEnableCodexAppServerNativeToolSurface } from "./dynamic-tool-build.js";
import { createBridge, callTool } from "./dynamic-tools.test-support.js";
import { setCodexTestToolFactory } from "./host-capability.test-support.js";
import { prepareTestNativeExecutionPolicy } from "./native-execution-policy.test-support.js";

const {
  bindProductionCodexHostCapabilities,
  buildDynamicToolsForTest,
  createCodexRuntimePlanFixture,
  createParams,
  createRuntimeDynamicTool,
  setupDynamicToolBuildFixture,
  cleanupDynamicToolBuildFixture,
} = await import("./dynamic-tool-build.test-support.js");

const hostCapabilityClosers: Array<() => void> = [];
let tempDir: string;
let workspaceDir: string;
let params: ReturnType<typeof createParams>;

beforeEach(async () => {
  tempDir = await setupDynamicToolBuildFixture();
  workspaceDir = path.join(tempDir, "workspace");
  params = createParams(path.join(tempDir, "session.jsonl"), workspaceDir, {
    disableTools: false,
    runtimePlan: createCodexRuntimePlanFixture(),
    config: { plugins: { enabled: false } },
    agentDir: path.join(tempDir, "agent"),
  });
  await fs.mkdir(workspaceDir);
});
afterEach(async () => {
  resetGlobalHookRunner();
  await cleanupDynamicToolBuildFixture(tempDir, hostCapabilityClosers);
});

function buildTools(options: Parameters<typeof buildDynamicToolsForTest>[2] = {}) {
  return buildDynamicToolsForTest(params, workspaceDir, {
    nativeToolSurfaceEnabled: false,
    ...options,
  });
}
function toolNamed(tools: Awaited<ReturnType<typeof buildTools>>, name: string) {
  const found = tools.find((tool) => tool.name === name);
  return expectDefined(found, name);
}
async function nativeSurface(
  sandbox?: Parameters<typeof shouldEnableCodexAppServerNativeToolSurface>[1],
  sandboxExecServerEnabled = false,
) {
  return shouldEnableCodexAppServerNativeToolSurface(params, sandbox, {
    sandboxExecServerEnabled,
    nativeExecutionPolicy: await prepareTestNativeExecutionPolicy(params, { sandbox }),
  });
}

it("keeps sandbox exec-server native surfaces behind sandbox tool policy", async () => {
  const tools: { allow: string[]; deny: string[] } = {
    allow: ["exec", "process", "read", "write", "edit", "apply_patch"],
    deny: [],
  };
  const sandbox = { enabled: true, backendId: "docker", backend: {}, tools };
  const remote = {
    backendId: "node",
    backend: undefined,
    placementExecutionMode: "remote-exec",
    placementNodeId: "device-1",
  };
  const cases: Array<[Partial<typeof sandbox>, string[] | undefined, boolean]> = [
    [{}, undefined, true],
    [remote, undefined, true],
    [{ tools: { allow: ["exec"], deny: [] } }, undefined, false],
    [{ tools: { allow: [], deny: ["write"] } }, undefined, false],
    [{}, ["message"], false],
  ];
  for (const [overrides, toolsAllow, enabled] of cases) {
    params.toolsAllow = toolsAllow;
    expect(await nativeSurface({ ...sandbox, ...overrides } as never, true)).toBe(enabled);
  }
});

it("keeps required-root Codex file tools confined without native or shell tools", async () => {
  const outside = path.join(tempDir, "outside.txt");
  await fs.writeFile(outside, "outside");
  await fs.symlink(outside, path.join(workspaceDir, "escape.txt"));

  params.requireWorkspaceOnly = true;
  params.sessionRoot = workspaceDir;

  params.toolsAllow = ["read", "write", "edit", "exec", "process"];
  await bindProductionCodexHostCapabilities(params, hostCapabilityClosers);

  expect(await nativeSurface()).toBe(false);
  const tools = await buildTools();
  // Client-capability and grant tools stay listed and refuse; the callable set is the file tools.
  expect(tools.filter((tool) => isCodexDynamicToolCallable(tool)).map((tool) => tool.name)).toEqual(
    ["read", "edit", "write"],
  );
  const write = toolNamed(tools, "write");
  const read = toolNamed(tools, "read");
  await write.execute("inside", { path: "inside.txt", content: "inside" });
  expect(await fs.readFile(path.join(workspaceDir, "inside.txt"), "utf8")).toBe("inside");
  for (const file of [outside, "../outside.txt", "escape.txt"]) {
    await expect(read.execute("outside-read", { path: file })).rejects.toThrow();
    await expect(
      write.execute("outside-write", { path: file, content: "changed" }),
    ).rejects.toThrow();
  }
  expect(await fs.readFile(outside, "utf8")).toBe("outside");
});

it.each([
  { allow: ["group:runtime"], expected: ["sandbox_exec", "sandbox_process"], enabled: true },
  { allow: ["exec"], restrictWith: ["process"], expected: ["sandbox_process"], enabled: true },
  { expected: ["exec", "process", "message", "node_exec"], enabled: false },
  { expected: ["message"], excluded: "sandbox_exec", enabled: true },
  { expected: ["message"], excluded: "process", enabled: true },
])("projects sandbox shell: $enabled / $allow / $excluded", async (testCase) => {
  const { allow, restrictWith, expected, enabled, excluded } = testCase;
  setCodexTestToolFactory(params, () =>
    ["exec", "process", "message"].map(createRuntimeDynamicTool),
  );
  params.toolsAllow = allow;
  if (restrictWith) {
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        { hookName: "before_prompt_build", handler: () => ({ toolsAllow: allow }) },
        { hookName: "before_prompt_build", handler: () => ({ toolsAllow: restrictWith }) },
      ]),
    );
    const result = await resolveAgentHarnessBeforePromptBuildResult({
      prompt: params.prompt,
      developerInstructions: "",
      messages: [],
      ctx: { agentId: "main", sessionKey: params.sessionKey },
    });
    params.toolsAllow = result.toolsAllow;
  }
  const sandbox = {
    enabled,
    backendId: allow ? "docker" : "ssh",
    docker: { binds: ["/tmp/openclaw-data:/data:rw"] },
  } as never;
  if (allow) {
    expect(await nativeSurface(sandbox)).toBe(false);
  }
  const tools = await buildTools({
    sandbox,
    pluginConfig: { codexDynamicToolsExclude: excluded ? [excluded] : [] },
  });

  expect(tools.map((tool) => tool.name)).toEqual(expected);
  if (allow) {
    expect(tools.map((tool) => tool.catalogMode)).toEqual(expected.map(() => "direct-only"));
  }
  if (expected.includes("sandbox_exec")) {
    expect(tools.find((tool) => tool.name === "sandbox_exec")?.description).toContain(
      "Docker container-path bind layout",
    );
  }
});

it("adds no shell alias for a listed exec and process this turn refuses", async () => {
  setCodexTestToolFactory(params, () => [
    ...["exec", "process"].map((name) =>
      gateAgentToolExecution(
        createRuntimeDynamicTool(name),
        `${name} is outside the tools this run allows. Do not retry ${name}.`,
      ),
    ),
    createRuntimeDynamicTool("message"),
  ]);
  const sandbox = {
    enabled: false,
    backendId: "ssh",
    docker: { binds: ["/tmp/openclaw-data:/data:rw"] },
  } as never;

  const tools = await buildTools({ sandbox });

  expect(tools.map((tool) => tool.name)).toEqual(["exec", "process", "message"]);
});

it("preserves completion-only sandbox exec when policy denies process", async () => {
  const buildExecSpec = vi.fn(async () => ({
    // A synthetic backend transport proves dispatch without Docker or SSH access.
    argv: [
      process.execPath,
      "-e",
      'setTimeout(() => process.stdout.write("sandbox execution completed\\n"), 25)',
    ],
    env: {},
    cwd: workspaceDir,
    stdinMode: "pipe-closed" as const,
  }));
  const runShellCommand = vi.fn(async () => {
    throw new Error("Unexpected sandbox filesystem command");
  });
  const sandbox = createSandboxTestContext({
    overrides: {
      backendId: "ssh",
      workspaceDir,
      agentWorkspaceDir: workspaceDir,
      workspaceAccess: "ro",
      tools: { allow: ["read", "exec"], deny: ["process", "code_execution"] },
      backend: {
        id: "ssh",
        runtimeId: "sandbox-exec-only",
        runtimeLabel: "sandbox-exec-only",
        workdir: "/workspace",
        buildExecSpec,
        runShellCommand,
      },
    },
  });
  sandbox.fsBridge = createRemoteShellSandboxFsBridge({
    sandbox,
    runtime: {
      remoteWorkspaceDir: "/workspace",
      remoteAgentWorkspaceDir: "/workspace",
      runRemoteShellScript: runShellCommand,
    },
  });
  await bindProductionCodexHostCapabilities(params, hostCapabilityClosers);
  const nativeToolSurfaceEnabled = await nativeSurface(sandbox, true);
  const tools = await buildTools({ sandbox, nativeToolSurfaceEnabled });

  expect(nativeToolSurfaceEnabled).toBe(false);
  expect(tools.map((tool) => tool.name)).toEqual(["read", "sandbox_exec"]);
  const execTool = toolNamed(tools, "sandbox_exec");
  expect(execTool.catalogMode).toBe("direct-only");
  expect(execTool.parameters).not.toHaveProperty("properties.background");
  expect(execTool.parameters).not.toHaveProperty("properties.yieldMs");
  const bridge = createBridge(tools);
  const onAgentToolResult = vi.fn();
  const response = await callTool(
    bridge,
    "sandbox_exec",
    { command: "echo sandbox request", background: true, yieldMs: 1 },
    "sandbox-exec-only",
    { onAgentToolResult },
  );

  expect(response).toMatchObject({
    success: true,
    contentItems: [
      { type: "inputText", text: expect.stringContaining("sandbox execution completed") },
    ],
  });
  expect(onAgentToolResult.mock.calls[0]?.[0]).toMatchObject({
    toolName: "sandbox_exec",
    result: { details: { status: "completed" } },
  });
  expect(buildExecSpec).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ command: "echo sandbox request", workdir: "/workspace" }),
  );
});
