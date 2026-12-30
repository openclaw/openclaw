import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi, type Mock } from "vitest";
import type { AdmittedRunContext } from "../agents/admitted-run-context.js";
import {
  activateMcpLoopbackClientGrantCapture,
  mintMcpLoopbackClientGrant,
  transferMcpLoopbackClientGrant,
  type McpLoopbackRequestContext,
} from "./mcp-grant-store.js";
import { getActiveMcpLoopbackRuntime } from "./mcp-http.loopback-runtime.js";
import { nativeAuthorityWait } from "./mcp-http.native-authority-wait.test-support.js";
import {
  expectMcpResultText,
  expectMcpToolNames,
  makeMessageTool,
  readOkMcpPayload,
  sendLoopbackToolCall,
  startLoopbackServerForTest,
  type MockGatewayScopedTools,
} from "./mcp-http.test-support.js";
import type { resolveGatewayScopedTools } from "./tool-resolution.js";

type RequestScope = { token: string; headers: Record<string, string> };

export function registerNativeAuthorityWaitTests({
  activeAdmission,
  createCliGrant,
  getRuntimeConfigMock,
  getScopedToolsCall,
  resolveGatewayScopedToolsMock,
  sendLoopbackToolsList,
}: {
  activeAdmission: (runId: string) => Promise<AdmittedRunContext>;
  createCliGrant: (
    runId: string,
    options: { context: Partial<McpLoopbackRequestContext>; captureKey: string },
  ) => Promise<{
    token: string;
    capture: Exclude<ReturnType<typeof activateMcpLoopbackClientGrantCapture>, false>;
    scope: RequestScope;
  }>;
  getRuntimeConfigMock: Mock<() => { session: { mainKey: string } }>;
  getScopedToolsCall: (index: number) => Parameters<typeof resolveGatewayScopedTools>[0];
  resolveGatewayScopedToolsMock: Mock<(...args: unknown[]) => Promise<MockGatewayScopedTools>>;
  sendLoopbackToolsList: (params: RequestScope) => Promise<Response>;
}) {
  it("allows native discovery but denies calls until the current turn observes its tools", async () => {
    // Unresolved calls wait (bounded) before the hard reject; keep the bound tiny.
    nativeAuthorityWait.ms = 30;
    getRuntimeConfigMock.mockReturnValue({ session: { mainKey: "main" } });
    const execute = vi.fn(async (nativeTools: readonly string[] | null | undefined) => ({
      content: [{ type: "text", text: JSON.stringify(nativeTools) }],
    }));
    resolveGatewayScopedToolsMock.mockImplementation(async () => {
      const { nativeCronCreatorToolAllowlist } = getScopedToolsCall(
        resolveGatewayScopedToolsMock.mock.calls.length - 1,
      );
      return {
        agentId: "main",
        tools: [makeMessageTool({ execute: () => execute(nativeCronCreatorToolAllowlist) })],
      };
    });
    await startLoopbackServerForTest();
    const { capture, scope: requestScope } = await createCliGrant("run-native-discovery", {
      context: { nativeCronCreatorToolAllowlist: ["read", "exec"] },
      captureKey: "capture-native-discovery",
    });

    expectMcpToolNames(await readOkMcpPayload(await sendLoopbackToolsList(requestScope)), [
      "message",
    ]);
    const response = await sendLoopbackToolCall({ ...requestScope, name: "message" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      error: { code: -32000, message: expect.stringMatching(/retry|wait|initializ/i) },
    });
    expect(execute).not.toHaveBeenCalled();
    expect(capture.captureNativeToolAuthority(["read"])).toBe(true);
    expectMcpResultText(
      await readOkMcpPayload(await sendLoopbackToolCall({ ...requestScope, name: "message" })),
      '["read"]',
    );
    expect(capture.captureNativeToolAuthority([])).toBe(true);
    expectMcpResultText(
      await readOkMcpPayload(await sendLoopbackToolCall({ ...requestScope, name: "message" })),
      "[]",
    );
    expect(capture.captureNativeToolAuthority(null)).toBe(true);
    expect(
      await (await sendLoopbackToolCall({ ...requestScope, name: "message" })).json(),
    ).toMatchObject({
      error: { code: -32000 },
    });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("waits for a concurrent native tool capture instead of rejecting immediately, and scopes tools against the resolved (not stale) allowlist", async () => {
    getRuntimeConfigMock.mockReturnValue({ session: { mainKey: "main" } });
    const execute = vi.fn(async (nativeTools: readonly string[] | null | undefined) => ({
      content: [{ type: "text", text: JSON.stringify(nativeTools) }],
    }));
    resolveGatewayScopedToolsMock.mockImplementation(async () => {
      const { nativeCronCreatorToolAllowlist } = getScopedToolsCall(
        resolveGatewayScopedToolsMock.mock.calls.length - 1,
      );
      return {
        agentId: "main",
        tools: [makeMessageTool({ execute: () => execute(nativeCronCreatorToolAllowlist) })],
      };
    });
    await startLoopbackServerForTest();
    const { capture, scope: requestScope } = await createCliGrant("run-native-wait", {
      context: { nativeCronCreatorToolAllowlist: ["read", "exec"] },
      captureKey: "capture-native-wait",
    });

    // The allowlist is still null (pre-capture) when this fires. Publish the capture
    // only once the request has entered the gateway's bounded wait, so this exercises
    // the wait-then-wake path on every run rather than a scheduling coincidence.
    const enteredWait = new Promise<void>((resolve) => {
      nativeAuthorityWait.onEnter = resolve;
    });
    const callPromise = sendLoopbackToolCall({ ...requestScope, name: "message" });
    await enteredWait;
    expect(execute).not.toHaveBeenCalled();
    expect(capture.captureNativeToolAuthority(["read", "exec"])).toBe(true);

    // A result (not the -32000 timeout fallback) proves the request woke on the capture.
    const payload = await readOkMcpPayload(await callPromise);
    expectMcpResultText(payload, '["read","exec"]');
    // The tool schema itself (not just the later gate) must reflect the
    // freshly captured allowlist — never the null snapshot frozen at auth
    // time before the wait began.
    expect(
      getScopedToolsCall(resolveGatewayScopedToolsMock.mock.calls.length - 1)
        .nativeCronCreatorToolAllowlist,
    ).toEqual(["read", "exec"]);
  });

  it("rejects a waiting call whose bearer was taken over by a successor turn before the wait", async () => {
    const cfg = { session: { mainKey: "main" } };
    getRuntimeConfigMock.mockReturnValue(cfg);
    const execute = vi.fn(async () => ({ content: [{ type: "text", text: "ran" }] }));
    resolveGatewayScopedToolsMock.mockImplementation(async () => ({
      agentId: "main",
      tools: [makeMessageTool({ execute })],
    }));
    await startLoopbackServerForTest();
    const { token, scope: requestScope } = await createCliGrant("run-turn-a", {
      context: { nativeCronCreatorToolAllowlist: ["read", "exec"] },
      captureKey: "capture-warm-reuse",
    });
    const runtime = expectDefined(getActiveMcpLoopbackRuntime(), "active MCP loopback runtime");
    const admissionForSuccessor = await activeAdmission("run-turn-b");
    // Warm turns reuse the child's bearer and capture key. Land the successor on
    // turn A's token once the request has been authenticated, so the request
    // resolves turn A's pending (null) allowlist, then finds turn B on the token.
    getRuntimeConfigMock.mockImplementationOnce(() => {
      const successor = mintMcpLoopbackClientGrant({
        context: {
          sessionKey: "agent:main:main",
          senderIsOwner: true,
          nativeCronCreatorToolAllowlist: ["read", "exec"],
        },
        runtimeOwnerToken: runtime.ownerToken,
        admittedRunContext: admissionForSuccessor,
        toolPolicyConfig: cfg,
      });
      transferMcpLoopbackClientGrant({
        sourceToken: successor.token,
        targetToken: token,
        runtimeOwnerToken: runtime.ownerToken,
      });
      const successorCapture = activateMcpLoopbackClientGrantCapture({
        token,
        runtimeOwnerToken: runtime.ownerToken,
        captureKey: "capture-warm-reuse",
      });
      if (!successorCapture) {
        throw new Error("expected the successor turn to activate its capture");
      }
      successorCapture.captureNativeToolAuthority(["exec"]);
      return cfg;
    });

    const response = await sendLoopbackToolCall({ ...requestScope, name: "message" });
    expect(response.status).toBe(401);
    expect(execute).not.toHaveBeenCalled();
    expect(resolveGatewayScopedToolsMock).not.toHaveBeenCalled();
  });

  it("still hard-rejects with the original error once the wait times out with nothing resolved", async () => {
    getRuntimeConfigMock.mockReturnValue({ session: { mainKey: "main" } });
    nativeAuthorityWait.ms = 30;
    await startLoopbackServerForTest();
    const { scope: requestScope } = await createCliGrant("run-native-timeout-fallback", {
      context: { nativeCronCreatorToolAllowlist: ["read", "exec"] },
      captureKey: "capture-native-timeout-fallback",
    });

    // Nothing ever calls captureNativeToolAuthority for this grant. The
    // request must still resolve (not hang) and land on the exact original
    // hard-reject, byte for byte.
    const response = await sendLoopbackToolCall({ ...requestScope, name: "message" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      error: {
        code: -32000,
        message:
          "Native tool authority is not initialized. Retry after native startup, or start a fresh session; no tool action was taken.",
      },
    });
  });
}
