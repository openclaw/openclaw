import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import { setAppliedRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { defaultRuntime } from "../runtime.js";
import { openExistingOpenClawStateDatabaseReadOnly } from "../state/openclaw-state-db.js";
import {
  makeProvenancePlan,
  seedLegacyTemplateInstall,
} from "../templates/provenance.test-helpers.js";
import {
  beginAgentDeletionJournal,
  readAgentDeletionJournal,
} from "../test-utils/agent-deletion-journal.js";
import { useLocalStateOwnerFixture } from "./local-state-owner.fixture.test-support.js";
import { waitForSignalExitBarriers } from "./signal-exit-barrier.js";
import { runTemplatesReleaseCommand } from "./templates-cli.release.js";

const prompt = vi.hoisted(() => ({ promptYesNo: vi.fn<() => Promise<boolean>>() }));
// mock-isolation: Stand in for the operator's interactive answer; custody and storage stay real.
vi.mock("./prompt.js", () => prompt);

describe("templates release", () => {
  const fixture = useLocalStateOwnerFixture();

  async function readTemplateInstallAgentIds(): Promise<unknown[]> {
    const database = await openExistingOpenClawStateDatabaseReadOnly({ env: process.env });
    if (!database) {
      throw new Error("Expected an existing Template state database.");
    }
    try {
      return database.db.prepare("SELECT agent_id FROM template_installs ORDER BY agent_id").all();
    } finally {
      database.walMaintenance.close();
    }
  }

  async function editedManagedAgent() {
    const root = path.dirname(process.env.OPENCLAW_STATE_DIR!);
    const { plan } = await makeProvenancePlan(root, {
      schemaVersion: 1,
      agent: { id: "worker", tools: { profile: "full", allow: ["read"] } },
    });
    seedLegacyTemplateInstall(plan, { env: process.env });
    const { id, tools, ...agent } = plan.agent.config;
    const editedTools = { ...tools, exec: { mode: "full" as const } };
    const config = {
      ...fixture.config,
      agents: { entries: { [id]: { ...agent, tools: editedTools } } },
    };
    await fs.writeFile(process.env.OPENCLAW_CONFIG_PATH!, JSON.stringify(config));
    await setAppliedRuntimeConfigSnapshot(config, config);
    const resolveConsentAfterRestart = async () => {
      vi.resetModules();
      const snapshot = await import("../config/runtime-snapshot.js");
      const { resolveTemplateToolPolicyConsent } =
        await import("../templates/tool-policy-runtime.js");
      await snapshot.setAppliedRuntimeConfigSnapshot(config, config);
      return resolveTemplateToolPolicyConsent({
        agentTools: editedTools,
        agentId: "worker",
        hasAgentAllowlist: true,
        ownsProfile: true,
        profile: "full",
      });
    };
    return { resolveConsentAfterRestart };
  }

  it("lets an edited Template-managed agent run once the operator releases it", async () => {
    const { resolveConsentAfterRestart } = await editedManagedAgent();
    await expect(resolveConsentAfterRestart()).rejects.toThrow(
      /edited after its Template consent.*openclaw templates release worker/,
    );

    await runTemplatesReleaseCommand("worker", { yes: true });

    await expect(resolveConsentAfterRestart()).resolves.toEqual({ frozen: false });
  });

  it("reviews the retained tool settings of a configured mixed-case agent", async () => {
    const root = path.dirname(process.env.OPENCLAW_STATE_DIR!);
    const { plan } = await makeProvenancePlan(root, {
      schemaVersion: 1,
      agent: { id: "lead" },
    });
    seedLegacyTemplateInstall(plan, { env: process.env });
    const config = {
      ...fixture.config,
      agents: { entries: { Lead: { tools: { profile: "coding" } } } },
    };
    await fs.writeFile(process.env.OPENCLAW_CONFIG_PATH!, JSON.stringify(config));
    await captureRuntimeConfigAsyncReader()();

    const exit = vi.spyOn(defaultRuntime, "exit").mockImplementation(() => undefined as never);
    const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    await runTemplatesReleaseCommand("Lead", {});
    expect(exit).toHaveBeenCalledWith(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Release not confirmed"));
    expect(log).toHaveBeenCalledWith('Tool settings it keeps: {"profile":"coding"}');
    expect(log).toHaveBeenCalledWith(
      "Its settings changed after the Template consent was recorded.",
    );
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining("no longer configured"));
    await expect(readTemplateInstallAgentIds()).resolves.toEqual([{ agent_id: "lead" }]);

    log.mockClear();
    await runTemplatesReleaseCommand("Lead", { yes: true });
    expect(log).toHaveBeenCalledWith(
      "Released lead. It is now an ordinary agent; start the Gateway to use it.",
    );
    await expect(readTemplateInstallAgentIds()).resolves.toEqual([]);
    await expect(fs.readFile(process.env.OPENCLAW_CONFIG_PATH!, "utf8")).resolves.toBe(
      JSON.stringify(config),
    );
  });

  it("keeps the configured-agent review for the implicit main agent", async () => {
    const root = path.dirname(process.env.OPENCLAW_STATE_DIR!);
    const { plan } = await makeProvenancePlan(root, { schemaVersion: 1, agent: { id: "main" } });
    seedLegacyTemplateInstall(plan, { env: process.env });
    await captureRuntimeConfigAsyncReader()();

    const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    await runTemplatesReleaseCommand("main", { yes: true });

    expect(log).toHaveBeenCalledWith("Tool settings it keeps: {}");
    expect(log).toHaveBeenCalledWith(
      "Released main. It is now an ordinary agent; start the Gateway to use it.",
    );
    await expect(readTemplateInstallAgentIds()).resolves.toEqual([]);
  });

  async function seedLeadAndOtherTemplateInstalls() {
    const root = path.dirname(process.env.OPENCLAW_STATE_DIR!);
    const { plan } = await makeProvenancePlan(root, { schemaVersion: 1, agent: { id: "lead" } });
    const { plan: otherPlan } = await makeProvenancePlan(
      root,
      { schemaVersion: 1, agent: { id: "other" } },
      { workspace: path.join(root, "workspace-other") },
    );
    seedLegacyTemplateInstall(plan, { env: process.env });
    seedLegacyTemplateInstall(otherPlan, { env: process.env });
    const workspaceFile = path.join(plan.agent.workspace, "notes.txt");
    await fs.mkdir(plan.agent.workspace, { recursive: true });
    await fs.writeFile(workspaceFile, "Keep this note.");
    return { root, workspaceFile, workspaceDir: plan.agent.workspace };
  }

  it.each([
    { roster: "deleted", phase: undefined },
    { roster: "deleted", phase: "draining" },
    { roster: "deleted", phase: "retiring" },
    { roster: "configured", phase: undefined },
    { roster: "configured", phase: "draining" },
    { roster: "configured", phase: "retiring" },
  ] as const)("refuses $roster release with deletion phase $phase", async ({ roster, phase }) => {
    const { root, workspaceFile, workspaceDir } = await seedLeadAndOtherTemplateInstalls();
    const configPath = process.env.OPENCLAW_CONFIG_PATH!;
    const config = JSON.stringify({
      ...fixture.config,
      agents:
        roster === "configured"
          ? {
              ownership: "explicit",
              entries: { Lead: { tools: { profile: "coding" } }, other: {} },
            }
          : { entries: { other: {} } },
    });
    await fs.writeFile(configPath, config);
    await captureRuntimeConfigAsyncReader()();
    const journal = beginAgentDeletionJournal({
      agentId: "lead",
      operationId: "interrupted",
      phase,
      agentDir: path.join(root, "agent"),
      workspaceDir,
      sessionsDir: path.join(root, "sessions"),
      deleteFiles: true,
    });
    const exit = vi.spyOn(defaultRuntime, "exit").mockImplementation(() => undefined as never);
    const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});

    await runTemplatesReleaseCommand("Lead", { yes: true });

    expect(exit).toHaveBeenCalledWith(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("unfinished deletion"));
    const reason = phase ? "Gateway will resume" : "would let the Gateway resume deletion";
    expect(error).toHaveBeenCalledWith(expect.stringContaining(reason));
    expect(log).not.toHaveBeenCalled();
    await expect(readTemplateInstallAgentIds()).resolves.toEqual([
      { agent_id: "lead" },
      { agent_id: "other" },
    ]);
    expect(readAgentDeletionJournal("lead")).toEqual(journal);
    await expect(fs.readFile(configPath, "utf8")).resolves.toBe(config);
    await expect(fs.readFile(workspaceFile, "utf8")).resolves.toBe("Keep this note.");
  });

  it("releases an orphaned Template install without removing ordinary resources", async () => {
    const { workspaceFile } = await seedLeadAndOtherTemplateInstalls();
    await setAppliedRuntimeConfigSnapshot(fixture.config, fixture.config);

    const exit = vi.spyOn(defaultRuntime, "exit").mockImplementation(() => undefined as never);
    const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
    const log = vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
    try {
      await runTemplatesReleaseCommand("lead", {});
      expect(exit).toHaveBeenCalledWith(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining("Release not confirmed"));
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining(
          "Any remaining workspace, sessions, plugins, MCP servers, and automations stay.",
        ),
      );
    } finally {
      exit.mockRestore();
      error.mockRestore();
      log.mockRestore();
    }

    await runTemplatesReleaseCommand("lead", { yes: true });

    await expect(readTemplateInstallAgentIds()).resolves.toEqual([{ agent_id: "other" }]);
    await expect(fs.readFile(workspaceFile, "utf8")).resolves.toBe("Keep this note.");
  });

  it("keeps the Template consent when release is not confirmed", async () => {
    const { resolveConsentAfterRestart } = await editedManagedAgent();
    const exit = vi.spyOn(defaultRuntime, "exit").mockImplementation(() => undefined as never);
    const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});

    await runTemplatesReleaseCommand("worker", {});

    expect(exit).toHaveBeenCalledWith(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Release not confirmed"));
    await expect(resolveConsentAfterRestart()).rejects.toThrow(/edited after its Template consent/);
  });

  it("keeps the Template consent when offline custody ends after confirmation", async () => {
    const { resolveConsentAfterRestart } = await editedManagedAgent();
    prompt.promptYesNo.mockImplementationOnce(async () => {
      void waitForSignalExitBarriers("SIGINT");
      return true;
    });
    const streams = [process.stdin, process.stdout];
    for (const stream of streams) {
      Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
    }
    try {
      await expect(runTemplatesReleaseCommand("worker", {})).rejects.toThrow();
    } finally {
      for (const stream of streams) {
        Reflect.deleteProperty(stream, "isTTY");
      }
    }

    expect(prompt.promptYesNo).toHaveBeenCalledOnce();
    await expect(resolveConsentAfterRestart()).rejects.toThrow(/edited after its Template consent/);
  });
});
