import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { clearNativeGitHubTokenCache } from "../agents/github-read-identity.js";
import {
  resolveManagedGitHubProfileDir,
  writeManagedGitHubProfileFiles,
} from "../agents/github-tool-identity.js";
import { requireGit } from "../agents/worktrees/git.js";
import { managedWorktrees } from "../agents/worktrees/service.js";
import { getRuntimeConfig } from "../config/io.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { loadTranscriptEventsSync } from "../config/sessions/session-accessor.js";
import * as gitTransport from "../infra/git-object-store-transport.js";
import * as processExec from "../process/exec.js";
import { captureSessionControllerSettlement } from "../sessions/session-controller.lifecycle.js";
import { getRpcSource } from "../sessions/session-controller.rpc-sources.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { controlUiClient } from "./server.sessions.create.projects.test-support.js";
import { loadGatewaySessionEntryReadOnlyAsync } from "./session-utils-store.js";
import { dispatchInboundMessageMock } from "./test-helpers.js";
import {
  directSessionReq,
  setupGatewaySessionsHandlerTestHarness,
} from "./test/server-sessions.test-helpers.js";
import {
  AUTHORIZATION,
  TOKEN,
  URL as REPOSITORY_URL,
  fixture,
} from "./worker-environments/repository-git-pack.test-support.js";

vi.mock("../agents/github-oauth-client.js", () => ({
  verifyGitHubCredential: async () => ({
    status: "available",
    account: { accountId: 123, login: "fixture" },
  }),
}));

afterEach(async () => {
  dispatchInboundMessageMock.mockReset();
  await closeOpenClawStateDatabaseAsync();
});

const { createSessionStoreDir } = setupGatewaySessionsHandlerTestHarness();

test.each(
  (["clone", "refresh", "default base"] as const).flatMap((operation) =>
    (["allowed", "retired", "rotated"] as const).map((identity) => ({ operation, identity })),
  ),
)(
  "sessions.create fences $operation Git effects when its identity is $identity",
  async ({ operation, identity }) => {
    const git = await fixture({ setupRecipe: false });
    const remote = path.join(git.root, "remote.git");
    await requireGit(remote, ["config", "uploadpack.allowFilter", "true"]);
    await requireGit(remote, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
    vi.stubEnv("OPENCLAW_STATE_DIR", git.root);
    vi.stubEnv("GH_TOKEN", "");
    vi.stubEnv("GITHUB_TOKEN", "");
    await createSessionStoreDir();
    const profileId = "ghp_11111111111111111111111111111111";
    const profileDir = resolveManagedGitHubProfileDir({
      agentId: "main",
      scope: "system",
      profileId,
    });
    await writeManagedGitHubProfileFiles(profileDir, { login: "fixture", token: TOKEN });
    const selected = {
      ...getRuntimeConfig(),
      gateway: { projects: { nativeGitHubSearch: true } },
      tools: { github: { profileId } },
    };
    setRuntimeConfigSnapshot(selected);
    const runCommand = processExec.runCommandWithTimeout;
    vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation((argv, options) => {
      if (argv[0] !== "git") {
        return runCommand(argv, options);
      }
      const commandOptions = typeof options === "number" ? { timeoutMs: options } : options;
      return runCommand(
        argv.map((arg) => (arg === REPOSITORY_URL ? git.endpoint : arg)),
        {
          ...commandOptions,
          env: Object.fromEntries(
            Object.entries(commandOptions.env ?? {}).map(([key, value]) => [
              key,

              // nosemgrep: security.opengrep.ghsa-j425-whc4-4jgc.openclaw-dangerous-host-env-override-pivots
              key.startsWith("GIT_CONFIG_KEY_") &&
              (value === `http.${new URL(REPOSITORY_URL).origin}/.extraHeader` ||
                value === `http.${REPOSITORY_URL}.extraHeader`)
                ? `http.${git.endpoint}/.extraHeader`
                : value,
            ]),
          ),
        },
      );
    });
    dispatchInboundMessageMock.mockResolvedValue({
      queuedFinal: false,
      counts: { block: 0, final: 0, tool: 0 },
    });
    const broadcast = vi.fn();
    let sequence = 0;
    const chatErrors = () =>
      broadcast.mock.calls
        .filter(([event, data]) => event === "chat" && data.state === "error")
        .map(([, data]) => data.errorMessage);
    const create = async (worktree = false) => {
      const created = await directSessionReq<{ key: string; runId: string }>(
        "sessions.create",
        {
          agentId: "main",
          label: `Identity proof ${sequence++}`,
          message: "Inspect the repository",
          projectGitUrl: REPOSITORY_URL,
          ...(worktree
            ? {
                worktree: true,
                worktreeName: "identity-proof",
                worktreeBaseRef: "origin/fresh-base",
              }
            : {}),
        },
        { ...controlUiClient, context: { broadcast } },
      );
      expect(created.ok, JSON.stringify(created.error)).toBe(true);
      expect(created.payload).toMatchObject({ runStarted: true });
      const { key, runId } = created.payload!;
      const target = await loadGatewaySessionEntryReadOnlyAsync(key, { agentId: "main" });
      await captureSessionControllerSettlement({
        scope: target.storePath,
        identities: [key],
      });
      expect(getRpcSource(runId)).toBeUndefined();
      const entry = (await loadGatewaySessionEntryReadOnlyAsync(key, { agentId: "main" })).entry;
      expect(entry, JSON.stringify(chatErrors())).toBeDefined();
      return { runId, entry };
    };
    if (operation === "refresh") {
      const warm = await create();
      expect(warm.entry?.projectId, JSON.stringify(chatErrors())).toBeDefined();
      await requireGit(path.join(git.root, "remote.git"), ["branch", "fresh-base", git.later]);
      git.requests.length = 0;
      dispatchInboundMessageMock.mockClear();
    }
    let reachedBoundary = false;
    const revoke = async () => {
      reachedBoundary = true;
      if (identity === "retired") {
        setRuntimeConfigSnapshot({ ...selected, tools: {} });
      } else if (identity === "rotated") {
        await writeManagedGitHubProfileFiles(profileDir, {
          login: "fixture",
          token: `${TOKEN}-rotated`,
        });
      }
    };
    if (operation === "clone") {
      const mkdir = fs.mkdir;
      vi.spyOn(fs, "mkdir").mockImplementation(async (target, options) => {
        const result = await mkdir(target, options);
        if (String(target).startsWith(path.join(git.root, "projects") + path.sep)) {
          await revoke();
        }
        return result;
      });
    } else {
      const transport = gitTransport.withGitObjectStoreTransport;
      vi.spyOn(gitTransport, "withGitObjectStoreTransport").mockImplementation(
        (cwd, command, run) =>
          transport(cwd, command, async (staging, objects) => {
            if (operation === "default base") {
              expect(git.requests.length).toBeGreaterThan(0);
              expect(git.requests.every((authorization) => authorization === AUTHORIZATION)).toBe(
                true,
              );
              git.requests.length = 0;
            }
            await revoke();
            return await run(staging, objects);
          }),
      );
    }
    const created = await create(operation === "refresh");
    expect(
      reachedBoundary,
      JSON.stringify({
        errors: chatErrors(),
        pending: created.entry?.pendingWorktree,
        projectId: created.entry?.projectId,
      }),
    ).toBe(true);
    if (identity === "allowed") {
      expect(git.requests.length).toBeGreaterThan(0);
      expect(git.requests.every((authorization) => authorization === AUTHORIZATION)).toBe(true);
      expect(created.entry?.projectId, JSON.stringify(chatErrors())).toBeDefined();
      expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
      expect(chatErrors()).toEqual([]);
      expect(created.entry?.pendingWorktree).toBeUndefined();
      expect(await fs.readFile(path.join(created.entry!.spawnedCwd!, "input.txt"), "utf8")).toBe(
        "later private content\n",
      );
      if (created.entry?.worktree) {
        await managedWorktrees.remove({
          id: created.entry.worktree.id,
          reason: "test-cleanup",
          allowSnapshotLoss: true,
        });
      }
    } else {
      expect(git.requests).toEqual([]);
      expect(created.entry?.projectId).toBeUndefined();
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
      expect(broadcast).toHaveBeenCalledWith(
        "chat",
        expect.objectContaining({
          runId: created.runId,
          state: "error",
          errorMessage: expect.stringContaining("GitHub"),
        }),
        expect.anything(),
      );
    }
  },
);

test.each([
  {
    name: "credentialless auth failure with opt-in disabled",
    nativeGitHubSearch: false,
    configuredToken: false,
    sharedProfile: false,
    stderr: "fatal: Authentication failed for 'https://github.com/x/y.git/'",
    message: "GitHub authentication is required",
    hint: true,
  },
  {
    name: "credentialless private-not-found with opt-in disabled",
    nativeGitHubSearch: false,
    configuredToken: false,
    sharedProfile: false,
    stderr:
      "remote: Repository not found.\nfatal: repository 'https://github.com/x/y.git/' not found",
    message: "The repository was not found or is private",
    hint: true,
  },
  {
    name: "rejected configured token with opt-in disabled",
    nativeGitHubSearch: false,
    configuredToken: true,
    sharedProfile: false,
    stderr: "fatal: Authentication failed for 'https://github.com/x/y.git/'",
    message: "GitHub rejected the active Control UI credential",
    hint: false,
  },
  {
    name: "shared identity auth failure with opt-in enabled",
    nativeGitHubSearch: true,
    configuredToken: false,
    sharedProfile: true,
    stderr: "fatal: Authentication failed for 'https://github.com/x/y.git/'",
    message: "GitHub rejected the active Control UI credential",
    hint: false,
  },
])(
  "sessions.create checkout diagnostic mentions the shared identity opt-in only when credentialless and disabled ($name)",
  async ({ nativeGitHubSearch, configuredToken, sharedProfile, stderr, message, hint }) => {
    clearNativeGitHubTokenCache();
    const git = await fixture({ setupRecipe: false });
    vi.stubEnv("OPENCLAW_STATE_DIR", git.root);
    vi.stubEnv("GH_TOKEN", "");
    vi.stubEnv("GITHUB_TOKEN", "");
    vi.stubEnv("GH_CONFIG_DIR", path.join(git.root, "absent-gh-config"));
    await createSessionStoreDir();
    const gateway = {
      projects: { nativeGitHubSearch },
      ...(configuredToken ? { controlUi: { github: { token: TOKEN } } } : {}),
    };
    if (sharedProfile) {
      const profileId = "ghp_22222222222222222222222222222222";
      await writeManagedGitHubProfileFiles(
        resolveManagedGitHubProfileDir({ agentId: "main", scope: "system", profileId }),
        { login: "fixture", token: TOKEN },
      );
      setRuntimeConfigSnapshot({
        ...getRuntimeConfig(),
        tools: { github: { profileId } },
        gateway,
      });
    } else {
      setRuntimeConfigSnapshot({ ...getRuntimeConfig(), tools: {}, gateway });
    }
    const runCommand = processExec.runCommandWithTimeout;
    vi.spyOn(processExec, "runCommandWithTimeout").mockImplementation((argv, options) => {
      if (argv[0] === "git" && argv[1] === "clone") {
        return Promise.resolve({
          stdout: "",
          stderr,
          code: 128,
          signal: null,
          killed: false,
          termination: "exit" as const,
        });
      }
      return runCommand(argv, options);
    });
    dispatchInboundMessageMock.mockResolvedValue({
      queuedFinal: false,
      counts: { block: 0, final: 0, tool: 0 },
    });
    const broadcast = vi.fn();
    const created = await directSessionReq<{ key: string; runId: string }>(
      "sessions.create",
      {
        agentId: "main",
        label: "Checkout diagnostic",
        message: "Inspect the repository",
        projectGitUrl: REPOSITORY_URL,
      },
      { ...controlUiClient, context: { broadcast } },
    );
    expect(created.ok, JSON.stringify(created.error)).toBe(true);
    const { key } = created.payload!;
    const target = await loadGatewaySessionEntryReadOnlyAsync(key, { agentId: "main" });
    await captureSessionControllerSettlement({
      scope: target.storePath,
      identities: [key],
    });
    const errors = broadcast.mock.calls
      .filter(([event, data]) => event === "chat" && data.state === "error")
      .map(([, data]) => data.errorMessage as string);
    expect(errors.length).toBeGreaterThan(0);
    const errorMessage = errors.join("\n");
    expect(errorMessage).toContain(message);
    if (hint) {
      expect(errorMessage).toContain("gateway.projects.nativeGitHubSearch");
    } else {
      expect(errorMessage).not.toContain("nativeGitHubSearch");
    }
    const settled = await loadGatewaySessionEntryReadOnlyAsync(key, { agentId: "main" });
    const failureNotice = loadTranscriptEventsSync({
      agentId: "main",
      sessionKey: key,
      storePath: target.storePath,
      sessionId: settled.entry!.sessionId,
    }).find((event) => {
      const e = event as { type?: string; details?: { runId?: string } };
      return e.type === "custom_message" && e.details?.runId === created.payload!.runId;
    }) as { details?: { desktopNotice?: string } } | undefined;
    const desktopNotice = failureNotice?.details?.desktopNotice;
    expect(desktopNotice).toBeDefined();
    if (hint) {
      expect(desktopNotice).toContain("gateway.projects.nativeGitHubSearch");
      expect(desktopNotice!.split(/(?<=[.!?])\s+|\r?\n/u)).toHaveLength(1);
    } else {
      expect(desktopNotice).not.toContain("nativeGitHubSearch");
    }
    expect(settled.entry?.projectId).toBeUndefined();
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  },
);
