import "./dynamic-tool-build.test-support.js";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { rawDataToText } from "./client-websocket.test-support.js";
import { createBridge } from "./dynamic-tools.test-support.js";
import { flattenCodexDynamicToolFunctions } from "./protocol.js";
import { createCodexTestModel } from "./test-support.js";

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
beforeEach(async () => {
  nodes = [];
  gateway = { configured: false, available: false };
  discovery.length = 0;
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
        params: { maxProtocol: number; probe?: boolean };
      } = JSON.parse(rawDataToText(data));
      let payload: unknown;
      if (request.method === "connect") {
        payload = {
          type: "hello-ok",
          protocol: request.params.maxProtocol,
          server: { version: "fixture", connId: "computer-fixture" },
          features: { methods: ["node.list", "computer.status"], events: [] },
          snapshot: {},
          policy: { maxPayload: 1_000_000, maxBufferedBytes: 1_000_000, tickIntervalMs: 60_000 },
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
];
const computerUse = {
  contractVersion: 2,
  provider: { id: "fixture", label: "Fixture", generation: "1" },
  actions: ["screenshot", ...v2Actions],
  targets: ["screen", "window"],
  deliveryModes: ["foreground"],
  observations: ["image", "accessibility"],
  features: { recording: false, agentCursor: false, multiDisplay: false },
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
  const tools = await buildDynamicToolsForTest(params, workspaceDir, options);
  const registeredTools = await buildDynamicToolsForTest(params, workspaceDir, {
    ...options,
    ignoreDisableMessageTool: true,
    ignoreRuntimePlan: true,
  });
  const { specs } = createBridge(tools, { registeredTools, loading: "direct" });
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
  const expected = [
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
  expect(discovery.toSorted()).toEqual(["computer.status", "node.list"]);
});
