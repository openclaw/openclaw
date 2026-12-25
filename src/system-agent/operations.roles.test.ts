import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadAgentRole } from "../agents/agent-roles.js";
import { loadAgentIdentityFromWorkspace } from "../agents/identity-file.js";
import {
  createSystemAgentTool,
  type SystemAgentToolDirective,
} from "../agents/tools/system-agent-tool.js";
import { ensureAgentWorkspace } from "../agents/workspace.js";
import { readConfigFileSnapshot } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import * as agentProvenance from "../state/agent-provenance.js";
import { readAgentProvenance } from "../test-utils/agent-provenance.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { listSystemAgentAuditEntriesForTests } from "./audit.test-support.js";
import { describeDelegatedChangePolicyApproval } from "./delegated-change-policy.js";
import {
  describeSystemAgentPersistentOperation,
  executeSystemAgentOperation,
} from "./operations.js";
import type { SystemAgentProposalRef } from "./operator-approval.js";
import { createSystemAgentTestRuntime } from "./system-agent.runtime.test-support.js";

afterEach(() => vi.restoreAllMocks());

const purpose = "Check arithmetic in synthetic order lists.";
const readText = (dir: string, file: string) => fs.readFile(path.join(dir, file), "utf8");
const writeText = (dir: string, file: string, text: string) =>
  fs.writeFile(path.join(dir, file), text);
const expectAbsent = async (file: string) => {
  await expect(fs.access(file)).rejects.toMatchObject({ code: "ENOENT" });
};
function toolPair() {
  const proposalRef: SystemAgentProposalRef = {};
  const directiveRef: { current?: SystemAgentToolDirective } = {};
  const options = { surface: "gateway" as const, proposalRef, directiveRef };
  return {
    directiveRef,
    tool: createSystemAgentTool(options),
    approvedTool: createSystemAgentTool({ ...options, approvalArmed: true }),
  };
}

type State = ReturnType<typeof createSystemAgentTestRuntime> & {
  root: string;
  configPath: string;
  original: string;
};
function withState(run: (state: State) => Promise<void>): Promise<void> {
  return withOpenClawTestState(
    { label: "custodian-roles", layout: "state-only", applyEnv: false },
    async (state) => {
      const root = state.stateDir;
      const { configPath } = state;
      Object.assign(state.envVars, { OPENCLAW_HOME: root, OPENCLAW_WORKSPACE_DIR: undefined });
      state.applyEnv();
      const original = JSON.stringify({
        agents: {
          ownership: "explicit",
          entries: { ambient: { workspace: path.join(root, "ambient") } },
        },
      });
      await fs.writeFile(configPath, original);
      await run({ root, configPath, original, ...createSystemAgentTestRuntime() });
    },
  );
}

async function readConfig(): Promise<OpenClawConfig> {
  const snapshot = await readConfigFileSnapshot();
  expect(snapshot.valid).toBe(true);
  return snapshot.sourceConfig ?? snapshot.config;
}

describe("custodian role creation through persisted configuration", () => {
  const main = {
    tools: { profile: "coding" },
    sandbox: { mode: "all" },
    newSessionPermissionMode: "guarded",
  };
  const restricted = {
    tools: { profile: "minimal", alsoAllow: [], deny: ["read", "exec"] },
    newSessionPermissionMode: "read-only",
  };
  it.each([
    [undefined, undefined, "Default access", {}],
    [undefined, "restricted", "Restricted: no OpenClaw command or file tools", restricted],
    ["writer", undefined, "Default access", {}],
    ["writer", "restricted", "Restricted: no OpenClaw command or file tools", restricted],
    ["writer", "inherit-main", "Same as Main: may include saved credentials", main],
  ] as const)(
    "creates a named agent with role=%s and access=%s only after approval",
    (role, accessPreset, label, expected) =>
      withState(async ({ root, configPath, runtime, lines }) => {
        const original = JSON.stringify({ agents: { ownership: "explicit", entries: { main } } });
        await fs.writeFile(configPath, original);
        const agentId = "qa-writer";
        const workspace = path.join(root, agentId);
        const args = {
          action: "create_agent",
          agentId,
          name: "QA Writer",
          workspace,
          ...(role ? { role } : { purpose }),
          ...(accessPreset ? { accessPreset } : {}),
        };
        const { tool, approvedTool, directiveRef } = toolPair();
        await tool.execute("propose", args);
        expect(await fs.readFile(configPath, "utf8")).toBe(original);
        await approvedTool.execute("approve", { ...args, approved: true });
        const directive = directiveRef.current;
        if (directive?.kind !== "approved-operation") {
          throw new Error("missing approved creation operation");
        }
        const operation = directive.operation;
        const description = describeSystemAgentPersistentOperation(operation);
        expect(description).toContain('name: "QA Writer"');
        expect(description).toContain(label);
        expect(tool.parameters).toMatchObject({ properties: { name: { type: "string" } } });
        expect(await executeSystemAgentOperation(operation, runtime)).toMatchObject({
          applied: false,
        });
        expect(await fs.readFile(configPath, "utf8")).toBe(original);
        await expectAbsent(workspace);
        const result = await executeSystemAgentOperation(operation, runtime, { approved: true });
        expect(result).toMatchObject({ applied: true, agentId });
        const config = await readConfig();
        const entry = config.agents?.entries?.[agentId];
        expect(entry).toMatchObject({
          name: "QA Writer",
          identity: { name: "QA Writer" },
          workspace,
        });
        const { tools, sandbox, newSessionPermissionMode } = entry!;
        expect({ tools, sandbox, newSessionPermissionMode }).toEqual(expected);
        expect(lines.join("\n")).toContain("Created agent QA Writer (qa-writer)");
        if (!role) {
          expect(await readText(workspace, "AGENTS.md")).toContain(purpose);
          expect(description).toContain(`purpose: ${JSON.stringify(purpose)}`);
          if (accessPreset === "restricted") {
            expect(result).toMatchObject({ bootstrapPending: false });
            const identity = await readText(workspace, "IDENTITY.md");
            expect(identity).toContain("QA Writer");
            const bootstrap = path.join(workspace, "BOOTSTRAP.md");
            await expectAbsent(bootstrap);
            await expect(
              ensureAgentWorkspace({ dir: workspace, ensureBootstrapFiles: true }),
            ).resolves.toMatchObject({ bootstrapPending: false });
            await expectAbsent(bootstrap);
            expect(await readText(workspace, "IDENTITY.md")).toBe(identity);
            return;
          }
          expect(result).toMatchObject({ bootstrapPending: true });
          expect(await readText(workspace, "BOOTSTRAP.md")).not.toHaveLength(0);
          expect(await readText(workspace, "IDENTITY.md")).not.toContain("QA Writer");
          await writeText(workspace, "IDENTITY.md", "# Identity\n\n- **Name:** QA Writer\n");
          await fs.unlink(path.join(workspace, "BOOTSTRAP.md"));
          await expect(
            ensureAgentWorkspace({ dir: workspace, ensureBootstrapFiles: true }),
          ).resolves.toMatchObject({ bootstrapPending: false });
          expect(await readText(workspace, "AGENTS.md")).toContain(purpose);
        } else {
          const template = await loadAgentRole(role);
          const identity = { ...template.identity, name: "QA Writer" };
          expect(entry?.identity).toEqual(identity);
          expect(loadAgentIdentityFromWorkspace(workspace)).toMatchObject(identity);
          expect(await readText(workspace, "AGENTS.md")).toBe(template.files["AGENTS.md"]);
        }
      }),
  );

  it("keeps user-authored bootstrap and identity files for a Restricted agent", () =>
    withState(async ({ root, runtime }) => {
      const workspace = path.join(root, "scout");
      await fs.mkdir(workspace);
      const bootstrap = "Ask me about the map.\n";
      const identity = "# Identity\n\n- **Name:** Cartographer\n";
      await writeText(workspace, "BOOTSTRAP.md", bootstrap);
      await writeText(workspace, "IDENTITY.md", identity);
      const result = await executeSystemAgentOperation(
        {
          kind: "create-agent",
          agentId: "scout",
          name: "Scout",
          workspace,
          accessPreset: "restricted",
        },
        runtime,
        { approved: true },
      );
      expect(result).toMatchObject({ applied: true, bootstrapPending: true });
      expect(await readText(workspace, "BOOTSTRAP.md")).toBe(bootstrap);
      expect(await readText(workspace, "IDENTITY.md")).toBe(identity);
    }));

  it("requires exact approval to copy Main's access without Full access consent", () => {
    const op = { kind: "create-agent", agentId: "writer", accessPreset: "inherit-main" } as const;
    expect(describeDelegatedChangePolicyApproval(op, undefined, true)).toBeUndefined();
    expect(describeDelegatedChangePolicyApproval(op)).toContain("Exact approval");
    expect(
      describeDelegatedChangePolicyApproval({ ...op, accessPreset: "restricted" }),
    ).toBeUndefined();
  });

  it("rejects an unknown creation preset", async () => {
    await expect(
      toolPair().tool.execute("unknown", {
        action: "create_agent",
        agentId: "writer",
        accessPreset: "typo",
      }),
    ).rejects.toThrow(/restricted.*inherit-main/);
  });

  it("preserves existing instructions", () =>
    withState(async ({ root, configPath, original, runtime }) => {
      const workspace = path.join(root, "existing");
      await fs.mkdir(workspace);
      const instructions = "# Existing instructions\n\nKeep the operator's workflow.\n";
      await writeText(workspace, "AGENTS.md", instructions);
      await expect(
        executeSystemAgentOperation(
          { kind: "create-agent", agentId: "ledger", workspace, purpose },
          runtime,
          { approved: true },
        ),
      ).rejects.toThrow("Existing AGENTS.md was preserved");
      expect(await readText(workspace, "AGENTS.md")).toBe(instructions);
      expect(await fs.readFile(configPath, "utf8")).toBe(original);
      expect(await fs.readdir(workspace)).toEqual(["AGENTS.md"]);
    }));

  it("creates the approved team with directed delegation and separate role workspaces", () =>
    withState(async ({ root, configPath, original, runtime, lines }) => {
      const workspaceRoot = path.join(root, "team");
      const operation = {
        kind: "create-team" as const,
        coordinatorId: "lead",
        prefix: "docs",
        workspaceRoot,
      };
      const proposal = await executeSystemAgentOperation(operation, runtime);
      expect(proposal).toMatchObject({
        applied: false,
        message: expect.stringContaining("team of 4: chief of staff, researcher, writer, reviewer"),
      });
      expect(await fs.readFile(configPath, "utf8")).toBe(original);
      await expectAbsent(workspaceRoot);

      const result = await executeSystemAgentOperation(operation, runtime, {
        approved: true,
        requesterAgentId: "planner",
      });
      expect(result).toMatchObject({
        applied: true,
        agentId: "docs-lead",
        bootstrapPending: false,
      });
      const config = await readConfig();
      const entries = config.agents?.entries ?? {};
      const members = [
        ["docs-lead", "coordinator"],
        ["docs-researcher", "researcher"],
        ["docs-writer", "writer"],
        ["docs-reviewer", "reviewer"],
      ] as const;
      expect(Object.keys(entries)).toEqual(["ambient", ...members.map(([id]) => id)]);
      for (const [id, role] of members) {
        const workspace = path.join(workspaceRoot, id);
        const template = await loadAgentRole(role);
        expect(entries[id]).toMatchObject({ workspace, identity: template.identity });
        expect(readAgentProvenance(id)).toMatchObject({
          createdVia: "agent",
          creatorAgentId: "planner",
        });
        expect(await readText(workspace, "AGENTS.md")).toBe(template.files["AGENTS.md"]);
        await expectAbsent(path.join(workspace, "BOOTSTRAP.md"));
      }
      expect(entries["docs-lead"]?.subagents).toEqual({
        allowAgents: ["docs-researcher", "docs-writer", "docs-reviewer"],
        delegationMode: "prefer",
      });
      expect(config.agents?.defaults?.systemAgent?.agentId).toBe("docs-lead");
      const confirmation = lines.join("\n");
      expect(confirmation).toContain("docs-lead");
      expect(confirmation).toContain("Agents home");
      expect(confirmation).toContain("agent switcher");
    }));

  it.each(["unfinished-bootstrap", "authority-revoked", "post-commit-first"])(
    "reports and audits retained members after %s blocks the remaining team",
    (failure) =>
      withState(async ({ root, runtime, lines }) => {
        const workspaceRoot = path.join(root, "team");
        const retainedAgentIds =
          failure === "post-commit-first" ? ["coordinator"] : ["coordinator", "researcher"];
        let researcherRecorded = false;
        const recordProvenance = agentProvenance.recordAgentProvenance;
        vi.spyOn(agentProvenance, "recordAgentProvenance").mockImplementation((...args) => {
          if (failure === "post-commit-first" && args[0] === "coordinator") {
            throw new Error("provenance unavailable");
          }
          const result = recordProvenance(...args);
          researcherRecorded ||= args[0] === "researcher";
          return result;
        });
        if (failure === "unfinished-bootstrap") {
          const unfinished = await ensureAgentWorkspace({
            dir: path.join(workspaceRoot, "writer"),
            ensureBootstrapFiles: true,
          });
          expect(unfinished.bootstrapPending).toBe(true);
        }

        const result = await executeSystemAgentOperation(
          { kind: "create-team", workspaceRoot },
          runtime,
          {
            approved: true,
            beforePersistentApply: () => {
              if (failure === "authority-revoked" && researcherRecorded) {
                throw new Error("authority closed");
              }
            },
          },
        );

        expect(result).toMatchObject({ applied: true });
        const config = await readConfig();
        expect(Object.keys(config.agents?.entries ?? {})).toEqual(["ambient", ...retainedAgentIds]);
        const output = lines.join("\n");
        expect(output).toContain("Team creation incomplete");
        for (const id of retainedAgentIds) {
          const workspace = path.join(workspaceRoot, id);
          expect(config.agents?.entries?.[id]?.workspace).toBe(workspace);
          expect(await readText(workspace, "AGENTS.md")).toBe(
            (await loadAgentRole(id)).files["AGENTS.md"],
          );
          expect(output).toContain(id);
        }
        expect(output).toContain(
          failure === "unfinished-bootstrap"
            ? "unfinished bootstrap"
            : failure === "authority-revoked"
              ? "authority closed"
              : "provenance unavailable",
        );
        expect(output).not.toContain("Created team:");
        expect(listSystemAgentAuditEntriesForTests().at(-1)?.value).toMatchObject({
          operation: "agents.createTeam",
          summary: expect.stringContaining("Team creation incomplete"),
          details: { retainedAgentIds },
        });
        await expectAbsent(path.join(workspaceRoot, "reviewer"));
      }),
  );
});
