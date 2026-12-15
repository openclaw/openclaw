import { afterEach, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createCodingToolsGatewayCaller } from "./agent-tools.caller.js";
import { resolveConversationCapabilityProfile } from "./conversation-capability-profile.js";
import { createSandboxTestContext } from "./sandbox/test-fixtures.js";
import type { SandboxContext } from "./sandbox/types.js";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";
import { getGatewayToolCallerIdentity } from "./tools/gateway-caller-context.js";

const agentId = "main";
const sessionKey = "agent:main:telegram:direct:peer";

afterEach(() => {
  clearRuntimeConfigSnapshot();
});

// Execute a stub tool through the caller and read back the sessionEventCwd that
// the caller records on the gateway tool-caller identity. That identity value is
// what `captureOperatorToolGatewayContinuationContext` later replays as the
// requester cwd on a settle wake (server-plugin-in-process-authority.ts:131 →
// agent-run-execution-phase.ts requestedCwd), which run-attempt-connection rejects
// for sandboxed Codex runs when it is not the agent workspace.
async function recordedSessionEventCwd(options: {
  sandbox?: SandboxContext;
  cwd?: string;
}): Promise<string | undefined> {
  const config: OpenClawConfig = { agents: { entries: { main: {} } } };
  setRuntimeConfigSnapshot(config);
  const profile = resolveConversationCapabilityProfile({ config, agentId, sessionKey });
  const bind = createCodingToolsGatewayCaller({
    options: { config, ...options },
    agentId,
    sessionKey,
    capabilityProfile: profile,
  });
  let captured: string | undefined;
  const tool = {
    ...createStubTool("sessions_spawn"),
    execute: async () => {
      captured = getGatewayToolCallerIdentity()?.sessionEventCwd;
      return { content: [], details: {} };
    },
  };
  await bind(tool).execute("probe", {});
  return captured;
}

it("omits sessionEventCwd for a workspaceAccess:none sandbox whose cwd is the projected workspace", async () => {
  const projected = "/var/lib/openclaw/sandboxes/proj/workspace";
  const sandbox = createSandboxTestContext({
    overrides: { workspaceAccess: "none", workspaceDir: projected, agentWorkspaceDir: projected },
  });
  await expect(recordedSessionEventCwd({ sandbox, cwd: projected })).resolves.toBeUndefined();
});

it("omits sessionEventCwd for a workspaceAccess:ro sandbox", async () => {
  const projected = "/var/lib/openclaw/sandboxes/proj/workspace";
  const sandbox = createSandboxTestContext({
    overrides: { workspaceAccess: "ro", workspaceDir: projected, agentWorkspaceDir: projected },
  });
  await expect(recordedSessionEventCwd({ sandbox, cwd: projected })).resolves.toBeUndefined();
});

it("still omits sessionEventCwd for a managed-worktree sandbox (precedent #217517)", async () => {
  const projected = "/var/lib/openclaw/sandboxes/proj/project";
  const sandbox = createSandboxTestContext({
    overrides: {
      workspaceAccess: "rw",
      workspaceSource: "managed-worktree",
      workspaceDir: projected,
      agentWorkspaceDir: projected,
    },
  });
  await expect(recordedSessionEventCwd({ sandbox, cwd: projected })).resolves.toBeUndefined();
});

it("records sessionEventCwd for a workspaceAccess:rw sandbox that does not project", async () => {
  const assigned = "/home/user/project";
  const sandbox = createSandboxTestContext({
    overrides: { workspaceAccess: "rw", workspaceDir: assigned, agentWorkspaceDir: assigned },
  });
  await expect(recordedSessionEventCwd({ sandbox, cwd: assigned })).resolves.toBe(assigned);
});

it("records sessionEventCwd when there is no sandbox", async () => {
  const cwd = "/home/user/project";
  await expect(recordedSessionEventCwd({ cwd })).resolves.toBe(cwd);
});
