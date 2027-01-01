import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { ExecApprovalsMigrationRequiredError } from "../infra/exec-approvals-migration-gate.js";
import * as execApprovalsStore from "../infra/exec-approvals-store.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import * as projects from "../projects/project-registry.js";
import { createChannelTestPluginBase, createTestRegistry } from "../test-utils/channel-plugins.js";
import { expectText } from "../test-utils/text-assertions.js";
import * as ttsSettings from "../tts/tts-settings.js";
import { gateAgentToolExecution } from "./agent-tool-availability.js";
import {
  prepareEffectiveExecPolicy,
  preparePromptExecPolicy,
} from "./agent-tools.execution-policy.js";
import * as resolution from "./embedded-agent-runner/model.registry-resolution.js";
import { configFor, modelDefinition } from "./model-auth.fixtures.test-support.js";
import * as preparedModelCatalog from "./prepared-model-catalog.js";
import { prepareConfiguredModelAliases } from "./prepared-model-runtime.configured-completion.js";
import { assertSandboxPath } from "./sandbox-paths.js";
import { sessionProjectGuidanceSource } from "./session-project-guidance.js";
import { AuthStorage, ModelRegistry } from "./sessions/index.js";
import {
  buildConfiguredAgentSystemPrompt,
  buildConfiguredAgentSystemPromptParts,
} from "./system-prompt-config.js";
import { buildAgentHarnessBasePrompt } from "./system-prompt-harness-base.js";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";
import { makeProviderModelFixture } from "./test-helpers/provider-model-fixture.js";
import * as gateway from "./tools/in-process-gateway.js";
import { git, initializeGitFixture } from "./worktrees/git-fixture.test-support.js";

vi.mock("../tts/tts-settings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tts/tts-settings.js")>()),
  buildTtsSystemPromptHintAsync: vi.fn(async () => undefined),
}));

afterEach(() => vi.restoreAllMocks());

function modelConfig(
  aliases: Record<string, string>,
  defaults: NonNullable<OpenClawConfig["agents"]>["defaults"] = {},
  config: OpenClawConfig = { plugins: { enabled: false } },
): OpenClawConfig {
  const models = Object.fromEntries(
    Object.entries(aliases).map(([ref, alias]) => [ref, { alias }]),
  );
  return {
    ...config,
    agents: { ...config.agents, defaults: { ...defaults, models } },
  };
}

function unexpectedRuntimeWork(): never {
  throw new Error("Prompt rendering must not select models, create stores, or discover providers");
}

function preparedOwner(
  config: OpenClawConfig,
  modelIds: string[],
  agentId = "main",
  manifestFixture?: Parameters<typeof createPluginMetadataSnapshotFixture>[0],
  provider = "fixture",
) {
  const configuredRuntimeModels = modelIds.map((modelId) => ({
    provider,
    modelId,
    model: makeProviderModelFixture({
      provider,
      id: modelId,
      api: "openai-responses",
      baseUrl: "https://models.example.test/v1",
    }),
  }));
  const entries = configuredRuntimeModels.map(({ provider: modelProvider, modelId, model }) => ({
    provider: modelProvider,
    id: modelId,
    name: model.name,
  }));
  const templateAuthStorage = AuthStorage.inMemory({});
  const configuredModelAliases = prepareConfiguredModelAliases(
    {
      input: { config, agentId, agentDir: `/tmp/openclaw/${agentId}/agent` },
      env: {},
      authStore: { version: 1, profiles: {} },
      templateAuthStorage,
      credentials: {},
      providerIds: [provider],
      configuredModelRefs: modelIds.map((modelId) => ({ provider, modelId })),
      configuredRuntimeModels,
      runtimeCapabilityModels: [],
      configuredGeneratedCatalogPluginIds: [],
    },
    {
      pluginMetadataSnapshot: createPluginMetadataSnapshotFixture(manifestFixture),
      inlineProviderModels: [],
      remoteCatalog: null,
      configuredCatalogEntries: entries,
    },
    ModelRegistry.inMemory(templateAuthStorage),
    configuredRuntimeModels,
  );
  return {
    isCurrent: vi.fn(() => true),
    configuredModelAliases,
    findConfiguredRuntimeModel: unexpectedRuntimeWork,
    createStores: vi.fn(unexpectedRuntimeWork),
    loadFullModelCatalog: vi.fn(unexpectedRuntimeWork),
  };
}

function buildPrompt(
  params: Omit<Parameters<typeof buildConfiguredAgentSystemPrompt>[0], "workspaceDir">,
): Promise<string> {
  return buildConfiguredAgentSystemPrompt({
    workspaceDir: "/tmp/openclaw",
    ...params,
  });
}

function reasoningConfig(
  text?: boolean,
  native?: boolean,
  discordNative?: boolean,
): OpenClawConfig {
  return {
    commands: { text, native },
    ...(discordNative === undefined
      ? {}
      : { channels: { discord: { commands: { native: discordNative } } } }),
  };
}

describe("buildConfiguredAgentSystemPrompt", () => {
  function docsPrompt(
    sourcePath: string,
    overrides: Partial<Parameters<typeof buildConfiguredAgentSystemPrompt>[0]> = {},
  ) {
    return buildConfiguredAgentSystemPrompt({
      workspaceDir: "/workspace",
      config: { tools: { fs: { workspaceOnly: true } } },
      toolNames: ["read"],
      sourcePath,
      docsPath: path.join(sourcePath, "docs"),
      ...overrides,
    });
  }

  it("matches docs guidance to the available retrieval tools", async () => {
    const local = "/opt/openclaw";
    const offline = await docsPrompt(local);
    expect(offline).not.toContain(local);
    expect(offline).toContain("say the docs could not be checked and mark recall as unverified");
    const web = await docsPrompt(local, { toolNames: ["read", "web_fetch"] });
    expect(web).toContain("read the docs mirror first when a web tool exists");
    expect(web).not.toContain(local);
    const shell = await docsPrompt(local, {
      toolNames: ["read", "exec"],
      effectiveExecPolicy: prepareEffectiveExecPolicy({
        config: { tools: { fs: { workspaceOnly: true } } },
        model: {},
      }),
    });
    expect(shell).toContain(`Docs: ${path.join(local, "docs")}`);
  });

  it("uses the effective session policy and root instead of the configured flag", async () => {
    const full = await docsPrompt("/opt/openclaw", {
      sessionPermissionPolicy: { mode: "full", root: "/workspace" },
    });
    expect(full).toContain("Source: /opt/openclaw");
    expect(full).not.toContain("tools.fs.workspaceOnly ON");
    const confined = await docsPrompt("/repo", {
      config: { tools: { fs: { workspaceOnly: false } } },
      runtimeCwd: "/repo",
      sessionPermissionPolicy: { mode: "workspace", root: "/repo/docs" },
    });
    expect(confined).toContain("tools.fs.workspaceOnly ON");
    expect(confined).toContain(
      "stay under the file-tool root /repo/docs, preferably `/repo/docs/.openclaw/tmp/`",
    );
    expect(confined).not.toContain("stay in working directory");
    expect(confined).toContain(`Docs: ${path.join("/repo", "docs")}`);
    expect(confined).toContain("Source: https://github.com/openclaw/openclaw");
    const inside = await docsPrompt("/repo", {
      config: { tools: { fs: { workspaceOnly: false } } },
      runtimeCwd: "/repo/docs",
      sessionPermissionPolicy: { mode: "workspace", root: "/repo" },
    });
    expect(inside).toContain("stay in working directory, preferably `.openclaw/tmp/`");
  });

  it("uses the working directory, not the agent workspace, as the fallback root", async () => {
    const cwd = { runtimeCwd: "/repo" };
    expect(await docsPrompt("/workspace", cwd)).toContain("Docs: https://docs.openclaw.ai");
    expect(await docsPrompt("/repo", cwd)).toContain("Source: /repo");
  });

  it("resolves aliases and registered siblings but respects strict participation", async () => {
    const base = useAutoCleanupTempDirTracker(onTestFinished).make("openclaw-docs-");
    const repo = await initializeGitFixture(base, "repo", "seed.txt", "fixture");
    const root = path.join(base, "bound");
    const sibling = path.join(base, "sibling");
    const alias = path.join(base, "alias");
    for (const tree of [root, sibling]) {
      await git(repo, "worktree", "add", "--quiet", "--detach", tree);
      await fs.mkdir(path.join(tree, "docs"));
    }
    await fs.symlink(root, alias, "junction");
    await fs.writeFile(path.join(root, "docs", "docs.json"), "{}\n");
    await expect(
      assertSandboxPath({
        filePath: path.join(alias, "docs", "docs.json"),
        cwd: root,
        root,
        allowLinkedWorktrees: true,
      }),
    ).rejects.toThrow(/escapes/i);
    const aliasPrompt = await docsPrompt(alias, { runtimeCwd: root });
    expect(aliasPrompt).toContain(`Docs: ${path.join(root, "docs")}`);
    expect(aliasPrompt).toContain(`Source: ${root}`);
    expect(aliasPrompt).not.toContain(alias);
    await expect(
      assertSandboxPath({
        filePath: path.join(root, "docs", "docs.json"),
        cwd: root,
        root,
        allowLinkedWorktrees: true,
      }),
    ).resolves.toMatchObject({ resolved: path.join(root, "docs", "docs.json") });
    const siblingPrompt = await docsPrompt(sibling, { runtimeCwd: root });
    expect(siblingPrompt).toContain(`Docs: ${path.join(sibling, "docs")}`);
    expect(siblingPrompt).toContain(`Source: ${sibling}`);
    const strict = await docsPrompt(sibling, {
      config: {},
      runtimeCwd: root,
      participationCeiling: { kind: "send", profileId: "guest", sessionKey: "agent:main:test" },
    });
    expect(strict).not.toContain(sibling);
    expect(strict).toContain("Docs: https://docs.openclaw.ai");
    const escape = path.join(root, "external");
    await fs.symlink(repo, escape, "junction");
    expect(await docsPrompt(escape, { runtimeCwd: root })).not.toContain(escape);
  });

  it("tries the installed docs when workspace docs are outside the read root", async () => {
    const prompt = await docsPrompt("/workspace", {
      runtimeCwd: "/app",
      docsPath: "/workspace/docs",
      docsPathCandidates: ["/workspace/docs", "/app/docs"],
      sourcePath: "/app",
    });
    expect(prompt).toContain("Docs: /app/docs");
    expect(prompt).not.toContain("docs could not be checked");
  });

  it("keeps the participant ceiling out of the shared workspace banner", async () => {
    const participantRoot = "/participant";
    const ceiling = {
      kind: "send",
      profileId: "guest",
      sessionKey: "agent:main:test",
      permission: "guarded",
      source: {
        agentId: "main",
        sessionId: "guest-session",
        lifecycleRevision: null,
        creatorProfileId: "guest",
        root: participantRoot,
      },
    } as const;
    const owner = await docsPrompt("/opt/openclaw", {
      config: {},
      sessionPermissionPolicy: { mode: "full", root: "/workspace" },
    });
    const participant = await docsPrompt("/opt/openclaw", {
      config: {},
      sessionPermissionPolicy: {
        mode: "guarded",
        sourceMode: "full",
        root: "/workspace",
        execPolicy: { security: "allowlist", ask: "always" },
      },
      participationCeiling: ceiling,
    });
    expect(owner).not.toContain("tools.fs.workspaceOnly ON");
    expect(participant).not.toContain("tools.fs.workspaceOnly ON");
    expect(participant).not.toContain(participantRoot);
    expect(participant).toContain("Docs: https://docs.openclaw.ai");
    expect(participant).not.toContain("/opt/openclaw");
  });

  it("falls back when a listed shell tool refuses execution", async () => {
    const shellPrompt = (
      exec: NonNullable<OpenClawConfig["tools"]>["exec"],
      execOverrides?: Parameters<typeof prepareEffectiveExecPolicy>[0]["execOverrides"],
    ) => {
      const config = { tools: { fs: { workspaceOnly: true }, exec } };
      return docsPrompt("/opt/openclaw", {
        config,
        toolNames: ["read", "exec"],
        effectiveExecPolicy: prepareEffectiveExecPolicy({ config, model: {}, execOverrides }),
      });
    };
    const denied = await shellPrompt({ mode: "deny" });
    expect(denied).not.toContain("/opt/openclaw");
    expect(denied).toContain("Docs: https://docs.openclaw.ai");
    expect(denied).toContain("say the docs could not be checked");
    expect(await shellPrompt({ host: "node", mode: "full" })).not.toContain("/opt/openclaw");
    expect(await shellPrompt({ mode: "full" })).toContain("Docs: /opt/openclaw/docs");
    const allowlistOnly = await shellPrompt({ host: "gateway", mode: "allowlist" });
    expect(allowlistOnly).not.toContain("/opt/openclaw");
    expect(allowlistOnly).toContain("Docs: https://docs.openclaw.ai");
    expect(allowlistOnly).toContain("say the docs could not be checked");
    expect(await shellPrompt({ host: "gateway", mode: "ask" })).toContain(
      "Docs: /opt/openclaw/docs",
    );
    expect(await shellPrompt({ host: "node", mode: "full" }, { host: "gateway" })).toContain(
      "Docs: /opt/openclaw/docs",
    );
    expect(await shellPrompt({ host: "gateway", mode: "full" }, { host: "node" })).not.toContain(
      "/opt/openclaw",
    );
  });

  it("falls back when the Gateway approval store denies a listed full-mode shell", async () => {
    const config = {
      tools: { fs: { workspaceOnly: true }, exec: { host: "gateway", mode: "full" } },
    } as const;
    const execApprovals = { version: 1, defaults: { security: "deny" } } as const;
    const storeRead = vi
      .spyOn(execApprovalsStore, "loadExecApprovalsReadOnlyAsync")
      .mockResolvedValue(execApprovals);
    const deniedPolicy = preparePromptExecPolicy({ config, model: {}, execApprovals });
    const resolveDenied = vi.fn(deniedPolicy.resolveHostExecPolicy);
    const denied = await docsPrompt("/opt/openclaw", {
      config,
      toolNames: ["read", "exec"],
      effectiveExecPolicy: deniedPolicy.effectiveExecPolicy,
      resolveHostExecPolicy: resolveDenied,
    });
    expect(resolveDenied).toHaveBeenCalledTimes(1);
    expect(denied).not.toContain("/opt/openclaw");
    expect(denied).toContain("Docs: https://docs.openclaw.ai");
    expect(denied).toContain("say the docs could not be checked");
    const sessionPermissionPolicy = { mode: "full", root: "/workspace" } as const;
    const explicitFull = await docsPrompt("/opt/openclaw", {
      config,
      toolNames: ["read", "exec"],
      requireWorkspaceOnly: true,
      sessionPermissionPolicy,
      ...preparePromptExecPolicy({
        config,
        model: {},
        sessionPermissionPolicy,
      }),
    });
    expect(explicitFull).toContain("Docs: /opt/openclaw/docs");
    expect(storeRead).not.toHaveBeenCalled();
  });

  it("does not resolve the host approval policy without a listed shell or unreachable docs", async () => {
    const config = {
      tools: { fs: { workspaceOnly: true }, exec: { host: "gateway", mode: "full" } },
    } as const;
    const policy = preparePromptExecPolicy({ config, model: {} });
    const resolveHostExecPolicy = vi.fn(policy.resolveHostExecPolicy);
    const noShell = await docsPrompt("/opt/openclaw", {
      config,
      toolNames: ["read"],
      effectiveExecPolicy: policy.effectiveExecPolicy,
      resolveHostExecPolicy,
    });
    expect(noShell).toContain("Docs: https://docs.openclaw.ai");
    const reachable = await docsPrompt("/workspace", {
      config,
      toolNames: ["read", "exec"],
      effectiveExecPolicy: policy.effectiveExecPolicy,
      resolveHostExecPolicy,
    });
    expect(reachable).toContain("Docs: /workspace/docs");
    expect(resolveHostExecPolicy).not.toHaveBeenCalled();
  });

  it("keeps the session scratch banner stable for an invited participant", async () => {
    const ceiling = {
      kind: "send",
      profileId: "guest",
      sessionKey: "agent:main:test",
      permission: "workspace",
      source: {
        agentId: "main",
        sessionId: "guest-session",
        lifecycleRevision: null,
        creatorProfileId: "guest",
        root: "/guest",
      },
    } as const;
    const owner = await docsPrompt("/opt/openclaw", {
      config: {},
      sessionPermissionPolicy: { mode: "workspace", root: "/workspace" },
    });
    const participant = await docsPrompt("/opt/openclaw", {
      config: {},
      sessionPermissionPolicy: {
        mode: "workspace",
        sourceMode: "workspace",
        root: "/guest",
        sourceRoot: "/workspace",
        execPolicy: { security: "allowlist", ask: "always" },
      },
      participationCeiling: ceiling,
    });
    const scratchLine = (prompt: string) =>
      prompt.split("\n").find((line) => line.includes("tools.fs.workspaceOnly ON"));
    expect(scratchLine(owner)).toContain("preferably `.openclaw/tmp/`");
    expect(scratchLine(participant)).toBe(scratchLine(owner));
    expect(participant).toContain("`/guest/.openclaw/tmp/`");
    expect(owner).not.toContain("/guest");
    expect(participant).toContain("Docs: https://docs.openclaw.ai");
    const nestedOwner = await docsPrompt("/opt/openclaw", {
      config: {},
      runtimeCwd: "/repo",
      sessionPermissionPolicy: { mode: "workspace", root: "/repo/docs" },
    });
    const nestedParticipant = await docsPrompt("/opt/openclaw", {
      config: {},
      runtimeCwd: "/repo",
      sessionPermissionPolicy: {
        mode: "workspace",
        sourceMode: "workspace",
        root: "/guest",
        sourceRoot: "/repo/docs",
        execPolicy: { security: "allowlist", ask: "always" },
      },
      participationCeiling: ceiling,
    });
    expect(scratchLine(nestedOwner)).toContain("`/repo/docs/.openclaw/tmp/`");
    expect(scratchLine(nestedParticipant)).toBe(scratchLine(nestedOwner));
    expect(nestedParticipant).toContain("`/guest/.openclaw/tmp/`");
    const parts = await buildConfiguredAgentSystemPromptParts({
      workspaceDir: "/workspace",
      runtimeCwd: "/repo",
      config: {},
      toolNames: ["read"],
      sessionPermissionPolicy: {
        mode: "workspace",
        sourceMode: "workspace",
        root: "/guest",
        sourceRoot: "/repo/docs",
        execPolicy: { security: "allowlist", ask: "always" },
      },
      participationCeiling: ceiling,
    });
    expect(scratchLine(parts.systemPrompt)).toBe(scratchLine(nestedOwner));
    expect(parts.systemPrompt).not.toContain("/guest");
    expect(parts.turnEnvironment).toContain("`/guest/.openclaw/tmp/`");
  });

  it("falls back when a participant allowlist miss is denied despite ask", async () => {
    const config = {
      tools: { fs: { workspaceOnly: true }, exec: { host: "gateway", mode: "ask" } },
    } as const;
    const ceiling = {
      kind: "send",
      profileId: "guest",
      sessionKey: "agent:main:test",
      permission: "workspace",
      execPolicy: { security: "allowlist", ask: "always", denyMisses: true },
      source: {
        agentId: "main",
        sessionId: "guest-session",
        lifecycleRevision: null,
        creatorProfileId: "guest",
        root: "/guest",
      },
    } as const;
    const sessionPermissionPolicy = {
      mode: "workspace",
      sourceMode: "workspace",
      root: "/guest",
      sourceRoot: "/workspace",
      execPolicy: { security: "allowlist", ask: "always", denyMisses: true },
    } as const;
    const policy = preparePromptExecPolicy({
      config,
      agentId: "main",
      model: {},
      sessionPermissionPolicy,
      participationCeiling: ceiling,
      execApprovals: { version: 1 },
    });
    expect(policy.effectiveExecPolicy.participationDenyMisses).toBe(true);
    const resolveHostExecPolicy = vi.fn(policy.resolveHostExecPolicy);
    const prompt = await docsPrompt("/opt/openclaw", {
      config,
      toolNames: ["read", "exec"],
      sessionPermissionPolicy,
      participationCeiling: ceiling,
      effectiveExecPolicy: policy.effectiveExecPolicy,
      resolveHostExecPolicy,
    });
    expect(prompt).not.toContain("/opt/openclaw");
    expect(prompt).toContain("Docs: https://docs.openclaw.ai");
    expect(resolveHostExecPolicy).toHaveBeenCalledTimes(1);
  });

  it("keeps local docs reachable through an approved allowlist command", async () => {
    const config = {
      tools: {
        fs: { workspaceOnly: true },
        exec: { host: "gateway", mode: "allowlist" },
      },
    } as const;
    const promptFor = (pattern: string) =>
      docsPrompt("/opt/openclaw", {
        config,
        toolNames: ["read", "exec"],
        ...preparePromptExecPolicy({
          config,
          agentId: "main",
          model: {},
          execApprovals: {
            version: 1,
            agents: { main: { allowlist: [{ pattern }] } },
          },
        }),
      });
    const approved = await promptFor("cat");
    expect(approved).toContain("Docs: /opt/openclaw/docs");
    expect(approved).toContain("read docs first via `exec` shell commands");
    expect(approved).toContain("the confined `read` tool cannot open this path");
    expect(approved).not.toContain("say the docs could not be checked");
    const miss = await promptFor("ls");
    expect(miss).not.toContain("/opt/openclaw");
    expect(miss).toContain("Docs: https://docs.openclaw.ai");
    expect(miss).toContain("say the docs could not be checked");
    const markerOnly = await docsPrompt("/opt/openclaw", {
      config,
      toolNames: ["read", "exec"],
      ...preparePromptExecPolicy({
        config,
        agentId: "main",
        model: {},
        execApprovals: {
          version: 1,
          agents: {
            main: {
              allowlist: [
                {
                  pattern: `=command:${createHash("sha256").update("cat '/opt/openclaw/docs/docs.json'").digest("hex").slice(0, 16)}`,
                  source: "allow-always",
                },
              ],
            },
          },
        },
      }),
    });
    expect(markerOnly).not.toContain("/opt/openclaw");
    expect(markerOnly).toContain("Docs: https://docs.openclaw.ai");
    expect(markerOnly).toContain("say the docs could not be checked");
  });

  it("selects the approved installed docs behind an unreachable workspace copy", async () => {
    const config = {
      tools: {
        fs: { workspaceOnly: true },
        exec: { host: "gateway", mode: "allowlist" },
      },
    } as const;
    const prompt = await docsPrompt("/opt/openclaw", {
      config,
      runtimeCwd: "/repo",
      toolNames: ["read", "exec"],
      docsPath: "/workspace/docs",
      docsPathCandidates: ["/workspace/docs", "/opt/openclaw/docs"],
      ...preparePromptExecPolicy({
        config,
        agentId: "main",
        model: {},
        execApprovals: {
          version: 1,
          agents: {
            main: {
              allowlist: [
                {
                  pattern: `=command:${createHash("sha256").update("cat '/opt/openclaw/docs/gateway/configuration.md'").digest("hex").slice(0, 16)}`,
                  source: "allow-always",
                },
                {
                  pattern: `=command:${createHash("sha256").update("cat '/opt/openclaw/docs/concepts/system-prompt.md'").digest("hex").slice(0, 16)}`,
                  source: "allow-always",
                },
              ],
            },
          },
        },
      }),
    });
    expect(prompt).toContain("Docs: /opt/openclaw/docs");
    expect(prompt).not.toContain("Docs: /workspace/docs");
    expect(prompt).toContain("read docs first via `exec` shell commands");
  });

  it("keeps local docs for a participant when the docs command is approved", async () => {
    const config = {
      tools: { fs: { workspaceOnly: true }, exec: { host: "gateway", mode: "ask" } },
    } as const;
    const ceiling = {
      kind: "send",
      profileId: "guest",
      sessionKey: "agent:main:test",
      permission: "workspace",
      execPolicy: { security: "allowlist", ask: "always", denyMisses: true },
      source: {
        agentId: "main",
        sessionId: "guest-session",
        lifecycleRevision: null,
        creatorProfileId: "guest",
        root: "/guest",
      },
    } as const;
    const sessionPermissionPolicy = {
      mode: "workspace",
      sourceMode: "workspace",
      root: "/guest",
      sourceRoot: "/workspace",
      execPolicy: { security: "allowlist", ask: "always", denyMisses: true },
    } as const;
    const prompt = await docsPrompt("/opt/openclaw", {
      config,
      toolNames: ["read", "exec"],
      sessionPermissionPolicy,
      participationCeiling: ceiling,
      ...preparePromptExecPolicy({
        config,
        agentId: "main",
        model: {},
        sessionPermissionPolicy,
        participationCeiling: ceiling,
        execApprovals: {
          version: 1,
          agents: { main: { allowlist: [{ pattern: "cat" }] } },
        },
      }),
    });
    expect(prompt).toContain("Docs: /opt/openclaw/docs");
    expect(prompt).not.toContain("say the docs could not be checked");
  });

  it("keeps local docs when a scheduled target requires approval", async () => {
    const config = {
      tools: {
        fs: { workspaceOnly: true },
        exec: { host: "gateway", mode: "allowlist" },
      },
    } as const;
    const scheduled = await docsPrompt("/opt/openclaw", {
      config,
      toolNames: ["read", "exec"],
      ...preparePromptExecPolicy({
        config,
        agentId: "main",
        model: {},
        scheduledExecTarget: { host: "gateway", ask: "always" },
        execApprovals: { version: 1 },
      }),
    });
    expect(scheduled).toContain("Docs: /opt/openclaw/docs");
    const unscheduled = await docsPrompt("/opt/openclaw", {
      config,
      toolNames: ["read", "exec"],
      ...preparePromptExecPolicy({
        config,
        agentId: "main",
        model: {},
        execApprovals: { version: 1 },
      }),
    });
    expect(unscheduled).not.toContain("/opt/openclaw");
    expect(unscheduled).toContain("Docs: https://docs.openclaw.ai");
  });

  it("falls back to public docs when exec approvals need migration", async () => {
    const config = {
      tools: { fs: { workspaceOnly: true }, exec: { host: "gateway", mode: "full" } },
    } as const;
    const prompt = await docsPrompt("/opt/openclaw", {
      config,
      toolNames: ["read", "exec"],
      effectiveExecPolicy: prepareEffectiveExecPolicy({ config, model: {} }),
      resolveHostExecPolicy: async () => {
        throw new ExecApprovalsMigrationRequiredError("/state/exec-approvals.json");
      },
    });
    expect(prompt).not.toContain("/opt/openclaw");
    expect(prompt).toContain("Docs: https://docs.openclaw.ai");
    expect(prompt).toContain("say the docs could not be checked");
  });

  it("suggests a project only when this conversation can move to a registered destination", async () => {
    const workspace = {
      id: "workspace:main",
      displayName: "Workspace",
      source: "workspace" as const,
      repoRoot: "/workspace",
    };
    const website = {
      id: "website",
      displayName: "Website",
      source: "registered" as const,
      repoRoot: "/website",
    };
    const config = { agents: { entries: { main: { workspace: workspace.repoRoot } } } };
    const catalog = vi.spyOn(projects, "listProjectRegistry").mockResolvedValue([workspace]);
    const prompt = (
      projectId?: string,
      toolNames = ["session_project"],
      sessionKey = "agent:main:chat",
    ) =>
      buildPrompt({
        config,
        agentId: "main",
        runtimeInfo: { sessionKey },
        toolNames,
        prepareSessionProjectGuidance: sessionProjectGuidanceSource({
          workspaceDir: workspace.repoRoot,
          config,
          agentId: "main",
          sessionKey,
          entry: { sessionId: "chat", updatedAt: 1, projectId },
          senderIsOwner: true,
        }),
      });
    const hint = "You are in the default workspace";
    expect(await prompt()).not.toContain(hint);
    catalog.mockResolvedValue([workspace, website]);
    const eligible = await prompt();
    expect(eligible).toContain(hint);
    expectText(eligible, ['{"id":"website","name":"Website"}', "as your first tool call"]);
    const home = await prompt(workspace.id, ["session_project"], "agent:main:main");
    expect(home).toContain("separate project session");
    expect(home.split("## Session project")[1]?.split("\n## ")[0]).not.toContain("sessions_spawn");
    expect(home).toContain('{"id":"website","name":"Website"}');
    expect(home).not.toContain("call session_project with action move");
    expect(await prompt(workspace.id)).toContain(hint);
    expect(await prompt("workspace:another-agent")).not.toContain(hint);
    expect(await prompt(website.id)).not.toContain(hint);
    expect(await prompt(undefined, [])).not.toContain(hint);
    vi.spyOn(gateway, "getInProcessGatewayToolContext").mockReturnValue({
      startupRequiredAgentId: "main",
    } as ReturnType<typeof gateway.getInProcessGatewayToolContext>);
    expect(await prompt(undefined, ["session_project", "sessions_create"])).toContain(
      "call sessions_create with its projectId",
    );
    expect(await prompt()).toContain("call session_project with action move");
  });

  it.each([
    ["OpenClaw", true],
    ["crestodian", true],
    ["main", true],
    ["openclaw", false],
  ] as const)(
    "explains only configured reserved-ID collisions in both prompt surfaces (%s, configured=%s)",
    async (id, configured) => {
      const config: OpenClawConfig = {
        agents: {
          entries: configured
            ? { [id]: { name: "OpenClaw", tools: { alsoAllow: ["openclaw"] } } }
            : {},
        },
        tools: { exec: { mode: "full" } },
      };
      const prompts = [
        await buildPrompt({
          config,
          agentId: id,
          toolNames: ["exec"],
          runtimeInfo: { channel: "webchat" },
        }),
        buildAgentHarnessBasePrompt({ config, toolNames: ["exec"] }),
      ];
      for (const prompt of prompts) {
        expect(prompt.includes("reserved for the system agent")).toBe(configured && id !== "main");
        if (configured && id !== "main") {
          expect(prompt).toContain(`Agent id "${id.toLowerCase()}" is reserved`);
          expect(prompt).toContain("preserving its workspace, sessions, bindings, and credentials");
          expect(prompt).toContain(
            "Full Access or a tool allowlist does not resolve this collision",
          );
        }
        expect(prompt).toContain("do not send users to it with free-form setup");
        expect(prompt).toContain(
          "verify the target is not this Gateway. Use exec or SSH under normal approvals",
        );
        expect(prompt).toContain("its setup state never blocks remote work");
      }
    },
  );

  it.each<[string, string, OpenClawConfig, boolean]>([
    ["disabled routes", "discord", reasoningConfig(false, false), false],
    ["channel disables native", "discord", reasoningConfig(false, true, false), false],
    ["channel enables native", "discord", reasoningConfig(false, false, true), true],
    ["native auto on", "discord", reasoningConfig(false), true],
    ["native auto off", "slack", reasoningConfig(false), false],
    ["text enabled", "discord", reasoningConfig(undefined, false), true],
    ["text-only surface", "webchat", reasoningConfig(false, false), true],
  ])("renders reasoning command guidance for %s", async (_name, channel, config, enabled) => {
    const registry = createTestRegistry(
      ["discord", "slack"].map((id) => ({
        pluginId: id,
        source: "test",
        plugin: {
          ...createChannelTestPluginBase({
            id,
            capabilities: { nativeCommands: true, chatTypes: ["direct"] },
          }),
          commands: { nativeCommandsAutoEnabled: id === "discord" },
        },
      })),
    );
    const previous = captureActivePluginRegistrySnapshot();
    onTestFinished(() => restoreActivePluginRegistrySnapshot(previous));
    setActivePluginRegistry(registry);
    const prompt = await buildPrompt({
      config,
      runtimeInfo: { channel },
      reasoningLevel: "stream",
    });
    expect(prompt).toContain("Reasoning=stream; hidden unless on/stream.");
    expect(prompt.includes("Toggle /reasoning")).toBe(enabled);
    expect(prompt.includes("/status shows when enabled.")).toBe(enabled);
  });

  it.each([
    { toolNames: ["exec"] },
    { toolNames: ["exec", "openclaw"] },
    { toolNames: ["exec", "gateway", "openclaw"] },
    { toolNames: ["gateway", "openclaw"] },
  ])(
    "points updates at the serving install's procedure with tools $toolNames",
    async ({ toolNames }) => {
      const config: OpenClawConfig = { commands: { restart: false } };
      const prompts = [
        await buildPrompt({ config, toolNames, runtimeInfo: { channel: "webchat" } }),
        buildAgentHarnessBasePrompt({ config, toolNames }),
      ];
      for (const prompt of prompts) {
        expect(prompt).not.toContain("maintenance tools, not exec or detached jobs");
        expect(prompt).not.toContain("perform the work with `gateway`");
        expect(prompt).not.toContain("restart, config, channels");
        expect(prompt).not.toContain("For an update request, use the Control UI");
        expect(prompt).not.toContain("For updates there, use `openclaw update --yes`");
        for (const rule of [
          "Updates: when an owner asks",
          "use the serving installation's own procedure",
          'docs: install/updating, "From chat"',
          "keep its install method",
          "Keep a working restart path",
          "If runtime admission refuses, report that and do not bypass it with `exec`",
        ]) {
          expect(prompt).toContain(rule);
        }
        expect(prompt).not.toContain("exact revision");
        expect(prompt.includes("`gateway` runs `update.run` (built-in-updater installs)")).toBe(
          toolNames.includes("gateway"),
        );
      }
    },
  );

  it.each([{ toolNames: [] }, { toolNames: ["gateway"] }])(
    "keeps bounded local config recovery available with tools $toolNames",
    async ({ toolNames }) => {
      for (const prompt of [
        await buildPrompt({ toolNames, runtimeInfo: { channel: "webchat" } }),
        buildAgentHarnessBasePrompt({ toolNames }),
      ]) {
        const recovery = prompt.split("\n").find((line) => line.startsWith("Config recovery:"));
        for (const rule of [
          "blocks a requested local repair",
          "the file and exec access you have",
          "Prefer `openclaw config`",
          "save a rollback copy",
          "repair narrowly",
          "validate",
          "read back",
        ]) {
          expect(recovery).toContain(rule);
        }
        expect(recovery).toContain("still apply.");
        for (const guard of [
          "Approvals",
          "read-only config",
          "containment",
          "disabled tools",
          "access policies",
        ]) {
          expect(recovery?.split("read back.")[1]).toContain(guard);
        }
        expect(prompt).not.toContain("Exact commands need no helper inference");
      }
    },
  );

  it("recommends only the tools this turn can call", async () => {
    const refuse = (name: string) => {
      const listed = createStubTool(name);
      return gateAgentToolExecution(listed, `${name} is refused on this turn.`);
    };
    const skillsPrompt =
      "<available_skills>\n  <skill>\n    <name>demo</name>\n    <location>/skills/demo/SKILL.md</location>\n  </skill>\n</available_skills>";
    const prompt = await buildPrompt({
      tools: [
        createStubTool("read"),
        refuse("skills_read"),
        refuse("screen"),
        createStubTool("portal"),
      ],
      capabilityToolNames: ["read", "portal"],
      skillsPrompt,
    });
    expectText(prompt, ["read exact `<location>` with `read` before acting."], ["skills_read"]);
    expect(prompt).not.toMatch(/^- screen\b/m);
    expect(prompt).not.toContain("Use `screen` to drive");
    expect(prompt).toContain("portal");
  });

  it("routes config through openclaw without restating its exact commands", async () => {
    const toolNames = ["openclaw", "exec"];
    for (const prompt of [
      await buildPrompt({ toolNames }),
      buildAgentHarnessBasePrompt({ toolNames }),
    ]) {
      expect(prompt).toContain("models/providers go through `openclaw`.");
      expect(prompt).not.toContain("config set <path> <value>");
    }
  });

  it.each([{ toolNames: [] }, { toolNames: ["gateway"] }])(
    "does not recommend disabled update or restart commands with tools $toolNames",
    async ({ toolNames }) => {
      const disabled = await buildPrompt({
        toolNames,
        runtimeInfo: { channel: "webchat" },
        config: { commands: { restart: false } },
      });
      expectText(disabled, [], ["`/update`", "`/restart`"]);
      expect(disabled).toContain("Keep a working restart path");
      expect(disabled).toContain("Toggle /reasoning; /status shows when enabled.");
      const enabled = await buildPrompt({
        toolNames,
        runtimeInfo: { channel: "webchat" },
        config: {},
      });
      expect(enabled).toContain("`/update`");
    },
  );

  it.each(["minimal", "none"] as const)(
    "skips full-only preparation in %s mode and refreshes the next full prompt",
    async (promptMode) => {
      const hint = vi
        .spyOn(ttsSettings, "buildTtsSystemPromptHintAsync")
        .mockResolvedValue("Fixture first voice guidance.");
      const config = modelConfig({ "fixture/model": "Before" });
      const owner = preparedOwner(config, ["model"]);
      const params = {
        config,
        preparedModelRuntime: owner,
        includeMemorySection: false,
      };
      const full = await buildPrompt(params);
      expectText(full, ["- Before: fixture/model", "Fixture first voice guidance."]);
      hint.mockClear();
      owner.isCurrent.mockClear();
      const reduced = await buildPrompt({ ...params, promptMode });
      expect(hint).not.toHaveBeenCalled();
      expect(owner.isCurrent).not.toHaveBeenCalled();
      expectText(reduced, [], ["## Model Aliases", "## Voice (TTS)"]);
      expect(await buildPrompt(params)).toBe(full);

      owner.isCurrent.mockReturnValue(false);
      const nextConfig = modelConfig({ "fixture/model": "After" });
      params.config = nextConfig;
      params.preparedModelRuntime = preparedOwner(nextConfig, ["model"]);
      hint.mockResolvedValue("Fixture current voice guidance.");
      hint.mockClear();
      expect(await buildPrompt({ ...params, promptMode })).toBe(reduced);
      expect(hint).not.toHaveBeenCalled();
      const refreshed = await buildPrompt(params);
      expectText(refreshed, ["- After: fixture/model"], ["- Before: fixture/model"]);
      expectText(refreshed, ["Fixture current voice guidance."], ["Fixture first voice guidance."]);
      expect(owner.createStores).not.toHaveBeenCalled();
      expect(owner.loadFullModelCatalog).not.toHaveBeenCalled();
    },
  );

  it.each<{
    name: string;
    config: OpenClawConfig;
    modelIds?: string[];
    agentId?: string;
    provider?: string;
    manifestFixture?: Parameters<typeof createPluginMetadataSnapshotFixture>[0];
    alias: string;
    model?: string;
    excluded?: string[];
  }>([
    ...(["model", "provider"] as const).map((kind) => {
      const provider = kind === "model" ? "fixture" : "legacy-fixture";
      const authoredRef = kind === "model" ? "fixture/legacy" : "legacy-fixture/current";
      return {
        name: `authored ${kind} alias`,
        provider,
        manifestFixture: {
          plugins: [
            {
              id: "fixture",
              providers: ["fixture"],
              ...(kind === "model"
                ? {
                    modelIdNormalization: {
                      providers: { fixture: { aliases: { legacy: "current" } } },
                    },
                  }
                : { modelCatalog: { aliases: { "legacy-fixture": { provider: "fixture" } } } }),
            },
          ],
        },
        config: modelConfig(
          { [authoredRef]: "Friendly" },
          { model: `${provider}/current`, modelPolicy: { allow: ["Friendly"] } },
          {},
        ),
        alias: "Friendly",
      };
    }),
    {
      name: "unlisted custom alias",
      modelIds: [],
      alias: "Custom",
      model: "unlisted",
      config: modelConfig(
        { "fixture/unlisted": "Custom" },
        {},
        {
          plugins: { enabled: false },
          ...configFor("fixture", "https://custom.invalid/v1", { api: "openai-completions" }),
        },
      ),
    },
    ...(["agent-owned", "inherited"] as const).map((policyOwner) => ({
      name: `${policyOwner} manual policy`,
      agentId: "writer",
      modelIds: ["current", "other"],
      alias: "Writer",
      excluded: ["- Shared:", "- Other:"],
      config: modelConfig(
        { "fixture/current": "Shared", "fixture/other": "Other" },
        {
          model: "fixture/current",
          modelPolicy: policyOwner === "inherited" ? { allow: ["Shared"] } : undefined,
        },
        {
          plugins: { enabled: false },
          agents: {
            entries: {
              writer: {
                modelPolicy:
                  policyOwner === "agent-owned" ? { allow: ["fixture/current"] } : undefined,
                models: {
                  "fixture/current": { alias: "Writer" },
                  ...(policyOwner === "inherited" ? { "fixture/other": { alias: "Shared" } } : {}),
                },
              },
            },
          },
        },
      ),
    })),
    {
      name: "shared bare alias",
      modelIds: ["current", "other"],
      alias: "Shared",
      model: "other",
      excluded: ["- Shared: fixture/current"],
      config: modelConfig(
        { "fixture/current": "Shared", "fixture/other": "Shared" },
        { model: "fixture/current" },
      ),
    },
  ])(
    "publishes only the supported target for $name",
    async ({
      config,
      modelIds = ["current"],
      agentId = "main",
      provider = "fixture",
      manifestFixture,
      alias,
      model = "current",
      excluded = [],
    }) => {
      const owner = preparedOwner(config, modelIds, agentId, manifestFixture, provider);
      const prompt = await buildPrompt({
        config,
        agentId,
        preparedModelRuntime: owner,
      });
      expect(prompt).toContain(`- ${alias}: ${provider}/${model}`);
      for (const text of excluded) {
        expect(prompt).not.toContain(text);
      }
      expect(owner.configuredModelAliases).toEqual([{ provider, model, alias }]);
    },
  );

  it("prepares each alias with its own literal catalog model", async () => {
    const ids = ["vision", "fixture/vision"];
    const config = modelConfig(
      { "fixture/vision": "Plain", "fixture/fixture/vision": "Literal" },
      { model: "fixture/vision" },
      {
        plugins: { enabled: false },
        ...configFor("fixture", "https://models.example.test/v1", {
          api: "openai-responses",
          models: ids.map((id) => modelDefinition(id)),
        }),
      },
    );
    const resolve = vi.spyOn(resolution, "resolveExplicitModelWithRegistry");
    const owner = preparedOwner(config, ids);
    expect(
      resolve.mock.calls.map(([params]) => [params.modelId, params.preparedCatalogModel?.id]),
    ).toEqual(expect.arrayContaining(ids.map((id) => [id, id])));
    const prompt = await buildPrompt({ config, agentId: "main", preparedModelRuntime: owner });
    expectText(prompt, ["- Plain: fixture/vision", "- Literal: fixture/fixture/vision"]);
  });

  it("keeps admitted aliases when their borrowed snapshot retires without rediscovery", async () => {
    const config = modelConfig(
      {
        "fixture/current": "Current",
        "fixture/another": "Another",
      },
      { model: "fixture/current" },
    );
    const owner = preparedOwner(config, ["current", "another"], "writer");
    const lookup = vi
      .spyOn(preparedModelCatalog, "getPreparedModelCatalogOwnerSnapshot")
      .mockImplementation(unexpectedRuntimeWork);
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"));
    const params = { config, agentId: "writer" };
    expect(await buildPrompt(params)).not.toContain("## Model Aliases");
    let admitted = "";
    for (let index = 0; index < 3; index++) {
      const prompt = await buildPrompt({ ...params, preparedModelRuntime: owner });
      expectText(prompt, ["- Current: fixture/current", "- Another: fixture/another"]);
      admitted = prompt;
    }
    owner.isCurrent.mockReturnValue(false);
    expect(await buildPrompt({ ...params, preparedModelRuntime: owner })).toBe(admitted);
    const replacementConfig = modelConfig({ "fixture/current": "Replacement" });
    expect(
      await buildPrompt({
        ...params,
        config: replacementConfig,
        preparedModelRuntime: preparedOwner(replacementConfig, ["current"], "writer"),
      }),
    ).toContain("- Replacement: fixture/current");
    expect(lookup).not.toHaveBeenCalled();
    expect(owner.createStores).not.toHaveBeenCalled();
    expect(owner.loadFullModelCatalog).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("keeps configured aliases when a later catalog no longer lists the model", async () => {
    const config = modelConfig(
      { "fixture/current": "Current", "fixture/discovered": "Discovered" },
      { model: "fixture/current" },
    );
    const params = { config, agentId: "main" };
    const listed = await buildPrompt({
      ...params,
      preparedModelRuntime: preparedOwner(config, ["current", "discovered"]),
    });
    expect(listed).toContain("- Discovered: fixture/discovered");
    expect(
      await buildPrompt({ ...params, preparedModelRuntime: preparedOwner(config, ["current"]) }),
    ).toBe(listed);
  });

  it.each([
    { name: "absent", config: undefined },
    { name: "empty", config: {} },
  ])("preserves owner display semantics with $name config", async ({ config }) => {
    const prompt = await buildPrompt({
      config,
      ownerNumbers: ["owner-a"],
      ownerDisplay: "hash",
      ownerDisplaySecret: "caller-secret", // pragma: allowlist secret
    });

    expect(prompt).toContain(
      config
        ? "Allowlisted senders: owner-a. Allowlisted != owner."
        : "Allowlisted senders: 5e50de41a7a7. Allowlisted != owner.",
    );
    expect(prompt).not.toContain("caller-secret");
  });

  const prefer = { subagents: { delegationMode: "prefer" as const } };
  const suggest = { subagents: { delegationMode: "suggest" as const } };
  it.each<[string, OpenClawConfig, string | undefined, boolean, string?]>([
    ["canonical main", {}, "agent:main:main", true],
    ["channel session", {}, "agent:main:slack:channel:C01234567", false],
    ["custom main key", { session: { mainKey: "inbox" } }, "agent:main:inbox", true],
    ["global main key", { session: { scope: "global" } }, "global", true],
    ["no session key", {}, undefined, false],
    ["explicit prefer", { agents: { defaults: prefer } }, "agent:main:dashboard:project", true],
    ["explicit suggest", { agents: { defaults: suggest } }, "agent:main:main", false],
    [
      "per-agent override",
      {
        agents: {
          defaults: suggest,
          entries: { coordinator: prefer },
        },
      },
      undefined,
      true,
      "coordinator",
    ],
  ])("%s", async (_name, config, sessionKey, expected, agentId) => {
    const prompt = await buildPrompt({
      config,
      agentId: agentId ?? "main",
      runtimeInfo: { sessionKey },
      toolNames: ["sessions_spawn", "subagents"],
    });
    expect(prompt.includes("## Delegation")).toBe(expected);
  });
});
