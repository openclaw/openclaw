import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { providerToolResultObserver } from "@openclaw/ai/internal/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { startChatSendDiagnostics } from "../../../gateway/server-methods/chat-send-diagnostics.js";
import { withDiagnosticsTimelineObserver } from "../../../infra/diagnostics-timeline.js";
import * as mediaLocalRoots from "../../../media/local-roots.js";
import { attachRuntimePromptMediaFacts } from "../../../media/media-facts.js";
import type { ProviderRuntimePluginHandle } from "../../../plugins/provider-hook-runtime.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { createSandboxTestContext } from "../../sandbox/test-fixtures.js";
import type { SandboxContext } from "../../sandbox/types.js";
import { castAgentMessage } from "../../test-helpers/agent-message-fixtures.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { createUnsafeMountedSandbox } from "../../test-helpers/unsafe-mounted-sandbox.js";
import { resolveAttemptWorkspaceSandbox } from "../../workspace-sandbox.js";
import { log } from "../logger.js";
import { createToolResultPromptProjectionState } from "../session-prompt-state.js";
import { prepareEmbeddedSkills } from "../skill-runtime.js";
import { buildEmbeddedForegroundPromptContext } from "./agent-end-context.js";
import { createTerminalToolPresentationTracker } from "./terminal-tool-presentation.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

const resolveProviderRuntimePluginHandle = vi.hoisted(() => vi.fn());
const resolveSandboxContext = vi.hoisted(() =>
  vi.fn<typeof import("../../sandbox/context.js").resolveSandboxContext>(async () => null),
);

vi.mock("../../../plugins/provider-hook-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../plugins/provider-hook-runtime.js")>()),
  resolveProviderRuntimePluginHandle,
}));

vi.mock("../../sandbox/context.js", async () => ({
  ...(await vi.importActual<typeof import("../../sandbox/context.js")>("../../sandbox/context.js")),
  resolveSandboxContext,
}));

import {
  installEmbeddedAttemptContextGuards,
  prepareEmbeddedAttemptSetup,
} from "./attempt-setup.js";

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAsTAAALEwEAmpwYAAAADUlEQVR4nGP4////KwAJ5gPoxLp9owAAAABJRU5ErkJggg==";
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const attemptModel = makeProviderModelFixture({
  id: "gpt-5.4",
  provider: "openai",
  api: "openai-responses",
  baseUrl: "https://api.openai.com/v1",
  reasoning: true,
});

const attemptDefaults = {
  model: attemptModel,
  config: {},
  modelId: "gpt-5.4",
  provider: "openai",
  runId: "run-setup",
  sessionId: "session-setup",
  thinkLevel: "high" as const,
  timeoutMs: 30_000,
};

describe("prepareEmbeddedAttemptSetup", () => {
  beforeEach(() => {
    resolveProviderRuntimePluginHandle.mockReset();
    resolveSandboxContext.mockReset().mockResolvedValue(null);
  });

  it.each([false, true])(
    "attributes the baseline wait separately from sandbox preparation (failure=%s)",
    async (failBaseline) => {
      let now = 0;
      using _ = vi.spyOn(performance, "now").mockImplementation(() => now);
      const info = vi.fn();
      const diagnostics = startChatSendDiagnostics({ info });
      diagnostics.acknowledge();
      const failure = new Error("synthetic baseline failure");
      resolveSandboxContext.mockImplementationOnce(async () => {
        now += 25_000;
        return null;
      });
      const preparation = withDiagnosticsTimelineObserver(diagnostics.observeSpan, () =>
        prepareEmbeddedAttemptSetup({
          ...attemptDefaults,
          config: { agents: { defaults: { sandbox: { mode: "all" } } } },
          runId: "run-attribution",
          sessionId: "session-attribution",
          sessionKey: "agent:main:attribution",
          timeoutMs: 120_000,
          workspaceDir: tempDirs.make("openclaw-setup-attribution-"),
          awaitSessionDiffBaseline: async () => {
            now += 50_000;
            if (failBaseline) {
              throw failure;
            }
          },
        } as EmbeddedRunAttemptParams),
      );
      if (failBaseline) {
        await expect(preparation).rejects.toBe(failure);
      } else {
        using workspace = await preparation;
        expect(workspace.sandbox).toBeNull();
      }
      diagnostics.finish();
      expect(info).toHaveBeenCalledOnce();
      const message = info.mock.calls[0]?.[0] as string;
      expect(message).toContain("detail.attempt.setup.workspace.baseline_wait=50000ms");
      expect(message).toContain(
        `detail.attempt.setup.workspace=${failBaseline ? 50_000 : 75_000}ms`,
      );
      if (!failBaseline) {
        expect(message).toContain("detail.attempt.setup.workspace.sandbox=25000ms");
      }
      resolveSandboxContext.mockReset();
    },
  );

  it.each([undefined, "agent:main:policy"])(
    "prepares a detached global workspace with policy %s",
    async (sandboxSessionKey) => {
      const workspaceDir = tempDirs.make("openclaw-global-attempt-");
      const foreground = {
        agentId: "marketing",
        sessionId: "global-attempt",
        sessionKey: "global",
        sandboxSessionKey,
        workspaceDir,
      };
      const setup = await resolveAttemptWorkspaceSandbox({
        ...foreground,
        ...buildEmbeddedForegroundPromptContext(foreground, workspaceDir),
        sessionId: "detached-review",
        sessionKey: "agent:marketing:review",
        config: {
          agents: {
            ownership: "explicit",
            defaults: { sandbox: { mode: "off" } },
            entries: { main: {}, marketing: {} },
          },
        },
      });
      expect(setup.sessionAgentId).toBe("marketing");
      expect(setup.sandbox).toBeNull();
      expect(setup.effectiveWorkspace).toBe(workspaceDir);
    },
  );

  it("does not apply an execution owner to an independent unscoped sandbox policy", async () => {
    const workspaceDir = tempDirs.make("openclaw-policy-attempt-");
    await expect(
      resolveAttemptWorkspaceSandbox({
        agentId: "marketing",
        config: {
          agents: { ownership: "explicit", entries: { main: {}, marketing: {} } },
        },
        sessionId: "policy-attempt",
        sessionKey: "agent:marketing:main",
        sandboxSessionKey: "global",
        workspaceDir,
      }),
    ).rejects.toThrow("Pass an agentId");
  });

  function installSessionGuards(
    workspaceDir: string,
    outcomes?: Pick<EmbeddedRunAttemptParams, "allocateToolOutcomeOrdinal" | "onToolOutcome">,
  ) {
    const agent: {
      transformContext?: (messages: unknown[], signal?: AbortSignal) => Promise<unknown[]>;
    } = {};
    const settingsManager = { getBlockImages: () => false };
    const guards = installEmbeddedAttemptContextGuards({
      activeSession: { agent, settingsManager } as never,
      agentDir: workspaceDir,
      attempt: {
        config: { agents: { entries: { marketing: { workspace: workspaceDir } } } },
        ...outcomes,
        contextTokenBudget: 32_000,
        model: { input: ["text", "image"] },
        modelId: "gpt-5.4",
        provider: "openai",
      } as unknown as EmbeddedRunAttemptParams,
      computerContextEpoch: { value: 0 },
      dropThinkingBlocksForEstimate: false,
      effectiveCwd: workspaceDir,
      effectiveFsWorkspaceOnly: false,
      effectiveWorkspace: workspaceDir,
      getPrePromptMessageCount: () => 0,
      getPromptCache: () => undefined,
      getPromptCacheRetention: () => undefined,
      getCompactionReplayEnabled: () => false,
      getServerToolClearingEnabled: () => false,
      toolResultPromptProjectionState: createToolResultPromptProjectionState(),
      getSystemPrompt: () => "",
      isOpenAIResponsesApi: false,
      repairToolUseResultPairing: false,
      sessionAgentId: "marketing",
      sessionManager: {} as never,
      settingsManager: settingsManager as never,
    });
    return { agent, guards };
  }

  it("retains the next local tool summary after two hosted results", () => {
    const summaries = createTerminalToolPresentationTracker();
    const { agent, guards } = installSessionGuards(tempDirs.make("openclaw-hosted-summary-"), {
      allocateToolOutcomeOrdinal: summaries.allocateOrdinal,
      onToolOutcome: summaries.observe,
    });
    try {
      for (let i = 0; i < 2; i++) {
        providerToolResultObserver.get(agent)?.({
          toolName: "web_search",
          resultContentSource: "network",
        });
      }
      const ordinal = summaries.allocateOrdinal();
      summaries.observe({
        toolCallOrdinal: ordinal,
        terminalPresentation: "Automations scheduler status.",
      });
      expect(summaries.read()).toBe("Automations scheduler status.");
      expect(ordinal).toBe(2);
    } finally {
      guards.remove();
    }
  });

  it("hydrates recent history media from the prepared session agent workspace", async () => {
    const workspaceDir = tempDirs.make("openclaw-attempt-history-");
    const imagePath = path.join(workspaceDir, "photo.png");
    await fs.writeFile(imagePath, Buffer.from(TINY_PNG_BASE64, "base64"));
    const { agent, guards } = installSessionGuards(workspaceDir);
    const message = attachRuntimePromptMediaFacts(
      castAgentMessage({ role: "user", content: [{ type: "text", text: "describe" }] }),
      [{ path: imagePath, contentType: "image/png" }],
    );

    try {
      if (!agent.transformContext) {
        throw new Error("expected installed history transform");
      }
      using roots = vi.spyOn(mediaLocalRoots, "getAgentScopedMediaLocalRoots");
      for (const content of [
        [{ type: "text", text: "describe" }],
        [{ type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" }],
      ]) {
        const messages = [castAgentMessage({ role: "user", content })];
        expect(await agent.transformContext(messages)).toEqual(messages);
      }
      expect(roots).not.toHaveBeenCalled();
      const replay = await agent.transformContext([message]);
      expect((replay[0] as { content?: unknown }).content).toEqual([
        { type: "text", text: "describe" },
        { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" },
      ]);
      expect(roots).toHaveBeenCalledOnce();
    } finally {
      guards.remove();
    }
  });

  describe("history replay of a session running in a worktree (#209867)", () => {
    const describeMessage = (media: Record<string, unknown>) =>
      castAgentMessage({
        role: "user",
        content: [{ type: "text", text: "describe" }],
        __openclaw: { media: [media] },
      });

    async function replayStagedImage(params: {
      effectiveWorkspace: string;
      canonicalWorkspace: string;
      imagePath: string;
      factWorkspaceDir: string;
      sandbox?: SandboxContext | null;
    }) {
      const agent = {} as {
        transformContext?: (messages: unknown[], signal?: AbortSignal) => Promise<unknown[]>;
      };
      const settingsManager = { getBlockImages: () => false };
      using warn = vi.spyOn(log, "warn").mockImplementation(() => {});
      const guards = installEmbeddedAttemptContextGuards({
        activeSession: { agent, settingsManager } as never,
        agentDir: params.effectiveWorkspace,
        attempt: {
          config: { agents: { entries: { main: { workspace: params.canonicalWorkspace } } } },
          contextTokenBudget: 32_000,
          model: { input: ["text", "image"] },
          modelId: "gpt-5.4",
          provider: "openai",
          workspaceDir: params.effectiveWorkspace,
        } as unknown as EmbeddedRunAttemptParams,
        computerContextEpoch: { value: 0 },
        dropThinkingBlocksForEstimate: false,
        effectiveCwd: params.effectiveWorkspace,
        effectiveFsWorkspaceOnly: false,
        effectiveWorkspace: params.effectiveWorkspace,
        getPrePromptMessageCount: () => 0,
        getPromptCache: () => undefined,
        getPromptCacheRetention: () => undefined,
        getCompactionReplayEnabled: () => false,
        getServerToolClearingEnabled: () => false,
        toolResultPromptProjectionState: createToolResultPromptProjectionState(),
        getSystemPrompt: () => "",
        isOpenAIResponsesApi: false,
        repairToolUseResultPairing: false,
        sessionAgentId: "main",
        sessionManager: {} as never,
        settingsManager: settingsManager as never,
        sandbox: params.sandbox,
      });
      try {
        if (!agent.transformContext) {
          throw new Error("expected installed history transform");
        }
        // A later turn replays the persisted fact exactly as staging recorded it.
        const [replayed] = await agent.transformContext([
          describeMessage({
            path: params.imagePath,
            url: `media://inbound/${path.basename(params.imagePath)}`,
            contentType: "image/png",
            workspaceDir: params.factWorkspaceDir,
            staged: true,
          }),
        ]);
        const content = (replayed as { content?: Array<{ type: string }> }).content ?? [];
        return {
          images: content.filter((block) => block.type === "image"),
          warnings: warn.mock.calls.map(([line]) => line),
        };
      } finally {
        guards.remove();
      }
    }

    async function withWorktreeWorld(
      run: (world: {
        stateDir: string;
        canonicalWorkspace: string;
        worktree: string;
        siblingWorktree: string;
        worktreesParent: string;
        stage: (dir: string, name: string) => Promise<string>;
      }) => Promise<void>,
    ) {
      await withOpenClawTestState({ label: "worktree-replay" }, async (state) => {
        const worktreesParent = path.join(state.stateDir, "worktrees", "repo-fingerprint");
        const stage = async (dir: string, name: string) => {
          const file = path.join(dir, "media", "inbound", name);
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, Buffer.from(TINY_PNG_BASE64, "base64"));
          return file;
        };
        await run({
          stateDir: state.stateDir,
          canonicalWorkspace: path.join(state.stateDir, "workspace"),
          worktree: path.join(worktreesParent, "session-a"),
          siblingWorktree: path.join(worktreesParent, "session-b"),
          worktreesParent,
          stage,
        });
      });
    }

    const image = { type: "image", data: TINY_PNG_BASE64, mimeType: "image/png" };
    const loaded = { images: [image], warnings: [] };
    // Refused by the host allowlist itself, not by a missing file or a sandbox check.
    const refused = {
      images: [],
      warnings: [
        "Native image: failed to load (reason=path-not-allowed, ref=path, gatewayAttachment=false, roots=configured)",
      ],
    };

    it("replays an image staged inside the session's own worktree", async () => {
      await withWorktreeWorld(async ({ canonicalWorkspace, worktree, stage }) => {
        const imagePath = await stage(worktree, "own.png");
        expect(
          await replayStagedImage({
            effectiveWorkspace: worktree,
            canonicalWorkspace,
            imagePath,
            factWorkspaceDir: worktree,
          }),
        ).toEqual(loaded);
      });
    });

    it("replays an image staged in the canonical workspace (positive control)", async () => {
      await withWorktreeWorld(async ({ canonicalWorkspace, stage }) => {
        const imagePath = await stage(canonicalWorkspace, "canonical.png");
        expect(
          await replayStagedImage({
            effectiveWorkspace: canonicalWorkspace,
            canonicalWorkspace,
            imagePath,
            factWorkspaceDir: canonicalWorkspace,
          }),
        ).toEqual(loaded);
      });
    });

    it("keeps replaying canonical-workspace history after the session moves into a worktree", async () => {
      await withWorktreeWorld(async ({ canonicalWorkspace, worktree, stage }) => {
        const imagePath = await stage(canonicalWorkspace, "before-worktree.png");
        expect(
          await replayStagedImage({
            effectiveWorkspace: worktree,
            canonicalWorkspace,
            imagePath,
            factWorkspaceDir: canonicalWorkspace,
          }),
        ).toEqual(loaded);
      });
    });

    it.each(["sibling worktree", "shared worktrees parent", "worktrees root"] as const)(
      "refuses an image in a %s even when the persisted fact names it",
      async (where) => {
        await withWorktreeWorld(
          async ({ stateDir, canonicalWorkspace, worktree, siblingWorktree, worktreesParent }) => {
            const dir =
              where === "sibling worktree"
                ? path.join(siblingWorktree, "media", "inbound")
                : where === "shared worktrees parent"
                  ? worktreesParent
                  : path.join(stateDir, "worktrees");
            await fs.mkdir(dir, { recursive: true });
            const imagePath = path.join(dir, "foreign.png");
            await fs.writeFile(imagePath, Buffer.from(TINY_PNG_BASE64, "base64"));
            expect(
              await replayStagedImage({
                effectiveWorkspace: worktree,
                canonicalWorkspace,
                imagePath,
                factWorkspaceDir: where === "sibling worktree" ? siblingWorktree : dir,
              }),
            ).toEqual(refused);
          },
        );
      },
    );

    it("leaves a bridged sandbox session on its bridge without consulting host roots", async () => {
      await withWorktreeWorld(async ({ stateDir, canonicalWorkspace, stage }) => {
        const sandboxRoot = path.join(stateDir, "sandboxes", "session-a");
        const imagePath = await stage(sandboxRoot, "sandboxed.png");
        const sandbox = createUnsafeMountedSandbox({ sandboxRoot, agentRoot: canonicalWorkspace });
        using roots = vi.spyOn(mediaLocalRoots, "getAgentScopedMediaLocalRoots");
        expect(
          await replayStagedImage({
            effectiveWorkspace: sandboxRoot,
            canonicalWorkspace,
            imagePath: path.relative(sandboxRoot, imagePath),
            factWorkspaceDir: sandboxRoot,
            sandbox,
          }),
        ).toEqual(loaded);
        expect(roots).not.toHaveBeenCalled();
      });
    });

    it("does not widen host roots for a sandbox session without a bridge", async () => {
      await withWorktreeWorld(async ({ stateDir, canonicalWorkspace, stage }) => {
        const sandboxRoot = path.join(stateDir, "sandboxes", "session-a");
        const imagePath = await stage(sandboxRoot, "sandboxed.png");
        const sandbox = {
          ...createUnsafeMountedSandbox({ sandboxRoot, agentRoot: canonicalWorkspace }),
          fsBridge: undefined,
        };
        // Host roots apply here, and they must not gain this session's sandbox directory.
        expect(
          await replayStagedImage({
            effectiveWorkspace: sandboxRoot,
            canonicalWorkspace,
            imagePath,
            factWorkspaceDir: sandboxRoot,
            sandbox,
          }),
        ).toEqual(refused);
      });
    });
  });

  it("prepares one closed session permission policy", async () => {
    const root = path.join(os.tmpdir(), "openclaw-attempt-permission-root");
    const setup = await prepareEmbeddedAttemptSetup({
      ...attemptDefaults,
      config: {},
      permissionMode: "workspace",
      runId: "run-prepared-permission",
      sessionId: "session-prepared-permission",
      sessionRoot: root,
      workspaceDir: root,
    } as unknown as EmbeddedRunAttemptParams);

    expect(setup.sessionPermissionPolicy).toEqual({ root, mode: "workspace" });
  });

  it("keeps collection review in the Workshop workspace with read-write sandbox access", async () => {
    const workspaceDir = tempDirs.make("openclaw-attempt-setup-collection-review-rw-");
    resolveSandboxContext.mockResolvedValueOnce(
      createSandboxTestContext({
        overrides: {
          workspaceDir: path.join(os.tmpdir(), "openclaw-sandbox-workspace"),
          agentWorkspaceDir: path.join(os.tmpdir(), "openclaw-agent-workspace"),
          tools: {},
        },
      }),
    );

    const setup = await resolveAttemptWorkspaceSandbox({
      agentId: "main",
      config: { agents: { defaults: { sandbox: { mode: "all", workspaceAccess: "rw" } } } },
      sessionId: "session-collection-review-rw",
      sessionKey: "agent:main:skill-collection-review",
      workspaceDir,
    });

    expect(setup.effectiveWorkspace).toBe(workspaceDir);
  });

  it("resolves partial handles with the exact lifecycle metadata", async () => {
    const resolvedHandle: ProviderRuntimePluginHandle = { provider: "openai", modelId: "gpt-5.4" };
    resolveProviderRuntimePluginHandle.mockReturnValue(resolvedHandle);
    const metadataSnapshot = { pluginIds: ["other"] };
    const setup = await prepareEmbeddedAttemptSetup({
      ...attemptDefaults,
      config: {},
      runId: "run-partial",
      sessionId: "session-partial",
      workspaceDir: path.join(os.tmpdir(), "openclaw-attempt-setup-partial"),
      preparedModelRuntime: {
        metadataSnapshot,
      } as never,
      runtimePlan: { providerRuntimeHandle: { provider: "openai" } } as never,
    } as unknown as EmbeddedRunAttemptParams);

    const preparedHandle = setup.getProviderRuntimeHandle();
    expect(preparedHandle).toMatchObject(resolvedHandle);
    expect(setup.getProviderRuntimeHandle()).toBe(preparedHandle);
    const call = resolveProviderRuntimePluginHandle.mock.calls[0]?.[0];
    expect(call).toMatchObject({ provider: "openai", modelId: "gpt-5.4" });
    expect(call?.pluginMetadataSnapshot).toBe(metadataSnapshot);
  });
});

describe("prepareEmbeddedSkills", () => {
  it.each([
    { label: "unrestricted", toolExecutionAllow: undefined, readable: true },
    { label: "read denied", toolExecutionAllow: ["skill_workshop"], readable: false },
  ])("prepares readable skills with $label execution", async ({ toolExecutionAllow, readable }) => {
    const agentWorkspace = await fs.realpath(tempDirs.make("openclaw-agent-skills-"));
    const executionWorkspace = await fs.realpath(tempDirs.make("openclaw-execution-skills-"));
    const writeSkill = async (workspaceDir: string, name: string) => {
      const skillDir = path.join(workspaceDir, "skills", name);
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(
        path.join(skillDir, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${name} description\n---\n\n# ${name}\n`,
      );
    };
    await writeSkill(agentWorkspace, "agent-workspace-skill");
    await writeSkill(executionWorkspace, "execution-workspace-skill");

    const prepared = await prepareEmbeddedSkills({
      includeCodeModeSkills: true,
      attempt: {
        bootstrapWorkspaceDir: agentWorkspace,
        config: {},
        toolExecutionAllow,
      } as EmbeddedRunAttemptParams,
      effectiveWorkspace: executionWorkspace,
      sandbox: null,
      sessionAgentId: "main",
    });
    try {
      if (readable) {
        expect(prepared.skillsPrompt).toContain("agent-workspace-skill");
        expect(prepared.skillsPrompt).toContain("execution-workspace-skill");
        expect(prepared.codeModeSkills.map((skill) => skill.name)).toEqual(
          expect.arrayContaining(["agent-workspace-skill", "execution-workspace-skill"]),
        );
      } else {
        expect(prepared.skillsPrompt).toBe("");
        expect(prepared.codeModeSkills).toEqual([]);
        expect(prepared.skillsSnapshotForRun).toBeUndefined();
        expect(prepared.skillUsagePaths).toBeUndefined();
      }
    } finally {
      prepared.restoreSkillEnv();
    }
  });
});
