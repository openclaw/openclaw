import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import * as workspaceSandbox from "../workspace-sandbox.js";
import { prepareCliMcpToolProjection } from "./prepare-mcp.js";

afterEach(() => vi.restoreAllMocks());

it("uses the policy session's sandbox opt-out for an independent run session", async () => {
  await withOpenClawTestState({ label: "mcp-policy-sandbox" }, async (state) => {
    const sessionKey = "agent:main:direct:execution";
    const policySessionKey = "agent:main:direct:requester";
    const cfg: OpenClawConfig = { agents: { defaults: { sandbox: { mode: "all" } } } };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const sessionEntry = { sessionId: "execution", updatedAt: 1 };
    await replaceSessionEntry({ agentId: "main", sessionKey, env: state.env }, sessionEntry);
    await replaceSessionEntry(
      { agentId: "main", sessionKey: policySessionKey, env: state.env },
      { sessionId: "requester", updatedAt: 1, sandboxMode: "off" },
    );
    const prepare = vi
      .spyOn(workspaceSandbox, "preparePluginHarnessWorkspace")
      .mockRejectedValue(new Error("unexpected sandbox provisioning"));
    const admission = prepareSystemAgentRunAdmission(cfg, "mcp-policy", "main", "mcp-test");
    using resources = new DisposableStack();
    try {
      const resolveTools: Parameters<
        typeof prepareCliMcpToolProjection
      >[1]["resolveScopedTools"] = async () => ({
        agentId: "main",
        workspaceDir: state.workspaceDir,
        tools: [],
        toolSchema: [],
        sessionFacts: undefined,
        reusable: true,
      });
      const result = await prepareCliMcpToolProjection(
        {
          provider: "claude-cli",
          model: "claude-sonnet-4-6",
          agentId: "main",
          runId: "mcp-policy",
          sessionId: sessionEntry.sessionId,
          sessionKey,
          sessionEntry,
          sessionFile: "unused.jsonl",
          workspaceDir: state.workspaceDir,
          prompt: "test",
          timeoutMs: 5000,
          config: cfg,
          admittedRunContext: await admission.admit("embedded"),
        },
        {
          agentId: "main",
          context: { sessionKey, workspaceDir: state.workspaceDir },
          policySessionKey,
          policyAgentId: "main",
          resources,
          defaultMediatedToolNames: ["read"],
          scope: { cfg },
          forGrant: async () => ({}),
          resolvePolicyTools: resolveTools,
          resolveScopedTools: resolveTools,
        },
      );
      expect(result.preparedSandbox).toBeUndefined();
      expect(prepare).not.toHaveBeenCalled();
    } finally {
      admission.close();
    }
  });
});
