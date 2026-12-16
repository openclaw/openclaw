import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  prepareUserProfileCatalog,
  readResidentUserProfileIdentity,
} from "../state/user-profile-list.js";
import { mergeProfiles, setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { gitHubPublicApi } from "./github-public-api.js";
import {
  canRequesterUseRepositoryUrl,
  filterProjectsForRequester,
  projectRequesterForClient,
  projectRequesterForProfile,
  type ProjectRequester,
  resolveProjectAccess,
  resolveRunProjectRequester,
} from "./project-access.js";

const cfg = {} as OpenClawConfig;
const guest: ProjectRequester = { kind: "operator", scopes: ["operator.sessions.write"] };
const contributor: ProjectRequester = {
  kind: "operator",
  scopes: ["operator.read", "operator.sessions.write"],
};
const maintainer: ProjectRequester = { kind: "operator", scopes: ["operator.write"] };

function project(name: string) {
  return {
    id: name,
    source: "registered" as const,
    originUrl: `https://github.com/project-access-test/${name}.git`,
  };
}

function visibilityFetch(
  visibility: Record<string, string | number>,
  permissions: Record<string, string | number> = {},
  logins: Record<number, string> = {},
  owners: Record<string, number> = {},
) {
  const fetchImpl = vi.fn<typeof fetch>(async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(url).pathname.split("/");
    if (path.at(-2) === "user") {
      const id = Number(path.at(-1));
      return Response.json({ id, login: logins[id] ?? `user${id}` });
    }
    if (path.at(-1) === "permission") {
      const login = path.at(-2) ?? "";
      const permission = permissions[`${path.at(-4)}:${login}`];
      const owner = Number(/^user(\d+)$/u.exec(login)?.[1] ?? owners[login]);
      return typeof permission === "number"
        ? Response.json({ message: "error" }, { status: permission })
        : Response.json({ permission: permission ?? "none", user: { id: owner, login } });
    }
    const name = path.at(-1) ?? "";
    const answer = visibility[name];
    if (typeof answer === "number") {
      return Response.json({ message: "error" }, { status: answer });
    }
    return Response.json({ visibility: answer });
  });
  vi.stubGlobal("fetch", fetchImpl);
  return fetchImpl;
}

describe("project access", () => {
  beforeEach(() => {
    vi.stubEnv("GH_TOKEN", "");
    vi.stubEnv("GITHUB_TOKEN", "");
    setRuntimeConfigSnapshot(cfg);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    clearRuntimeConfigSnapshot();
  });

  it("limits restricted roles to public GitHub repositories and agent workspaces", async () => {
    const fetchImpl = visibilityFetch({
      site: "public",
      openclaworg: "private",
      handbook: "internal",
      gone: 404,
    });
    const projects = [
      project("site"),
      project("openclaworg"),
      project("handbook"),
      project("gone"),
      {
        id: "port",
        source: "registered" as const,
        originUrl: "https://github.com:8443/project-access-test/site.git",
      },
      {
        id: "gitlab",
        source: "registered" as const,
        originUrl: "https://gitlab.com/openclaw/site.git",
      },
      { id: "local", source: "registered" as const },
      { id: "workspace:main", source: "workspace" as const },
    ];

    for (const requester of [guest, contributor]) {
      await expect(filterProjectsForRequester(cfg, projects, requester)).resolves.toEqual([
        project("site"),
        { id: "workspace:main", source: "workspace" },
      ]);
    }
    expect(fetchImpl).toHaveBeenCalledTimes(4);

    fetchImpl.mockClear();
    await expect(filterProjectsForRequester(cfg, projects, maintainer)).resolves.toEqual(projects);
    await expect(
      canRequesterUseRepositoryUrl(cfg, project("openclaworg").originUrl, { kind: "internal" }),
    ).resolves.toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("adds role-granted projects that the person's GitHub account can read", async () => {
    vi.stubEnv("GH_TOKEN", "service-token");
    const fetchImpl = visibilityFetch(
      { site: "public", openclaworg: "private", handbook: 403, secret: "private" },
      { "openclaworg:user101": "read", "handbook:user101": "write", "secret:user101": "none" },
    );
    const projects = [project("site"), project("openclaworg"), project("handbook")];
    const listed: ProjectRequester = {
      ...guest,
      projects: ["openclaworg", "stale-id"],
      githubAccountIds: [101],
    };
    await expect(filterProjectsForRequester(cfg, projects, listed)).resolves.toEqual([
      project("site"),
      project("openclaworg"),
    ]);
    await expect(
      filterProjectsForRequester(cfg, projects, { ...listed, projects: "*" }),
    ).resolves.toEqual(projects);
    await expect(
      canRequesterUseRepositoryUrl(cfg, project("openclaworg").originUrl, listed),
    ).resolves.toBe(false);

    const access = (name: string, requester: ProjectRequester) =>
      resolveProjectAccess(cfg, project(name), requester, { fresh: true });
    await expect(access("site", listed)).resolves.toBe("public");
    await expect(access("openclaworg", listed)).resolves.toBe("granted");
    await expect(access("openclaworg", guest)).resolves.toBeUndefined();
    await expect(access("handbook", { ...listed, projects: "*" })).resolves.toBe("granted");
    await expect(access("openclaworg", maintainer)).resolves.toBe("full");
    await expect(
      resolveProjectAccess(cfg, { id: "workspace:main", source: "workspace" }, guest),
    ).resolves.toBe("full");
    fetchImpl.mockClear();
    await expect(filterProjectsForRequester(cfg, projects, maintainer)).resolves.toEqual(projects);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("denies a granted private repository without the person's GitHub access", async () => {
    vi.stubEnv("GH_TOKEN", "service-token");
    const fetchImpl = visibilityFetch(
      { openclaworg: "private" },
      { "openclaworg:user101": "read", "openclaworg:user202": "none", "openclaworg:user303": 403 },
    );
    const granted = (...githubAccountIds: number[]): ProjectRequester => ({
      ...guest,
      projects: "*",
      ...(githubAccountIds.length ? { githubAccountIds } : {}),
    });
    const access = (requester: ProjectRequester, target = project("openclaworg")) =>
      resolveProjectAccess(cfg, target, requester, { fresh: true });
    await expect(access(granted(101))).resolves.toBe("granted");
    await expect(access(granted())).resolves.toBeUndefined();
    await expect(access(granted(202))).resolves.toBeUndefined();
    await expect(access(granted(303))).resolves.toBeUndefined();
    await expect(access(granted(202, 101))).resolves.toBe("granted");
    const local = { id: "local", source: "registered" as const };
    const gitlab = {
      id: "gitlab",
      source: "registered" as const,
      originUrl: "https://gitlab.com/project-access-test/openclaworg.git",
    };
    await expect(resolveProjectAccess(cfg, local, granted(), { fresh: true })).resolves.toBe(
      "granted",
    );
    await expect(resolveProjectAccess(cfg, gitlab, granted(), { fresh: true })).resolves.toBe(
      "granted",
    );
    await expect(resolveProjectAccess(cfg, local, guest, { fresh: true })).resolves.toBeUndefined();
    for (const originUrl of [
      "git@github.com:project-access-test/openclaworg.git",
      "github.com:project-access-test/openclaworg.git",
      "ssh://git@github.com/project-access-test/openclaworg.git",
      "http://github.com/project-access-test/openclaworg.git",
      "https://GitHub.com./project-access-test/openclaworg.git",
      "https://www.github.com/project-access-test/openclaworg.git",
      "https://github.com:8443/project-access-test/openclaworg.git",
    ]) {
      await expect(
        access(granted(), { ...project("openclaworg"), originUrl }),
        originUrl,
      ).resolves.toBeUndefined();
    }
    expect(
      fetchImpl.mock.calls.map(([input]) =>
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      ),
    ).toContain(
      "https://api.github.com/repos/project-access-test/openclaworg/collaborators/user101/permission",
    );
    await expect(
      resolveProjectAccess(
        { gateway: { github: { host: "www.ghe.example.test" } } } as OpenClawConfig,
        {
          ...project("openclaworg"),
          originUrl: "https://www.ghe.example.test/project-access-test/openclaworg.git",
        },
        granted(),
        { fresh: true },
      ),
    ).resolves.toBeUndefined();
    const enterprise = {
      gateway: {
        github: { host: "ghe.example.test", apiBaseUrl: "https://ghe.example.test/api/v3" },
      },
    } as OpenClawConfig;
    await expect(
      resolveProjectAccess(
        enterprise,
        {
          ...project("openclaworg"),
          originUrl: "https://ghe.example.test/project-access-test/openclaworg.git",
        },
        granted(101),
        { fresh: true },
      ),
    ).resolves.toBeUndefined();
    vi.stubEnv("GH_TOKEN", "");
    await expect(access(granted(101))).resolves.toBeUndefined();
  });

  it("checks the verified account, not a login someone else now holds", async () => {
    vi.stubEnv("GH_TOKEN", "service-token");
    visibilityFetch(
      { openclaworg: "private" },
      { "openclaworg:recycled": "read" },
      { 101: "recycled" },
      { recycled: 999 },
    );
    await expect(
      resolveProjectAccess(
        cfg,
        project("openclaworg"),
        { ...guest, projects: "*", githubAccountIds: [101] },
        { fresh: true },
      ),
    ).resolves.toBeUndefined();
  });

  it("caches GitHub access per person and repository until a fresh source handoff", async () => {
    vi.stubEnv("GH_TOKEN", "service-token");
    let now = Date.now();
    using _ = vi.spyOn(Date, "now").mockImplementation(() => now);
    const permissions: Record<string, string | number> = { "openclaworg:user111": "read" };
    visibilityFetch({ openclaworg: "private" }, permissions);
    const requester: ProjectRequester = { ...guest, projects: "*", githubAccountIds: [111] };
    const check = (fresh = false) =>
      filterProjectsForRequester(cfg, [project("openclaworg")], requester, { fresh });
    await expect(check()).resolves.toHaveLength(1);
    permissions["openclaworg:user111"] = "none";
    await expect(check()).resolves.toHaveLength(1);
    await expect(check(true)).resolves.toHaveLength(0);
    permissions["openclaworg:user111"] = 502;
    now += 10 * 60_000;
    await expect(check()).resolves.toHaveLength(0);
    permissions["openclaworg:user111"] = "read";
    await expect(check()).resolves.toHaveLength(1);
    await expect(
      filterProjectsForRequester(cfg, [project("openclaworg")], {
        ...requester,
        githubAccountIds: [222],
      }),
    ).resolves.toHaveLength(0);
  });

  it("does not reuse an older discovery request for a fresh source handoff", async () => {
    const started = Promise.withResolvers<void>();
    const held = Promise.withResolvers<Response>();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(() => {
        started.resolve();
        return held.promise;
      })
      .mockResolvedValue(Response.json({ visibility: "private" }));
    vi.stubGlobal("fetch", fetchImpl);
    const discovery = canRequesterUseRepositoryUrl(cfg, project("race").originUrl, guest);
    await started.promise;
    const handoff = canRequesterUseRepositoryUrl(cfg, project("race").originUrl, guest, {
      fresh: true,
    });
    held.resolve(Response.json({ visibility: "public" }));
    await expect(handoff).resolves.toBe(false);
    await expect(discovery).resolves.toBe(true);
  });

  it("binds background runs to the creator's live role", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const profile = ensureProfileForEmail("guest@example.test");
      const catalog = await prepareUserProfileCatalog();
      using _ = { [Symbol.dispose]: catalog.release };
      const roles = {
        default: "guest",
        definitions: {
          guest: {
            scopes: ["operator.sessions.write"],
            sessions: { others: "view" },
            agents: ["main"],
            projects: ["openclaworg"],
          },
        },
      };
      const roleCfg = { gateway: { roles } } as OpenClawConfig;
      expect(resolveRunProjectRequester(roleCfg, { profileId: profile.id })).toEqual({
        ...guest,
        projects: ["openclaworg"],
      });
      const revokedCfg = structuredClone(roleCfg);
      delete revokedCfg.gateway!.roles!.definitions.guest!.projects;
      expect(resolveRunProjectRequester(revokedCfg, { profileId: profile.id })).toEqual(guest);
      const operatorAuthority = { profileId: profile.id, scopes: ["operator.sessions.write"] };
      expect(resolveRunProjectRequester(roleCfg, { operatorAuthority })).toEqual({
        ...guest,
        projects: ["openclaworg"],
      });
      expect(resolveRunProjectRequester(revokedCfg, { operatorAuthority })).toEqual(guest);
      expect(
        resolveRunProjectRequester(roleCfg, {
          profileId: profile.id,
          operatorAuthority: { profileId: profile.id, scopes: [] },
        }),
      ).toEqual({ kind: "operator", scopes: [], projects: ["openclaworg"] });
      expect(
        resolveRunProjectRequester(roleCfg, {
          operatorAuthority: { profileId: profile.id, scopes: ["operator.write"] },
        }),
      ).toEqual(maintainer);
      expect(resolveRunProjectRequester(roleCfg, {})).toEqual({ kind: "internal" });
      expect(resolveRunProjectRequester(cfg, { profileId: profile.id })).toEqual({
        kind: "internal",
      });
    });
  });

  it("keeps live grants on the admitted profile when it is merged into another person", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const merged = ensureProfileForEmail("merged-guest@example.test");
      const staff = ensureProfileForEmail("staff@example.test");
      setUserProfileRole(staff.id, "staff");
      const catalog = await prepareUserProfileCatalog();
      using _ = { [Symbol.dispose]: catalog.release };
      const role = {
        scopes: ["operator.sessions.write" as const],
        sessions: { others: "view" as const },
      };
      const roleCfg = {
        gateway: {
          roles: {
            default: "guest",
            definitions: {
              guest: { ...role, agents: ["main"] },
              staff: { ...role, agents: ["main"], projects: ["staff-secret"] },
            },
          },
        },
      } as OpenClawConfig;
      const scopes = ["operator.sessions.write"];
      const staffGrant = { ...guest, projects: ["staff-secret"] };
      expect(projectRequesterForProfile(roleCfg, scopes, staff.id)).toEqual(staffGrant);
      mergeProfiles(merged.id, staff.id);
      const operatorAuthority = { profileId: merged.id, scopes };
      expect(resolveRunProjectRequester(roleCfg, { operatorAuthority })).toEqual(guest);
      expect(projectRequesterForProfile(roleCfg, scopes, merged.id)).toEqual(guest);
      expect(resolveRunProjectRequester(roleCfg, { profileId: merged.id })).toEqual(guest);
      const aliasClient = {
        connect: { scopes },
        authenticatedUserProfile: { profileId: merged.id },
        preparedSessionProfile: readResidentUserProfileIdentity(staff.id),
      } as unknown as Parameters<typeof projectRequesterForClient>[0];
      expect(projectRequesterForClient(aliasClient, roleCfg)).toEqual(staffGrant);
    });
  });

  it.each(["public", "private"])("bounds retry advice to recent %s access", async (kind) => {
    let now = Date.now();
    using _ = vi.spyOn(Date, "now").mockImplementation(() => now);
    const name = `outage-${kind}`;
    const target = project(name);
    const requester: ProjectRequester =
      kind === "public" ? guest : { ...guest, projects: "*", githubAccountIds: [101] };
    vi.stubEnv("GH_TOKEN", kind === "private" ? "service-token" : "");
    const permissions = { [`${name}:user101`]: "read", [`${name}:user202`]: "read" };
    const healthy = visibilityFetch({ [name]: kind }, permissions);
    const check = () => resolveProjectAccess(cfg, target, requester, { fresh: "handoff" });
    const discovery = () => resolveProjectAccess(cfg, target, requester);
    const access = kind === "public" ? "public" : "granted";
    const fail = (status: number, headers?: HeadersInit) => {
      const fetchImpl: typeof fetch = async (input, init) => {
        if (kind === "private") {
          const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (!url.includes("/user101/permission")) {
            return healthy(input, init);
          }
          if (!new Headers(init?.headers).has("authorization")) {
            return Response.json({}, { status: 404 });
          }
        }
        return Response.json({}, { status, headers });
      };
      vi.stubGlobal("fetch", fetchImpl);
    };
    fail(503);
    await expect(check()).resolves.toBeUndefined();
    vi.stubGlobal("fetch", healthy);
    await expect(discovery()).resolves.toBe(access);
    const retry = { error: { code: "UNAVAILABLE", retryable: true } };
    for (const status of [503, 429, 403]) {
      fail(status, status === 403 ? { "x-ratelimit-remaining": "0" } : undefined);
      await expect(check()).rejects.toMatchObject(retry);
      await expect(discovery()).resolves.toBe(access);
    }
    await expect(
      resolveProjectAccess(cfg, target, requester, { fresh: true }),
    ).resolves.toBeUndefined();
    if (kind === "private") {
      fail(503);
      const other = { ...requester, githubAccountIds: [101, 202] };
      await expect(resolveProjectAccess(cfg, target, other, { fresh: "handoff" })).resolves.toBe(
        "granted",
      );
      await expect(
        resolveProjectAccess(cfg, target, guest, { fresh: "handoff" }),
      ).resolves.toBeUndefined();
    }
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("network down");
    });
    await expect(check()).rejects.toMatchObject(retry);
    fail(422);
    await expect(check()).resolves.toBeUndefined();
    now += 10 * 60_000;
    fail(503);
    await expect(check()).resolves.toBeUndefined();
    for (const status of [401, 403, 404]) {
      vi.stubGlobal("fetch", healthy);
      await expect(check()).resolves.toBe(access);
      fail(status);
      await expect(check()).resolves.toBeUndefined();
      vi.stubGlobal("fetch", healthy);
      await expect(discovery()).resolves.toBeUndefined();
      fail(503);
      await expect(check()).resolves.toBeUndefined();
    }
  });

  it("keeps discovery fail-closed when the GitHub facade fails to load", async () => {
    const broken = () => {
      throw new Error("plugin unavailable");
    };
    using json = vi.spyOn(gitHubPublicApi, "fetchGitHubJson").mockImplementation(broken);
    using page = vi.spyOn(gitHubPublicApi, "fetchGitHubJsonPage").mockImplementation(broken);
    using format = vi
      .spyOn(gitHubPublicApi, "formatControlUiGitHubPreviewError")
      .mockImplementation(broken);
    vi.stubEnv("GH_TOKEN", "service-token");
    const requester: ProjectRequester = { ...guest, projects: "*", githubAccountIds: [101] };
    await expect(filterProjectsForRequester(cfg, [project("broken")], requester)).resolves.toEqual(
      [],
    );
    expect(json).toHaveBeenCalledOnce();
    expect(page).toHaveBeenCalledOnce();
    expect(format).not.toHaveBeenCalled();
  });

  it("caches visibility by API and repository, expires answers and retries failures", async () => {
    let now = Date.now();
    using _ = vi.spyOn(Date, "now").mockImplementation(() => now);
    const visibility: Record<string, string | number> = { cached: "public", flaky: 503 };
    const fetchImpl = visibilityFetch(visibility);
    const check = (name = "cached", fresh = false) =>
      canRequesterUseRepositoryUrl(cfg, project(name).originUrl, guest, { fresh });

    await expect(check()).resolves.toBe(true);
    visibility.cached = "private";
    await expect(check()).resolves.toBe(true);
    await expect(check("cached", true)).resolves.toBe(false);
    visibility.cached = "public";
    await expect(check()).resolves.toBe(false);
    now += 10 * 60_000;
    await expect(check()).resolves.toBe(true);
    await expect(check("flaky")).resolves.toBe(false);
    visibility.flaky = "public";
    await expect(check("flaky")).resolves.toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(5);

    const enterprise = {
      gateway: {
        github: { host: "ghe.example.test", apiBaseUrl: "https://ghe.example.test/api/v3" },
      },
    };
    const enterpriseProject = {
      source: "registered" as const,
      originUrl: "https://ghe.example.test/project-access-test/cached.git",
    };
    visibility.cached = "internal";
    await expect(
      canRequesterUseRepositoryUrl(enterprise, enterpriseProject.originUrl, guest),
    ).resolves.toBe(false);
    expect(fetchImpl.mock.lastCall?.[0]).toBe(
      "https://ghe.example.test/api/v3/repos/project-access-test/cached",
    );
    await expect(check()).resolves.toBe(true);
  });
});
