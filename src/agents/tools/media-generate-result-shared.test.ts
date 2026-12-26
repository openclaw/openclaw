import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.sqlite-entry.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { localWorkspaceProjectionPath } from "../../gateway/worker-environments/local-workspace-checkout.js";
import * as workspaceProjection from "../../gateway/worker-environments/local-workspace-projection.js";
import { STAGED_INPUT_GITIGNORE } from "../../media/staged-inputs.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { resolveSessionAgentIds } from "../agent-scope.js";
import { resolveAttemptSpawnWorkspaceDir } from "../embedded-agent-runner/run/attempt-thread-helpers.js";
import { resolveSandboxConfigForAgent } from "../sandbox/config.js";
import type { ResolveSandboxContextParams } from "../sandbox/context.js";
import {
  bindLocalSandboxWorkspace,
  prepareLocalSandboxWorkspace,
} from "../sandbox/local-workspace.js";
import { createSandboxTestContext } from "../sandbox/test-fixtures.js";
import { createHostSandboxFsBridge } from "../test-helpers/host-sandbox-fs-bridge.js";
import { insertRegistryWorktree } from "../worktrees/registry.js";
import { resolveMediaGenerateToolContext } from "./media-generate-background.js";
import { buildMediaGenerateToolExecutionResult } from "./media-generate-result-shared.js";
import { loadMediaToolReferences } from "./media-tool-shared.js";

const { resolveSandboxContext } = vi.hoisted(() => ({
  resolveSandboxContext: vi.fn<typeof import("../sandbox/context.js").resolveSandboxContext>(),
}));
// mock-isolation: Provisioning stays synthetic so this test never opens real sandbox state.
vi.mock("../sandbox/context.js", () => ({ resolveSandboxContext }));

afterEach(() => {
  clearRuntimeConfigSnapshot();
  vi.restoreAllMocks();
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO2f7z8AAAAASUVORK5CYII=",
  "base64",
);
// Staging copies opaque bytes; the audio and video cases exercise that same boundary.
const mediaFixtures = {
  image: { type: "image", filename: "image.png", bytes: png },
  music: { type: "audio", filename: "track.wav", bytes: Buffer.from("test audio") },
  video: { type: "video", filename: "clip.mp4", bytes: Buffer.from("test video") },
} as const;

type Result = Awaited<ReturnType<typeof buildMediaGenerateToolExecutionResult>>;
type ContextOptions = Parameters<typeof resolveMediaGenerateToolContext>[1];
type BuildOptions = Parameters<typeof buildMediaGenerateToolExecutionResult>[0];

function projection(
  workspaceDir: string,
  dispose = vi.fn(),
  fsBridge = createHostSandboxFsBridge(workspaceDir),
) {
  return createSandboxTestContext({
    overrides: { workspaceDir, fsBridge, [Symbol.dispose]: dispose },
  });
}

async function expectStaged(result: Result, workspace: string, expectedBytes = png) {
  const [relativePath] = result.details.sandboxPaths as string[];
  if (!relativePath) {
    throw new Error("Expected a sandbox path for the generated media");
  }
  await expect(fs.readFile(path.join(workspace, relativePath))).resolves.toEqual(expectedBytes);
  return relativePath;
}

function expectUnavailable(result: Result, reason = "Sandbox copy unavailable") {
  expect(result.details.sandboxPaths).toBeUndefined();
  expect(result.wakeResult).toContain(reason);
}

async function fixture(kind: BuildOptions["kind"] = "image") {
  const root = tempDirs.make("generated-media-result-");
  const workspace = path.join(root, "workspace");
  await fs.mkdir(workspace);
  const { type, filename, bytes } = mediaFixtures[kind];
  const mediaPath = path.join(root, filename);
  await fs.writeFile(mediaPath, bytes);
  const sandbox = { root: workspace, bridge: createHostSandboxFsBridge(workspace) };
  const acquireSandbox = async () => ({ ...sandbox, [Symbol.dispose]() {} });
  const params = {
    kind,
    result: { provider: "test", model: "test", attempts: [] },
    attachments: [{ type, path: mediaPath }],
    mediaUrls: [mediaPath],
    maxBytes: 1024,
    details: {},
  };
  const build = (overrides: Partial<BuildOptions> = {}) =>
    buildMediaGenerateToolExecutionResult({ ...params, ...overrides });
  const context = (options: ContextOptions) => {
    setRuntimeConfigSnapshot(options?.config ?? {});
    const resolved = resolveMediaGenerateToolContext(
      `${kind}GenerationProviders`,
      { sandbox, ...options },
      { warn: vi.fn(), error: vi.fn() },
      true,
    );
    if (!resolved) {
      throw new Error("Expected a media tool context");
    }
    return resolved;
  };
  const expectDelivery = (result: Result) => {
    expect(result.attachments).toEqual(params.attachments);
    expect(result.details.paths).toEqual(params.mediaUrls);
  };
  return { root, workspace, sandbox, acquireSandbox, build, context, expectDelivery };
}

it("stages only the current outputs for follow-up references and retains delivery paths", async () => {
  const { root, workspace, sandbox, acquireSandbox, build, expectDelivery } = await fixture();
  await fs.writeFile(path.join(root, "other-session.png"), png);
  const result = await build({ sandbox: acquireSandbox });
  const relativePath = await expectStaged(result, workspace);
  expect(relativePath).toMatch(/^media\/inbound\/openclaw-staged-[^/]+\/image\.png$/);
  expect(new Set(await fs.readdir(path.dirname(path.join(workspace, relativePath))))).toEqual(
    new Set([".gitignore", "image.png"]),
  );
  await expect(
    fs.readFile(path.join(workspace, path.dirname(relativePath), ".gitignore"), "utf8"),
  ).resolves.toBe(STAGED_INPUT_GITIGNORE);
  expectDelivery(result);
  expect(result.contentText).toContain(`Sandbox file: "${relativePath}"`);
  expect(result.wakeResult).toBe(result.contentText);

  const references = await loadMediaToolReferences({
    inputs: [relativePath],
    toolName: "image_generate",
    expectedKind: "image",
    sandbox: { ...sandbox, workspaceOnly: true },
    maxBytes: 1024,
    mapMedia: (media) => media.buffer,
  });
  expect(references[0]?.source).toEqual(png);
});

it("leaves non-sandboxed results and remote-only video outputs unchanged", async () => {
  const { workspace, acquireSandbox, build } = await fixture();
  const result = await build();
  expect(result.details.sandboxPaths).toBeUndefined();
  expect(result.contentText).not.toContain("Sandbox");

  const url = "https://example.com/generated.mp4";
  const remote = await build({
    kind: "video",
    sandbox: acquireSandbox,
    attachments: [{ type: "video", url }],
    mediaUrls: [url],
  });
  expect(remote.details.paths).toEqual([url]);
  expect(remote.contentText).not.toContain("Sandbox");
  await expect(fs.readdir(workspace)).resolves.toEqual([]);
});

it.each(["size limit", "read-only workspace"])(
  "keeps delivery and reports unavailable copies on %s",
  async (failure) => {
    const { workspace, sandbox, acquireSandbox, build, expectDelivery } = await fixture();
    if (failure === "read-only workspace") {
      vi.spyOn(sandbox.bridge, "createFileExclusive").mockRejectedValue(
        new Error("Sandbox path is read-only"),
      );
    }
    const result = await build({
      sandbox: acquireSandbox,
      maxBytes: failure === "size limit" ? 1 : 1024,
    });
    expectDelivery(result);
    expectUnavailable(result, "Sandbox copy unavailable:");
    await expect(fs.readdir(workspace)).resolves.toEqual([]);
  },
);

it.each([
  ["image", "."],
  ["image", "chapters/one"],
  ["music", "."],
  ["music", "chapters/one"],
  ["video", "."],
  ["video", "chapters/one"],
] as const)(
  "stages detached %s output after closing the managed rw worktree at %s",
  async (kind, subdir) => {
    await withOpenClawTestState({ label: "detached-media-worktree" }, async (state) => {
      const { build, context, expectDelivery } = await fixture(kind);
      const agentId = "main";
      const sessionKey = `agent:main:subagent:${randomUUID()}`;
      const config: OpenClawConfig = {
        agents: { defaults: { sandbox: { mode: "all", workspaceAccess: "rw" } } },
      };
      setRuntimeConfigSnapshot(config);
      const worktree = {
        id: randomUUID(),
        name: "image",
        repoFingerprint: "media-test",
        repoRoot: state.path("repo"),
        path: state.path("worktree"),
        branch: "openclaw/image",
        baseRef: "main",
        ownerKind: "session" as const,
        ownerId: sessionKey,
        createdAt: 1,
        lastActiveAt: 1,
      };
      const canonicalCwd = path.join(worktree.path, subdir);
      const projectedRoot = await localWorkspaceProjectionPath({ worktree, env: state.env });
      const projectedCwd = path.join(projectedRoot, subdir);
      await fs.mkdir(canonicalCwd, { recursive: true });
      await fs.mkdir(projectedCwd, { recursive: true });
      await insertRegistryWorktree(state.env, worktree);
      await upsertSessionEntryCore(
        { agentId, sessionKey, env: state.env },
        {
          sessionId: randomUUID(),
          worktree: { id: worktree.id, branch: worktree.branch, repoRoot: worktree.repoRoot },
        },
      );
      // Only checkout reuse, checkpoint I/O and the container are substituted. Both
      // acquisitions run the registered session/worktree ownership and containment checks.
      vi.spyOn(workspaceProjection, "reuseLocalWorkspaceProjection").mockResolvedValue(
        projectedRoot,
      );
      vi.spyOn(workspaceProjection, "checkpointLocalWorkspace").mockResolvedValue(undefined);
      const acquire = async (selection: ResolveSandboxContextParams) => {
        if (!selection.agentId || !selection.sessionKey) {
          throw new Error("Expected an agent-scoped sandbox request");
        }
        const cfg = selection.config ?? {};
        const prepared = await prepareLocalSandboxWorkspace({
          cfg,
          agentId: selection.agentId,
          sessionKey: selection.sessionKey,
          workspaceDir: selection.workspaceDir,
          sandbox: resolveSandboxConfigForAgent(cfg, selection.agentId),
          assertCurrent: selection.assertCurrent,
        });
        if (!prepared) {
          throw new Error("Expected the registered managed worktree");
        }
        const fsBridge = createHostSandboxFsBridge(prepared.workspaceDir);
        const sandbox = createSandboxTestContext({
          overrides: {
            sessionKey: selection.sessionKey,
            workspaceDir: prepared.workspaceDir,
            workspaceCwd: prepared.workspaceCwd,
            workspaceSource: "managed-worktree",
            fsBridge,
            backend: {
              id: "docker",
              runtimeId: "image-test",
              runtimeLabel: "image-test",
              workdir: "/workspace",
              buildExecSpec: vi.fn(),
              runShellCommand: vi.fn(),
            },
          },
        });
        bindLocalSandboxWorkspace(sandbox, prepared);
        return {
          ...sandbox,
          fsBridge,
          workspaceCwd: prepared.workspaceCwd,
          [Symbol.dispose]: prepared[Symbol.dispose],
        };
      };
      resolveSandboxContext.mockImplementation(acquire);
      const media = await (async () => {
        using origin = await acquire({ config, agentId, sessionKey, workspaceDir: canonicalCwd });
        expect(origin.workspaceCwd).toBe(projectedCwd);
        expect(origin.workspaceAccess).toBe("rw");
        const spawnWorkspaceDir = resolveAttemptSpawnWorkspaceDir({
          sandbox: origin,
          resolvedWorkspace: canonicalCwd,
        });
        expect(spawnWorkspaceDir).toBeUndefined();
        return context({
          config,
          agentSessionKey: sessionKey,
          sandboxAgentId: agentId,
          workspaceDir: origin.workspaceCwd,
          cwd: origin.workspaceCwd,
          spawnWorkspaceDir,
          sandbox: { root: origin.workspaceDir, bridge: origin.fsBridge },
        });
      })();
      const result = await build({ sandbox: media.acquireOutputSandbox });
      expect(resolveSandboxContext).toHaveBeenLastCalledWith(
        expect.objectContaining({ agentId, sessionKey, workspaceDir: canonicalCwd }),
      );
      expectDelivery(result);
      const relativePath = await expectStaged(result, projectedRoot, mediaFixtures[kind].bytes);
      expect(path.basename(relativePath)).toBe(mediaFixtures[kind].filename);
    });
  },
);

it("reacquires a different admitted policy owner after projection closure and rejects rerouting", async () => {
  const requesterAgentId = "work";
  const { workspace, sandbox, build, context: makeContext } = await fixture();
  const originalWrite = vi
    .spyOn(sandbox.bridge, "createFileExclusive")
    .mockRejectedValue(new Error("Originating projection has closed"));
  const dispose = vi.fn();
  const skillsSnapshot = {
    prompt: "admitted skills",
    skills: [],
    librarySelections: [{ skillId: "s", revision: "r", name: "s", ownerProfileId: "o" }],
  };
  const config = { agents: { entries: { main: {}, work: {} } } };
  resolveSandboxContext.mockImplementation(async (selection) => {
    resolveSessionAgentIds({ ...selection, config });
    return projection(workspace, dispose);
  });
  const context = makeContext({
    config,
    agentSessionKey: `agent:${requesterAgentId}:cron:generated:run:current`,
    sandboxSessionKey: "agent:main:policy",
    sandboxAgentId: "main",
    requesterAgentId,
    workspaceDir: "/closed/projection",
    spawnWorkspaceDir: "/canonical/worktree",
    skillsSnapshot,
  });
  expect(context.taskOptions()).toMatchObject({
    requesterAgentId,
    sessionKey: `agent:${requesterAgentId}:cron:generated:run:current`,
  });
  const result = await build({ sandbox: context.acquireOutputSandbox });
  expect(resolveSandboxContext).toHaveBeenCalledWith({
    config,
    sessionKey: "agent:main:policy",
    agentId: "main",
    workspaceDir: "/canonical/worktree",
    skillsSnapshot,
    execOverrides: undefined,
    assertCurrent: expect.any(Function),
  });
  await expectStaged(result, workspace);
  expect(originalWrite).not.toHaveBeenCalled();
  expect(dispose).toHaveBeenCalledOnce();

  const otherWorkspace = tempDirs.make("other-sandbox-");
  resolveSandboxContext.mockResolvedValue(projection(otherWorkspace, dispose));
  const refused = await build({ sandbox: context.acquireOutputSandbox });
  expectUnavailable(refused);
  await expect(fs.readdir(otherWorkspace)).resolves.toEqual([]);
  expect(dispose).toHaveBeenCalledTimes(2);
});

it.each([
  "read-only before completion",
  "no-access before completion",
  "workspace before completion",
  "backend before completion",
  "limit before completion",
  "reload during acquisition",
  "reload after gitignore",
  "unrelated reload",
])("revalidates foreground staging policy: %s", async (transition) => {
  const { workspace, sandbox, build, context: makeContext, expectDelivery } = await fixture();
  const config: OpenClawConfig = {
    agents: {
      defaults: { sandbox: { mode: "all", workspaceAccess: "rw" } },
      entries: { main: { workspace }, work: { workspace } },
    },
  };
  const context = makeContext({
    config,
    agentSessionKey: "agent:work:generated",
    sandboxSessionKey: "agent:main:policy",
    sandboxAgentId: "main",
    requesterAgentId: "work",
    spawnWorkspaceDir: workspace,
  });
  const replacement: OpenClawConfig = structuredClone(config);
  if (transition.startsWith("workspace")) {
    replacement.agents!.entries!.work!.workspace = path.join(workspace, "replacement");
  } else if (transition.startsWith("backend")) {
    replacement.agents!.defaults!.sandbox!.backend = "podman";
  } else if (transition.startsWith("limit")) {
    replacement.agents!.defaults!.mediaMaxMb = 1;
  } else if (transition === "unrelated reload") {
    replacement.logging = { level: "debug" };
  } else {
    replacement.agents!.defaults!.sandbox!.workspaceAccess = transition.startsWith("no-access")
      ? "none"
      : "ro";
  }
  const dispose = vi.fn();
  const write = sandbox.bridge.createFileExclusive!.bind(sandbox.bridge);
  const written = vi
    .spyOn(sandbox.bridge, "createFileExclusive")
    .mockImplementation(async (args) => {
      const result = await write(args);
      if (transition === "reload after gitignore") {
        setRuntimeConfigSnapshot(replacement);
      }
      return result;
    });
  resolveSandboxContext.mockImplementation(async () => {
    if (transition === "reload during acquisition") {
      setRuntimeConfigSnapshot(replacement);
    }
    return projection(workspace, dispose, sandbox.bridge);
  });
  if (transition.endsWith("before completion") || transition === "unrelated reload") {
    setRuntimeConfigSnapshot(replacement);
  }
  const result = await build({ sandbox: context.acquireOutputSandbox });
  expectDelivery(result);
  if (transition === "unrelated reload") {
    expect(result.details.sandboxPaths).toHaveLength(1);
    expect(resolveSandboxContext).toHaveBeenLastCalledWith(
      expect.objectContaining({ config: replacement }),
    );
    expect(written).toHaveBeenCalledTimes(2);
  } else {
    expectUnavailable(
      result,
      "Sandbox copy unavailable: Error: The requesting sandbox configuration has changed",
    );
    expect(written).toHaveBeenCalledTimes(transition === "reload after gitignore" ? 1 : 0);
  }
  if (transition.startsWith("reload ") || transition === "unrelated reload") {
    expect(dispose).toHaveBeenCalledOnce();
  }
});

it("refuses to reuse a captured bridge without a sandbox session", async () => {
  const { workspace, build, context: makeContext } = await fixture();
  const context = makeContext({ config: {} });
  const result = await build({ sandbox: context.acquireOutputSandbox });
  expectUnavailable(result, "The requesting sandbox session is unavailable");
  await expect(fs.readdir(workspace)).resolves.toEqual([]);
});
