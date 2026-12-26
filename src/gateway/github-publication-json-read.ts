import { createGitHubPublicationReadEnvironment } from "./github-publication-command-env.js";
import { isGitHubPublicationRejection } from "./github-publication-failure.js";
import {
  githubPublicationApiArgs,
  runPublicationCommand,
} from "./github-publication-git-transport.js";

export class GitHubPublicationReadUnavailableError extends Error {}

export function createGitHubPublicationJsonReader(params: {
  host: string;
  env: NodeJS.ProcessEnv;
  assertCurrent: () => void;
  unavailable: () => Error;
  requireSuccess: boolean;
}) {
  const { host, env, assertCurrent, unavailable, requireSuccess } = params;
  const prepareEnv = createGitHubPublicationReadEnvironment(env);
  const readFailure = () => {
    const cause = unavailable();
    return new GitHubPublicationReadUnavailableError(cause.message, { cause });
  };
  return async (
    endpoint: string,
    query?: {
      query?: string;
      variables?: Record<string, unknown>;
      jq?: string;
      requireResponse?: boolean;
      noteUnavailable?: () => void;
    },
  ): Promise<unknown> => {
    assertCurrent();
    const response = await runPublicationCommand(
      [
        ...githubPublicationApiArgs(endpoint, query?.query ? "POST" : "GET", host),
        ...(query?.jq ? ["--jq", query.jq] : []),
      ],
      {
        prepareEnv,
        ...(query?.query
          ? { input: JSON.stringify({ query: query.query, variables: query.variables }) }
          : {}),
        beforeRun: assertCurrent,
      },
    ).catch(() => {
      assertCurrent();
      throw readFailure();
    });
    assertCurrent();
    if (response.code !== 0 || response.error) {
      const stderr = response.stderr.toString("utf8");
      // A rejection answered the question; every other failure means the lookup never happened.
      const rejected = isGitHubPublicationRejection(stderr);
      if (requireSuccess || (query?.requireResponse && !rejected)) {
        throw readFailure();
      }
      if (!rejected) {
        query?.noteUnavailable?.();
      }
      return undefined;
    }
    try {
      return JSON.parse(response.stdout.toString("utf8"));
    } catch {
      throw readFailure();
    }
  };
}
