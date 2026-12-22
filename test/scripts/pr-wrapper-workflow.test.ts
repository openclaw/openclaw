import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  isCoreQuotaExhausted,
  isGraphqlQuotaExhausted,
} from "../../scripts/pr-lib/gh-api-preflight.mjs";
import { requireNodeTool } from "../helpers/node-toolchain.js";
import { createPrWrapperFixtures } from "./pr-wrapper-fixture.js";
import { delegatingGitFixture } from "./pr-wrapper.test-support.js";

const {
  tempDirs,
  runCommand,
  writeExecutable,
  readScript,
  jsonLines,
  isolatedWrapperEnv,
  baseBranchGhStub,
  makeMismatchedWrapperRepo,
  runWrapper,
  resolveCommand,
  useOfficialOrigin,
  collectFinishedDependencies,
} = createPrWrapperFixtures();
const itPosix = process.platform === "win32" ? it.skip : it;
const outcomeOid = "a".repeat(40);
const selectedHead = "b".repeat(40);
const otherHead = "c".repeat(40);

describe.each([
  { resource: "graphql", classify: isGraphqlQuotaExhausted },
  { resource: "core", classify: isCoreQuotaExhausted },
])("$resource primary quota fallback", ({ resource, classify }) => {
  const message = "API rate limit already exceeded for user ID 123.";
  const errorBody = (type = "RATE_LIMITED", detail = message) =>
    JSON.stringify(
      resource === "graphql" ? { errors: [{ type, message: detail }] } : { message: detail },
    );
  const response = (body: string, headers = "", status = resource === "graphql" ? 200 : 403) =>
    `HTTP/2.0 ${status} Response\r\nX-RateLimit-Resource: ${resource}\r\nX-RateLimit-Remaining: 0\r\nAccess-Control-Expose-Headers: ETag, Retry-After, X-RateLimit-Remaining\r\n${headers}\r\n${body}`;

  if (resource === "graphql") {
    it("recognizes the original RATE_LIMITED response with and without headers", () => {
      const body = errorBody();
      for (const stdout of [body, response(body), Buffer.from(response(body))]) {
        expect(classify({ status: 1, stdout })).toBe(true);
      }
    });
  }
  it.each([
    { stderr: Buffer.from("gh: API rate limit exceeded for fixture-user (HTTP 403)\n") },
    ...(resource === "core"
      ? [{ stderr: Buffer.from("GraphQL: API rate limit exceeded for user ID 123.\n") }]
      : []),
  ])("recognizes native gh primary exhaustion: %j", (failure) => {
    expect(classify({ status: 1, ...failure })).toBe(true);
  });
  it.each<{ name: string; code?: string; stdout?: string; stderr?: string }>(
    resource === "core"
      ? [
          { name: "transport failure", code: "ETIMEDOUT", stderr: `gh: ${message}` },
          { name: "malformed response", stdout: "{", stderr: `gh: ${message}` },
          { name: "malformed framed response", stdout: response("{"), stderr: `gh: ${message}` },
          { name: "retry-after", stdout: response(errorBody(), "Retry-After: 60\r\n") },
          { name: "mixed slurped pages", stdout: JSON.stringify([[], { message }]) },
          { name: "malformed slurped page", stdout: "[null]", stderr: `gh: ${message}` },
          {
            name: "slurped access rejection",
            stdout: JSON.stringify([{ message: "Resource not accessible by integration" }]),
          },
        ]
      : [
          {
            name: "mixed rendered GraphQL errors",
            stderr: `GraphQL: ${message}, Resource not accessible by integration`,
          },
          {
            name: "mixed GraphQL errors",
            stdout: JSON.stringify({
              errors: [
                { type: "RATE_LIMITED", message },
                { type: "FORBIDDEN", message: "Access denied" },
              ],
            }),
          },
        ],
  )("does not authorize fallback for $name", ({ name: _name, ...failure }) => {
    expect(classify({ status: 1, ...failure })).toBe(false);
  });

  if (resource === "core") {
    it("recognizes one slurped REST quota failure", () => {
      const body = JSON.stringify([JSON.parse(errorBody())]);
      for (const stdout of [body, response(body), Buffer.from(body)]) {
        expect(classify({ status: 1, stdout })).toBe(true);
      }
    });

    it("does not infer core exhaustion from access rejection with exhausted headers", () => {
      const stdout = response(
        JSON.stringify({ message: "Resource not accessible by integration" }),
      );
      expect(classify({ status: 1, stdout })).toBe(false);
    });
  }
});

itPosix("reads PR comments through GraphQL after a slurped REST quota failure", () => {
  const dir = tempDirs.make("openclaw-pr-comments-quota-");
  const bin = join(dir, "bin");
  const calls = join(dir, "calls.jsonl");
  mkdirSync(bin);
  writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}\n');
  writeExecutable(
    join(bin, "gh"),
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.OPENCLAW_TEST_CALLS, JSON.stringify(args) + "\\n");
if (args.includes("repos/fixture/repo/issues/42/comments?per_page=100") && args.includes("--slurp")) {
  console.log(JSON.stringify([{ message: "API rate limit exceeded for fixture-user" }]));
  process.stderr.write("gh: API rate limit exceeded for fixture-user (HTTP 403)\\n");
  process.exit(1);
}
if (args.includes("graphql")) {
  console.log(JSON.stringify({ data: { repository: { pullRequest: { comments: {
    totalCount: 1, pageInfo: { hasNextPage: false, endCursor: null },
    nodes: [{ id: "IC_fixture", databaseId: 42, body: "merged", author: null,
      url: "https://github.com/fixture/repo/pull/42#issuecomment-42",
      createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }]
  } } } } }));
  process.exit(0);
}
if (args.includes("rate_limit")) {
  console.log(JSON.stringify({ resources: {} }));
  process.exit(0);
}
process.exit(19);
`,
  );
  const result = runCommand(
    process.execPath,
    ["scripts/pr-lib/github.mjs", "plain", "issue-comments", "fixture/repo", "github.com", "42"],
    { ...isolatedWrapperEnv(dir), OPENCLAW_TEST_CALLS: calls },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject([[{ id: 42, body: "merged" }]]);
  const requests = jsonLines(calls);
  expect(requests).toHaveLength(2);
  expect(requests[0]).toContain("--slurp");
  expect(requests[1]).toContain("graphql");
});

describe("scripts/pr wrappers", () => {
  function workflowFixture() {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    const reviewPath = join(fixture.canonical, "scripts/pr-lib/review.sh");
    writeFileSync(
      reviewPath,
      `${readScript(reviewPath)}\nreview_guard() {
  pr_git show-ref --verify --quiet refs/openclaw/pr-operation-locks/123 || return 1
  [ ! -e /dev/fd/8 ] && [ ! -e /dev/fd/9 ] || return 1
  printf 'active workflow wrapper %s\\n' "$script_parent_dir"
  printf 'admitted workflow %s\\n' "$PR_WORKFLOW_SOURCE_REVISION"
  return "\${PR_TEST_COMMAND_STATUS:-0}"
}\n`,
    );
    fixture.commit(["scripts/pr-lib/review.sh"], true);
    const source = fixture.gitText(["rev-parse", "HEAD"]);
    const run = (status = "0", env: NodeJS.ProcessEnv = fixture.env) =>
      runCommand(
        join(fixture.linked, "scripts/pr"),
        ["review-guard", "123"],
        { ...env, PR_TEST_COMMAND_STATUS: status },
        fixture.linked,
      );
    return { ...fixture, reviewPath, source, run };
  }

  function reviewRecoveryFixture() {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    const bindingRef = "refs/openclaw/pr-workflow-bindings/123";
    const origin = join(fixture.root, "origin.git");
    const currentWrapper = readScript("scripts/pr");
    const reviewPath = join(fixture.canonical, "scripts/pr-lib/review.sh");
    writeFileSync(
      reviewPath,
      readScript(reviewPath) +
        [
          "",
          "review_guard() {",
          '  enter_worktree "$1" false || return 1',
          "  printf 'admitted workflow %s\\n' \"$PR_WORKFLOW_SOURCE_REVISION\"",
          "}",
          "",
        ].join("\n"),
    );
    fixture.write("recovery-tracked.txt", "source bytes\n");
    fixture.write(
      "scripts/pr",
      currentWrapper.replaceAll("review-transition-recover", "unavailable-review-recovery"),
    );
    fixture.commit(["scripts/pr", "scripts/pr-lib/review.sh", "recovery-tracked.txt"], true);
    const oldSource = fixture.gitText(["rev-parse", "HEAD"]);
    useOfficialOrigin(fixture);
    const worktree = join(fixture.canonical, ".worktrees/pr-123");
    fixture.git(fixture.canonical, ["worktree", "add", "-b", "temp/pr-123", worktree, oldSource]);
    const run = () => runWrapper(fixture, ["review-guard", "123"], "canonical");
    const admitted = run();
    expect(admitted.status, admitted.stdout + admitted.stderr).toBe(0);
    const binding = fixture.gitText(["rev-parse", bindingRef]);
    const args = [
      "review-transition-recover",
      "123",
      "recovery-plan.json",
      "--plan-sha256",
      "a".repeat(64),
      "--confirmed-operator-recovery",
    ];
    const before = runWrapper(fixture, args, "canonical");
    expect(before.status, before.stdout + before.stderr).toBe(2);
    expect(before.stdout + before.stderr).toContain("Usage:");
    fixture.write("scripts/pr", currentWrapper);
    fixture.write("recovery-tracked.txt", "target bytes\n");
    fixture.commit(["scripts/pr", "recovery-tracked.txt"], true);
    const current = fixture.gitText(["rev-parse", "HEAD"]);
    const journal = Buffer.from(
      JSON.stringify({
        version: 1,
        pr: 123,
        source: oldSource,
        target: current,
        mode: "detached",
        branch: null,
      }),
    );
    writeFileSync(join(worktree, ".local/review-transition.json"), journal);
    writeFileSync(join(worktree, "recovery-tracked.txt"), "");
    const blocked = run();
    expect(blocked.status, blocked.stdout + blocked.stderr).toBe(1);
    expect(blocked.stderr).toContain("neither its journaled source nor target entry");
    const indexPath = fixture.gitText(
      ["rev-parse", "--path-format=absolute", "--git-path", "index"],
      worktree,
    );
    const index = readFileSync(indexPath);
    const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    const plan = Buffer.from(
      JSON.stringify({
        version: 1,
        pr: 123,
        binding,
        head: oldSource,
        headRef: "refs/heads/temp/pr-123",
        journalSha256: hash(journal),
        indexSha256: hash(index),
        path: "recovery-tracked.txt",
        workingEntry:
          "100644 " +
          fixture.gitText(["hash-object", "--no-filters", "recovery-tracked.txt"], worktree),
        reason: "Preserve explicitly selected unknown checkout bytes.",
      }),
    );
    writeFileSync(join(fixture.canonical, "recovery-plan.json"), plan);
    args[4] = hash(plan);
    const effect = join(worktree, ".local/review-transition-recovery." + args[4]);
    const recover = () => runWrapper(fixture, args, "canonical");
    return {
      ...fixture,
      origin,
      args,
      bindingRef,
      binding,
      oldSource,
      current,
      run,
      recover,
      effect,
      worktree,
      journal,
      indexPath,
      index,
    };
  }

  itPosix("qualifies current recovery once and resumes the unchanged older binding", () => {
    const fixture = reviewRecoveryFixture();
    const recovered = fixture.recover();
    expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
    expect(recovered.stdout).toContain('"transition":"pending"');
    expect(readFileSync(join(fixture.effect, "worktree.before"))).toEqual(Buffer.alloc(0));
    expect(JSON.parse(readScript(join(fixture.effect, "provenance.json")))).toMatchObject({
      workflow: fixture.current,
      binding: fixture.binding,
    });
    expect(readFileSync(fixture.indexPath)).toEqual(fixture.index);
    expect(readFileSync(join(fixture.worktree, ".local/review-transition.json"))).toEqual(
      fixture.journal,
    );
    expect(fixture.gitText(["rev-parse", "HEAD"], fixture.worktree)).toBe(fixture.oldSource);
    expect(readScript(join(fixture.worktree, "recovery-tracked.txt"))).toBe("source bytes\n");
    const resumed = fixture.run();
    expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
    expect(resumed.stdout).toContain("admitted workflow " + fixture.oldSource);
    expect(fixture.gitText(["rev-parse", "HEAD"], fixture.worktree)).toBe(fixture.current);
    expect(readScript(join(fixture.worktree, "recovery-tracked.txt"))).toBe("target bytes\n");
    expect(existsSync(join(fixture.worktree, ".local/review-transition.json"))).toBe(false);
    expect(fixture.gitText(["rev-parse", fixture.bindingRef])).toBe(fixture.binding);
    expect(
      fixture.gitText([
        "for-each-ref",
        "refs/openclaw/pr-operation-locks/123",
        "refs/openclaw/pr-workflow-qualification/123/",
      ]),
    ).toBe("");
  });

  itPosix.each(["foreign", "unlanded", "stale"])(
    "refuses %s recovery code before owner dispatch",
    (fault) => {
      const fixture = reviewRecoveryFixture();
      if (fault === "foreign") {
        fixture.git(fixture.canonical, ["remote", "set-url", "origin", fixture.origin]);
      } else if (fault === "unlanded") {
        fixture.git(fixture.origin, ["update-ref", "refs/heads/main", fixture.oldSource]);
        fixture.git(fixture.canonical, [
          "update-ref",
          "refs/remotes/origin/main",
          fixture.oldSource,
        ]);
      } else {
        fixture.git(fixture.linked, ["checkout", "--detach", fixture.current]);
        const path = "scripts/pr-lib/worktree.sh";
        fixture.write(
          path,
          readScript(join(fixture.linked, path)) + "\n# newer official wrapper\n",
          fixture.linked,
        );
        fixture.commit([path], false, fixture.linked);
        fixture.git(fixture.linked, ["push", "origin", "HEAD:refs/heads/main"]);
        fixture.git(fixture.canonical, ["update-ref", "refs/remotes/origin/main", fixture.current]);
      }
      const result = fixture.recover();
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(existsSync(fixture.effect)).toBe(false);
      expect(fixture.gitText(["rev-parse", fixture.bindingRef])).toBe(fixture.binding);
      if (fault === "stale") {
        expect(result.stderr).toContain("Current main workflow changed");
        expect(
          fixture.gitText([
            "for-each-ref",
            "--format=%(objectname)",
            "refs/openclaw/pr-workflow-qualification/123/",
          ]),
        ).not.toBe("");
      }
    },
  );

  itPosix(
    "preserves a PATH-delegating Git policy through admission, supervision and reentry",
    () => {
      const fixture = workflowFixture();
      writeFileSync(
        fixture.reviewPath,
        `${readScript(fixture.reviewPath)}
review_guard() {
  pr_git show-ref --verify --quiet refs/openclaw/pr-operation-locks/123 || return 1
  [ ! -e /dev/fd/8 ] && [ ! -e /dev/fd/9 ] || return 1
  export PR_TEST_GIT_PHASE=supervised-shell
  git --version >/dev/null || return
  export PR_TEST_GIT_PHASE=supervised-node
  node -e 'require("node:child_process").execFileSync("git", ["--version"], { stdio: "ignore" })' || return
  echo 'delegating policy completed'
}
`,
      );
      fixture.commit(["scripts/pr-lib/review.sh"], true);
      const guard = delegatingGitFixture(fixture.root, fixture.env);
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = fixture.run("0", guard.env);
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stdout).toContain("delegating policy completed");
        expect(fixture.gitText(["for-each-ref", "refs/openclaw/pr-operation-locks/123"])).toBe("");
      }
      const calls = readScript(guard.calls);
      expect(calls).toContain("supervised-shell --version\n");
      expect(calls).toContain("supervised-node --version\n");
      expect(calls).toContain("cat-file blob");
      expect(calls).toContain("update-ref --no-deref -d refs/openclaw/pr-operation-locks/123");
      expect(calls).not.toContain("recursive selected Git");
    },
  );

  itPosix("keeps the admitted workflow across main advances with collection deferred", () => {
    const fixture = workflowFixture();
    const { source, reviewPath } = fixture;
    const env = { ...fixture.env, OPENCLAW_PR_DEFER_CACHE_COLLECTION: "1" };
    const first = fixture.run("1", env);
    expect(first.status, first.stderr).toBe(1);
    expect(first.stdout).toContain(`admitted workflow ${source}`);
    const ref = "refs/openclaw/pr-workflow-bindings/123";
    const admitted = fixture.gitText(["rev-parse", ref]);
    writeFileSync(
      reviewPath,
      `${readScript(reviewPath)}\nreview_guard() { echo 'new workflow'; }\n`,
    );
    fixture.commit(["scripts/pr-lib/review.sh"], true);

    const resumed = fixture.run("0", env);
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(resumed.stdout).toContain(`admitted workflow ${source}`);
    expect(resumed.stdout).not.toContain("new workflow");
    expect(fixture.gitText(["rev-parse", ref])).toBe(admitted);
    expect(fixture.gitText(["rev-parse", `${admitted}^`])).toBe(source);
    expect(resumed.stderr).toContain(`retained PR #123 workflow ${source}`);

    const successor = fixture.gitText([
      "commit-tree",
      `${admitted}^{tree}`,
      "-p",
      source,
      "-m",
      "successor",
    ]);
    writeExecutable(
      join(fixture.bin, "node"),
      `#!/bin/sh
case "$*" in
  *'fstatSync(8)'*) ;;
  *) exec "${requireNodeTool("node")}" "$@" ;;
esac
"${requireNodeTool("node")}" "$@"
status=$?
case "$*" in
  *'fstatSync(8)'*) "${resolveCommand("git")}" -C "${fixture.canonical}" update-ref ${ref} ${successor} ${admitted} || exit ;;
esac
exit "$status"
`,
    );
    const raced = fixture.run("0", env);
    expect(raced.status, raced.stderr).toBe(1);
    expect(raced.stderr).toContain("Workflow selection changed across handoff");
    expect(raced.stdout).not.toContain("admitted workflow");
    expect(fixture.gitText(["rev-parse", ref])).toBe(successor);
  });

  itPosix("keeps the captured revision when main advances during blob materialization", () => {
    const fixture = workflowFixture();
    writeFileSync(
      fixture.reviewPath,
      `${readScript(fixture.reviewPath)}\nreview_guard() { echo 'new workflow'; }\n`,
    );
    fixture.commit(["scripts/pr-lib/review.sh"], true);
    const advanced = fixture.gitText(["rev-parse", "HEAD"]);
    fixture.git(fixture.canonical, ["update-ref", "refs/remotes/origin/main", fixture.source]);
    const selectedGit = join(fixture.root, "selected-git");
    writeExecutable(
      selectedGit,
      `#!/bin/sh
"${resolveCommand("git")}" "$@"
status=$?
case " $* " in
  *' cat-file --batch '*) "${resolveCommand("git")}" -C "${fixture.canonical}" update-ref refs/remotes/origin/main ${advanced} ;;
esac
exit "$status"
`,
    );
    const result = fixture.run("0", { ...fixture.env, OPENCLAW_PR_GIT: selectedGit });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`admitted workflow ${fixture.source}`);
    expect(result.stdout).not.toContain("new workflow");
    expect(fixture.gitText(["rev-parse", "refs/remotes/origin/main"])).toBe(advanced);
    const record = JSON.parse(
      fixture.git(fixture.canonical, [
        "show",
        "refs/openclaw/pr-workflow-bindings/123:binding.json",
      ]).stdout,
    );
    expect(record.source).toBe(fixture.source);
    const activeWrapper = result.stdout.match(/^active workflow wrapper (.+)$/m)?.[1] ?? "";
    expect(activeWrapper).toContain("openclaw-pr-anchor-v3.");
    collectFinishedDependencies(fixture);
    expect(existsSync(join(activeWrapper, ".."))).toBe(false);
  });

  itPosix("preserves the caller's gh route environment through startup", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    cpSync("scripts/lib/plain-gh.sh", join(fixture.canonical, "scripts/lib/plain-gh.sh"));
    fixture.write(
      "scripts/pr-lib/worktree.sh",
      `list_pr_worktrees() { /bin/sh -c 'printf "%s\\n" "\${OPENCLAW_GH_BIN-absent}"'; }\n`,
    );
    for (const override of [undefined, "", join(fixture.bin, "gh")]) {
      const result = runWrapper(fixture, ["ls"], "canonical", {
        env: { ...fixture.env, OPENCLAW_GH_BIN: override },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe(`${override ?? "absent"}\n`);
    }
  });

  itPosix("fails loudly at preflight when ripgrep is unavailable", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    rmSync(join(fixture.bin, "rg"));
    for (const command of ["bash", "basename", "dirname", "gh", "jq", "pnpm", "node"]) {
      rmSync(join(fixture.bin, command), { force: true });
      symlinkSync(resolveCommand(command), join(fixture.bin, command));
    }
    writeExecutable(
      join(fixture.bin, "git"),
      '#!/bin/sh\nPATH="$OPENCLAW_TEST_BACKEND_PATH" exec "$OPENCLAW_TEST_GIT" "$@"\n',
    );

    const result = runWrapper(fixture, ["ls"], "canonical", {
      env: {
        ...fixture.env,
        PATH: fixture.bin,
        OPENCLAW_TEST_GIT: resolveCommand("git"),
        OPENCLAW_TEST_BACKEND_PATH: process.env.PATH,
      },
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Missing required command(s): rg");
    expect(result.stderr).toContain("Install ripgrep and retry:");
  });

  itPosix("requires a separate operator confirmation for merge recovery", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    const recovery = (...args: string[]) => [
      "123",
      outcomeOid,
      "--confirmed-operator-recovery",
      ...args,
    ];
    for (const args of [
      ["123", outcomeOid],
      ["123", "not-an-outcome", "--confirmed-operator-recovery"],
      ["123", outcomeOid, "--confirmed-no-running-tools"],
      recovery("--auto-merge"),
      recovery("--cancel-auto", "--cancel-auto"),
      recovery("--observed-head", selectedHead),
      recovery("--cancel-auto", "--observed-head"),
      recovery("--cancel-auto", "--observed-head", "HEAD"),
      recovery("--cancel-auto", "--observed-head", selectedHead, "--observed-head", otherHead),
      recovery("--cancel-auto", "--body-file", "message.md"),
      recovery("--cancel-auto", "--replacement-head", selectedHead),
      recovery("--replacement-head"),
      recovery("--replacement-head", "HEAD"),
      recovery("--replacement-head", selectedHead, "--replacement-head", otherHead),
      recovery("--replacement-head", selectedHead, "--confirmed-operator-recovery"),
      ["0123", outcomeOid, "--confirmed-operator-recovery", "--replacement-head", selectedHead],
      recovery("--merged-head"),
      recovery("--merged-head", "HEAD"),
      recovery("--merged-head", selectedHead, "--merged-head", otherHead),
      recovery("--merged-head", selectedHead, "--body-file", "message.md"),
    ]) {
      const result = runWrapper(fixture, ["merge-recover", ...args], "canonical");
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(2);
      expect(result.stdout).toContain("Usage:");
      expect(result.stderr).not.toContain("only support PRs targeting main");
    }
  });

  itPosix("accepts scoped GC in either flag order and rejects ambiguous scope", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    fixture.write("scripts/pr-lib/worktree.sh", 'gc_pr_worktrees() { printf "<%s>\\n" "$@"; }\n');
    for (const [args, expected] of [
      [["--pr", "123"], "<false>\n<123>\n"],
      [[], "<false>\n<>\n"],
      [["--dry-run"], "<true>\n<>\n"],
      [["--pr", "123", "--dry-run"], "<true>\n<123>\n"],
      [["--dry-run", "--pr", "123"], "<true>\n<123>\n"],
    ] as const) {
      const result = runWrapper(fixture, ["gc", ...args], "canonical");
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toBe(expected);
    }
    for (const args of [
      ["--pr"],
      ["--pr", "../123"],
      ["--pr", "123", "--pr", "456"],
      ["--dry-run", "--dry-run"],
      ["123"],
    ]) {
      const result = runWrapper(fixture, ["gc", ...args], "canonical");
      expect(result.status, result.stdout + result.stderr).toBe(2);
    }
  });

  const recoveryArgs = ["merge-recover", "123", outcomeOid, "--confirmed-operator-recovery"];

  const dispatchFields = {
    pr: "123",
    auto: "false",
    outcome: "",
    replacement: "",
    body: "",
    legacy: "",
    cancel: "false",
    refusal: "",
    admin: "",
    confirmed: "false",
    merged: "",
    observed: "",
    retain: "false",
  };

  function expectedDispatch(fields: Partial<typeof dispatchFields>) {
    return Object.values({ ...dispatchFields, ...fields })
      .map((value) => `<${value}>\n`)
      .join("");
  }

  function mergeDispatchFixture(main = true) {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    if (main) {
      fixture.write("gh", baseBranchGhStub("main"), fixture.bin);
    }
    const caller = join(fixture.canonical, "nested");
    mkdirSync(caller);
    fixture.write("scripts/pr-lib/merge.sh", `merge_run() { printf '<%s>\\n' "$@"; }\n`);
    fixture.commit(["scripts/pr-lib/merge.sh"], true);
    return { fixture, caller };
  }

  itPosix.each<{
    name: string;
    args: string[];
    fields: Partial<typeof dispatchFields>;
    main?: boolean;
    nested?: boolean;
  }>([
    {
      name: "resource retention",
      args: ["merge-run", "123", "--retain-resources"],
      fields: { retain: "true" },
    },
    {
      name: "omitted retention flag during recovery",
      args: recoveryArgs,
      fields: { outcome: outcomeOid },
    },
    {
      name: "explicit retention during recovery",
      args: [...recoveryArgs, "--retain-resources"],
      fields: { outcome: outcomeOid, retain: "true" },
    },
    {
      name: "body relative to caller",
      args: ["merge-run", "123", "--body-file", "operator body.md"],
      fields: { body: "operator body.md" },
      main: false,
      nested: true,
    },
    {
      name: "observed head for auto retirement",
      args: [...recoveryArgs, "--observed-head", selectedHead, "--cancel-auto"],
      fields: { outcome: outcomeOid, observed: selectedHead, cancel: "true" },
    },
    {
      name: "selected merged head",
      args: [...recoveryArgs, "--merged-head", selectedHead],
      fields: { outcome: outcomeOid, merged: selectedHead },
    },
    ...(
      [
        ["merge-run", ""],
        ["merge-recover", ""],
        ["merge-recover", selectedHead],
      ] as const
    ).map(([command, replacement]) => ({
      name: `admin evidence for ${command} (replacement=${replacement})`,
      args: [
        ...(command === "merge-recover" ? recoveryArgs : ["merge-run", "123"]),
        ...(replacement ? ["--replacement-head", replacement] : []),
        "--admin-evidence",
        "admin proof.json",
        "--confirmed-operator-admin",
      ],
      fields: {
        outcome: command === "merge-recover" ? outcomeOid : "",
        replacement,
        admin: "admin proof.json",
        confirmed: "true",
      },
      nested: true,
    })),
  ])("forwards $name before supervisor cwd changes", ({ args, fields, main, nested }) => {
    const { fixture, caller } = mergeDispatchFixture(main);
    const expected: Partial<typeof dispatchFields> = { ...fields };
    if (expected.body) {
      expected.body = join(caller, expected.body);
    }
    if (expected.admin) {
      expected.admin = join(caller, expected.admin);
    }
    const result = runWrapper(fixture, args, "canonical", nested ? { cwd: caller } : {});
    expect(result, result.stderr).toMatchObject({ status: 0, stdout: expectedDispatch(expected) });
  });

  itPosix(
    "runs retention recovery and contradictory-option guards through the anchored CLI",
    () => {
      const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
      fixture.write("gh", baseBranchGhStub("main"), fixture.bin);
      fixture.write(
        "scripts/pr-lib/merge.sh",
        `${readScript("scripts/pr-lib/merge.sh")}\nmerge_outcome_init() { MERGE_OUTCOME_OID=${outcomeOid}; MERGE_OUTCOME_RECORD='{"version":2,"retention":{}}'; }\nmerge_outcome_resume() { echo retained-reconciliation; }\n`,
      );
      fixture.commit(["scripts/pr-lib/merge.sh"], true);
      const inherited = runWrapper(fixture, recoveryArgs, "canonical");
      expect(inherited, inherited.stderr).toMatchObject({
        status: 0,
        stdout: "retained-reconciliation\n",
      });
      for (const flags of [
        ["--auto-merge"],
        ["--admin-evidence", "unused.json", "--confirmed-operator-admin"],
      ]) {
        const refused = runWrapper(
          fixture,
          ["merge-run", "123", "--retain-resources", ...flags],
          "canonical",
        );
        expect(refused.status, refused.stdout + refused.stderr).toBe(1);
        expect(refused.stderr).toContain("retention requires ordinary immediate exact-head squash");
        expect(refused.stdout).not.toContain("retained-reconciliation");
      }
    },
  );

  itPosix(
    "requires an exact receipt and explicit confirmation for completion-only dispatch",
    () => {
      const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
      fixture.write(
        "scripts/pr-lib/merge.sh",
        `merge_complete() { printf '<%s>\\n' "$@"; }\nmerge_run() { exit 99; }\n`,
      );
      fixture.commit(["scripts/pr-lib/merge.sh"], true);
      const oid = outcomeOid;
      for (const args of [
        ["123", oid],
        ["123", "HEAD", "--confirmed-operator-completion"],
        ["0123", oid, "--confirmed-operator-completion"],
        ["123", oid, "--confirmed-operator-recovery"],
        ["123", oid, "--confirmed-operator-completion", "--auto-merge"],
      ]) {
        const result = runWrapper(fixture, ["merge-complete", ...args], "canonical");
        expect(result.status, result.stdout + result.stderr).toBe(2);
        expect(result.stdout).toContain("Usage:");
      }
      const result = runWrapper(
        fixture,
        ["merge-complete", "123", oid, "--confirmed-operator-completion"],
        "canonical",
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toBe(`<123>\n<${oid}>\n`);
    },
  );

  itPosix("rejects ambiguous body flags and keeps recovery confirmation mandatory", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    for (const args of [
      ["merge-run", "123", "--body-file"],
      ["merge-run", "123", "--observed-head", selectedHead],
      ["merge-run", "123", "--body-file", ""],
      ["merge-run", "123", "--body-file", "one", "--body-file", "two"],
      ["merge-run", "123", "--auto-merge", "--auto-merge"],
      ["merge-run", "123", "--retain-resources", "--retain-resources"],
      ["merge-recover", "123", outcomeOid, "--body-file", "one"],
      ...[
        ["--admin-evidence", "proof.json"],
        ["--confirmed-operator-admin"],
        ["--admin-evidence", "proof.json", "--confirmed-operator-admin", "--cancel-auto"],
      ].map((flags) =>
        ["merge-recover", "123", outcomeOid, "--confirmed-operator-recovery"].concat(flags),
      ),
    ]) {
      const result = runWrapper(fixture, args, "canonical");
      expect(result.status, `${args.join(" ")}\n${result.stdout}${result.stderr}`).toBe(2);
      expect(result.stdout).toContain("Usage:");
    }
  });

  itPosix("pins pre-dispatch-refusal evidence relative to the original caller", () => {
    const flag = "pre-dispatch-refusal";
    const { fixture, caller } = mergeDispatchFixture();
    const args = [
      "merge-recover",
      "123",
      outcomeOid,
      "--confirmed-operator-recovery",
      `--${flag}`,
      "proof",
    ];
    const missing = runWrapper(fixture, args, "canonical", { cwd: caller });
    expect(missing.status, missing.stdout + missing.stderr).toBe(0);
    const result = runWrapper(fixture, [...args, "--replacement-head", selectedHead], "canonical", {
      cwd: caller,
    });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toBe(
      expectedDispatch({
        outcome: outcomeOid,
        replacement: selectedHead,
        refusal: join(caller, "proof"),
      }),
    );
  });

  const writer = { login: "fixture-user" };

  type AuthCase = {
    name: string;
    status?: number;
    code: number;
    body?: unknown;
    headers?: Record<string, string>;
    diagnostic?: string;
    details?: string[];
  };

  function authFailure(name: string, body: unknown, overrides: Partial<AuthCase> = {}): AuthCase {
    return { name, body, status: 200, code: 0, diagnostic: "failed", ...overrides };
  }

  const preflightCases = [
    authFailure(
      "invalid quota metadata",
      { message: "API rate limit exceeded for synthetic-private-detail" },
      {
        code: 1,
        diagnostic: "rate limited",
        headers: {
          "X-RateLimit-Resource": "synthetic-private-detail",
          "X-RateLimit-Remaining": "no",
          "X-RateLimit-Limit": "5000synthetic-private-detail",
          "X-RateLimit-Reset": "999999999999999",
          "Retry-After": "synthetic-private-detail",
        },
        details: ["resource=unknown; remaining=unknown; limit=unknown; reset=unknown"],
      },
    ),
    authFailure(
      "rejected authentication",
      { message: "Bad credentials synthetic-private-detail" },
      { status: 401, code: 1, diagnostic: "authentication unavailable" },
    ),
    authFailure("empty writer", { login: "  " }),
    authFailure("wrong writer type", { login: 42 }),
    authFailure("partial writer with errors", { ...writer, errors: [{ type: "FORBIDDEN" }] }),
    authFailure("writer with failed process", writer, { code: 1 }),
    authFailure("missing HTTP framing", writer, { status: undefined }),
  ];

  it.each<AuthCase & { route: string; hostname: string }>([
    ...preflightCases.map((scenario) =>
      Object.assign({ route: "default", hostname: "" }, scenario),
    ),
    {
      name: "writer on the explicitly selected host",
      status: 200,
      code: 0,
      body: writer,
      route: "override",
      hostname: "github.fixture.invalid",
    },
  ])("GitHub API preflight: $name ($route)", ({ route, hostname, ...scenario }) => {
    const quotaIntercepted =
      scenario.code !== 0 &&
      ([403, 429].includes(scenario.status ?? 0) || scenario.diagnostic === "rate limited");
    const dir = tempDirs.make("openclaw-pr-auth-");
    writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}\n');
    const env = isolatedWrapperEnv(dir);
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const pathGh = join(bin, "gh");
    const gh = route === "default" ? pathGh : join(dir, "selected-gh");
    const calls = join(dir, "calls.jsonl");
    const headers =
      scenario.status === undefined
        ? ""
        : `HTTP/2.0 ${scenario.status} Synthetic\nContent-Type: application/json\r\n` +
          Object.entries(scenario.headers ?? {})
            .map(([name, value]) => `${name}: ${value}\r\n`)
            .join("") +
          "X-Request-Id: synthetic-private-detail\r\n\r\n";
    const body = scenario.body === undefined ? "" : JSON.stringify(scenario.body);
    const fakeGh = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
if (args.includes("--include")) process.stdout.write(${JSON.stringify(headers)});
process.stdout.write(${JSON.stringify(body)});
console.error("gh: synthetic-private-detail");
process.exit(${scenario.code});
`;
    writeExecutable(
      pathGh,
      route === "default" ? fakeGh : "#!/bin/sh\necho UNEXPECTED_ROUTE >&2\nexit 99\n",
    );
    if (route === "override") {
      writeExecutable(gh, fakeGh);
    }
    const result = runCommand(
      "bash",
      [
        "-c",
        [
          "set -euo pipefail",
          "source scripts/lib/plain-gh.sh",
          'source "$PWD/scripts/pr-lib/worktree.sh"',
          'repo_root() { printf "%s\\n" "$HOME"; }',
          "mark_pr_operation_side_effects_started() { echo UNEXPECTED_SIDE_EFFECT; return 99; }",
          scenario.diagnostic
            ? "enter_worktree 42 false || exit 1"
            : hostname
              ? `pr_gh_writer_login ${hostname}`
              : "ensure_gh_api_auth",
        ].join("\n"),
      ],
      {
        ...env,
        OPENCLAW_GH_BIN: route === "override" ? gh : "",
        GH_TOKEN: "synthetic-token",
      },
    );
    expect(result.status, result.stderr).toBe(scenario.diagnostic ? 1 : 0);
    expect(result.stdout).not.toContain("UNEXPECTED");
    expect(result.stdout + result.stderr).not.toMatch(/synthetic-private-detail|UNEXPECTED_ROUTE/);
    if (quotaIntercepted) {
      expect(result.stderr).toContain("GitHub API request failed (resource=core)");
      expect(result.stderr).toContain(`original response: HTTP ${scenario.status}`);
      expect(result.stderr).not.toContain("Supplemental quota probe");
      for (const detail of scenario.details ?? []) {
        expect(result.stderr).toContain(detail);
      }
    } else if (scenario.diagnostic) {
      expect(result.stderr).toContain(`GitHub API preflight ${scenario.diagnostic}`);
      for (const detail of scenario.details ?? []) {
        expect(result.stderr).toContain(detail);
      }
      if (scenario.diagnostic === "failed") {
        expect(result.stderr).not.toContain("preflight rate limited");
      }
      if (scenario.diagnostic === "authentication unavailable") {
        expect(result.stderr).toContain(
          "Configure or refresh the intended active credential manually",
        );
      } else {
        expect(result.stderr).not.toMatch(/login|refresh|invalid credentials/i);
      }
    } else {
      expect(result.stderr).toBe("");
      expect(result.stdout).toBe(hostname ? "fixture-user\n" : "");
    }
    expect(jsonLines(calls)).toEqual([
      ["api", ...(hostname ? ["--hostname", hostname] : []), "user", "--include"],
    ]);
  });

  it.each([
    { route: "override", host: "github.fixture.invalid", assigned: true, rateLimited: false },
    { route: "override", host: "github.fixture.invalid", assigned: false, rateLimited: false },
    { route: "default", host: "github.com", assigned: false, rateLimited: true },
  ])(
    "resolves and verifies review assignment through REST ($route, $host, assigned=$assigned, rateLimited=$rateLimited)",
    ({ route, host, assigned, rateLimited }) => {
      const dir = tempDirs.make("openclaw-pr-review-writer-");
      const bin = join(dir, "bin");
      const calls = join(dir, "calls.jsonl");
      mkdirSync(bin);
      writeFileSync(join(dir, "package.json"), '{"type":"commonjs"}\n');
      const protectedGh = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.OPENCLAW_TEST_CALLS, JSON.stringify(args) + "\\n");
if (args[0] === "browse") {
  console.log("https://${host}/fixture/repo");
} else if (args[0] === "api" && args[1] === "user") {
  if (args.includes("--include")) {
    if (${rateLimited}) {
      process.stdout.write('HTTP/2.0 403 Forbidden\\nX-RateLimit-Resource: core\\nX-RateLimit-Remaining: 0\\n\\n{"message":"API rate limit exceeded for synthetic-private-detail"}\\n');
      process.exit(1);
    }
    process.stdout.write('HTTP/2.0 200 OK\\n\\n{"login":"writer-maintainer"}\\n');
  } else {
    console.log(JSON.stringify({ login: "relay-reader" }));
  }
} else if (args[0] === "api" && args.includes("graphql") && ${rateLimited}) {
  process.stdout.write('HTTP/2.0 403 Forbidden\\nX-RateLimit-Resource: graphql\\nX-RateLimit-Remaining: 0\\n\\n');
  console.log(JSON.stringify({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded for synthetic-private-detail" }] }));
  process.exit(1);
} else if (args[0] === "api" && args.includes("repos/fixture/repo/issues/42/assignees")) {
  if (args[args.indexOf("--hostname") + 1] !== "${host}" ||
      args[args.indexOf("--method") + 1] !== "POST" ||
      !args.includes("assignees[]=writer-maintainer")) process.exit(19);
  console.log(JSON.stringify({ assignees: [{ login: "${assigned ? "writer-maintainer" : "relay-reader"}" }], private: "synthetic-private-detail" }));
} else {
  process.exit(19);
}
`;
      const pathGh = join(bin, "gh");
      const overrideGh = join(dir, "selected-gh");
      writeFileSync(pathGh, route === "default" ? protectedGh : "#!/bin/sh\nexit 19\n");
      writeFileSync(overrideGh, protectedGh);
      chmodSync(pathGh, 0o755);
      chmodSync(overrideGh, 0o755);
      const result = runCommand(
        "bash",
        [
          "-c",
          [
            "source scripts/lib/plain-gh.sh",
            "source scripts/pr-lib/common.sh",
            "source scripts/pr-lib/review.sh",
            'enter_worktree() { cd "$OPENCLAW_TEST_ROOT"; mkdir -p .local; }',
            "sleep() { :; }",
            "review_claim 42",
          ].join("\n"),
        ],
        {
          HOME: dir,
          GH_REPO: `${host}/fixture/repo`,
          GH_HOST: host,
          GH_TOKEN: "synthetic-writer-token",
          OPENCLAW_GH_BIN: route === "override" ? overrideGh : "",
          OPENCLAW_TEST_CALLS: calls,
          OPENCLAW_TEST_ROOT: dir,
          PATH: `${bin}${delimiter}${process.env.PATH ?? ""}`,
        },
      );
      expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(assigned ? 0 : 1);
      const ghCalls = jsonLines(calls);
      expect(ghCalls[0]).toEqual(["api", "user", "--include"]);
      expect(ghCalls.filter((args: string[]) => args.includes("graphql"))).toHaveLength(
        rateLimited ? 1 : 0,
      );
      const assignmentCalls = ghCalls.filter((args: string[]) => args.includes("POST"));
      expect(assignmentCalls).toHaveLength(rateLimited ? 0 : assigned ? 1 : 3);
      expect(result.stdout + result.stderr).not.toContain("synthetic-private-detail");
      if (rateLimited) {
        expect(ghCalls).toHaveLength(2);
        expect(result.stderr).toContain("GitHub API request failed (resource=graphql)");
        expect(result.stdout).not.toContain("review claim succeeded");
      } else if (assigned) {
        expect(result.stdout).toContain("@writer-maintainer assigned to PR #42");
      } else {
        expect(result.stdout).toContain("Failed to assign @writer-maintainer to PR #42");
        expect(result.stdout).not.toContain("review claim succeeded");
      }
      if (!rateLimited) {
        expect(readScript(join(dir, ".local/review-claim-user-attempt-1.log"))).toBe(
          "writer-maintainer\n",
        );
      }
    },
  );
});
