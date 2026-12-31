import "./dynamic-tool-build.test-support.js";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { rawDataToText } from "./client-websocket.test-support.js";
import { registerCodexComputerTool } from "./computer-tool-catalog.js";
import {
  callTool,
  createBridge,
  createTool,
  textToolResult,
} from "./dynamic-tools.test-support.js";
import { parseCodexNativeToolCatalog } from "./native-tool-catalog.js";
import { flattenCodexDynamicToolFunctions } from "./protocol.js";
import { createCodexTestModel } from "./test-support.js";
import { codexDynamicToolsFingerprint } from "./thread-fingerprints.js";

const {
  setupDynamicToolBuildFixture,
  cleanupDynamicToolBuildFixture,
  buildDynamicToolsForTest,
  createParams,
  bindProductionCodexHostCapabilities,
} = await import("./dynamic-tool-build.test-support.js");
let tempDir: string;
let workspaceDir: string;
let params: ReturnType<typeof createParams>;
const hostCapabilityClosers: Array<() => void> = [];
let server: WebSocketServer;
let port: number;
let nodes: unknown[];
let gateway: unknown;
const discovery: string[] = [];
const cleanups: Array<(reason: string) => Promise<void>> = [];
const invocations: Array<{ nodeId?: string; command?: string }> = [];
beforeEach(async () => {
  nodes = [];
  gateway = { configured: false, available: false };
  discovery.length = 0;
  invocations.length = 0;
  server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  server.on("connection", (socket) => {
    socket.send(
      JSON.stringify({
        type: "event",
        event: "connect.challenge",
        payload: { nonce: "computer-fixture", ts: Date.now() },
      }),
    );
    socket.on("message", (data) => {
      const request: {
        id: string;
        method: string;
        params: { maxProtocol: number; probe?: boolean; command?: string; nodeId?: string };
      } = JSON.parse(rawDataToText(data));
      let payload: unknown;
      if (request.method === "connect") {
        payload = {
          type: "hello-ok",
          protocol: request.params.maxProtocol,
          server: { version: "fixture", connId: "computer-fixture" },
          features: { methods: ["node.list", "computer.status", "node.invoke"], events: [] },
          snapshot: {},
          policy: { maxPayload: 1_000_000, maxBufferedBytes: 1_000_000, tickIntervalMs: 60_000 },
        };
      } else if (request.method === "node.invoke") {
        const { nodeId, command } = request.params;
        invocations.push({ nodeId, command });
        payload = {
          payload:
            command === "screen.snapshot"
              ? {
                  format: "png",
                  base64:
                    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
                  displayFrameId: "fixture-frame",
                  width: 1,
                  height: 1,
                  screenIndex: 0,
                }
              : { ok: true },
        };
      } else {
        discovery.push(
          request.method === "computer.status" && request.params.probe !== false
            ? "probe"
            : request.method,
        );
        payload = request.method === "node.list" ? { nodes } : gateway;
      }
      socket.send(JSON.stringify({ type: "res", id: request.id, ok: true, payload }));
    });
  });
  await new Promise<void>((resolve) => {
    server.once("listening", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Missing fixture port");
  }
  port = address.port;
  vi.stubEnv("OPENCLAW_GATEWAY_URL", `ws://127.0.0.1:${port}`);
  vi.stubEnv("OPENCLAW_GATEWAY_TOKEN", "computer-fixture-token");
  tempDir = await setupDynamicToolBuildFixture();
  workspaceDir = path.join(tempDir, "workspace");
  params = createParams(path.join(tempDir, "session.jsonl"), workspaceDir);
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup("fixture done");
  }
  for (const socket of server.clients) {
    socket.terminate();
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
  await cleanupDynamicToolBuildFixture(tempDir, hostCapabilityClosers);
});
const v2Actions = [
  "list_windows",
  "get_accessibility_tree",
  "get_window_state",
  "bring_to_front",
  "set_value",
  "start_recording",
];
const computerUse = {
  contractVersion: 2,
  provider: { id: "fixture", label: "Fixture", generation: "1" },
  actions: ["screenshot", ...v2Actions],
  targets: ["screen", "window"],
  deliveryModes: ["foreground"],
  observations: ["image", "accessibility"],
  features: { recording: true, agentCursor: false, multiDisplay: false },
};

it.each([
  "paired",
  "gateway",
  "v1",
  "missing",
  "denied",
  "scoped",
  "text",
  "excluded",
  "no-actions",
  "recording-only",
])("publishes the initial computer action enum through the Codex host: %s", async (kind) => {
  if (kind === "gateway") {
    gateway = { configured: true, available: false, computerUse };
  } else if (kind !== "missing") {
    nodes.push({
      nodeId: "synthetic-desktop",
      connected: true,
      commands: ["computer.act", "screen.snapshot"],
      ...(kind === "v1" ? {} : { computerUse }),
    });
  }
  params.model = createCodexTestModel("codex", kind === "text" ? ["text"] : ["text", "image"]);
  if (kind === "scoped") {
    params.toolsAllow = ["message"];
  }
  params.config = {
    gateway: { mode: "local", port, auth: { mode: "token", token: "computer-fixture-token" } },
    tools: {
      codeMode: false,
      toolSearch: false,
      ...(kind === "denied" ? { deny: ["computer"] } : {}),
      ...(kind === "recording-only"
        ? { gatewayPolicy: { allow: ["computer"], actions: { computer: ["start_recording"] } } }
        : {}),
      ...(kind === "no-actions"
        ? { gatewayPolicy: { allow: ["computer"], actions: { computer: [] } } }
        : {}),
    },
  };
  await bindProductionCodexHostCapabilities(params, hostCapabilityClosers);
  const options = {
    sandbox: null,
    pluginConfig: kind === "excluded" ? { codexDynamicToolsExclude: ["computer"] } : {},
  };
  const tools = await buildDynamicToolsForTest(params, workspaceDir, {
    ...options,
    registerRunCleanup: (cleanup) => cleanups.push(cleanup),
  });
  const registeredTools = await buildDynamicToolsForTest(params, workspaceDir, {
    ...options,
    ignoreDisableMessageTool: true,
    ignoreRuntimePlan: true,
  });
  const { specs } = createBridge(tools, {
    registeredTools: registerCodexComputerTool(tools, registeredTools),
    loading: "direct",
  });
  const registered = flattenCodexDynamicToolFunctions(specs).find(
    (tool) => tool.name === "computer",
  );
  const runtime = tools.find((tool) => tool.name === "computer");
  if (["denied", "scoped", "text", "excluded", "no-actions"].includes(kind)) {
    expect(runtime).toBeUndefined();
    expect(registered).toBeUndefined();
    expect(discovery).toEqual([]);
    return;
  }
  const expected =
    kind === "recording-only"
      ? ["start_recording"]
      : [
          "screenshot",
          "left_click",
          "right_click",
          "middle_click",
          "double_click",
          "triple_click",
          "mouse_move",
          "left_click_drag",
          "left_mouse_down",
          "left_mouse_up",
          "scroll",
          "type",
          "key",
          "hold_key",
          "wait",
          ...(kind === "paired" || kind === "gateway" ? v2Actions : []),
          "take_control",
        ];
  for (const schema of [runtime?.parameters, registered?.inputSchema]) {
    expect(schema).toHaveProperty("properties.action.enum", expected);
  }
  expect(invocations).toEqual([]);
  expect(discovery.toSorted()).toEqual(["computer.status", "node.list"]);
});

async function buildDesktop(runId: string) {
  params.runId = runId;
  await bindProductionCodexHostCapabilities(params, hostCapabilityClosers);
  const tools = await buildDynamicToolsForTest(params, workspaceDir, {
    sandbox: null,
    registerRunCleanup: (cleanup) => cleanups.push(cleanup),
  });
  return tools.filter((tool) => tool.name === "computer");
}

it.each([
  { kind: "protected", change: "none", policy: false },
  { kind: "ordinary", change: "none", policy: false },
  { kind: "protected", change: "removed", policy: false },
  { kind: "ordinary", change: "none", policy: true },
  { kind: "protected", change: "added", policy: false },
  { kind: "ordinary", change: "added", policy: false },
  { kind: "supervised", change: "added", policy: false },
])(
  "keeps $kind thread screenshots after disconnect (Gateway: $change, policy: $policy)",
  async ({ kind, change, policy }) => {
    params.model = createCodexTestModel("codex", ["text", "image"]);
    params.config = {
      gateway: { mode: "local", port, auth: { mode: "token", token: "computer-fixture-token" } },
      tools: {
        codeMode: false,
        toolSearch: false,
        ...(policy
          ? {
              gatewayPolicy: {
                allow: ["computer", "lookup"],
                actions: { computer: ["screenshot", "list_windows"] },
              },
            }
          : {}),
      },
    };
    if (change === "removed") {
      gateway = { configured: true, available: false, computerUse };
    }
    const desktop = { connected: true, commands: ["computer.act", "screen.snapshot"] };
    const survivor = { ...desktop, nodeId: "survivor" };
    nodes = [{ ...desktop, nodeId: "window-host", computerUse }, survivor];
    const initial = createBridge([...(await buildDesktop("first")), createTool("lookup")], {
      loading: "direct",
    });
    const fingerprint = codexDynamicToolsFingerprint(initial.specs);
    const saved = parseCodexNativeToolCatalog(
      { id: "fixture", dynamic_tools: initial.specs },
      "fixture",
      fingerprint,
    );
    const declaration = flattenCodexDynamicToolFunctions(saved).find(
      (tool) => tool.name === "computer",
    );
    expect(declaration?.inputSchema).toHaveProperty(
      "properties.action.enum",
      expect.arrayContaining(["list_windows"]),
    );
    if (!declaration) {
      throw new Error("Missing initial computer definition");
    }
    if (change === "removed") {
      expect(declaration.inputSchema).toHaveProperty("properties.target.enum", ["gateway", "node"]);
      gateway = { configured: false, available: false };
    }
    if (change === "added") {
      gateway = {
        configured: true,
        available: false,
        computerUse: { ...computerUse, actions: ["screenshot"] },
      };
    }
    nodes = [survivor];
    const desktopTools = await buildDesktop("next");
    const resume = (other: ReturnType<typeof createTool>) => {
      const tools = [...desktopTools, other];
      return createBridge(tools, {
        loading: "direct",
        ...(kind !== "ordinary"
          ? { registeredSpecs: saved, requireExactRegisteredDefinitions: kind === "protected" }
          : {
              registeredTools: tools,
              managedComputer: {
                declaration,
                fingerprint,
                catalog: saved,
                fingerprintCatalog: codexDynamicToolsFingerprint,
              },
            }),
      });
    };
    const resumed = resume(createTool("lookup"));
    expect(codexDynamicToolsFingerprint(resumed.specs)).toBe(fingerprint);
    const current = flattenCodexDynamicToolFunctions(resumed.availableSpecs).find(
      (tool) => tool.name === "computer",
    );
    expect(current?.inputSchema).toHaveProperty(
      "properties.action.enum",
      expect.not.arrayContaining(["list_windows"]),
    );
    const changed = resume(
      createTool("lookup", {
        parameters: {
          type: "object",
          properties: { topic: { type: "string" } },
          additionalProperties: false,
        },
      }),
    );
    if (kind === "ordinary") {
      expect(codexDynamicToolsFingerprint(changed.specs)).not.toBe(fingerprint);
    } else {
      expect(changed.availableTools.some((tool) => tool.name === "lookup")).toBe(
        kind === "supervised",
      );
    }
    if (change !== "none") {
      expect(current?.inputSchema).toHaveProperty("properties.target.enum", ["node"]);
      await expect(
        resumed.handleToolCall({
          threadId: "fixture",
          turnId: "next",
          callId: "removed-target",
          tool: "computer",
          arguments: { action: "screenshot", target: "gateway" },
        }),
      ).resolves.toMatchObject({ success: false, executionStarted: false });
    }
    const call = (action: string) =>
      resumed.handleToolCall({
        threadId: "fixture",
        turnId: "next",
        callId: action,
        tool: "computer",
        arguments: change === "added" ? { action } : { action, node: "survivor" },
      });
    expect((await call("screenshot")).success).toBe(true);
    expect((await call("list_windows")).success).toBe(false);
    expect(invocations).toEqual([{ nodeId: "survivor", command: "screen.snapshot" }]);
  },
);

it.each([false, true])(
  "keeps a supervised session desktop scoped after a policy change (lost hold_key: %s)",
  async (lostHold) => {
    const execute = vi.fn(async () => textToolResult("session screenshot"));
    const desktop = (hold: boolean, maximum = 30) =>
      createTool("computer", {
        description: "Control this session's desktop.",
        catalogMode: "direct-only",
        executionMode: "sequential",
        parameters: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["screenshot", "key", "type", ...(hold ? ["hold_key"] : [])],
            },
            text: { type: "string", description: hold ? "key/hold_key" : "key" },
            duration: {
              type: "number",
              minimum: 0,
              maximum,
              description: hold ? "hold_key or wait" : "wait",
            },
          },
          required: ["action"],
          additionalProperties: false,
        },
        execute,
      });
    const policy = (computer: string[]) => ({
      config: { tools: { gatewayPolicy: { allow: ["computer"], actions: { computer } } } },
    });
    const { specs } = createBridge([desktop(true)], {
      hookContext: policy(["screenshot", "key", "hold_key"]),
    });
    const options = { registeredSpecs: specs, hookContext: policy(["screenshot", "type"]) };
    const resumed = createBridge([desktop(!lostHold)], options);
    expect(resumed.specs).toEqual(specs);
    const [current] = flattenCodexDynamicToolFunctions(resumed.availableSpecs);
    expect(current?.inputSchema).toHaveProperty("properties.action.enum", ["screenshot"]);
    expect(current?.inputSchema).not.toHaveProperty("properties.target");
    expect((await callTool(resumed, "computer", { action: "screenshot" })).success).toBe(true);
    for (const action of ["key", "type", "hold_key"]) {
      expect((await callTool(resumed, "computer", { action }, action)).success).toBe(false);
    }
    expect(execute).toHaveBeenCalledTimes(1);
    expect(createBridge([desktop(!lostHold, 10)], options).availableTools).toEqual([]);
    params.model = createCodexTestModel("codex", ["text", "image"]);
    params.config = {
      gateway: { mode: "local", port, auth: { mode: "token", token: "computer-fixture-token" } },
      tools: { codeMode: false, toolSearch: false },
    };
    const paired = await buildDesktop("unbound");
    expect(paired[0]?.parameters).toHaveProperty("properties.target");
    expect(createBridge(paired, options).availableTools).toEqual([]);
  },
);

it.each(["managed", "protected"])(
  "keeps %s screenshots when policy removes run_steps",
  async (kind) => {
    const execute = vi.fn(async () => textToolResult("screenshot"));
    const desktop = createTool("computer", {
      executionMode: "sequential",
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["screenshot", "run_steps"] },
          steps: { type: "array", items: { type: "object" }, maxItems: 8 },
        },
        required: ["action"],
      },
      execute,
    });
    const hookContext = (computer: string[]) => ({
      config: {
        tools: { gatewayPolicy: { allow: ["computer"], actions: { computer } } },
      },
    });
    const { specs } = createBridge([desktop], {
      hookContext: hookContext(["screenshot", "run_steps"]),
    });
    const [declaration] = flattenCodexDynamicToolFunctions(specs);
    if (!declaration) {
      throw new Error("Expected a desktop declaration");
    }
    const resumed = createBridge([desktop], {
      hookContext: hookContext(["screenshot"]),
      ...(kind === "protected"
        ? { registeredSpecs: specs, requireExactRegisteredDefinitions: true }
        : {
            managedComputer: {
              declaration,
              catalog: specs,
              fingerprint: codexDynamicToolsFingerprint(specs),
              fingerprintCatalog: codexDynamicToolsFingerprint,
            },
          }),
    });
    expect(resumed.specs).toEqual(specs);
    expect((await callTool(resumed, "computer", { action: "screenshot" })).success).toBe(true);
    expect(
      (await callTool(resumed, "computer", { action: "run_steps", steps: [] }, "batch")).success,
    ).toBe(false);
    expect(execute).toHaveBeenCalledOnce();
  },
);

it.each(["offline", "disjoint"])(
  "retains only the declaration for a desktop with %s actions",
  async (state) => {
    params.model = createCodexTestModel("codex", ["text", "image"]);
    params.config = {
      gateway: { mode: "local", port, auth: { mode: "token", token: "computer-fixture-token" } },
      tools: {
        codeMode: false,
        toolSearch: false,
        gatewayPolicy: {
          allow: ["computer"],
          actions: { computer: ["list_windows", "start_recording"] },
        },
      },
    };
    nodes = [
      {
        nodeId: "window-host",
        connected: true,
        commands: ["computer.act", "screen.snapshot"],
        computerUse: { ...computerUse, actions: ["screenshot", "list_windows"] },
      },
    ];
    const { specs } = createBridge(await buildDesktop("online"), { loading: "direct" });
    const fingerprint = codexDynamicToolsFingerprint(specs);
    const [declaration] = flattenCodexDynamicToolFunctions(specs);
    if (!declaration) {
      throw new Error("Expected the online action");
    }
    expect(declaration.inputSchema).toHaveProperty("properties.action.enum", ["list_windows"]);
    nodes =
      state === "offline"
        ? []
        : [
            {
              nodeId: "recorder",
              connected: true,
              commands: ["computer.act", "screen.snapshot"],
              computerUse: { ...computerUse, actions: ["screenshot", "start_recording"] },
            },
          ];
    const tools = await buildDesktop("offline");
    if (state === "disjoint") {
      expect(tools[0]?.parameters).toHaveProperty("properties.action.enum", ["start_recording"]);
    }
    const managedComputer = {
      catalog: specs,
      declaration,
      fingerprint,
      fingerprintCatalog: codexDynamicToolsFingerprint,
    };
    const offline = createBridge(tools, { loading: "direct", managedComputer });
    expect(offline.specs).toEqual(specs);
    expect(offline.availableSpecs).toEqual([]);
    expect(offline.availableTools).toEqual([]);
    await expect(
      offline.handleToolCall({
        threadId: "fixture",
        turnId: "offline",
        callId: "record",
        tool: "computer",
        arguments: { action: "start_recording" },
      }),
    ).resolves.toMatchObject({ success: false, executionStarted: false });
    await expect(
      offline.handleToolCall({
        threadId: "fixture",
        turnId: "offline",
        callId: "offline",
        tool: "computer",
        arguments: { action: "list_windows" },
      }),
    ).resolves.toMatchObject({ success: false, executionStarted: false });
    expect(invocations).toEqual([]);
    const revoked = createBridge(tools, {
      loading: "direct",
      managedComputer,
      hookContext: { config: { tools: { gatewayPolicy: { allow: [] } } } },
    });
    expect(revoked.specs).toEqual([]);
  },
);
