import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { prepareAgentRunAdmission } from "../agents/admitted-run-context.js";
import { markAgentToolExecutionUnavailable } from "../agents/agent-tool-availability.js";
import { createOperationalRunInstanceRef } from "../agents/operational-run-instance.js";
import {
  getGatewayToolCallerIdentity,
  resolveGatewayToolCallerSteerNarrowed,
} from "../agents/tools/gateway-caller-context.js";
import {
  activateMcpLoopbackClientGrantCapture,
  mintMcpLoopbackClientGrant,
} from "./mcp-grant-store.js";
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
          name: "bash",
          label: "Test tool",
          description: "Capture the caller",
          parameters: Type.Object({}),
          execute: async () => {
            caller = getGatewayToolCallerIdentity();
            return { content: [{ type: "text" as const, text: "ok" }], details: {} };
          },
        },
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
        toolsAllow: ["bash", "github_search"],
        nativeCronCreatorToolAllowlist: ["web_search"],
        nativeWebSearch: {
          backendId: "fixture-cli",
          provider: "fixture",
          model: "selected",
          authProfileId: "fixture:selected",
          tools: ["Search"],
        },
      },
      toolPolicyConfig: { session: { mainKey: "main" } },
      runtimeOwnerToken: runtime().ownerToken,
      admittedRunContext: await admission.admit("gateway", `gateway-${runId}`),
    });
    const captureKey = "capture-caller-tool-policy";
    const capture = activateMcpLoopbackClientGrantCapture({
      token: grant.token,
      captureKey,
      runtimeOwnerToken: runtime().ownerToken,
    });
    if (!capture) {
      throw new Error("Expected the original native grant");
    }
    expect(capture.captureNativeToolAuthority(["web_search"])).toBe(true);
    const payload = await mcp.readOkMcpPayload(
      await mcp.sendLoopbackToolCall({
        token: grant.token,
        name: "bash",
        headers: { "x-openclaw-cli-capture-key": captureKey },
      }),
    );
    expect(payload.result?.isError).toBe(false);
    expect(() => caller?.assertToolAllowed?.("bash")).not.toThrow();
    expect(() => caller?.assertToolAllowed?.("exec")).toThrow(/not allowed/);
    expect(() => caller?.assertToolAllowed?.("web_search")).toThrow(/not allowed/);
    expect(caller?.nativeWebSearch).toEqual({
      backendId: "fixture-cli",
      provider: "fixture",
      model: "selected",
      authProfileId: "fixture:selected",
      tools: ["Search"],
    });
    expect(() => caller?.assertToolAllowed?.("github_search")).toThrow(/not allowed/);
    const hidden = await mcp.readOkMcpPayload(
      await mcp.sendLoopbackToolCall({
        token: grant.token,
        name: "web_search",
        headers: { "x-openclaw-cli-capture-key": captureKey },
      }),
    );
    expect(hidden.result?.isError).toBe(true);
  } finally {
    admission.close();
  }
});

it.each([false, true])(
  "gives served tools the grant's prompt narrowing for chained wakes (narrowed: %s)",
  async (narrowed) => {
    const runId = `run-caller-steer-narrowed-${String(narrowed)}`;
    const admission = prepareAgentRunAdmission({
      cfg: {},
      facts: {
        runId,
        agentId: "main",
        ingress: { kind: "system", boundary: "mcp-http-caller-narrowing-test", state: "present" },
      },
      operationalRunInstance: createOperationalRunInstanceRef(runId),
    });
    let caller: ReturnType<typeof getGatewayToolCallerIdentity>;
    resolveTools.mockResolvedValue(
      mcp.scopedToolFixture(
        [
          {
            name: "plugins",
            label: "Test tool",
            description: "Capture the caller",
            parameters: Type.Object({}),
            execute: async () => {
              caller = getGatewayToolCallerIdentity();
              return { content: [{ type: "text" as const, text: "ok" }], details: {} };
            },
          },
        ],
        "/tmp/caller-steer-narrowed",
      ),
    );
    try {
      const grant = mintMcpLoopbackClientGrant({
        context: { sessionKey: "agent:main:main", agentId: "main", senderIsOwner: true },
        toolPolicyConfig: { session: { mainKey: "main" } },
        runtimeOwnerToken: runtime().ownerToken,
        admittedRunContext: await admission.admit("gateway", `gateway-${runId}`),
        ...(narrowed ? { sessionEventSteerNarrowed: true as const } : {}),
      });
      const captureKey = `capture-caller-steer-narrowed-${String(narrowed)}`;
      mcp.captureGrant(grant.token, captureKey, runtime().ownerToken);
      const payload = await mcp.readOkMcpPayload(
        await mcp.sendLoopbackToolCall({
          token: grant.token,
          name: "plugins",
          headers: { "x-openclaw-cli-capture-key": captureKey },
        }),
      );
      expect(payload.result?.isError).toBe(false);
      expect(caller?.sessionKey).toBe("agent:main:main");
      expect(resolveGatewayToolCallerSteerNarrowed(caller)).toBe(narrowed ? true : undefined);
    } finally {
      admission.close();
    }
  },
);
