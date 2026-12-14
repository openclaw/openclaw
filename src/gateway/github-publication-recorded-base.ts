import { parseGitHubPublicationBaseBranch } from "./github-publication-base.js";
import { runPublicationCommand } from "./github-publication-git-transport.js";

export type GitHubBranchPresence = (branch: string) => Promise<boolean | undefined>;

export async function resolveRecordedPublicationBaseBranch(params: {
  cwd: string;
  baseRef: string;
  defaultBranch: string;
  remoteBranchExists: GitHubBranchPresence;
}): Promise<string> {
  const { cwd, baseRef, defaultBranch } = params;
  const asRecorded = () => parseGitHubPublicationBaseBranch(baseRef, defaultBranch);
  const name = baseRef.trim();
  if (!/^[0-9a-f]{4,63}$/iu.test(name) || name.length === 40) {
    return asRecorded();
  }
  const branch = await runPublicationCommand(
    ["git", "show-ref", "--verify", "--quiet", `refs/heads/${name}`],
    { cwd },
  );
  if (branch.code === 0) {
    return asRecorded();
  }
  const commit = await runPublicationCommand(
    ["git", "rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`],
    { cwd },
  );
  const id = commit.code === 0 ? commit.stdout.toString("utf8").trim().toLowerCase() : "";
  if (!id.startsWith(name.toLowerCase())) {
    return asRecorded();
  }
  return (await params.remoteBranchExists(name)) === false ? defaultBranch : asRecorded();
}

export function gitHubBranchPresence(params: {
  repository: string;
  host: string;
  env: NodeJS.ProcessEnv;
}): GitHubBranchPresence {
  return async (branch) => {
    const result = await runPublicationCommand(
      [
        "gh",
        "api",
        "--hostname",
        params.host,
        `repos/${params.repository}/git/ref/heads/${branch}`,
        "--jq",
        ".ref",
      ],
      { env: params.env },
    );
    if (result.code === 0) {
      return result.stdout.toString("utf8").trim() === `refs/heads/${branch}` ? true : undefined;
    }
    return /\(HTTP 404\)/u.test(result.stderr.toString("utf8")) ? false : undefined;
  };
}
