// oxfmt-ignore
import { commandResult, githubPublicationTestMocks, installGitHubPublicationTestHarness, overrideCommands, SESSION_ID, SESSION_KEY } from "./github-publication.test-support.js";

// oxfmt-ignore
import { withPublicationToolTransport } from "./github-publication-actions.test-support.js";
import { randomUUID } from "node:crypto";
import { Value } from "typebox/value";
import { describe, expect, it, vi } from "vitest";
import { SessionGitHubPullRequestInspectResultSchema } from "../../packages/gateway-protocol/src/schema/session-github-publication.js";
import { GIT_COAUTHOR_PREFERENCE_KEY } from "../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { withGatewayToolCallerIdentity } from "../agents/tools/gateway-caller-context.js";
import { createGitHubPublishTool } from "../agents/tools/github-publish-tool.js";
import type { InProcessGatewayCaller } from "../agents/tools/in-process-gateway.js";
import { setRuntimeConfigSnapshot } from "../config/config.js";
import {
  loadSessionEntryReadOnly,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { setCanonicalUserPreferences } from "../state/user-preferences.js";
import { getUserProfileListItem } from "../state/user-profile-list-item.test-support.js";
import {
  syncCanonicalGitHubIdentity,
  ensureCanonicalEnterpriseGitHubProfile,
  linkCanonicalUserProfileEmail,
} from "../state/user-profile-writes.js";
import { readOwnGitHubPullRequest } from "./github-publication-inspect.js";
import { GitHubPublicationReadUnavailableError } from "./github-publication-json-read.js";
import { createRequesterPolicyFixture } from "./github-publication-requester.test-support.js";
import { prepareGatewayOperatorRunAuthority } from "./operator-run-authority.js";
import { handleGatewayRequest } from "./server-methods.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

const mocks = githubPublicationTestMocks();
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const session = () => loadSessionEntryReadOnly({ agentId: "main", sessionKey: SESSION_KEY });
const verifyEnterprise = (host: string, id = 101, login = "contributor", name = "Contributor") =>
  ensureCanonicalEnterpriseGitHubProfile(`github:${host}:${id}`, name, {}, { login });
const httpFailure = (stderr: string, code = 1) => ({
  ...commandResult("", code),
  stderr: Buffer.from(stderr),
});
const contributorGraphqlPage = (
  headRefOid: string,
  commits: ReadonlyArray<{ authors: readonly number[]; committer?: number }>,
) =>
  commandResult(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            headRefOid,
            commits: {
              nodes: commits.map(({ authors: ids, committer = 999 }, index) => ({
                commit: {
                  id: `commit-${index}`,
                  authors: {
                    nodes: ids.map((databaseId) => ({ user: { databaseId } })),
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                  committer: { user: { databaseId: committer } },
                },
              })),
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  );
const unavailableMessage = "The PR could not be verified as yours with current repository access";
const readUnavailableMessage = "The PR could not be verified as yours right now";

async function fixture(
  options: { linked?: boolean; host?: string; repository?: string; login?: string } = {},
) {
  const f = await createRequesterPolicyFixture({ sessionId: SESSION_ID, sessionKey: SESSION_KEY });
  const host = options.host ?? "github.com";
  const config = { ...f.config, gateway: { ...f.config.gateway, github: { host } } };
  setRuntimeConfigSnapshot(config);
  if (options.linked !== false) {
    if (host === "github.com") {
      await syncCanonicalGitHubIdentity({
        identity: { accountId: 101, login: "contributor" },
        authenticationAlias: { kind: "email", email: "publication-guest@example.test" },
      });
    } else {
      await linkCanonicalUserProfileEmail(`github:${host}:101`, f.guestProfile);
      await verifyEnterprise(host);
    }
  }
  mocks.prepareIdentity.mockResolvedValue({
    source: "system-detected",
    host,
    env: {},
    account: { accountId: 42, login: "publisher" },
  });
  const baseRepo = {
    id: 10,
    full_name: options.repository ?? "example/repository",
    private: false,
  };
  const fork = {
    id: 20,
    full_name: "contributor/repository",
    private: false,
  };
  const pr = {
    number: 7,
    html_url: `https://${host}/${baseRepo.full_name}/pull/7`,
    user: { id: 101, login: options.login ?? "contributor" },
    state: "open",
    draft: false,
    merged: false,
    base: { repo: baseRepo, ref: "release", sha: BASE },
    head: { repo: fork as typeof fork | typeof baseRepo | null, ref: "topic/existing", sha: HEAD },
  };
  let accessId = 101;
  let access = "read";
  let beforeRead: ((endpoint: string) => Promise<void>) | undefined;
  const requests: string[][] = [];
  mocks.runCommand.mockImplementation(async (argv: string[]) => {
    requests.push(argv);
    if (argv.includes("graphql")) {
      return contributorGraphqlPage(pr.head.sha, []);
    }
    if (argv[0] !== "gh" || !argv.includes("GET")) {
      throw new Error("Inspection attempted a non-read command");
    }
    const endpoint = argv.at(-1)!;
    await beforeRead?.(endpoint);
    const value =
      endpoint === `repos/${baseRepo.full_name}`
        ? baseRepo
        : endpoint === "repos/contributor/repository"
          ? fork
          : endpoint === `repos/${baseRepo.full_name}/pulls/7`
            ? pr
            : endpoint.startsWith("user/")
              ? { id: Number(endpoint.slice(5)), login: pr.user.login }
              : endpoint.endsWith(`/collaborators/${pr.user.login}/permission`)
                ? { permission: access, user: { id: accessId } }
                : undefined;
    return value ? commandResult(JSON.stringify(value)) : commandResult("", 1);
  });
  const invoke = async (args: Record<string, unknown> = {}, raw = false) => {
    const callGateway: InProcessGatewayCaller = async <T>(
      method: string,
      params: Record<string, unknown>,
    ) => {
      const respond = vi.fn();
      await handleGatewayRequest({
        req: { type: "req", id: randomUUID(), method, params },
        client: f.guestSource.client,
        context: f.guestSource.context as GatewayRequestContext,
        isWebchatConnect: () => false,
        respond,
      });
      expect(respond).toHaveBeenCalledOnce();
      const [ok, result, error] = respond.mock.calls[0]!;
      if (!ok) {
        throw new Error(error.message);
      }
      return result as T;
    };
    const input = { action: "inspect_pr", pullRequestUrl: pr.html_url, ...args };
    const operator = await prepareGatewayOperatorRunAuthority({
      client: f.guestSource.client,
      context: f.guestSource.context,
    });
    try {
      return await withGatewayToolCallerIdentity(
        { agentId: "main", sessionKey: SESSION_KEY, operatorAuthority: operator?.authority },
        async () =>
          raw
            ? await callGateway("sessions.github.action", { sessionKey: SESSION_KEY, ...input })
            : (
                await withPublicationToolTransport(callGateway, () =>
                  createGitHubPublishTool().execute("inspect", input),
                )
              ).details,
      );
    } finally {
      operator?.release();
    }
  };
  return {
    ...f,
    pr,
    baseRepo,
    fork,
    requests,
    endpoints: () => requests.map((args) => args.at(-1)!),
    invoke,
    onRead(callback: (endpoint: string) => Promise<void>) {
      beforeRead = callback;
    },
    setAccess(permission: string, id = 101) {
      access = permission;
      accessId = id;
    },
    inspectOwn(
      inspectOptions: {
        accountIds?: number[];
        requireAuthorship?: boolean;
        namedUpdate?: "checkout";
        ownPublication?: boolean;
      } = {},
    ) {
      return readOwnGitHubPullRequest({
        pullRequestUrl: pr.html_url,
        agentId: "main",
        reader: {
          host,
          accountIds: inspectOptions.accountIds ?? [101],
          operatorWrite: false,
          identity: "test-reader",
          assertCurrent: () => {},
          ...(inspectOptions.ownPublication
            ? {
                publication: {
                  url: pr.html_url,
                  publisher: {
                    agent_id: "main",
                    identity_source: "system-configured",
                    identity_profile_id: "ghp_11111111111111111111111111111111",
                    identity_account_id: pr.user.id,
                    identity_login: pr.user.login,
                  },
                },
              }
            : {}),
        },
        assertCurrent: () => {},
        ...(inspectOptions.requireAuthorship !== undefined
          ? { requireAuthorship: inspectOptions.requireAuthorship }
          : {}),
        ...(inspectOptions.namedUpdate ? { namedUpdate: inspectOptions.namedUpdate } : {}),
      });
    },
  };
}

describe("own PR inspection through the admitted agent tool and Gateway", () => {
  installGitHubPublicationTestHarness({
    creatorEmail: "publication-guest@example.test",
    sandbox: "required",
  });

  it.each([
    ["same repository", "github.com"],
    ["fork", "github.com"],
    ["renamed account", "github.com"],
    ["renamed account", "git.example.test"],
  ])("returns canonical %s identity on %s without a receipt or writes", async (variant, host) => {
    const renamed = variant === "renamed account";
    const repository = renamed ? "mona-cat_octo/.repo.._" : "example/repository";
    const login = renamed ? "mona-cat_octo" : "contributor";
    const f = await fixture({ host, repository, login });
    f.baseRepo.private = renamed;
    if (variant === "same repository") {
      f.pr.head.repo = f.baseRepo;
    }
    const before = session();
    const result = await f.invoke();
    expect(Value.Check(SessionGitHubPullRequestInspectResultSchema, result)).toBe(true);
    expect(result).toMatchObject({
      state: "open",
      url: `https://${host}/${repository}/pull/7`,
      author: { accountId: 101, login },
      base: { repository, repositoryId: 10, branch: "release", commit: BASE },
      head: {
        repository: variant === "same repository" ? repository : "contributor/repository",
        repositoryId: variant === "same repository" ? 10 : 20,
        branch: "topic/existing",
        commit: HEAD,
      },
    });
    if (renamed) {
      expect(f.endpoints()).toContain(`repos/${repository}/collaborators/${login}/permission`);
    }
    expect(session()).toEqual(before);
    expect(f.externalWrites).toEqual([]);
  });

  it.each(["public", "unavailable lookup", "malformed lookup"])(
    "checks another verified linked account with %s",
    async (scenario) => {
      const f = await fixture();
      await syncCanonicalGitHubIdentity({
        identity: { accountId: 202, login: "secondary" },
        authenticationAlias: { kind: "email", email: "secondary@example.test" },
      });
      await linkCanonicalUserProfileEmail("secondary@example.test", f.guestProfile);
      f.pr.user = { id: 202, login: "secondary" };
      if (scenario !== "public") {
        f.baseRepo.private = true;
        f.setAccess("read", 202);
        overrideCommands((argv) => {
          if (argv[0] === "gh" && argv.includes("GET") && argv.at(-1) === "user/101") {
            return commandResult(
              scenario === "malformed lookup" ? "{" : "",
              scenario === "malformed lookup" ? 0 : 1,
            );
          }
          return undefined;
        });
      }
      if (scenario === "malformed lookup") {
        await expect(f.invoke()).rejects.toThrow("The PR could not be verified as yours");
        expect(f.endpoints()).not.toContain("repos/example/repository/pulls/7");
      } else {
        expect(await f.invoke()).toMatchObject({ author: { accountId: 202, login: "secondary" } });
      }
      if (scenario !== "public") {
        expect(mocks.runCommand.mock.calls.some(([argv]) => argv.at(-1) === "user/101")).toBe(true);
      }
      expect(f.externalWrites).toEqual([]);
    },
  );

  it.each(
    [false, true].flatMap((enabled) => ["before", "during"].map((timing) => ({ enabled, timing }))),
  )(
    "preserves verified identity and own-PR checks with credit $enabled $timing inspection",
    async ({ enabled, timing }) => {
      const f = await fixture();
      const before = getUserProfileListItem(f.guestProfile);
      await expect(
        setCanonicalUserPreferences(f.guestProfile, {
          [GIT_COAUTHOR_PREFERENCE_KEY]: !enabled,
        }),
      ).resolves.toMatchObject({ ok: true });
      let changed = false;
      const toggle = async () => {
        await expect(
          setCanonicalUserPreferences(f.guestProfile, {
            [GIT_COAUTHOR_PREFERENCE_KEY]: enabled,
          }),
        ).resolves.toMatchObject({ ok: true });
        changed = true;
      };
      if (timing === "before") {
        await toggle();
      } else {
        f.onRead(async (endpoint) => {
          if (!changed && endpoint.endsWith("/pulls/7")) {
            await toggle();
          }
        });
      }
      if (timing === "during") {
        await expect(f.invoke()).rejects.toThrow(
          "Authenticated profile verification is unavailable",
        );
      }
      expect(await f.invoke()).toMatchObject({ author: { accountId: 101, login: "contributor" } });
      expect(changed).toBe(true);
      expect(getUserProfileListItem(f.guestProfile)).toEqual(before);
      f.pr.user.id = 999;
      await expect(f.invoke()).rejects.toThrow("not authored by a GitHub account linked to you");
      expect(f.externalWrites).toEqual([]);
    },
  );

  it.each([false, true])(
    "explains publisher PR eligibility and how to recover without changing credentials (raw=%s)",
    async (raw) => {
      const f = await fixture();
      f.pr.user = { id: 42, login: "publisher" };
      const before = session();
      await expect(f.invoke({}, raw)).rejects.toThrow(
        "This PR is not authored by a GitHub account linked to you, no linked account was verified as a contributor to this publisher's PR, and no linked account has write access to its branch. Continue in the original publication conversation or ask a full-write maintainer to assist.",
      );
      expect(session()).toEqual(before);
      expect(f.externalWrites).toEqual([]);
    },
  );

  it.each([
    "author",
    "coauthor",
    "committer",
    "later commit",
    "later author",
    "private",
    "unlinked",
    "other publisher",
    "changed head",
    "API error",
    "private base denied",
    "private head denied",
  ])("checks publisher PR contribution by account identity (%s)", async (kind) => {
    const f = await fixture();
    f.pr.user = { id: kind === "other publisher" ? 99 : 42, login: "publisher" };
    f.baseRepo.private = kind.startsWith("private");
    f.fork.private = kind.startsWith("private");
    const linked = { user: { databaseId: 101 } };
    const other = { user: { databaseId: 999 } };
    const lastPage = { hasNextPage: false, endCursor: null };
    let queries = 0;
    overrideCommands((argv, input) => {
      const endpoint = argv.at(-1)!;
      if (endpoint === "user/101") {
        return commandResult(JSON.stringify({ id: 101, login: "contributor" }));
      }
      if (endpoint.endsWith("/collaborators/contributor/permission")) {
        const denied =
          kind === "private base denied" ||
          (kind === "private head denied" && endpoint.startsWith("repos/contributor/"));
        return commandResult(
          JSON.stringify({ permission: denied ? "none" : "read", user: { id: 101 } }),
        );
      }
      if (!argv.includes("graphql")) {
        return undefined;
      }
      queries++;
      if (kind === "later author" && queries === 2) {
        expect(JSON.parse(String(input)).variables).toEqual({
          id: "commit-node",
          authorCursor: "next-author",
        });
        return commandResult(
          JSON.stringify({ data: { node: { authors: { nodes: [linked], pageInfo: lastPage } } } }),
        );
      }
      const delayed = (kind === "later commit" || kind === "later author") && queries === 1;
      if (kind === "later commit" && queries === 2) {
        expect(JSON.parse(String(input)).variables.after).toBe("next-commit");
      }
      return commandResult(
        JSON.stringify({
          ...(kind === "API error" ? { errors: [{ message: "unavailable" }] } : {}),
          data: {
            repository: {
              pullRequest: {
                headRefOid: kind === "changed head" ? BASE : HEAD,
                commits: {
                  nodes: [
                    {
                      commit: {
                        id: "commit-node",
                        authors: {
                          nodes:
                            delayed || kind === "committer" || kind === "unlinked"
                              ? [other, { user: null }, { user: { databaseId: null } }]
                              : kind === "author"
                                ? [linked]
                                : [other, linked],
                          pageInfo:
                            kind === "later author" && delayed
                              ? { hasNextPage: true, endCursor: "next-author" }
                              : lastPage,
                        },
                        committer: kind === "committer" ? linked : other,
                      },
                    },
                  ],
                  pageInfo:
                    kind === "later commit" && delayed
                      ? { hasNextPage: true, endCursor: "next-commit" }
                      : lastPage,
                },
              },
            },
          },
        }),
      );
    });
    if (
      ["author", "coauthor", "committer", "later commit", "later author", "private"].includes(kind)
    ) {
      expect(await f.invoke()).toMatchObject({ author: { accountId: 42 } });
    } else if (kind === "private base denied" || kind === "private head denied") {
      await expect(f.invoke()).rejects.toThrow("current repository access");
    } else if (kind === "API error") {
      await expect(f.invoke()).rejects.toThrow(readUnavailableMessage);
    } else {
      await expect(f.invoke()).rejects.toThrow("no linked account was verified");
    }
    if (kind === "private base denied") {
      expect(f.endpoints()).not.toContain("repos/example/repository/pulls/7");
      expect(queries).toBe(0);
    }
    if (kind === "other publisher") {
      expect(queries).toBe(0);
    }
    if (kind === "later commit" || kind === "later author") {
      expect(queries).toBe(2);
    }
    expect(f.externalWrites).toEqual([]);
  });

  it("rejects an unlinked requester before reading PR data", async () => {
    const f = await fixture({ linked: false });
    await expect(f.invoke()).rejects.toThrow("Your Gateway profile has no linked GitHub account");
    expect(f.requests).toEqual([]);
  });

  it("keeps reading across a config reload that leaves the API base unchanged", async () => {
    const f = await fixture();
    f.onRead(async (endpoint) => {
      if (endpoint.endsWith("/pulls/7")) {
        setRuntimeConfigSnapshot({ ...f.config });
      }
    });
    expect(await f.invoke()).toMatchObject({ author: { accountId: 101 } });
  });

  it.each(["role", "linked identity", "publisher", "API base", "session"])(
    "rejects %s revocation during the PR read",
    async (change) => {
      const f = await fixture();
      let entered = false;
      f.onRead(async (endpoint) => {
        if (!endpoint.endsWith("/pulls/7")) {
          return;
        }
        entered = true;
        if (change === "role") {
          await f.revoke();
        } else if (change === "linked identity") {
          await linkCanonicalUserProfileEmail(
            "publication-guest@example.test",
            f.maintainerProfile,
          );
        } else if (change === "publisher") {
          mocks.matchesIdentity.mockReturnValue(false);
        } else if (change === "API base") {
          setRuntimeConfigSnapshot({
            ...f.config,
            gateway: { ...f.config.gateway, github: { apiBaseUrl: "https://other.example.test" } },
          });
        } else {
          await upsertSessionEntryCore(
            { agentId: "main", sessionKey: SESSION_KEY },
            { lifecycleRevision: randomUUID() },
          );
        }
      });
      await expect(f.invoke()).rejects.toThrow();
      expect(entered).toBe(true);
      expect(f.endpoints()).not.toContain("repos/contributor/repository");
    },
  );

  it.each(["none", "wrong id", "read"])(
    "qualifies private repository access (%s) before reading the PR",
    async (permission) => {
      const f = await fixture();
      f.baseRepo.private = true;
      f.setAccess(permission === "none" ? "none" : "read", permission === "wrong id" ? 999 : 101);
      if (permission === "read") {
        expect(await f.invoke()).toMatchObject({ author: { accountId: 101 } });
        const endpoints = f.endpoints();
        expect(
          endpoints.indexOf("repos/example/repository/collaborators/contributor/permission"),
        ).toBeLessThan(endpoints.indexOf("repos/example/repository/pulls/7"));
      } else {
        await expect(f.invoke()).rejects.toThrow("could not be verified as yours");
        expect(f.endpoints().some((endpoint) => endpoint.endsWith("/pulls/7"))).toBe(false);
      }
    },
  );

  it("does not expose a private head after the author loses its access", async () => {
    const f = await fixture();
    f.fork.private = true;
    f.setAccess("none");
    await expect(f.invoke()).rejects.toThrow("could not be verified as yours");
    expect(f.externalWrites).toEqual([]);
  });

  it("preserves draft, closed and merged states and an unavailable head", async () => {
    const f = await fixture();
    f.pr.draft = true;
    expect(await f.invoke()).toMatchObject({ state: "draft" });
    f.pr.state = "closed";
    expect(await f.invoke()).toMatchObject({ state: "closed" });
    f.pr.merged = true;
    f.pr.head.repo = null;
    expect(await f.invoke()).toMatchObject({ state: "merged", head: null });
  });

  it.each(["github.com", "git.example.test"])(
    "resolves copied PR views on %s to the same canonical reference",
    async (host) => {
      const f = await fixture({ host });
      const canonical = await f.invoke();
      const endpoints = f.endpoints();
      for (const suffix of [
        "/",
        "/files?diff=split#diff-123",
        "/changes",
        "/commits",
        `/commits/${HEAD}`,
        "/checks?check_run_id=789",
      ]) {
        f.requests.length = 0;
        expect(await f.invoke({ pullRequestUrl: f.pr.html_url + suffix })).toEqual(canonical);
        expect(f.endpoints()).toEqual(endpoints);
      }
    },
  );

  it("keeps enterprise account IDs scoped to the configured host", async () => {
    const f = await fixture({ host: "git.example.test" });
    expect(await f.invoke()).toMatchObject({
      host: "git.example.test",
      author: { accountId: 101 },
    });
    expect(
      f.requests.every((args) => args[args.indexOf("--hostname") + 1] === "git.example.test"),
    ).toBe(true);
    await expect(
      f.invoke({ pullRequestUrl: "https://github.com/example/repository/pull/7" }),
    ).rejects.toThrow("configured GitHub host");
    setRuntimeConfigSnapshot({
      ...f.config,
      gateway: { ...f.config.gateway, github: { host: "other.example.test" } },
    });
    await expect(
      f.invoke({ pullRequestUrl: "https://other.example.test/example/repository/pull/7" }),
    ).rejects.toThrow("Your Gateway profile has no linked GitHub account");
  });

  it("refuses Enterprise aliases without a current proof-validated identity", async () => {
    const host = "git.example.test";
    const f = await fixture({ host, linked: false });
    await linkCanonicalUserProfileEmail(`github:${host}:101`, f.guestProfile);
    await expect(f.invoke()).rejects.toThrow("Your Gateway profile has no linked GitHub account");
    await verifyEnterprise(host, 202, "other", "Other");
    await linkCanonicalUserProfileEmail(`github:${host}:202`, f.guestProfile);
    f.pr.user = { id: 202, login: "other" };
    await expect(f.invoke()).rejects.toThrow("Your Gateway profile has no linked GitHub account");
    expect(f.requests).toEqual([]);
    await verifyEnterprise(host);
    f.pr.user = { id: 101, login: "contributor" };
    expect(await f.invoke()).toMatchObject({ host, author: { accountId: 101 } });
    await linkCanonicalUserProfileEmail("github:other.example.test:303", f.guestProfile);
    await verifyEnterprise("other.example.test", 303, "contributor-other");
    expect(await f.invoke()).toMatchObject({ host, author: { accountId: 101 } });
    f.pr.user = { id: 303, login: "contributor-other" };
    await expect(f.invoke()).rejects.toThrow("not authored by a GitHub account linked to you");
  });

  it("rejects arbitrary hosts, credential URLs and non-PR paths before network access", async () => {
    const f = await fixture();
    for (const url of [
      "http://github.com/example/repository/pull/7",
      "https://other.test/example/repository/pull/7",
      "https://name:secret@github.com/example/repository/pull/7",
      "https://github.com/example/repository/issues/7",
      "https://github.com:8443/example/repository/pull/7",
      "https://github.com/example/repository/pull/7/other",
      "https://github.com/example/repository/pull/7/commits/not-a-commit",
      "https://github.com/-example/repository/pull/7",
      "https://github.com/example/repository.git/pull/7",
      "https://github.com/example/repository.atom/pull/7",
      "https://github.com/example/repo%2Fother/pull/7",
      "https://github.com/example/repo%ZZ/pull/7",
      `https://github.com/${"a".repeat(40)}/repository/pull/7`,
      `https://github.com/example/${"a".repeat(101)}/pull/7`,
      "https://github.com/example/repository/pull/9007199254740992",
      "https://github.com/example/repository/pull/0",
    ]) {
      await expect(f.invoke({ pullRequestUrl: url })).rejects.toThrow("pull request URL");
    }
    expect(f.requests).toEqual([]);
  });

  it("keeps admin inspection protected and rejects unrelated fields through both entry points", async () => {
    const f = await fixture();
    for (const raw of [false, true]) {
      for (const extra of [
        { publishingSessionKey: "child" },
        { requestId: randomUUID() },
        { title: "change" },
        { mergeMethod: "merge" },
        { token: "synthetic" },
      ]) {
        await expect(f.invoke(extra, raw)).rejects.toThrow();
      }
      await expect(
        f.invoke({ action: "inspect", pullRequestUrl: undefined }, raw),
      ).rejects.toThrow();
    }
    expect(f.requests).toEqual([]);
  });

  const transientStatuses = [
    ["HTTP 429", "gh: API rate limit exceeded for user. (HTTP 429)"],
    ["HTTP 403 rate limit", "gh: API rate limit exceeded for user ID 101. (HTTP 403)"],
    ["HTTP 403 abuse detection", "gh: abuse detection mechanism triggered. (HTTP 403)"],
    ["HTTP 500", "gh: Internal Server Error (HTTP 500)"],
    ["exit 1 without HTTP status", ""],
  ] as const;

  it.each(
    (
      ["user/101", "repos/example/repository/collaborators/contributor/permission"] as const
    ).flatMap((endpoint) =>
      transientStatuses.map(([label, stderr]) => ({ endpoint, label, stderr })),
    ),
  )("keeps $endpoint lookup retryable on $label", async ({ endpoint, stderr }) => {
    const f = await fixture();
    f.baseRepo.private = true;
    overrideCommands((argv) =>
      argv[0] === "gh" && argv.includes("GET") && argv.at(-1) === endpoint
        ? httpFailure(stderr)
        : undefined,
    );
    const error = await f.inspectOwn().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitHubPublicationReadUnavailableError);
    expect(error).toMatchObject({ malformed: false });
    expect((error as Error).message).toContain(readUnavailableMessage);
    expect((error as Error).message).toContain("Retry");
    expect((error as Error).message).not.toContain(
      "not authored by a GitHub account linked to you",
    );
    expect(f.endpoints()).not.toContain("repos/example/repository/pulls/7");
    expect(f.externalWrites).toEqual([]);
  });

  it.each(
    (
      [
        ["HTTP 404", "gh: Not Found (HTTP 404)"],
        ["HTTP 403 non-rate-limit", "gh: Resource not accessible by integration (HTTP 403)"],
      ] as const
    ).flatMap(([label, stderr]) =>
      [
        "user/101",
        "repos/example/repository/collaborators/contributor/permission",
        "repos/example/repository/pulls/7",
      ].map((endpoint) => ({ endpoint, label, stderr })),
    ),
  )("keeps confirmed $endpoint rejection terminal on $label", async ({ endpoint, stderr }) => {
    const f = await fixture();
    f.baseRepo.private = true;
    overrideCommands((argv) =>
      argv[0] === "gh" && argv.includes("GET") && argv.at(-1) === endpoint
        ? httpFailure(stderr)
        : undefined,
    );
    const error = await f.inspectOwn().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(GitHubPublicationReadUnavailableError);
    expect((error as Error).message).toContain(unavailableMessage);
  });

  it("allows branch write access when the contributor GraphQL query is rate limited", async () => {
    const f = await fixture();
    f.pr.user = { id: 42, login: "publisher" };
    Object.assign(f.fork, { owner: { type: "User", id: 101 } });
    overrideCommands((argv) =>
      argv.includes("graphql") ? httpFailure("gh: API rate limit exceeded (HTTP 429)") : undefined,
    );
    await expect(f.inspectOwn()).resolves.toMatchObject({ result: { author: { accountId: 42 } } });
    expect(mocks.runCommand.mock.calls.some(([argv]) => argv.includes("graphql"))).toBe(true);
    expect(f.externalWrites).toEqual([]);
  });

  it.each(["write", "author"] as const)(
    "checks remaining linked accounts when user/101 is rate limited (%s path)",
    async (path) => {
      const f = await fixture();
      await syncCanonicalGitHubIdentity({
        identity: { accountId: 202, login: "secondary" },
        authenticationAlias: { kind: "email", email: "secondary@example.test" },
      });
      await linkCanonicalUserProfileEmail("secondary@example.test", f.guestProfile);
      f.baseRepo.private = true;
      f.pr.user =
        path === "author" ? { id: 202, login: "secondary" } : { id: 42, login: "publisher" };
      overrideCommands((argv) => {
        const endpoint = argv.at(-1)!;
        if (argv.includes("graphql")) {
          return contributorGraphqlPage(HEAD, []);
        }
        if (endpoint === "user/101") {
          return httpFailure("gh: API rate limit exceeded (HTTP 429)");
        }
        if (endpoint === "user/202") {
          return commandResult(JSON.stringify({ id: 202, login: "secondary" }));
        }
        if (endpoint === "repos/example/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: "read", user: { id: 202 } }));
        }
        if (endpoint === "repos/contributor/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: "write", user: { id: 202 } }));
        }
        return undefined;
      });
      const inspected = await f.inspectOwn({ accountIds: [101, 202] });
      expect(inspected.result.author.accountId).toBe(path === "author" ? 202 : 42);
      expect(mocks.runCommand.mock.calls.some(([argv]) => argv.at(-1) === "user/101")).toBe(true);
      expect(f.externalWrites).toEqual([]);
    },
  );

  it.each([
    "first page 429",
    "authors page 429",
    "commits page 429",
    "graphql errors",
    "unexpected schema",
  ] as const)(
    "throws a retryable error for contributor-only %s without branch write",
    async (scenario) => {
      const f = await fixture();
      f.pr.user = { id: 42, login: "publisher" };
      let graphqlCalls = 0;
      overrideCommands((argv, input) => {
        if (!argv.includes("graphql")) {
          return undefined;
        }
        graphqlCalls++;
        const variables = JSON.parse(String(input)).variables as {
          after?: string | null;
          authorCursor?: string | null;
        };
        if (scenario === "graphql errors") {
          return commandResult(
            JSON.stringify({ errors: [{ message: "rate limited" }], data: { repository: null } }),
          );
        }
        if (scenario === "unexpected schema") {
          return commandResult(JSON.stringify({ data: { repository: { pullRequest: {} } } }));
        }
        if (scenario === "authors page 429" && variables.authorCursor === "next-author") {
          return httpFailure("gh: API rate limit exceeded (HTTP 429)");
        }
        if (scenario === "commits page 429" && variables.after === "next-commit") {
          return httpFailure("gh: API rate limit exceeded (HTTP 429)");
        }
        if (scenario === "first page 429") {
          return httpFailure("gh: API rate limit exceeded (HTTP 429)");
        }
        return commandResult(
          JSON.stringify({
            data: {
              repository: {
                pullRequest: {
                  headRefOid: HEAD,
                  commits: {
                    nodes: [
                      {
                        commit: {
                          id: "commit-node",
                          authors: {
                            nodes: [{ user: { databaseId: 999 } }],
                            pageInfo:
                              scenario === "authors page 429"
                                ? { hasNextPage: true, endCursor: "next-author" }
                                : { hasNextPage: false, endCursor: null },
                          },
                          committer: { user: { databaseId: 999 } },
                        },
                      },
                    ],
                    pageInfo:
                      scenario === "commits page 429"
                        ? { hasNextPage: true, endCursor: "next-commit" }
                        : { hasNextPage: false, endCursor: null },
                  },
                },
              },
            },
          }),
        );
      });
      const error = await f.inspectOwn().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(GitHubPublicationReadUnavailableError);
      expect(error).toMatchObject({ malformed: false });
      expect((error as Error).message).toContain(readUnavailableMessage);
      expect((error as Error).message).not.toContain("no linked account was verified");
      expect(graphqlCalls).toBe(
        scenario === "first page 429" ||
          scenario === "graphql errors" ||
          scenario === "unexpected schema"
          ? 1
          : 2,
      );
      expect(f.externalWrites).toEqual([]);
    },
  );

  it("keeps a confirmed GraphQL HTTP 404 contributor lookup terminal without branch write", async () => {
    const f = await fixture();
    f.pr.user = { id: 42, login: "publisher" };
    overrideCommands((argv) =>
      argv.includes("graphql") ? httpFailure("gh: Not Found (HTTP 404)") : undefined,
    );
    const error = await f.inspectOwn().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(GitHubPublicationReadUnavailableError);
    expect((error as Error).message).toContain("no linked account was verified");
  });

  it.each([
    [999, false],
    [101, true],
  ] as const)(
    "scopes private base authorship unavailability to the author (author=%s)",
    async (authorId, expectUnavailable) => {
      const f = await fixture();
      f.baseRepo.private = true;
      f.pr.user = { id: authorId, login: authorId === 101 ? "contributor" : "stranger" };
      overrideCommands((argv) => {
        const endpoint = argv.at(-1)!;
        if (endpoint === "user/101") {
          return httpFailure("gh: API rate limit exceeded (HTTP 429)");
        }
        if (endpoint === "user/202") {
          return commandResult(JSON.stringify({ id: 202, login: "secondary" }));
        }
        if (endpoint === "repos/example/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: "read", user: { id: 202 } }));
        }
        return undefined;
      });
      const error = await f
        .inspectOwn({ accountIds: [101, 202], requireAuthorship: true })
        .catch((caught: unknown) => caught);
      if (expectUnavailable) {
        expect(error).toBeInstanceOf(GitHubPublicationReadUnavailableError);
        expect((error as Error).message).toContain(readUnavailableMessage);
        expect((error as Error).message).not.toContain("not authored by a GitHub account");
      } else {
        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(GitHubPublicationReadUnavailableError);
        expect((error as Error).message).toContain(
          "This PR is not authored by a GitHub account linked to you or your original shared publication.",
        );
      }
      expect(f.externalWrites).toEqual([]);
    },
  );

  it.each(["no credit", "unverified credit", "later verified credit"] as const)(
    "scopes private base needsContribution contributor scan (%s)",
    async (scenario) => {
      const f = await fixture();
      f.baseRepo.private = true;
      f.pr.user = { id: 42, login: "publisher" };
      overrideCommands((argv) => {
        const endpoint = argv.at(-1)!;
        if (argv.includes("graphql")) {
          return scenario === "no credit"
            ? contributorGraphqlPage(HEAD, [{ authors: [999], committer: 999 }])
            : scenario === "unverified credit"
              ? contributorGraphqlPage(HEAD, [{ authors: [999, 101], committer: 999 }])
              : contributorGraphqlPage(HEAD, [
                  { authors: [101], committer: 999 },
                  { authors: [202], committer: 999 },
                ]);
        }
        if (endpoint === "user/101") {
          return httpFailure("gh: API rate limit exceeded (HTTP 429)");
        }
        if (endpoint === "user/202") {
          return commandResult(JSON.stringify({ id: 202, login: "secondary" }));
        }
        if (endpoint === "repos/example/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: "read", user: { id: 202 } }));
        }
        return undefined;
      });
      const run = f.inspectOwn({ accountIds: [101, 202], namedUpdate: "checkout" });
      if (scenario === "later verified credit") {
        await expect(run).resolves.toMatchObject({ result: { author: { accountId: 42 } } });
      } else {
        const error = await run.catch((caught: unknown) => caught);
        if (scenario === "unverified credit") {
          expect(error).toBeInstanceOf(GitHubPublicationReadUnavailableError);
          expect((error as Error).message).toContain(readUnavailableMessage);
        } else {
          expect(error).toBeInstanceOf(Error);
          expect(error).not.toBeInstanceOf(GitHubPublicationReadUnavailableError);
          expect((error as Error).message).toContain(
            "This publisher's PR has no verified publication by your profile.",
          );
        }
      }
      expect(f.externalWrites).toEqual([]);
    },
  );

  it.each(["none", "404", "429"] as const)(
    "scopes private fork denial for own publication independently of base 429 (%s)",
    async (forkMode) => {
      const f = await fixture();
      f.baseRepo.private = true;
      f.fork.private = true;
      overrideCommands((argv) => {
        const endpoint = argv.at(-1)!;
        if (endpoint === "user/202") {
          return commandResult(JSON.stringify({ id: 202, login: "secondary" }));
        }
        if (endpoint === "repos/example/repository/collaborators/contributor/permission") {
          return httpFailure("gh: API rate limit exceeded (HTTP 429)");
        }
        if (endpoint === "repos/example/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: "read", user: { id: 202 } }));
        }
        if (endpoint === "repos/contributor/repository/collaborators/contributor/permission") {
          if (forkMode === "none") {
            return commandResult(JSON.stringify({ permission: "none", user: { id: 101 } }));
          }
          return forkMode === "404"
            ? httpFailure("gh: Not Found (HTTP 404)")
            : httpFailure("gh: API rate limit exceeded (HTTP 429)");
        }
        return undefined;
      });
      const error = await f
        .inspectOwn({ accountIds: [101, 202], ownPublication: true })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(
        forkMode === "429" ? readUnavailableMessage : unavailableMessage,
      );
      if (forkMode === "429") {
        expect(error).toBeInstanceOf(GitHubPublicationReadUnavailableError);
      } else {
        expect(error).not.toBeInstanceOf(GitHubPublicationReadUnavailableError);
      }
      expect(f.externalWrites).toEqual([]);
    },
  );

  it("does not treat an unverified base account without fork write potential as branch unavailability", async () => {
    const f = await fixture();
    f.baseRepo.private = true;
    f.pr.user = { id: 999, login: "stranger" };
    overrideCommands((argv) => {
      const endpoint = argv.at(-1)!;
      if (endpoint === "user/101") {
        return commandResult(JSON.stringify({ id: 101, login: "contributor" }));
      }
      if (endpoint === "user/202") {
        return commandResult(JSON.stringify({ id: 202, login: "secondary" }));
      }
      if (endpoint === "repos/example/repository/collaborators/contributor/permission") {
        return httpFailure("gh: API rate limit exceeded (HTTP 429)");
      }
      if (endpoint === "repos/example/repository/collaborators/secondary/permission") {
        return commandResult(JSON.stringify({ permission: "read", user: { id: 202 } }));
      }
      if (endpoint === "repos/contributor/repository/collaborators/contributor/permission") {
        return commandResult(JSON.stringify({ permission: "none", user: { id: 101 } }));
      }
      if (endpoint === "repos/contributor/repository/collaborators/secondary/permission") {
        return commandResult(JSON.stringify({ permission: "read", user: { id: 202 } }));
      }
      return undefined;
    });
    const error = await f.inspectOwn({ accountIds: [101, 202] }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(GitHubPublicationReadUnavailableError);
    expect((error as Error).message).toContain("no linked account was verified as a contributor");
  });

  it("classifies sessions.github.action lookup HTTP 429 as retryable and confirmed HTTP 404 as terminal", async () => {
    const f = await fixture();
    f.baseRepo.private = true;
    let userFailure = httpFailure("gh: API rate limit exceeded for user. (HTTP 429)");
    overrideCommands((argv) =>
      argv[0] === "gh" && argv.includes("GET") && argv.at(-1) === "user/101"
        ? userFailure
        : undefined,
    );
    const sendAction = async (respond: ReturnType<typeof vi.fn>) =>
      handleGatewayRequest({
        req: {
          type: "req",
          id: randomUUID(),
          method: "sessions.github.action",
          params: {
            sessionKey: SESSION_KEY,
            action: "inspect_pr",
            pullRequestUrl: f.pr.html_url,
          },
        },
        client: f.guestSource.client,
        context: f.guestSource.context as GatewayRequestContext,
        isWebchatConnect: () => false,
        respond,
      });
    const operator = await prepareGatewayOperatorRunAuthority({
      client: f.guestSource.client,
      context: f.guestSource.context,
    });
    try {
      await withGatewayToolCallerIdentity(
        { agentId: "main", sessionKey: SESSION_KEY, operatorAuthority: operator?.authority },
        async () => {
          const rateLimitedRespond = vi.fn();
          await sendAction(rateLimitedRespond);
          expect(rateLimitedRespond).toHaveBeenCalledOnce();
          const [limitedOk, , limitedError] = rateLimitedRespond.mock.calls[0]!;
          expect(limitedOk).toBe(false);
          expect(limitedError).toMatchObject({
            code: "UNAVAILABLE",
            retryable: true,
            message: expect.stringContaining("The PR could not be verified as yours right now"),
          });
          expect(limitedError.message).toContain("Retry");
          expect(limitedError.message).not.toContain("with current repository access");

          userFailure = httpFailure("gh: Not Found (HTTP 404)");
          const notFoundRespond = vi.fn();
          await sendAction(notFoundRespond);
          expect(notFoundRespond).toHaveBeenCalledOnce();
          const [notFoundOk, , notFoundError] = notFoundRespond.mock.calls[0]!;
          expect(notFoundOk).toBe(false);
          expect(notFoundError).toMatchObject({
            code: "UNAVAILABLE",
            message: expect.stringContaining(unavailableMessage),
          });
          expect(notFoundError).not.toHaveProperty("retryable");
        },
      );
    } finally {
      operator?.release();
    }
    expect(f.externalWrites).toEqual([]);
  });

  it.each([false, true])(
    "stops contributor pagination once verified credit suffices (private fork=%s)",
    async (forkPrivate) => {
      const f = await fixture();
      f.baseRepo.private = true;
      f.fork.private = forkPrivate;
      f.pr.user = { id: 42, login: "publisher" };
      let graphqlCalls = 0;
      const afterCursors: Array<string | null> = [];
      overrideCommands((argv, input) => {
        const endpoint = argv.at(-1)!;
        if (argv.includes("graphql")) {
          graphqlCalls++;
          const variables = JSON.parse(String(input)).variables as { after: string | null };
          afterCursors.push(variables.after);
          if (variables.after === "page-2") {
            return httpFailure("gh: API rate limit exceeded (HTTP 429)");
          }
          return commandResult(
            JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    headRefOid: HEAD,
                    commits: {
                      nodes: [
                        {
                          commit: {
                            id: "commit-page-1",
                            authors: {
                              nodes: [{ user: { databaseId: 101 } }],
                              pageInfo: { hasNextPage: false, endCursor: null },
                            },
                            committer: { user: { databaseId: 999 } },
                          },
                        },
                      ],
                      pageInfo: { hasNextPage: true, endCursor: "page-2" },
                    },
                  },
                },
              },
            }),
          );
        }
        if (endpoint === "user/101") {
          return commandResult(JSON.stringify({ id: 101, login: "contributor" }));
        }
        if (endpoint === "user/202") {
          return commandResult(JSON.stringify({ id: 202, login: "secondary" }));
        }
        if (endpoint === "repos/example/repository/collaborators/contributor/permission") {
          return commandResult(JSON.stringify({ permission: "read", user: { id: 101 } }));
        }
        if (endpoint === "repos/example/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: "read", user: { id: 202 } }));
        }
        if (endpoint === "repos/contributor/repository/collaborators/contributor/permission") {
          return commandResult(JSON.stringify({ permission: "read", user: { id: 101 } }));
        }
        return undefined;
      });
      await expect(
        f.inspectOwn({ accountIds: [101, 202], namedUpdate: "checkout" }),
      ).resolves.toMatchObject({ result: { author: { accountId: 42 } } });
      expect(graphqlCalls).toBe(1);
      expect(afterCursors).toEqual([null]);
      expect(f.externalWrites).toEqual([]);
    },
  );

  it.each(["none", "read"] as const)(
    "checks private fork access for base-unverified contributor credit (fork permission=%s)",
    async (forkPermission) => {
      const f = await fixture();
      f.baseRepo.private = true;
      f.fork.private = true;
      f.pr.user = { id: 42, login: "publisher" };
      overrideCommands((argv) => {
        const endpoint = argv.at(-1)!;
        if (argv.includes("graphql")) {
          return contributorGraphqlPage(HEAD, [{ authors: [101], committer: 999 }]);
        }
        if (endpoint === "user/101") {
          return commandResult(JSON.stringify({ id: 101, login: "contributor" }));
        }
        if (endpoint === "user/202") {
          return commandResult(JSON.stringify({ id: 202, login: "secondary" }));
        }
        if (endpoint === "repos/example/repository/collaborators/contributor/permission") {
          return httpFailure("gh: API rate limit exceeded (HTTP 429)");
        }
        if (endpoint === "repos/example/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: "read", user: { id: 202 } }));
        }
        if (endpoint === "repos/contributor/repository/collaborators/contributor/permission") {
          return commandResult(JSON.stringify({ permission: forkPermission, user: { id: 101 } }));
        }
        if (endpoint === "repos/contributor/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: "none", user: { id: 202 } }));
        }
        return undefined;
      });
      const error = await f
        .inspectOwn({ accountIds: [101, 202], namedUpdate: "checkout" })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      const calledEndpoints = mocks.runCommand.mock.calls.map(([argv]) => argv.at(-1));
      expect(calledEndpoints).toContain(
        "repos/contributor/repository/collaborators/contributor/permission",
      );
      if (forkPermission === "none") {
        expect(error).not.toBeInstanceOf(GitHubPublicationReadUnavailableError);
        expect((error as Error).message).toContain(unavailableMessage);
      } else {
        expect(error).toBeInstanceOf(GitHubPublicationReadUnavailableError);
        expect(error).toMatchObject({ malformed: false });
        expect((error as Error).message).toContain(readUnavailableMessage);
      }
      expect(f.externalWrites).toEqual([]);
    },
  );

  it.each([
    {
      name: "retains earlier unverified contributor credit when it can read the private fork",
      accountIds: [101, 202],
      commits: [[101], [202]],
      fork101: "read",
      expectRetryable: true,
    },
    {
      name: "rejects terminally when every credited contributor lacks private fork read access",
      accountIds: [101, 202],
      commits: [[101], [202]],
      fork101: "none",
      expectRetryable: false,
    },
    {
      name: "ignores base 429 for a linked account without commit credit on the PR",
      accountIds: [303, 202],
      commits: [[202]],
      fork101: "none",
      expectRetryable: false,
    },
  ])("$name", async ({ accountIds, commits, fork101, expectRetryable }) => {
    const f = await fixture();
    f.baseRepo.private = true;
    f.fork.private = true;
    f.pr.user = { id: 42, login: "publisher" };
    overrideCommands((argv) => {
      const endpoint = argv.at(-1)!;
      if (argv.includes("graphql")) {
        return contributorGraphqlPage(
          HEAD,
          commits.map((authors) => ({ authors })),
        );
      }
      if (endpoint === "user/101") {
        return commandResult(JSON.stringify({ id: 101, login: "contributor" }));
      }
      if (endpoint === "user/202") {
        return commandResult(JSON.stringify({ id: 202, login: "secondary" }));
      }
      if (endpoint === "user/303") {
        return commandResult(JSON.stringify({ id: 303, login: "tertiary" }));
      }
      if (endpoint === "repos/example/repository/collaborators/contributor/permission") {
        return httpFailure("gh: API rate limit exceeded (HTTP 429)");
      }
      if (endpoint === "repos/example/repository/collaborators/tertiary/permission") {
        return httpFailure("gh: API rate limit exceeded (HTTP 429)");
      }
      if (endpoint === "repos/example/repository/collaborators/secondary/permission") {
        return commandResult(JSON.stringify({ permission: "read", user: { id: 202 } }));
      }
      if (endpoint === "repos/contributor/repository/collaborators/contributor/permission") {
        return commandResult(JSON.stringify({ permission: fork101, user: { id: 101 } }));
      }
      if (endpoint === "repos/contributor/repository/collaborators/secondary/permission") {
        return commandResult(JSON.stringify({ permission: "none", user: { id: 202 } }));
      }
      if (endpoint === "repos/contributor/repository/collaborators/tertiary/permission") {
        return commandResult(JSON.stringify({ permission: "none", user: { id: 303 } }));
      }
      return undefined;
    });
    const error = await f
      .inspectOwn({ accountIds: [...accountIds] })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const calledEndpoints = mocks.runCommand.mock.calls.map(([argv]) => argv.at(-1));
    if (expectRetryable) {
      expect(error).toBeInstanceOf(GitHubPublicationReadUnavailableError);
      expect(error).toMatchObject({ malformed: false });
      expect((error as Error).message).toContain(readUnavailableMessage);
      expect(calledEndpoints).toContain(
        "repos/contributor/repository/collaborators/contributor/permission",
      );
    } else {
      expect(error).not.toBeInstanceOf(GitHubPublicationReadUnavailableError);
      expect((error as Error).message).toContain(unavailableMessage);
      if (!accountIds.includes(101)) {
        expect(calledEndpoints).not.toContain(
          "repos/contributor/repository/collaborators/contributor/permission",
        );
      }
    }
    expect(f.externalWrites).toEqual([]);
  });

  it("reuses answered base read permission on a private same-repo PR instead of re-querying into HTTP 429", async () => {
    const f = await fixture();
    f.baseRepo.private = true;
    f.pr.head.repo = f.baseRepo;
    f.pr.user = { id: 999, login: "stranger" };
    let permissionCalls = 0;
    overrideCommands((argv) => {
      const endpoint = argv.at(-1)!;
      if (endpoint === "user/101") {
        return commandResult(JSON.stringify({ id: 101, login: "contributor" }));
      }
      if (endpoint === "repos/example/repository/collaborators/contributor/permission") {
        permissionCalls++;
        return permissionCalls === 1
          ? commandResult(JSON.stringify({ permission: "read", user: { id: 101 } }))
          : httpFailure("gh: API rate limit exceeded (HTTP 429)");
      }
      return undefined;
    });
    const error = await f.inspectOwn().catch((caught: unknown) => caught);
    expect(permissionCalls).toBe(1);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(GitHubPublicationReadUnavailableError);
    expect((error as Error).message).toContain("no linked account has write access to its branch");
    expect(f.externalWrites).toEqual([]);
  });

  it("reuses answered private fork none permission for maintainerCanModify instead of re-querying read into HTTP 429", async () => {
    const f = await fixture();
    f.baseRepo.private = true;
    f.fork.private = true;
    Object.assign(f.fork, { owner: { type: "User", id: 999 } });
    Object.assign(f.pr, { maintainer_can_modify: true });
    f.pr.user = { id: 999, login: "stranger" };
    let forkPermissionCalls = 0;
    overrideCommands((argv) => {
      const endpoint = argv.at(-1)!;
      if (endpoint === "user/101") {
        return commandResult(JSON.stringify({ id: 101, login: "contributor" }));
      }
      if (endpoint === "repos/example/repository/collaborators/contributor/permission") {
        return commandResult(JSON.stringify({ permission: "read", user: { id: 101 } }));
      }
      if (endpoint === "repos/contributor/repository/collaborators/contributor/permission") {
        forkPermissionCalls++;
        return forkPermissionCalls === 1
          ? commandResult(JSON.stringify({ permission: "none", user: { id: 101 } }))
          : httpFailure("gh: API rate limit exceeded (HTTP 429)");
      }
      return undefined;
    });
    const error = await f.inspectOwn().catch((caught: unknown) => caught);
    expect(forkPermissionCalls).toBe(1);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(GitHubPublicationReadUnavailableError);
    expect((error as Error).message).toContain("no linked account has write access to its branch");
    expect(f.externalWrites).toEqual([]);
  });

  it.each(
    [true, false].flatMap((requireAuthorship) =>
      (["none", "read"] as const).map((forkPermission) => ({ requireAuthorship, forkPermission })),
    ),
  )(
    "checks private fork read access before surfacing author base 429 (requireAuthorship=$requireAuthorship, forkPermission=$forkPermission)",
    async ({ requireAuthorship, forkPermission }) => {
      const f = await fixture();
      f.baseRepo.private = true;
      f.fork.private = true;
      overrideCommands((argv) => {
        const endpoint = argv.at(-1)!;
        if (endpoint === "user/101") {
          return commandResult(JSON.stringify({ id: 101, login: "contributor" }));
        }
        if (endpoint === "user/202") {
          return commandResult(JSON.stringify({ id: 202, login: "secondary" }));
        }
        if (endpoint === "repos/example/repository/collaborators/contributor/permission") {
          return httpFailure("gh: API rate limit exceeded (HTTP 429)");
        }
        if (endpoint === "repos/example/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: "read", user: { id: 202 } }));
        }
        if (endpoint === "repos/contributor/repository/collaborators/contributor/permission") {
          return commandResult(JSON.stringify({ permission: forkPermission, user: { id: 101 } }));
        }
        if (endpoint === "repos/contributor/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: "none", user: { id: 202 } }));
        }
        return undefined;
      });
      const error = await f
        .inspectOwn({ accountIds: [101, 202], requireAuthorship })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      if (forkPermission === "read") {
        expect(error).toBeInstanceOf(GitHubPublicationReadUnavailableError);
        expect((error as Error).message).toContain(readUnavailableMessage);
      } else {
        expect(error).not.toBeInstanceOf(GitHubPublicationReadUnavailableError);
        expect((error as Error).message).toContain(
          requireAuthorship
            ? unavailableMessage
            : "no linked account has write access to its branch",
        );
        expect((error as Error).message).not.toContain(readUnavailableMessage);
      }
      expect(f.externalWrites).toEqual([]);
    },
  );

  it.each(
    [true, false].flatMap((requireAuthorship) =>
      (["none", "read", "mismatch"] as const).map((forkMode) => ({ requireAuthorship, forkMode })),
    ),
  )(
    "uses verified PR author login for private fork access despite author user 429 (requireAuthorship=$requireAuthorship, forkMode=$forkMode)",
    async ({ requireAuthorship, forkMode }) => {
      const f = await fixture();
      f.baseRepo.private = true;
      f.fork.private = true;
      f.pr.user = { id: 101, login: "contributor" };
      overrideCommands((argv) => {
        const endpoint = argv.at(-1)!;
        if (endpoint === "user/101") {
          return httpFailure("gh: API rate limit exceeded (HTTP 429)");
        }
        if (endpoint === "user/202") {
          return commandResult(JSON.stringify({ id: 202, login: "secondary" }));
        }
        if (endpoint === "repos/example/repository/collaborators/contributor/permission") {
          return httpFailure("gh: API rate limit exceeded (HTTP 429)");
        }
        if (endpoint === "repos/example/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: "read", user: { id: 202 } }));
        }
        if (endpoint === "repos/contributor/repository/collaborators/contributor/permission") {
          if (forkMode === "none") {
            return commandResult(JSON.stringify({ permission: "none", user: { id: 101 } }));
          }
          return commandResult(
            JSON.stringify({
              permission: "read",
              user: { id: forkMode === "mismatch" ? 999 : 101 },
            }),
          );
        }
        if (endpoint === "repos/contributor/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: "none", user: { id: 202 } }));
        }
        return undefined;
      });
      const error = await f
        .inspectOwn({ accountIds: [101, 202], requireAuthorship })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      const calledEndpoints = mocks.runCommand.mock.calls.map(([argv]) => argv.at(-1));
      expect(calledEndpoints).toContain(
        "repos/contributor/repository/collaborators/contributor/permission",
      );
      if (forkMode === "read") {
        expect(error).toBeInstanceOf(GitHubPublicationReadUnavailableError);
        expect((error as Error).message).toContain(readUnavailableMessage);
      } else {
        expect(error).not.toBeInstanceOf(GitHubPublicationReadUnavailableError);
        expect((error as Error).message).toContain(
          requireAuthorship
            ? unavailableMessage
            : "no linked account has write access to its branch",
        );
        expect((error as Error).message).not.toContain(readUnavailableMessage);
      }
      expect(f.externalWrites).toEqual([]);
    },
  );

  it.each(["none", "read"] as const)(
    "keeps confirmed private fork denial over contributor query 429 (fork permission=%s)",
    async (forkPermission) => {
      const f = await fixture();
      f.baseRepo.private = true;
      f.fork.private = true;
      f.pr.user = { id: 42, login: "publisher" };
      let forkPermissionCalls = 0;
      overrideCommands((argv) => {
        const endpoint = argv.at(-1)!;
        if (argv.includes("graphql")) {
          return httpFailure("gh: API rate limit exceeded (HTTP 429)");
        }
        if (endpoint === "user/101") {
          return commandResult(JSON.stringify({ id: 101, login: "contributor" }));
        }
        if (endpoint === "repos/example/repository/collaborators/contributor/permission") {
          return commandResult(JSON.stringify({ permission: "read", user: { id: 101 } }));
        }
        if (endpoint === "repos/contributor/repository/collaborators/contributor/permission") {
          forkPermissionCalls++;
          return commandResult(JSON.stringify({ permission: forkPermission, user: { id: 101 } }));
        }
        return undefined;
      });
      const error = await f.inspectOwn({ accountIds: [101] }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(forkPermissionCalls).toBe(1);
      if (forkPermission === "read") {
        expect(error).toBeInstanceOf(GitHubPublicationReadUnavailableError);
        expect((error as Error).message).toContain(readUnavailableMessage);
      } else {
        expect(error).not.toBeInstanceOf(GitHubPublicationReadUnavailableError);
        expect((error as Error).message).toContain(
          "no linked account has write access to its branch",
        );
      }
      expect(f.externalWrites).toEqual([]);
    },
  );

  it.each(
    [false, true].flatMap((checkout) =>
      (["owner", "collaborator"] as const).map((branchWriteVia) => ({
        checkout,
        branchWriteVia,
      })),
    ),
  )(
    "authorizes private fork branch write before contributor fork failure unless checkout (checkout=$checkout, branchWriteVia=$branchWriteVia)",
    async ({ checkout, branchWriteVia }) => {
      const f = await fixture();
      f.baseRepo.private = true;
      f.fork.private = true;
      f.pr.user = { id: 42, login: "publisher" };
      Object.assign(f.fork, {
        owner: { type: "User", id: branchWriteVia === "owner" ? 202 : 999 },
      });
      overrideCommands((argv) => {
        const endpoint = argv.at(-1)!;
        if (argv.includes("graphql")) {
          return contributorGraphqlPage(HEAD, [{ authors: [101], committer: 999 }]);
        }
        if (endpoint === "user/101") {
          return commandResult(JSON.stringify({ id: 101, login: "contributor" }));
        }
        if (endpoint === "user/202") {
          return commandResult(JSON.stringify({ id: 202, login: "secondary" }));
        }
        if (endpoint === "repos/example/repository/collaborators/contributor/permission") {
          return commandResult(JSON.stringify({ permission: "read", user: { id: 101 } }));
        }
        if (endpoint === "repos/example/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: "read", user: { id: 202 } }));
        }
        if (endpoint === "repos/contributor/repository/collaborators/contributor/permission") {
          return httpFailure("gh: API rate limit exceeded (HTTP 429)");
        }
        if (endpoint === "repos/contributor/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: "write", user: { id: 202 } }));
        }
        return undefined;
      });
      const run = f.inspectOwn({
        accountIds: [101, 202],
        ...(checkout ? { namedUpdate: "checkout" as const } : {}),
      });
      if (!checkout) {
        await expect(run).resolves.toMatchObject({ result: { author: { accountId: 42 } } });
      } else {
        const error = await run.catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(GitHubPublicationReadUnavailableError);
        expect(error).toMatchObject({ malformed: false });
        expect((error as Error).message).toContain(readUnavailableMessage);
      }
      expect(f.externalWrites).toEqual([]);
    },
  );

  it.each(["matched fork 429", "later commit accepted", "all candidates denied"] as const)(
    "preserves contributor evidence across missing author pages (%s)",
    async (scenario) => {
      const f = await fixture();
      f.baseRepo.private = true;
      f.fork.private = true;
      f.pr.user = { id: 42, login: "publisher" };
      const fork101 = scenario === "matched fork 429" ? "429" : "none";
      const fork202 = scenario === "later commit accepted" ? "read" : "none";
      let authorPageReads = 0;
      overrideCommands((argv, input) => {
        const endpoint = argv.at(-1)!;
        if (argv.includes("graphql")) {
          const variables = JSON.parse(String(input)).variables as { id?: string };
          if (variables.id === "commit-1") {
            authorPageReads++;
            return commandResult(JSON.stringify({ data: { node: null } }));
          }
          const page = (id: string, ids: number[], nextAuthor: string | null = null) => ({
            commit: {
              id,
              authors: {
                nodes: ids.map((databaseId) => ({ user: { databaseId } })),
                pageInfo: { hasNextPage: nextAuthor !== null, endCursor: nextAuthor },
              },
              committer: { user: { databaseId: 999 } },
            },
          });
          return commandResult(
            JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    headRefOid: HEAD,
                    commits: {
                      nodes: [
                        page("commit-0", [101]),
                        page("commit-1", [999], "authors-2"),
                        ...(scenario === "later commit accepted" ? [page("commit-2", [202])] : []),
                      ],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              },
            }),
          );
        }
        if (endpoint === "user/101") {
          return commandResult(JSON.stringify({ id: 101, login: "contributor" }));
        }
        if (endpoint === "user/202") {
          return commandResult(JSON.stringify({ id: 202, login: "secondary" }));
        }
        if (endpoint === "repos/example/repository/collaborators/contributor/permission") {
          return commandResult(JSON.stringify({ permission: "read", user: { id: 101 } }));
        }
        if (endpoint === "repos/example/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: "read", user: { id: 202 } }));
        }
        if (endpoint === "repos/contributor/repository/collaborators/contributor/permission") {
          return fork101 === "429"
            ? httpFailure("gh: API rate limit exceeded (HTTP 429)")
            : commandResult(JSON.stringify({ permission: fork101, user: { id: 101 } }));
        }
        if (endpoint === "repos/contributor/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: fork202, user: { id: 202 } }));
        }
        return undefined;
      });
      const run = f.inspectOwn({ accountIds: [101, 202], namedUpdate: "checkout" });
      if (scenario === "later commit accepted") {
        await expect(run).resolves.toMatchObject({ result: { author: { accountId: 42 } } });
      } else {
        const error = await run.catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(Error);
        if (scenario === "matched fork 429") {
          expect(error).toBeInstanceOf(GitHubPublicationReadUnavailableError);
          expect((error as Error).message).toContain(readUnavailableMessage);
          expect((error as Error).message).not.toContain(
            "This publisher's PR has no verified publication by your profile.",
          );
        } else {
          expect(error).not.toBeInstanceOf(GitHubPublicationReadUnavailableError);
          expect((error as Error).message).toContain(unavailableMessage);
          expect((error as Error).message).not.toContain(readUnavailableMessage);
        }
      }
      expect(authorPageReads).toBe(1);
      expect(f.externalWrites).toEqual([]);
    },
  );

  it.each([
    ["http 500 + later commit accepted", "http500", true, "read", "accepted"],
    ["http 500 + no qualifying commit", "http500", false, "read", "retryable"],
    ["http 500 + all candidates denied", "http500", false, "none", "terminal"],
    ["graphql error + later commit accepted", "graphqlError", true, "read", "accepted"],
    ["graphql error + no qualifying commit", "graphqlError", false, "read", "retryable"],
    ["malformed json aborts immediately", "malformed", true, "read", "malformed"],
  ] as const)(
    "handles follow-up author-page failures across fetched commits (%s)",
    async (_label, failureMode, includeLaterCommit, fork202, expectedOutcome) => {
      const f = await fixture();
      f.baseRepo.private = true;
      f.fork.private = true;
      f.pr.user = { id: 42, login: "publisher" };
      let authorPageReads = 0;
      overrideCommands((argv, input) => {
        const endpoint = argv.at(-1)!;
        if (argv.includes("graphql")) {
          const variables = JSON.parse(String(input)).variables as { id?: string };
          if (variables.id === "commit-1") {
            authorPageReads++;
            if (failureMode === "http500") {
              return httpFailure("gh: Internal Server Error (HTTP 500)");
            }
            if (failureMode === "graphqlError") {
              return commandResult(JSON.stringify({ errors: [{ message: "backend failure" }] }));
            }
            return commandResult("{not-json");
          }
          const page = (id: string, ids: number[], nextAuthor: string | null = null) => ({
            commit: {
              id,
              authors: {
                nodes: ids.map((databaseId) => ({ user: { databaseId } })),
                pageInfo: { hasNextPage: nextAuthor !== null, endCursor: nextAuthor },
              },
              committer: { user: { databaseId: 999 } },
            },
          });
          return commandResult(
            JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    headRefOid: HEAD,
                    commits: {
                      nodes: [
                        page("commit-0", [101]),
                        page("commit-1", [999], "authors-2"),
                        ...(includeLaterCommit ? [page("commit-2", [202])] : []),
                      ],
                      pageInfo: { hasNextPage: false, endCursor: null },
                    },
                  },
                },
              },
            }),
          );
        }
        if (endpoint === "user/101") {
          return commandResult(JSON.stringify({ id: 101, login: "contributor" }));
        }
        if (endpoint === "user/202") {
          return commandResult(JSON.stringify({ id: 202, login: "secondary" }));
        }
        if (endpoint === "repos/example/repository/collaborators/contributor/permission") {
          return commandResult(JSON.stringify({ permission: "read", user: { id: 101 } }));
        }
        if (endpoint === "repos/example/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: "read", user: { id: 202 } }));
        }
        if (endpoint === "repos/contributor/repository/collaborators/contributor/permission") {
          return commandResult(JSON.stringify({ permission: "none", user: { id: 101 } }));
        }
        if (endpoint === "repos/contributor/repository/collaborators/secondary/permission") {
          return commandResult(JSON.stringify({ permission: fork202, user: { id: 202 } }));
        }
        return undefined;
      });
      const run = f.inspectOwn({ accountIds: [101, 202], namedUpdate: "checkout" });
      if (expectedOutcome === "accepted") {
        await expect(run).resolves.toMatchObject({ result: { author: { accountId: 42 } } });
      } else {
        const error = await run.catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(Error);
        if (expectedOutcome === "retryable") {
          expect(error).toBeInstanceOf(GitHubPublicationReadUnavailableError);
          expect((error as GitHubPublicationReadUnavailableError).malformed).toBe(false);
          expect((error as Error).message).toContain(readUnavailableMessage);
        } else if (expectedOutcome === "malformed") {
          expect(error).toBeInstanceOf(GitHubPublicationReadUnavailableError);
          expect((error as GitHubPublicationReadUnavailableError).malformed).toBe(true);
        } else {
          expect(error).not.toBeInstanceOf(GitHubPublicationReadUnavailableError);
          expect((error as Error).message).toContain(unavailableMessage);
        }
      }
      expect(authorPageReads).toBe(1);
      expect(f.externalWrites).toEqual([]);
    },
  );
});
