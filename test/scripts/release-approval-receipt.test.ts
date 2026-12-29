import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import JSZip from "jszip";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import {
  awaitParentAuthorization,
  createReleaseApprovalReceipt,
  downloadReleaseApprovalReceipt,
  validateReleaseApprovalReceipt,
  verifyReleaseApprovalReceipt,
} from "../../scripts/release-approval-receipt.mjs";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const sha = "a".repeat(40);
const targetSha = "b".repeat(40);
const repository = "openclaw/openclaw";
const workflow = ".github/workflows/openclaw-release-publish.yml";
const artifactName = "openclaw-release-approval-v1-10-2";
const approvalJob = "Publish plugins, then OpenClaw";
const receiptStep = "Write release approval receipt";
const releaseTag = "v2026.9.24-beta.1";
const env = {
  GITHUB_REPOSITORY: repository,
  GITHUB_RUN_ID: "10",
  GITHUB_RUN_ATTEMPT: "2",
  GITHUB_REF_NAME: "main",
  GITHUB_REF: "refs/heads/main",
  GITHUB_WORKFLOW_SHA: sha,
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_WORKFLOW_REF: `${repository}/${workflow}@refs/heads/main`,
  RELEASE_TAG: releaseTag,
  TARGET_SHA: targetSha,
  RELEASE_NPM_DIST_TAG: "beta",
};

function approved(login = "octocat", state = "approved", environment = "npm-release") {
  return { state, environments: [{ name: environment }], user: { login } };
}

function artifactListing(...artifacts: unknown[]) {
  return { total_count: artifacts.length, artifacts };
}

function writeGh(directory: string, source: string) {
  writeFileSync(join(directory, "gh"), `#!${process.execPath}\n${source}`, { mode: 0o755 });
}

function runCli(command: string, cliEnv: NodeJS.ProcessEnv, args: string[] = []) {
  const argv = [resolve("scripts/release-approval-receipt.mjs"), command, ...args];
  return spawnSync(process.execPath, argv, { encoding: "utf8", env: cliEnv });
}

function fixture() {
  const identity = {
    parentRunId: "10",
    parentRunAttempt: "2",
    toolingRef: "main",
    toolingFullRef: "refs/heads/main",
    toolingSha: sha,
    releaseTag,
    targetSha,
    npmDistTag: "beta",
  };
  const receipt = {
    version: 1,
    kind: "openclaw-release-approval",
    repository,
    parentWorkflow: workflow,
    ...identity,
    environment: "npm-release",
    approvalJob,
    approver: "octocat",
  };
  const job = {
    name: approvalJob,
    head_sha: sha,
    run_id: 10,
    run_attempt: 2,
    status: "in_progress",
    steps: [{ name: receiptStep, status: "completed", conclusion: "success" }],
  };
  return {
    receipt,
    expected: { repository, ...identity },
    artifact: {
      id: 50,
      name: artifactName,
      expired: false,
      workflow_run: { id: 10, head_sha: sha, repository_id: 99, head_repository_id: 99 },
    },
    parentRun: {
      id: 10,
      run_attempt: 2,
      event: "workflow_dispatch",
      repository: { full_name: repository },
      head_branch: "main",
      head_sha: sha,
      path: workflow,
      status: "in_progress",
      conclusion: null as string | null,
    },
    parentJobs: { total_count: 1, jobs: [job] },
    approvals: [approved()],
  };
}

describe("release approval receipt", () => {
  it("creates and verifies beta receipts without release-manager approval", () => {
    const receipt = createReleaseApprovalReceipt(env, () => {
      throw new Error("Beta must not read approval history");
    });
    expect(receipt).toMatchObject({ environment: "", approver: "" });
    expect(verifyReleaseApprovalReceipt({ ...fixture(), receipt, approvals: [] })).toBe(receipt);
    for (const override of [
      { releaseTag: "v2026.9.24", npmDistTag: "latest" },
      { releaseTag: "v2026.9.24-1", npmDistTag: "latest" },
      { releaseTag: "v2026.9.33", npmDistTag: "extended-stable" },
      { npmDistTag: "latest" },
    ]) {
      expect(() => validateReleaseApprovalReceipt({ ...receipt, ...override })).toThrow();
    }
    expect(() => validateReleaseApprovalReceipt({ ...receipt, approver: "octocat" })).toThrow(
      /must not claim/u,
    );
  });

  it("binds explicit beta deferrals to source, version, package and failure job", () => {
    const deferred = {
      packageName: "@openclaw/demo",
      version: releaseTag.slice(1),
      sourceSha: targetSha,
      reason: "npm-trusted-publisher-exchange-http-404",
      evidence: "https://github.com/openclaw/openclaw/actions/runs/12/job/34",
    };
    const create = (entries: unknown, override = {}) =>
      createReleaseApprovalReceipt(
        {
          ...env,
          PUBLISH_OPENCLAW_NPM: "true",
          PLUGIN_PUBLISH_SCOPE: "all-publishable",
          PREPARED_NPM_ARTIFACT: "original-qualified-artifact",
          PREPARED_PUBLICATION_INPUT: JSON.stringify({ corePluginDeferrals: entries }),
          ...override,
        },
        () => [approved()],
      );
    expect(create([deferred])).toMatchObject({ version: 3, corePluginDeferrals: [deferred] });
    for (const entries of [
      [],
      [deferred, deferred],
      [{ ...deferred, sourceSha: sha }],
      [{ ...deferred, reason: "HTTP 404" }],
      [{ ...deferred, evidence: "https://example.com" }],
    ]) {
      expect(() => create(entries)).toThrow();
    }
    expect(() => create([deferred], { RELEASE_NPM_DIST_TAG: "latest" })).toThrow();
    expect(() => create([deferred], { PUBLISH_OPENCLAW_NPM: "false" })).toThrow();
    expect(() => create([deferred], { PLUGIN_PUBLISH_SCOPE: "selected" })).toThrow();
    expect(() => create([deferred], { PREPARED_NPM_ARTIFACT: "" })).toThrow();
  });

  it("carries a retirement decision only in an authenticated extended-stable v2 receipt", () => {
    const create = (override = {}) =>
      createReleaseApprovalReceipt(
        {
          ...env,
          RELEASE_TAG: "v2026.9.37",
          RELEASE_NPM_DIST_TAG: "extended-stable",
          RETIRED_LINE_PUBLICATION_REASON: "Named September publication approved November 10",
          ...override,
        },
        () => [approved()],
      );
    expect(create()).toMatchObject({
      version: 2,
      retiredLineReason: "Named September publication approved November 10",
    });
    expect(() => create({ RELEASE_NPM_DIST_TAG: "latest" })).toThrow();
    expect(() => create({ RETIRED_LINE_PUBLICATION_REASON: "line\nbreak" })).toThrow();
    expect(() =>
      validateReleaseApprovalReceipt({
        ...fixture().receipt,
        retiredLineReason: "unauthenticated v1 field",
      }),
    ).toThrow();
  });

  it.each<[Partial<typeof env>, RegExp?, ReturnType<typeof approved>[]?]>([
    [
      {},
      undefined,
      [
        approved("earlier-reviewer"),
        approved(),
        approved("rejected-reviewer", "rejected"),
        approved("other-reviewer", "approved", "other-environment"),
      ],
    ],
    [{}, /human login/u, [approved(), approved("reviewer[BoT]")]],
    [{}, /human login/u, [approved(), approved(" ")]],
    [
      {},
      /approved npm-release environment/u,
      [approved(undefined, "rejected"), approved(undefined, "approved", "clawhub-plugin-release")],
    ],
    [{ GITHUB_EVENT_NAME: "push" }, /workflow_dispatch/u],
    [{ GITHUB_WORKFLOW_REF: `${repository}/${workflow}@refs/heads/other` }, /workflow ref/u],
    [{ GITHUB_REPOSITORY: "other/repository" }, /repository mismatch/u],
  ])(
    "creates receipts only with valid authority: %j",
    (override, error, approvals = [approved()]) => {
      const create = () =>
        createReleaseApprovalReceipt(
          { ...env, RELEASE_TAG: "v2026.9.24", RELEASE_NPM_DIST_TAG: "latest", ...override },
          (path: string) => {
            expect(path).toBe("actions/runs/10/approvals");
            return approvals;
          },
        );
      if (error) {
        expect(create).toThrow(error);
      } else {
        expect(create()).toEqual({
          ...fixture().receipt,
          releaseTag: "v2026.9.24",
          npmDistTag: "latest",
        });
      }
    },
  );

  const ref = "release-publish/aaaaaaaaaaaa-42";
  const protectedTooling = { toolingRef: ref, toolingFullRef: `refs/tags/${ref}` };
  const alphaRef = "tideclaw/alpha/2026-09-24-1200Z";
  it.each<[Record<string, unknown>, RegExp | string | undefined]>([
    [{ releaseTag: "v2026.9.24-alpha.1" }, "Alpha releases are retired;"],
    [{ npmDistTag: "alpha" }, "Alpha releases are retired;"],
    [
      {
        toolingRef: alphaRef,
        toolingFullRef: `refs/heads/${alphaRef}`,
      },
      "Alpha releases are retired;",
    ],
    [{ parentRunId: "01" }, /parentRunId/u],
    [{ parentRunAttempt: "0" }, /parentRunAttempt/u],
    [{ releaseTag: "v2026.09.24" }, /Release tag/u],
    [{ targetSha: "invalid" }, /Target SHA/u],
    [{ npmDistTag: "default" }, /dist-tag/u],
    [{ approver: "x".repeat(8 * 1024) }, /8 KiB/u],
    [protectedTooling, undefined],
    [{ ...protectedTooling, toolingFullRef: `refs/heads/${ref}` }, /protected/u],
    [{ ...protectedTooling, toolingSha: "c".repeat(40) }, /protected/u],
  ])("validates receipt fields and protected tooling (%#)", (override, message) => {
    const receipt = { ...fixture().receipt, ...override };
    if (message) {
      expect(() => validateReleaseApprovalReceipt(receipt)).toThrow(message);
    } else {
      expect(validateReleaseApprovalReceipt(receipt)).toBe(receipt);
    }
  });

  const valid = fixture();
  const job = expectDefined(valid.parentJobs.jobs[0], "job");
  const failedStep = { ...expectDefined(job.steps[0], "step"), conclusion: "failure" };
  function receiptWith(overrides: Record<string, unknown>) {
    return { ...valid.receipt, ...overrides };
  }
  function jobs(overrides: Partial<typeof job>) {
    return { total_count: 1, jobs: [{ ...job, ...overrides }] };
  }
  function artifact(overrides: Partial<typeof valid.artifact.workflow_run>) {
    return { ...valid.artifact, workflow_run: { ...valid.artifact.workflow_run, ...overrides } };
  }
  it.each<[Partial<ReturnType<typeof fixture>>, RegExp]>([
    ...Object.entries({
      parentRunId: "11",
      parentRunAttempt: "3",
      toolingSha: "c".repeat(40),
      releaseTag: "v2026.9.25-beta.1",
      targetSha: "d".repeat(40),
      npmDistTag: "latest",
    }).map(([key, value]): [Partial<ReturnType<typeof fixture>>, RegExp] => [
      { expected: { ...valid.expected, [key]: value } },
      new RegExp(`${key} does not match`, "u"),
    ]),
    [{ receipt: receiptWith({ extra: true }) }, /fields/u],
    [{ receipt: receiptWith({ approver: "someone-else" }) }, /approver is not in/u],
    [{ artifact: artifact({ id: 11 }) }, /artifact parent run/u],
    [{ artifact: { ...valid.artifact, expired: true } }, /expired/u],
    [{ artifact: artifact({ head_repository_id: 100 }) }, /artifact repository/u],
    [{ parentJobs: jobs({ steps: [failedStep] }) }, /receipt step/u],
    [{ parentJobs: { total_count: 0, jobs: [] } }, /parent job must be unique/u],
    [{ parentJobs: { total_count: 2, jobs: [job, job] } }, /parent job must be unique/u],
    [{ parentJobs: jobs({ run_attempt: 1 }) }, /job identity/u],
  ])("rejects invalid receipt binding: %j", (override, message) => {
    expect(() => verifyReleaseApprovalReceipt({ ...fixture(), ...override })).toThrow(message);
  });

  it("rejects completed parents under active and permits only successful detached parents", () => {
    const input = fixture();
    input.parentRun.status = "completed";
    input.parentRun.conclusion = "failure";
    expect(() => verifyReleaseApprovalReceipt(input)).toThrow(/not allowed by active/u);
    const detached = {
      ...input,
      expected: { ...input.expected, parentStatePolicy: "active-or-success" },
    };
    expect(() => verifyReleaseApprovalReceipt(detached)).toThrow(
      /not allowed by active-or-success/u,
    );
    input.parentRun.conclusion = "success";
    expect(() => verifyReleaseApprovalReceipt(input)).toThrow(/not allowed by active/u);
    expect(verifyReleaseApprovalReceipt(detached)).toBe(input.receipt);
  });

  it("creates the receipt and artifact output through the CLI without overwriting files", () => {
    const directory = tempDirs.make("release-approval-cli-");
    writeGh(
      directory,
      `if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["api", "repos/openclaw/openclaw/actions/runs/10/approvals", "--method", "GET"])) process.exit(1);
console.log(${JSON.stringify(JSON.stringify([approved()]))});
`,
    );
    const output = join(directory, "receipt", "approval.json");
    const githubOutput = join(directory, "output");
    const expectedOutput = `artifact_name=${artifactName}\n`;
    const create = () =>
      runCli(
        "create",
        { ...env, PATH: `${directory}:${process.env.PATH}`, GITHUB_OUTPUT: githubOutput },
        ["--output", output],
      );
    const result = create();
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(output, "utf8")).toBe(
      `${JSON.stringify({ ...fixture().receipt, environment: "", approver: "" })}\n`,
    );
    expect(readFileSync(githubOutput, "utf8")).toBe(expectedOutput);
    const second = create();
    expect(second.status).toBe(1);
    expect(second.stderr).toContain("EEXIST");
    expect(readFileSync(githubOutput, "utf8")).toBe(expectedOutput);
  });
});

describe("release approval artifact download", () => {
  async function downloadFixture(count = 1, overrides: Record<string, unknown> = {}) {
    const input = fixture();
    const archive = await new JSZip()
      .file("approval.json", JSON.stringify(input.receipt, null, 2) + "\n")
      .generateAsync({ type: "nodebuffer" });
    const artifact = {
      ...input.artifact,
      size_in_bytes: archive.length,
      digest: "sha256:" + createHash("sha256").update(archive).digest("hex"),
      expires_at: "2026-10-24T00:00:00Z",
    };
    const responses: Record<string, unknown> = {
      ["actions/runs/10/artifacts?name=" + artifactName + "&per_page=100"]: artifactListing(
        ...Array.from({ length: count }, () => artifact),
      ),
      "actions/runs/10/attempts/2":
        count === 1
          ? input.parentRun
          : { ...input.parentRun, status: "completed", conclusion: "failure" },
      "actions/runs/10/attempts/2/jobs?per_page=100": input.parentJobs,
      "actions/runs/10/approvals": input.approvals,
      ...overrides,
    };
    const download = () =>
      downloadReleaseApprovalReceipt({
        expected: input.expected,
        token: "synthetic-token",
        runGhJson: (path: string) => {
          expect(responses).toHaveProperty(path);
          return responses[path];
        },
        fetchImpl: async (url: string) => {
          if (count !== 1) {
            throw new Error("unexpected download");
          }
          const base = "https://api.github.com/repos/openclaw/openclaw/actions/artifacts/50";
          if (url === base) {
            return Response.json(artifact);
          }
          expect(url).toBe(base + "/zip");
          return new Response(new Uint8Array(archive));
        },
      });
    return { download, receipt: input.receipt, artifact };
  }

  it("downloads the digest-bound archive and verifies fresh parent metadata", async () => {
    const { download, receipt, artifact } = await downloadFixture();
    expect(await download()).toEqual({ receipt, artifact });
  });

  it.each([
    [3, undefined],
    [2, /approver is not in/u],
  ])(
    "uses the receipt job when a rerun hides approvals (latest attempt %i)",
    async (latestAttempt, error) => {
      const { download, receipt, artifact } = await downloadFixture(1, {
        "actions/runs/10": { id: 10, run_attempt: latestAttempt },
        "actions/runs/10/approvals": [],
      });
      if (error) {
        await expect(download()).rejects.toThrow(error);
      } else {
        expect(await download()).toEqual({ receipt, artifact });
      }
    },
  );

  it.each([0, 2])(
    "rejects %i matching artifacts when the parent cannot supply a receipt",
    async (count) => {
      const { download } = await downloadFixture(count);
      await expect(download()).rejects.toThrow(
        /artifact is missing or ambiguous|artifact is missing; parent is inactive/u,
      );
    },
  );
});

describe("parent authorization wait", () => {
  const name = artifactName;
  const listing = `actions/runs/10/artifacts?name=${name}&per_page=100`;
  const authorization = {
    name,
    expired: false,
    workflow_run: { id: 10, head_sha: "a".repeat(40) },
  };
  const params = {
    parentRunId: "10",
    parentRunAttempt: "2",
    expectedArtifactName: name,
    route: "npm",
    toolingSha: "a".repeat(40),
    sleep: async () => {},
  };
  function api(
    artifacts: unknown[][],
    parent: { status: string; conclusion: string | null } = {
      status: "in_progress",
      conclusion: null,
    },
  ) {
    let polls = 0;
    return (path: string) => {
      if (path === listing) {
        const page = artifacts[Math.min(polls++, artifacts.length - 1)] ?? [];
        return artifactListing(...page);
      }
      expect(path).toBe("actions/runs/10/attempts/2");
      return parent;
    };
  }

  const completed = { status: "completed", conclusion: "failure" };
  type WaitOptions = { route?: string; deadlineMs?: number };
  const wrongBinding = /does not belong to the parent/u;
  const binding = (id: number, head_sha = sha) => ({
    ...authorization,
    workflow_run: { id, head_sha },
  });
  it.each<[unknown[][], RegExp?, typeof completed?, WaitOptions?]>([
    [[[], [], [authorization]]],
    [[[authorization]], undefined, completed, { route: "clawhub" }],
    [[[authorization]], /completed\//u, completed],
    [[[]], /completed\/failure without authorizing/u, completed],
    [[[]], /did not appear before the deadline/u, undefined, { deadlineMs: 0 }],
    [[[binding(11)]], wrongBinding],
    [[[binding(10, targetSha)]], wrongBinding],
    [[[{ ...authorization, expired: true }]], wrongBinding],
    [[[authorization, authorization]], /ambiguous/u],
  ])("validates parent authorization (%#): %j", async (pages, error, parent, options) => {
    const result = awaitParentAuthorization({
      ...params,
      ...options,
      runGhJson: api(pages, parent),
    });
    if (error) {
      await expect(result).rejects.toThrow(error);
    } else {
      await expect(result).resolves.toEqual(authorization);
    }
  });

  const clawhubName = "openclaw-clawhub-parent-authorization-v2-10-2-30-1";
  const clawhubListing = `actions/runs/10/artifacts?name=${clawhubName}&per_page=100`;
  const parentPath = "actions/runs/10/attempts/2";
  const jobsPath = `${parentPath}/jobs?per_page=100`;
  const authorizationSteps = [
    [
      "Authorize exact ClawHub package transactions",
      "Upload immutable ClawHub parent authorization",
    ],
    [
      "Authorize original-byte ClawHub package transactions",
      "Upload original-byte ClawHub parent authorization",
    ],
  ];

  function clawhubJobs({
    route = 0,
    job = {},
    producer = {},
    upload = {},
  }: {
    route?: number;
    job?: Record<string, unknown>;
    producer?: Record<string, unknown>;
    upload?: Record<string, unknown>;
  } = {}) {
    return {
      total_count: 1,
      jobs: [
        {
          ...fixture().parentJobs.jobs[0],
          steps: authorizationSteps.flatMap(([authorize, receipt], index) => [
            {
              name: authorize,
              status: "completed",
              conclusion: index === route ? "failure" : "skipped",
              ...(index === route ? producer : {}),
            },
            {
              name: receipt,
              status: "completed",
              conclusion: "skipped",
              ...(index === route ? upload : {}),
            },
          ]),
          ...job,
        },
      ],
    };
  }

  function waitForClawHub(
    inventory: unknown,
    {
      artifacts = [],
      parent = { status: "in_progress", conclusion: null },
      listed = artifactListing(...artifacts),
      expectedArtifactName = clawhubName,
    }: {
      artifacts?: unknown[];
      parent?: typeof completed | { status: string; conclusion: null };
      listed?: unknown;
      expectedArtifactName?: string;
    } = {},
  ) {
    const calls: string[] = [];
    const result = awaitParentAuthorization({
      ...params,
      expectedArtifactName,
      route: "clawhub",
      deadlineMs: 0,
      runGhJson: (path: string) => {
        calls.push(path);
        if (path === `actions/runs/10/artifacts?name=${expectedArtifactName}&per_page=100`) {
          return listed;
        }
        if (path === parentPath) {
          return parent;
        }
        expect(path).toBe(jobsPath);
        if (inventory instanceof Error) {
          throw inventory;
        }
        return inventory;
      },
    });
    return { calls, result };
  }

  it.each([
    [0, clawhubName],
    [1, clawhubName],
    [0, "alternate-clawhub-authorization"],
    [1, "alternate-clawhub-authorization"],
  ] as const)(
    "settles failed ClawHub authorization route %i with artifact %s before its deadline",
    async (route, expectedArtifactName) => {
      const { calls, result } = waitForClawHub(clawhubJobs({ route }), { expectedArtifactName });
      await expect(result).rejects.toThrow(
        `${authorizationSteps[route]![0]} failed and its authorization upload was skipped`,
      );
      expect(calls).toEqual([
        `actions/runs/10/artifacts?name=${expectedArtifactName}&per_page=100`,
        parentPath,
        jobsPath,
      ]);
    },
  );

  const knownJobs = clawhubJobs();
  const knownJob = knownJobs.jobs[0]!;
  it.each([
    ["unavailable inventory", new Error("HTTP 503")],
    ["unknown inventory", null],
    ["incomplete inventory", { ...knownJobs, total_count: 2 }],
    ["missing publisher", { total_count: 0, jobs: [] }],
    ["duplicate publisher", { total_count: 2, jobs: [knownJob, knownJob] }],
    ["wrong publisher", clawhubJobs({ job: { name: "Another publisher" } })],
    ["wrong run", clawhubJobs({ job: { run_id: 11 } })],
    ["stale attempt", clawhubJobs({ job: { run_attempt: 1 } })],
    ["wrong tooling", clawhubJobs({ job: { head_sha: targetSha } })],
    ["queued publisher", clawhubJobs({ job: { status: "queued" } })],
    ["unknown steps", clawhubJobs({ job: { steps: null } })],
    ["missing step", clawhubJobs({ job: { steps: knownJob.steps.slice(0, 3) } })],
    ["duplicate producer", clawhubJobs({ job: { steps: [...knownJob.steps, knownJob.steps[0]] } })],
    ["duplicate upload", clawhubJobs({ job: { steps: [...knownJob.steps, knownJob.steps[1]] } })],
    ["active producer", clawhubJobs({ producer: { status: "in_progress" } })],
    ["successful producer", clawhubJobs({ producer: { conclusion: "success" } })],
    ["cancelled producer", clawhubJobs({ producer: { conclusion: "cancelled" } })],
    ["inactive routes", clawhubJobs({ producer: { conclusion: "skipped" } })],
    ["pending upload", clawhubJobs({ upload: { status: "in_progress", conclusion: null } })],
    ["failed upload", clawhubJobs({ upload: { conclusion: "failure" } })],
    ["successful upload", clawhubJobs({ upload: { conclusion: "success" } })],
    [
      "ambiguous routes",
      clawhubJobs({
        job: {
          steps: [
            ...knownJob.steps.slice(0, 2),
            ...clawhubJobs({ route: 1 }).jobs[0]!.steps.slice(2, 4),
          ],
        },
      }),
    ],
  ])("does not infer ClawHub denial from %s", async (_name, inventory) => {
    const { result } = waitForClawHub(inventory);
    await expect(result).rejects.toThrow("did not appear before the deadline");
  });

  it.each([
    {},
    { total_count: 0 },
    { total_count: 0, artifacts: null },
    { total_count: 1, artifacts: [] },
  ])("does not inspect jobs after an uncertain artifact listing: %j", async (listed) => {
    const { calls, result } = waitForClawHub(clawhubJobs(), { listed });
    await expect(result).rejects.toThrow("did not appear before the deadline");
    expect(calls).toEqual([clawhubListing, parentPath]);
  });

  it("keeps sealed ClawHub authorization ahead of failed parent or producer state", async () => {
    const artifact = { ...authorization, name: clawhubName };
    const { calls, result } = waitForClawHub(clawhubJobs(), {
      artifacts: [artifact],
      parent: completed,
    });
    await expect(result).resolves.toEqual(artifact);
    expect(calls).toEqual([clawhubListing]);
  });

  it("keeps inactive parent refusal ahead of optional ClawHub job inspection", async () => {
    const { calls, result } = waitForClawHub(clawhubJobs(), { parent: completed });
    await expect(result).rejects.toThrow("completed/failure without authorizing publication");
    expect(calls).toEqual([clawhubListing, parentPath]);
  });

  it("continues to a sealed artifact after an unavailable jobs read", async () => {
    const artifact = { ...authorization, name: clawhubName };
    const calls: string[] = [];
    let polls = 0;
    await expect(
      awaitParentAuthorization({
        ...params,
        expectedArtifactName: clawhubName,
        route: "clawhub",
        runGhJson: (path: string) => {
          calls.push(path);
          if (path === clawhubListing) {
            return polls++ === 0 ? artifactListing() : artifactListing(artifact);
          }
          if (path === parentPath) {
            return { status: "in_progress", conclusion: null };
          }
          expect(path).toBe(jobsPath);
          throw new Error("HTTP 503");
        },
      }),
    ).resolves.toEqual(artifact);
    expect(calls).toEqual([clawhubListing, parentPath, jobsPath, clawhubListing]);
  });

  it("does not add a jobs request while waiting for npm authorization", async () => {
    const calls: string[] = [];
    const runGhJson = api([[]]);
    await expect(
      awaitParentAuthorization({
        ...params,
        deadlineMs: 0,
        runGhJson: (path: string) => {
          calls.push(path);
          return runGhJson(path);
        },
      }),
    ).rejects.toThrow("did not appear before the deadline");
    expect(calls).toEqual([listing, parentPath]);
  });

  it.each(["npm", undefined, "unknown"])(
    "requires an active parent for route %s with a ClawHub artifact name",
    async (route) => {
      const artifact = { ...authorization, name: clawhubName };
      const calls: string[] = [];
      await expect(
        awaitParentAuthorization({
          ...params,
          route,
          expectedArtifactName: clawhubName,
          runGhJson: (path: string) => {
            calls.push(path);
            if (path === clawhubListing) {
              return artifactListing(artifact);
            }
            expect(path).toBe(parentPath);
            return completed;
          },
        }),
      ).rejects.toThrow("completed/failure without authorizing publication");
      expect(calls).toEqual([clawhubListing, parentPath]);
    },
  );

  it.each(["npm", undefined, "unknown"])(
    "does not inspect ClawHub jobs for route %s",
    async (route) => {
      const calls: string[] = [];
      await expect(
        awaitParentAuthorization({
          ...params,
          route,
          expectedArtifactName: clawhubName,
          deadlineMs: 0,
          runGhJson: (path: string) => {
            calls.push(path);
            if (path === clawhubListing) {
              return artifactListing();
            }
            expect(path).toBe(parentPath);
            return { status: "in_progress", conclusion: null };
          },
        }),
      ).rejects.toThrow("did not appear before the deadline");
      expect(calls).toEqual([clawhubListing, parentPath]);
    },
  );
});

it.each([
  ["wait-npm-authorization", "in_progress", null, 0, artifactName],
  ["wait-npm-authorization", "completed", "success", 1, artifactName],
  [
    "wait-clawhub-authorization",
    "completed",
    "success",
    0,
    "openclaw-clawhub-parent-authorization-v2-10-2-30-1",
  ],
] as const)(
  "%s checks its exact artifact with parent %s/%s",
  (command, status, conclusion, exitCode, name) => {
    const directory = tempDirs.make("parent-authorization-cli-");
    const artifact = { ...fixture().artifact, name };
    const responses = {
      [`repos/openclaw/openclaw/actions/runs/10/artifacts?name=${name}&per_page=100`]:
        artifactListing(artifact),
      "repos/openclaw/openclaw/actions/runs/10/attempts/2": { status, conclusion },
    };
    writeGh(
      directory,
      `const responses = ${JSON.stringify(responses)};
const response = responses[process.argv[3]];
if (!response) process.exit(2);
console.log(JSON.stringify(response));
`,
    );
    const result = runCli(command, {
      PATH: `${directory}:${process.env.PATH}`,
      RELEASE_PUBLISH_RUN_ID: "10",
      RELEASE_PUBLISH_RUN_ATTEMPT: "2",
      EXPECTED_WORKFLOW_SHA: sha,
      GITHUB_RUN_ID: "30",
      GITHUB_RUN_ATTEMPT: "1",
    });
    expect(result.status, result.stderr).toBe(exitCode);
    if (exitCode === 0) {
      expect(result.stdout).toContain(name);
    } else {
      expect(result.stderr).toContain(`completed/${conclusion} without authorizing`);
    }
  },
);

it.skipIf(process.platform === "win32")(
  "runs the trusted core child policy against frozen candidate facts and live parent approval",
  async () => {
    const directory = tempDirs.make("retired-line-child-");
    const bin = join(directory, "bin");
    mkdirSync(bin);
    mkdirSync(join(directory, "scripts"));
    writeFileSync(join(directory, "package.json"), JSON.stringify({ version: "2026.9.37" }));
    writeFileSync(
      join(directory, "scripts/openclaw-npm-extended-stable-release.mjs"),
      "throw new Error('frozen candidate policy must not run');",
    );
    cpSync(resolve("scripts"), join(directory, "trusted-workflow/scripts"), { recursive: true });
    const coreWorkflow = parse(readFileSync(".github/workflows/openclaw-npm-release.yml", "utf8"));
    const steps = coreWorkflow.jobs.validate_publish_request.steps as {
      name?: string;
      run?: string;
    }[];
    const policyIndex = steps.findIndex((step) => step.name === "Validate npm release request");
    const receiptIndex = steps.findIndex((step) => step.name?.includes("approval receipt"));

    const command = expectDefined(
      expectDefined(steps[policyIndex], "policy step").run,
      "policy command",
    );
    const input = fixture();
    const identity = { releaseTag: "v2026.9.37", npmDistTag: "extended-stable" };
    const baseReceipt = { ...input.receipt, ...identity };
    const preload = join(directory, "fetch.mjs");
    const responsesPath = join(directory, "responses.json");
    const archivePath = join(directory, "receipt.zip");
    writeFileSync(
      preload,
      "import fs from 'node:fs'; globalThis.fetch = async (url) => url.endsWith('/zip') ? new Response(fs.readFileSync(process.env.TEST_ARCHIVE)) : Response.json(JSON.parse(fs.readFileSync(process.env.TEST_RESPONSES, 'utf8')).artifact);",
    );
    writeGh(
      bin,
      "const fs = require('node:fs'); const responses = JSON.parse(fs.readFileSync(process.env.TEST_RESPONSES, 'utf8')).responses; const key = process.argv[3].replace('repos/openclaw/openclaw/', ''); if (!(key in responses)) throw new Error(key); console.log(JSON.stringify(responses[key]));",
    );
    writeFileSync(
      join(bin, "git"),
      '#!/bin/sh\ncase "$1" in\nfetch) exit 0;;\nrev-parse) printf "%s\\n" "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";;\nshow) printf \'{"version":"2026.11.2"}\\n\';;\n*) exit 2;;\nesac\n',
      { mode: 0o755 },
    );
    writeFileSync(
      join(bin, "node"),
      '#!/bin/sh\nexec "' + process.execPath + '" --preserve-symlinks-main "$@"\n',
      {
        mode: 0o755,
      },
    );
    for (const [version, parentStatus, exitCode] of [
      [2, "in_progress", 0],
      [1, "in_progress", 1],
      [2, "completed", 1],
    ] as const) {
      const receipt =
        version === 2
          ? {
              ...baseReceipt,
              version,
              retiredLineReason: "Named September release approved November 10",
            }
          : baseReceipt;
      const archive = await new JSZip()
        .file("approval.json", JSON.stringify(receipt))
        .generateAsync({ type: "nodebuffer" });
      const artifact = {
        ...input.artifact,
        size_in_bytes: archive.length,
        digest: "sha256:" + createHash("sha256").update(archive).digest("hex"),
        expires_at: "2030-01-01T00:00:00Z",
      };
      writeFileSync(archivePath, archive);
      writeFileSync(
        responsesPath,
        JSON.stringify({
          artifact,
          responses: {
            ["actions/runs/10/artifacts?name=" + artifactName + "&per_page=100"]:
              artifactListing(artifact),
            "actions/runs/10/attempts/2": {
              ...input.parentRun,
              status: parentStatus,
              conclusion: parentStatus === "completed" ? "cancelled" : null,
            },
            "actions/runs/10/attempts/2/jobs?per_page=100": input.parentJobs,
            "actions/runs/10/approvals": input.approvals,
          },
        }),
      );
      const result = spawnSync("/bin/bash", ["-c", command], {
        cwd: directory,
        encoding: "utf8",
        timeout: 15000,
        env: {
          PATH: bin + ":" + process.env.PATH,
          NODE_OPTIONS: "--import=" + preload,
          TEST_ARCHIVE: archivePath,
          TEST_RESPONSES: responsesPath,
          GITHUB_REPOSITORY: repository,
          GITHUB_REF_NAME: "main",
          GITHUB_REF: "refs/heads/main",
          GITHUB_WORKFLOW_SHA: sha,
          RELEASE_PUBLISH_RUN_ID: "10",
          RELEASE_PUBLISH_RUN_ATTEMPT: "2",
          GH_TOKEN: "synthetic-token",
          RELEASE_NPM_DIST_TAG: "extended-stable",
          RELEASE_TAG: identity.releaseTag,
          NPM_WORKFLOW_REF: "refs/heads/extended-stable/2026.9.33",
        },
      });
      expect(result.status, result.stderr).toBe(exitCode);
      if (exitCode === 0) {
        expect(result.stdout).toContain("Validated extended-stable npm release 2026.9.37");
      } else {
        expect(result.stderr).toMatch(/trailing completed month|not allowed by active/);
      }
    }
    expect(policyIndex).toBeGreaterThan(receiptIndex);
  },
);
