import { Type } from "typebox";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import type { McpCatalogTool } from "../agents/agent-bundle-mcp-catalog.types.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { prepareMcpAppExtensionRuntime } from "./mcp-app-extension-runtime.js";
import type { GatewayRequestHandlerOptions } from "./server-methods/types.js";
const mocks = vi.hoisted(() => ({
  native: vi.fn(),
  direct: vi.fn(),
  release: vi.fn(),
  prepare: vi.fn(),
  dispose: vi.fn(),
  source: vi.fn(),
  releaseSource: vi.fn(),
  registered: vi.fn(),
  assert: vi.fn(),
  selection: vi.fn(),
  model: vi.fn(),
  retain: vi.fn(),
  releaseAccess: vi.fn(),
  catalog: vi.fn(),
  project: vi.fn(),
  metadata: vi.fn(),
  requiresApproval: vi.fn(),
  approval: vi.fn(),
}));
vi.mock("../agents/agent-bundle-mcp-manager-api.js", () => ({
  acquireSessionMcpRuntime: mocks.direct,
}));
vi.mock("../agents/agent-bundle-mcp-manager-cleanup.js", () => ({
  releaseSessionMcpRuntime: mocks.release,
}));
// mock-isolation: Exercise App approval routing without materializing plugin runtimes.
vi.mock("../agents/agent-bundle-mcp-materialize.js", () => ({
  buildBundleMcpToolsFromCatalog: mocks.project,
}));
vi.mock("../agents/agent-bundle-mcp-runtime-config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/agent-bundle-mcp-runtime-config.js")>()),
  loadSessionMcpConfig: () => ({
    loaded: {
      mcpServers: {
        issues: { type: "http", url: "https://issues.example/mcp", auth: "oauth" },
        docs: { type: "http", url: "https://docs.example/mcp" },
      },
      pluginIdsByServer: { issues: "tracker", docs: "library" },
    },
  }),
}));
vi.mock("../agents/agent-scope.js", () => ({
  resolveAgentDir: () => "/agent",
  resolveAgentWorkspaceDir: () => "/workspace",
}));
vi.mock("../agents/harness/registry.js", () => ({ getRegisteredAgentHarness: mocks.registered }));
vi.mock("../agents/thinking-runtime.js", () => ({ resolveEffectiveAgentRuntime: mocks.selection }));
vi.mock("../agents/sandbox/runtime-status.js", () => ({
  resolveSandboxRuntimeStatus: () => ({ sandboxed: false, sandboxRequired: false }),
}));
vi.mock("../agents/harness/session-preparation.js", () => ({
  prepareAgentHarnessSessionRuntime: mocks.prepare,
}));
// mock-isolation: Each case chooses the approval requirement independently of provider configuration.
vi.mock("../agents/mcp-codex-tool-approval.js", () => ({
  requiresMcpCodexToolApproval: mocks.requiresApproval,
  resolveProjectedMcpCodexToolApprovalMode: () => undefined,
}));
vi.mock("../plugins/current-plugin-metadata-state.js", () => ({
  getGatewayPluginMetadataSnapshot: () => undefined,
}));
// mock-isolation: The fixture catalog supplies its own projected tool identity.
vi.mock("../plugins/tool-metadata.js", () => ({ getPluginToolMeta: mocks.metadata }));
vi.mock("./mcp-app-host-files.js", () => ({ resolveMcpAppRequesterId: () => "alice" }));
// mock-isolation: Approval delivery is external to the runtime owner's authority checks.
vi.mock("./mcp-app-tool-approval.js", () => ({ requestMcpAppToolApproval: mocks.approval }));
vi.mock("./operator-run-authority.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./operator-run-authority.js")>()),
  prepareGatewayOperatorRunAuthority: mocks.source,
}));
vi.mock("./session-resource-tool-policy.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-resource-tool-policy.js")>()),
  resolveSessionResourceToolPolicy: vi.fn(),
}));
vi.mock("./session-row-projection-access.js", () => ({
  getSessionRowProjection: () => ({ sharingTarget: () => ({ entry, storePath: "/store" }) }),
}));
// mock-isolation: App admission uses fixture model selection without native session ownership reads.
vi.mock("./session-utils-model-selection.js", () => ({
  resolveSessionSelectedModelRef: mocks.model,
  resolveSessionSelectedModelRefAsync: async (...args: unknown[]) => mocks.model(...args),
}));
const config = { mcp: { apps: { enabled: true } } };
let entry: { sessionId: string } & Partial<SessionEntry>;
let accessController: AbortController;
function options() {
  return {
    context: { getRuntimeConfig: () => config },
    sessionAccessAuthority: {
      assertCurrent: mocks.assert,
      retain: mocks.retain,
      target: { agentId: "main", sessionKey: "agent:main:app", sessionId: "session" },
    },
  } as unknown as GatewayRequestHandlerOptions;
}
beforeEach(() => {
  vi.resetAllMocks();
  entry = { sessionId: "session", agentRuntimeOverride: "codex" };
  accessController = new AbortController();
  mocks.retain.mockImplementation(() => ({
    signal: accessController.signal,
    assertCurrent: () => accessController.signal.throwIfAborted(),
    release: mocks.releaseAccess,
  }));
  mocks.releaseAccess.mockImplementation(() => accessController.abort(new Error("released")));
  mocks.model.mockReturnValue({ provider: "openai", model: "model" });
  mocks.project.mockReturnValue([]);
  mocks.requiresApproval.mockReturnValue(false);
  mocks.catalog.mockResolvedValue({ version: 1, generatedAt: 1, servers: {}, tools: [] });
  mocks.selection.mockReturnValue("codex");
  mocks.registered.mockReturnValue({
    ownerPluginId: "codex",
    harness: { loadMcpToolCatalog: vi.fn(), acquireMcpAppRuntime: mocks.native },
  });
  mocks.source.mockResolvedValue({ authority: { kind: "fixture" }, release: mocks.releaseSource });
  mocks.prepare.mockResolvedValue({
    preparation: { version: 1, purpose: "mcp-app" },
    dispose: mocks.dispose,
  });
  mocks.native.mockImplementation(async ({ prepareSession }) => {
    await prepareSession();
    return {
      runtime: {
        getCatalog: mocks.catalog,
        assertOwnerCurrent: mocks.assert,
        joinCleanup: async () => {},
      },
      releaseLease: vi.fn(),
    };
  });
});
describe("cold App request admission", () => {
  it("joins an admitted late preparation before disposing setup, source, access and lease", async () => {
    const started = createDeferred();
    const finishSetup = createDeferred();
    const joinLease = vi.fn(async () => {});
    const lease = { runtime: { joinCleanup: joinLease }, releaseLease: vi.fn() };
    mocks.prepare.mockImplementation(async () => {
      started.resolve();
      await finishSetup.promise;
      return { preparation: { version: 1, purpose: "mcp-app" }, dispose: mocks.dispose };
    });
    mocks.native.mockImplementation(async ({ prepareSession }) => {
      void prepareSession().catch(() => {});
      await started.promise;
      return lease;
    });
    let settled = false;
    const pending = prepareMcpAppExtensionRuntime(options()).finally(() => {
      settled = true;
    });
    const rejected = expect(pending).rejects.toThrow("session preparation is closed");
    await started.promise;
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(mocks.dispose).not.toHaveBeenCalled();
    expect(mocks.releaseSource).not.toHaveBeenCalled();
    expect(mocks.releaseAccess).not.toHaveBeenCalled();
    finishSetup.resolve();
    await rejected;
    expect(mocks.dispose).toHaveBeenCalledOnce();
    expect(mocks.releaseSource).toHaveBeenCalledOnce();
    expect(mocks.releaseAccess).toHaveBeenCalledOnce();
    expect(mocks.release).toHaveBeenCalledWith(lease);
    expect(joinLease).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "joins failed setup cleanup and releases every sibling owner (acquireFailed=%s)",
    async (acquireFailed) => {
      const original = new Error("App acquisition failed");
      const cleanup = new Error("Reader cleanup uncertain");
      const finishCleanup = createDeferred();
      const startedCleanup = createDeferred();
      const joinLease = vi.fn(async () => {});
      const lease = { runtime: { joinCleanup: joinLease }, releaseLease: vi.fn() };
      mocks.dispose.mockImplementation(async () => {
        startedCleanup.resolve();
        await finishCleanup.promise;
        throw cleanup;
      });
      mocks.native.mockImplementation(async ({ prepareSession }) => {
        await prepareSession();
        if (acquireFailed) {
          throw original;
        }
        return lease;
      });
      const pending = prepareMcpAppExtensionRuntime(options());
      const rejected = acquireFailed
        ? expect(pending).rejects.toMatchObject({ errors: [original, cleanup] })
        : expect(pending).rejects.toBe(cleanup);
      await startedCleanup.promise;
      expect(mocks.releaseSource).not.toHaveBeenCalled();
      expect(mocks.releaseAccess).not.toHaveBeenCalled();
      finishCleanup.resolve();
      await rejected;
      expect(mocks.releaseSource).toHaveBeenCalledOnce();
      expect(mocks.releaseAccess).toHaveBeenCalledOnce();
      expect(mocks.release).toHaveBeenCalledTimes(acquireFailed ? 0 : 1);
      expect(joinLease).toHaveBeenCalledTimes(acquireFailed ? 0 : 1);
    },
  );

  it("refuses a retained preparation callback after acquisition has closed", async () => {
    let retainedPrepare: (() => Promise<unknown>) | undefined;
    mocks.native.mockImplementation(async ({ prepareSession }) => {
      retainedPrepare = prepareSession;
      await prepareSession();
      return { runtime: { getCatalog: mocks.catalog }, releaseLease: vi.fn() };
    });
    const active = await prepareMcpAppExtensionRuntime(options());
    expect(() => retainedPrepare!()).toThrow("session preparation is closed");
    expect(mocks.prepare).toHaveBeenCalledOnce();
    await active.dispose();
  });

  it.each(["launch", "view"])("keeps live authority through %s tool approval", async (kind) => {
    const tool: McpCatalogTool = {
      serverName: "demo",
      safeServerName: "demo",
      toolName: "show",
      inputSchema: Type.Object({}),
      fallbackDescription: "Show an App",
    };
    mocks.catalog.mockResolvedValue({
      version: 1,
      generatedAt: 1,
      servers: { demo: { pluginId: "demo" } },
      tools: [tool],
    });
    mocks.project.mockReturnValue([{ name: "demo_show" }]);
    mocks.metadata.mockReturnValue({ mcp: { operation: "tool", ...tool } });
    mocks.requiresApproval.mockReturnValue(true);
    const active = await prepareMcpAppExtensionRuntime(options());
    accessController = new AbortController();
    const view = active.retainViewAuthority([tool]);
    const input = { city: "Paris" };
    const assertion =
      kind === "launch"
        ? await active.approveTool(tool, input)
        : await view.prepareToolCall({
            options: options(),
            toolName: tool.toolName,
            input,
            assertCurrent: mocks.assert,
          });
    expect(mocks.approval).toHaveBeenCalledOnce();
    expect(mocks.approval).toHaveBeenCalledWith(
      expect.objectContaining({ serverName: "demo", toolName: "show", input }),
    );
    expect(assertion).toBeTypeOf("function");
    expect(() => assertion?.()).not.toThrow();
    accessController.abort(new Error("revoked"));
    expect(() => assertion?.()).toThrow("revoked");
    view.release();
    await active.dispose();
  });
  it("offers sign-in for missing plugin accounts on a retained App session", async () => {
    mocks.native.mockResolvedValueOnce({
      runtime: { getCatalog: mocks.catalog },
      releaseLease: vi.fn(),
    });
    const active = await prepareMcpAppExtensionRuntime(options());
    try {
      expect(mocks.prepare).not.toHaveBeenCalled();
      expect(await active.canSignInToPlugin("issues")).toBe(true);
      expect(await active.canSignInToPlugin("docs")).toBe(false);
      expect(await active.canSignInToPlugin("unknown")).toBe(false);
    } finally {
      await active.dispose();
    }
  });
  it("selects the current harness before any historical model turn and admits its native setup", async () => {
    const active = await prepareMcpAppExtensionRuntime(options());
    expect(mocks.prepare.mock.calls[0]?.[0]).toMatchObject({
      ownerPluginId: "codex",
      sourceAuthority: { kind: "fixture" },
      input: { senderId: "alice", sessionId: "session" },
    });
    expect(mocks.native).toHaveBeenCalledWith(
      expect.objectContaining({ appRequester: { kind: "gateway-profile", profileId: "alice" } }),
    );
    expect(mocks.direct).not.toHaveBeenCalled();
    expect(mocks.dispose).toHaveBeenCalledOnce();
    expect(mocks.releaseSource).toHaveBeenCalledOnce();
    expect(mocks.retain).toHaveBeenCalledOnce();
    expect(mocks.releaseAccess).toHaveBeenCalledOnce();
    expect(accessController.signal.aborted).toBe(true);
    await active.dispose();
  });
  it.each(["caller", "access"])("cancels native setup when %s authority aborts", async (source) => {
    const caller = new AbortController();
    const request = options();
    request.signal = caller.signal;
    mocks.prepare.mockImplementation(async ({ input }) => {
      (source === "caller" ? caller : accessController).abort(new Error("revoked"));
      input.abortSignal.throwIfAborted();
    });
    await expect(prepareMcpAppExtensionRuntime(request)).rejects.toThrow("revoked");
    expect(mocks.releaseAccess).toHaveBeenCalledOnce();
    expect(mocks.releaseSource).toHaveBeenCalledOnce();
  });
  it("keeps a retained App valid after ordinary turn observations", async () => {
    const active = await prepareMcpAppExtensionRuntime(options());
    accessController = new AbortController();
    const view = active.retainViewAuthority([]);
    entry = { ...entry, agentHarnessId: "previous-harness" };
    expect(active.assertCurrent).not.toThrow();
    expect(view.assertCurrent).not.toThrow();
    expect(mocks.native).toHaveBeenCalledOnce();
    accessController.abort(new Error("view revoked"));
    expect(view.assertCurrent).toThrow("view revoked");
    view.release();
    await active.dispose();
  });
  it.each([{ authProfileOverride: "other-profile" }, { sandboxMode: "off" as const }])(
    "continues to revoke changed authority %j",
    async (change) => {
      const active = await prepareMcpAppExtensionRuntime(options());
      entry = { ...entry, ...change };
      expect(active.assertCurrent).toThrow("runtime selection changed");
      await active.dispose();
    },
  );
  it("does not fall back to a second transport when the selected harness is unavailable", async () => {
    mocks.registered.mockReturnValue(undefined);
    await expect(prepareMcpAppExtensionRuntime(options())).rejects.toThrow(
      "harness is unavailable",
    );
    expect(mocks.direct).not.toHaveBeenCalled();
  });
  it.each([{ acquireMcpAppRuntime: mocks.native }, { loadMcpToolCatalog: vi.fn() }])(
    "does not replace a registered native harness missing an App capability (%j)",
    async (harness) => {
      mocks.registered.mockReturnValue({ ownerPluginId: "codex", harness });
      await expect(prepareMcpAppExtensionRuntime(options())).rejects.toThrow(
        "session harness cannot open MCP Apps",
      );
      expect(mocks.direct).not.toHaveBeenCalled();
      expect(mocks.native).not.toHaveBeenCalled();
      expect(mocks.prepare).not.toHaveBeenCalled();
    },
  );
  it("does not prepare credentials after source authority disappears", async () => {
    mocks.source.mockImplementation(async () => {
      mocks.assert.mockImplementation(() => {
        throw new Error("revoked");
      });
      return { release: mocks.releaseSource };
    });
    await expect(prepareMcpAppExtensionRuntime(options())).rejects.toThrow("revoked");
    expect(mocks.prepare).not.toHaveBeenCalled();
    expect(mocks.releaseSource).toHaveBeenCalledOnce();
  });
});
