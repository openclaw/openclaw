import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  GITHUB_ERROR_BODY_MAX_BYTES,
  GITHUB_RESPONSE_BODY_MAX_BYTES,
  canAutoscrubPullRequest,
  createAutoscrubCommit,
  dependencyGuardCommentAuthors,
  githubApi,
  isAutoscrubbedDependencyComment,
  isDependencyGuardMarkerComment,
  isRemovalOnlyDependencyGraphChange,
  readBoundedGitHubErrorText,
  renderBlockedDependencyComment,
  renderClearedDependencyGuardComment,
  renderRemovalOnlyDependencyComment,
  shouldAutoscrubDependencyLockfiles,
} from "../../scripts/github/dependency-guard.mjs";
import { dependencyFieldChanges } from "../../scripts/github/dependency-manifests.mjs";
import { loadSecurityReviewPolicy } from "../../scripts/github/security-review-policy.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const headSha = "a".repeat(40);
const staleSha = "b".repeat(40);
const cleanupSha = "c".repeat(40);
const mergeBaseSha = "d".repeat(40);
const repoPath = "/repos/openclaw/openclaw";
const comparisonPath = `${repoPath}/compare/${staleSha}...${headSha}`;
const graphPath = `${repoPath}/dependency-graph/compare/${staleSha}...${headSha}`;
const statusPath = `${repoPath}/commits/${headSha}/statuses`;
const contentsPath = `${repoPath}/contents`;
const manifestPath = `${contentsPath}/package.json`;
const contributorPermission = `${repoPath}/collaborators/contributor/permission`;
const securityMembership = "/orgs/openclaw/teams/openclaw-secops/memberships";
const maintainerPermission = `${repoPath}/collaborators/maintainer/permission`;
const { isDependencyFile, isDependencyManifest, isPackageLockfile } = loadSecurityReviewPolicy();

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
function comparison(base = staleSha, mergeBase = base) {
  return { base_commit: { sha: base }, merge_base_commit: { sha: mergeBase } };
}
function contentFile(text: string) {
  return { type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") };
}
function manifestContent(version: string, test = "old") {
  return contentFile(JSON.stringify({ devDependencies: { example: version }, scripts: { test } }));
}
function afterTwoReads<T>(initial: T, latest: T) {
  return { responses: [initial, initial, latest] };
}
function changedDependencyFields(version: string, test: string) {
  return {
    optionalDependencies: { a: version },
    peerDependencies: { b: version },
    overrides: { c: version },
    packageManager: `pnpm@10.${version === "1" ? "0" : "1"}.0`,
    pnpm: { patchedDependencies: { d: `patches/d${version === "1" ? "" : "2"}.patch` } },
    scripts: { test },
  };
}
function connectionError(message = "terminated", code = "ECONNRESET", cause?: string) {
  return new TypeError(message, { cause: Object.assign(new Error(cause), { code }) });
}
function failedFetch(phase: string, error: Error, status?: number) {
  if (phase === "http") {
    return new Response("unicorn", { status, statusText: "Server Error" });
  }
  if (phase === "invalid-json") {
    return new Response("invalid JSON");
  }
  if (phase === "body") {
    return interruptedJsonResponse(error);
  }
  throw error;
}
function interruptedJsonResponse(error: Error) {
  let started = false;
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (!started) {
          started = true;
          controller.enqueue(new TextEncoder().encode('{"partial":'));
        } else {
          controller.error(error);
        }
      },
    }),
  );
}

const pullPath = `${repoPath}/pulls/7`;
const issuePath = `${repoPath}/issues/7`;
const pullRequest = {
  number: 7,
  state: "open",
  draft: false,
  created_at: "2026-01-01T00:00:00Z",
  changed_files: 1,
  user: { id: 1, login: "contributor", type: "User" },
  base: { ref: "main", sha: staleSha, repo: { id: 1, full_name: "openclaw/openclaw" } },
  head: { ref: "change", sha: headSha, repo: { id: 1, full_name: "openclaw/openclaw" } },
};
const approval = {
  id: 11,
  body: "/allow-dependencies-change",
  created_at: "2026-01-01T00:00:01Z",
  updated_at: "2026-01-01T00:00:01Z",
  html_url: "https://github.com/openclaw/openclaw/pull/7#issuecomment-11",
  user: { id: 2, login: "maintainer", type: "User" },
};
const approvalNotice = {
  id: 4,
  user: { login: "github-actions[bot]", type: "Bot" },
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  body: `<!-- openclaw:dependency-graph-guard -->\n<!-- openclaw:approval-request ${JSON.stringify({ head: headSha, base: "main", requestedAt: "2026-01-01T00:00:00Z" })} -->\n`,
};

function runDependencyGuard(
  routes: Record<string, unknown> = {},
  mode = "enforce",
  autoscrubToken: string | null = "fixture-autoscrub-token",
) {
  const dir = tempDirs.make("openclaw-dependency-guard-");
  const eventPath = path.join(dir, "event.json");
  const fixturePath = path.join(dir, "fixture.json");
  const logPath = path.join(dir, "requests.jsonl");
  const outputPath = path.join(dir, "output.txt");
  writeFileSync(outputPath, "");
  writeFileSync(
    eventPath,
    JSON.stringify({ repository: { default_branch: "main" }, pull_request: pullRequest }),
  );
  writeFileSync(logPath, "");
  writeFileSync(
    fixturePath,
    JSON.stringify({
      logPath,
      routes: {
        [`GET ${pullPath}`]: pullRequest,
        [`GET ${statusPath}`]: [],
        [`GET ${pullPath}/files`]: [{ filename: "pnpm-workspace.yaml" }],
        [`GET ${comparisonPath}`]: comparison(),
        [`GET ${contentsPath}/pnpm-lock.yaml`]: { httpError: 404 },
        [`GET ${issuePath}/comments`]: [],
        [`GET ${issuePath}/labels`]: [],
        [`GET ${contributorPermission}`]: { role_name: "write" },
        [`GET ${maintainerPermission}`]: { role_name: "admin" },
        [`GET ${securityMembership}/contributor`]: { httpError: 404 },
        [`GET ${securityMembership}/maintainer`]: { httpError: 404 },
        ...routes,
      },
    }),
  );
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      fileURLToPath(new URL("../fixtures/github-guard-fetch.mjs", import.meta.url)),
      fileURLToPath(new URL("../../scripts/github/dependency-guard.mjs", import.meta.url)),
    ],
    {
      encoding: "utf8",
      env: {
        GITHUB_TOKEN: "fixture-token",
        GH_APP_TOKEN: "fixture-members-token",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_REPOSITORY: "openclaw/openclaw",
        GITHUB_RUN_ID: "1",
        GITHUB_OUTPUT: outputPath,
        OPENCLAW_GUARD_TEST_FIXTURE: fixturePath,
        OPENCLAW_DEPENDENCY_GUARD_MODE: mode,
        ...(autoscrubToken ? { OPENCLAW_DEPENDENCY_GUARD_AUTOSCRUB_TOKEN: autoscrubToken } : {}),
      },
    },
  );
  const calls: Array<{
    method: string;
    path: string;
    body?: { state?: string; body?: string; variables?: { input?: unknown } };
  }> = readFileSync(logPath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  return {
    ...result,
    calls,
    output: readFileSync(outputPath, "utf8"),
    statuses: calls.filter((call) => call.path.includes("/statuses/")),
    writes: calls.filter((call) => call.path === "/graphql"),
  };
}
function expectGuard(
  result: ReturnType<typeof runDependencyGuard>,
  states: string[],
  status = 0,
  context: unknown = "",
) {
  expect(result.status, `${JSON.stringify(context)}: ${result.stderr}`).toBe(status);
  expect(result.statuses.map((call) => call.body?.state)).toEqual(states);
}
function expectGuardState(result: ReturnType<typeof runDependencyGuard>, state: string) {
  expect(result.status, result.stderr).toBe(0);
  expect(result.statuses.at(-1)?.body?.state).toBe(state);
}

describe("dependency guard script", () => {
  it("does not transfer command approval to a duplicate PR with the same head", () => {
    const result = runDependencyGuard({
      [`GET ${issuePath}/comments`]: [approvalNotice, approval],
      [`GET ${statusPath}`]: [
        {
          context: "openclaw/ci-gate",
          description: "PR #8: Security review has not completed",
          creator: { login: "github-actions[bot]", type: "Bot" },
        },
      ],
      "GET /repos/openclaw/openclaw/pulls/8": { ...pullRequest, number: 8 },
    });
    expect(result.status).toBe(1);
    expect(result.statuses.map((call) => call.body?.state)).toEqual(["pending", "failure"]);
  });

  it("requires current admin or SecOps authority for dependency approval", () => {
    const early = "2025-12-31T00:00:00Z";
    const securityCommand = "/allow-security-sensitive-change";
    const cases: Array<[string, string | null, boolean, Partial<typeof approval> | null, string?]> =
      [
        ["maintain", null, false, null, "MEMBER"],
        ["maintain", null, false, null, "COLLABORATOR"],
        ["admin", null, true, null],
        ["write", "active", true, null],
        ["write", "pending", false, null],
        ["maintain", null, false, {}],
        ["admin", null, true, {}],
        ["write", "active", true, {}],
        ["write", "pending", false, {}],
        ["write", null, false, {}],
        ["admin", null, false, { created_at: early, updated_at: early }],
        ["admin", null, false, { updated_at: "2026-01-01T00:00:02Z" }],
        ["admin", "active", false, { user: { ...approval.user, type: "Bot" } }],
        ["admin", null, false, { body: securityCommand }],
        ["admin", null, true, { body: `${securityCommand}\n${approval.body}` }],
      ];
    for (const [role, membership, allowed, overrides, association] of cases) {
      const author = overrides === null;
      const login = author ? "contributor" : "maintainer";
      const result = runDependencyGuard({
        [`GET ${pullPath}`]: { ...pullRequest, author_association: association },
        [`GET ${repoPath}/collaborators/${login}/permission`]: { role_name: role },
        [`GET ${securityMembership}/${login}`]: {
          expectedToken: "fixture-members-token",
          response: membership ? { state: membership } : { httpError: 404 },
        },
        [`POST ${repoPath}/statuses/${headSha}`]: {
          expectedToken: "fixture-token",
          response: {},
        },
        [`GET ${issuePath}/comments`]: author
          ? []
          : [approvalNotice, { ...approval, ...overrides }],
      });
      expectGuard(result, ["pending", allowed ? "success" : "pending"], 0, {
        role,
        membership,
        allowed,
        overrides,
        association,
      });
      if (author && allowed) {
        expect(result.stdout).toContain("informational");
        expect(result.stdout).toContain("- `pnpm-workspace.yaml`\n");
      } else {
        expect(result.stdout).toContain(
          allowed ? "Dependency graph changes approved" : "Dependency review required",
        );
        expect(result.stdout).toContain("<!-- openclaw:approval-request ");
      }
    }
  });

  it("allows Maintain authors to align existing release manifests alongside source changes", () => {
    const manifests = [
      "package.json",
      ...["ai", "gateway-client", "gateway-protocol"].map(
        (name) => `packages/${name}/package.json`,
      ),
      "extensions/example/package.json",
      "extensions/floor-only/package.json",
    ];
    const files = [...manifests, "src/example.ts"].map((filename) => ({ filename }));
    const routes: Record<string, unknown> = {
      [`GET ${pullPath}`]: { ...pullRequest, changed_files: files.length },
      [`GET ${pullPath}/files`]: files,
      [`GET ${contributorPermission}`]: { role_name: "maintain" },
      [`GET ${graphPath}`]: [],
    };
    for (const filename of manifests) {
      for (const [ref, version] of [
        [staleSha, "2026.11.5-beta.1"],
        [headSha, "2026.11.4"],
      ]) {
        routes[`GET ${contentsPath}/${filename}?ref=${ref}`] = contentFile(
          JSON.stringify({
            version: filename.includes("floor-only") ? "2026.10.4" : version,
            ...(filename.startsWith("extensions/")
              ? {
                  devDependencies: { openclaw: `>=${version}`, example: "1" },
                  peerDependencies: { openclaw: `>=${version}` },
                }
              : {}),
            description: ref === headSha ? "Updated metadata" : "Original metadata",
          }),
        );
      }
    }
    const result = runDependencyGuard(routes);
    expectGuard(result, ["pending", "success"]);
    expect(result.stdout).toContain("release-version alignment");
  });

  it("allows Maintain authors to update and remove existing dependencies with lockfiles", () => {
    const cases = [
      ...["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].map(
        (field) => ({ field, before: "^1.2.3", after: "~2.0.0-beta.1" }),
      ),
      {
        field: "dependencies",
        before: "npm:@example/package@^1.2.3",
        after: "npm:@example/package@2.0.0",
      },
      { field: "dependencies", before: "git+https://example.com/package.git", after: undefined },
    ];
    for (const { field, before, after } of cases) {
      const files = [{ filename: "package.json" }, { filename: "pnpm-lock.yaml" }];
      const result = runDependencyGuard({
        [`GET ${pullPath}`]: { ...pullRequest, changed_files: files.length },
        [`GET ${pullPath}/files`]: files,
        [`GET ${contributorPermission}`]: { role_name: "maintain" },
        [`GET ${manifestPath}?ref=${staleSha}`]: contentFile(
          JSON.stringify({ [field]: { example: before } }),
        ),
        [`GET ${manifestPath}?ref=${headSha}`]: contentFile(
          JSON.stringify(after === undefined ? {} : { [field]: { example: after } }),
        ),
        [`GET ${graphPath}`]: [{ change_type: "added", name: "new-transitive-package" }],
      });
      expectGuard(result, ["pending", "success"], 0, { field, before, after });
      expect(result.writes).toEqual([]);
      expect(result.calls.some((call) => call.path === `${contentsPath}/pnpm-lock.yaml`)).toBe(
        false,
      );
    }
  });

  it("allows Maintain authors to reuse a direct dependency from the merge base", () => {
    const cases: Array<{
      name: string;
      target?: string;
      field?: string;
      twoDocuments?: boolean;
      source?: string;
      version?: string;
      before?: string;
      move?: boolean;
      blob?: boolean;
      multiple?: boolean;
      added?: boolean;
      lockfile?: string;
    }> = [
      { name: "libdeflate reuse", target: "package.json", field: "devDependencies" },
      { name: "two-document lockfile", twoDocuments: true },
      { name: "development to runtime", target: "package.json", field: "dependencies" },
      { name: "root to plugin", target: "extensions/example/package.json", source: "." },
      { name: "semver update", version: "^0.2.0", field: "optionalDependencies" },
      { name: "same alias", before: "npm:@example/package@1", version: "npm:@example/package@2" },
      { name: "same manifest section move", source: ".", field: "peerDependencies", move: true },
      { name: "large lockfile blob", blob: true },
      { name: "shared source manifest", multiple: true },
      {
        name: "new action manifest and npm lockfile",
        target: ".github/actions/setup-verifier/package.json",
        source: ".",
        field: "dependencies",
        added: true,
        lockfile: ".github/actions/setup-verifier/package-lock.json",
      },
      {
        name: "new workspace manifest",
        target: "extensions/example/package.json",
        before: "workspace:*",
        version: "workspace:*",
        added: true,
      },
      ...["workspace:", "workspace:*", "workspace:^", "workspace:~", "workspace:^1.0.0"].map(
        (version) => ({
          name: `existing ${version} declaration`,
          target: "extensions/example/package.json",
          before: version,
          version,
        }),
      ),
    ];
    for (const test of cases) {
      const target = test.target ?? "package.json";
      const importer = test.source ?? "ui";
      const source = importer === "." ? "package.json" : `${importer}/package.json`;
      const base = { devDependencies: { libdeflate: test.before ?? "0.1.0", other: "1" } };
      const files = [
        { filename: target, status: test.added ? "added" : "modified" },
        { filename: test.lockfile ?? "pnpm-lock.yaml", status: test.added ? "added" : "modified" },
      ];
      let lockfile = JSON.stringify({
        importers: { [importer]: { devDependencies: { libdeflate: { specifier: "0.1.0" } } } },
      });
      if (test.twoDocuments) {
        lockfile = `---\nlockfileVersion: '9.0'\nimporters: {}\n---\n${lockfile}`;
      }
      const blob = `${repoPath}/git/blobs/${cleanupSha}`;
      const result = runDependencyGuard({
        [`GET ${pullPath}`]: { ...pullRequest, changed_files: files.length },
        [`GET ${pullPath}/files`]: files,
        [`GET ${contributorPermission}`]: { role_name: "maintain" },
        [`GET ${comparisonPath}`]: comparison(staleSha, mergeBaseSha),
        [`GET ${contentsPath}/${target}?ref=${mergeBaseSha}`]: test.added
          ? { httpError: 404 }
          : contentFile("{}"),
        [`GET ${contentsPath}/${source}?ref=${mergeBaseSha}`]: contentFile(JSON.stringify(base)),
        [`GET ${contentsPath}/${target}?ref=${headSha}`]: contentFile(
          JSON.stringify({
            ...(test.added ? { name: "test-runtime", version: "1.0.0", private: true } : {}),
            [test.field ?? "devDependencies"]: {
              libdeflate: test.version ?? "0.1.0",
              ...(test.multiple ? { other: "2" } : {}),
            },
          }),
        ),
        [`GET ${contentsPath}/pnpm-lock.yaml?ref=${mergeBaseSha}`]: test.blob
          ? { type: "file", encoding: "none", content: "", sha: cleanupSha }
          : contentFile(lockfile),
        [`GET ${blob}`]: contentFile(lockfile),
        [`GET ${graphPath}`]: [{ change_type: "added", name: "libdeflate" }],
      });
      expectGuard(result, ["pending", "success"], 0, test.name);
      expect(result.stdout).toContain("reuse of existing direct dependencies");
      expect(result.writes).toEqual([]);
      expect(result.calls.filter((call) => call.path === `${contentsPath}/${source}`)).toHaveLength(
        source === target ? 2 : 1,
      );
      if (test.move) {
        expect(result.calls.some((call) => call.path === `${contentsPath}/pnpm-lock.yaml`)).toBe(
          false,
        );
      }
    }
  });

  it("allows Maintain authors to add controlled-scope registry dependencies", () => {
    const name = "@openclaw/beam-clean-linux-x64";
    const cases: Array<{
      field?: string;
      packageName?: string;
      version?: string;
      target?: string;
      added?: boolean;
      root?: boolean;
    }> = [
      ...["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].map(
        (field) => ({ field }),
      ),
      { version: "^0.3.2" },
      { packageName: "cleaner", version: `npm:${name}@~0.3.2` },
      { target: "tools/runtime/package.json", added: true },
      { target: "extensions/beam/package.json", root: true, field: "optionalDependencies" },
    ];
    for (const test of cases) {
      const target = test.target ?? "package.json";
      const manifest = {
        ...(test.added ? { name: "runtime", version: "1.0.0", private: true } : {}),
        [test.field ?? "dependencies"]: { [test.packageName ?? name]: test.version ?? "0.3.2" },
      };
      const files = [
        { filename: target, status: test.added ? "added" : "modified" },
        { filename: "pnpm-lock.yaml", status: "modified" },
        ...(test.root ? [{ filename: "package.json", status: "modified" }] : []),
      ];
      const result = runDependencyGuard({
        [`GET ${pullPath}`]: { ...pullRequest, changed_files: files.length },
        [`GET ${pullPath}/files`]: files,
        [`GET ${contributorPermission}`]: { role_name: "maintain" },
        [`GET ${contentsPath}/${target}?ref=${staleSha}`]: test.added
          ? { httpError: 404 }
          : contentFile("{}"),
        [`GET ${contentsPath}/${target}?ref=${headSha}`]: contentFile(JSON.stringify(manifest)),
        ...(test.root
          ? {
              [`GET ${manifestPath}?ref=${staleSha}`]: contentFile("{}"),
              [`GET ${manifestPath}?ref=${headSha}`]: contentFile(JSON.stringify(manifest)),
            }
          : {}),
        [`GET ${graphPath}`]: [{ change_type: "added", name }],
      });
      expectGuard(result, ["pending", "success"], 0, test);
      expect(result.stdout).toContain("new `@openclaw/*` registry dependencies");
      expect(result.writes).toEqual([]);
      expect(result.calls.some((call) => call.path === `${contentsPath}/pnpm-lock.yaml`)).toBe(
        false,
      );
    }
  });

  it("keeps approval boundaries for new controlled-scope dependencies", () => {
    const name = "@openclaw/beam-clean-linux-x64";
    const cases: Array<{
      name: string;
      role?: string;
      packageName?: string;
      version?: string;
      extra?: boolean;
      protected?: boolean;
      before?: string;
    }> = [
      { name: "external author", role: "write" },
      { name: "mixed third-party addition", extra: true },
      { name: "lookalike scope", packageName: "@openclaw-other/cleaner" },
      { name: "outside-scope internal package", packageName: "acpx" },
      { name: "scoped alias to third party", version: "npm:third-party-cleaner@1" },
      { name: "aliased tag", version: `npm:${name}@latest` },
      ...["latest", "file:../cleaner", "git+https://example.com/cleaner.git", "workspace:*"].map(
        (version) => ({ name: version, version }),
      ),
      { name: "protected metadata", protected: true },
      { name: "existing alias source change", before: "npm:third-party-cleaner@1" },
    ];
    for (const test of cases) {
      const packageName = test.packageName ?? name;
      const result = runDependencyGuard({
        [`GET ${pullPath}`]: { ...pullRequest, changed_files: 2 },
        [`GET ${pullPath}/files`]: [
          { filename: "package.json", status: "modified" },
          { filename: "pnpm-lock.yaml", status: "modified" },
        ],
        [`GET ${contributorPermission}`]: { role_name: test.role ?? "maintain" },
        [`GET ${manifestPath}?ref=${staleSha}`]: contentFile(
          JSON.stringify(test.before ? { dependencies: { [packageName]: test.before } } : {}),
        ),
        [`GET ${manifestPath}?ref=${headSha}`]: contentFile(
          JSON.stringify({
            dependencies: {
              [packageName]: test.version ?? "0.3.2",
              ...(test.extra ? { "third-party-cleaner": "1" } : {}),
            },
            ...(test.protected ? { pnpm: { minimumReleaseAgeExclude: [name] } } : {}),
          }),
        ),
        [`GET ${graphPath}`]: [{ change_type: "added", name: packageName }],
      });
      expectGuard(result, ["pending", "pending"], 0, test.name);
      expect(result.writes).toEqual([]);
    }
  });

  it("keeps new manifest metadata separate from dependency and lockfile permission", () => {
    const target = "tools/runtime/package.json";
    for (const test of [
      {
        name: "initial metadata",
        head: { name: "test-runtime", version: "1.0.0", private: true },
        allowed: true,
      },
      {
        name: "metadata with a standalone lockfile",
        head: { name: "test-runtime", version: "1.0.0" },
        lockfile: true,
      },
      { name: "empty manifest with a standalone lockfile", head: {}, lockfile: true },
      { name: "protected settings", head: { name: "test-runtime", engines: { node: ">=22" } } },
      { name: "invalid manifest shape", head: [] },
      { name: "unreadable manifest", unreadable: true },
    ]) {
      const files = [
        { filename: target, status: "added" },
        { filename: "package.json", status: "modified" },
        ...(test.lockfile
          ? [{ filename: "tools/runtime/package-lock.json", status: "added" }]
          : []),
      ];
      const result = runDependencyGuard({
        [`GET ${pullPath}`]: { ...pullRequest, changed_files: files.length },
        [`GET ${pullPath}/files`]: files,
        [`GET ${contributorPermission}`]: { role_name: "maintain" },
        [`GET ${contentsPath}/${target}?ref=${staleSha}`]: { httpError: 404 },
        [`GET ${contentsPath}/${target}?ref=${headSha}`]: test.unreadable
          ? { type: "file" }
          : contentFile(JSON.stringify(test.head)),
        [`GET ${manifestPath}?ref=${staleSha}`]: contentFile(
          JSON.stringify({ version: "2026.11.4" }),
        ),
        [`GET ${manifestPath}?ref=${headSha}`]: contentFile(
          JSON.stringify({ version: "2026.11.5" }),
        ),
        [`GET ${graphPath}`]: [],
      });
      expectGuard(result, ["pending", test.allowed ? "success" : "pending"], 0, test.name);
      expect(result.writes).toEqual([]);
    }
  });

  it("does not treat transitive, unverified, or newly introduced dependencies as existing", () => {
    const base = { devDependencies: { libdeflate: "0.1.0" } };
    const index = {
      importers: { ui: { devDependencies: { libdeflate: { specifier: "0.1.0" } } } },
    };
    const cases: Array<{
      name: string;
      role?: string;
      commenter?: boolean;
      index?: object;
      source?: object | null;
      version?: string;
      extra?: boolean;
      policy?: boolean;
      added?: boolean;
      samePr?: boolean;
      missingTarget?: boolean;
      raw?: string;
    }> = [
      { name: "transitive only", index: { importers: {}, packages: { "libdeflate@0.1.0": {} } } },
      { name: "missing base declaration", source: {} },
      { name: "missing source manifest", source: null },
      { name: "new in head or advanced main only", index: { importers: {} } },
      {
        name: "different alias target",
        source: { devDependencies: { libdeflate: "npm:other@1" } },
      },
      { name: "changed to alias", version: "npm:other@1" },
      { name: "new tag", version: "latest" },
      { name: "new non-registry source", version: "git+https://example.com/package.git" },
      { name: "new workspace dependency", version: "workspace:*", source: {} },
      {
        name: "different workspace package name",
        version: "workspace:*",
        source: { devDependencies: { other: "workspace:*" } },
      },
      {
        name: "different workspace specifier",
        version: "workspace:^",
        source: { devDependencies: { libdeflate: "workspace:*" } },
      },
      { name: "registry to workspace", version: "workspace:*" },
      {
        name: "workspace to registry",
        source: { devDependencies: { libdeflate: "workspace:*" } },
      },
      {
        name: "external workspace author",
        role: "write",
        version: "workspace:*",
        source: { devDependencies: { libdeflate: "workspace:*" } },
      },
      ...[
        "file:../package",
        "link:../package",
        "git+https://example.com/package.git",
        "https://example.com/package.tgz",
        "workspace:../package",
        "workspace:other@*",
      ].map((version) => ({
        name: `unsupported source reuse: ${version}`,
        version,
        source: { devDependencies: { libdeflate: version } },
      })),
      { name: "external author", role: "write" },
      { name: "Maintain commenter", role: "write", commenter: true },
      { name: "new dependency alongside reuse", extra: true },
      { name: "age exception alongside reuse", policy: true },
      { name: "new manifest with a new dependency", added: true, extra: true },
      { name: "external new manifest", added: true, role: "write" },
      { name: "new manifest with an age exception", added: true, policy: true },
      { name: "new manifests cannot establish trust", added: true, source: null, samePr: true },
      { name: "unverifiable modified manifest", missingTarget: true },
      { name: "invalid lockfile", raw: "importers: [" },
      { name: "invalid document framing", raw: `---\n${JSON.stringify(index)}` },
      {
        name: "environment-only declaration",
        raw: `---\n${JSON.stringify(index)}\n---\nimporters: {}\n`,
      },
      { name: "duplicate lockfile key", raw: "importers: {}\nimporters: {}\n" },
    ];
    for (const test of cases) {
      const files = [
        { filename: "package.json", status: test.added ? "added" : "modified" },
        { filename: "pnpm-lock.yaml", status: "modified" },
        ...(test.samePr ? [{ filename: "ui/package.json", status: "added" }] : []),
        ...(test.policy ? [{ filename: "pnpm-workspace.yaml", status: "modified" }] : []),
      ];
      const result = runDependencyGuard({
        [`GET ${pullPath}`]: { ...pullRequest, changed_files: files.length },
        [`GET ${pullPath}/files`]: files,
        [`GET ${contributorPermission}`]: { role_name: test.role ?? "maintain" },
        [`GET ${comparisonPath}`]: comparison(staleSha, mergeBaseSha),
        [`GET ${manifestPath}?ref=${mergeBaseSha}`]:
          test.added || test.missingTarget ? { httpError: 404 } : contentFile("{}"),
        [`GET ${manifestPath}?ref=${headSha}`]: contentFile(
          JSON.stringify({
            devDependencies: {
              libdeflate: test.version ?? "0.1.0",
              ...(test.extra ? { added: "1" } : {}),
            },
          }),
        ),
        [`GET ${contentsPath}/pnpm-lock.yaml?ref=${mergeBaseSha}`]: contentFile(
          test.raw ?? JSON.stringify(test.index ?? index),
        ),
        [`GET ${contentsPath}/pnpm-lock.yaml?ref=${headSha}`]: contentFile(JSON.stringify(index)),
        [`GET ${contentsPath}/ui/package.json?ref=${mergeBaseSha}`]:
          test.source === null
            ? { httpError: 404 }
            : contentFile(JSON.stringify(test.source ?? base)),
        [`GET ${contentsPath}/ui/package.json?ref=${headSha}`]: contentFile(JSON.stringify(base)),
        [`GET ${contentsPath}/pnpm-workspace.yaml?ref=${mergeBaseSha}`]: contentFile(
          "minimumReleaseAge: 10080\n",
        ),
        [`GET ${contentsPath}/pnpm-workspace.yaml?ref=${headSha}`]: contentFile(
          "minimumReleaseAge: 10080\nminimumReleaseAgeExclude: [libdeflate]\n",
        ),
        [`GET ${graphPath}`]: [{ change_type: "added", name: "libdeflate" }],
        [`GET ${issuePath}/comments`]: test.commenter ? [approvalNotice, approval] : [],
        [`GET ${maintainerPermission}`]: { role_name: "maintain" },
      });
      expectGuard(result, ["pending", "pending"], 0, test.name);
    }
  });

  it("allows Maintain authors to update existing workspace override versions", () => {
    const selector = "@agentclientprotocol/codex-acp@2.3.0>@openai/codex";
    const removed = "patches/example.patch";
    for (const test of [
      { name: "Codex refresh", before: "0.178.0", after: "0.179.0", manifest: true },
      { name: "override only", before: "^1.0.0", after: "~2.0.0-beta.1" },
      { name: "same alias", before: "npm:@example/package@1", after: "npm:@example/package@2" },
      { name: "with patch removal", before: "1", after: "2", patch: true },
    ]) {
      const files = [
        { filename: "pnpm-workspace.yaml", status: "modified" },
        ...(test.manifest
          ? [
              { filename: "package.json", status: "modified" },
              { filename: "pnpm-lock.yaml", status: "modified" },
            ]
          : []),
        ...(test.patch ? [{ filename: removed, status: "removed" }] : []),
      ];
      const workspace = (version: string, patch = false) =>
        JSON.stringify({
          minimumReleaseAge: 10080,
          overrides: { [selector]: version, unchanged: "link:local" },
          ...(patch ? { patchedDependencies: { "example@1": removed } } : {}),
        });
      const result = runDependencyGuard({
        [`GET ${pullPath}`]: { ...pullRequest, changed_files: files.length },
        [`GET ${pullPath}/files`]: files,
        [`GET ${contributorPermission}`]: { role_name: "maintain" },
        [`GET ${comparisonPath}`]: comparison(staleSha, mergeBaseSha),
        [`GET ${contentsPath}/pnpm-workspace.yaml?ref=${mergeBaseSha}`]: contentFile(
          workspace(test.before, test.patch),
        ),
        [`GET ${contentsPath}/pnpm-workspace.yaml?ref=${headSha}`]: contentFile(
          workspace(test.after),
        ),
        [`GET ${manifestPath}?ref=${mergeBaseSha}`]: manifestContent(test.before),
        [`GET ${manifestPath}?ref=${headSha}`]: manifestContent(test.after),
      });
      expectGuard(result, ["pending", "success"], 0, test.name);
      expect(result.stdout).toContain("override version updates");
      if (test.patch) {
        expect(result.stdout).toContain(removed);
      }
      expect(result.writes).toEqual([]);
    }
  });

  it("keeps override additions, removals, source changes, and mixed policy edits gated", () => {
    const base = { minimumReleaseAge: 10080, overrides: { example: "1" } };
    const head = { ...base, overrides: { example: "2" } };
    const cases: Array<{
      name: string;
      role?: string;
      commenter?: boolean;
      base?: object;
      head?: object;
      manifest?: boolean;
    }> = [
      { name: "external author", role: "write" },
      { name: "Maintain commenter", role: "write", commenter: true },
      { name: "new override", head: { ...head, overrides: { ...head.overrides, added: "1" } } },
      { name: "removed override", head: { ...head, overrides: {} } },
      { name: "renamed selector", head: { ...head, overrides: { "parent>example": "2" } } },
      ...[
        "latest",
        "git+https://example.com/package.git",
        "file:../package",
        "npm:other@2",
        "-",
        "$example",
      ].map((version) => ({
        name: `source changed to ${version}`,
        head: { ...head, overrides: { example: version } },
      })),
      {
        name: "source changed from Git",
        base: { ...base, overrides: { example: "git+https://example.com/package.git" } },
      },
      {
        name: "alias target changed",
        base: { ...base, overrides: { example: "npm:original@1" } },
        head: { ...head, overrides: { example: "npm:replacement@2" } },
      },
      { name: "age policy", head: { ...head, minimumReleaseAge: 0 } },
      { name: "age exception", head: { ...head, minimumReleaseAgeExclude: ["example"] } },
      { name: "invalid mapping", head: { ...head, overrides: [] } },
      { name: "new declaration", manifest: true },
    ];
    for (const test of cases) {
      const files = [
        { filename: "pnpm-workspace.yaml", status: "modified" },
        { filename: "pnpm-lock.yaml", status: "modified" },
        ...(test.manifest ? [{ filename: "package.json", status: "modified" }] : []),
      ];
      const result = runDependencyGuard({
        [`GET ${pullPath}`]: { ...pullRequest, changed_files: files.length },
        [`GET ${pullPath}/files`]: files,
        [`GET ${contributorPermission}`]: { role_name: test.role ?? "maintain" },
        [`GET ${contentsPath}/pnpm-workspace.yaml?ref=${staleSha}`]: contentFile(
          JSON.stringify(test.base ?? base),
        ),
        [`GET ${contentsPath}/pnpm-workspace.yaml?ref=${headSha}`]: contentFile(
          JSON.stringify(test.head ?? head),
        ),
        [`GET ${manifestPath}?ref=${staleSha}`]: manifestContent("1"),
        [`GET ${manifestPath}?ref=${headSha}`]: contentFile(
          JSON.stringify({ devDependencies: { example: "2", added: "1" } }),
        ),
        [`GET ${issuePath}/comments`]: test.commenter ? [approvalNotice, approval] : [],
        [`GET ${maintainerPermission}`]: { role_name: "maintain" },
      });
      expectGuard(result, ["pending", "pending"], 0, test.name);
      expect(result.writes).toEqual([]);
    }
  });

  it("allows Maintain authors to maintain patches with or without workspace changes", () => {
    const patch = "patches/example.patch";
    const original = { "example@1": patch };
    for (const test of [
      { name: "registration added", base: {}, head: original },
      { name: "registration removed", base: original, head: {} },
      {
        name: "registration and patch renamed",
        base: original,
        head: { "example@2": "patches/renamed.patch" },
        extra: { filename: "patches/renamed.patch", previous_filename: patch, status: "renamed" },
        lockfile: true,
      },
      { name: "patch added", extra: { filename: patch, status: "added" } },
      {
        name: "patch edited with companion lockfile",
        extra: { filename: patch, status: "modified" },
        lockfile: true,
      },
      { name: "patch removed", extra: { filename: patch, status: "removed" } },
      { name: "patch documentation", extra: { filename: "patches/README.md", status: "modified" } },
    ]) {
      const files = [
        ...(test.head ? [{ filename: "pnpm-workspace.yaml", status: "modified" }] : []),
        ...(test.extra ? [test.extra] : []),
        ...(test.lockfile ? [{ filename: "pnpm-lock.yaml", status: "modified" }] : []),
      ];
      const workspace = (patches: object) =>
        contentFile(JSON.stringify({ minimumReleaseAge: 10080, patchedDependencies: patches }));
      const result = runDependencyGuard({
        [`GET ${pullPath}`]: { ...pullRequest, changed_files: files.length },
        [`GET ${pullPath}/files`]: files,
        [`GET ${contributorPermission}`]: { role_name: "maintain" },
        [`GET ${comparisonPath}`]: comparison(staleSha, mergeBaseSha),
        [`GET ${contentsPath}/pnpm-workspace.yaml?ref=${mergeBaseSha}`]: workspace(test.base ?? {}),
        [`GET ${contentsPath}/pnpm-workspace.yaml?ref=${headSha}`]: workspace(test.head ?? {}),
      });
      expectGuard(result, ["pending", "success"], 0, test.name);
      expect(result.stdout).toContain("patch changes");
      for (const file of files) {
        expect(result.stdout).toContain(file.filename);
      }
      expect(result.writes).toEqual([]);
    }
  });

  it("keeps approval requirements for external patches, unsupported registrations, and mixed policy changes", () => {
    const removed = "patches/example.patch";
    const retained = "patches/retained.patch";
    const base = {
      minimumReleaseAge: 10080,
      patchedDependencies: { "example@1.0.0": removed, "retained@1.0.0": retained },
    };
    const head = { ...base, patchedDependencies: { "retained@1.0.0": retained } };
    const workspaceFile = { filename: "pnpm-workspace.yaml", status: "modified" };
    const cases = [
      { name: "external author", role: "write" },
      { name: "Maintain commenter", role: "write", commenter: true },
      { name: "age policy", head: { ...head, minimumReleaseAge: 0 } },
      { name: "age exception", head: { ...head, minimumReleaseAgeExclude: ["example"] } },
      { name: "no registration changed", head: base },
      {
        name: "registration outside patches",
        head: { ...head, patchedDependencies: { "retained@1.0.0": "external.patch" } },
      },
      {
        name: "invalid registration",
        head: { ...head, patchedDependencies: { "retained@1.0.0": false } },
      },
      {
        name: "patch renamed to lockfile",
        extra: { filename: "nested/pnpm-lock.yaml", previous_filename: removed, status: "renamed" },
      },
      {
        name: "workspace renamed to patch",
        workspaceFilename: "patches/workspace.patch",
        workspacePrevious: "pnpm-workspace.yaml",
        workspaceStatus: "renamed",
      },
      { name: "invalid YAML", source: "patchedDependencies: [" },
      { name: "invalid patch mapping", head: { ...head, patchedDependencies: [] } },
      {
        name: "duplicate YAML key",
        source: `minimumReleaseAge: 10080\npatchedDependencies: {}\npatchedDependencies:\n  retained@1.0.0: ${retained}\n`,
      },
      {
        name: "aliased YAML",
        base: { ...base, overrides: { a: "1", b: "1" } },
        source: `minimumReleaseAge: 10080\noverrides:\n  a: &version '1'\n  b: *version\npatchedDependencies:\n  retained@1.0.0: ${retained}\n`,
      },
      { name: "deleted workspace", workspaceStatus: "removed" },
      { name: "renamed workspace", workspacePrevious: "old-pnpm-workspace.yaml" },
      { name: "new dependency", dependencyAdded: true },
    ];
    for (const test of cases) {
      const files = [
        {
          ...workspaceFile,
          filename: test.workspaceFilename ?? workspaceFile.filename,
          status: test.workspaceStatus ?? workspaceFile.status,
          previous_filename: test.workspacePrevious,
        },
        { filename: "pnpm-lock.yaml", status: "modified" },
        ...(test.extra ? [test.extra] : []),
        ...(test.dependencyAdded ? [{ filename: "package.json", status: "modified" }] : []),
      ];
      const result = runDependencyGuard({
        [`GET ${pullPath}`]: { ...pullRequest, changed_files: files.length },
        [`GET ${pullPath}/files`]: files,
        [`GET ${contributorPermission}`]: { role_name: test.role ?? "maintain" },
        [`GET ${contentsPath}/pnpm-workspace.yaml?ref=${staleSha}`]: contentFile(
          JSON.stringify(test.base ?? base),
        ),
        [`GET ${contentsPath}/pnpm-workspace.yaml?ref=${headSha}`]: contentFile(
          test.source ?? JSON.stringify(test.head ?? head),
        ),
        [`GET ${manifestPath}?ref=${staleSha}`]: manifestContent("1"),
        [`GET ${manifestPath}?ref=${headSha}`]: contentFile(
          JSON.stringify({ devDependencies: { example: "2", added: "1" } }),
        ),
        [`GET ${issuePath}/comments`]: test.commenter ? [approvalNotice, approval] : [],
        [`GET ${maintainerPermission}`]: { role_name: "maintain" },
      });
      expectGuard(result, ["pending", "pending"], 0, test.name);
      expect(result.writes).toEqual([]);
    }
  });

  it("requires admin or SecOps approval outside routine dependency updates", () => {
    const base = {
      version: "2026.11.4",
      peerDependencies: { openclaw: ">=2026.11.4", example: "1" },
    };
    const aligned = { ...base, version: "2026.11.5" };
    type Case = {
      name: string;
      filename?: string;
      head?: object | null;
      base?: object | null;
      previous_filename?: string;
      other?: string;
      otherStatus?: "added" | "removed" | "copied";
      role?: string;
      bot?: boolean;
      commenter?: boolean;
    };
    const cases: Case[] = [
      { name: "other package", filename: "packages/other/package.json" },
      { name: "nested extension", filename: "extensions/example/nested/package.json" },
      { name: "dependency added", head: { ...aligned, dependencies: { added: "1" } } },
      {
        name: "mixed update and addition",
        head: {
          ...aligned,
          peerDependencies: { ...base.peerDependencies, example: "2", added: "1" },
        },
      },
      {
        name: "openclaw source changed",
        head: {
          ...aligned,
          peerDependencies: { ...base.peerDependencies, openclaw: "npm:other@1" },
        },
      },
      {
        name: "existing workspace specifier changed",
        base: { ...base, peerDependencies: { example: "workspace:*" } },
        head: { ...aligned, peerDependencies: { example: "workspace:^" } },
      },
      { name: "openclaw floor added", base: { version: base.version } },
      { name: "non-release version", head: { ...aligned, version: "1.2.3" } },
      { name: "invalid old version", base: { ...base, version: "1.2.3" } },
      {
        name: "dependency policy changed",
        head: { ...aligned, pnpm: { minimumReleaseAgeExclude: ["example"] } },
      },
      ...[
        "latest",
        "git+https://example.com/package.git",
        "file:../package",
        "npm:registry@2.0.0",
      ].map((example) => ({
        name: `dependency source changed to ${example}`,
        head: { ...aligned, peerDependencies: { ...base.peerDependencies, example } },
      })),
      {
        name: "alias target changed",
        base: {
          ...base,
          peerDependencies: { ...base.peerDependencies, example: "npm:@example/original@1.0.0" },
        },
        head: {
          ...aligned,
          peerDependencies: { ...base.peerDependencies, example: "npm:@example/replacement@2.0.0" },
        },
      },
      { name: "added manifest", base: null },
      { name: "removed manifest", head: null },
      { name: "renamed manifest", previous_filename: "extensions/previous/package.json" },
      ...["pnpm-lock.yaml", "pnpm-workspace.yaml"].map((other) => ({
        name: other,
        other,
      })),
      { name: "other manifest alongside alignment", other: "packages/other/package.json" },
      ...(["removed", "copied"] as const).map((otherStatus) => ({
        name: `${otherStatus} metadata-only manifest alongside alignment`,
        other: "extensions/metadata/package.json",
        otherStatus,
      })),
      { name: "write author", role: "write" },
      { name: "bot author", bot: true },
      { name: "Maintain commenter", role: "write", commenter: true },
    ];
    for (const test of cases) {
      const filename = test.filename ?? "extensions/example/package.json";
      const files = [
        { filename, previous_filename: test.previous_filename },
        ...(test.other ? [{ filename: test.other, status: test.otherStatus }] : []),
      ];
      const manifest = (value: object | null) =>
        value === null ? { httpError: 404 } : contentFile(JSON.stringify(value));
      const result = runDependencyGuard({
        [`GET ${pullPath}`]: {
          ...pullRequest,
          changed_files: files.length,
          user: { ...pullRequest.user, type: test.bot ? "Bot" : "User" },
        },
        [`GET ${pullPath}/files`]: files,
        [`GET ${contributorPermission}`]: { role_name: test.role ?? "maintain" },
        [`GET ${contentsPath}/${test.previous_filename ?? filename}?ref=${staleSha}`]: manifest(
          test.base === undefined ? base : test.base,
        ),
        [`GET ${contentsPath}/${filename}?ref=${headSha}`]: manifest(
          test.head === undefined ? aligned : test.head,
        ),
        ...(test.other?.endsWith("package.json")
          ? {
              [`GET ${contentsPath}/${test.other}?ref=${staleSha}`]: manifest(
                test.otherStatus
                  ? test.otherStatus === "removed"
                    ? { private: true, type: "module" }
                    : null
                  : base,
              ),
              [`GET ${contentsPath}/${test.other}?ref=${headSha}`]: manifest(
                test.otherStatus
                  ? test.otherStatus === "removed"
                    ? null
                    : { private: true, type: "module" }
                  : aligned,
              ),
            }
          : {}),
        [`GET ${graphPath}`]: [],
        [`GET ${issuePath}/comments`]: test.commenter ? [approvalNotice, approval] : [],
        [`GET ${maintainerPermission}`]: { role_name: "maintain" },
      });
      expectGuard(result, ["pending", "pending"], 0, test.name);
    }
  });

  it("rechecks a command comment before publishing dependency success", () => {
    const result = runDependencyGuard({
      [`GET ${issuePath}/comments`]: afterTwoReads([approvalNotice, approval], [approvalNotice]),
    });
    expectGuardState(result, "pending");
    expect(result.stdout).toContain("Dependency review required");
  });

  it("requires review for renamed protected files and preserves lockfile artifacts", () => {
    const manifest = contentFile(JSON.stringify({ dependencies: { example: "1" } }));
    const cases: Array<[string, string, string?, boolean?]> = [
      ["archived.patch", "patches/package.patch", "patches/package.patch"],
      [
        "extensions/new/package.json",
        "extensions/old/package.json",
        "- `extensions/old/package.json`\n- `extensions/new/package.json`\n",
      ],
      ["fixtures/old-lockfile.txt", "pnpm-lock.yaml", undefined, true],
    ];
    for (const [filename, previous_filename, notice, detect] of cases) {
      const fixture: Record<string, unknown> = {
        [`GET ${pullPath}/files`]: [{ filename, previous_filename }],
      };
      if (previous_filename.endsWith("package.json") || detect) {
        fixture[`GET ${graphPath}`] = [
          { change_type: "removed", name: "example", manifest: previous_filename },
        ];
      }
      if (previous_filename.endsWith("package.json")) {
        for (const file of [filename, previous_filename]) {
          fixture[`GET ${contentsPath}/${file}`] = manifest;
        }
      }
      if (detect) {
        const detection = runDependencyGuard(fixture, "detect");
        expect(detection.status, detection.stderr).toBe(0);
        expect(detection.output).toBe("autoscrub=false\n");
        expect(detection.writes).toEqual([]);
      }
      const result = runDependencyGuard(fixture);
      expectGuardState(result, "pending");
      if (notice) {
        expect(result.stdout).toContain(notice);
      }
    }
  });

  it("evaluates manifest changes against the PR merge base", () => {
    const cases = [
      { role: "write", headVersion: "1", expected: "success", notice: false },
      { role: "admin", headVersion: "1", expected: "success", notice: false },
      { role: "write", headVersion: "2", expected: "pending", notice: true },
    ];
    for (const { role, headVersion, expected, notice } of cases) {
      const result = runDependencyGuard({
        [`GET ${pullPath}/files`]: [{ filename: "package.json" }],
        [`GET ${comparisonPath}`]: comparison(staleSha, mergeBaseSha),
        [`GET ${manifestPath}?ref=${mergeBaseSha}`]: manifestContent("1"),
        [`GET ${manifestPath}?ref=${headSha}`]: manifestContent(headVersion, "new"),
        [`GET ${graphPath}`]: [],
        [`GET ${contributorPermission}`]: { role_name: role },
      });
      expectGuardState(result, expected);
      expect(result.calls.some((call) => call.body?.body)).toBe(notice);
      if (notice) {
        expect(result.stdout).toContain("/allow-dependencies-change");
      }
    }
  });

  it("still detects added and removed manifests", () => {
    const cases = ["added", "removed"];
    for (const status of cases) {
      const content = contentFile(JSON.stringify({ dependencies: { example: "1" } }));
      const result = runDependencyGuard({
        [`GET ${pullPath}/files`]: [{ filename: "package.json", status }],
        [`GET ${manifestPath}?ref=${staleSha}`]: status === "added" ? { httpError: 404 } : content,
        [`GET ${manifestPath}?ref=${headSha}`]: status === "removed" ? { httpError: 404 } : content,
        [`GET ${graphPath}`]: [],
      });
      expectGuardState(result, "pending");
      expect(result.stdout).toContain("/allow-dependencies-change");
    }
  });

  it("fails closed when the manifest merge base is invalid", () => {
    const cases = [comparison(headSha, mergeBaseSha), comparison(staleSha, "invalid")];
    for (const invalidComparison of cases) {
      const result = runDependencyGuard({
        [`GET ${pullPath}/files`]: [{ filename: "package.json" }],
        [`GET ${comparisonPath}`]: invalidComparison,
      });
      expectGuard(result, ["pending", "failure"], 1);
      expect(result.stderr).toContain("merge base");
      expect(result.writes).toEqual([]);
    }
  });

  it("preserves autoscrub authority and reports rejected cleanup writes", () => {
    for (const outcome of ["cleanup", "late-approval", "write-error", "head-changed"]) {
      const lateApproval = outcome === "late-approval";
      const writeError = outcome === "write-error";
      const headChanged = outcome === "head-changed";
      const result = runDependencyGuard(
        {
          [`GET ${pullPath}`]: afterTwoReads(
            pullRequest,
            headChanged
              ? { ...pullRequest, head: { ...pullRequest.head, sha: staleSha } }
              : pullRequest,
          ),
          [`GET ${pullPath}/files`]: [{ filename: "pnpm-lock.yaml" }],
          [`GET ${issuePath}/comments`]: afterTwoReads(
            [approvalNotice],
            lateApproval ? [approvalNotice, approval] : [approvalNotice],
          ),
          [`GET ${graphPath}`]: [],
          [`GET ${contentsPath}/pnpm-lock.yaml`]: contentFile("base lockfile"),
          "POST /graphql": writeError
            ? { httpError: 403 }
            : { data: { createCommitOnBranch: { commit: { oid: staleSha } } } },
        },
        "autoscrub",
      );
      expectGuard(result, writeError ? ["pending", "failure"] : ["pending"], writeError ? 1 : 0);
      if (writeError) {
        expect(result.stderr).toContain("Fixture API failure");
        expect(result.stdout).toContain(
          "Auto-scrub was attempted, but GitHub rejected the cleanup commit",
        );
      }
      const { writes } = result;
      expect(writes).toHaveLength(lateApproval || headChanged ? 0 : 1);
      if (headChanged) {
        expect(result.stdout).toContain("Superseded");
        expect(result.calls.some((call) => call.body?.body)).toBe(false);
        expect(result.stderr).not.toContain("Autoscrub failed");
      }
      if (!lateApproval && !headChanged) {
        expect(writes[0]?.body?.variables?.input).toMatchObject({
          expectedHeadOid: headSha,
          fileChanges: {
            additions: [
              { path: "pnpm-lock.yaml", contents: Buffer.from("base lockfile").toString("base64") },
            ],
          },
        });
      }
    }
  });

  it("restores modified, deleted, and added lockfiles from the PR merge base after main advances", () => {
    const content = contentFile;
    const result = runDependencyGuard(
      {
        [`GET ${pullPath}`]: { ...pullRequest, changed_files: 4 },
        [`GET ${pullPath}/files`]: [
          { filename: "pnpm-lock.yaml", status: "modified" },
          { filename: "tools/package-lock.json", status: "removed" },
          { filename: "new/package-lock.json", status: "added" },
          { filename: "README.md", status: "modified" },
        ],
        [`GET ${comparisonPath}`]: comparison(staleSha, mergeBaseSha),
        [`GET ${graphPath}`]: [],
        [`GET ${contentsPath}/pnpm-lock.yaml?ref=${mergeBaseSha}`]: content("original lockfile"),
        [`GET ${contentsPath}/tools/package-lock.json?ref=${mergeBaseSha}`]: content(
          "original nested lockfile",
        ),
        [`GET ${contentsPath}/new/package-lock.json?ref=${mergeBaseSha}`]: {
          httpError: 404,
        },
        "POST /graphql": { data: { createCommitOnBranch: { commit: { oid: cleanupSha } } } },
      },
      "autoscrub",
    );
    expect(result.status, result.stderr).toBe(0);
    const { writes } = result;
    expect(writes).toHaveLength(1);
    expect(writes[0]?.body?.variables?.input).toEqual({
      branch: { repositoryNameWithOwner: "openclaw/openclaw", branchName: "change" },
      expectedHeadOid: headSha,
      fileChanges: {
        additions: [
          { path: "pnpm-lock.yaml", contents: content("original lockfile").content },
          {
            path: "tools/package-lock.json",
            contents: content("original nested lockfile").content,
          },
        ],
        deletions: [{ path: "new/package-lock.json" }],
      },
      message: { headline: "chore: remove dependency lockfile change" },
    });
    expect(result.stdout).toContain(`Merge base: \`${mergeBaseSha}\``);
    expect(result.stdout).not.toContain("Verification result:");
    expect(isAutoscrubbedDependencyComment({ body: result.stdout })).toBe(true);
  });

  it("keeps dependency approval required when an editable fork has no autoscrub token", () => {
    const routes = {
      [`GET ${pullPath}`]: {
        ...pullRequest,
        maintainer_can_modify: true,
        head: { ...pullRequest.head, repo: { id: 2, full_name: "contributor/openclaw" } },
      },
      [`GET ${pullPath}/files`]: [{ filename: "pnpm-lock.yaml" }],
      [`GET ${graphPath}`]: [],
    };
    const autoscrub = runDependencyGuard(routes, "autoscrub", null);
    expectGuard(autoscrub, ["pending"]);
    expect(autoscrub.writes).toEqual([]);
    const notice = autoscrub.calls.find(
      (call) => call.path === `${issuePath}/comments` && call.method === "POST",
    );
    expect(notice?.body?.body).toContain("Automatic lockfile cleanup is best effort.");
    expect(notice?.body?.body).toContain("/allow-dependencies-change");
    expect(notice?.body?.body).toContain("git restore");

    const enforcement = runDependencyGuard(routes, "enforce", null);
    expectGuardState(enforcement, "pending");
    expect(enforcement.stdout).toContain("/allow-dependencies-change");
    expect(enforcement.stdout).toContain("Automatic lockfile cleanup is best effort.");
  });

  it("detects dependency guard file surfaces", () => {
    expect(isDependencyFile("pnpm-lock.yaml")).toBe(true);
    expect(isDependencyFile("package.json")).toBe(false);
    expect(isDependencyFile("ui/package.json")).toBe(false);
    expect(isDependencyFile("packages/core/package.json")).toBe(false);
    expect(isDependencyFile("qa/convex-credential-broker/package.json")).toBe(false);
    expect(isDependencyFile("package-lock.json")).toBe(true);
    expect(isDependencyFile("tools/nested/pnpm-lock.yaml")).toBe(true);
    expect(isDependencyFile("src/index.ts")).toBe(false);
    expect(isPackageLockfile("pnpm-lock.yaml")).toBe(true);
    expect(isPackageLockfile("package-lock.json")).toBe(true);
    expect(isPackageLockfile("package.json")).toBe(false);
  });

  it("compares package manifest fields that can affect dependency resolution", () => {
    expect(isDependencyManifest("package.json")).toBe(true);
    expect(isDependencyManifest("extensions/slack/package.json")).toBe(true);
    expect(isDependencyManifest("qa/convex-credential-broker/package.json")).toBe(true);
    expect(isDependencyManifest("src/index.ts")).toBe(false);
    expect(
      dependencyFieldChanges(
        { dependencies: { a: "1" }, devDependencies: { b: "1" } },
        { dependencies: { a: "2" }, devDependencies: { b: "1", c: "1" } },
      ),
    ).toEqual(["dependencies", "devDependencies"]);
    expect(
      dependencyFieldChanges(
        changedDependencyFields("1", "old"),
        changedDependencyFields("2", "new"),
      ),
    ).toEqual(["optionalDependencies", "peerDependencies", "overrides", "packageManager", "pnpm"]);
  });

  it("allows only dependency graph removals without approval", () => {
    const cases: Array<[string[], boolean]> = [
      [["removed", "removed"], true],
      [["removed", "added"], false],
      [[], false],
    ];
    for (const [changes, expected] of cases) {
      const graph = changes.map((change_type) => ({ change_type }));
      expect(isRemovalOnlyDependencyGraphChange(graph)).toBe(expected);
    }
  });

  it("renders dependency removals as informational", () => {
    const body = renderRemovalOnlyDependencyComment({
      dependencyGraphChanges: [
        {
          change_type: "removed",
          manifest: "extensions/example/package.json",
          name: "example-dependency",
        },
      ],
      headSha,
    });

    expect(body).toContain("Dependency removals noted");
    expect(body).toContain("does not require additional admin or SecOps approval");
    expect(body).toContain("Removed `example-dependency`");
    expect(body).toContain("`extensions/example/package.json`");
    expect(body).toContain(headSha);
    expect(body).not.toContain("changes are blocked");
  });

  it("trusts only configured dependency guard marker comment authors", () => {
    const marker = "<!-- openclaw:dependency-graph-guard -->";
    const trustedAuthors = dependencyGuardCommentAuthors(
      "github-actions[bot], openclaw-autoscrub[bot]",
    );
    expect(dependencyGuardCommentAuthors(undefined)).toEqual(new Set(["github-actions[bot]"]));
    const cases: Array<[string, string, boolean]> = [
      ["openclaw-autoscrub[bot]", marker, true],
      ["contributor", marker, false],
      ["github-actions[bot]", "no marker", false],
    ];
    for (const [login, body, expected] of cases) {
      expect(
        isDependencyGuardMarkerComment({ body, user: { login } }, marker, trustedAuthors),
      ).toBe(expected);
    }
  });

  it("renders blocked cleanup guidance and shell-quotes PR-controlled paths", () => {
    type BlockedOptions = Partial<Parameters<typeof renderBlockedDependencyComment>[0]>;
    const cases: Array<[BlockedOptions, string[]]> = [
      [
        {
          baseBranch: "release/canary branch",
          lockfileChanges: [
            "dir with spaces/pnpm-lock.yaml",
            "safe/quote'$(touch bad);/package-lock.json",
          ],
        },
        [
          "git restore --source=\"$(git merge-base HEAD FETCH_HEAD)\" --staged --worktree -- 'dir with spaces/pnpm-lock.yaml' 'safe/quote'\\''$(touch bad);/package-lock.json'",
        ],
      ],
      [
        {
          autoscrubStatus: {
            kind: "blocked-by-dependency-manifest-fields",
            changes: [{ path: "package.json", fields: ["dependencies"] }],
          },
        },
        [
          "changes package manifest dependency graph fields",
          "- `package.json`\n",
          "Dependency graph changes require maintainer review",
        ],
      ],
      [
        {
          autoscrubStatus: {
            kind: "blocked-by-other-dependency-files",
            files: ["patches/example.patch", "pnpm-workspace.yaml"],
          },
        },
        [
          "also changes dependency-related files",
          "`patches/example.patch`",
          "`pnpm-workspace.yaml`",
        ],
      ],
    ];
    for (const [options, expected] of cases) {
      const body = renderBlockedDependencyComment({
        baseRepository: "openclaw/openclaw",
        baseBranch: "main",
        headSha,
        lockfileChanges: ["pnpm-lock.yaml"],
        dependencyManifestChanges: [],
        ...options,
      });
      for (const text of expected) {
        expect(body).toContain(text);
      }
    }
  });

  it("autoscrubs only lockfile changes with no dependency manifest changes", () => {
    const cases: Array<[string[], string[], Array<{ path: string; fields: string[] }>, boolean]> = [
      [["pnpm-lock.yaml"], ["pnpm-lock.yaml"], [], true],
      [
        ["pnpm-lock.yaml"],
        ["pnpm-lock.yaml"],
        [{ path: "package.json", fields: ["dependencies"] }],
        false,
      ],
      [[], [], [], false],
      [["pnpm-lock.yaml", "patches/example.patch"], ["pnpm-lock.yaml"], [], false],
    ];
    for (const [dependencyFiles, lockfileChanges, dependencyManifestChanges, expected] of cases) {
      expect(
        shouldAutoscrubDependencyLockfiles({
          dependencyFiles,
          lockfileChanges,
          dependencyManifestChanges,
        }),
      ).toBe(expected);
    }
  });

  it("attempts autoscrub on PR branches maintainers can modify", () => {
    const cases: Array<[string, boolean | undefined, boolean]> = [
      ["openclaw/openclaw", undefined, true],
      ["external/openclaw", undefined, false],
      ["external/openclaw", true, true],
    ];
    for (const [full_name, maintainer_can_modify, expected] of cases) {
      expect(
        canAutoscrubPullRequest({
          owner: "openclaw",
          repo: "openclaw",
          pullRequest: {
            maintainer_can_modify,
            head: { ref: "contributor/change", repo: { full_name }, sha: headSha },
          },
        }),
      ).toBe(expected);
    }
  });

  it("reads base lockfiles with the base API before writing autoscrub commits", async () => {
    const calls: Array<{ api: string; path: string; variables?: unknown }> = [];
    const baseApi = {
      request: async (requestPath: string) => {
        calls.push({ api: "base", path: requestPath });
        if (requestPath.includes("/compare/")) {
          return comparison(staleSha, mergeBaseSha);
        }
        if (requestPath.includes("/contents/pnpm-lock.yaml?")) {
          return { ...contentFile("base lockfile"), sha: "base-file" };
        }
        throw new Error(`unexpected base request: ${requestPath}`);
      },
    };
    const writeApi = {
      graphql: async (_query: string, variables: unknown) => {
        calls.push({ api: "write", path: "graphql", variables });
        return { createCommitOnBranch: { commit: { oid: staleSha } } };
      },
    };

    const autoscrubPullRequest = pullRequest;
    const guard = {
      owner: "openclaw",
      repo: "openclaw",
      pullRequest: autoscrubPullRequest,
      pullPath,
      issuePath,
      commentMarker: "<!-- openclaw:dependency-graph-guard -->",
      approvalCommand: "/allow-dependencies-change",
      membershipApi: {
        request: async (requestPath: string) => {
          expect(requestPath).toBe(`${securityMembership}/contributor`);
          throw Object.assign(new Error("Not a SecOps member"), { status: 404 });
        },
      },
      api: {
        request: async (requestPath: string) =>
          requestPath.endsWith("/permission") ? { role_name: "read" } : autoscrubPullRequest,
        paginate: async (requestPath: string) => {
          if (requestPath === `${issuePath}/comments`) {
            return [];
          }
          throw new Error(`unexpected guard request: ${requestPath}`);
        },
      },
    };
    const commit = await createAutoscrubCommit(
      { baseApi, writeApi, guard },
      {
        owner: "openclaw",
        repo: "openclaw",
        pullRequest: autoscrubPullRequest,
        lockfileChanges: ["pnpm-lock.yaml"],
        targetRepository: { owner: "contributor", repo: "openclaw" },
      },
    );

    expect(commit).toEqual({ sha: staleSha, mergeBaseSha });
    expect(calls.map((call) => `${call.api}:${call.path}`)).toEqual([
      `base:${comparisonPath}?per_page=1&page=2`,
      `base:/repos/openclaw/openclaw/contents/pnpm-lock.yaml?ref=${mergeBaseSha}`,
      "write:graphql",
    ]);
    expect(calls[2]?.variables).toMatchObject({
      input: {
        branch: {
          repositoryNameWithOwner: "contributor/openclaw",
          branchName: "change",
        },
        expectedHeadOid: headSha,
        fileChanges: {
          additions: [
            {
              contents: Buffer.from("base lockfile").toString("base64"),
              path: "pnpm-lock.yaml",
            },
          ],
          deletions: [],
        },
      },
    });
  });

  it("renders a cleared guard comment that preserves approval freshness", () => {
    const body = renderClearedDependencyGuardComment({ headSha });

    expect(body).toContain("<!-- openclaw:dependency-graph-guard -->");
    expect(body).toContain("Dependency graph guard cleared");
    expect(body).toContain(headSha);
    expect(body).toContain(
      "requires an admin or SecOps member’s `/allow-dependencies-change` comment",
    );
  });

  it("bounds GitHub response bodies while preserving error status", async () => {
    for (const kind of ["error-header", "error-stream", "success"]) {
      const limit = kind === "success" ? 64 : GITHUB_ERROR_BODY_MAX_BYTES;
      const response =
        kind === "error-stream"
          ? new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new Uint8Array(limit + 1));
                  controller.close();
                },
              }),
              { status: 403, statusText: "Forbidden" },
            )
          : new Response(kind === "error-header" ? "ignored" : "x".repeat(limit + 1), {
              headers: { "content-length": String(limit + 1) },
            });
      if (kind === "error-header") {
        await expect(readBoundedGitHubErrorText(response)).rejects.toThrow(
          `GitHub error response body exceeded ${limit} bytes`,
        );
        continue;
      }
      const request = githubApi("token", {
        responseMaxBodyBytes: limit,
        fetchImpl: async () => response,
      }).request("/repos/openclaw/openclaw");
      if (kind === "error-stream") {
        await expect(request).rejects.toMatchObject({
          message: `GitHub API GET /repos/openclaw/openclaw failed: 403 Forbidden: GitHub error response body exceeded ${limit} bytes`,
          status: 403,
        });
      } else {
        await expect(request).rejects.toThrow("GitHub response body exceeded 64 bytes");
        expect(GITHUB_RESPONSE_BODY_MAX_BYTES).toBeGreaterThan(64);
      }
    }
  });

  it("retries transient reads within one connection, HTTP, and body budget", async () => {
    const cases: Array<[method: string, phase: string, failure: number | string]> = [
      ["GET", "http", 500],
      ["HEAD", "http", 500],
      ["GET", "connection", "ECONNRESET"],
      ["GET", "body", "UND_ERR_SOCKET"],
      ["GET", "budget", "ECONNRESET"],
    ];
    for (const [method, phase, failure] of cases) {
      const error = connectionError(
        "terminated",
        String(failure),
        phase === "budget" ? "connection reset" : undefined,
      );
      const fetchImpl = vi
        .fn<typeof fetch>()
        .mockImplementationOnce(async () =>
          failedFetch(phase, error, typeof failure === "number" ? failure : undefined),
        );
      const responseBody = phase === "http" ? { ok: true } : { complete: true };
      if (phase === "budget") {
        fetchImpl
          .mockResolvedValueOnce(new Response(null, { status: 503 }))
          .mockImplementation(async () => interruptedJsonResponse(error));
      } else {
        fetchImpl.mockResolvedValueOnce(
          method === "HEAD" ? new Response(null, { status: 204 }) : Response.json(responseBody),
        );
      }
      const request = githubApi("token", {
        fetchImpl,
        retryDelaysMs: phase === "budget" ? [0, 0, 0] : [0],
      }).request(phase === "http" ? "/repos/openclaw/openclaw/pulls/1/files" : pullPath, {
        method,
      });
      if (phase === "budget") {
        await expect(request).rejects.toMatchObject({
          message: expect.stringContaining(`GitHub API GET ${pullPath} failed: ECONNRESET`),
          cause: error,
        });
      } else {
        await expect(request).resolves.toEqual(method === "HEAD" ? null : responseBody);
      }
      expect(fetchImpl).toHaveBeenCalledTimes(phase === "budget" ? 4 : 2);
    }
  });

  it("never replays writes, aborted requests, or non-transient failures", async () => {
    type FailureOptions = {
      status?: number;
      code?: string;
      error?: Error;
      abort?: boolean;
      matchMessage?: boolean;
    };
    const reset = { code: "ECONNRESET", matchMessage: true };
    const aborted = { code: "ECONNRESET", abort: true };
    const certificate = connectionError("fetch failed", "CERT_HAS_EXPIRED", "certificate expired");
    const cases: Array<[string, string, FailureOptions?]> = [
      ["POST", "http", { status: 500 }],
      ["POST", "body", { code: "UND_ERR_SOCKET", matchMessage: true }],
      ["GET", "invalid-json"],
      ["GET", "body", { error: new Error("unknown stream error") }],
      ["POST", "connection", reset],
      ["GET", "connection", { error: new DOMException("aborted", "AbortError") }],
      ["GET", "connection", { error: certificate }],
      ["GET", "connection", { error: new TypeError("invalid request") }],
      ["GET", "connection", aborted],
      ["GET", "body", aborted],
    ];
    for (const [method, phase, options = {}] of cases) {
      const { status, code, error: suppliedError, abort, matchMessage } = options;
      const controller = new AbortController();
      const error =
        suppliedError ??
        connectionError(
          phase === "body" && !abort ? "terminated" : "fetch failed",
          code,
          abort || phase === "body" ? undefined : "connection reset",
        );
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => {
        if (abort) {
          controller.abort(error);
        }
        return failedFetch(phase, error, status);
      });
      const requestPath =
        abort || method === "GET"
          ? pullPath
          : phase === "http"
            ? "/repos/openclaw/openclaw/issues/1/comments"
            : issuePath;
      const request = githubApi("token", {
        fetchImpl,
        ...(phase === "http" ? { retryDelaysMs: [0] } : {}),
      }).request(requestPath, {
        method,
        ...(abort ? { signal: controller.signal } : method === "GET" ? {} : { body: "{}" }),
      });
      if (phase === "http") {
        await expect(request).rejects.toMatchObject({
          status,
          message: `GitHub API ${method} ${requestPath} failed: ${status} Server Error: unicorn`,
        });
      } else if (phase === "invalid-json" || (phase === "body" && suppliedError)) {
        await expect(request).rejects.toThrow();
      } else {
        await expect(request).rejects.toMatchObject({
          cause: error,
          ...(matchMessage
            ? {
                message: expect.stringContaining(
                  `GitHub API ${method} ${requestPath} failed: ${code}`,
                ),
              }
            : {}),
        });
        if (abort) {
          await expect(request).rejects.not.toHaveProperty("code");
        }
      }
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    }
  });

  it("keeps request timeouts active during fetch, body reads, and retry backoff", async () => {
    for (const phase of ["fetch", "body", "connection-backoff", "body-backoff"]) {
      vi.useFakeTimers();
      try {
        let signal: AbortSignal | undefined;
        const fetchStarted = Promise.withResolvers<void>();
        const backoff = phase.endsWith("-backoff");
        const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
          signal = init?.signal ?? undefined;
          fetchStarted.resolve();
          if (phase === "fetch") {
            return await new Promise<Response>(() => {});
          }
          if (phase === "body") {
            return new Response(new ReadableStream({ start() {} }), {
              headers: { "content-type": "application/json" },
            });
          }
          const error = connectionError();
          if (phase === "body-backoff") {
            return interruptedJsonResponse(error);
          }
          throw error;
        });
        const requestPath = backoff ? pullPath : "/repos/openclaw/openclaw";
        const request = githubApi("token", {
          fetchImpl,
          timeoutMs: 5,
          ...(backoff ? { retryDelaysMs: [10_000] } : {}),
        }).request(requestPath);
        const rejection = expect(request).rejects.toThrow(
          `GitHub API GET ${requestPath} exceeded timeout 5ms`,
        );
        await fetchStarted.promise;
        await vi.advanceTimersByTimeAsync(5);
        await rejection;
        expect(signal?.aborted).toBe(true);
        if (backoff) {
          expect(fetchImpl).toHaveBeenCalledTimes(1);
        }
      } finally {
        vi.useRealTimers();
      }
    }
  });
});
