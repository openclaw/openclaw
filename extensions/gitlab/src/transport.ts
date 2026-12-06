import type { RepositorySourceGitRunner } from "openclaw/plugin-sdk/repository-sources";

const COMMIT = /^[a-f0-9]{40}$/u;
const REF_ERROR = "Use a branch name, tag or commit for the GitLab base.";

// Anonymous HTTPS only: no credential helpers, no other protocols, no prompts.
const TRANSPORT_CONFIG = [
  "-c",
  "credential.helper=",
  "-c",
  "protocol.allow=never",
  "-c",
  "protocol.https.allow=always",
  "-c",
  "http.followRedirects=false",
];

async function runGitLab(
  git: RepositorySourceGitRunner,
  args: string[],
  label: string,
  input?: string,
) {
  return (
    await git([...TRANSPORT_CONFIG, ...args], {
      errorMessage: `GitLab ${label} failed. Check that the repository is public and try again.`,
      input,
    })
  ).trim();
}

async function hasCommit(commit: string, git: RepositorySourceGitRunner) {
  // Batch lookup reports a missing object on stdout without turning Git failures into misses.
  return (
    (await runGitLab(
      git,
      ["cat-file", "--batch-check=%(objecttype)"],
      "commit lookup",
      `${commit}\n`,
    )) === "commit"
  );
}

async function ensureCommit(
  input: { url: string; commit: string },
  git: RepositorySourceGitRunner,
): Promise<void> {
  if (!COMMIT.test(input.commit)) {
    throw new Error("GitLab checkout requires an exact commit.");
  }
  if (await hasCommit(input.commit, git)) {
    return;
  }
  await runGitLab(
    git,
    ["fetch", "--quiet", "--no-tags", "--", input.url, input.commit],
    "commit fetch",
  );
  if (!(await hasCommit(input.commit, git))) {
    throw new Error("GitLab did not supply the pinned commit.");
  }
}

async function remoteDefaultBranch(url: string, git: RepositorySourceGitRunner): Promise<string> {
  const output = await runGitLab(
    git,
    ["ls-remote", "--symref", "--", url, "HEAD"],
    "default branch lookup",
  );
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/mu.exec(output)?.[1];
  if (!branch) {
    throw new Error("GitLab did not report a default branch for this repository.");
  }
  await git(["check-ref-format", "refs/heads/" + branch], { errorMessage: REF_ERROR });
  return branch;
}

export async function resolveGitLabBase(
  input: { url: string; ref?: string },
  git: RepositorySourceGitRunner,
): Promise<{ commit: string; ref: string }> {
  const requested = input.ref?.trim();
  if (requested && COMMIT.test(requested)) {
    await ensureCommit({ url: input.url, commit: requested }, git);
    return { commit: requested, ref: requested };
  }
  let remoteRef: string;
  if (requested) {
    const namespace = /^(?:refs\/heads\/|refs\/tags\/|origin\/)/u.exec(requested)?.[0];
    const name = namespace ? requested.slice(namespace.length) : requested;
    // Explicit namespaces must not select the other ref with the same short name.
    const branchRef = `refs/heads/${name}`;
    const tagRef = `refs/tags/${name}`;
    const candidates =
      namespace === "refs/tags/" ? [tagRef] : namespace ? [branchRef] : [branchRef, tagRef];
    await git(["check-ref-format", namespace === "refs/tags/" ? tagRef : branchRef], {
      errorMessage: REF_ERROR,
    });
    const listed = await runGitLab(
      git,
      ["ls-remote", "--", input.url, ...candidates],
      "base lookup",
    );
    const found = candidates.find((candidate) =>
      listed.split("\n").some((line) => line.endsWith(`\t${candidate}`)),
    );
    if (!found) {
      throw new Error(
        "GitLab has no branch or tag with that name. Use a branch, tag or full commit.",
      );
    }
    remoteRef = found;
  } else {
    // Observe the current remote default, including a renamed default branch.
    remoteRef = `refs/heads/${await remoteDefaultBranch(input.url, git)}`;
  }
  const branch = remoteRef.startsWith("refs/heads/") ? remoteRef.slice("refs/heads/".length) : "";
  const localRef = branch ? `refs/remotes/origin/${branch}` : remoteRef;
  await runGitLab(
    git,
    ["fetch", "--quiet", "--no-tags", "--", input.url, `+${remoteRef}:${localRef}`],
    "base fetch",
  );
  const commit = await runGitLab(
    git,
    ["rev-parse", "--verify", "--end-of-options", `${localRef}^{commit}`],
    "base lookup",
  );
  return { commit, ref: branch ? `origin/${branch}` : localRef };
}

export async function cloneGitLabProject(
  input: { url: string; target: string },
  git: RepositorySourceGitRunner,
): Promise<void> {
  await runGitLab(
    git,
    ["clone", "--progress", "--no-tags", "--", input.url, input.target],
    "clone",
  );
}
