import { createGitHubPublicationReadEnvironment } from "./github-publication-command-env.js";
import { isGitHubPublicationRejection } from "./github-publication-failure.js";
import {
  githubPublicationApiArgs,
  runPublicationCommand,
} from "./github-publication-git-transport.js";

export class GitHubPublicationReadUnavailableError extends Error {
  readonly malformed: boolean;
  constructor(message?: string, options?: ErrorOptions & { malformed?: boolean }) {
    super(message, options);
    this.malformed = options?.malformed === true;
  }
}

export function createGitHubPublicationJsonReader(params: {
  host: string;
  env: NodeJS.ProcessEnv;
  assertCurrent: () => void;
  unavailable: () => Error;
  requireSuccess: boolean;
}) {
  const { host, env, assertCurrent, unavailable, requireSuccess } = params;
  const prepareEnv = createGitHubPublicationReadEnvironment(env);
  const readFailure = (malformed = false) => {
    const cause = unavailable();
    return new GitHubPublicationReadUnavailableError(cause.message, { cause, malformed });
  };
  return async (
    endpoint: string,
    query?: {
      query?: string;
      variables?: Record<string, unknown>;
      jq?: string;
      requireResponse?: boolean;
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
      if (
        requireSuccess ||
        (query?.requireResponse && !isGitHubPublicationRejection(response.stderr.toString("utf8")))
      ) {
        throw readFailure(false);
      }
      return undefined;
    }
    try {
      return JSON.parse(response.stdout.toString("utf8"));
    } catch {
      throw readFailure(true);
    }
  };
}
