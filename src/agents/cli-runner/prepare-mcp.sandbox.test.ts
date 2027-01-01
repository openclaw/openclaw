import { afterEach, expect, it, vi } from "vitest";
import { intersectSessionEventToolsAllow } from "../../auto-reply/reply/session-event-target.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { exactToolGrant } from "../../shared/tool-grant.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import * as workspaceSandbox from "../workspace-sandbox.js";
import { prepareCliMcpToolProjection } from "./prepare-mcp.js";

afterEach(() => vi.restoreAllMocks());

const cases = [
  { name: "requester opt-out", optOut: true, prepare: false },
  {
    name: "overlapping policies",
    policy: intersectSessionEventToolsAllow(["r*"], ["*ead"]),
    prepare: true,
  },
  { name: "ordinary bash alias", policy: ["bash"], prepare: true },
  { name: "exact exec", policy: exactToolGrant(["exec"]), prepare: true },
  { name: "exact bash", policy: exactToolGrant(["bash"]), prepare: false },
  { name: "concrete CLI names", available: ["bash"], prepare: false },
];

it.each(cases)("uses the CLI sandbox policy for $name", async (scenario) => {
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
      { sessionId: "requester", updatedAt: 1, sandboxMode: scenario.optOut ? "off" : undefined },
    );
    const prepare = vi
      .spyOn(workspaceSandbox, "preparePluginHarnessWorkspace")
      .mockRejectedValue(new Error("sandbox requested"));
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
      const projection = prepareCliMcpToolProjection(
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
          cliToolAvailability: scenario.available && { native: [], openClaw: scenario.available },
          admittedRunContext: await admission.admit("embedded"),
        },
        {
          agentId: "main",
          context: { sessionKey, workspaceDir: state.workspaceDir },
          policySessionKey,
          policyAgentId: "main",
          resources,
          defaultMediatedToolNames: scenario.optOut ? ["read"] : undefined,
          runtimeToolsAllowPolicy: scenario.policy,
          scope: { cfg },
          forGrant: async () => ({}),
          resolvePolicyTools: resolveTools,
          resolveScopedTools: resolveTools,
        },
      );
      if (!scenario.prepare) {
        expect((await projection).preparedSandbox).toBeUndefined();
        expect(prepare).not.toHaveBeenCalled();
      } else {
        await expect(projection).rejects.toThrow("sandbox requested");
      }
    } finally {
      admission.close();
    }
  });
});
