import { execFile } from "node:child_process";
import "../agents/subagents/spawn/subagent-spawn-model.mocks.shared.js";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection.js";
import { createSessionsSpawnTool } from "../agents/tools/sessions-spawn-tool.js";
import { managedWorktrees } from "../agents/worktrees/service.js";
import { withPersonalToolTurn } from "../auto-reply/reply/personal-tool-turn.test-support.js";
import { getRuntimeConfig } from "../config/config.js";
import { loadSessionEntry } from "../config/sessions/session-accessor.js";
import { runGitReadOperation } from "../infra/git-read-cache.js";
import * as directoryObservation from "../infra/owned-directory-observation.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import { registerProjectRegistry } from "../projects/project-registry.js";
import {
  mergeProfiles,
  setUserProfileRole,
  syncGitHubIdentity,
} from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import {
  projectRequesterForClient,
  resolveRequesterProjectByGitUrl,
  resolveRunProjectRequester,
} from "./project-access.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { handleGatewayRequest } from "./server-methods.js";
import {
  identifiedClient,
  initializeSessionReadContext,
} from "./server-methods/sessions-read-cache.test-support.js";
import { createSyntheticPluginRuntimeClient } from "./server-plugin-runtime-client.js";
import {
  initializeRepository,
  settleWorkspaceRuns,
} from "./server.sessions.create.projects.test-support.js";
import { agentDiscoveryMock, testState } from "./test-helpers.js";
import { setupGatewaySessionsHandlerTestHarness } from "./test/server-sessions.test-helpers.js";

const cloneWork = vi.hoisted(() => ({
  materializeProjectClone: vi.fn(async () => {
    throw new Error("unexpected clone");
  }),
  refreshProjectClone: vi.fn(),
  prepareGatewayProjectGitHubIdentity: vi.fn(),
}));
vi.mock("../projects/project-clone.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../projects/project-clone.js")>()),
  materializeProjectClone: cloneWork.materializeProjectClone,
  refreshProjectClone: cloneWork.refreshProjectClone,
}));
vi.mock("./project-github-identity.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./project-github-identity.js")>()),
  prepareGatewayProjectGitHubIdentity: cloneWork.prepareGatewayProjectGitHubIdentity,
}));

const RETRY_VERIFICATION = {
  code: "UNAVAILABLE",
  message: "Could not verify project access right now; try again.",
  retryable: true,
};

const UNAVAILABLE_PROJECT_URL = {
  code: "INVALID_REQUEST",
  message:
    "This repository isn't a project this session can open. Pass the projectId of a registered project, or ask a Gateway admin to register the repository.",
};

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const { createSessionStoreDir } = setupGatewaySessionsHandlerTestHarness();
const execFileAsync = promisify(execFile);

async function publishOrigin(repo: string, name: string) {
  await execFileAsync("git", [
    "-C",
    repo,
    "config",
    "remote.origin.url",
    `https://github.com/${name}.git`,
  ]);
}

function stubRepositoryVisibility(visibility: Record<string, string>, readers: string[] = []) {
  vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", undefined);
  vi.stubEnv("OPENCLAW_BUNDLED_PLUGINS_DIR", path.resolve("extensions"));
  vi.stubEnv("GH_TOKEN", "service-token");
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const repoPath = new URL(url).pathname.replace(/^\/repos\//u, "");
    const account = /^\/user\/(\d+)$/u.exec(new URL(url).pathname);
    if (account) {
      return Response.json({ id: Number(account[1]), login: `account-${account[1]}` });
    }
    const reader = /^(.+)\/collaborators\/account-(\d+)\/permission$/u.exec(repoPath);
    if (reader) {
      const permission = readers.includes(`${reader[1]}:${reader[2]}`) ? "read" : "none";
      return Response.json({ permission, user: { id: Number(reader[2]) } });
    }
    const value = visibility[repoPath];
    return new Response(JSON.stringify(value ? { visibility: value } : { message: "Not Found" }), {
      status: value ? 200 : 404,
      headers: { "content-type": "application/json" },
    });
  });
  vi.stubGlobal("fetch", fetchImpl);
  onTestFinished(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  return fetchImpl;
}

test.each(["all", "off"] as const)(
  "guest project checkout eligibility preserves creation admission (agent sandbox=%s)",
  async (mode) => {
    const root = tempDirs.make("openclaw-session-sandbox-project-");
    const workspace = await initializeRepository(root, "workspace");
    const outside = await initializeRepository(root, "outside");
    const liveWatchDirectories = new Set([
      workspace,
      path.join(workspace, ".git"),
      path.join(workspace, ".git", "refs"),
    ]);
    const watchAdmissions: Promise<void>[] = [];
    const observe = directoryObservation.observeOwnedDirectory;
    const observation = vi
      .spyOn(directoryObservation, "observeOwnedDirectory")
      .mockImplementation((directory, changed, options) => {
        if (!liveWatchDirectories.has(directory)) {
          return observe(directory, changed, options);
        }
        const admitted = Promise.withResolvers<void>();
        watchAdmissions.push(admitted.promise);
        return observe(
          directory,
          (filename, event) => {
            admitted.resolve();
            changed(filename, event);
          },
          options,
        );
      });
    onTestFinished(() => observation.mockRestore());
    const repository = `openclaw/sandbox-project-${mode}`;
    await publishOrigin(outside, repository);
    const visibility = { [repository]: "public" };
    stubRepositoryVisibility(visibility);
    testState.agentConfig = { workspace, sandbox: { mode } };
    const { storePath } = await createSessionStoreDir();
    const project = await registerProjectRegistry({ path: outside });

    const profile = ensureProfileForEmail("project-guest@example.test");
    const client = identifiedClient(profile.id);
    client.connect.scopes = ["operator.sessions.read", "operator.sessions.write"];
    const baseCfg = getRuntimeConfig();
    const makeConfig = (requireSandbox = true) => ({
      ...baseCfg,
      agents: {
        ...baseCfg.agents,
        entries: {
          ...baseCfg.agents?.entries,
          main: { ...baseCfg.agents?.entries?.main, workspace, sandbox: { mode } },
          other: { workspace: outside },
        },
      },
      gateway: {
        roles: {
          default: "guest",
          definitions: {
            guest: {
              scopes: ["operator.sessions.read" as const, "operator.sessions.write" as const],
              agents: ["main"],
              sessions: { others: "none" as const },
              sandbox: requireSandbox ? ("required" as const) : undefined,
            },
          },
        },
      },
    });
    const cfg = makeConfig();
    let activeCfg: ReturnType<typeof getRuntimeConfig> = cfg;
    const context = createDirectChatContext({ getRuntimeConfig: () => activeCfg });
    context.readPreparedGatewayModelCatalog = async () => {
      const catalog = await context.loadGatewayModelCatalogSnapshot();
      return { entries: catalog.entries, routeVariants: catalog.routeVariants };
    };
    await initializeSessionReadContext(context);
    const request = async (method: string, params: Record<string, unknown>) => {
      const respond = vi.fn();
      const req = {
        type: "req" as const,
        id: method,
        method,
        params:
          method === "sessions.create" || method === "projects.checkoutOptions"
            ? { agentId: "main", ...params }
            : params,
      };
      await handleGatewayRequest({ req, client, context, respond, isWebchatConnect: () => false });
      expect(respond).toHaveBeenCalledOnce();
      return respond.mock.calls[0];
    };
    const expectOptions = async (projectId: string, current: boolean, worktree: boolean) => {
      let result = await request("projects.checkoutOptions", { projectId });
      if (current && projectId.startsWith("workspace:")) {
        expect(result).toEqual([true, { current, worktree: false, refreshing: true }, undefined]);
        const joinRefresh = async () => {
          const refreshed = Promise.withResolvers<void>();
          const snapshot = await runGitReadOperation(
            {
              type: "repository.branches",
              input: {
                repoRoot: projectId === "workspace:main" ? workspace : outside,
                includeRepositoryStatus: true,
              },
            },
            { snapshot: true, onRefresh: refreshed.resolve },
          );
          if (snapshot.refreshing) {
            await refreshed.promise;
          }
        };
        await joinRefresh();
        await Promise.all(watchAdmissions);
        await joinRefresh();
        result = await request("projects.checkoutOptions", { projectId });
      }
      expect(result).toEqual([true, { current, worktree }, undefined]);
    };
    if (mode === "off") {
      activeCfg = makeConfig(false);
      await expectOptions(project.id, true, true);
      activeCfg = cfg;
    }
    await expectOptions(project.id, false, true);
    await expectOptions("workspace:main", true, true);
    await expectOptions("workspace:other", false, false);
    for (const { projectId, worktree } of [
      { projectId: project.id, worktree: false },
      { projectId: project.id, worktree: true },
      { projectId: "workspace:other", worktree: true },
    ]) {
      const [ok, result, error] = (await request("sessions.create", {
        projectId,
        ...(worktree ? { worktree: true } : {}),
      }))!;
      if (worktree && projectId === project.id) {
        expect(ok, JSON.stringify(error)).toBe(true);
        const { key, worktree: checkout } = expectDefined(
          result,
          "managed sandbox session payload",
        ) as {
          key: string;
          worktree: { id: string; path: string };
        };
        const record = await managedWorktrees.findLiveByOwner("session", key);
        expect(record).toMatchObject({ id: checkout.id, path: checkout.path, repoRoot: outside });
        expect(checkout.path).not.toBe(outside);
        expect(loadSessionEntry({ agentId: "main", sessionKey: key, storePath })).toMatchObject({
          worktree: { id: checkout.id },
          createdActor: { type: "human", id: profile.id },
        });
        expect(await fs.readFile(path.join(checkout.path, "README.md"), "utf8")).toBe("outside\n");
        continue;
      }
      expect({ ok, error }).toMatchObject({
        ok: false,
        error: {
          code: "INVALID_REQUEST",
          message: "sessions.create project is outside the sandboxed agent workspace",
        },
      });
    }
    visibility[repository] = "private";
    expect(await request("sessions.create", { projectId: project.id, worktree: true })).toEqual([
      false,
      undefined,
      { code: "INVALID_REQUEST", message: `unknown project id: ${project.id}` },
    ]);
    await expectOptions(project.id, false, false);
    const [, listed] = (await request("projects.list", {}))!;
    expect(
      (listed as { projects: { id: string }[] }).projects.map((entry) => entry.id),
    ).not.toContain(project.id);
    expect(
      await request("sessions.create", {
        message: "Start",
        projectGitUrl: `https://github.com/${repository}.git`,
      }),
    ).toEqual([false, undefined, UNAVAILABLE_PROJECT_URL]);
    for (const [method, params] of [
      ["projects.searchRemote", { query: repository }],
      ["worktrees.list", {}],
    ] as const) {
      const denied = await request(method, params);
      expect(denied?.[0], method).toBe(false);
      expect(JSON.stringify(denied?.[2]), method).toContain("operator.write");
    }
  },
);

test("role project grants open private projects only in isolated worktrees", async () => {
  const root = tempDirs.make("openclaw-session-project-grant-");
  const workspace = await initializeRepository(root, "workspace");
  const privateRepo = await initializeRepository(root, "private");
  const publicRepo = await initializeRepository(root, "public");
  const localRepo = await initializeRepository(root, "local");
  await publishOrigin(privateRepo, "openclaw/grant-private");
  await publishOrigin(publicRepo, "openclaw/grant-public");
  stubRepositoryVisibility(
    { "openclaw/grant-private": "private", "openclaw/grant-public": "public" },
    ["openclaw/grant-private:4201"],
  );
  testState.agentConfig = { workspace, sandbox: { mode: "off" } };
  await createSessionStoreDir();
  const privateProject = await registerProjectRegistry({ path: privateRepo, name: "private" });
  const publicProject = await registerProjectRegistry({ path: publicRepo, name: "public" });
  const localProject = await registerProjectRegistry({ path: localRepo, name: "local" });
  const profile = syncGitHubIdentity({
    identity: { accountId: 4201, login: "grant-user" },
    authenticationAlias: { kind: "email", email: "project-grant@example.test" },
  });
  const client = identifiedClient(profile.id);
  client.connect.scopes = ["operator.sessions.read", "operator.sessions.write"];
  const baseCfg = getRuntimeConfig();
  const makeConfig = (projects?: "*" | string[]) => ({
    ...baseCfg,
    gateway: {
      roles: {
        default: "guest",
        definitions: {
          guest: {
            scopes: ["operator.sessions.read" as const, "operator.sessions.write" as const],
            agents: ["main"],
            sessions: { others: "none" as const },
            ...(projects ? { projects } : {}),
          },
        },
      },
    },
  });
  let context!: ReturnType<typeof createDirectChatContext>;
  const useConfig = async (projects?: "*" | string[]) => {
    const cfg = makeConfig(projects);
    const next = createDirectChatContext({ getRuntimeConfig: () => cfg });
    next.readPreparedGatewayModelCatalog = async () => {
      const catalog = await next.loadGatewayModelCatalogSnapshot();
      return { entries: catalog.entries, routeVariants: catalog.routeVariants };
    };
    await initializeSessionReadContext(next);
    context = next;
  };
  await useConfig();
  const request = async (method: string, params: Record<string, unknown>) => {
    const respond = vi.fn();
    const req = { type: "req" as const, id: method, method, params };
    await handleGatewayRequest({ req, client, context, respond, isWebchatConnect: () => false });
    expect(respond).toHaveBeenCalledOnce();
    return respond.mock.calls[0]!;
  };
  const listed = async () => {
    const [ok, result, error] = await request("projects.list", {});
    expect(ok, JSON.stringify(error)).toBe(true);
    return (result as { projects: { id: string }[] }).projects.map((entry) => entry.id);
  };
  const create = (projectId: string) => request("sessions.create", { agentId: "main", projectId });
  const unknown = [
    false,
    undefined,
    { code: "INVALID_REQUEST", message: `unknown project id: ${privateProject.id}` },
  ];

  expect(await listed()).toEqual(expect.arrayContaining([publicProject.id]));
  expect(await listed()).not.toContain(privateProject.id);
  expect(await listed()).not.toContain(localProject.id);
  expect(await create(privateProject.id)).toEqual(unknown);
  const [publicOk, publicSession, publicError] = await create(publicProject.id);
  expect(publicOk, JSON.stringify(publicError)).toBe(true);
  expect(publicSession).not.toHaveProperty("worktree");

  for (const projects of [[privateProject.id, localProject.id, "removed-project"], "*"] as const) {
    await useConfig(typeof projects === "string" ? projects : [...projects]);
    expect(await listed()).toEqual(
      expect.arrayContaining([privateProject.id, publicProject.id, localProject.id]),
    );
    const [localOk, localSession, localError] = await create(localProject.id);
    expect(localOk, JSON.stringify(localError)).toBe(true);
    expect(localSession).toHaveProperty("worktree");
    expect(
      await request("projects.checkoutOptions", { agentId: "main", projectId: privateProject.id }),
    ).toEqual([true, { current: false, worktree: true }, undefined]);
    const [ok, result, error] = await create(privateProject.id);
    expect(ok, JSON.stringify(error)).toBe(true);
    const { key, worktree } = expectDefined(result, "granted session") as {
      key: string;
      worktree: { id: string; path: string };
    };
    expect(await managedWorktrees.findLiveByOwner("session", key)).toMatchObject({
      id: worktree.id,
      repoRoot: privateRepo,
    });
    expect(worktree.path).not.toBe(privateRepo);
  }

  await useConfig();
  expect(await create(privateProject.id)).toEqual(unknown);
  expect(await listed()).not.toContain(privateProject.id);
});

test("retained run clients read project grants live for creation and inherited spawns", async () => {
  const root = tempDirs.make("openclaw-session-run-grant-");
  const workspace = await initializeRepository(root, "workspace");
  const privateRepo = await initializeRepository(root, "private");
  await publishOrigin(privateRepo, "openclaw/run-grant-private");
  stubRepositoryVisibility({ "openclaw/run-grant-private": "private" }, [
    "openclaw/run-grant-private:4202",
  ]);
  testState.agentConfig = { workspace, sandbox: { mode: "off" } };
  await createSessionStoreDir();
  const project = await registerProjectRegistry({ path: privateRepo, name: "private" });
  const profile = syncGitHubIdentity({
    identity: { accountId: 4202, login: "run-grant-user" },
    authenticationAlias: { kind: "email", email: "run-grant@example.test" },
  });
  const client = identifiedClient(profile.id);
  const scopes = ["operator.sessions.read" as const, "operator.sessions.write" as const];
  client.connect.scopes = [...scopes];
  const baseCfg = getRuntimeConfig();
  const configFor = (projects?: "*" | string[]) => ({
    ...baseCfg,
    gateway: {
      roles: {
        default: "guest",
        definitions: {
          guest: {
            scopes,
            agents: ["main"],
            sessions: { others: "none" as const },
            ...(projects ? { projects } : {}),
          },
          staff: {
            scopes,
            agents: ["main"],
            sessions: { others: "none" as const },
            projects: [project.id],
          },
        },
      },
    },
  });
  let activeCfg: ReturnType<typeof getRuntimeConfig> = configFor([project.id]);
  const context = createDirectChatContext({ getRuntimeConfig: () => activeCfg });
  context.readPreparedGatewayModelCatalog = async () => {
    const catalog = await context.loadGatewayModelCatalogSnapshot();
    return { entries: catalog.entries, routeVariants: catalog.routeVariants };
  };
  await initializeSessionReadContext(context);
  const admitted = expectDefined(
    await prepareGatewayOperatorRunAuthority({ client, context }),
    "admitted guest run",
  );
  onTestFinished(() => admitted.release());
  const runClient = (requesterSessionKey?: string) =>
    createSyntheticPluginRuntimeClient({
      authenticatedUserProfile: client.authenticatedUserProfile,
      operatorRoleActor: { kind: "operator", profileId: profile.id },
      operatorRunAuthority: admitted.authority,
      scopes: [...admitted.authority.scopes],
      ...(requesterSessionKey
        ? {
            sessionCreation: {
              via: "spawn" as const,
              actor: { type: "agent" as const, id: "main" },
              requesterSessionKey,
              inheritedToolPolicy: { version: 1 as const, allow: ["read"], deny: [] },
            },
          }
        : {}),
    });
  const request = async (
    requestClient: ReturnType<typeof runClient>,
    params: Record<string, unknown>,
  ) => {
    const respond = vi.fn();
    const req = { type: "req" as const, id: "create", method: "sessions.create", params };
    await handleGatewayRequest({
      req,
      client: requestClient,
      context,
      respond,
      isWebchatConnect: () => false,
    });
    expect(respond).toHaveBeenCalledOnce();
    return respond.mock.calls[0]!;
  };
  const create = () => request(runClient(), { agentId: "main", projectId: project.id });
  const spawnChild = (parentKey: string) =>
    request(runClient(parentKey), {
      agentId: "main",
      label: "Grant child",
      parentSessionKey: parentKey,
      spawnDepth: 1,
      worktree: true,
    });

  const [parentOk, parent, parentError] = await create();
  expect(parentOk, JSON.stringify(parentError)).toBe(true);
  const parentKey = (parent as { key: string }).key;

  activeCfg = configFor();
  expect(projectRequesterForClient(runClient(), activeCfg)).toEqual({ kind: "operator", scopes });
  expect(await create()).toEqual([
    false,
    undefined,
    { code: "INVALID_REQUEST", message: `unknown project id: ${project.id}` },
  ]);
  const [deniedOk, , deniedError] = await spawnChild(parentKey);
  expect(deniedOk).toBe(false);
  expect(deniedError).toMatchObject({
    message: "The parent session's project is not available to this requester.",
  });

  activeCfg = configFor("*");
  expect(projectRequesterForClient(runClient(), activeCfg)).toEqual({
    kind: "operator",
    scopes,
    projects: "*",
    githubAccountIds: [4202],
  });
  const [createdOk, , createdError] = await create();
  expect(createdOk, JSON.stringify(createdError)).toBe(true);
  const [childOk, child, childError] = await spawnChild(parentKey);
  expect(childOk, JSON.stringify(childError)).toBe(true);
  expect(
    await managedWorktrees.findLiveByOwner("session", (child as { key: string }).key),
  ).toMatchObject({ repoRoot: privateRepo });

  vi.stubGlobal("fetch", async () => Response.json({}, { status: 503 }));
  expect(await spawnChild(parentKey)).toEqual([false, undefined, RETRY_VERIFICATION]);

  const staff = ensureProfileForEmail("run-grant-staff@example.test");
  setUserProfileRole(staff.id, "staff");
  activeCfg = configFor();
  mergeProfiles(profile.id, staff.id);
  expect(resolveRunProjectRequester(activeCfg, { profileId: staff.id })).toMatchObject({
    projects: [project.id],
  });
  expect(projectRequesterForClient(runClient(), activeCfg)).toEqual({ kind: "operator", scopes });
  expect(resolveRunProjectRequester(activeCfg, { operatorAuthority: admitted.authority })).toEqual({
    kind: "operator",
    scopes,
  });
});

async function projectUrlFixture(prefix: string) {
  const root = tempDirs.make(prefix);
  const workspace = await initializeRepository(root, "workspace");
  const publicRepo = await initializeRepository(root, "public");
  const hiddenRepo = await initializeRepository(root, "hidden");
  await publishOrigin(publicRepo, "openclaw/url-public");
  await publishOrigin(hiddenRepo, "openclaw/url-hidden");
  stubRepositoryVisibility({ "openclaw/url-public": "public", "openclaw/url-hidden": "private" });
  testState.agentConfig = { workspace, sandbox: { mode: "off" } };
  const { storePath } = await createSessionStoreDir();
  const project = await registerProjectRegistry({ path: publicRepo, name: "public" });
  await registerProjectRegistry({ path: hiddenRepo, name: "hidden" });
  const profile = ensureProfileForEmail(`${prefix}person@example.test`);
  const scopes = ["operator.sessions.read" as const, "operator.sessions.write" as const];
  const client = identifiedClient(profile.id);
  client.connect.scopes = [...scopes];
  const cfg = {
    ...getRuntimeConfig(),
    gateway: {
      roles: {
        default: "guest",
        definitions: {
          guest: { scopes, agents: ["main"], sessions: { others: "none" as const } },
          writer: {
            scopes: ["operator.write" as const],
            agents: ["main"],
            sessions: { others: "none" as const },
          },
        },
      },
    },
  };
  const defaultModel = expectDefined(
    resolveDefaultModelForAgent({ cfg, agentId: "main" }),
    "default fixture model",
  );
  agentDiscoveryMock.models = [
    { provider: defaultModel.provider, id: defaultModel.model, name: "Default", reasoning: false },
  ];
  const context = createDirectChatContext({ getRuntimeConfig: () => cfg });
  context.readPreparedGatewayModelCatalog = async () => {
    const catalog = await context.loadGatewayModelCatalogSnapshot();
    return { entries: catalog.entries, routeVariants: catalog.routeVariants };
  };
  await initializeSessionReadContext(context);
  const request = async (
    params: Record<string, unknown>,
    requestClient = client,
    method = "sessions.create",
  ) => {
    const respond = vi.fn();
    const req = {
      type: "req" as const,
      id: "create",
      method,
      params: { agentId: "main", ...params },
    };
    await handleGatewayRequest({
      req,
      client: requestClient,
      context,
      respond,
      isWebchatConnect: () => false,
    });
    expect(respond).toHaveBeenCalledOnce();
    return respond.mock.calls[0]!;
  };
  for (const work of Object.values(cloneWork)) {
    work.mockClear();
  }
  return { cfg, client, context, profile, project, publicRepo, request, scopes, storePath };
}

test("a GitHub outage blocks creation and moves without revealing hidden projects", async () => {
  const { client, project, request, storePath } = await projectUrlFixture("project-outage-");
  const [ok, parent] = await request({});
  expect(ok).toBe(true);
  const sessionKey = parent.key;
  const options = await request({ sessionKey }, client, "projects.moveSessionOptions");
  expect(options[1].projects).toContainEqual(expect.objectContaining({ id: project.id }));
  const move = () => request({ sessionKey, projectId: project.id }, client, "projects.moveSession");
  const create = (name: string) =>
    request({ message: "Start", projectGitUrl: `https://github.com/openclaw/${name}.git` });
  vi.stubGlobal("fetch", async () => Response.json({}, { status: 503 }));
  const retry = [false, undefined, RETRY_VERIFICATION];
  expect(await move()).toEqual(retry);
  expect(await request({ projectId: project.id })).toEqual(retry);
  expect(await create("url-public")).toEqual(retry);
  for (const name of ["url-hidden", "url-unregistered"]) {
    expect(await create(name)).toEqual([false, undefined, UNAVAILABLE_PROJECT_URL]);
  }
  vi.stubGlobal("fetch", async () => Response.json({}, { status: 404 }));
  expect(await move()).toMatchObject([false, undefined, { code: "INVALID_REQUEST" }]);
  const entry = loadSessionEntry({ agentId: "main", sessionKey, storePath });
  expect(entry?.sessionId).toBe(parent.sessionId);
  expect(entry?.projectId).toBeUndefined();
  expect(cloneWork.materializeProjectClone).not.toHaveBeenCalled();
});

test("a session-scoped spawn opens a registered public repository by its URL", async () => {
  const { cfg, client, context, profile, project, request, storePath } = await projectUrlFixture(
    "openclaw-spawn-project-url-",
  );
  const [parentOk, parent, parentError] = await request({});
  expect(parentOk, JSON.stringify(parentError)).toBe(true);
  const parentKey = (parent as { key: string }).key;
  const parentEntry = expectDefined(
    loadSessionEntry({ agentId: "main", sessionKey: parentKey, storePath }),
    "parent session",
  );
  const admitted = expectDefined(
    await prepareGatewayOperatorRunAuthority({ client, context }),
    "admitted guest run",
  );
  onTestFinished(() => admitted.release());
  const tool = createSessionsSpawnTool({
    agentSessionKey: parentKey,
    config: cfg,
    registerRun: vi.fn(),
    countActiveRuns: () => 0,
  });
  const result = await withPluginRuntimeGatewayRequestScope(
    { client, context, resolveGatewayContext: () => context, isWebchatConnect: () => false },
    () =>
      withPersonalToolTurn(
        {
          owner: {
            profileId: profile.id,
            senderId: "project-url-owner",
            name: "Project URL owner",
            operatorAuthority: admitted.authority,
          },
          sessionKey: parentKey,
          sessionId: parentEntry.sessionId,
        },
        () =>
          tool.execute("spawn-project-url", {
            task: "Read README.md",
            visible: true,
            worktree: true,
            projectGitUrl: "https://github.com/openclaw/url-public.git",
          }),
      ),
  );
  expect(result.details, JSON.stringify(result.details)).toMatchObject({ status: "accepted" });
  const childKey = (result.details as { childSessionKey: string }).childSessionKey;
  const child = loadSessionEntry({ agentId: "main", sessionKey: childKey, storePath });
  expect(child).toMatchObject({ projectId: project.id });
  expect(child).not.toHaveProperty("pendingProjectGitUrl");
  expect(cloneWork.prepareGatewayProjectGitHubIdentity).not.toHaveBeenCalled();
  expect(cloneWork.materializeProjectClone).not.toHaveBeenCalled();
  expect(cloneWork.refreshProjectClone).not.toHaveBeenCalled();
  await settleWorkspaceRuns(context, storePath, childKey, true);
});

test("project URLs name only the registered repository on its default endpoint", async () => {
  const { cfg, context, project, request, scopes, storePath } = await projectUrlFixture(
    "openclaw-project-url-match-",
  );
  const requester = { kind: "operator" as const, scopes };
  for (const url of [
    "https://github.com/openclaw/url-public.git",
    "https://github.com/OpenClaw/URL-Public",
    "https://github.com:443/openclaw/url-public.git",
    "git@github.com:openclaw/url-public.git",
    "ssh://git@github.com/openclaw/url-public.git",
  ]) {
    expect((await resolveRequesterProjectByGitUrl(cfg, url, requester))?.id, url).toBe(project.id);
  }
  for (const url of [
    "https://github.com:8443/openclaw/url-public.git",
    "https://github.com/openclaw/url-public-fork.git",
    "https://github.com/openclaw/url-hidden.git",
    "https://github.com/openclaw/url-unregistered.git",
  ]) {
    expect(await resolveRequesterProjectByGitUrl(cfg, url, requester), url).toBeUndefined();
  }

  const granted = await initializeRepository(tempDirs.make("openclaw-project-url-copy-"), "copy");
  await publishOrigin(granted, "openclaw/url-hidden");
  const grantedProject = await registerProjectRegistry({ path: granted, name: "zz hidden copy" });
  stubRepositoryVisibility({ "openclaw/url-public": "public", "openclaw/url-hidden": "private" }, [
    "openclaw/url-hidden:4301",
  ]);
  const grantee = { ...requester, projects: [grantedProject.id], githubAccountIds: [4301] };
  expect(
    (await resolveRequesterProjectByGitUrl(cfg, "https://github.com/openclaw/url-hidden", grantee))
      ?.id,
  ).toBe(grantedProject.id);

  const create = (repository: string) =>
    request({ message: "Start", projectGitUrl: `https://github.com/${repository}.git` });
  const hidden = await create("openclaw/url-hidden");
  expect(hidden).toEqual([false, undefined, UNAVAILABLE_PROJECT_URL]);
  expect(await create("openclaw/url-unregistered")).toEqual(hidden);

  const writerProfile = ensureProfileForEmail("project-url-writer@example.test");
  setUserProfileRole(writerProfile.id, "writer");
  const writer = identifiedClient(writerProfile.id);
  writer.connect.scopes = ["operator.write"];
  const [ok, created, error] = await request(
    { message: "Start", projectGitUrl: "https://github.com/OpenClaw/URL-Public" },
    writer,
  );
  expect(ok, JSON.stringify(error)).toBe(true);
  const key = (created as { key: string }).key;
  const entry = loadSessionEntry({ agentId: "main", sessionKey: key, storePath });
  expect(entry).toMatchObject({
    pendingProjectGitUrl: "https://github.com/openclaw/url-public.git",
  });
  expect(entry).not.toHaveProperty("projectId");
  await settleWorkspaceRuns(context, storePath, key, true);
});
