// Codex tests cover attempt context plugin behavior.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  embeddedAgentLog,
  type EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  clearMemoryPluginState,
  registerMemoryCapability,
} from "openclaw/plugin-sdk/memory-host-core";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCodexOpenClawPromptContext,
  prepareCodexWatchedSessionsContext,
  buildCodexSystemPromptReport,
  readContextEngineThreadBootstrapProjection,
  readMirroredSessionHistoryMessages,
  resolveContextEngineBootstrapProjectionDecision,
} from "./attempt-context.js";
import { buildCodexWorkspaceBootstrapContext } from "./attempt-workspace-context.js";
import type { CodexDynamicToolFunctionSpec, CodexDynamicToolSpec } from "./protocol.js";
import type { CodexAppServerContextEngineBinding } from "./session-binding.js";
import * as fingerprints from "./thread-fingerprints.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
type WorkspaceOptions = Parameters<typeof buildCodexWorkspaceBootstrapContext>[0];
function makeTool(
  name: string,
  overrides: Partial<CodexDynamicToolFunctionSpec> = {},
): CodexDynamicToolFunctionSpec {
  return {
    type: "function",
    name,
    description: name,
    inputSchema: { type: "object" },
    ...overrides,
  };
}
const memoryTools = ["memory_search", "memory_get"].map((name) => makeTool(name));
function namespace(tool: CodexDynamicToolFunctionSpec): CodexDynamicToolSpec {
  return { type: "namespace", name: "openclaw", description: "", tools: [tool] };
}

function workspaceContext(
  workspaceDir: string,
  options: Partial<Omit<WorkspaceOptions, "params">> = {},
  params: Partial<EmbeddedRunAttemptParams> = {},
) {
  return buildCodexWorkspaceBootstrapContext({
    params: {
      sessionId: "session-1",
      sessionKey: "agent:main:session-1",
      config: { agents: { defaults: { workspace: workspaceDir } } },
      ...params,
    } as EmbeddedRunAttemptParams,
    resolvedWorkspace: workspaceDir,
    effectiveWorkspace: workspaceDir,
    sessionKey: "agent:main:session-1",
    sessionAgentId: "main",
    tools: memoryTools,
    ringZeroActive: false,
    ...options,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  clearMemoryPluginState();
});

describe("Codex app-server attempt context", () => {
  it("treats missing mirrored session history as empty without hook warning", async () => {
    const warn = vi.spyOn(embeddedAgentLog, "warn").mockImplementation(() => undefined);
    const sessionFile = path.join(tempDirs.make("codex-attempt-context-history-"), "session.jsonl");
    await expect(
      readMirroredSessionHistoryMessages({
        sessionFile,
        sessionId: "codex-session",
        sessionKey: "codex-session",
      }),
    ).resolves.toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("reports native AGENTS.md status without reading deferred Codex tool schemas", () => {
    let deferredSchemaReads = 0;
    const tools = [
      makeTool("message", {
        description: "Send a message.",
        inputSchema: {
          type: "object",
          properties: {
            text: { type: "string" },
          },
        },
      }),
      namespace(
        makeTool("web_search", {
          description: "Search the web.",
          inputSchema: {
            type: "object",
            get properties() {
              deferredSchemaReads += 1;
              return { query: { type: "string" } };
            },
          },
          deferLoading: true,
        }),
      ),
    ];

    const reportParams: Parameters<typeof buildCodexSystemPromptReport>[0] = {
      attempt: {
        sessionId: "session-1",
        provider: "codex",
        modelId: "gpt-5.4-codex",
      } as EmbeddedRunAttemptParams,
      sessionKey: "agent:main:session-1",
      workspaceDir: path.join("tmp", "workspace"),
      developerInstructions: "test developer instructions",
      workspaceBootstrapContext: {
        bootstrapFiles: [
          {
            name: "AGENTS.md",
            path: "/workspace/AGENTS.md",
            content: "native instructions",
            missing: false,
            origin: { kind: "agent-workspace", rootPath: "/workspace" },
          },
        ],
        contextFiles: [],
        promptContextFiles: [],
      },
      skillsPrompt: "",
      tools,
    };
    const report = buildCodexSystemPromptReport(reportParams);

    expect(report.source).toBe("run");
    expect(report.provider).toBe("codex");
    expect(report.model).toBe("gpt-5.4-codex");
    expect(report.systemPrompt.chars).toBeGreaterThan(0);
    expect(report.systemPrompt.hash).toMatch(/^[a-f0-9]{64}$/u);
    expect(report.skills.hash).toMatch(/^[a-f0-9]{64}$/u);

    const message = report.tools.entries.find((tool) => tool.name === "message");
    const webSearch = report.tools.deferred?.entries.find((tool) => tool.name === "web_search");
    expect(message?.schemaChars).toBeGreaterThan(0);
    expect(message?.summaryHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(message?.schemaHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(report.tools.entries.map((tool) => tool.name)).toEqual(["message"]);
    expect(webSearch).toMatchObject({ source: "openclaw", sourceName: "core" });
    expect(webSearch?.schemaChars).toBeGreaterThan(0);
    expect(report.tools.deferred?.schemaChars).toBe(webSearch?.schemaChars);
    expect(report.tools.schemaChars).toBe(message?.schemaChars);
    expect(buildCodexSystemPromptReport(reportParams).tools.deferred).toEqual(
      report.tools.deferred,
    );
    expect(deferredSchemaReads).toBe(1);
    expect(report.injectedWorkspaceFiles).toMatchObject([
      {
        origin: { kind: "agent-workspace", rootPath: "/workspace" },
        injectionStatus: "native_unverified",
        injectedChars: null,
        truncated: null,
      },
    ]);

    // Codex's recorded base instructions and AGENTS.md fragment count toward the prompt.
    const nativeText = "# Parent rules\n\nnative instructions\n";
    const fragment = `# AGENTS.md instructions for /workspace\n\n<INSTRUCTIONS>\n${nativeText}\n</INSTRUCTIONS>`;
    const native = buildCodexSystemPromptReport({
      ...reportParams,
      nativeModelContext: {
        baseInstructions: "base policy",
        agentsMd: { directory: "/workspace", text: nativeText },
      },
    });
    const ownChars = reportParams.developerInstructions.length + "base policy".length;
    expect(native.systemPrompt).toMatchObject({
      chars: ownChars + fragment.length,
      projectContextChars: fragment.length,
      nonProjectContextChars: ownChars,
    });
    const agentsChars = "native instructions".length;
    expect(native.injectedWorkspaceFiles).toEqual([
      expect.objectContaining({
        rawChars: agentsChars,
        injectedChars: agentsChars,
        truncated: false,
      }),
    ]);
    expect(native.injectedWorkspaceFiles[0]).not.toHaveProperty("injectionStatus");

    // Base text taken from configuration rather than the loaded thread is marked estimated.
    const estimated = buildCodexSystemPromptReport({
      ...reportParams,
      nativeModelContext: { baseInstructions: "base policy", baseInstructionsEstimated: true },
    });
    expect(estimated.systemPrompt.estimatedChars).toBe("base policy".length);
    expect(native.systemPrompt).not.toHaveProperty("estimatedChars");

    // Codex recorded no AGENTS.md: confirmed absent, not unknown.
    const absent = buildCodexSystemPromptReport({
      ...reportParams,
      nativeModelContext: { agentsMd: { directory: null, text: null } },
    });
    expect(absent.systemPrompt.chars).toBe(reportParams.developerInstructions.length);
    expect(absent.injectedWorkspaceFiles[0]).toMatchObject({ injectedChars: 0, truncated: false });

    // Content Codex did not record (edited since, or truncated) stays unverified.
    const stale = buildCodexSystemPromptReport({
      ...reportParams,
      nativeModelContext: { agentsMd: { directory: "/workspace", text: "older rules" } },
    });
    expect(stale.injectedWorkspaceFiles[0]).toMatchObject({
      injectionStatus: "native_unverified",
      injectedChars: null,
    });
  });

  it("reuses each Codex definition hash until its schema JSON changes", () => {
    const stabilize = vi.spyOn(fingerprints, "stabilizeJsonValue");
    const frozen = Object.freeze({
      type: "object",
      properties: Object.freeze({ query: Object.freeze({ type: "string" }) }),
    });
    const mutable = { type: "object", properties: { query: { type: "string" } } };
    const shallow = Object.freeze(mutable);
    const tool = makeTool("search", { inputSchema: frozen });
    const otherTool = makeTool("lookup", { inputSchema: shallow });
    const params: Parameters<typeof buildCodexSystemPromptReport>[0] = {
      attempt: { sessionId: "report" } as EmbeddedRunAttemptParams,
      sessionKey: "agent:main:report",
      workspaceDir: "/workspace",
      developerInstructions: "instructions",
      workspaceBootstrapContext: { bootstrapFiles: [], contextFiles: [], promptContextFiles: [] },
      skillsPrompt: "",
      tools: [tool],
    };
    const report = () => buildCodexSystemPromptReport(params).tools.entries[0];
    const expectedHash = (type: string) =>
      createHash("sha256")
        .update(`{"properties":{"query":{"type":"${type}"}},"type":"object"}`)
        .digest("hex");
    expect(report()?.schemaHash).toBe(expectedHash("string"));
    expect(report()?.schemaHash).toBe(expectedHash("string"));
    params.tools = [otherTool];
    expect(report()?.schemaHash).toBe(expectedHash("string"));
    mutable.properties.query.type = "integer";
    expect(report()?.schemaHash).toBe(expectedHash("integer"));
    params.tools = [tool];
    expect(report()?.schemaHash).toBe(expectedHash("string"));
    const replacement = Object.freeze({
      type: "object",
      properties: Object.freeze({ query: Object.freeze({ type: "boolean" }) }),
    });
    tool.inputSchema = replacement;
    expect(report()?.schemaHash).toBe(expectedHash("boolean"));
    params.tools = [otherTool];
    expect(report()?.schemaHash).toBe(expectedHash("integer"));
    params.tools = [tool];
    expect(report()?.schemaHash).toBe(expectedHash("boolean"));
    expect(stabilize.mock.calls.filter(([schema]) => schema === frozen)).toHaveLength(1);
    expect(stabilize.mock.calls.filter(([schema]) => schema === shallow)).toHaveLength(2);
    expect(stabilize.mock.calls.filter(([schema]) => schema === replacement)).toHaveLength(1);
  });

  it("keeps MEMORY.md injected when sandbox effective workspace differs", async () => {
    const workspaceDir = tempDirs.make("codex-memory-workspace-");
    const sandboxWorkspaceDir = tempDirs.make("codex-memory-sandbox-");
    const memorySummary = "Sandboxed turns need bounded memory fallback.";
    await fs.writeFile(path.join(workspaceDir, "MEMORY.md"), memorySummary);

    const context = await workspaceContext(workspaceDir, {
      effectiveWorkspace: sandboxWorkspaceDir,
    });

    expect(context.memoryReferenceFiles).toEqual([]);
    expect(context.promptContext).toContain(memorySummary);
    expect(context.memoryToolRouted).toBe(false);
  });

  it.each([
    { name: "deferred native tools", lightweight: false },
    { name: "lightweight cron", lightweight: true },
  ])(
    "filters provider guidance independently of workspace routing: $name",
    async ({ lightweight }) => {
      const workspaceDir = tempDirs.make("codex-provider-prompt-");
      const promptBuilder = vi.fn(({ availableTools }: { availableTools: Set<string> }) =>
        availableTools.has("knowledge_lookup") ? ["Recall using knowledge_lookup."] : [],
      );
      registerMemoryCapability("knowledge", { promptBuilder });
      const context = await workspaceContext(
        workspaceDir,
        {
          effectiveWorkspace: path.join(workspaceDir, "sandbox"),
          tools: [
            namespace(
              makeTool("knowledge_lookup", { description: "Look up memory", deferLoading: true }),
            ),
          ],
          sandboxed: true,
        },
        lightweight ? { bootstrapContextMode: "lightweight", bootstrapContextRunKind: "cron" } : {},
      );
      expect(context.memoryToolRouted).toBe(false);
      expect(context.memoryToolNames).toEqual([]);
      expect(context.memoryInstructions).toBe(
        !lightweight ? "Recall using knowledge_lookup." : undefined,
      );
      if (lightweight) {
        expect(promptBuilder).not.toHaveBeenCalled();
      } else {
        expect(promptBuilder).toHaveBeenCalledWith(
          expect.objectContaining({
            agentId: "main",
            agentSessionKey: "agent:main:session-1",
            sandboxed: true,
            availableTools: new Set(["knowledge_lookup"]),
          }),
        );
      }
    },
  );

  it("inherits agent workspace instructions when Codex executes in another folder", async () => {
    const workspaceDir = tempDirs.make("codex-agent-workspace-");
    const executionDir = tempDirs.make("codex-execution-workspace-");
    await fs.writeFile(path.join(workspaceDir, "AGENTS.md"), "Canonical agent instructions");
    await fs.writeFile(path.join(workspaceDir, "SOUL.md"), "Canonical agent soul");
    await fs.writeFile(path.join(workspaceDir, "MEMORY.md"), "Canonical agent memory");
    await fs.writeFile(path.join(executionDir, "AGENTS.md"), "Execution project instructions");

    const context = await workspaceContext(workspaceDir, {
      executionWorkspace: executionDir,
      effectiveWorkspace: executionDir,
    });

    expect(context.threadDeveloperInstructions).toContain("Canonical agent instructions");
    expect(context.threadDeveloperInstructions).toContain("OpenClaw Agent Workspace Instructions");
    expect(context.threadDeveloperInstructions).toContain(path.join(workspaceDir, "AGENTS.md"));
    expect(context.threadDeveloperInstructions).not.toContain("Canonical agent soul");
    expect(context.threadDeveloperInstructions).not.toContain("Execution project instructions");
    expect(context.threadDeveloperInstructions).not.toContain(path.join(executionDir, "AGENTS.md"));
    expect(context.sharedPersonaInstructions).toContain("Canonical agent soul");
    expect(context.sharedPersonaInstructions).not.toContain("Canonical agent instructions");
    expect(context.memoryToolRouted).toBe(true);
    expect(context.promptContext).toBeUndefined();
  });

  it("injects source workspace rules into restricted sandbox turns", async () => {
    const workspace = tempDirs.make("codex-source-rules-");
    const sandbox = tempDirs.make("codex-sandbox-rules-");
    await fs.writeFile(path.join(workspace, "AGENTS.md"), "Source operating rules.");
    await fs.writeFile(path.join(sandbox, "AGENTS.md"), "Sandbox decoy rules.");
    for (const restricted of [true, false]) {
      const context = await workspaceContext(
        workspace,
        { effectiveWorkspace: sandbox, sandboxed: true, tools: [] },
        { pluginHarnessToolPolicyRestricted: restricted },
      );
      expect(context.threadDeveloperInstructions ?? "").not.toContain("Sandbox decoy rules.");
      expect(context.promptContext ?? "").not.toContain("Source operating rules.");
      expect(context.threadDeveloperInstructionFiles).toEqual(
        restricted
          ? [{ path: path.join(sandbox, "AGENTS.md"), content: "Source operating rules." }]
          : [],
      );
      if (restricted) {
        expect(context.threadDeveloperInstructions).toContain("Source operating rules.");
      } else {
        expect(context.threadDeveloperInstructions).toBeUndefined();
      }
    }
  });

  it("carries workspace AGENTS.md as developer instructions when host execution is required", async () => {
    const workspaceDir = tempDirs.make("codex-host-exec-agents-");
    const instructions = "Host-execution workspace operating rules.";
    await fs.writeFile(path.join(workspaceDir, "AGENTS.md"), instructions);

    for (const hostExecutionRequired of [true, false]) {
      const context = await workspaceContext(
        workspaceDir,
        {},
        {
          hostCapabilities: {
            preparedEnvironment: () => ({
              hostExecutionRequired,
              managedLocalIdentity: hostExecutionRequired,
              credentialScrubEnv: {},
              localIdentityEnv: {},
            }),
          } as EmbeddedRunAttemptParams["hostCapabilities"],
        },
      );

      expect(context.promptContext ?? "").not.toContain(instructions);
      if (hostExecutionRequired) {
        expect(context.threadDeveloperInstructions).toContain(instructions);
        expect(context.threadDeveloperInstructions).toContain(
          "OpenClaw Agent Workspace Instructions",
        );
        expect(context.threadDeveloperInstructionFiles).toEqual([
          { path: path.join(workspaceDir, "AGENTS.md"), content: instructions },
        ]);
        const report = buildCodexSystemPromptReport({
          attempt: {
            sessionId: "session-1",
            provider: "codex",
            modelId: "gpt-5.4-codex",
          } as EmbeddedRunAttemptParams,
          sessionKey: "agent:main:session-1",
          workspaceDir,
          developerInstructions: context.threadDeveloperInstructions ?? "",
          workspaceBootstrapContext: context,
          skillsPrompt: "",
          tools: [],
        });
        expect(report.injectedWorkspaceFiles).toContainEqual(
          expect.objectContaining({
            name: "AGENTS.md",
            missing: false,
            rawChars: instructions.length,
            injectedChars: instructions.length,
            truncated: false,
          }),
        );
      } else {
        expect(context.threadDeveloperInstructions).toBeUndefined();
        expect(context.threadDeveloperInstructionFiles).toEqual([]);
      }
    }
  });

  it.each([
    {
      name: "ring-zero",
      ringZeroActive: true,
      overrides: { toolsAllow: ["openclaw"] },
    },
    {
      name: "tool-disabled",
      ringZeroActive: false,
      overrides: { disableTools: true },
    },
    {
      name: "lightweight bootstrap",
      ringZeroActive: false,
      overrides: { bootstrapContextMode: "lightweight" as const },
    },
    {
      name: "message-only source reply",
      ringZeroActive: false,
      overrides: {
        toolsAllow: ["message"],
        sourceReplyDeliveryMode: "message_tool_only" as const,
      },
    },
  ])(
    "suppresses host-execution AGENTS.md carrier during $name turns",
    async ({ ringZeroActive, overrides }) => {
      const workspaceDir = tempDirs.make("codex-host-exec-suppressed-");
      await fs.writeFile(path.join(workspaceDir, "AGENTS.md"), "Suppressed workspace rules.");

      const context = await workspaceContext(
        workspaceDir,
        { ringZeroActive, tools: [] },
        {
          ...overrides,
          hostCapabilities: {
            preparedEnvironment: () => ({
              hostExecutionRequired: true,
              managedLocalIdentity: true,
              credentialScrubEnv: {},
              localIdentityEnv: {},
            }),
          } as EmbeddedRunAttemptParams["hostCapabilities"],
        },
      );

      expect(context.threadDeveloperInstructions).toBeUndefined();
      expect(context.threadDeveloperInstructionFiles).toEqual([]);
    },
  );

  it("keeps ambient workspace instructions out of overlapping ring-zero restrictions", async () => {
    const workspaceDir = tempDirs.make("codex-ring-zero-workspace-");
    const executionDir = tempDirs.make("codex-ring-zero-execution-");
    await fs.writeFile(path.join(workspaceDir, "AGENTS.md"), "Ambient workspace instructions");

    const context = await workspaceContext(
      workspaceDir,
      {
        agentWorkspaceDeveloperInstructions: "Saved ordinary thread instructions",
        executionWorkspace: executionDir,
        effectiveWorkspace: executionDir,
        sessionKey: "agent:openclaw:session-1",
        sessionAgentId: "openclaw",
        tools: [],
        ringZeroActive: true,
      },
      {
        sessionKey: "agent:openclaw:session-1",
        toolsAllow: ["openclaw"],
        pluginHarnessToolPolicyRestricted: true,
      },
    );

    expect(context.threadDeveloperInstructions).toBeUndefined();
    expect(context.threadDeveloperInstructionFiles).toEqual([]);
  });

  it.each([
    {
      name: "ring-zero",
      ringZeroActive: true,
      inheritedWorkspace: true,
      overrides: { toolsAllow: ["openclaw"], pluginHarnessToolPolicyRestricted: true },
    },
    {
      name: "message-only restricted",
      ringZeroActive: false,
      inheritedWorkspace: false,
      overrides: {
        pluginHarnessToolPolicyRestricted: true,
        toolsAllow: ["message"],
        sourceReplyDeliveryMode: "message_tool_only" as const,
      },
    },
  ])(
    "keeps saved workspace instructions suppressed after $name bootstrap failure",
    async (entry) => {
      const bootstrapRuntime = await import("openclaw/plugin-sdk/agent-harness-runtime");
      const failure = new Error("synthetic workspace bootstrap failure");
      const load = vi
        .spyOn(bootstrapRuntime, "prepareAgentWorkspaceContext")
        .mockRejectedValueOnce(failure);
      vi.spyOn(embeddedAgentLog, "warn").mockImplementation(() => undefined);
      const workspaceDir = path.join(os.tmpdir(), "codex-suppressed-bootstrap-workspace");
      const executionDir = entry.inheritedWorkspace
        ? path.join(workspaceDir, "execution")
        : workspaceDir;

      const context = await workspaceContext(
        workspaceDir,
        {
          agentWorkspaceDeveloperInstructions: "Saved ordinary thread instructions",
          executionWorkspace: executionDir,
          effectiveWorkspace: executionDir,
          tools: [],
          ringZeroActive: entry.ringZeroActive,
        },
        entry.overrides,
      );

      expect(load).toHaveBeenCalledOnce();
      expect(context.threadDeveloperInstructions).toBeUndefined();
      expect(context.bootstrapFiles).toEqual([]);
    },
  );

  it("reads and compares thread-bootstrap context-engine projections", () => {
    const projection = readContextEngineThreadBootstrapProjection({
      mode: "thread_bootstrap",
      epoch: " epoch-1 ",
      fingerprint: " fingerprint-1 ",
    });
    expect(projection).toEqual({
      mode: "thread_bootstrap",
      epoch: "epoch-1",
      fingerprint: "fingerprint-1",
    });

    const expectedBinding = {
      schemaVersion: 1,
      engineId: "lossless",
      policyFingerprint: "policy-v1",
      projection: {
        schemaVersion: 1,
        mode: "thread_bootstrap",
        epoch: "epoch-1",
        fingerprint: "fingerprint-1",
      },
    } satisfies CodexAppServerContextEngineBinding;
    expect(
      resolveContextEngineBootstrapProjectionDecision({
        startupBinding: {
          threadId: "thread-existing",
          dynamicToolsFingerprint: "same-tools",
          contextEngine: expectedBinding,
        } as never,
        expectedBinding,
        dynamicToolsFingerprint: "same-tools",
      }),
    ).toEqual({
      project: false,
      reason: "matching-thread-bootstrap-binding",
    });
    expect(
      resolveContextEngineBootstrapProjectionDecision({
        startupBinding: {
          threadId: "thread-existing",
          dynamicToolsFingerprint: "old-tools",
          contextEngine: expectedBinding,
        } as never,
        expectedBinding,
        dynamicToolsFingerprint: "new-tools",
      }),
    ).toEqual({
      project: true,
      reason: "dynamic-tools-mismatch",
    });
  });

  it("stitches watched-session context into the per-turn OpenClaw prompt context", async () => {
    const attempt = { config: {} } as EmbeddedRunAttemptParams;

    expect(
      buildCodexOpenClawPromptContext({
        params: attempt,
        watchedSessionsContext: [
          "## Watched Sessions",
          "- agent:main:telegram:group:beta — Family group",
        ].join("\n"),
      }),
    ).toContain("## Watched Sessions");

    // No ambient watches (and no state) must render nothing, not an empty section.
    expect(
      await prepareCodexWatchedSessionsContext({
        attempt,
        dynamicTools: [makeTool("sessions_history", { description: "history", inputSchema: {} })],
        sessionKey: "agent:codex-test:main",
        assertCurrent: () => {},
      }),
    ).toBe(undefined);
  });
});
