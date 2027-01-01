import { spawnSync } from "node:child_process";
import {
  chmodSync,
  constants as fsConstants,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { afterAll, afterEach, expect } from "vitest";
import { copyTreeCloseOnExec } from "../helpers/close-on-exec-copy.js";
import { requireNodeTool } from "../helpers/node-toolchain.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { validReview, writeReviewArtifacts } from "./pr-review-artifact-fixture.js";
import {
  copyPrWrapperSources,
  copyPrRoutingWrapperSources,
  linkPrWrapperDependencies,
} from "./pr-wrapper.test-support.js";

export function createPrWrapperFixtures() {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  const templateDirs = useAutoCleanupTempDirTracker(afterAll);
  const fixtureTemplates = new Map<string, ReturnType<typeof initializeWrapperRepo>>();

  function runCommand(
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    cwd = process.cwd(),
  ) {
    return spawnSync(command, args, { cwd, env, encoding: "utf8", stdio: "pipe" });
  }

  function writeExecutable(path: string, contents: string) {
    writeFileSync(path, contents, { mode: 0o755 });
  }

  function readScript(path: string): string {
    return readFileSync(path, "utf8");
  }

  const jsonLines = (path: string) =>
    readScript(path)
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));

  const matchingEntries = (root: string, prefix: string) =>
    readdirSync(root).filter((name) => name.startsWith(prefix));

  const anchorSubstitutionNotice = (repo: string) =>
    `scripts/pr wrapper in this worktree differs from origin/main; running the canonical checkout's wrapper (matches the origin/main trust anchor): ${repo}`;

  function isolatedWrapperEnv(root: string) {
    const home = join(root, "home");
    mkdirSync(home, { recursive: true });
    return {
      GIT_AUTHOR_NAME: "OpenClaw Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "OpenClaw Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: home,
      PATH: `${join(root, "bin")}${delimiter}${process.env.PATH ?? ""}`,
      TMPDIR: root,
      XDG_CONFIG_HOME: join(home, ".config"),
      GH_CONFIG_DIR: join(home, "gh"),
      GH_REPO: "fixture/repo",
    };
  }

  function createWrapperGit(fixtureEnv: ReturnType<typeof isolatedWrapperEnv>) {
    return (cwd: string, args: string[]) => {
      const result = runCommand(
        "git",
        args,
        {
          ...fixtureEnv,
          GIT_CONFIG_PARAMETERS: "'maintenance.auto=false' 'gc.auto=0'",
        },
        cwd,
      );
      expect(result.status, `git ${args.join(" ")}\n${result.stderr}`).toBe(0);
      return result;
    };
  }

  function baseBranchGhStub(baseRef: string) {
    const pull = {
      number: 123,
      html_url: "https://github.com/fixture/repo/pull/123",
      base: {
        ref: baseRef,
        repo: {
          id: 123,
          node_id: "fixture-repo",
          full_name: "fixture/repo",
          html_url: "https://github.com/fixture/repo",
        },
      },
    };
    return `#!/bin/sh
case "$*" in
  "api user --include") printf 'HTTP/2.0 200 OK\\n\\n{"login":"fixture"}\\n' ;;
  "browse") printf 'https://github.com/fixture/repo\\n' ;;
  "api --hostname github.com repos/fixture/repo/pulls/123 -H Cache-Control: max-age=0")
    printf '%s\\n' '${JSON.stringify(pull)}' ;;
  *) echo "Unexpected gh call: $*" >&2; exit 99 ;;
esac
`;
  }

  function unanchoredWrapperFixture(prefix: string) {
    const dir = tempDirs.make(prefix);
    const repo = join(dir, "repo");
    const linked = join(dir, "linked");
    copyPrRoutingWrapperSources(repo);
    const env = isolatedWrapperEnv(dir);
    mkdirSync(join(dir, "bin"));
    for (const [command, code] of [
      ["gh", 99],
      ["pnpm", 0],
      ["rg", 0],
    ] as const) {
      const executable = join(dir, "bin", command);
      writeExecutable(executable, `#!/bin/sh\nexit ${code}\n`);
    }
    const git = (cwd: string, args: string[]) => runCommand("git", args, env, cwd);
    expect(git(repo, ["init", "-b", "main"]).status).toBe(0);
    expect(git(repo, ["add", "."]).status).toBe(0);
    expect(git(repo, ["commit", "-m", "test: canonical wrapper"]).status).toBe(0);
    const run = () => runCommand(join(linked, "scripts/pr"), ["ls"], env, linked);
    return { repo, linked, git, run };
  }

  function initializeWrapperRepo(
    root: string,
    {
      realModules,
      dispatchBody,
      toolingOnly,
    }: {
      realModules: boolean;
      dispatchBody: string;
      toolingOnly: boolean;
    },
  ) {
    const bin = join(root, "bin");
    const canonicalPath = join(root, "canonical");
    const originPath = join(root, "origin.git");
    mkdirSync(bin, { recursive: true });
    for (const command of ["pnpm", "rg"]) {
      const commandPath = join(bin, command);
      writeExecutable(commandPath, "#!/bin/sh\nexit 0\n");
    }
    const ghStub = join(bin, "gh");
    writeExecutable(ghStub, baseBranchGhStub("not-main"));

    const fixtureEnv = isolatedWrapperEnv(root);
    const git = createWrapperGit(fixtureEnv);

    git(root, ["init", "--bare", "-b", "main", originPath]);
    git(root, ["init", "-b", "main", canonicalPath]);
    const canonical = realpathSync(canonicalPath);
    const origin = realpathSync(originPath);
    if (toolingOnly) {
      copyPrRoutingWrapperSources(canonical);
    } else {
      copyPrWrapperSources(canonical);
    }
    if (!realModules) {
      writeFileSync(
        join(canonical, "scripts", "pr-lib", "gates.sh"),
        `${readScript("scripts/pr-lib/gates.sh")}\nci_dispatch() { ${dispatchBody} }\n`,
      );
    }
    chmodSync(join(canonical, "scripts", "pr"), 0o755);

    git(canonical, ["config", "commit.gpgSign", "false"]);
    git(canonical, ["config", "core.hooksPath", "/dev/null"]);
    git(canonical, ["remote", "add", "origin", origin]);
    git(canonical, ["add", "."]);
    git(canonical, ["commit", "-m", "test: canonical wrapper"]);
    git(canonical, ["push", "-u", "origin", "main"]);
    expect(git(canonical, ["rev-parse", "refs/remotes/origin/main"]).stdout.trim()).toBe(
      git(canonical, ["rev-parse", "main"]).stdout.trim(),
    );
    git(canonical, ["checkout", "-b", "feature"]);
    writeFileSync(
      join(canonical, "scripts", "pr-lib", "gates.sh"),
      'ci_dispatch() { echo "local wrapper executed"; }\n',
    );
    git(canonical, ["add", "scripts/pr-lib/gates.sh"]);
    git(canonical, ["commit", "-m", "test: local wrapper"]);
    const localRevision = git(canonical, ["rev-parse", "HEAD"]).stdout.trim();
    git(canonical, ["checkout", "main"]);
    if (toolingOnly) {
      git(canonical, ["repack", "-ad"]);
      git(origin, ["repack", "-ad"]);
    }
    return { canonical, origin, bin, localRevision };
  }

  function makeMismatchedWrapperRepo({
    realModules = false,
    dispatchBody = 'echo "canonical wrapper executed";',
    toolingOnly = false,
  } = {}) {
    const options = { realModules, dispatchBody, toolingOnly };
    const root = tempDirs.make("openclaw-pr-dev-wrapper-");
    const bin = join(root, "bin");
    const canonical = join(root, "canonical");
    const origin = join(root, "origin.git");
    const linkedPath = join(root, "linked");
    const fixtureEnv = isolatedWrapperEnv(root);
    const git = createWrapperGit(fixtureEnv);
    let localRevision: string;
    if (toolingOnly) {
      const key = JSON.stringify(options);
      let template = fixtureTemplates.get(key);
      if (!template) {
        template = initializeWrapperRepo(
          templateDirs.make("openclaw-pr-dev-wrapper-template-"),
          options,
        );
        fixtureTemplates.set(key, template);
      }
      copyTreeCloseOnExec(template.bin, bin);
      copyTreeCloseOnExec(template.canonical, canonical);
      cpSync(template.origin, origin, { recursive: true, mode: fsConstants.COPYFILE_FICLONE });
      git(canonical, ["remote", "set-url", "origin", origin]);
      localRevision = template.localRevision;
    } else {
      localRevision = initializeWrapperRepo(root, options).localRevision;
    }
    git(canonical, ["worktree", "add", linkedPath, "feature"]);

    const linked = realpathSync(linkedPath);
    linkPrWrapperDependencies(canonical);

    return {
      bin,
      canonical,
      env: fixtureEnv,
      git,
      linked,
      localRevision,
      root,
      gitText(args: string[], cwd = canonical) {
        return git(cwd, args).stdout.trim();
      },
      write(path: string, contents: string, cwd = canonical) {
        writeFileSync(join(cwd, path), contents);
      },
      commit(paths: string[], push = false, cwd = canonical) {
        git(cwd, ["add", ...paths]);
        git(cwd, ["commit", "-m", "test: fixture change"]);
        if (push) {
          git(cwd, ["push", "origin", "main"]);
        }
      },
    };
  }

  function runWrapper(
    fixture: ReturnType<typeof makeMismatchedWrapperRepo>,
    args: string[],
    location: "canonical" | "linked" = "linked",
    options: { cwd?: string; env?: NodeJS.ProcessEnv; maxBuffer?: number } = {},
  ) {
    return spawnSync(join(fixture[location], "scripts/pr"), args, {
      cwd: fixture[location],
      encoding: "utf8",
      env: fixture.env,
      ...options,
    });
  }

  function resolveCommand(command: string): string {
    for (const dir of (process.env.PATH ?? "").split(delimiter)) {
      const candidate = join(dir, command);
      if (existsSync(candidate)) {
        return realpathSync(candidate);
      }
    }
    throw new Error(`command not found in test PATH: ${command}`);
  }

  function useOfficialOrigin(fixture: ReturnType<typeof makeMismatchedWrapperRepo>) {
    fixture.git(fixture.canonical, [
      "config",
      "--add",
      "url." + join(fixture.root, "origin.git") + ".insteadOf",
      "https://github.com/openclaw/openclaw.git",
    ]);
    fixture.git(fixture.canonical, [
      "remote",
      "set-url",
      "origin",
      "https://github.com/openclaw/openclaw.git",
    ]);
  }

  function seedReadyReview(fixture: ReturnType<typeof makeMismatchedWrapperRepo>) {
    const reviewRoot = join(fixture.canonical, ".worktrees", "pr-123");
    fixture.git(fixture.canonical, [
      "worktree",
      "add",
      "--detach",
      reviewRoot,
      fixture.localRevision,
    ]);
    const review = validReview(fixture.localRevision);
    review.pr.number = 123;
    review.recommendation = "READY FOR /prepare-pr";
    review.issueValidation.status = "valid";
    writeReviewArtifacts(reviewRoot, review, { prNumber: 123, headSha: fixture.localRevision });
  }

  function parkCanonicalOffAnchor(fixture: ReturnType<typeof makeMismatchedWrapperRepo>) {
    fixture.git(fixture.canonical, ["checkout", "-b", "parked"]);
    fixture.write(
      "scripts/pr-lib/gates.sh",
      'ci_dispatch() { echo "parked canonical executed"; }\n',
    );
    fixture.commit(["scripts/pr-lib/gates.sh"]);
  }

  function materializeAnchor(
    fixture: ReturnType<typeof makeMismatchedWrapperRepo>,
    env: NodeJS.ProcessEnv = fixture.env,
  ) {
    const node = join(fixture.bin, "node");
    writeExecutable(
      node,
      '#!/bin/sh\ncase "$1" in\n  */process-group-runner.mjs) kill -KILL "$$" ;;\nesac\nexec "$PR_TEST_REAL_NODE" "$@"\n',
    );
    let materialized;
    try {
      materialized = runWrapper(fixture, ["ci-dispatch", "123"], "linked", {
        env: { ...env, PR_TEST_REAL_NODE: requireNodeTool("node") },
      });
    } finally {
      rmSync(node);
    }
    expect(materialized.signal, materialized.stderr).toBe("SIGKILL");
    expect(materialized.stderr).toContain("running wrapper code materialized from");
    const anchors = matchingEntries(fixture.root, "openclaw-pr-anchor-v3.");
    expect(anchors).toHaveLength(1);
    const anchor = join(fixture.root, anchors[0]!);
    expect(statSync(anchor).mode & 0o777).toBe(0o700);
    return { anchor, result: materialized };
  }

  function collectFinishedDependencies(fixture: ReturnType<typeof makeMismatchedWrapperRepo>) {
    const collected = runCommand(
      requireNodeTool("node"),
      [join(process.cwd(), "scripts/pr-lib/cache-lifetime.mjs"), "collect"],
      fixture.env,
      fixture.canonical,
    );
    expect(collected.status, collected.stderr).toBe(0);
    expect(collected.stderr).not.toContain("Warning:");
  }

  return {
    tempDirs,
    runCommand,
    writeExecutable,
    readScript,
    jsonLines,
    matchingEntries,
    anchorSubstitutionNotice,
    isolatedWrapperEnv,
    baseBranchGhStub,
    unanchoredWrapperFixture,
    makeMismatchedWrapperRepo,
    runWrapper,
    resolveCommand,
    useOfficialOrigin,
    seedReadyReview,
    parkCanonicalOffAnchor,
    materializeAnchor,
    collectFinishedDependencies,
  };
}
