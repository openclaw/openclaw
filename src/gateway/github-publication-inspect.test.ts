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
import { inspectOwnGitHubPullRequest } from "./github-publication-inspect.js";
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
      return commandResult("", 1);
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
      // The contributor lookup must ANSWER "not a contributor" (a real negative) for the terminal
      // recovery copy to be legitimate. An errored lookup is no longer allowed to collapse into it;
      // that case is covered separately by "contributor read unavailable".
      overrideCommands((argv) => {
        if (!argv.includes("graphql")) {
          return undefined;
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
                            pageInfo: { hasNextPage: false, endCursor: null },
                          },
                          committer: null,
                        },
                      },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            },
          }),
        );
      });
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
    "unavailable read",
    "contributor read unavailable",
    "contributor denied 403",
    "contributor denied 404",
    "later author denied 403",
    "private base denied",
    "private head denied",
    "private fork denied after unrelated 429",
    "private fork denied with unanswered earlier credit",
  ])("checks publisher PR contribution by account identity (%s)", async (kind) => {
    const f = await fixture();
    f.pr.user = { id: kind === "other publisher" ? 99 : 42, login: "publisher" };
    f.baseRepo.private = kind.startsWith("private");
    f.fork.private = kind.startsWith("private");
    const forkDenied = kind.startsWith("private fork denied");
    if (forkDenied) {
      await syncCanonicalGitHubIdentity({
        identity: { accountId: 202, login: "secondary" },
        authenticationAlias: { kind: "email", email: "secondary@example.test" },
      });
      await linkCanonicalUserProfileEmail("secondary@example.test", f.guestProfile);
    }
    const linked = { user: { databaseId: 101 } };
    const secondary = { user: { databaseId: 202 } };
    const other = { user: { databaseId: 999 } };
    const lastPage = { hasNextPage: false, endCursor: null };
    // "unavailable read" leaves the permission endpoint unanswered; "contributor read unavailable"
    // keeps permission answers real but leaves only the contributor lookup unanswered; "API error"
    // answers the contributor lookup with a GraphQL error body. None of these may collapse into the
    // definitive "not a contributor" refusal, so all three reach the retryable unverified message.
    // "contributor denied 403/404" and "later author denied 403" are answered HTTP rejections and
    // must stay terminal, falling through to the "no linked account was verified" refusal.
    // For the fork-denied kinds the 429 hits account 101's base permission lookup while the
    // selected contributor 202 is fully answered, so the private-fork refusal must stay terminal
    // unless an unanswered credit scanned before the match could still change the selection.
    const permissionUnavailable = kind === "unavailable read" || forkDenied;
    const expectsUnverified = [
      "unavailable read",
      "contributor read unavailable",
      "API error",
      "private fork denied with unanswered earlier credit",
    ].includes(kind);
    let queries = 0;
    overrideCommands((argv, input) => {
      const endpoint = argv.at(-1)!;
      if (endpoint === "user/101") {
        return commandResult(JSON.stringify({ id: 101, login: "contributor" }));
      }
      if (endpoint === "user/202") {
        return commandResult(JSON.stringify({ id: 202, login: "secondary" }));
      }
      if (endpoint.endsWith("/collaborators/secondary/permission")) {
        const denied = endpoint.startsWith("repos/contributor/");
        return commandResult(
          JSON.stringify({ permission: denied ? "none" : "read", user: { id: 202 } }),
        );
      }
      if (endpoint.endsWith("/collaborators/contributor/permission")) {
        const denied =
          kind === "private base denied" ||
          (kind === "private head denied" && endpoint.startsWith("repos/contributor/"));
        const body = JSON.stringify({ permission: denied ? "none" : "read", user: { id: 101 } });
        return permissionUnavailable ? commandResult("", 1) : commandResult(body);
      }
      if (!argv.includes("graphql")) {
        return undefined;
      }
      queries++;
      if (kind === "contributor read unavailable") {
        return commandResult("", 1);
      }
      // A non-rate-limit HTTP 403/404 is an answered denial from the reader, not a lookup gap:
      // it must keep the terminal "not a contributor" refusal, including on the author page query.
      if (kind === "contributor denied 403" || kind === "contributor denied 404") {
        return {
          ...commandResult("", 1),
          stderr: Buffer.from(
            kind === "contributor denied 403"
              ? "gh: Forbidden (HTTP 403)"
              : "gh: Not Found (HTTP 404)",
          ),
        };
      }
      if (kind === "later author denied 403" && queries === 2) {
        return { ...commandResult("", 1), stderr: Buffer.from("gh: Forbidden (HTTP 403)") };
      }
      if (kind === "later author" && queries === 2) {
        expect(JSON.parse(String(input)).variables).toEqual({
          id: "commit-node",
          authorCursor: "next-author",
        });
        return commandResult(
          JSON.stringify({ data: { node: { authors: { nodes: [linked], pageInfo: lastPage } } } }),
        );
      }
      const delayed =
        (kind === "later commit" ||
          kind === "later author" ||
          kind === "later author denied 403") &&
        queries === 1;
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
                            (kind === "later author denied 403" ? true : delayed) ||
                            ["committer", "unlinked", "unavailable read"].includes(kind)
                              ? [other, { user: null }, { user: { databaseId: null } }]
                              : kind === "author"
                                ? [linked]
                                : kind === "private fork denied with unanswered earlier credit"
                                  ? [secondary]
                                  : [other, linked],
                          pageInfo:
                            (kind === "later author" || kind === "later author denied 403") &&
                            delayed
                              ? { hasNextPage: true, endCursor: "next-author" }
                              : lastPage,
                        },
                        committer:
                          kind === "private fork denied after unrelated 429"
                            ? secondary
                            : kind === "committer" ||
                                kind === "private fork denied with unanswered earlier credit"
                              ? linked
                              : other,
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
    } else if (expectsUnverified) {
      // The retryable refusal must carry the unanswered-lookup guidance, never the terminal
      // "check its URL and account" copy that an answered permission denial produces.
      await expect(f.invoke()).rejects.toThrow("GitHub did not answer the lookups");
    } else if (kind.startsWith("private")) {
      // The private denial is terminal: it must carry the answered-access copy, not the
      // retryable guidance, so a regression that widens earlier uncertainty fails here.
      const thrown = await f.invoke().catch((error: unknown) => error);
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain("current repository access");
      expect((thrown as Error).message).not.toContain("GitHub did not answer the lookups");
    } else {
      await expect(f.invoke()).rejects.toThrow("no linked account was verified");
    }
    if (forkDenied) {
      expect(queries).toBe(1);
      // The tool/RPC path flattens every failure to a message, so call the inspection owner
      // directly to pin the error type: only the earlier unanswered credit may stay retryable.
      const entry = session();
      const direct = await inspectOwnGitHubPullRequest({
        pullRequestUrl: f.pr.html_url,
        session: {
          agentId: "main",
          sessionKey: SESSION_KEY,
          sessionId: entry?.sessionId ?? SESSION_ID,
        },
        requester: f.guest,
        assertCurrent: f.guest.assertCurrent,
      }).catch((error: unknown) => error);
      if (kind === "private fork denied with unanswered earlier credit") {
        expect(direct).toBeInstanceOf(GitHubPublicationReadUnavailableError);
        expect((direct as Error).message).toContain("GitHub did not answer the lookups");
      } else {
        expect(direct).toBeInstanceOf(Error);
        expect(direct).not.toBeInstanceOf(GitHubPublicationReadUnavailableError);
        expect((direct as Error).message).toContain("current repository access");
      }
    }
    if (kind === "private base denied") {
      expect(f.endpoints()).not.toContain("repos/example/repository/pulls/7");
      expect(queries).toBe(0);
    }
    if (kind === "other publisher") {
      expect(queries).toBe(0);
    }
    if (kind === "later commit" || kind === "later author" || kind === "later author denied 403") {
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
});
