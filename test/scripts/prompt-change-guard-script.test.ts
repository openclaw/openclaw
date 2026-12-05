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
import { loadSecurityReviewPolicy } from "../../scripts/github/security-review-policy.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const headSha = "a".repeat(40);
const nextHeadSha = "d".repeat(40);
const author = { id: 1, login: "contributor", type: "User" };
const approver = { id: 2, login: "maintainer", type: "User" };
const pullPath = "/repos/openclaw/openclaw/pulls/7";
const rollout = {
  number: 152415,
  state: "closed",
  merged: true,
  merged_at: "2025-12-01T00:00:00Z",
  merge_commit_sha: "c".repeat(40),
  base: { ref: "main", repo: { full_name: "openclaw/openclaw" } },
};
const marker = "<!-- openclaw:prompt-change-guard -->";
const command = "/accept-and-approve-prompt-change";
const requestedAt = "2026-01-01T00:00:00Z";
const noticeFor = (head: string) => ({
  id: 4,
  user: { id: 3, login: "github-actions[bot]", type: "Bot" },
  created_at: requestedAt,
  updated_at: requestedAt,
  body: `${marker}\n<!-- openclaw:approval-request ${JSON.stringify({ head, base: "main" })} -->\nReview this revision.`,
});
const notice = noticeFor(headSha);
const acceptance = {
  id: 11,
  user: approver,
  html_url: "https://github.com/openclaw/openclaw/pull/7#issuecomment-11",
  body: command,
  created_at: "2026-01-01T00:01:00Z",
  updated_at: "2026-01-01T00:01:00Z",
};
const promptFile = { filename: "src/agents/system-prompt.ts", status: "modified" };
const commentEvent = {
  action: "created",
  issue: { number: 7, pull_request: {} },
  comment: acceptance,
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
  const root = tempDirs.make("prompt-change-guard-");
  const eventPath = path.join(root, "event.json");
  const logPath = path.join(root, "requests.jsonl");
  const fixturePath = path.join(root, "fixture.json");
  const files = options.files ?? [promptFile];
  const head = options.head ?? headSha;
  const pr = {
    ...pullRequest,
    changed_files: files.length,
    head: { ...pullRequest.head, sha: head },
  };
  const routes = {
    [`GET ${pullPath}`]: pr,
    [`GET /repos/openclaw/openclaw/commits/${head}/statuses`]: [],
    "GET /repos/openclaw/openclaw/pulls/152415": rollout,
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
  let scriptPath = path.resolve("scripts/github/prompt-change-guard.mjs");
  if (options.policy !== undefined) {
    // Load an edited policy from a separate trusted checkout copy.
    for (const source of [
      "scripts/github/prompt-change-guard.mjs",
      "scripts/github/dependency-manifests.mjs",
      "scripts/github/security-review-policy.mjs",
      "scripts/github/security-review-rollout.mjs",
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
    scriptPath = realpathSync(path.join(root, "scripts/github/prompt-change-guard.mjs"));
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
    .map(
      (line) =>
        JSON.parse(line) as {
          method: string;
          path?: string;
          body?: {
            state?: string;
            context?: string;
            description?: string;
            body?: string;
            labels?: string[];
          };
        },
    );
  const statusRequests = requests.filter((request) => request.path?.includes("/statuses/"));
  return {
    ...result,
    requests,
    statusRequests,
    statuses: statusRequests.map((request) => request.body?.state),
    labels: requests.flatMap((request) =>
      request.method === "POST" ? (request.body?.labels ?? []) : [],
    ),
    comment: requests.findLast(
      (request) =>
        (request.method === "POST" && request.path?.endsWith("/comments")) ||
        (request.method === "PATCH" && request.path?.includes("/issues/comments/")),
    )?.body?.body,
  };
}

function expectGuard(options: Options, statuses: string[], exitCode = 0) {
  const result = runGuard(options);
  expect(result.status, result.stderr).toBe(exitCode);
  expect(result.statuses).toEqual(statuses);
  return result;
}

describe("prompt change guard entry point", () => {
  it("blocks a prompt change that has no acceptance and asks for the command", () => {
    const result = expectGuard({ comments: [] }, ["pending", "pending"]);
    expect(
      result.statusRequests.every(
        (request) => request.body?.context === "openclaw/prompt-change-review",
      ),
    ).toBe(true);
    expect(result.statusRequests.at(-1)?.body?.description).toContain(
      "A maintainer must approve the current PR revision",
    );
    expect(result.comment).toContain("Maintainer prompt acceptance required");
    expect(result.comment).toContain("`src/agents/system-prompt.ts`");
    expect(result.comment).toContain(command);
    // The notice records the revision a later acceptance binds to.
    expect(result.comment).toContain(JSON.stringify({ head: headSha, base: "main" }));
    expect(result.labels).toEqual(["prompt-changed", "prompt-review-required"]);
  });

  it.each(["maintain", "admin"])(
    "accepts a current-revision command from a %s user",
    (approverRole) => {
      const result = expectGuard(
        { comments: [notice, acceptance], approverRole, event: commentEvent },
        ["pending", "success"],
      );
      expect(result.statusRequests.at(-1)?.body?.description).toBe(
        "PR #7: Prompt changes accepted by a maintainer",
      );
      expect(result.comment).toContain("Maintainer accepted prompt changes");
      expect(result.comment).toContain(`- Acceptance comment: ${acceptance.html_url}`);
      expect(result.labels).toEqual(["prompt-changed"]);
      expect(result.statusRequests.every((request) => request.path?.endsWith(headSha))).toBe(true);
    },
  );

  it.each<[string, Options]>([
    ["a write-only commenter", { comments: [notice, acceptance], approverRole: "write" }],
    ["a read-only commenter", { comments: [notice, acceptance], approverRole: "read" }],
    [
      "a commenter without repository access",
      {
        comments: [notice, acceptance],
        routes: {
          "GET /repos/openclaw/openclaw/collaborators/maintainer/permission": { httpError: 404 },
        },
      },
    ],
    [
      "a bot account",
      { comments: [notice, { ...acceptance, user: { ...approver, type: "Bot" } }] },
    ],
    [
      "a non-maintainer author accepting their own PR",
      { comments: [notice, { ...acceptance, user: author }] },
    ],
    [
      "another guard's command",
      { comments: [notice, { ...acceptance, body: "/allow-security-sensitive-change" }] },
    ],
    [
      "a command mixed with prose",
      { comments: [notice, { ...acceptance, body: `${command}\nLooks fine to me.` }] },
    ],
    ["a quoted command", { comments: [notice, { ...acceptance, body: `> ${command}` }] }],
    ["a command before the first notice", { comments: [acceptance] }],
    [
      "an edited older comment",
      { comments: [notice, { ...acceptance, updated_at: "2026-01-01T00:02:00Z" }] },
    ],
  ])("does not accept %s", (_name, options) => {
    const result = expectGuard(options, ["pending", "pending"]);
    expect(result.comment).toContain(command);
    expect(result.labels).toContain("prompt-review-required");
  });

  it.each(["maintain", "admin"])(
    "still requires an explicit command when a %s user authored the PR",
    (authorRole) => {
      const result = expectGuard({ authorRole }, ["pending", "pending"]);
      expect(result.comment).toContain("including on maintainer-authored PRs");
      expect(result.comment).not.toContain("informational");
    },
  );

  it("lets a maintainer author accept their own revision", () => {
    expectGuard(
      {
        authorRole: "maintain",
        comments: [notice, { ...acceptance, user: author }],
      },
      ["pending", "success"],
    );
  });

  it("requires a fresh acceptance after a new push changes the head", () => {
    // Accepted on the first head: the notice records that head.
    const accepted = runGuard({ comments: [notice, acceptance] });
    expect(accepted.statuses).toEqual(["pending", "success"]);
    const acceptedNotice = { ...notice, body: accepted.comment! };
    expect(acceptedNotice.body).toContain(`{"head":"${headSha}","base":"main"`);
    // A later push still changes prompt text. The old acceptance must not carry over.
    const pushed = runGuard({ head: nextHeadSha, comments: [acceptedNotice, acceptance] });
    expect(pushed.status, pushed.stderr).toBe(0);
    expect(pushed.statuses).toEqual(["pending", "pending"]);
    expect(pushed.statusRequests.every((request) => request.path?.endsWith(nextHeadSha))).toBe(
      true,
    );
    expect(pushed.comment).toContain(JSON.stringify({ head: nextHeadSha, base: "main" }));
    // Once the notice names the new head, a new command accepts it.
    const renewedNotice = {
      ...notice,
      body: pushed.comment!,
      updated_at: "2026-01-01T00:02:00Z",
    };
    const renewed = runGuard({
      head: nextHeadSha,
      comments: [
        renewedNotice,
        acceptance,
        {
          ...acceptance,
          id: 12,
          created_at: "2026-01-01T00:03:00Z",
          updated_at: "2026-01-01T00:03:00Z",
        },
      ],
    });
    expect(renewed.statuses).toEqual(["pending", "success"]);
  });

  it("revokes acceptance when the command comment is deleted", () => {
    const revoked = runGuard({
      comments: [notice],
      event: { ...commentEvent, action: "deleted" },
    });
    expect(revoked.status, revoked.stderr).toBe(0);
    expect(revoked.statuses).toEqual(["pending", "pending"]);
  });

  it("passes without a command or notice when no prompt file changed", () => {
    const result = expectGuard(
      {
        comments: [],
        files: [
          { filename: "src/utils.ts", status: "modified" },
          { filename: "src/agents/system-prompt.test.ts", status: "modified" },
          { filename: "docs/concepts/agent.md", status: "modified" },
        ],
      },
      ["pending", "success"],
    );
    expect(result.statusRequests.at(-1)?.body?.description).toBe(
      "PR #7: No prompt changes require acceptance",
    );
    expect(result.comment).toBeUndefined();
    expect(result.labels).toEqual([]);
  });

  it("clears an earlier notice once prompt changes are removed", () => {
    const result = expectGuard(
      {
        comments: [notice],
        files: [{ filename: "src/utils.ts", status: "modified" }],
        routes: {
          "GET /repos/openclaw/openclaw/issues/7/labels": [
            { name: "prompt-changed" },
            { name: "prompt-review-required" },
          ],
        },
      },
      ["pending", "success"],
    );
    expect(result.comment).toContain("Prompt change guard cleared");
    expect(
      result.requests
        .filter((request) => request.method === "DELETE")
        .map((request) => decodeURIComponent(request.path!.split("/").at(-1)!)),
    ).toEqual(["prompt-changed", "prompt-review-required"]);
  });

  it("fails closed when the policy has no prompt inventory", () => {
    const policy = readFileSync(".github/security-review-policy.yml", "utf8");
    const withoutPrompts = policy.replace(/\nprompts:\n[\s\S]*?\n(?=# Manifests)/u, "\n");
    expect(withoutPrompts).not.toContain("prompts:");
    const result = runGuard({ policy: withoutPrompts });
    expect(result.status).toBe(1);
    expect(result.statuses).toEqual(["failure"]);
    expect(result.stderr).toContain(
      "Invalid security-review-policy.yml: prompts must be a mapping",
    );
  });
});

describe("prompt change classification", () => {
  const { collectPromptChanges, collectSecuritySensitiveChanges } = loadSecurityReviewPolicy();

  it.each([
    "test/fixtures/agents/prompt-snapshots/system-prompt/fresh.txt",
    "test/fixtures/agents/prompt-snapshots/codex-runtime-happy-path/codex-dynamic-tools.telegram-direct.json",
    "src/agents/system-prompt.ts",
    "src/agents/system-prompt-policy-sections.ts",
    "src/agents/delegation-guidance.ts",
    "src/agents/ultra-orchestration.ts",
    "src/agents/subagents/spawn/subagent-system-prompt.ts",
    "src/agents/tool-description-presets.ts",
    "src/agents/bash-tools.descriptions.ts",
    "src/agents/model-profiles/gpt-5.yml",
    "src/agents/model-profiles/gpt-5.generated.ts",
    "extensions/openai/model-profiles/gpt-5.yml",
    "docs/reference/templates/AGENTS.md",
    "docs/reference/templates/roles/reviewer/SOUL.md",
    "extensions/telegram/src/agent-prompt.ts",
  ])("gates %s", (filename) => {
    const [change] = collectPromptChanges([filename]);
    expect(change).toMatchObject({ path: filename });
    expect(change?.reason.length).toBeGreaterThan(40);
  });

  it.each([
    "src/agents/system-prompt.test.ts",
    "src/agents/embedded-agent-runner/run/attempt-system-prompt.sandbox-info.test-support.ts",
    "src/agents/tools/web-search.ts",
    "src/agents/prompt-cache-keep-warm.ts",
    "src/cli/prompt.ts",
    "docs/concepts/system-prompt.md",
    "test/fixtures/agents/other.json",
  ])("does not gate %s", (filename) => {
    expect(collectPromptChanges([filename])).toEqual([]);
  });

  it("gates a rename away from a prompt path under its old name", () => {
    const changes = collectPromptChanges([
      {
        filename: "src/agents/old-text.ts",
        previous_filename: "src/agents/delegation-guidance.ts",
      },
    ]);
    expect(changes.map((change) => change.path)).toEqual(["src/agents/delegation-guidance.ts"]);
  });

  it("keeps prompt paths out of the sensitive product tier", () => {
    expect(
      collectSecuritySensitiveChanges([
        "src/agents/system-prompt.ts",
        "docs/reference/templates/AGENTS.md",
        "test/fixtures/agents/prompt-snapshots/system-prompt/fresh.txt",
      ]),
    ).toEqual([]);
  });

  it("matches at least one tracked file with every prompt pattern", () => {
    // A rename that strands a pattern silently drops coverage; keep the inventory live.
    const policy = parse(readFileSync(".github/security-review-policy.yml", "utf8")) as {
      prompts: { categories: Record<string, { paths: string[] }> };
    };
    const roots = ["docs/reference/templates", "extensions", "packages", "src", "test/fixtures"];
    const tracked = execFileSync("git", ["ls-files", "-z", "--", ...roots], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    })
      .split("\0")
      .filter(Boolean);
    // Expand alternatives so each `{a,b}` branch must also match a real file.
    const stranded = Object.values(policy.prompts.categories)
      .flatMap((category) => category.paths)
      .flatMap((pattern) => braceExpand(pattern))
      .filter((pattern) => {
        const matcher = new Minimatch(pattern, { dot: true, noext: true, nonegate: true });
        return !tracked.some(
          (filename) => matcher.match(filename) && collectPromptChanges([filename]).length > 0,
        );
      });
    expect(stranded).toEqual([]);
  });
});
