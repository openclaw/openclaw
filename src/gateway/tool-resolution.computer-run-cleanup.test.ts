import { beforeEach, expect, it } from "vitest";
import { prepareSystemAgentRunAdmission } from "../agents/admitted-run-context.js";
import { setRuntimeConfigSnapshot } from "../config/io.js";
import { getAgentRunRegistryState } from "../infra/agent-run-registry-state.js";
import { expectCollected } from "../test-utils/retention.js";
import { McpLoopbackToolCache } from "./mcp-http.runtime.js";
import { resolveGatewayScopedTools } from "./tool-resolution.js";

const cfg = { plugins: { enabled: false }, tools: { allow: ["computer"] } };
const runCloseHandlers = () =>
  getAgentRunRegistryState().delegatedAuthorityClosedHandlers?.size ?? 0;

beforeEach(() => setRuntimeConfigSnapshot({}));

it("releases rebuilt MCP tool sets while their run stays open", async () => {
  const admission = prepareSystemAgentRunAdmission(cfg, "computer-rebuilds", "main", "test");
  const admittedRunContext = await admission.admit("embedded");
  const cache = new McpLoopbackToolCache();
  const handlers = runCloseHandlers();
  const rebuilt: WeakRef<object>[] = [];
  // Exit the async frame holding the strong references before asserting collection.
  const buildWeakRefs = async () => {
    const { tools } = await cache.resolve({
      cfg,
      admittedRunContext,
      grantToken: "computer-rebuilds",
      context: {
        sessionKey: "agent:main:computer-rebuilds",
        senderIsOwner: true,
        runId: admittedRunContext.operationalRunInstance.runId,
      },
    });
    expect(tools.map((tool) => tool.name)).toContain("computer");
    const refs = tools.map((tool) => new WeakRef(tool));
    cache.clear();
    return refs;
  };
  try {
    for (let rebuild = 0; rebuild < 3; rebuild += 1) {
      rebuilt.push(...(await buildWeakRefs()));
    }
    expect(runCloseHandlers()).toBe(handlers);
    await expectCollected(...rebuilt);
  } finally {
    admission.close();
  }
});

it("leaves no run-close handler for a build that starts after its run closed", async () => {
  const admission = prepareSystemAgentRunAdmission(cfg, "computer-late", "main", "test");
  const admittedRunContext = await admission.admit("embedded");
  admission.close();
  const handlers = runCloseHandlers();
  await resolveGatewayScopedTools({
    cfg,
    admittedRunContext,
    surface: "loopback",
    sessionKey: "agent:main:computer-late",
    senderIsOwner: true,
    runId: admittedRunContext.operationalRunInstance.runId,
  }).catch(() => undefined);
  expect(runCloseHandlers()).toBe(handlers);
});
