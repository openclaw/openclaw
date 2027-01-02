import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  constants as fsConstants,
  cpSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect } from "vitest";
import type { RollupPayload } from "../../scripts/lib/watch-pr-ci-rollup.mjs";
import { copyTreeCloseOnExec } from "../helpers/close-on-exec-copy.js";
import { cleanupTempDirs, useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createPrivateHandoffStoreFixture } from "./pr-private-handoff.test-support.js";
import { validReview } from "./pr-review-artifact-fixture.js";
import { copyPrWrapperSources, linkPrWrapperDependencies } from "./pr-wrapper.test-support.js";

type FixtureEvent = {
  kind: string;
  sha?: string;
  shared?: string;
  cwd?: string;
  args?: string[];
  localObject?: boolean;
};

const templateDirs = useAutoCleanupTempDirTracker(afterAll);
const fixtureTemplates = new Map<boolean, ReturnType<typeof createMainRefreshTemplate>>();

function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

function writeFiles(directory: string, files: Record<string, string>) {
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(join(directory, name), contents);
  }
}

function createFixtureGit(root: string) {
  const home = join(root, "home");
  mkdirSync(home);
  const handoff = createPrivateHandoffStoreFixture(home);
  const env: NodeJS.ProcessEnv = {
    ...handoff.env,
    HOME: home,
    TMPDIR: root,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_PARAMETERS: "'maintenance.auto=false' 'gc.auto=0'",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
    XDG_CONFIG_HOME: join(home, ".config"),
  };
  const configuredGit = spawnSync("which", ["git"], { env, encoding: "utf8" }).stdout.trim();
  const backendDirectory = join(root, "git-backend");
  mkdirSync(backendDirectory);
  const realGit = join(backendDirectory, "native-git");
  writeFileSync(
    realGit,
    `#!/bin/sh\nexport PATH=${shellQuote(handoff.env.PATH)}\nexec ${shellQuote(configuredGit)} "$@"\n`,
    { flag: "wx", mode: 0o700 },
  );
  function git(cwd: string, ...args: string[]) {
    const result = spawnSync(realGit, args, { cwd, env, encoding: "utf8" });
    if (result.status !== 0) {
      throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    }
    return result.stdout.trim();
  }
  function configureRepository(cwd: string, perWorktreeConfig: boolean) {
    git(cwd, "config", "user.name", "OpenClaw Test");
    git(cwd, "config", "user.email", "test@example.invalid");
    git(cwd, "config", "core.hooksPath", "/dev/null");
    if (perWorktreeConfig) {
      git(cwd, "config", "extensions.worktreeConfig", "true");
    }
  }
  return { env, realGit, git, handoff, configureRepository };
}

function createMainRefreshTemplate(directory: string, perWorktreeConfig: boolean) {
  const root = realpathSync(directory);
  const canonical = join(root, "canonical");
  const origin = join(root, "origin.git");
  const { git, configureRepository } = createFixtureGit(root);
  git(root, "init", "--bare", "-b", "main", origin);
  git(root, "init", "-b", "main", canonical);
  configureRepository(canonical, perWorktreeConfig);
  copyPrWrapperSources(canonical);
  const provisionSource = process.env.OPENCLAW_PR_BOOTSTRAP_PROVISION_SOURCE;
  if (process.env.OPENCLAW_PR_BOOTSTRAP_MEASURE && provisionSource) {
    cpSync(provisionSource, join(canonical, "scripts/pr-lib"), { recursive: true });
  }
  cpSync(join(process.cwd(), ".github", "workflows"), join(canonical, ".github", "workflows"), {
    recursive: true,
  });
  writeFileSync(join(canonical, "package.json"), '{"type":"module"}\n');
  cpSync(join(process.cwd(), "tsconfig.json"), join(canonical, "tsconfig.json"));
  writeFileSync(join(canonical, ".gitignore"), ".worktrees/\n.local/\nnode_modules\n");
  mkdirSync(join(canonical, "src"), { recursive: true });
  writeFiles(join(canonical, "src"), {
    "subject.ts": "export const subject = 'base';\n",
    "subject.test.ts": "// Synthetic package-command target.\n",
  });
  git(canonical, "add", ".");
  git(canonical, "commit", "-qm", "test: trusted native wrapper");
  const main = git(canonical, "rev-parse", "HEAD");
  git(canonical, "remote", "add", "origin", "../origin.git");
  git(canonical, "push", "origin", "main");
  git(canonical, "checkout", "-qb", "topic");
  writeFileSync(join(canonical, "src", "subject.ts"), "export const subject = 'reviewed';\n");
  git(canonical, "commit", "-qam", "test: reviewed change");
  const head = git(canonical, "rev-parse", "HEAD");
  git(canonical, "commit", "--allow-empty", "-qm", "test: different commit with identical tree");
  const sameTreeHead = git(canonical, "rev-parse", "HEAD");
  git(canonical, "update-ref", "refs/heads/topic", head);
  git(canonical, "push", "origin", "topic", `${head}:refs/pull/42/head`);
  git(canonical, "checkout", "-q", "main");
  writeFileSync(join(canonical, "src", "subject.ts"), "export const subject = 'main moved';\n");
  git(canonical, "commit", "-qam", "test: main movement");
  const movedMain = git(canonical, "rev-parse", "HEAD");
  git(canonical, "commit", "--allow-empty", "-qm", "test: publication checkpoint movement");
  const gateMain = git(canonical, "rev-parse", "HEAD");
  git(canonical, "push", "origin", `${gateMain}:refs/heads/gate-movement`);
  git(canonical, "push", "origin", `${movedMain}:refs/heads/movement`);
  git(canonical, "checkout", "--detach", main);
  git(canonical, "repack", "-ad", "--keep-unreachable");
  return { canonical, origin, main, head, sameTreeHead, movedMain, gateMain };
}

export function createMainRefreshFixture(
  directory: string,
  options: {
    perWorktreeConfig?: boolean;
    partialCloneFilter?: string;
    precreateWorktree?: boolean;
  } = {},
) {
  const perWorktreeConfig = options.perWorktreeConfig !== false;
  let template = fixtureTemplates.get(perWorktreeConfig);
  if (!template) {
    template = createMainRefreshTemplate(
      templateDirs.make("openclaw-pr-main-refresh-template-"),
      perWorktreeConfig,
    );
    fixtureTemplates.set(perWorktreeConfig, template);
  }
  const root = realpathSync(directory);
  const canonical = join(root, "canonical");
  const origin = join(root, "origin.git");
  const worktree = join(canonical, ".worktrees", "pr-42");
  const bin = join(root, "bin");
  mkdirSync(bin);
  const { env, realGit, git, handoff, configureRepository } = createFixtureGit(root);
  const privateNodeOptions = env.NODE_OPTIONS;
  const { main, head, sameTreeHead, movedMain, gateMain } = template;
  const copyOptions = { recursive: true, mode: fsConstants.COPYFILE_FICLONE };
  cpSync(template.origin, origin, copyOptions);
  if (options.partialCloneFilter) {
    git(origin, "config", "uploadpack.allowFilter", "true");
    git(
      root,
      "clone",
      `--filter=${options.partialCloneFilter}`,
      pathToFileURL(origin).href,
      canonical,
    );
    configureRepository(canonical, perWorktreeConfig);
  } else {
    copyTreeCloseOnExec(template.canonical, canonical);
  }
  const repository = {
    id: "fixture-repo",
    nameWithOwner: "fixture/repo",
    url: "https://github.com/fixture/repo",
  };
  git(canonical, "remote", "set-url", "origin", origin);
  git(canonical, "config", `url.${origin}.insteadOf`, repository.url);
  git(canonical, "config", "--add", `url.${origin}.insteadOf`, `${repository.url}.git`);
  linkPrWrapperDependencies(canonical);
  const local = join(worktree, ".local");
  const metadata = {
    id: "fixture-pr",
    number: 42,
    title: "Synthetic reviewed change",
    url: "https://github.com/fixture/repo/pull/42",
    state: "OPEN",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    mergeCommit: null,
    autoMergeRequest: null,
    isInMergeQueue: false,
    isMergeQueueEnabled: false,
    isDraft: false,
    isCrossRepository: false,
    author: { login: "fixture" },
    baseRefName: "main",
    baseRefOid: main,
    baseRepository: { ...repository, databaseId: 123 },
    headRefName: "topic",
    headRefOid: head,
    headRepository: { ...repository, name: "repo" },
    headRepositoryOwner: { login: "fixture", is_bot: false },
    changedFiles: 1,
    additions: 1,
    deletions: 1,
    files: [{ path: "src/subject.ts", additions: 1, deletions: 1, changeType: "MODIFIED" }],
  };
  mkdirSync(join(canonical, ".worktrees"), { recursive: true });
  if (options.precreateWorktree !== false) {
    git(canonical, "worktree", "add", "--detach", worktree, head);
    mkdirSync(local);
    writeFiles(local, {
      "pr-meta.json": JSON.stringify(metadata),
      "pr-meta.env": `PR_NUMBER=42\nPR_URL=https://example.invalid/pr/42\nPR_AUTHOR=fixture\nPR_BASE=main\nPR_HEAD=topic\nPR_HEAD_SHA=${head}\nPR_HEAD_REPO_URL=${metadata.headRepository.url}\n`,
      "review-mode.env": "REVIEW_MODE=pr\n",
      "review.md": [
        `Review artifact for PR #42 at ${head}`,
        ..."ABCDEFGHIJ".split("").map((letter) => `${letter}) Synthetic evidence.`),
      ].join("\n"),
    });
    const review = {
      ...validReview(head),
      recommendation: "READY FOR /prepare-pr",
      tests: { ran: ["synthetic local proof"], gaps: [], result: "pass" },
    };
    Object.assign(review.behavioralSweep, {
      status: "pass",
      summary: "Synthetic tooling fixture.",
      branches: [
        { path: "src/subject.ts", decision: "synthetic change", outcome: "reviewed fixture value" },
      ],
    });
    Object.assign(review.issueValidation, { status: "valid", summary: "Synthetic fixture." });
    writeFileSync(join(local, "review.json"), JSON.stringify(review));
  }
  const controlFile = join(root, "control.json");
  const eventsFile = join(root, "events.jsonl");
  const control = {
    metadata,
    rollup: null as RollupPayload | null,
    authorPermission: "write",
    failFetch: false,
    failPrFetch: false,
    unsupportedNoLazy: false,
    prIdentityDriftAfterAcquisition: "" as "" | "oid" | "branch" | "repository",
    prHeadDriftsAfterCheckout: false,
    moveReviewWorktreeOnMetadata: false,
    wrongPrAcquisition: false,
    failDetach: false,
    failFetchAt: 0,
    pauseFetchAt: 0,
    failAuth: false,
    writerRateLimited: false,
    moveAfterFirstFetch: false,
    moveAtGate: false,
    moveAtChecks: false,
    moveAtCi: false,
    moveSharedAfterFetch: false,
    remoteOnlyBase: "",
    hostedCi: "scheduled" as
      | "scheduled"
      | "release"
      | "missing"
      | "stale"
      | "failed"
      | "wrong-head"
      | "unmarked"
      | "wrong-workflow"
      | "scheduled-failure"
      | "api-error",
    requiredChecks: "pass" as "pass" | "fail" | "pending" | "api-error" | "missing-gate",
    requiredCheckRows: undefined as
      | Array<{ name: string; bucket: string; state: string }>
      | undefined,
  };
  writeFileSync(controlFile, JSON.stringify(control));
  writeFileSync(eventsFile, "");
  const prelude = `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';

const controlFile = ${JSON.stringify(controlFile)};
const eventsFile = ${JSON.stringify(eventsFile)};
const control = JSON.parse(readFileSync(controlFile, 'utf8'));
const args = process.argv.slice(2);
const git = ${JSON.stringify(realGit)};
const origin = ${JSON.stringify(origin)};
const canonical = ${JSON.stringify(canonical)};
const movedMain = ${JSON.stringify(movedMain)};

function event(value) {
  appendFileSync(eventsFile, JSON.stringify(value) + '\\n');
}

function runGit(args, input) {
  const result = spawnSync(git, args, { encoding: 'utf8', input });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}
`;
  const instrumentedGit = join(bin, "git-instrumented.mjs");
  writeFileSync(
    instrumentedGit,
    prelude +
      `
event({ kind: 'git-runtime', args });
if (control.unsupportedNoLazy && args[0] === '--no-lazy-fetch') process.exit(129);
const prFetch = args.includes('fetch') && args.some(arg =>
  arg.startsWith('pull/42/head') ||
  arg.replace(/^\\+/, '').split(':')[0] === control.metadata.headRefOid
);
const reusedPrHead = args[0] === 'branch' && args[1] === '--force' &&
  args[2] === '--no-track' && args.at(-1) === control.metadata.headRefOid;
if ((control.failPrFetch && prFetch) ||
    (control.failDetach && args[0] === 'checkout' && args[1] === '--detach')) {
  console.error('fatal: injected prepare handoff failure');
  process.exit(73);
}
const mainFetch = args.includes('fetch') && args.some(arg =>
  arg === 'main' || arg.startsWith('+refs/heads/main:') || arg === 'refs/heads/main'
);
if (mainFetch) {
  event({ kind: 'main-fetch', cwd: process.cwd(), args });
  const count = readFileSync(eventsFile, 'utf8').trim().split('\\n')
    .filter(line => JSON.parse(line).kind === 'main-fetch').length;
  if (control.failFetch || control.failFetchAt === count) {
    console.error('fatal: injected main fetch failure');
    process.exit(128);
  }
  if (control.pauseFetchAt === count) {
    args.splice(args.indexOf('fetch') + 1, 0,
      ${JSON.stringify(`--upload-pack=${join(root, "hold-upload-pack")}`)});
  }
}
if (args.some(arg => ['merge-base', 'diff', 'checkout', 'update-ref'].includes(arg))) {
  event({ kind: 'git-decision', args });
}
if (args.includes('push')) {
  const cleanup = ['push', '--force-with-lease=refs/heads/topic:' + control.metadata.headRefOid,
    'https://github.com/fixture/repo.git', ':refs/heads/topic'];
  if (JSON.stringify(args) !== JSON.stringify(cleanup)) {
    event({ kind: 'unexpected-push', args });
    process.exit(98);
  }
  event({ kind: 'leased-cleanup', args });
}
const result = spawnSync(git, args, { stdio: 'inherit' });
if ((prFetch || reusedPrHead) && result.status === 0) {
  const prefix = prFetch ? args.slice(0, args.indexOf('fetch')) : [];
  const destination = prFetch ? args.at(-1).split(':')[1] : 'refs/heads/' + args.at(-2);
  if (control.wrongPrAcquisition && destination) {
    runGit([...prefix, 'update-ref', destination.startsWith('refs/') ? destination : 'refs/heads/' + destination,
      ${JSON.stringify(sameTreeHead)}]);
  }
  if (control.prIdentityDriftAfterAcquisition === 'oid') {
    control.metadata.headRefOid = ${JSON.stringify(sameTreeHead)};
  } else if (control.prIdentityDriftAfterAcquisition === 'branch') {
    control.metadata.headRefName = 'renamed';
  } else if (control.prIdentityDriftAfterAcquisition === 'repository') {
    control.metadata.headRepository.nameWithOwner = 'fixture/replacement';
  }
  if (control.prIdentityDriftAfterAcquisition) writeFileSync(controlFile, JSON.stringify(control));
}
if (control.prHeadDriftsAfterCheckout && result.status === 0 &&
    args[0] === 'checkout' && args[1] === '--detach' && args.at(-1) === control.metadata.headRefOid) {
  control.metadata.headRefOid = ${JSON.stringify(sameTreeHead)};
  writeFileSync(controlFile, JSON.stringify(control));
}
if (mainFetch && result.status === 0) {
  const prefix = args.slice(0, args.indexOf('fetch'));
  const destination = args.at(-1).split(':')[1] || 'FETCH_HEAD';
  const fetched = runGit([...prefix, 'rev-parse', destination]);
  if (control.moveSharedAfterFetch) {
    runGit(['-C', canonical, 'update-ref', 'refs/remotes/origin/main', movedMain]);
  }
  if (control.moveAfterFirstFetch) {
    runGit(['-C', origin, 'update-ref', 'refs/heads/main', movedMain]);
    control.moveAfterFirstFetch = false;
    writeFileSync(controlFile, JSON.stringify(control));
  }
  event({
    kind: 'fetched',
    sha: fetched,
    shared: spawnSync(git, ['-C', canonical, 'rev-parse', '--verify', 'refs/remotes/origin/main'],
      { encoding: 'utf8' }).stdout.trim(),
  });
}
process.exit(result.status ?? 1);
`,
  );
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
instrument=false
decision=false
case "$*" in 'branch --force --no-track '*) instrument=true ;; esac
for arg in "$@"; do
  case "$arg" in
    fetch|checkout|push|--no-lazy-fetch) instrument=true ;;
    merge-base|diff|update-ref|cat-file) decision=true ;;
  esac
done
if [ "$instrument" = true ]; then
  exec ${shellQuote(process.execPath)} ${shellQuote(instrumentedGit)} "$@"
fi
if [ "$decision" = true ]; then
  jq -cn --args '{kind:"git-decision",args:$ARGS.positional}' -- "$@" >> ${shellQuote(eventsFile)} || exit
fi
exec ${shellQuote(realGit)} "$@"
`,
  );
  writeFileSync(
    join(bin, "gh"),
    prelude +
      `
event({ kind: 'gh', args, cwd: process.cwd() });
function commitAuthor(oid, linked = false) {
  const [name, email] = runGit(['-C', origin, 'show', '-s', '--format=%an%n%ae', oid + '^{commit}']).split('\\n');
  return { commit: { author: { name, email } }, author: linked ? { ...control.metadata.author, type: 'User' } : null };
}
function pick(source, keys) {
  return Object.fromEntries(keys.map(key => [key, source[key]]));
}

const inputPath = args.find(arg => arg.startsWith('--input='))?.slice('--input='.length)
  ?? (args.includes('--input') ? args[args.indexOf('--input') + 1] : undefined);
let inputPayload;
if (args[0] === 'api' && inputPath !== undefined) {
  if (inputPath === '-' || !isAbsolute(inputPath)) throw new Error('API payload must use an absolute file, not stdin');
  if (!statSync(inputPath).isFile()) throw new Error('API payload file is unavailable');
  if (readFileSync(0).length) throw new Error('API payload leaked to child stdin');
  inputPayload = readFileSync(inputPath, 'utf8');
}
if (args[0] === 'browse') {
  console.log('https://github.com/fixture/repo');
  process.exit(0);
}
const repositoryLocatorRequest = JSON.stringify(args) === JSON.stringify(['api', '--hostname', 'github.com', 'repos/fixture/repo']);
if (repositoryLocatorRequest) {
  // Locator metadata cannot satisfy the separate fresh repository-ID binding.
  console.log(JSON.stringify({ full_name: 'fixture/repo', html_url: 'https://github.com/fixture/repo' }));
  process.exit(0);
}
const repositoryAuthorityArgs = ['api', '--hostname', 'github.com', 'repos/fixture/repo', '-H', 'Cache-Control: max-age=0'];
const repositoryAuthorityRequests = [repositoryAuthorityArgs,
  [...repositoryAuthorityArgs, '-H', 'X-GitHub-Api-Version: 2026-03-10']];
if (args[0] === 'api' && args.includes('repos/fixture/repo') &&
    !repositoryAuthorityRequests.some(expected => JSON.stringify(args.filter(arg => arg !== '--include')) === JSON.stringify(expected))) {
  throw new Error('Unexpected authoritative repository request');
}
let value;
if (args[0] === 'auth') process.exit(1);
if (args[0] === 'pr' && args[1] === 'view') {
  value = control.metadata;
} else if (args[0] === 'pr' && args[1] === 'merge' && args.includes('--auto')) {
  if (args[2] !== '42' || !args.includes('--squash') ||
      args[args.indexOf('--match-head-commit') + 1] !== control.metadata.headRefOid) {
    throw new Error('Unpinned synthetic auto-merge');
  }
  control.metadata.autoMergeRequest = { mergeMethod: 'SQUASH' };
  writeFileSync(controlFile, JSON.stringify(control));
  value = {};
} else if (args[0] === 'api' && args.includes('graphql') && inputPayload !== undefined) {
  const payload = JSON.parse(inputPayload);
  const input = payload.variables.input;
  if (input.expectedHeadOid !== control.metadata.headRefOid || input.pullRequestId !== control.metadata.id ||
      input.mergeMethod !== 'SQUASH' || Object.hasOwn(input, 'commitHeadline')) {
    throw new Error('Unpinned synthetic merge');
  }
  const parent = runGit(['-C', origin, 'rev-parse', 'refs/heads/main']);
  const tree = runGit(['-C', origin, 'merge-tree', '--write-tree', parent, control.metadata.headRefOid]);
  const body = input.commitBody;
  const landed = runGit(['-C', origin, '-c', 'user.name=Fixture', '-c',
    'user.email=fixture@example.invalid', 'commit-tree', tree, '-p', parent], 'Fixture squash\\n\\n' + body);
  runGit(['-C', origin, 'update-ref', 'refs/heads/main', landed, parent]);
  control.metadata.state = 'MERGED';
  control.metadata.mergeCommit = { oid: landed };
  writeFileSync(controlFile, JSON.stringify(control));
  value = {};
} else if (args[0] === 'pr' && args[1] === 'checks') {
  if (control.moveAtChecks) {
    runGit(['-C', origin, 'update-ref', 'refs/heads/main', movedMain]);
  }
  event({ kind: 'required-checks' });
  if (control.requiredChecks === 'api-error') {
    console.error('GitHub API unavailable');
    process.exit(1);
  }
  value = [{ name: 'openclaw/ci-gate', bucket: 'pass', state: 'SUCCESS' }];
  if (control.requiredChecks === 'missing-gate') value = [];
  if (control.requiredChecks === 'pending') {
    value[0] = { name: 'openclaw/ci-gate', bucket: 'pending', state: 'IN_PROGRESS' };
    process.exitCode = 8;
  }
  if (control.requiredChecks === 'fail') value.push({
    name: 'independent required check', bucket: control.requiredChecks,
    state: 'FAILURE',
  });
  if (control.requiredCheckRows) value = control.requiredCheckRows;
} else if (args[0] === 'repo' && args[1] === 'view') {
  value = { id: 'fixture-repo', nameWithOwner: 'fixture/repo', url: 'https://github.com/fixture/repo' };
} else if (args[0] === 'run' && args[1] === 'view') {
  if (control.moveAtCi) {
    runGit(['-C', origin, 'update-ref', 'refs/heads/main', movedMain]);
  }
  event({ kind: 'ci-completed' });
  value = control.hostedCi === 'scheduled'
    ? { status: 'completed', conclusion: 'success' }
    : { status: 'in_progress', conclusion: null };
} else if (args[0] === 'run' && args[1] === 'list') {
  value = [];
} else if (args[0] === 'api') {
  const endpoint = args.find((arg, index) => index > 0 &&
    (arg === 'graphql' || arg === 'user' || arg === 'rate_limit' || arg === 'users/fixture' || arg.startsWith('repos/')));
  if (endpoint === 'rate_limit') {
    value = { resources: {
      graphql: { remaining: 0, limit: 5000, reset: 1893456000 },
      core: { remaining: 4999, limit: 5000, reset: 1893459600 },
    } };
  } else if (endpoint === 'user') {
    if (control.failAuth) process.exit(1);
    if (!args.includes('--include')) throw new Error('Writer identity requires response headers');
    if (control.writerRateLimited) {
      process.stdout.write('HTTP/2.0 403 Forbidden\\nX-RateLimit-Resource: core\\r\\nX-RateLimit-Remaining: 0\\r\\n\\r\\n');
      console.log(JSON.stringify({ message: 'API rate limit exceeded for synthetic writer' }));
      process.exit(1);
    }
    value = { login: 'fixture' };
  } else if (endpoint === 'graphql') {
    if (control.failAuth) process.exit(1);
    if (args.some(arg => arg.includes('viewer{login}'))) {
      if (control.writerRateLimited) {
        process.stdout.write('HTTP/2.0 403 Forbidden\\nX-RateLimit-Resource: graphql\\nX-RateLimit-Remaining: 0\\n\\n');
        console.log(JSON.stringify({ errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded for synthetic writer' }] }));
        process.exit(1);
      }
      value = { data: { viewer: { login: 'fixture' } } };
    } else if (args.some(arg => arg.includes('addComment('))) {
      value = { data: { addComment: { commentEdge: { node: { url: 'https://example.invalid/pr/42#completion' } } } } };
    } else if (args.some(arg => arg.includes('viewerMergeBodyText'))) {
      value = { data: { repository: { pullRequest: {
        headRefOid: control.metadata.headRefOid,
        author: { ...control.metadata.author, __typename: 'User' },
        isMergeQueueEnabled: control.metadata.isMergeQueueEnabled,
        viewerMergeHeadlineText: 'Fixture merge headline',
        viewerMergeBodyText: 'Reviewed fixture body',
      } } } };
    } else if (args.some(arg => arg.includes('ref(qualifiedName:'))) {
      value = { data: { repository: {
        id: 'fixture-repo', databaseId: 123, nameWithOwner: 'fixture/repo', url: 'https://github.com/fixture/repo',
        ref: { target: { oid: runGit(['-C', origin, 'rev-parse', 'refs/heads/main']) } },
        pullRequest: control.metadata,
      } } };
    } else if (args.some(arg => arg.includes('statusCheckRollup'))) {
      event({ kind: 'rollup-read' });
      value = { data: { repository: { pullRequest: {
        state: control.metadata.state,
        mergeable: control.metadata.mergeable,
        headRefOid: control.metadata.headRefOid,
        statusCheckRollup: control.rollup,
      } } } };
    } else {
      throw new Error('Unexpected GraphQL request');
    }
  } else if (endpoint === 'repos/fixture/repo') {
    value = {
      id: 123, node_id: 'fixture-repo', full_name: 'fixture/repo',
      html_url: 'https://github.com/fixture/repo',
      permissions: { admin: true },
    };
  } else if (endpoint === 'repos/fixture/repo/rules/branches/main?per_page=100') {
    // Signature rules retain the supported GraphQL fallback for these lifecycle cases.
    value = [[{ type: 'required_signatures' }]];
  } else if (endpoint === 'repos/fixture/repo/git/ref/heads/main') {
    value = { ref: 'refs/heads/main', object: { type: 'commit',
      sha: runGit(['-C', origin, 'rev-parse', 'refs/heads/main']) } };
  } else if (endpoint === 'repos/fixture/repo/commits/${head}') {
    value = commitAuthor(${JSON.stringify(head)}, true);
  } else if (endpoint.startsWith('repos/fixture/repo/commits?')) {
    const query = new URL(endpoint, 'https://github.com').searchParams;
    const commits = runGit(['-C', origin, 'rev-list', '--max-count=' + query.get('per_page'), query.get('sha')]).split('\\n');
    value = commits.map(oid => ({ sha: oid, ...commitAuthor(oid, oid === ${JSON.stringify(head)}) }));
  } else if (endpoint === 'users/fixture') {
    value = { id: 123 };
  } else if (endpoint?.includes('/commits/') && endpoint.includes('/check-runs?')) {
    value = [{ check_runs: [] }];
  } else if (endpoint?.includes('/commits/') && endpoint.includes('/status?')) {
    value = [{ statuses: [] }];
  } else if (new RegExp('^repos/fixture/repo/commits/[0-9a-f]{40}$').test(endpoint)) {
    value = commitAuthor(endpoint.split('/').at(-1));
  } else if (endpoint === 'repos/fixture/repo/collaborators/fixture/permission') {
    if (control.authorPermission === 'error') process.exit(1);
    value = { permission: control.authorPermission };
  } else if (endpoint.startsWith('repos/fixture/repo/commits/')) {
    // Valid commit OIDs already matched the exact endpoint above.
    throw new Error('Invalid synthetic commit identity');
  } else if (endpoint.startsWith('repos/fixture/repo/issues/42/comments')) {
    if (args.includes('POST')) {
      value = { html_url: 'https://example.invalid/pr/42#completion' };
    } else {
      value = [[]];
    }
  } else if (endpoint === 'repos/fixture/repo/pulls/' + control.metadata.number + '/files?per_page=100') {
    value = [control.metadata.files.map(file => ({
      filename: file.path, additions: file.additions, deletions: file.deletions,
      status: file.changeType === 'DELETED' ? 'removed' : file.changeType.toLowerCase(),
    }))];
  } else if (endpoint === 'repos/fixture/repo/pulls/' + control.metadata.number) {
    if (control.moveReviewWorktreeOnMetadata) {
      runGit(['-C', canonical, 'worktree', 'move', ${JSON.stringify(worktree)}, ${JSON.stringify(join(root, "moved-review"))}]);
      control.moveReviewWorktreeOnMetadata = false;
      writeFileSync(controlFile, JSON.stringify(control));
    }
    const baseSha = control.remoteOnlyBase || control.metadata.baseRefOid;
    value = {
      ...pick(control.metadata, ['number', 'title', 'body', 'labels', 'assignees', 'additions', 'deletions']),
      node_id: control.metadata.id,
      state: control.metadata.state === 'OPEN' ? 'open' : 'closed',
      merged: control.metadata.state === 'MERGED',
      merge_commit_sha: control.metadata.mergeCommit?.oid ?? null,
      auto_merge: control.metadata.autoMergeRequest
        ? { merge_method: control.metadata.autoMergeRequest.mergeMethod.toLowerCase() } : null,
      merged_at: control.metadata.state === 'MERGED' ? '2026-01-01T00:00:00Z' : null,
      draft: control.metadata.isDraft,
      user: control.metadata.author,
      html_url: control.metadata.url,
      changed_files: control.metadata.changedFiles,
      mergeable: control.metadata.mergeable === 'MERGEABLE' ? true : control.metadata.mergeable === 'CONFLICTING' ? false : null,
      mergeable_state: control.metadata.mergeStateStatus.toLowerCase(),
      head: { sha: control.metadata.headRefOid, ref: control.metadata.headRefName, repo: {
        id: 123, node_id: control.metadata.headRepository.id, full_name: control.metadata.headRepository.nameWithOwner,
        name: control.metadata.headRepository.name, html_url: control.metadata.headRepository.url,
        owner: control.metadata.headRepositoryOwner,
      } },
      base: { ref: control.metadata.baseRefName, sha: baseSha, repo: {
        id: control.metadata.isCrossRepository ? 456 : 123,
        node_id: 'fixture-repo', full_name: 'fixture/repo', html_url: 'https://github.com/fixture/repo',
      } },
    };
  } else if (endpoint.endsWith('/actions/workflows/ci.yml/runs')) {
    event({ kind: 'ci-watched' });
    value = { workflow_runs: [{ id: 1, conclusion: null }] };
  } else if (endpoint.includes('/actions/runs/1/attempts/1/jobs?')) {
    value = { total_count: 2, jobs: ['macos-node', 'macos-swift'].map(name => ({
      name, run_id: 1, run_attempt: 1, status: 'queued', conclusion: null,
      runner_id: null, steps: [],
    })) };
  } else if (['repos/fixture/repo/actions/runs/1', 'repos/openclaw/openclaw/actions/runs/1'].includes(endpoint)) {
    if (control.moveAtCi) {
      runGit(['-C', origin, 'update-ref', 'refs/heads/main', movedMain]);
    }
    event({ kind: 'ci-completed' });
    value = {
      id: 1, head_sha: control.metadata.headRefOid, run_attempt: 1,
      status: control.hostedCi === 'scheduled' ? 'completed' : 'in_progress',
      conclusion: control.hostedCi === 'scheduled' ? 'success' : null,
    };
  } else if (/^repos\\/(fixture\\/repo|openclaw\\/openclaw)\\/actions\\/runs\\?/.test(endpoint)) {
    if (control.remoteOnlyBase && !control.remoteOnlyBaseMoved) {
      runGit(['-C', origin, 'update-ref', 'refs/heads/main', control.remoteOnlyBase]);
      const localObject = spawnSync(git, ['-C', canonical, 'cat-file', '-e', control.remoteOnlyBase]);
      event({ kind: 'remote-only-base', sha: control.remoteOnlyBase, localObject: localObject.status === 0 });
      control.remoteOnlyBaseMoved = true;
      writeFileSync(controlFile, JSON.stringify(control));
    }
    if (control.moveAtGate) {
      runGit(['-C', origin, 'update-ref', 'refs/heads/main', ${JSON.stringify(gateMain)}]);
    }
    event({ kind: 'hosted-gate' });
    if (control.hostedCi === 'api-error') throw new Error('Hosted API unavailable');
    const workflows = [
      'CI', 'Blacksmith Testbox', 'Blacksmith ARM Testbox',
      'Blacksmith Build Artifacts Testbox', 'Workflow Sanity',
    ];
    value = {
      total_count: workflows.length,
      workflow_runs: workflows.map((name, index) => ({
        id: index + 1,
        name,
        event: 'pull_request',
        head_sha: control.metadata.headRefOid,
        status: 'completed',
        conclusion: 'success',
        updated_at: new Date().toISOString(),
        created_at: new Date().toISOString(),
      })),
    };
    if (control.hostedCi !== 'scheduled') {
      Object.assign(value.workflow_runs[0], {
        status: control.hostedCi === 'scheduled-failure' ? 'completed' : 'in_progress',
        conclusion: control.hostedCi === 'scheduled-failure' ? 'failure' : null,
      });
      if (control.hostedCi !== 'missing') value.workflow_runs.push({
        id: 6, run_number: 6, name: 'CI', event: 'workflow_dispatch',
        head_sha: control.hostedCi === 'wrong-head' ? ${JSON.stringify(main)} : control.metadata.headRefOid,
        path: control.hostedCi === 'wrong-workflow' ? '.github/workflows/other.yml' : '.github/workflows/ci.yml',
        display_title: control.hostedCi === 'unmarked' ? 'CI' : 'CI release gate ' + control.metadata.headRefOid,
        status: 'completed', conclusion: control.hostedCi === 'failed' ? 'failure' : 'success',
        updated_at: new Date(Date.now() - (control.hostedCi === 'stale' ? 25 * 3600_000 : 0)).toISOString(),
        created_at: new Date().toISOString(),
      });
      value.total_count = value.workflow_runs.length;
    }
  } else {
    throw new Error('Unexpected GitHub API endpoint ' + endpoint);
  }
} else {
  throw new Error('Unexpected GitHub command ' + args.join(' '));
}
const jqIndex = args.indexOf('--jq');
if (args.includes('--include')) process.stdout.write('HTTP/2.0 200 OK\\n\\n');
if (jqIndex >= 0) {
  const result = spawnSync('jq', ['-r', args[jqIndex + 1]], {
    input: JSON.stringify(value),
    encoding: 'utf8',
  });
  process.stdout.write(result.stdout);
  process.exit(result.status ?? 1);
}
console.log(JSON.stringify(value));
    `,
  );
  writeFileSync(
    join(bin, "rg"),
    `#!/bin/sh
exec grep "$@"
`,
  );
  for (const command of ["git", "gh", "rg"]) {
    chmodSync(join(bin, command), 0o755);
  }
  env.PATH = `${bin}${delimiter}${env.PATH ?? ""}`;
  env.OPENCLAW_GH_BIN = join(bin, "gh");
  env.GH_REPO = "fixture/repo";
  env.OPENCLAW_TESTBOX = "1";
  const clock = join(root, "watch-clock.mjs");
  writeFileSync(
    clock,
    `
import { syncBuiltinESMExports } from 'node:module';
import timers from 'node:timers/promises';
if (process.argv[1]?.endsWith('/watch-pr-ci.mts')) {
  const realNow = Date.now;
  let waited = 0;
  Date.now = () => realNow() + waited;
  timers.setTimeout = async milliseconds => { waited += milliseconds; };
  syncBuiltinESMExports();
}
`,
  );
  return {
    root,
    canonical,
    origin,
    worktree,
    local,
    head,
    sameTreeHead,
    main,
    movedMain,
    gateMain,
    env,
    git,
    realGit,
    assertPrivateHandoffVerified: () => handoff.assertProvisionersInjected(),
    metadata,
    enableReviewTests() {
      writeFileSync(
        join(bin, "pnpm"),
        prelude +
          `
event({ kind: 'pnpm', args });
if (JSON.stringify(args) === JSON.stringify(['install', '--frozen-lockfile'])) {
  process.exit(0);
}
if (args[0] !== 'test' || args[1] !== '--' || args.length < 3) {
  throw new Error('Unexpected package command');
}
console.log(args.slice(2).join('\\n'));
`,
        { mode: 0o755 },
      );
    },
    seedPreparedMerge() {
      git(worktree, "checkout", "-B", "pr-42-prep", head);
      git(worktree, "update-ref", "refs/heads/pr-42", head);
      writeFiles(local, {
        "prep-context.env": `PR_NUMBER=42\nPR_HEAD=topic\nPR_HEAD_SHA_BEFORE=${head}\nPREP_BRANCH=pr-42-prep\nPR_AUTHOR_ACCESS_AT_PREP=maintainer\n`,
        "prep.env": `PR_NUMBER=42\nPR_AUTHOR=fixture\nPR_URL=https://github.com/fixture/repo/pull/42\nPR_HEAD=topic\nPR_HEAD_SHA_BEFORE=${head}\nPREP_HEAD_SHA=${head}\nLOCAL_PREP_HEAD_SHA=${head}\nPREP_MAINLINE_BASE_SHA=${main}\nPREP_REPLACED_HOSTED_ANCESTRY=false\nPREP_AUTHOR_ACCESS=maintainer\n`,
        "gates.env": `PR_NUMBER=42\nDOCS_ONLY=false\nCHANGELOG_REQUIRED=false\nGATES_MODE=hosted_exact_or_recent_parent\nHOSTED_GATES_TARGET_HEAD_SHA=${head}\nLAST_VERIFIED_HEAD_SHA=${head}\n`,
        "prep.md": "Prepared synthetic merge fixture.\n",
      });
    },
    configure(update: Partial<typeof control>) {
      const next = { ...JSON.parse(readFileSync(controlFile, "utf8")), ...update };
      env.NODE_OPTIONS =
        next.hostedCi === "scheduled"
          ? privateNodeOptions
          : `${privateNodeOptions} --import=${pathToFileURL(clock).href}`;
      writeFileSync(controlFile, JSON.stringify(next));
    },
    events() {
      return readFileSync(eventsFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line): FixtureEvent => JSON.parse(line));
    },
    run(command: string | string[], bash = "bash", from = canonical) {
      const args = typeof command === "string" ? [command, "42"] : command;
      const measure = process.env.OPENCLAW_PR_BOOTSTRAP_MEASURE;
      const trace =
        measure && process.env.OPENCLAW_PR_BOOTSTRAP_TRACE === "1"
          ? `${measure}.git.jsonl`
          : undefined;
      if (trace) {
        writeFileSync(trace, "");
      }
      const started = performance.now();
      const profile = measure && process.env.OPENCLAW_PR_BOOTSTRAP_PROFILE;
      const result = spawnSync(bash, [join(from, "scripts", "pr"), ...args], {
        cwd: from,
        env:
          trace || profile
            ? {
                ...env,
                ...(trace ? { GIT_TRACE2_EVENT: trace } : {}),
                ...(profile
                  ? { NODE_OPTIONS: `--import=${pathToFileURL(profile).href} ${env.NODE_OPTIONS}` }
                  : {}),
              }
            : env,
        encoding: "utf8",
      });
      const milliseconds = performance.now() - started;
      if (measure) {
        const commands: Record<string, number> = {};
        if (trace) {
          const events = readFileSync(trace, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { event: string; name?: string });
          for (const event of events) {
            if (event.event === "cmd_name" && event.name) {
              commands[event.name] = (commands[event.name] ?? 0) + 1;
            }
          }
        }
        appendFileSync(
          measure,
          JSON.stringify({
            args,
            milliseconds,
            status: result.status,
            commands,
          }) + "\n",
        );
      }
      return result;
    },
    shell(command: string, shellOptions: { supervised?: boolean } = {}) {
      const bash = process.platform === "darwin" ? "/bin/bash" : "bash";
      const args = [
        "-c",
        `set -euo pipefail\nscript_parent_dir="$1/scripts"\nsource "$script_parent_dir/lib/plain-gh.sh"\nfor library in worktree operation-lock common changelog gates push review prepare-core merge; do source "$script_parent_dir/pr-lib/$library.sh"; done\n${command}`,
        "fixture",
        canonical,
      ];
      return spawnSync(
        shellOptions.supervised ? process.execPath : bash,
        shellOptions.supervised
          ? [join(canonical, "scripts/pr-lib/process-group-runner.mjs"), canonical, bash, ...args]
          : args,
        { cwd: canonical, env, encoding: "utf8" },
      );
    },
  };
}

export const describePosix = process.platform === "win32" ? describe.skip : describe;

export function useMainRefreshFixture() {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  const setupSnapshots = useAutoCleanupTempDirTracker(afterAll);
  const restoredRoots = new Set<string>();
  afterEach(() => cleanupTempDirs(restoredRoots));
  let completedSetup:
    | {
        fixture: ReturnType<typeof createMainRefreshFixture>;
        snapshot: string;
        env: NodeJS.ProcessEnv;
      }
    | undefined;

  return function fixture() {
    if (!completedSetup) {
      const f = createMainRefreshFixture(tempDirs.make("openclaw-pr-main-refresh-"));
      const snapshot = setupSnapshots.make("openclaw-pr-main-refresh-setup-");
      copyTreeCloseOnExec(f.root, snapshot);
      completedSetup = { fixture: f, snapshot, env: { ...f.env } };
      return f;
    }
    const { fixture: f, snapshot, env } = completedSetup;
    rmSync(f.root, { recursive: true, force: true });
    copyTreeCloseOnExec(snapshot, f.root);
    restoredRoots.add(f.root);
    for (const key of Object.keys(f.env)) {
      delete f.env[key];
    }
    Object.assign(f.env, env);
    return f;
  };
}

export function expectWorkflowBinding(
  f: ReturnType<typeof createMainRefreshFixture>,
  source: string,
) {
  const ref = "refs/openclaw/pr-workflow-bindings/42";
  const binding = f.git(f.canonical, "rev-parse", ref);
  expect(JSON.parse(f.git(f.canonical, "show", `${ref}:binding.json`))).toEqual({
    version: 1,
    repository: realpathSync(f.origin),
    owner: realpathSync(join(f.canonical, ".git")),
    pr: "42",
    source,
  });
  expect(f.git(f.canonical, "rev-parse", `${binding}^`)).toBe(source);
  expect(
    f.git(
      f.canonical,
      "for-each-ref",
      "--format=%(refname)",
      "refs/openclaw/pr-workflow-qualification",
    ),
  ).toBe("");
  return binding;
}
