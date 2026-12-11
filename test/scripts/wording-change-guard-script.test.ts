import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { Minimatch, braceExpand } from "minimatch";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  CLAWSWEEPER_BOT_ID,
  CLAWSWEEPER_BOT_LOGIN,
  hasClawSweeperWordingHoldMarker,
} from "../../scripts/github/guard-shared.mjs";
import { loadSecurityReviewPolicy } from "../../scripts/github/security-review-policy.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const headSha = "a".repeat(40);
const nextHeadSha = "d".repeat(40);
const author = { id: 1, login: "contributor", type: "User" };
const approver = { id: 2, login: "maintainer", type: "User" };
const clawsweeperBot = { id: CLAWSWEEPER_BOT_ID, login: CLAWSWEEPER_BOT_LOGIN, type: "Bot" };
const pullPath = "/repos/openclaw/openclaw/pulls/7";
const marker = "<!-- openclaw:wording-change-guard -->";
const command = "/approve-wording-change";
const requestedAt = "2026-01-01T00:00:00Z";
const noticeFor = (head: string) => ({
  id: 4,
  user: { id: 3, login: "github-actions[bot]", type: "Bot" },
  created_at: requestedAt,
  updated_at: requestedAt,
  body: `${marker}\n<!-- openclaw:approval-request ${JSON.stringify({ head, base: "main" })} -->\nReview this revision.`,
});
const notice = noticeFor(headSha);
const approval = {
  id: 11,
  user: approver,
  html_url: "https://github.com/openclaw/openclaw/pull/7#issuecomment-11",
  body: command,
  created_at: "2026-01-01T00:01:00Z",
  updated_at: "2026-01-01T00:01:00Z",
};
const wordingFile = { filename: "src/agents/system-prompt.ts", status: "modified" };
const neutralFile = { filename: "src/agents/tools/example-tool.ts", status: "modified" };
const clawsweeperHoldComment = (sha = headSha, item = 7) => ({
  id: 21,
  user: clawsweeperBot,
  html_url: "https://github.com/openclaw/openclaw/pull/7#issuecomment-21",
  created_at: "2026-01-01T00:00:10Z",
  updated_at: "2026-01-01T00:00:10Z",
  body: [
    "Codex review: blocked before merge.",
    "",
    `<!-- clawsweeper-wording:approval-required item=${item} sha=${sha} confidence=high -->`,
    `<!-- clawsweeper-verdict:needs-human item=${item} sha=${sha} hold=maintainer_decision findings=1 -->`,
    `<!-- clawsweeper-review-state:blocked item=${item} sha=${sha} v=1 hold=maintainer_decision -->`,
    `<!-- clawsweeper-review item=${item} -->`,
  ].join("\n"),
});
const commentEvent = {
  action: "created",
  issue: { number: 7, pull_request: {} },
  comment: approval,
};
const pullRequest = {
  number: 7,
  state: "open",
  draft: false,
  created_at: "2026-01-01T00:00:00Z",
  user: author,
  changed_files: 1,
  head: { sha: headSha, ref: "change", repo: { id: 2 } },
  base: { sha: "b".repeat(40), ref: "main", repo: { id: 1 } },
};

type Options = {
  head?: string;
  authorRole?: string;
  approverRole?: string;
  files?: object[];
  comments?: object[];
  event?: object;
  routes?: Record<string, unknown>;
  policy?: string;
};

function runGuard(options: Options = {}) {
  const root = tempDirs.make("wording-change-guard-");
  const eventPath = path.join(root, "event.json");
  const logPath = path.join(root, "requests.jsonl");
  const fixturePath = path.join(root, "fixture.json");
  const files = options.files ?? [wordingFile];
  const head = options.head ?? headSha;
  const pr = {
    ...pullRequest,
    changed_files: files.length,
    head: { ...pullRequest.head, sha: head },
  };
  const routes = {
    [`GET ${pullPath}`]: pr,
    [`GET /repos/openclaw/openclaw/commits/${head}/statuses`]: [],
    [`GET ${pullPath}/files`]: files,
    "GET /repos/openclaw/openclaw/issues/7/comments": options.comments ?? [notice],
    "GET /repos/openclaw/openclaw/issues/7/labels": [],
    "GET /repos/openclaw/openclaw/collaborators/contributor/permission": {
      role_name: options.authorRole ?? "read",
    },
    "GET /repos/openclaw/openclaw/collaborators/maintainer/permission": {
      role_name: options.approverRole ?? "maintain",
    },
    ...options.routes,
  };
  writeFileSync(
    eventPath,
    JSON.stringify({
      repository: { default_branch: "main" },
      ...(options.event ?? { pull_request: pr }),
    }),
  );
  writeFileSync(fixturePath, JSON.stringify({ routes, logPath, clock: true }));
  writeFileSync(logPath, "");
  let scriptPath = path.resolve("scripts/github/wording-change-guard.mjs");
  if (options.policy !== undefined) {
    for (const source of [
      "scripts/github/wording-change-guard.mjs",
      "scripts/github/dependency-manifests.mjs",
      "scripts/github/security-review-policy.mjs",
      "scripts/github/guard-review.mjs",
      "scripts/github/guard-shared.mjs",
      "scripts/lib/bounded-response.mjs",
      "scripts/lib/release-version.mjs",
    ]) {
      const target = path.join(root, source);
      mkdirSync(path.dirname(target), { recursive: true });
      copyFileSync(source, target);
    }
    mkdirSync(path.join(root, ".github"));
    writeFileSync(path.join(root, ".github/security-review-policy.yml"), options.policy);
    symlinkSync(path.resolve("node_modules"), path.join(root, "node_modules"), "junction");
    scriptPath = realpathSync(path.join(root, "scripts/github/wording-change-guard.mjs"));
  }
  const result = spawnSync(
    process.execPath,
    ["--import", path.resolve("test/fixtures/github-guard-fetch.mjs"), scriptPath],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        GITHUB_TOKEN: "fixture-token",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: "openclaw/openclaw",
        GITHUB_RUN_ID: "123",
        OPENCLAW_GUARD_TEST_FIXTURE: fixturePath,
      },
    },
  );
  const requests = readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line)) as Array<{
    method: string;
    path: string;
    body?: {
      context?: string;
      state?: string;
      description?: string;
      body?: string;
      labels?: string[];
    };
  }>;
  return {
    ...result,
    requests,
    statuses: requests
      .filter((entry) => entry.path === `/repos/openclaw/openclaw/statuses/${head}`)
      .map((entry) => entry.body),
    comments: requests
      .filter((entry) => entry.path.includes("/comments") && entry.method !== "GET")
      .map((entry) => entry.body?.body ?? ""),
    addedLabels: requests
      .filter((entry) => entry.method === "POST" && entry.path.endsWith("/labels"))
      .flatMap((entry) => entry.body?.labels ?? []),
    removedLabels: requests
      .filter((entry) => entry.method === "DELETE" && entry.path.includes("/labels/"))
      .map((entry) => decodeURIComponent(entry.path.split("/labels/")[1] ?? "")),
  };
}

describe("wording-change guard entry point", () => {
  it("blocks listed wording paths until a maintainer posts /approve-wording-change", () => {
    const blocked = runGuard();
    expect(blocked.status, blocked.stderr).toBe(0);
    expect(blocked.statuses.map((entry) => entry?.state)).toEqual(["pending", "pending"]);
    expect(blocked.addedLabels).toEqual(["wording-changed", "wording-review-required"]);
    expect(blocked.comments.at(-1)).toContain(command);
    expect(blocked.comments.at(-1)).toContain("src/agents/system-prompt.ts");

    const approved = runGuard({ comments: [notice, approval], event: commentEvent });
    expect(approved.status, approved.stderr).toBe(0);
    expect(approved.statuses.map((entry) => entry?.state)).toEqual(["pending", "success"]);
    expect(approved.statuses.at(-1)?.description).toContain(
      "Model-facing wording changes approved by a maintainer",
    );
    expect(approved.comments.at(-1)).toContain("Maintainer approved wording changes");
  });

  it("blocks any file when clawsweeper[bot] posts a current-head wording hold marker", () => {
    const blocked = runGuard({
      files: [neutralFile],
      comments: [notice, clawsweeperHoldComment()],
    });
    expect(blocked.status, blocked.stderr).toBe(0);
    expect(blocked.statuses.map((entry) => entry?.state)).toEqual(["pending", "pending"]);
    expect(blocked.addedLabels).toEqual(["wording-changed", "wording-review-required"]);
    expect(blocked.comments.at(-1)).toContain("ClawSweeper flagged model-facing wording concerns");
    expect(blocked.comments.at(-1)).toContain(
      "https://github.com/openclaw/openclaw/pull/7#issuecomment-21",
    );

    const approved = runGuard({
      files: [neutralFile],
      comments: [notice, clawsweeperHoldComment(), approval],
      event: commentEvent,
    });
    expect(approved.status, approved.stderr).toBe(0);
    expect(approved.statuses.map((entry) => entry?.state)).toEqual(["pending", "success"]);
  });

  it("ignores spoofed, stale-head, wrong-PR, or mid-prose ClawSweeper wording markers", () => {
    const spoofedUser = { ...clawsweeperHoldComment(), user: author };
    const wrongBot = {
      ...clawsweeperHoldComment(),
      user: { id: 999999, login: "other[bot]", type: "Bot" },
    };
    const staleHead = clawsweeperHoldComment(nextHeadSha, 7);
    const wrongItem = clawsweeperHoldComment(headSha, 99);
    const midProse = {
      ...clawsweeperHoldComment(),
      body: [
        `Quoted example: <!-- clawsweeper-wording:approval-required item=7 sha=${headSha} -->`,
        "Normal review prose.",
        `<!-- clawsweeper-verdict:pass item=7 sha=${headSha} -->`,
        "<!-- clawsweeper-review item=7 -->",
      ].join("\n"),
    };
    for (const comment of [spoofedUser, wrongBot, staleHead, wrongItem, midProse]) {
      const result = runGuard({ files: [neutralFile], comments: [comment] });
      expect(result.status, result.stderr).toBe(0);
      expect(result.statuses.map((entry) => entry?.state)).toEqual(["pending", "success"]);
      expect(result.addedLabels).toEqual([]);
      expect(result.comments).toEqual([]);
    }
    expect(hasClawSweeperWordingHoldMarker(midProse.body, { number: 7, headSha })).toBe(false);
  });

  it("requires an explicit command even from a maintain or admin PR author, and allows self-approval", () => {
    const blocked = runGuard({ authorRole: "admin" });
    expect(blocked.status, blocked.stderr).toBe(0);
    expect(blocked.statuses.map((entry) => entry?.state)).toEqual(["pending", "pending"]);

    const selfApproved = runGuard({
      authorRole: "maintain",
      comments: [notice, { ...approval, user: author }],
      event: { ...commentEvent, comment: { ...approval, user: author } },
    });
    expect(selfApproved.status, selfApproved.stderr).toBe(0);
    expect(selfApproved.statuses.map((entry) => entry?.state)).toEqual(["pending", "success"]);
  });

  it("rejects unauthorized commenters, edited comments, mixed prose, and pre-notice commands", () => {
    const rejectedCases: Options[] = [
      { approverRole: "write", comments: [notice, approval] },
      { approverRole: "read", comments: [notice, approval] },
      {
        comments: [
          notice,
          { ...approval, user: { id: 9, login: "github-actions[bot]", type: "Bot" } },
        ],
      },
      { comments: [notice, { ...approval, body: `${command} looks good` }] },
      { comments: [notice, { ...approval, updated_at: "2026-01-01T00:02:00Z" }] },
      {
        comments: [
          notice,
          {
            ...approval,
            created_at: "2025-12-31T23:59:59Z",
            updated_at: "2025-12-31T23:59:59Z",
          },
        ],
      },
      { head: nextHeadSha, comments: [notice, approval] },
    ];
    for (const options of rejectedCases) {
      const result = runGuard(options);
      expect(result.status, result.stderr).toBe(0);
      expect(result.statuses.map((entry) => entry?.state)).toEqual(["pending", "pending"]);
    }
  });

  it("clears the notice and labels when neither wording paths nor a ClawSweeper hold remain", () => {
    const result = runGuard({
      files: [neutralFile],
      comments: [notice],
      routes: {
        "GET /repos/openclaw/openclaw/issues/7/labels": [
          { name: "wording-changed" },
          { name: "wording-review-required" },
        ],
      },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.statuses.map((entry) => entry?.state)).toEqual(["pending", "success"]);
    expect(result.removedLabels).toEqual(["wording-changed", "wording-review-required"]);
    expect(result.comments.at(-1)).toContain("Wording change guard cleared");
  });

  it("safely fences filenames containing backticks in the sticky notice", () => {
    const tricky = {
      filename: "docs/reference/templates/foo`bar`baz.md",
      status: "added",
    };
    const result = runGuard({ files: [tricky] });
    expect(result.status, result.stderr).toBe(0);
    expect(result.comments.at(-1)).toContain("``docs/reference/templates/foo`bar`baz.md``");
  });

  it("fails closed when the wording section is missing from security-review-policy.yml", () => {
    const result = runGuard({
      policy: `exclude:
  tests:
    paths: ["**/*.test.*"]
categories:
  auth:
    description: Auth code.
    review: Check auth.
    paths: ["src/auth/**"]
dependencies:
  manifests: ["**/package.json"]
  release-manifests: ["package.json"]
  lockfiles: ["**/pnpm-lock.yaml"]
  other: ["pnpm-workspace.yaml"]
`,
    });
    expect(result.status).toBe(1);
    expect(result.statuses.map((entry) => entry?.state)).toEqual(["pending", "failure"]);
  });

  it("excludes tests, types, telemetry reports, and snapshot READMEs while matching every tracked wording pattern", () => {
    const { collectWordingChanges } = loadSecurityReviewPolicy();
    expect(
      collectWordingChanges([
        "src/agents/system-prompt.test.ts",
        "src/agents/system-prompt.types.ts",
        "src/agents/system-prompt-report.ts",
        "test/fixtures/agents/prompt-snapshots/README.md",
      ]),
    ).toEqual([]);
    expect(
      collectWordingChanges([
        "src/agents/system-prompt.ts",
        "skills/healthcheck/SKILL.md",
        "src/gateway/session-companion-policy.ts",
        "docs/reference/templates/AGENTS.md",
      ]).map((entry) => entry.path),
    ).toEqual([
      "docs/reference/templates/AGENTS.md",
      "skills/healthcheck/SKILL.md",
      "src/agents/system-prompt.ts",
      "src/gateway/session-companion-policy.ts",
    ]);

    const tracked = execFileSync("git", ["ls-files"], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    })
      .trim()
      .split("\n")
      .filter(Boolean);
    const policy = parse(readFileSync(".github/security-review-policy.yml", "utf8")) as {
      wording: {
        exclude: string[];
        categories: Record<string, { paths: string[] }>;
      };
    };
    const excluded = policy.wording.exclude.map(
      (pattern) =>
        new Minimatch(pattern, {
          dot: true,
          nonegate: true,
          nocomment: true,
          noext: true,
          platform: "linux",
        }),
    );
    const liveTracked = tracked.filter((file) => !excluded.some((matcher) => matcher.match(file)));
    for (const [category, config] of Object.entries(policy.wording.categories)) {
      for (const pattern of config.paths) {
        for (const expanded of braceExpand(pattern)) {
          const matcher = new Minimatch(expanded, {
            dot: true,
            nonegate: true,
            nocomment: true,
            noext: true,
            platform: "linux",
          });
          expect(
            liveTracked.some((file) => matcher.match(file)),
            `wording.categories.${category} pattern matched no tracked file: ${expanded}`,
          ).toBe(true);
        }
      }
    }
  });
});
