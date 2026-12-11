import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { prepareAgentRunAdmission } from "../agents/admitted-run-context.js";
import { markAgentToolExecutionUnavailable } from "../agents/agent-tool-availability.js";
import { createOperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import { getGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { mintMcpLoopbackClientGrant } from "./mcp-grant-store.js";
import * as mcp from "./mcp-http.test-support.js";
import type { resolveGatewayScopedTools } from "./tool-resolution.js";

const resolveTools = vi.hoisted(() => vi.fn<typeof resolveGatewayScopedTools>());
vi.mock("./tool-resolution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./tool-resolution.js")>()),
  resolveGatewayScopedTools: resolveTools,
}));
vi.mock("../config/io.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/io.js")>()),
  getRuntimeConfig: () => ({ session: { mainKey: "main" } }),
}));

const runtime = mcp.useLoopbackServerForTest();

it("lets a served tool re-assert this turn's tool policy through the CLI bridge", async () => {
  const runId = "run-caller-tool-policy";
  const admission = prepareAgentRunAdmission({
    cfg: {},
    facts: {
      runId,
      agentId: "main",
      ingress: { kind: "system", boundary: "mcp-http-caller-tool-policy-test", state: "present" },
    },
    operationalRunInstance: createOperationalRunInstanceRef(runId),
  });
  let caller: ReturnType<typeof getGatewayToolCallerIdentity>;
  resolveTools.mockResolvedValue(
    mcp.scopedToolFixture(
      [
        {
          name: "github_read",
          label: "GitHub read",
          description: "read",
          parameters: Type.Object({}),
          execute: async () => {
            caller = getGatewayToolCallerIdentity();
            return { content: [{ type: "text" as const, text: "ok" }], details: {} };
          },
        },
        mcp.makeMockTool({ name: "bash" }),
        markAgentToolExecutionUnavailable({
          name: "github_search",
          label: "GitHub search",
          description: "search",
          parameters: Type.Object({}),
          execute: async () => ({
            content: [{ type: "text" as const, text: "unavailable" }],
            details: {},
          }),
        }),
      ],
      "/tmp/caller-tool-policy",
    ),
  );
  try {
    const grant = mintMcpLoopbackClientGrant({
      context: {
        sessionKey: "agent:main:main",
        agentId: "main",
        senderIsOwner: true,
        toolsAllow: ["github_read", "github_search", "bash"],
      },
      toolPolicyConfig: { session: { mainKey: "main" } },
      runtimeOwnerToken: runtime().ownerToken,
      admittedRunContext: await admission.admit("gateway", `gateway-${runId}`),
    });
    const captureKey = "capture-caller-tool-policy";
    mcp.captureGrant(grant.token, captureKey, runtime().ownerToken);
    const payload = await mcp.readOkMcpPayload(
      await mcp.sendLoopbackToolCall({
        token: grant.token,
        name: "github_read",
        headers: { "x-openclaw-cli-capture-key": captureKey },
      }),
    );
    expect(payload.result?.isError).toBe(false);
    expect(() => caller?.assertToolAllowed?.("github_read")).not.toThrow();
    expect(() => caller?.assertToolAllowed?.("bash")).not.toThrow();
    expect(() => caller?.assertToolAllowed?.("exec")).toThrow(/not allowed/);
    expect(() => caller?.assertToolAllowed?.("github_search")).toThrow(/not allowed/);
    expect(caller?.assertToolAllowed).toBeTypeOf("function");
  } finally {
    admission.close();
  }
});
