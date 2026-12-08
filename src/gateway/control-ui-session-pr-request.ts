import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { recordSessionPrDiagnostic } from "./control-ui-session-pr-diagnostics.js";
import { gitHubPublicApi } from "./github-public-api.js";

export type SessionPullRequestReadCredential = {
  token: string;
  apiBaseUrl: string;
  assertCurrent: () => void;
};

/** Shared I/O survives one reader's retirement while each reader owns its delivery. */
export function createGitHubReadGroup() {
  const readers = new Set<() => void>();
  const abort = new AbortController();
  const assertCurrent = () => {
    abort.signal.throwIfAborted();
    let failure: unknown = new gitHubPublicApi.ControlUiGitHubError(
      409,
      "GitHub read has no active reader",
    );
    for (const assertReader of readers) {
      try {
        assertReader();
        return;
      } catch (error) {
        failure = error;
      }
    }
    abort.abort(failure);
    throw failure;
  };
  return {
    signal: abort.signal,
    assertCurrent,
    add(assertReader: () => void, signal?: AbortSignal) {
      const reader = () => {
        signal?.throwIfAborted();
        assertReader();
      };
      reader();
      readers.add(reader);
      const release = () => {
        readers.delete(reader);
        signal?.removeEventListener("abort", onAbort);
      };
      const onAbort = () => {
        release();
        try {
          assertCurrent();
        } catch {
          // The assertion aborts shared transport when no admitted reader remains.
        }
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      return release;
    },
  };
}

/** Session reads pin the admitted host, endpoint and credential across every auxiliary request. */
export function prepareSessionPullRequestGitHubRead(
  host: string,
  assertAccess: () => void,
  options: {
    optionalAuth?: boolean;
    signal?: AbortSignal;
    credential?: SessionPullRequestReadCredential;
    rejectRedirects?: boolean;
    publicOnly?: boolean;
  } = {},
) {
  const fetchRequest = fetch;
  const credential = options.credential;
  const optionalAuth = !credential && options.optionalAuth !== false;
  const selected = credential
    ? {
        token: credential.token,
        apiBaseUrl: credential.apiBaseUrl,
        cacheScope: `${host}:${credential.apiBaseUrl}:${gitHubPublicApi.githubApiCredentialCacheScope(credential.token)}`,
      }
    : gitHubPublicApi.resolveGitHubApiCredentialScope(undefined, host);
  const assertCurrent = () => {
    assertAccess();
    credential?.assertCurrent();
    if (
      !credential &&
      gitHubPublicApi.resolveGitHubApiCredentialScope(undefined, host).cacheScope !==
        selected.cacheScope
    ) {
      throw new gitHubPublicApi.ControlUiGitHubError(
        409,
        "GitHub identity changed; reopen the session pull request",
      );
    }
  };
  const identity = { assertSelected: assertCurrent, revalidate: async () => assertCurrent() };
  const publicOnly = host === "github.com" && options.publicOnly === true;
  const publicRepositories = new Map<string, Promise<unknown>>();
  const rejectRedirect = async () => {
    throw new gitHubPublicApi.ControlUiGitHubError(404, "GitHub repository moved");
  };
  return {
    ...selected,
    cacheScope: publicOnly
      ? selected.cacheScope + ":public-repositories-only"
      : selected.cacheScope,
    host,
    publicOnly,
    credential,
    assertCurrent,
    async request(
      this: void,
      url: string,
      maxBytes?: number,
      signal?: AbortSignal,
      beforeRedirect?: (url: URL) => Promise<void>,
    ) {
      assertCurrent();
      const sourceSignals = [signal, options.signal].filter((value): value is AbortSignal =>
        Boolean(value),
      );
      const requestSignal =
        sourceSignals.length > 1 ? AbortSignal.any(sourceSignals) : sourceSignals[0];
      const fetchPage = async (requestUrl: string, token: string | undefined) =>
        (
          await gitHubPublicApi.fetchGitHubJsonPage(requestUrl, fetchRequest, token, {
            beforeRedirect: publicOnly || options.rejectRedirects ? rejectRedirect : beforeRedirect,
            identity,
            signal: requestSignal,
            apiBaseUrl: selected.apiBaseUrl,
            maxBytes,
          })
        ).value;
      const readJson = async (token: string | undefined) => {
        recordSessionPrDiagnostic("github-fetch-started");
        let value: unknown;
        if (publicOnly) {
          const requested = new URL(url);
          const repositoryPath = /^\/repos\/[^/]+\/[^/]+/u.exec(requested.pathname)?.[0];
          if (!repositoryPath || requested.origin !== new URL(selected.apiBaseUrl).origin) {
            throw new gitHubPublicApi.ControlUiGitHubError(404, "GitHub repository is not public");
          }
          const repositoryUrl = requested.origin + repositoryPath;
          const key = JSON.stringify([repositoryUrl, token !== undefined]);
          let repository = publicRepositories.get(key);
          if (!repository) {
            repository = fetchPage(repositoryUrl, token).then((body) => {
              if (!isRecord(body) || body.private !== false || body.visibility !== "public") {
                throw new gitHubPublicApi.ControlUiGitHubError(
                  404,
                  "GitHub repository is not public",
                );
              }
              return body;
            });
            publicRepositories.set(key, repository);
          }
          const facts = await repository;
          value = url === repositoryUrl ? facts : await fetchPage(url, token);
        } else {
          value = await fetchPage(url, token);
        }
        recordSessionPrDiagnostic("github-fetch-returned");
        recordSessionPrDiagnostic("github-json-returned");
        return value;
      };
      const value = optionalAuth
        ? await gitHubPublicApi.withOptionalGitHubAuth(selected.token, readJson)
        : await readJson(selected.token);
      assertCurrent();
      recordSessionPrDiagnostic("github-request-returned");
      return value;
    },
  };
}
