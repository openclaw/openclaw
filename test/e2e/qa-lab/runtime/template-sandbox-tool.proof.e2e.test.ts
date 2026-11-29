import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { createOpenClawCodingTools } from "../../../../src/agents/agent-tools.js";
import { resolveAttemptWorkspaceSandbox } from "../../../../src/agents/workspace-sandbox.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../../src/config/runtime-snapshot.js";
import type { AgentSandboxConfig } from "../../../../src/config/types.agents-shared.js";
import type { OpenClawConfig } from "../../../../src/config/types.openclaw.js";
import { captureEnv, setTestEnvValue } from "../../../../src/test-utils/env.js";

afterEach(clearRuntimeConfigSnapshot);

// Proof for #207871: inside a real Docker sandbox, the command the old seeded
// AGENTS.md prescribed cannot run, while the in-turn automations tool is the
// surface the new template points at. This exercises the shipped sandbox image
// and the real exec tool, not a mock.
test("the seeded host-CLI command cannot run in the real Docker sandbox", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-template-proof-"));
  const workspaceDir = path.join(root, "workspace");
  const env = captureEnv(["OPENCLAW_STATE_DIR"]);
  let runtimeId: string | undefined;

  await fs.mkdir(path.join(workspaceDir, ".openclaw", "sandbox-skills", "skills"), {
    recursive: true,
  });
  setTestEnvValue("OPENCLAW_STATE_DIR", path.join(root, "state"));

  try {
    const sessionId = randomUUID();
    const sessionKey = `agent:template-proof:qa:${sessionId}`;
    const execPolicy = { host: "auto", security: "full", ask: "off" } as const;
    const sandbox: AgentSandboxConfig = {
      mode: "all",
      backend: "docker",
      scope: "session",
      workspaceAccess: "rw",
      workspaceRoot: path.join(root, "sandboxes"),
      docker: {
        image: process.env.OPENCLAW_SANDBOX_TEST_IMAGE ?? "openclaw-sandbox:trixie-slim",
        containerPrefix: `oc-qa-tpl-${process.pid}-`,
      },
      browser: { enabled: false },
      prune: { idleHours: 0, maxAgeDays: 0 },
    };
    const config: OpenClawConfig = {
      agents: { defaults: { skipBootstrap: true, sandbox } },
      tools: { exec: execPolicy },
    };
    setRuntimeConfigSnapshot(config);
    const workspace = await resolveAttemptWorkspaceSandbox({
      agentId: "template-proof",
      config,
      sessionId,
      sessionKey,
      workspaceDir,
    });
    assert(workspace.sandbox, "expected a provisioned Docker sandbox");
    runtimeId = workspace.sandbox.runtimeId;

    const tools = createOpenClawCodingTools({
      agentId: workspace.sessionAgentId,
      config,
      cwd: workspace.effectiveCwd,
      exec: execPolicy,
      sandbox: workspace.sandbox,
      sessionId,
      sessionKey,
      workspaceDir: workspace.effectiveWorkspace,
    });

    const exec = tools.find((tool) => tool.name === "exec");
    assert(exec, "exec tool missing from sandboxed agent surface");

    // The exact instruction the previous seeded template gave the agent.
    const oldCommand = await exec.execute("template-proof", {
      command: "openclaw automations list --all",
      host: "auto",
      yieldMs: 120_000,
    });
    const oldText = JSON.stringify(oldCommand.details);
    const observations: string[] = [`old template command details: ${oldText}`];
    expect(oldText).toMatch(/not found/);
    expect(oldText).toMatch(/127/);

    // The binaries the old guidance assumed are absent from the sandbox image.
    const binaries = await exec.execute("template-proof", {
      command: 'for b in openclaw node npm; do command -v $b || echo "$b: absent"; done',
      host: "auto",
      yieldMs: 120_000,
    });
    const binaryText = JSON.stringify(binaries.details);
    observations.push(`binary inventory: ${binaryText}`);
    expect(binaryText).toMatch(/openclaw: absent/);
    expect(binaryText).toMatch(/node: absent/);

    // The in-turn tool the new template names is denied by the default sandbox
    // policy, which is why the template has to name the alsoAllow gate.
    const { isToolAllowed, resolveSandboxToolPolicyForAgent } =
      await import("../../../../src/agents/sandbox/tool-policy.js");
    const defaultPolicy = resolveSandboxToolPolicyForAgent(config);
    observations.push(
      `default sandbox policy allows automations: ${isToolAllowed(defaultPolicy, "automations")}`,
    );
    expect(isToolAllowed(defaultPolicy, "automations")).toBe(false);

    // With the gate the template documents, the same policy admits the tool.
    const gatedConfig: OpenClawConfig = {
      ...config,
      tools: { ...config.tools, sandbox: { tools: { alsoAllow: ["automations"] } } },
    };
    const gatedPolicy = resolveSandboxToolPolicyForAgent(gatedConfig);
    observations.push(
      `with alsoAllow, sandbox policy allows automations: ${isToolAllowed(gatedPolicy, "automations")}`,
    );
    await fs.writeFile(
      "/tmp/template-sandbox-tool-proof.txt",
      observations.join("\n") + "\n",
      "utf8",
    );
    expect(isToolAllowed(gatedPolicy, "automations")).toBe(true);
  } finally {
    if (runtimeId) {
      const [{ removeSandboxContainer }, { execDocker }] = await Promise.all([
        import("../../../../src/agents/sandbox/manage.js"),
        import("../../../../src/agents/sandbox/docker.js"),
      ]);
      await removeSandboxContainer(runtimeId);
      await execDocker(["rm", "-f", runtimeId], { allowFailure: true });
    }
    env.restore();
    await fs.rm(root, { recursive: true, force: true });
  }
}, 180_000);
