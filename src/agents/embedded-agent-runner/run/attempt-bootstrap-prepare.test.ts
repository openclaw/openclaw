import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { upsertSessionEntryCore } from "../../../config/sessions/session-accessor.js";
import { isAgentBootstrapEvent } from "../../../hooks/internal-hook-types.js";
import {
  registerInternalHook,
  unregisterInternalHook,
  type InternalHookHandler,
} from "../../../hooks/internal-hooks.js";
import { closeOpenClawStateDatabaseForTest } from "../../../state/openclaw-state-db.js";
import { ensureProfileForEmail } from "../../../state/user-profiles.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { FULL_BOOTSTRAP_COMPLETED_CUSTOM_TYPE } from "../../bootstrap-files.js";
import { USER_BOOTSTRAP_MAX_CHARS } from "../../embedded-agent-helpers/bootstrap.js";
import { prepareCandidateModelProfile } from "../../model-profile-selection.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES } from "../../workspace-bootstrap-read.js";
import {
  loadEmbeddedAttemptBootstrapContext,
  prepareEmbeddedAttemptBootstrap,
} from "./attempt-bootstrap-prepare.js";
import { createAttemptSetupFixture } from "./attempt-setup.test-support.js";
import { buildAttemptSystemPrompt } from "./attempt-system-prompt.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

const addedTempDirs = useAutoCleanupTempDirTracker(afterEach);
const contextFile = (filePath: string, content: unknown) =>
  expect.objectContaining({ path: filePath, content });
const instructions = (workspace: string, content: unknown) =>
  contextFile(path.join(workspace, "AGENTS.md"), content);
const noInjection = {
  contextFiles: [],
  bootstrapInjectionStats: [],
  shouldRecordCompletedBootstrapTurn: false,
};

async function makeWorkspace(label: string, files: Record<string, string> = {}): Promise<string> {
  const workspace = await fs.realpath(addedTempDirs.make(`openclaw-${label}-`));
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(workspace, name), content);
  }
  return workspace;
}

async function linkCheckout(source: string, checkout: string) {
  const gitDir = path.join(source, ".git", "worktrees", path.basename(checkout));
  await fs.mkdir(gitDir, { recursive: true });
  await fs.writeFile(path.join(gitDir, "commondir"), path.join(source, ".git"));
  await fs.writeFile(path.join(checkout, ".git"), `gitdir: ${gitDir}\n`);
}

describe("prepareEmbeddedAttemptBootstrap", () => {
  async function prepare(
    agentWorkspace: string,
    sessionWorkspace = agentWorkspace,
    options: {
      contextInjection?: "always" | "continuation-skip" | "never";
      effectiveWorkspace?: string;
      hasReadTool?: boolean;
      sessionWorktreePath?: string;
      isRawModelRun?: boolean;
      attempt?: Partial<EmbeddedRunAttemptParams>;
    } = {},
  ) {
    const defaults = {
      workspace: agentWorkspace,
      ...(options.contextInjection ? { contextInjection: options.contextInjection } : {}),
    };
    const input = {
      modelProfile: options.attempt?.runtimePlan?.modelProfile,
      attempt: {
        sessionId: "session-1",
        sessionKey: "agent:main:session-1",
        trigger: "user",
        bootstrapWorkspaceDir: agentWorkspace,
        isCanonicalWorkspace: agentWorkspace === sessionWorkspace,
        config: { agents: { defaults } },
        ...options.attempt,
      } as EmbeddedRunAttemptParams,
      setup: createAttemptSetupFixture({
        effectiveWorkspace: options.effectiveWorkspace ?? sessionWorkspace,
        resolvedWorkspace: sessionWorkspace,
        sessionWorktreePath: options.sessionWorktreePath,
      }),
      isRawModelRun: options.isRawModelRun ?? false,
    };
    const context = await loadEmbeddedAttemptBootstrapContext(input);
    return {
      ...(await prepareEmbeddedAttemptBootstrap({
        ...input,
        context,
        hasReadTool: options.hasReadTool ?? true,
      })),
      personalUserProfileId: context.personalUserProfileId,
    };
  }

  it("selects a personal profile only while its overlay reaches the prompt", async () => {
    await withOpenClawTestState({ layout: "state-only" }, async () => {
      const profile = ensureProfileForEmail("alice@example.test").id;
      ensureProfileForEmail("bob@example.test");
      const workspace = await makeWorkspace("personal-workspace", { "USER.md": "Shared" });
      const personalFile = path.join(workspace, "users", profile, "USER.md");
      const select = async (contextInjection?: "never") =>
        (
          await prepare(workspace, workspace, {
            contextInjection,
            attempt: { sessionUserProfileId: profile },
          })
        ).personalUserProfileId;
      try {
        expect(await select()).toBeUndefined();
        await fs.mkdir(path.dirname(personalFile), { recursive: true });
        await fs.writeFile(personalFile, "Prefers short answers.");
        expect(await select()).toBe(profile);
        expect(await select("never")).toBeUndefined();
        await fs.writeFile(personalFile, "x".repeat(USER_BOOTSTRAP_MAX_CHARS + 1));
        expect(await select()).toBeUndefined();
      } finally {
        closeOpenClawStateDatabaseForTest();
      }
    });
  });

  it("budgets replacement content and skips raw bootstrap hooks", async () => {
    const root = await makeWorkspace("profile-hook", {
      "AGENTS.md": "a".repeat(7500),
      "SOUL.md": "disk-only",
      "IDENTITY.md": "i".repeat(1024),
      "USER.md": "u".repeat(2000),
    });
    const projectText = "p".repeat(9000);
    const project = await makeWorkspace("profile-project", {
      "AGENTS.md": projectText,
    });
    const route = { provider: "fixture", modelId: "unnamed", workspaceDir: root };
    const { modelProfile } = prepareCandidateModelProfile({
      ...route,
      runtime: "openclaw",
      selectedModel: { parameterCount: 3_000_000_000 },
    });
    const runtimePlan = { modelProfile } as NonNullable<EmbeddedRunAttemptParams["runtimePlan"]>;
    const calls: string[] = [];
    const replacement = "HOOK:" + "s".repeat(4995);
    const hook: InternalHookHandler = (event) => {
      if (!isAgentBootstrapEvent(event)) {
        return;
      }
      const ctx = event.context;
      calls.push(ctx.workspaceDir);
      if (ctx.workspaceDir !== root) {
        return;
      }
      ctx.bootstrapFiles = ctx.bootstrapFiles.map((file) =>
        file.name === "SOUL.md"
          ? { name: file.name, path: "./SOUL.md", missing: false, content: replacement }
          : file,
      );
    };
    registerInternalHook("agent:bootstrap", hook);
    try {
      const attempt = { runtimePlan };
      const raw = await prepare(root, project, { attempt, isRawModelRun: true });
      expect(raw).toMatchObject(noInjection);
      expect(calls).toEqual([]);
      expect(
        await prepare(root, project, {
          attempt: { runtimePlan, operation: "settled-tool-finalization" },
        }),
      ).toMatchObject(noInjection);
      expect(calls).toEqual([]);
      const result = await prepare(root, project, { attempt });
      expect(calls).toEqual([root, project]);
      const files = result.contextFiles;
      const soul = files.find((f) => f.path === path.join(root, "SOUL.md"));
      expect(soul?.content).toContain("HOOK:");
      expect(soul?.content.length).toBeLessThanOrEqual(2000);
      expect(result.bootstrapInjectionStats.find((file) => file.name === "SOUL.md")).toMatchObject({
        origin: { kind: "agent-workspace", rootPath: root },
        rawChars: 5000,
        injectedChars: soul?.content.length,
        truncated: true,
        profileBudget: { maxChars: 2000, remainingChars: 4000 },
      });
      expect(files).toContainEqual(instructions(project, projectText));
      const charged = files.filter((f) =>
        ["AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md"].some(
          (name) => f.path === path.join(root, name),
        ),
      );
      expect(charged).toHaveLength(4);
      expect(charged.reduce((n, f) => n + f.content.length, 0)).toBeLessThanOrEqual(11500);
      const prompt = await buildAttemptSystemPrompt({
        isRawModelRun: false,
        embeddedSystemPrompt: { workspaceDir: project, contextFiles: files },
        transformSystemPrompt: (text) => text,
      });
      expect(prompt.systemPrompt).toContain("HOOK:");
      expect(prompt.systemPrompt).not.toContain("disk-only");
      expect(prompt.systemPrompt).not.toContain(replacement);
    } finally {
      unregisterInternalHook("agent:bootstrap", hook);
    }
  });

  it("applies the selected profile to actual workspace files before sandbox remapping", async () => {
    const text = "x".repeat(5_000);
    const workspace = await makeWorkspace("profile-workspace", { "SOUL.md": text });
    const render = async (parameterCount: number, selection?: string) => {
      const { modelProfile } = prepareCandidateModelProfile({
        provider: "fixture",
        modelId: "unnamed",
        runtime: "openclaw",
        selectedModel: { parameterCount },
        config: { agents: { defaults: { modelProfile: selection } } },
      });
      return await prepare(workspace, workspace, {
        effectiveWorkspace: path.join(workspace, "sandbox"),
        attempt: {
          runtimePlan: { modelProfile } as NonNullable<EmbeddedRunAttemptParams["runtimePlan"]>,
        },
      });
    };
    const small = await render(596_049_920);
    const soul = small.contextFiles.find(
      (file) => file.path === path.join(workspace, "sandbox", "SOUL.md"),
    );
    expect(soul?.content).toContain("truncated");
    expect(soul?.content.length).toBeLessThanOrEqual(2_000);
    expect(small.bootstrapInjectionStats.find((file) => file.name === "SOUL.md")).toMatchObject({
      rawChars: text.length,
      injectedChars: soul?.content.length,
      truncated: true,
      profileBudget: { maxChars: 2_000 },
    });
    for (const result of [
      await render(596_049_920, "openclaw/base"),
      await render(20_000_000_001),
    ]) {
      expect(result.contextFiles).toContainEqual(
        contextFile(path.join(workspace, "sandbox", "SOUL.md"), text),
      );
    }
    expect(await fs.readFile(path.join(workspace, "SOUL.md"), "utf8")).toBe(text);
  });

  it.each([
    ["always", false, true, "default", "full", "none", false, true],
    ["always", true, true, "default", "full", "full", true, true],
    ["continuation-skip", false, true, "default", "full", "none", true, true],
    ["continuation-skip", false, true, "cron", "full", "none", false, true],
    ["continuation-skip", false, true, "default", "lightweight", "none", false, false],
    ["continuation-skip", true, false, "default", "full", "limited", false, true],
    ["never", true, true, "default", "full", "full", false, false],
  ] as const)(
    "completion follows delivered context: %s / pending=%s / canonical=%s / %s / %s",
    async (mode, pending, canonical, runKind, contextMode, bootstrapMode, completion, injected) => {
      const workspace = await makeWorkspace("completion-workspace", {
        "AGENTS.md": "Workspace instructions",
        ...(pending ? { "BOOTSTRAP.md": "Finish the workspace setup." } : {}),
      });
      const result = await prepare(workspace, workspace, {
        contextInjection: mode,
        attempt: {
          isCanonicalWorkspace: canonical,
          bootstrapContextRunKind: runKind,
          bootstrapContextMode: contextMode,
        },
      });

      expect(result).toMatchObject({
        bootstrapMode,
        shouldRecordCompletedBootstrapTurn: completion,
        workspaceNotes: [],
      });
      expect(result.contextFiles.some((file) => file.content === "Workspace instructions")).toBe(
        injected,
      );
      if (!injected) {
        expect(result.contextFiles).toEqual([]);
        expect(result.bootstrapInjectionStats).toEqual([]);
      }
    },
  );

  it("resolves eligible files for a completed limited-bootstrap continuation", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const workspace = state.workspaceDir;
      await fs.writeFile(path.join(workspace, "AGENTS.md"), "Already delivered instructions");
      await fs.writeFile(path.join(workspace, "BOOTSTRAP.md"), "Finish the workspace setup.");
      const sessionTarget = {
        agentId: "main",
        sessionId: "completed-bootstrap-session",
        sessionKey: "agent:main:completed-bootstrap-session",
        storePath: path.join(state.sessionsDir(), "sessions.json"),
      };
      await upsertSessionEntryCore(sessionTarget, {
        sessionId: sessionTarget.sessionId,
        updatedAt: Date.now(),
      });
      const sessionManager = await SessionManager.openAsync(sessionTarget, workspace);
      await sessionManager.appendCustomEntryAsync(FULL_BOOTSTRAP_COMPLETED_CUSTOM_TYPE, {
        timestamp: 1,
      });

      const result = await prepare(workspace, workspace, {
        contextInjection: "continuation-skip",
        sessionWorktreePath: workspace,
        attempt: {
          sessionId: sessionTarget.sessionId,
          sessionKey: sessionTarget.sessionKey,
          sessionTarget,
          isCanonicalWorkspace: false,
        },
      });

      expect(result).toMatchObject({
        bootstrapMode: "limited",
        shouldRecordCompletedBootstrapTurn: false,
      });
      expect(result.workspaceNotes.join("\n")).toContain("sibling worktrees");
      expect(result.contextFiles).toEqual(
        expect.arrayContaining([instructions(workspace, "Already delivered instructions")]),
      );
    });
  });

  it.each(["raw", "settled"] as const)(
    "withholds ambient context for %s model work",
    async (kind) => {
      const workspace = await makeWorkspace("isolated-workspace", {
        "AGENTS.md": "Ambient instructions must stay out",
      });
      const result = await prepare(workspace, workspace, {
        isRawModelRun: kind === "raw",
        attempt: kind === "settled" ? { operation: "settled-tool-finalization" } : {},
      });

      expect(result).toMatchObject(noInjection);
    },
  );

  it("scopes instruction searches to the session's prepared worktree", async () => {
    const workspace = await makeWorkspace("agent");
    const checkout = await makeWorkspace("checkout", { "AGENTS.md": "Local project rules" });
    const worktreeRoot = await makeWorkspace("other-root");
    const options = { sessionWorktreePath: checkout, attempt: { config: { worktreeRoot } } };
    const active = await prepare(workspace, checkout, options);
    expect(active.contextFiles).toContainEqual(instructions(checkout, "Local project rules"));
    expect(active.workspaceNotes).toContainEqual(expect.stringContaining("sibling worktrees"));

    const unrelated = path.join(worktreeRoot, "0123456789abcdef", "other");
    await fs.mkdir(unrelated, { recursive: true });
    const ordinary = await prepare(workspace, unrelated, { attempt: options.attempt });
    const mismatch = await prepare(workspace, unrelated, options);
    const raw = await prepare(workspace, checkout, { ...options, isRawModelRun: true });
    const noRead = await prepare(workspace, checkout, { ...options, hasReadTool: false });
    const disabled = await prepare(workspace, checkout, {
      contextInjection: "never",
      sessionWorktreePath: checkout,
    });
    for (const result of [ordinary, mismatch, raw, noRead, disabled]) {
      expect(result.workspaceNotes.join("\n")).not.toContain("sibling worktrees");
    }
  });

  it.each(["unrooted", "project worktree", "workspaceOnly"] as const)(
    "layers execution project instructions after agent bootstrap files (%s)",
    async (kind) => {
      const agentWorkspace = await makeWorkspace("agent-workspace", {
        "AGENTS.md": "Canonical agent instructions",
        "SOUL.md": "Canonical agent soul",
      });
      const sessionWorkspace = await makeWorkspace("session-workspace", {
        "AGENTS.md": "Execution project context",
        "SOUL.md": "Execution soul must stay private",
      });

      const result = await prepare(agentWorkspace, sessionWorkspace, {
        attempt:
          kind === "project worktree"
            ? { sessionRoot: sessionWorkspace, requireWorkspaceOnly: true }
            : kind === "workspaceOnly"
              ? {
                  config: {
                    agents: { entries: { main: { workspace: agentWorkspace } } },
                    tools: { fs: { workspaceOnly: true } },
                  },
                }
              : {},
      });
      const executionAgentsIndex = result.contextFiles.findIndex(
        (file) => file.path === path.join(sessionWorkspace, "AGENTS.md"),
      );
      const lastAgentFileIndex = result.contextFiles.findLastIndex((file) =>
        file.path.startsWith(`${agentWorkspace}${path.sep}`),
      );

      expect(executionAgentsIndex).toBeGreaterThan(lastAgentFileIndex);
      expect(
        result.bootstrapInjectionStats.filter((file) => file.name === "AGENTS.md"),
      ).toMatchObject([
        {
          path: path.join(agentWorkspace, "AGENTS.md"),
          origin: { kind: "agent-workspace", rootPath: agentWorkspace },
        },
        {
          path: path.join(sessionWorkspace, "AGENTS.md"),
          origin: { kind: "execution-project", rootPath: sessionWorkspace },
        },
      ]);
      expect(result.contextFiles[executionAgentsIndex]).toEqual(
        instructions(sessionWorkspace, "Execution project context"),
      );
      expect(result.contextFiles).toContainEqual(
        contextFile(path.join(agentWorkspace, "SOUL.md"), "Canonical agent soul"),
      );
      expect(result.contextFiles).not.toContainEqual(
        expect.objectContaining({ path: path.join(sessionWorkspace, "SOUL.md") }),
      );
    },
  );

  it.each(["present", "missing", "symlink"] as const)(
    "keeps a rooted checkout of the agent workspace inside that checkout (%s)",
    async (agents) => {
      const shared = await makeWorkspace("shared", {
        "AGENTS.md": "SHARED INSTRUCTIONS MUST NOT LEAK",
        "SOUL.md": "SHARED SOUL MUST NOT LEAK",
      });
      const worktree = await makeWorkspace("worktree", {
        ...(agents === "present" ? { "AGENTS.md": "Branch instructions" } : {}),
        "SOUL.md": "Branch soul",
      });
      await linkCheckout(shared, worktree);
      if (agents === "symlink") {
        await fs.symlink(path.join(shared, "AGENTS.md"), path.join(worktree, "AGENTS.md"));
      }
      const result = await prepare(shared, agents === "missing" ? shared : worktree, {
        attempt: {
          sessionRoot: worktree,
          requireWorkspaceOnly: true,
          cwd: path.join(worktree, "..", path.basename(shared)),
        },
      });

      expect(result.contextFiles).toContainEqual(
        contextFile(path.join(worktree, "SOUL.md"), "Branch soul"),
      );
      expect(
        result.contextFiles.every((file) => file.path.startsWith(`${worktree}${path.sep}`)),
      ).toBe(true);
      expect(JSON.stringify(result)).not.toContain("MUST NOT LEAK");
      expect(result.contextFiles).toContainEqual(
        instructions(
          worktree,
          agents === "present"
            ? "Branch instructions"
            : expect.stringContaining("[MISSING] Expected at:"),
        ),
      );
      expect(
        result.bootstrapInjectionStats.find((file) => file.name === "AGENTS.md")?.missing,
      ).toBe(agents !== "present");
    },
  );

  it.each(["none", "full"])("withholds completion for unreadable AGENTS.md (%s)", async (mode) => {
    const unreadable = "x".repeat(MAX_WORKSPACE_BOOTSTRAP_FILE_BYTES + 1);
    const agentWorkspace = await makeWorkspace("agent-workspace", {
      "AGENTS.md": mode === "full" ? unreadable : "Canonical agent instructions",
      ...(mode === "full" ? { "BOOTSTRAP.md": "Finish the workspace setup." } : {}),
    });
    const sessionWorkspace =
      mode === "full"
        ? agentWorkspace
        : await makeWorkspace("session-workspace", { "AGENTS.md": unreadable });

    const result = await prepare(agentWorkspace, sessionWorkspace, {
      contextInjection: "continuation-skip",
    });

    expect(result).toMatchObject({
      bootstrapMode: mode,
      shouldRecordCompletedBootstrapTurn: false,
    });
    if (mode === "full") {
      return;
    }
    expect(result.contextFiles).toContainEqual(
      instructions(sessionWorkspace, expect.stringMatching(/^\[UNREADABLE: File exceeds/)),
    );

    await fs.writeFile(path.join(sessionWorkspace, "AGENTS.md"), "Recovered instructions");
    const recovered = await prepare(agentWorkspace, sessionWorkspace, {
      contextInjection: "continuation-skip",
    });
    expect(recovered.shouldRecordCompletedBootstrapTurn).toBe(true);
    expect(recovered.contextFiles).toContainEqual(
      expect.objectContaining({ content: "Recovered instructions" }),
    );
  });

  it("remaps injected paths into the prompt workspace while accounting keeps source paths", async () => {
    const agents = "Sandboxed agent instructions";
    const workspace = await makeWorkspace("remap-workspace", { "AGENTS.md": agents });
    const promptWorkspace = await makeWorkspace("remap-prompt");

    const result = await prepare(workspace, workspace, {
      effectiveWorkspace: promptWorkspace,
    });

    expect(result.contextFiles).toContainEqual(instructions(promptWorkspace, agents));
    expect(result.bootstrapInjectionStats).toContainEqual(
      expect.objectContaining({
        path: path.join(workspace, "AGENTS.md"),
        rawChars: agents.length,
        injectedChars: agents.length,
        truncated: false,
      }),
    );
  });

  it("keeps same-workspace bootstrap output byte-identical", async () => {
    const workspace = await makeWorkspace("same-workspace", {
      "AGENTS.md": "Same workspace instructions",
      "SOUL.md": "Same workspace soul",
    });

    const explicit = await prepare(workspace);
    const omitted = await prepare(workspace, workspace, {
      attempt: { bootstrapWorkspaceDir: undefined },
    });

    expect(explicit).toEqual(omitted);
  });
});
