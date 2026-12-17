// oxfmt-ignore
import {
  publicationCheckpoint as checkpoint,
  withPublicationToolTransport,
} from "./github-publication-actions.test-support.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { Value } from "typebox/value";
import { expect, onTestFinished, vi } from "vitest";
import {
  SessionGitHubPullRequestContinueResultSchema,
  SessionGitHubPullRequestPrepareResultSchema,
} from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { resolveSandboxConfigForAgent } from "../agents/sandbox/config.js";
import * as sandboxEngine from "../agents/sandbox/docker.js";
import { createSandboxFsBridge } from "../agents/sandbox/fs-bridge.js";
import {
  bindLocalSandboxWorkspace,
  prepareLocalSandboxWorkspace,
} from "../agents/sandbox/local-workspace.js";
import { updateRegistry } from "../agents/sandbox/registry.js";
import { createSandboxTestContext } from "../agents/sandbox/test-fixtures.js";
import type { SandboxContext } from "../agents/sandbox/types.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { createGitHubPublishTool } from "../agents/tools/github-publish-tool.js";
import type { InProcessGatewayCaller } from "../agents/tools/in-process-gateway.js";
import { ensureEmptyWorktreeSource } from "../agents/worktrees/empty-source.js";
import { deleteRegistryWorktree, insertRegistryWorktree } from "../agents/worktrees/registry.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import {
  loadSessionEntryReadOnly,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { addSessionMember } from "../config/sessions/session-sharing-store.js";
import * as skillsRuntime from "../skills/runtime/refresh.js";
import { syncCanonicalGitHubIdentity } from "../state/user-profile-writes.js";
import { admitGitHubPublicationRequester } from "./github-publication-requester.js";
import {
  createPublicationRepositories,
  createRequesterPublicationFixture,
  createGitHubPublicationRequesterFixture,
  guestScopes,
  withPublicationGuestRole,
} from "./github-publication-requester.test-support.js";
import { commandResult, githubPublicationTestMocks } from "./github-publication.test-support.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayRequestOptions } from "./server-methods/types.js";
import { createContext as createRequestContext } from "./server-plugin-in-process-dispatch.test-support.js";
import { createOperatorWsClient } from "./server/ws-connection/authenticated-request-dispatch.test-support.js";
import { prepareGatewayConnectOperatorAccess } from "./server/ws-connection/connect-operator-access.js";
import {
  prepareSessionPrincipalRunAuthority,
  resolveSessionMutationAuthorizationAsync,
} from "./session-sharing-authorization-async.js";
import {
  resolveLocalWorkspaceOwner,
  withLocalWorkspaceProjection,
} from "./worker-environments/local-workspace-projection.js";
import * as workspaceStore from "./worker-environments/local-workspace-store.js";
import { isLocalWorkspaceBaseRefreshRef } from "./worker-environments/workspace-result-inventory.js";

export const mocks = githubPublicationTestMocks();

export function observeManagedLayoutCaptures() {
  let layoutPrepared = false;
  const ensureMounts = skillsRuntime.prepareSandboxMountSources;
  const mounts = vi
    .spyOn(skillsRuntime, "prepareSandboxMountSources")
    .mockImplementation(async (...args) => {
      const created = await ensureMounts(...args);
      layoutPrepared = true;
      return created;
    });
  const observations: string[] = [];
  const withStore = workspaceStore.withLocalWorkspaceStore;
  const storeObserver = vi
    .spyOn(workspaceStore, "withLocalWorkspaceStore")
    .mockImplementation((params, run) =>
      withStore(params, (store) =>
        run({
          ...store,
          manifest: async (row, action) => {
            if (
              layoutPrepared &&
              (action.kind === "probe" || action.kind === "scan") &&
              !action.prehash
            ) {
              observations.push(`${action.kind}:${action.target}`);
            }
            return await store.manifest(row, action);
          },
        }),
      ),
    );
  return {
    observations,
    [Symbol.dispose]() {
      storeObserver.mockRestore();
      mounts.mockRestore();
    },
  };
}

const isolatedGitEnv = (env: NodeJS.ProcessEnv = {}) => ({
  ...process.env,
  ...env,
  GIT_CONFIG_GLOBAL: os.devNull,
  GIT_CONFIG_SYSTEM: os.devNull,
  GH_TOKEN: undefined,
  GITHUB_TOKEN: undefined,
  GH_CONFIG_DIR: undefined,
});

export async function fixture(
  options: {
    fork?: boolean;
    empty?: boolean;
    conflict?: boolean;
    priorPublication?: boolean;
    linked?: boolean;
    newerProjectBase?: boolean;
    unpublishedProjectWork?: boolean;
    baseBranch?: string;
    projectFork?: boolean;
    sandboxLayout?: boolean;
  } = {},
) {
  const original = { ...mocks.findWorktree("session", "unused"), id: randomUUID() };
  mocks.findWorktree.mockImplementation((_kind: string, ownerId: string) => ({
    ...original,
    ownerId,
  }));
  const f = await createRequesterPublicationFixture(checkpoint, "local", undefined, {
    initialLocalChanges: options.empty === true || options.priorPublication === true,
  });
  const local = f.local!;
  const scope = { agentId: "main", sessionKey: f.session.sessionKey };
  const readSession = () => loadSessionEntryReadOnly(scope)!;
  let priorPublication: Awaited<ReturnType<typeof f.coordinator.requestForSessionV2>> | undefined;
  if (options.priorPublication) {
    priorPublication = await f.coordinator.requestForSessionV2(f.request("earlier-pr", f.guest));
    expect(priorPublication.status).toBe("published");
    f.externalWrites.length = 0;
  }
  if (options.linked !== false) {
    await syncCanonicalGitHubIdentity({
      identity: { accountId: 101, login: "contributor" },
      authenticationAlias: { kind: "email", email: "publication-guest@example.test" },
    });
  }
  const upstream = path.join(path.dirname(local.cwd), "upstream");
  const upstreamGit = (...args: string[]) => local.git("-C", upstream, ...args);
  const commitUpstream = async (message: string, files: Record<string, string>) => {
    for (const [file, contents] of Object.entries(files)) {
      await fs.writeFile(path.join(upstream, file), contents);
    }
    await upstreamGit("add", "-A");
    await upstreamGit("commit", "-m", message);
    return upstreamGit("rev-parse", "HEAD");
  };
  await local.git("clone", "--no-local", "--branch", "main", local.cwd, upstream);
  const commonAncestor = await upstreamGit("rev-parse", "HEAD");
  await upstreamGit("checkout", "-b", "topic/existing");
  const headCommit = await commitUpstream("Existing PR work", {
    "pr.txt": "original PR contents\n",
    ...(options.conflict ? { "artifact.txt": "original PR change\n" } : {}),
  });
  await upstreamGit("checkout", "main");
  const baseCommit = await commitUpstream("Newer base work", {
    "newer-base.txt": "base advanced after PR\n",
  });
  if (options.baseBranch && options.baseBranch !== "main") {
    await upstreamGit("branch", options.baseBranch, baseCommit);
  }
  let projectCommit = baseCommit;
  if (options.newerProjectBase) {
    for (let revision = 1; revision <= 5; revision++) {
      projectCommit = await commitUpstream("Advance published project base", {
        "published-base.txt": `Published revision ${revision}\n`,
      });
    }
  }
  if (!options.empty) {
    await local.git("fetch", "--no-write-fetch-head", upstream, "main");
    await local.git("update-ref", "refs/heads/main", projectCommit);
    if (!options.priorPublication) {
      await local.git("reset", "--hard", projectCommit);
    }
    if (options.unpublishedProjectWork) {
      await fs.writeFile(path.join(local.cwd, "notes.txt"), "unpublished project work\n");
      await local.git("add", "notes.txt");
      await local.git("commit", "-m", "Unpublished project work");
    }
  }
  let cwd = local.cwd;
  let emptySource: string | undefined;
  if (options.empty) {
    emptySource = await ensureEmptyWorktreeSource({
      env: process.env,
      ownerId: f.session.sessionKey,
      commitGuard: () => {},
    });
    cwd = path.join(path.dirname(local.cwd), "empty-worktree");
    const previous = mocks.findWorktree("session", f.session.sessionKey);
    await local.git("-C", emptySource, "worktree", "add", "-b", previous.branch, cwd);
    const worktree = { ...previous, path: cwd, repoRoot: emptySource };
    await deleteRegistryWorktree(process.env, previous.id);
    await insertRegistryWorktree(process.env, {
      ...worktree,
      name: "empty PR preparation",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    });
    mocks.findWorktree.mockReturnValue(worktree);
    mocks.findWorktreeById.mockReturnValue(worktree);
    await upsertSessionEntryCore(scope, {
      worktree: { id: worktree.id, branch: worktree.branch, repoRoot: emptySource },
      spawnedCwd: cwd,
      sessionRoot: cwd,
    });
  }
  const git = (...args: string[]) => local.git("-C", cwd, ...args);
  const { baseRepo, headRepo } = createPublicationRepositories(options.fork);
  if (options.projectFork) {
    mocks.resolveRepository.mockResolvedValue({
      ...(await mocks.resolveRepository(cwd)),
      originUrl: `https://github.com/${headRepo.full_name}.git`,
    });
  }
  const pr = {
    number: 7,
    html_url: "https://github.com/openclaw/openclaw/pull/7",
    user: { id: 101, login: "contributor" },
    state: "open",
    draft: false,
    merged: false,
    maintainer_can_modify: true,
    base: { repo: baseRepo, ref: options.baseBranch ?? "main", sha: baseCommit },
    head: { repo: headRepo, ref: "topic/existing", sha: headCommit },
  };
  const branch = { name: pr.head.ref, commit: { sha: pr.head.sha }, protected: false };
  const { runCommandBuffered } =
    await vi.importActual<typeof import("../process/exec.js")>("../process/exec.js");
  const transport = mocks.runCommand.getMockImplementation()!;
  const writes: string[][] = [];
  mocks.runCommand.mockImplementation(
    async (
      argv: string[],
      commandOptions?: { cwd?: string; env?: NodeJS.ProcessEnv; input?: string },
    ) => {
      const method = argv.indexOf("--method");
      if (
        argv.includes("push") ||
        (argv[0] === "gh" && method >= 0 && argv[method + 1] !== "GET")
      ) {
        writes.push(argv);
        throw new Error("PR preparation attempted a GitHub write");
      }
      if (argv[0] === "gh") {
        const endpoint = argv.find((arg) => /^(repos|user)\//u.test(arg))!;
        const reference =
          /^repos\/((?:openclaw|contributor)\/openclaw)\/git\/ref\/heads\/(.+)$/u.exec(endpoint);
        if (reference) {
          const [, repository, ref] = reference;
          return commandResult(
            JSON.stringify({
              ref: `refs/heads/${ref}`,
              sha:
                options.projectFork && repository === baseRepo.full_name && ref === "main"
                  ? baseCommit
                  : await upstreamGit("rev-parse", ref!),
            }),
          );
        }
        const reads: Record<string, unknown> = {
          "repos/openclaw/openclaw": baseRepo,
          "repos/contributor/openclaw": headRepo,
          "user/101": { id: 101, login: "contributor" },
          "repos/openclaw/openclaw/collaborators/contributor/permission": {
            permission: "read",
            user: { id: 101, login: "contributor" },
          },
          "repos/contributor/openclaw/collaborators/contributor/permission": {
            permission: "read",
            user: { id: 101, login: "contributor" },
          },
          [`repos/openclaw/openclaw/pulls/${pr.number}`]: pr,
        };
        const value = endpoint.includes("/branches/") ? branch : reads[endpoint];
        if (!value) {
          throw new Error(`Unexpected GitHub read: ${endpoint}`);
        }
        return commandResult(JSON.stringify(value));
      }
      if (argv.includes("fetch")) {
        return await runCommandBuffered(
          argv.map((arg) =>
            /^https:\/\/github\.com\/(openclaw|contributor)\/openclaw\.git$/u.test(arg)
              ? pathToFileURL(upstream).href
              : arg,
          ),
          {
            ...commandOptions,
            cwd: commandOptions?.cwd ?? cwd,
            timeoutMs: 10_000,
            env: isolatedGitEnv(commandOptions?.env),
          },
        );
      }
      return await transport(argv, commandOptions);
    },
  );
  using owner = await resolveLocalWorkspaceOwner({ ...scope, cfg: f.config });
  if (!owner) {
    throw new Error("Fixture managed workspace unavailable");
  }
  const projection = await withLocalWorkspaceProjection(owner, (state) =>
    state.prepare(options.sandboxLayout ? {} : undefined),
  );
  const sandbox = createSandboxTestContext({
    overrides: {
      sessionKey: f.session.sessionKey,
      workspaceDir: projection,
      containerWorkdir: projection,
      workspaceSource: "managed-worktree",
      backend: {
        id: "docker",
        runtimeId: "fixture",
        runtimeLabel: "fixture",
        workdir: projection,
        buildExecSpec: async () => {
          throw new Error("Fixture does not expose arbitrary exec");
        },
        runShellCommand: async ({ script, args, stdin, signal }) => {
          const result = await runCommandBuffered(
            ["sh", "-c", script, "sandbox-fixture", ...(args ?? [])],
            {
              cwd: projection,
              input: stdin,
              signal,
              timeoutMs: 10_000,
              env: isolatedGitEnv({
                GIT_AUTHOR_NAME: "Guest",
                GIT_AUTHOR_EMAIL: "guest@example.test",
                GIT_COMMITTER_NAME: "Guest",
                GIT_COMMITTER_EMAIL: "guest@example.test",
              }),
            },
          );
          if (result.code === null) {
            throw new Error("Fixture sandbox command did not exit");
          }
          return { code: result.code, stdout: result.stdout, stderr: result.stderr };
        },
      },
    },
  });
  const guestGit = async (...args: string[]) => {
    const result = await sandbox.backend!.runShellCommand({ script: 'git "$@"', args });
    if (result.code !== 0) {
      throw new Error(result.stderr.toString());
    }
    return result.stdout.toString().trim();
  };
  const invoke = async (
    args: Record<string, unknown> = {},
    prepared: SandboxContext | null = sandbox,
    signal?: AbortSignal,
    invocation: {
      sessionKey?: string;
      requester?: "guest" | "maintainer";
      caller?: "guest" | "maintainer" | null;
      client?: GatewayRequestOptions["client"];
    } = {},
  ) => {
    const principal = invocation.requester === "maintainer" ? f.maintainerSource : f.guestSource;
    const caller = invocation.caller === undefined ? invocation.requester : invocation.caller;
    const callerSource = caller === "maintainer" ? f.maintainerSource : f.guestSource;
    const operator =
      caller === null
        ? undefined
        : await prepareGatewayOperatorRunAuthority({
            ...callerSource,
            client: invocation.client ?? callerSource.client,
          });
    using _ = { [Symbol.dispose]: () => operator?.release() };
    const callGateway: InProcessGatewayCaller = async <T>(
      method: string,
      params: Record<string, unknown>,
    ) => {
      const respond = vi.fn();
      await handleGatewayRequest({
        req: { type: "req", id: randomUUID(), method, params },
        client: invocation.client ?? principal.client,
        context: Object.assign(createRequestContext(), principal.context, {
          githubPublicationService: f.coordinator,
          workerSessionPlacementService: f.placements,
        }),
        isWebchatConnect: () => false,
        respond,
        signal,
      });
      expect(respond).toHaveBeenCalledOnce();
      const [ok, result, error] = respond.mock.calls[0]!;
      if (!ok) {
        throw new Error(error.message);
      }
      return result as T;
    };
    const toolArgs = { action: "prepare_pr", pullRequestUrl: pr.html_url, ...args };
    const result = await withGatewayToolCallerIdentity(
      {
        ...scope,
        ...(invocation.sessionKey ? { sessionKey: invocation.sessionKey } : {}),
        operatorAuthority: operator?.authority,
      },
      () =>
        withPublicationToolTransport(callGateway, () =>
          createGitHubPublishTool({ sandbox: prepared }).execute(
            "prepare",
            Object.fromEntries(Object.entries(toolArgs).filter(([, value]) => value !== undefined)),
          ),
        ),
    );
    if ((args.action ?? "prepare_pr") === "prepare_pr") {
      expect(Value.Check(SessionGitHubPullRequestPrepareResultSchema, result.details)).toBe(true);
    }
    if (args.action === "continue_pr") {
      expect(Value.Check(SessionGitHubPullRequestContinueResultSchema, result.details)).toBe(true);
    }
    return result.details;
  };
  const advanceHead = async (files: Record<string, string>) => {
    await upstreamGit("checkout", "topic/existing");
    pr.head.sha = await commitUpstream("Advance existing PR", files);
    branch.commit.sha = pr.head.sha;
    return pr.head.sha;
  };
  return {
    ...f,
    priorPublication,
    publicationTransport: transport,
    cwd,
    git,
    guestGit,
    projection,
    sandbox,
    emptySource,
    upstream,
    pr,
    branch,
    headCommit,
    commonAncestor,
    readSession,
    invoke,
    advanceHead,
    writes,
  };
}

export async function admitSharedParent(
  f: Awaited<ReturnType<typeof fixture>>,
  sharingScope: { agentId: string; sessionKey: string },
) {
  const sessionId = randomUUID();
  await upsertSessionEntryCore(sharingScope, {
    sessionId,
    sandbox: "required",
    createdActor: { type: "human", source: "profile", id: f.maintainerProfile },
    visibility: "read-only",
  });
  await addSessionMember(sharingScope, {
    identityId: f.guestProfile,
    addedBy: f.maintainerProfile,
  });
  const principal = await prepareSessionPrincipalRunAuthority({
    context: Object.assign(createRequestContext(), f.guestSource.context),
    ...sharingScope,
    sessionId,
    profileId: f.guestProfile,
  });
  onTestFinished(principal.release);
  return {
    ...f.guestSource.client,
    internal: {
      ...f.guestSource.client.internal,
      operatorRunAuthority: principal.authority,
    },
  };
}

export async function bindFixtureRuntime(f: Awaited<ReturnType<typeof fixture>>) {
  const projection = await prepareLocalSandboxWorkspace({
    cfg: f.config,
    agentId: "main",
    sessionKey: f.session.sessionKey,
    workspaceDir: f.cwd,
    sandbox: resolveSandboxConfigForAgent(f.config, "main"),
  });
  if (!projection) {
    throw new Error("Expected the production managed sandbox projection");
  }
  let runtimePaused = false;
  await updateRegistry({
    containerName: "existing-pr-recovery",
    backendId: "docker",
    sessionKey: f.session.sessionKey,
    workspaceDir: f.projection,
    createdAtMs: 1,
    lastUsedAtMs: 1,
    image: "fixture",
  });
  vi.spyOn(sandboxEngine, "execContainer").mockImplementation(async (_engine, args) => {
    if (args[0] === "inspect") {
      return {
        code: 0,
        stderr: "",
        stdout: args.includes("{{.State.Paused}}")
          ? String(runtimePaused)
          : `${"a".repeat(64)} true ${runtimePaused}`,
      };
    }
    if (args[0] === "pause" || args[0] === "unpause") {
      runtimePaused = args[0] === "pause";
      return { code: 0, stdout: "", stderr: "" };
    }
    throw new Error(`Unexpected container command: ${args[0]}`);
  });
  const shell = f.sandbox.backend!.runShellCommand.bind(f.sandbox.backend);
  f.sandbox.backend!.runShellCommand = async (params) =>
    runtimePaused
      ? { code: 125, stdout: Buffer.alloc(0), stderr: Buffer.from("Container is paused") }
      : shell(params);
  f.sandbox.fsBridge = createSandboxFsBridge({
    sandbox: { ...f.sandbox, backend: f.sandbox.backend! },
  });
  bindLocalSandboxWorkspace(f.sandbox, projection);
  return { projection, isPaused: () => runtimePaused };
}

export function interruptCanonicalWorkspaceAcceptance(message: string) {
  const withStore = workspaceStore.withLocalWorkspaceStore;
  let interrupted = false;
  const interruption = vi
    .spyOn(workspaceStore, "withLocalWorkspaceStore")
    .mockImplementation((params, operation) =>
      withStore(params, (store) =>
        operation({
          ...store,
          update: async (row, patch, authority, manifest) => {
            const result = await store.update(row, patch, authority, manifest);
            if (
              !interrupted &&
              patch.pending_target === "projection" &&
              isLocalWorkspaceBaseRefreshRef(result.pending_ref)
            ) {
              interrupted = true;
              throw new Error(message);
            }
            return result;
          },
        }),
      ),
    );
  return { interruption, wasInterrupted: () => interrupted };
}

export async function continuationFixture() {
  const f = await fixture({ priorPublication: true, linked: false });
  const published = f.priorPublication;
  if (published?.status !== "published") {
    throw new Error("Expected a real source publication receipt");
  }
  const source = mocks.findWorktree("session", f.session.sessionKey);
  f.pr.number = Number(published.url.split("/").at(-1));
  f.pr.html_url = published.url;
  f.pr.user = { id: 42, login: "roboclaw-bot" };
  f.pr.head.ref = published.branch;
  f.pr.head.sha = published.headCommit;
  f.pr.base.sha = await f.git("rev-parse", "HEAD~1");
  const pr = Object.assign(f.pr, { body: f.publishedBodies[0] ?? "" });
  const worktrees = new Map([[f.session.sessionKey, source]]);
  mocks.findWorktree.mockImplementation((_kind: string, key: string) => worktrees.get(key));
  mocks.findWorktreeById.mockImplementation((id: string) =>
    [...worktrees.values()].find((worktree) => worktree.id === id),
  );
  mocks.resolveRepository.mockImplementation(async (cwd: string) => ({
    checkoutRoot: cwd,
    repoRoot: source.repoRoot,
    fingerprint: source.repoFingerprint,
    originUrl: "https://github.com/openclaw/openclaw.git",
  }));
  const pushes: string[][] = [];
  const mutations: string[][] = [];
  const commands: string[][] = [];
  const commits = new Set([published.headCommit, pr.base.sha]);
  let creating = false;
  let publishing = false;
  let createdHead: string | undefined;
  mocks.runCommand.mockImplementation(async (argv: string[], options) => {
    commands.push(argv);
    if (argv.includes("push")) {
      if (!publishing) {
        throw new Error("Continuation binding attempted a push");
      }
      pushes.push(argv);
      const [commit, branch] = argv.at(-1)!.split(":refs/heads/");
      expect(branch).toBe(pr.head.ref);
      expect(await f.git("merge-base", "--is-ancestor", pr.head.sha, commit!)).toBe("");
      if (!creating) {
        expect(argv).toContain(`--force-with-lease=refs/heads/${pr.head.ref}:${pr.head.sha}`);
      }
      pr.head.sha = commit!;
      if (creating) {
        createdHead = commit!;
      }
      commits.add(commit!);
      return commandResult();
    }
    if (argv.includes("ls-remote")) {
      const ref = argv.at(-1);
      const head = ref === "refs/heads/main" ? pr.base.sha : creating ? createdHead : pr.head.sha;
      return commandResult(head ? `${head}\t${ref}\n` : "");
    }
    if (argv[0] === "gh") {
      const endpoint = argv.find((arg) => /^(repos|user)\//u.test(arg))!;
      if (argv.includes("POST") || argv.includes("PATCH") || argv.includes("DELETE")) {
        mutations.push(argv);
        if (!publishing || !creating || !endpoint.endsWith("/pulls")) {
          throw new Error("Continuation attempted a PR mutation");
        }
        pr.body = JSON.parse(options!.input!.toString()).body;
        creating = false;
        return commandResult(JSON.stringify(pr));
      }
      if (endpoint.includes("/pulls?")) {
        return commandResult(JSON.stringify(creating ? [] : [pr]));
      }
      if (endpoint === `repos/${pr.base.repo.full_name}/pulls/${pr.number}`) {
        return commandResult(
          JSON.stringify(
            argv.includes("--jq")
              ? {
                  url: pr.html_url,
                  userId: pr.user.id,
                  state: pr.state,
                  body: pr.body,
                  headSha: pr.head.sha,
                  headRef: pr.head.ref,
                  baseRef: pr.base.ref,
                  headRepository: pr.head.repo.full_name,
                  headRepositoryId: pr.head.repo.id,
                  baseRepository: pr.base.repo.full_name,
                  baseRepositoryId: pr.base.repo.id,
                }
              : pr,
          ),
        );
      }
      if (endpoint === `repos/${pr.base.repo.full_name}`) {
        return commandResult(
          JSON.stringify(
            argv.includes("--jq") ? { fork: false, default_branch: "main" } : pr.base.repo,
          ),
        );
      }
      if (endpoint.includes("/branches/")) {
        return commandResult(
          JSON.stringify({ ...f.branch, name: pr.head.ref, commit: { sha: pr.head.sha } }),
        );
      }
      if (endpoint.includes("/git/ref/heads/")) {
        return commandResult(JSON.stringify({ ref: "refs/heads/main", sha: pr.base.sha }));
      }
      if (endpoint.includes("/compare/")) {
        const [from, to] = endpoint.split("/compare/")[1]!.split("?")[0]!.split("...");
        return commandResult(JSON.stringify({ sha: await f.git("merge-base", from!, to!) }));
      }
      if (endpoint.includes("/git/commits/")) {
        const sha = endpoint.split("/git/commits/")[1]!;
        if (!commits.has(sha)) {
          return commandResult("", 1);
        }
        return commandResult(
          JSON.stringify({
            sha,
            tree: { sha: await f.git("rev-parse", `${sha}^{tree}`) },
            parents: (await f.git("show", "-s", "--format=%P", sha))
              .split(" ")
              .filter(Boolean)
              .map((parent) => ({ sha: parent })),
            message: await f.git("show", "-s", "--format=%B", sha),
          }),
        );
      }
    }
    return await f.publicationTransport(argv, options);
  });
  const createSession = async (creator: "guest" | "maintainer" | "missing" = "guest") => {
    const sessionKey = `agent:main:task:continue-${randomUUID()}`;
    const sessionId = randomUUID();
    const cwd = path.join(path.dirname(f.cwd), sessionId);
    const branch = `openclaw/continue-${sessionId}`;
    await f.git("worktree", "add", "-b", branch, cwd, pr.head.sha);
    const worktree = { ...source, id: randomUUID(), path: cwd, ownerId: sessionKey, branch };
    worktrees.set(sessionKey, worktree);
    await insertRegistryWorktree(process.env, {
      ...worktree,
      name: "continuation",
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
    });
    const scope = { agentId: "main", sessionKey };
    await upsertSessionEntryCore(scope, {
      sessionId,
      ...(creator === "missing"
        ? {}
        : {
            createdActor: {
              type: "human",
              source: "profile",
              id: creator === "guest" ? f.guestProfile : f.maintainerProfile,
            },
          }),
      worktree: { id: worktree.id, branch, repoRoot: worktree.repoRoot },
      spawnedCwd: cwd,
    });
    mocks.persistedSessionKeys.add(sessionKey);
    await addSessionMember(scope, { identityId: f.guestProfile, addedBy: f.maintainerProfile });
    return {
      ...scope,
      sessionId,
      cwd,
      branch,
      git: (...args: string[]) => f.git("-C", cwd, ...args),
      read: () => loadSessionEntryReadOnly(scope)!,
      invoke: (
        args: Record<string, unknown> = {},
        requester: "guest" | "maintainer" = creator === "maintainer" ? "maintainer" : "guest",
        managedSandbox = false,
      ) =>
        f.invoke(
          { action: "continue_pr", ...args },
          managedSandbox
            ? { ...f.sandbox, sessionKey, workspaceDir: cwd, containerWorkdir: cwd }
            : null,
          undefined,
          { sessionKey, requester },
        ),
    };
  };
  const publish = async (
    session: Awaited<ReturnType<typeof createSession>>,
    key: string,
    requester: "guest" | "maintainer" = "guest",
    create = false,
  ) => {
    const creator = session.read().createdActor;
    let admitted: Awaited<ReturnType<typeof admitGitHubPublicationRequester>>;
    if (requester === "guest" && creator?.type === "human" && creator.id !== f.guestProfile) {
      await upsertSessionEntryCore(session, {
        sessionRoot: session.cwd,
        visibility: "read-only",
      });
      await addSessionMember(session, {
        identityId: f.guestProfile,
        addedBy: f.maintainerProfile,
        access: "send",
      });
      const config = withPublicationGuestRole(f.config, {
        sessions: { others: "invited", maxInvitedAccess: "send", invitedTools: ["github_publish"] },
      });
      setRuntimeConfigSnapshot(config);
      const client = createOperatorWsClient({ connId: f.guestProfile, scopes: guestScopes });
      client.authenticatedUserProfile = f.guestSource.client.authenticatedUserProfile;
      prepareGatewayConnectOperatorAccess(client);
      client.internal = { ...client.internal, authenticatedOperator: true };
      const context = createRequestContext([], () => config);
      const turn = await resolveSessionMutationAuthorizationAsync({
        client,
        context,
        method: "chat.send",
        requestParams: session,
      });
      onTestFinished(() => turn.authorization?.release?.());
      if (turn.error || !turn.authorization?.participationCeiling) {
        throw new Error(turn.error?.message ?? "Expected admitted publication participation");
      }
      admitted = await admitGitHubPublicationRequester(session, {
        request: { client, context, sessionMutationAuthorization: turn.authorization },
      });
      onTestFinished(admitted.release);
    } else {
      admitted = await createGitHubPublicationRequesterFixture({
        profileId: requester === "guest" ? f.guestProfile : f.maintainerProfile,
        scopes: requester === "guest" ? guestScopes : ["operator.admin"],
        ...session,
      });
    }
    if (create) {
      pr.head.ref = session.branch;
      creating = true;
      createdHead = undefined;
    }
    publishing = true;
    try {
      return await f.coordinator.requestForSessionV2({
        ...f.request(key, admitted.requester),
        sessionKey: session.sessionKey,
      });
    } finally {
      publishing = false;
      creating = false;
    }
  };
  return { ...f, pr, published, source, pushes, mutations, commands, createSession, publish };
}
