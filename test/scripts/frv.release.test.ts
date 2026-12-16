import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import {
  buildReleaseStateArtifact,
  composeReleaseAttemptJobs,
  readReleaseJobListing,
  releaseExecutionPlanSha256,
} from "../../scripts/full-release-validation-policy.mjs";
import { validateParentManifest } from "../../scripts/release-ci-summary.mjs";
import {
  SHA,
  TARGET_SHA,
  SOURCE_REF,
  REPOSITORY,
  job,
  requiredChildren,
  executionPlanArtifact,
  historicalExecutionPlanArtifact,
  runFor,
  rootRun,
} from "./frv.test-support.js";
import { sourceFact } from "./full-release-validation-state.test-support.js";

describe("FRV protected gh evidence reads", () => {
  const jobLogArgs = [
    "api",
    `repos/${REPOSITORY}/actions/jobs/1/logs`,
    "-H",
    "Cache-Control: max-age=0",
  ];

  it.each([
    ["getRun", ["101"], "actions/runs/101", { run_attempt: 2 }],
    ["getRunAttempt", ["101", 2], "actions/runs/101/attempts/2", { run_attempt: 2 }],
    [
      "getAttemptJobs",
      ["101", 2],
      "actions/runs/101/attempts/2/jobs?per_page=100",
      [{ id: 1 }, { id: 2 }],
    ],
    [
      "getParentJobs",
      ["77"],
      "actions/runs/77/jobs?filter=all&per_page=100",
      [{ id: 1 }, { id: 2 }],
    ],
    ["getJobLog", [1], "actions/jobs/1/logs", "job evidence"],
    ["getParentJobs", ["77"], "actions/runs/77/jobs?filter=all&per_page=100", [], "empty"],
  ] as const)(
    "revalidates %s through the default protected route",
    (method, args, endpoint, expected, failure?: "empty") => {
      const result = runProtectedFrv(method, [...args], endpoint, failure);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(expected);
      expect(result.calls).toHaveLength(1);
    },
  );

  it("rereads a job listing at a smaller page size after a GitHub 5xx", () => {
    const result = runProtectedFrv(
      "getAttemptJobs",
      ["101", 2],
      "actions/runs/101/attempts/2/jobs?per_page=50",
      "large-page-502",
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([{ id: 1 }, { id: 2 }]);
    expect(result.calls.map((call) => call[2])).toEqual([
      `repos/${REPOSITORY}/actions/runs/101/attempts/2/jobs?per_page=100`,
      `repos/${REPOSITORY}/actions/runs/101/attempts/2/jobs?per_page=50`,
    ]);
  });

  it("fails closed when every job listing page size returns a 5xx", async () => {
    const serverError = Object.assign(new Error("Command failed"), {
      stderr: "gh: Server Error (HTTP 502)",
    });
    const pageSizes: number[] = [];
    await expect(
      readReleaseJobListing(async (perPage, { smallerPageFallback }) => {
        pageSizes.push(perPage);
        expect(smallerPageFallback).toBe(perPage !== 30);
        throw serverError;
      }),
    ).rejects.toBe(serverError);
    expect(pageSizes).toEqual([100, 50, 30]);
    const notFound = Object.assign(new Error("Command failed"), {
      stderr: "gh: Not Found (HTTP 404)",
    });
    await expect(
      readReleaseJobListing(async (perPage) => {
        pageSizes.push(perPage);
        throw notFound;
      }),
    ).rejects.toBe(notFound);
    expect(pageSizes).toEqual([100, 50, 30, 100]);
  });

  it("reads the mutable release tip freshly even when watcher reads are cached", () => {
    const result = runProtectedFrv(
      "getRef",
      ["refs/heads/release/candidate"],
      "git/ref/heads/release/candidate",
      "none",
      true,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toHaveLength(1);
  });

  it.each(["403", "429"] as const)(
    "retains a later-page %s throttle deadline without fast transport retries",
    (status) => {
      const result = runProtectedFrv(
        "getParentJobs",
        ["77"],
        "actions/runs/77/jobs?filter=all&per_page=100",
        status,
      );
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stderr)).toEqual({ retryAt: 130_000, classification: "transient" });
      expect(result.calls).toHaveLength(1);
    },
  );

  it.each(["getRun", "getAttemptJobs"])(
    "bounds the protected %s transport retries by the read deadline",
    (method) => {
      const args =
        method === "getRun"
          ? ["101", { operationDeadline: 15_000 }]
          : ["101", 2, { operationDeadline: 15_000 }];
      const endpoint =
        method === "getRun" ? "actions/runs/101" : "actions/runs/101/attempts/2/jobs?per_page=100";
      const result = runProtectedFrv(method, args, endpoint, "transient-deadline");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("FRV operation timed out");
      expect(result.calls).toHaveLength(1);
    },
  );

  it.each([
    ["legacy-flag", 0, ""],
    ["unrelated", 23, "unrelated log failure"],
    ["protected", 19, "protected refusal"],
  ] as const)(
    "preserves %s outcomes without an unauthorized fallback",
    (failure, status, error) => {
      const protectedRead = failure === "protected";
      const result = runProtectedFrv(
        protectedRead ? "getRun" : "getJobLog",
        protectedRead ? ["101"] : [1],
        protectedRead ? "actions/runs/101" : "actions/jobs/1/logs",
        failure,
      );
      expect(result.status, result.stderr).toBe(status);
      if (failure === "legacy-flag") {
        expect(JSON.parse(result.stdout)).toBe("job evidence");
        expect(result.calls).toEqual([[...jobLogArgs, "--allow-escape-sequences"], jobLogArgs]);
      } else {
        expect(result.stderr).toContain(error);
        expect(result.calls).toHaveLength(1);
        if (!protectedRead) {
          expect(result.calls).toEqual([[...jobLogArgs, "--allow-escape-sequences"]]);
        }
      }
    },
  );
});

function runProtectedFrv(
  method: string,
  args: Array<string | number | Record<string, unknown>>,
  endpoint: string,
  failure:
    | "none"
    | "legacy-flag"
    | "protected"
    | "unrelated"
    | "transient-deadline"
    | "empty"
    | "large-page-502"
    | "403"
    | "429" = "none",
  cachedReads = false,
) {
  const root = mkdtempSync(join(tmpdir(), "frv-protected-"));
  const gh = join(root, "gh");
  writeFileSync(
    gh,
    `#!${process.execPath}
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync("calls.jsonl", JSON.stringify(args) + "\\n");
const fail = (message, code) => { console.error(message); process.exit(code); };
const failure = ${JSON.stringify(failure)};
if (failure === "protected") fail("protected refusal", 19);
if (failure === "transient-deadline") fail("HTTP 502: transient fixture failure", 1);
if (failure === "large-page-502" && args.some((arg) => arg.endsWith("/jobs?per_page=100"))) {
  process.stdout.write("HTTP/2.0 502 Bad Gateway\\r\\n\\r\\n");
  fail("gh: Server Error (HTTP 502)", 1);
}
if (args[0] !== "api" || !args.includes(${JSON.stringify(`repos/${REPOSITORY}/${endpoint}`)})) fail("unexpected request", 17);
if (!args.some((arg, i) => ["-H", "--header"].includes(arg) && args[i+1] === "Cache-Control: max-age=0")) fail("missing live header", 18);
if (${endpoint.endsWith("/logs")} && failure === "legacy-flag" && args.includes("--allow-escape-sequences")) fail("unknown flag: --allow-escape-sequences", 1);
if (${endpoint.endsWith("/logs")} && failure === "unrelated") fail("unrelated log failure", 23);
if (${endpoint.endsWith("/logs")} && failure === "none" && !args.includes("--allow-escape-sequences")) fail("missing escape-sequence flag", 20);
if (!${endpoint.endsWith("/logs")}) {
  if (!args.includes("--include")) fail("missing included headers", 17);
  process.stdout.write("HTTP/2.0 200 OK\\nContent-Type: application/json\\r\\n\\r\\n");
}
if (failure === "403" || failure === "429") {
  process.stdout.write('{"id":1}\\n\\nHTTP/2.0 ' + failure + ' Rate limited\\nRetry-After: 120\\r\\n\\r\\n{"message":"API rate limit exceeded"}');
  fail("gh: API rate limit exceeded (HTTP " + failure + ")", 1);
}
if (${endpoint.includes("/jobs?")}) {
  if (!args.includes("--paginate") || !args.includes(".jobs[] | @json")) fail("missing pagination", 17);
  if (failure !== "empty") console.log('{"id":1}\\n{"id":2}');
} else console.log(${endpoint.endsWith("/logs") ? JSON.stringify("job evidence") : JSON.stringify('{"run_attempt":2}')});
`,
  );
  chmodSync(gh, 0o755);
  try {
    const moduleUrl = pathToFileURL(join(process.cwd(), "scripts/frv.mjs")).href;
    const result = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import childProcess from "node:child_process";
      import {syncBuiltinESMExports} from "node:module";
      import {promisify} from "node:util";
      import {releaseGhRateLimitRetryAt, classifyReleaseGhTransportError} from ${JSON.stringify(pathToFileURL(join(process.cwd(), "scripts/full-release-validation-policy.mjs")).href)};
      const throttled = ["403", "429"].includes(${JSON.stringify(failure)});
      if (throttled) Date.now = () => 10_000;
      if (${JSON.stringify(failure)} === "transient-deadline") {
        let transportCompleted = false;
        const execFileAsync = promisify(childProcess.execFile);
        childProcess.execFile = Object.assign(childProcess.execFile.bind(childProcess), {
          [promisify.custom]: async (...args) => {
            try {
              return await execFileAsync(...args);
            } finally {
              transportCompleted = true;
            }
          },
        });
        syncBuiltinESMExports();
        // Expire after transport settles; the child can write before Bun arms its initial timer.
        Date.now = () => transportCompleted ? 20_000 : 10_000;
        const nativeSetTimeout = globalThis.setTimeout;
        globalThis.setTimeout = (...args) => {
          if (Date.now() >= 15_000) throw new Error("transport scheduled work after its deadline");
          return nativeSetTimeout(...args);
        };
      }
      const {createClient} = await import(${JSON.stringify(moduleUrl)});
      try {
        console.log(JSON.stringify(await createClient(${JSON.stringify(REPOSITORY)}, { cachedReads: ${cachedReads} })[${JSON.stringify(method)}](...${JSON.stringify(args)})));
      } catch (error) {
        console.error(throttled ? JSON.stringify({ retryAt: releaseGhRateLimitRetryAt(error), classification: classifyReleaseGhTransportError(error) }) : error.message);
        process.exitCode = typeof error.code === "number" ? error.code : 1;
      }
    `,
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: { HOME: root, PATH: `${root}${delimiter}${process.env.PATH ?? ""}` },
      },
    );
    return {
      ...result,
      calls: readFileSync(join(root, "calls.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const PUBLISH_SHA = "c".repeat(40);
const PUBLISH_REF = `release-publish/${PUBLISH_SHA.slice(0, 12)}-88`;
const DIAGNOSTIC_FILE = "release-postpublish-diagnostics.json";
const PUBLISH_PATH = ".github/workflows/openclaw-release-publish.yml";
const FRV_PATH = ".github/workflows/full-release-validation.yml";

function publicationFixture() {
  const executionPlan = executionPlanArtifact();
  const publisher = {
    ...rootRun(),
    id: 88,
    workflow_id: 800,
    path: `${PUBLISH_PATH}@refs/tags/${PUBLISH_REF}`,
    head_branch: PUBLISH_REF,
    head_sha: PUBLISH_SHA,
    repository: { full_name: REPOSITORY },
  };
  const root = {
    ...rootRun(2, "success"),
    id: 77,
    workflow_id: 700,
    path: `${FRV_PATH}@${SOURCE_REF}`,
    head_branch: SOURCE_REF,
    head_sha: SHA,
    repository: { full_name: REPOSITORY },
  };
  const manifest = {
    version: 3,
    workflowName: "Full Release Validation",
    runId: "77",
    runAttempt: "2",
    workflowRef: SOURCE_REF,
    workflowFullRef: `refs/heads/${SOURCE_REF}`,
    workflowRefType: "branch",
    workflowSha: SHA,
    targetSha: TARGET_SHA,
    releaseProfile: "beta",
    rerunGroup: "all",
    runReleaseSoak: "false",
    controls: { performanceReportPublication: "artifact-only" },
    validationInputs: {},
    candidateBinding: null,
    executionPlanSha256: executionPlan.sha256,
    sourceParentRunAttempt: 1,
    childRuns: {
      normalCi: "101",
      npmTelegram: "",
      pluginPrerelease: "202",
      releaseChecks: "303",
      productPerformance: { runId: "404" },
    },
  };
  const stage = (state = "unattempted", publication = "unknown") => ({
    state,
    publication,
    error: null,
    packages: [],
    packagesTruncated: false,
  });
  const diagnostic = {
    schemaVersion: 1,
    kind: "release-postpublish-diagnostics",
    invocationId: "12345678-1234-4234-8234-123456789abc",
    context: {
      repository: REPOSITORY,
      releaseVersion: "2026.9.9",
      releaseTag: "v2026.9.9",
      npmDistTag: "latest",
      requestedSourceSha: TARGET_SHA,
      toolingSha: PUBLISH_SHA,
      suppliedToolingSha: PUBLISH_SHA,
      suppliedToolingRef: `refs/tags/${PUBLISH_REF}`,
      parentRunId: "88",
      parentRunAttempt: "1",
      validationEvidence: { mode: "full-release-validation", runId: "77", runAttempt: "2" },
    },
    selection: {
      plugins: [],
      pluginsTruncated: false,
      workflowRef: PUBLISH_REF,
      clawHubWorkflowRef: PUBLISH_REF,
    },
    verification: "failure",
    currentStage: "pluginNpm",
    stages: {
      checkout: stage("success"),
      githubRelease: stage("skipped"),
      coreNpm: stage("success", "observed"),
      postpublish: stage("success"),
      pluginNpm: stage("failure"),
      clawHub: stage(),
      fullReleaseValidation: stage(),
      pluginNpmRun: stage(),
      pluginClawHubRun: stage(),
      pluginClawHubBootstrap: stage("skipped"),
      openclawNpm: stage(),
      npmTelegram: stage("skipped"),
      evidence: stage(),
      binding: stage(),
      assets: stage(),
    },
    children: Object.fromEntries(
      [
        "fullReleaseValidation",
        "openclawNpm",
        "pluginNpm",
        "pluginClawHub",
        "pluginClawHubBootstrap",
        "npmTelegram",
      ].map((name) => [
        name,
        {
          suppliedRunId: null,
          runAttempt: null,
          producerRunAttempt: null,
          status: "unknown",
          conclusion: "unknown",
          failedJobCount: null,
          readbackArtifactId: null,
          packageArtifactId: null,
        },
      ]),
    ),
    jobOutcomeBeforeArtifactUploads: "failure",
    stepOutcomes: { coreStart: "success", completion: "failure" },
  };
  const publisherJobs = [
    {
      ...job("Publish plugins, then OpenClaw", "failure"),
      id: 8801,
      run_id: 88,
      run_attempt: 1,
      steps: [
        {
          number: 1,
          name: "Upload postpublish diagnostics",
          status: "completed",
          conclusion: "success",
        },
      ],
    },
  ];
  return { executionPlan, manifest, diagnostic, publisher, root, publisherJobs };
}

async function runPublicationCli(
  fixture = publicationFixture(),
  args = ["status", "--run", "77", "--publication-run", "88", "--json"],
  amend: (
    responses: Record<string, unknown>,
    addArtifact: (
      id: number,
      run: typeof fixture.root,
      name: string,
      filename: string,
      value: unknown,
      zipChange?: (zip: JSZip) => void,
    ) => Promise<void>,
  ) => void | Promise<void> = () => {},
  explicitBinary = false,
  clockStep = 0,
  seal: "accepted" | "needs-refresh" | "unavailable" = "accepted",
  decisionState: "passed" | "blocked_diagnostics_running" = "passed",
) {
  const directory = mkdtempSync(join(tmpdir(), "frv-publication-"));
  const legacy = !args.includes("--publication-run");
  if (legacy) {
    const source = sourceFact();
    Object.assign(fixture.executionPlan, {
      sourceAdmissionContract: "1",
      sourceAdmission: sourceFact({
        workflow: { ...source.workflow, ref: `refs/heads/${SOURCE_REF}` },
        coverage: { ...source.coverage, release_profile: "beta" },
      }),
    });
    fixture.executionPlan.sha256 = releaseExecutionPlanSha256(fixture.executionPlan);
  }
  const waiverSource = JSON.stringify({
    schema: "openclaw.release-validation-waivers/v1",
    waivers: [],
  });
  const responses: Record<string, unknown> = {
    ["repos/" + REPOSITORY + "/contents/scripts/lib/release-validation-waivers.json?ref=" + SHA]: {
      type: "file",
      path: "scripts/lib/release-validation-waivers.json",
      encoding: "base64",
      size: Buffer.byteLength(waiverSource),
      content: Buffer.from(waiverSource).toString("base64"),
      sha: createHash("sha1")
        .update("blob " + Buffer.byteLength(waiverSource) + "\0" + waiverSource)
        .digest("hex"),
    },
  };
  const endpoint = (path: string) => `repos/${REPOSITORY}/${path}`;
  const artifactLists = new Map<number, unknown[]>();
  async function artifact(
    id: number,
    run: typeof fixture.root,
    name: string,
    filename: string,
    value: unknown,
    zipChange?: (zip: JSZip) => void,
  ) {
    const zip = new JSZip();
    zip.file(filename, JSON.stringify(value), { unixPermissions: 0o100644 });
    zipChange?.(zip);
    const bytes = await zip.generateAsync({
      type: "nodebuffer",
      platform: "UNIX",
      compression: "DEFLATE",
    });
    const metadata = {
      id,
      name,
      digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      size_in_bytes: bytes.length,
      expired: false,
      expires_at: "2099-01-01T00:00:00Z",
      workflow_run: { id: run.id, head_sha: run.head_sha },
    };
    responses[endpoint(`actions/artifacts/${id}`)] = metadata;
    responses[endpoint(`actions/artifacts/${id}/zip`)] = { binary: bytes.toString("base64") };
    const artifacts = [
      ...(artifactLists.get(run.id) ?? []).filter((item) => (item as { id: number }).id !== id),
      metadata,
    ];
    artifactLists.set(run.id, artifacts);
    responses[endpoint(`actions/runs/${run.id}/artifacts?per_page=100&page=1`)] = {
      total_count: artifacts.length,
      artifacts,
    };
  }
  await artifact(
    1,
    fixture.root,
    "full-release-execution-plan-77",
    "full-release-execution-plan.json",
    fixture.executionPlan,
  );
  await artifact(
    2,
    fixture.root,
    "full-release-validation-77-2",
    "full-release-validation-manifest.json",
    fixture.manifest,
  );
  await artifact(
    3,
    fixture.publisher,
    "openclaw-release-postpublish-diagnostics-88-1",
    DIAGNOSTIC_FILE,
    fixture.diagnostic,
  );
  for (const run of [fixture.root, fixture.publisher]) {
    responses[endpoint(`actions/runs/${run.id}`)] = run;
    responses[endpoint(`actions/runs/${run.id}/attempts/${run.run_attempt}`)] = run;
    responses[endpoint(`actions/workflows/${run.workflow_id}`)] = {
      id: run.workflow_id,
      path: run.id === 77 ? FRV_PATH : PUBLISH_PATH,
    };
    const artifacts = artifactLists.get(run.id) ?? [];
    responses[endpoint(`actions/runs/${run.id}/artifacts?per_page=100&page=1`)] = {
      total_count: artifacts.length,
      artifacts,
    };
  }
  responses[endpoint("actions/runs/88/attempts/1/jobs?per_page=100&page=1")] = {
    total_count: fixture.publisherJobs.length,
    jobs: fixture.publisherJobs,
  };
  for (const entry of requiredChildren()) {
    const run = { ...runFor(entry, 1, "success"), workflow_id: Number(entry.runId) + 1000 };
    responses[endpoint(`actions/runs/${entry.runId}`)] = run;
    responses[endpoint(`actions/workflows/${run.workflow_id}`)] = {
      id: run.workflow_id,
      path: run.path,
    };
    responses[endpoint(`actions/runs/${entry.runId}/attempts/1/jobs?per_page=100&page=1`)] = {
      total_count: 1,
      jobs: [{ ...job("test"), id: Number(entry.runId) * 10, run_id: run.id, run_attempt: 1 }],
    };
  }
  responses[endpoint("actions/runs/77/jobs?filter=all&per_page=100")] = {
    jobs: [{ ...job("Diagnostic Drain"), run_attempt: fixture.root.run_attempt }],
  };
  responses[endpoint("git/ref/heads/release/2026.9.9")] = {
    ref: "refs/heads/release/2026.9.9",
    object: { type: "commit", sha: TARGET_SHA },
  };
  await amend(responses, artifact);
  writeFileSync(join(directory, "responses.json"), JSON.stringify(responses));
  writeFileSync(join(directory, "legacy-plan.json"), JSON.stringify(fixture.executionPlan));
  const decision = buildReleaseStateArtifact({
    children: fixture.executionPlan.children.map((child) => ({
      ...child,
      jobs: [],
      errors: [],
      status: "completed",
      conclusion: "success",
    })),
    executionPlan: fixture.executionPlan,
    expected: {
      parentRunAttempt: fixture.root.run_attempt,
      parentRunId: "77",
      workflowRef: SOURCE_REF,
      workflowSha: SHA,
      targetSha: TARGET_SHA,
    },
    releaseProfile: "beta",
    rerunGroup: "all",
    mode: "decision",
    decision: {
      state: decisionState,
      blockers:
        decisionState === "passed"
          ? []
          : [
              {
                child: "normalCi",
                kind: "job_failed",
                job: "actual test blocker",
                message: "workload boundary failed",
              },
            ],
      errors: [],
    },
  });
  writeFileSync(join(directory, "legacy-decision.json"), JSON.stringify(decision));
  writeFileSync(
    join(directory, "no-network.mjs"),
    `import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { appendFileSync } from "node:fs";
const fsAppend = (value) => appendFileSync("verifier-calls.jsonl", value + "\\n");
globalThis.fetch = () => { throw new Error('unplanned Node fetch'); };
for (const name of ["execFileSync", "execFile", "spawn", "spawnSync"]) {
  const original = childProcess[name];
  const guarded = (method) => (command, ...args) => {
    if (command !== "gh" && command !== ${JSON.stringify(join(directory, "gh"))}) throw new Error("unplanned executable");
    return method(command, ...args);
  };
  childProcess[name] = guarded(original);
  const custom = Symbol.for("nodejs.util.promisify.custom");
  if (original[custom]) childProcess[name][custom] = (...args) => {
    if (name === "execFile" && args[0] === ${JSON.stringify(process.execPath)} && args[1]?.[0] === "scripts/release-ci-summary.mjs") {
      fsAppend(JSON.stringify(args[1]));
      if (${JSON.stringify(seal)} === "accepted") return Promise.resolve({ stdout: '{"valid":true}', stderr: "" });
      return Promise.reject(Object.assign(new Error("verification fixture"), { stdout: JSON.stringify({ valid: false, refreshable: ${seal === "needs-refresh"} }) }));
    }
    return guarded(original[custom])(...args);
  };
}
syncBuiltinESMExports();
${clockStep ? `let ticks = 0; const now = Date.now(); Date.now = () => now + ticks++ * ${clockStep};` : ""}
`,
  );
  const gh = join(directory, "gh");
  writeFileSync(
    gh,
    `#!${process.execPath}
import fs from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
fs.appendFileSync("calls.jsonl", JSON.stringify(args) + "\\n");
const reject = () => { console.error("unplanned or mutating request"); process.exit(23); };
const legacy = ${legacy};
if (legacy && args[0] === "run" && args[1] === "download" && args[2] === "77") {
  const name = args[args.indexOf("--name") + 1];
  if (name !== "full-release-execution-plan-77" && !name.startsWith("full-release-decision-77-")) reject();
  const decision = name.startsWith("full-release-decision-");
  fs.copyFileSync(decision ? "legacy-decision.json" : "legacy-plan.json", join(args[args.indexOf("--dir") + 1], decision ? "full-release-decision.json" : "full-release-execution-plan.json"));
  process.exit(0);
}
if (args[0] !== "api" || (!legacy && (!args.includes("GET") || !args.includes("github.com"))) || (${args[0] !== "watch"} && !args.includes("Cache-Control: max-age=0") && !args.some(arg => arg === "repos/${REPOSITORY}/contents/scripts/lib/release-validation-waivers.json?ref=${SHA}"))) reject();
if (!legacy && (args.includes("--include") || args.includes("--paginate"))) reject();
let path = args.find(a => a.startsWith("repos/"));
if (legacy && path.endsWith("/jobs?per_page=100")) path += "&page=1";
const table = JSON.parse(fs.readFileSync("responses.json", "utf8"));
if (!Object.hasOwn(table, path)) reject();
let value = table[path];
if (value.sequence) {
  const reads = fs.readFileSync("calls.jsonl", "utf8").trim().split("\\n").map(JSON.parse).filter(a => a.includes(path)).length;
  value = value.sequence[Math.min(reads - 1, value.sequence.length - 1)];
}
if (value.failure) { console.error(value.failure); process.exit(1); }
if (legacy && args.includes("--include")) process.stdout.write("HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n");
if (legacy && value.jobs) process.stdout.write(value.jobs.map(job => JSON.stringify(job)).join("\\n"));
else if (value.binary) process.stdout.write(Buffer.from(value.binary, "base64"));
else if (value.raw) process.stdout.write(value.raw);
else process.stdout.write(JSON.stringify(value));
`,
  );
  chmodSync(gh, 0o755);
  try {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        join(directory, "no-network.mjs"),
        join(process.cwd(), "scripts/frv.mjs"),
        ...args,
      ],
      {
        cwd: directory,
        encoding: "utf8",
        timeout: 30_000,
        env: {
          HOME: directory,
          PATH: directory,
          ...(explicitBinary ? { OPENCLAW_GH_BIN: gh, GH_TOKEN: "synthetic-fixture-token" } : {}),
        },
      },
    );
    let calls: string[][] = [];
    try {
      calls = readFileSync(join(directory, "calls.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
    } catch {}
    return { ...result, calls };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("publication status real CLI", () => {
  it.each([false, true])(
    "keeps verified qualification separate from publication inputs without changing JSON (json=%s)",
    async (json) => {
      const result = await runPublicationCli(publicationFixture(), [
        "verify",
        "--run",
        "77",
        ...(json ? ["--json"] : []),
      ]);
      expect(result.status, result.stderr).toBe(0);
      if (json) {
        expect(JSON.parse(result.stdout)).toEqual({ valid: true });
      } else {
        expect(result.stdout).toContain("VERIFIED: Full Release Validation run 77");
        expect(result.stdout).toContain(`Qualification tooling (Q): ${SHA}`);
        expect(result.stdout.split("\n").find((line) => line.startsWith("Candidate inputs:"))).toBe(
          `Candidate inputs: --target-sha ${TARGET_SHA} --full-release-validation-run-id 77 --release-profile beta --skip-dispatch`,
        );
        expect(result.stdout).toContain(
          "Supply independently pinned publication tooling (P) via --workflow-sha <P> or --publish-workflow-ref <tag>",
        );
      }
    },
  );

  it.each(["current grant", "removed grant", "missing ledger", "forbidden"])(
    "joins publication status with authenticated Q policy: %s",
    async (mode) => {
      const fixture = publicationFixture();
      const failed = mode === "current grant" || mode === "removed grant";
      const failedJob = {
        ...job("synthetic joined failure", "failure"),
        id: 1010,
        run_id: 101,
        run_attempt: 1,
      };
      if (failed) {
        const composite = composeReleaseAttemptJobs([{ runAttempt: 1, jobs: [failedJob] }], {
          plannedRunAttempt: 1,
          effectiveRunAttempt: 1,
        });
        Object.assign(fixture.manifest, {
          validationInputs: { targetVersion: "2099.1.1" },
          childEvidence: {
            normalCi: {
              runId: "101",
              plannedRunAttempt: 1,
              effectiveRunAttempt: 1,
              observedRunAttempts: [1],
              jobs: composite.jobs,
              compositeJobsSha256: composite.sha256,
              dispatchActor: "github-actions[bot]",
              triggeringActor: "github-actions[bot]",
              repository: REPOSITORY,
            },
          },
        });
        fixture.executionPlan.targetVersion = "2099.1.1";
        fixture.executionPlan.sha256 = releaseExecutionPlanSha256(fixture.executionPlan);
        fixture.manifest.executionPlanSha256 = fixture.executionPlan.sha256;
      }
      const result = await runPublicationCli(fixture, undefined, (responses) => {
        const sourcePath = "scripts/lib/release-validation-waivers.json";
        const prefix = "repos/" + REPOSITORY + "/";
        const contents = (path: string, source: string) => ({
          type: "file",
          path,
          encoding: "base64",
          size: Buffer.byteLength(source),
          content: Buffer.from(source).toString("base64"),
          sha: createHash("sha1")
            .update("blob " + Buffer.byteLength(source) + "\0" + source)
            .digest("hex"),
        });
        responses[prefix + "contents/" + sourcePath + "?ref=" + SHA] = failed
          ? contents(
              sourcePath,
              JSON.stringify({
                schema: "openclaw.release-validation-waivers/v1",
                waivers:
                  mode === "current grant"
                    ? [
                        {
                          targetVersion: "2099.1.1",
                          childRole: "normalCi",
                          jobName: failedJob.name,
                          reason: "Synthetic joined status grant",
                        },
                      ]
                    : [],
              }),
            )
          : {
              failure:
                mode === "forbidden" ? "gh: Forbidden (HTTP 403)" : "gh: Not Found (HTTP 404)",
            };
        if (failed) {
          Object.assign(responses[prefix + "actions/runs/101"] as object, {
            conclusion: "failure",
          });
          responses[prefix + "actions/runs/101/attempts/1/jobs?per_page=100&page=1"] = {
            total_count: 1,
            jobs: [failedJob],
          };
        }
      });
      const value = JSON.parse(result.stdout);
      const accepted = mode === "current grant";
      expect(result.status, result.stderr + result.stdout).toBe(accepted ? 0 : 1);
      expect(value.publication.collection.complete).toBe(accepted);
      if (accepted) {
        expect(value.publication.relationship.status).toBe("verified");
      }
      expect(result.calls.flat()).not.toContain("POST");
    },
  );

  it.each([
    "failed publisher",
    "truncated packages",
    "successful verification",
    "unattempted verification",
  ])("projects %s without confusing readback and publication", async (kind) => {
    const fixture = publicationFixture();
    if (kind === "truncated packages") {
      Object.assign(fixture.diagnostic.stages.pluginNpm, {
        packages: [
          { name: "@openclaw/first", state: "success", publication: "observed", error: null },
          {
            name: "@openclaw/second",
            state: "failure",
            publication: "unknown",
            error: { class: "registry-not-visible", status: 1 },
          },
        ],
        packagesTruncated: true,
      });
    } else if (kind === "successful verification") {
      fixture.diagnostic.verification = "success";
      fixture.diagnostic.stages.binding.state = "failure";
      fixture.diagnostic.stages.assets.state = "failure";
      fixture.publisher.conclusion = "success";
      fixture.publisherJobs.push({
        ...job("Finalize GitHub release", "skipped"),
        id: 8802,
        run_id: 88,
        run_attempt: 1,
        steps: [],
      });
    } else if (kind === "unattempted verification") {
      fixture.diagnostic.verification = "unattempted";
      fixture.diagnostic.stages.coreNpm.state = "unattempted";
      fixture.diagnostic.stages.coreNpm.publication = "unknown";
    }
    validateParentManifest(fixture.manifest, {
      runId: "77",
      runAttempt: 2,
      workflowRef: SOURCE_REF,
      workflowSha: SHA,
    });
    const result = await runPublicationCli(fixture);
    const value = JSON.parse(result.stdout);
    const publication = value.publication;
    expect(result.status, result.stderr + result.stdout).toBe(
      kind === "truncated packages" ? 1 : 0,
    );
    expect(publication.relationship).toMatchObject({
      status: "verified",
      originalPlanAttempt: 1,
      validationAttempt: 2,
    });
    expect(publication.publisher).toMatchObject({
      runId: "88",
      runAttempt: 1,
      conclusion: kind === "successful verification" ? "success" : "failure",
    });
    expect(publication.release).toEqual({
      version: "2026.9.9",
      tag: "v2026.9.9",
      distTag: "latest",
      sourceSha: TARGET_SHA,
    });
    expect(publication.surfaces.activation.operation.state).toBe("unknown");
    expect(value.children).toHaveLength(4);
    if (kind === "truncated packages") {
      expect(publication.collection.error).toBe("incomplete");
      expect(publication.surfaces.pluginNpm.packages).toHaveLength(2);
      expect(publication.surfaces.pluginNpm.packages[0].publication).toBe("observed");
      expect(publication.surfaces.pluginNpm.packages[1].error.class).toBe("registry-not-visible");
    } else if (kind === "successful verification") {
      expect(publication.verification.state).toBe("success");
      expect(publication.binding.state).toBe("failure");
      expect(publication.assets.state).toBe("failure");
      expect(publication.surfaces.activation.jobs[0].conclusion).toBe("skipped");
    } else if (kind === "unattempted verification") {
      expect(publication.surfaces.coreNpm).toMatchObject({
        selection: "unknown",
        verificationSelection: "unknown",
        operation: { state: "unknown" },
        verification: { state: "unattempted" },
      });
    } else {
      expect(publication.surfaces.coreNpm.verification.state).toBe("success");
      expect(publication.surfaces.pluginNpm.verification.state).toBe("failure");
    }
  });

  it.each([
    ["status", "--run", "77", "--publication-run"],
    ["status", "--run", "77", "--publication-run", "0"],
    ["status", "--run", "77", "--publication-run", "9007199254740992"],
    ["status", "--run", "77", "--publication-run", "88", "--publication-run", "89"],
    ["status", "--run", "77", "--run", "78", "--publication-run", "88"],
    ["status", "--run", "77", "--publication-run", "88", "--repo", "../private"],
    ["continue", "--failed", "--run", "77", "--publication-run", "88"],
    ["verify", "--run", "77", "--publication-run", "88"],
  ])("rejects invalid selectors before any read: %j", async (...args) => {
    const result = await runPublicationCli(publicationFixture(), args);
    expect(result.status).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.stderr).toContain("publication observation: usage");
  });

  it("uses the selected explicit binary without Node fetch and keeps the text section separate", async () => {
    const result = await runPublicationCli(
      publicationFixture(),
      ["status", "--run", "77", "--publication-run", "88"],
      undefined,
      true,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Publication observation (not release authorization)");
    expect(result.stdout).toContain("selected-attempt=2");
    expect(result.stdout).toContain(
      `release: version=2026.9.9 tag=v2026.9.9 dist-tag=latest source-sha=${TARGET_SHA} (producer diagnostic)`,
    );
    expect(result.stdout).toContain("pnpm release:stable 2026.9.9 --status");
    expect(result.stdout).toContain("Website deployment is not observed here");
    expect(result.stdout).toContain(
      "pluginNpm: selection=unknown operation=unknown verification=failure",
    );
    expect(result.calls.every((call) => call[0] === "api" && call.includes("GET"))).toBe(true);
    expect(result.stdout + result.stderr).not.toContain("synthetic-fixture-token");
  });

  it.each([
    [
      "foreign repository",
      (fixture: ReturnType<typeof publicationFixture>) => {
        fixture.publisher.repository.full_name = "other/repository";
      },
    ],
    [
      "foreign event",
      (fixture) => {
        fixture.publisher.event = "push";
      },
    ],
    [
      "foreign path",
      (fixture) => {
        fixture.publisher.path = ".github/workflows/other.yml";
      },
    ],
    [
      "foreign path suffix",
      (fixture) => {
        fixture.publisher.path = `${PUBLISH_PATH}@main`;
      },
    ],
    [
      "wrong producer run",
      (fixture) => {
        fixture.diagnostic.context.parentRunId = "89";
      },
    ],
    [
      "wrong producer attempt",
      (fixture) => {
        fixture.diagnostic.context.parentRunAttempt = "2";
      },
    ],
    [
      "wrong tooling",
      (fixture) => {
        fixture.diagnostic.context.toolingSha = SHA;
      },
    ],
    [
      "wrong full ref",
      (fixture) => {
        fixture.diagnostic.context.suppliedToolingRef = "refs/heads/main";
      },
    ],
    [
      "wrong validation root",
      (fixture) => {
        fixture.diagnostic.context.validationEvidence.runId = "78";
      },
    ],
    [
      "future validation attempt",
      (fixture) => {
        fixture.diagnostic.context.validationEvidence.runAttempt = "3";
      },
    ],
    [
      "wrong candidate",
      (fixture) => {
        fixture.diagnostic.context.requestedSourceSha = PUBLISH_SHA;
      },
    ],
    [
      "wrong source attempt",
      (fixture) => {
        fixture.manifest.sourceParentRunAttempt = 2;
      },
    ],
    [
      "wrong plan checksum",
      (fixture) => {
        fixture.manifest.executionPlanSha256 = "0".repeat(64);
      },
    ],
    [
      "wrong manifest tooling",
      (fixture) => {
        fixture.manifest.workflowSha = PUBLISH_SHA;
      },
    ],
    [
      "unsuccessful upload",
      (fixture) => {
        fixture.publisherJobs[0]!.steps[0]!.conclusion = "failure";
      },
    ],
  ] satisfies [string, (fixture: ReturnType<typeof publicationFixture>) => void][])(
    "refuses %s",
    async (_name, mutate) => {
      const fixture = publicationFixture();
      mutate(fixture);
      const result = await runPublicationCli(fixture);
      expect(result.status, result.stdout).toBe(1);
      expect(JSON.parse(result.stdout).publication.collection.complete).toBe(false);
      expect(result.calls.every((call) => call[0] === "api" && call.includes("GET"))).toBe(true);
    },
  );

  it.each([
    "workflow-id",
    "artifact-digest",
    "artifact-size",
    "artifact-producer",
    "duplicate-name",
    "duplicate-id",
    "count-gap",
  ])("rejects independently observed %s", async (kind) => {
    const result = await runPublicationCli(publicationFixture(), undefined, (responses) => {
      const prefix = `repos/${REPOSITORY}/actions/`;
      const metadata = responses[`${prefix}artifacts/3`] as Record<string, unknown>;
      const list = responses[`${prefix}runs/88/artifacts?per_page=100&page=1`] as {
        total_count: number;
        artifacts: unknown[];
      };
      if (kind === "workflow-id") {
        Object.assign(responses[`${prefix}workflows/800`] as object, { id: 801 });
      }
      if (kind === "artifact-digest") {
        metadata.digest = `sha256:${"0".repeat(64)}`;
      }
      if (kind === "artifact-size") {
        metadata.size_in_bytes = 2 * 1024 * 1024 + 1;
      }
      if (kind === "artifact-producer") {
        metadata.workflow_run = { id: 89, head_sha: PUBLISH_SHA };
      }
      if (kind === "duplicate-name") {
        list.artifacts.push({ ...metadata, id: 33 });
        list.total_count++;
      }
      if (kind === "duplicate-id") {
        list.artifacts.push(metadata);
        list.total_count++;
      }
      if (kind === "count-gap") {
        list.total_count++;
      }
    });
    expect(result.status, result.stdout).toBe(1);
    expect(JSON.parse(result.stdout).publication.collection.complete).toBe(false);
  });

  it.each(["missing", "expired", "legacy-only", "unsupported", "incomplete-link"])(
    "keeps authenticated historical %s unknown, not failed publication",
    async (kind) => {
      const fixture = publicationFixture();
      if (kind === "unsupported") {
        fixture.diagnostic.schemaVersion = 2;
      }
      if (kind === "incomplete-link") {
        Reflect.set(fixture.diagnostic.context.validationEvidence, "runAttempt", null);
      }
      const result = await runPublicationCli(fixture, undefined, (responses) => {
        const listPath = `repos/${REPOSITORY}/actions/runs/88/artifacts?per_page=100&page=1`;
        if (kind === "missing") {
          responses[listPath] = { total_count: 0, artifacts: [] };
        }
        if (kind === "legacy-only") {
          responses[listPath] = {
            total_count: 1,
            artifacts: [{ id: 99, name: "openclaw-release-postpublish-evidence-v2026.9.9" }],
          };
        }
        if (kind === "expired") {
          Object.assign(responses[`repos/${REPOSITORY}/actions/artifacts/3`] as object, {
            expired: true,
          });
        }
      });
      expect(result.status, result.stdout).toBe(0);
      const publication = JSON.parse(result.stdout).publication;
      expect(publication.collection.complete).toBe(true);
      expect(publication.relationship.status).toBe("unverified");
      expect(publication.surfaces.coreNpm.operation.state).toBe("unknown");
      expect(publication.diagnostics.state).toBe(kind === "incomplete-link" ? "available" : kind);
    },
  );

  it("classifies failed artifact reads as unavailable, never absence", async () => {
    const result = await runPublicationCli(publicationFixture(), undefined, (responses) => {
      responses[`repos/${REPOSITORY}/actions/runs/88/artifacts?per_page=100&page=1`] = {
        failure: "404 unavailable: /private/fixture/credential synthetic-secret",
      };
    });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).publication.collection).toEqual({
      complete: false,
      error: "transport",
    });
    expect(result.stdout + result.stderr).not.toMatch(
      /synthetic-secret|private\/fixture|quota|404 unavailable/u,
    );
  });

  it("keeps Docker-only readback and advisory VCR API step conclusions separate from writer receipts", async () => {
    const fixture = publicationFixture();
    fixture.publisherJobs.push(
      {
        ...job("Verify already-published core npm package"),
        id: 8802,
        run_id: 88,
        run_attempt: 1,
        steps: [],
      },
      {
        ...job("Publish Docker images / publish"),
        id: 8803,
        run_id: 88,
        run_attempt: 1,
        steps: [],
      },
      {
        ...job("Mirror Docker images to Vercel Container Registry / mirror", "failure"),
        id: 8804,
        run_id: 88,
        run_attempt: 1,
        steps: [
          {
            number: 1,
            name: "Copy and verify immutable release images",
            status: "completed",
            conclusion: "success",
          },
          {
            number: 2,
            name: "Run custom-image Sandbox smoke",
            status: "completed",
            conclusion: "failure",
          },
          {
            number: 3,
            name: "Promote and verify channel aliases",
            status: "completed",
            conclusion: "skipped",
          },
        ],
      },
    );
    const result = await runPublicationCli(fixture);
    expect(result.status).toBe(0);
    const surfaces = JSON.parse(result.stdout).publication.surfaces;
    expect(surfaces.coreNpm.registryObservation.state).toBe("observed");
    expect(surfaces.coreNpm.operation.state).toBe("unknown");
    expect(surfaces.docker.children).toEqual([]);
    expect(surfaces.vcr.advisory).toBe(true);
    expect(
      surfaces.vcr.jobs[0].steps.map((step: { conclusion: string }) => step.conclusion),
    ).toEqual(["success", "failure", "skipped"]);
  });

  it.each(["openclaw-npm-release", "wrong"])(
    "observes supplied children only for %s workflow",
    async (workflow) => {
      const fixture = publicationFixture();
      Reflect.set(fixture.diagnostic.children.openclawNpm!, "suppliedRunId", "909");
      const result = await runPublicationCli(fixture, undefined, (responses) => {
        responses[`repos/${REPOSITORY}/actions/runs/909`] = {
          ...fixture.publisher,
          id: 909,
          workflow_id: 9090,
          path: `.github/workflows/${workflow}.yml`,
          ...(workflow === "wrong"
            ? {}
            : {
                run_attempt: 3,
                head_sha: SHA,
                head_branch: "older-tooling",
                conclusion: "success",
              }),
        };
        responses[`repos/${REPOSITORY}/actions/workflows/9090`] = {
          id: 9090,
          path: `.github/workflows/${workflow}.yml`,
        };
      });
      const publication = JSON.parse(result.stdout).publication;
      expect(result.status).toBe(workflow === "wrong" ? 1 : 0);
      expect(publication.relationship.status).toBe("verified");
      if (workflow === "wrong") {
        expect(publication.collection.error).toBe("identity-mismatch");
      } else {
        expect(publication.surfaces.coreNpm.children).toEqual([
          {
            runId: "909",
            workflowSha: SHA,
            workflowRef: "older-tooling",
            recordedAttempt: null,
            observedAttempt: 3,
            status: "completed",
            conclusion: "success",
            relation: "supplied",
          },
        ]);
      }
    },
  );

  it.each(["transport", "workflow", "attempt-limit"])(
    "authenticates the publisher before a validation child %s failure",
    async (kind) => {
      const result = await runPublicationCli(publicationFixture(), undefined, (responses) => {
        const path = `repos/${REPOSITORY}/actions/runs/101`;
        if (kind === "transport") {
          responses[path] = { failure: "403" };
        } else {
          Object.assign(
            responses[path] as object,
            kind === "workflow"
              ? { path: ".github/workflows/wrong.yml" }
              : { run_attempt: 100000000 },
          );
        }
      });
      expect(result.status).toBe(1);
      const publication = JSON.parse(result.stdout).publication;
      expect(publication.collection.complete).toBe(false);
      expect(publication.relationship.status).toBe("verified");
      expect(publication.surfaces.coreNpm.registryObservation.state).toBe("observed");
    },
  );

  it.each([
    ["101", "advances", false],
    ["77", "advances", false],
    ["88", "advances", false],
    ["77", "unavailable", false],
    ["88", "unavailable", false],
    ["77", "completes", false],
    ["88", "completes", false],
    ["77", "changes SHA", false],
    ["88", "changes SHA", false],
    ["77", "advances", true],
    ["88", "advances", true],
    ["77", "unavailable", true],
    ["88", "unavailable", true],
  ] as const)(
    "rechecks run %s when it %s (child collection failure=%s)",
    async (runId, outcome, childFailure) => {
      const path = `repos/${REPOSITORY}/actions/runs/${runId}`;
      const result = await runPublicationCli(publicationFixture(), undefined, (responses) => {
        const before = responses[path] as { run_attempt: number };
        const after = {
          advances: { ...before, run_attempt: before.run_attempt + 1 },
          unavailable: { failure: "403" },
          completes: { ...before, display_title: "Updated workflow display title" },
          "changes SHA": { ...before, head_sha: "f".repeat(40) },
        }[outcome];
        responses[path] = {
          sequence: [
            outcome === "completes"
              ? { ...before, status: "in_progress", conclusion: null }
              : before,
            after,
          ],
        };
        if (childFailure) {
          responses[`repos/${REPOSITORY}/actions/runs/101`] = { failure: "403" };
        }
      });
      const complete = outcome === "completes";
      const error =
        outcome === "advances"
          ? "attempt-changed"
          : outcome === "unavailable"
            ? "transport"
            : "identity-mismatch";
      const publication = JSON.parse(result.stdout).publication;
      expect(result.status, result.stderr).toBe(complete ? 0 : 1);
      expect(publication.collection).toEqual({ complete, error: complete ? null : error });
      expect(publication.relationship.status).toBe(
        complete || runId === "101"
          ? "verified"
          : outcome === "unavailable"
            ? "unverified"
            : "invalid",
      );
      if (!complete && runId !== "101") {
        expect(publication.relationship.reason).toBe(error);
      }
      expect(publication.surfaces.coreNpm.registryObservation.state).toBe("observed");
      expect(result.calls.filter((call) => call.includes(path))).toHaveLength(2);
    },
  );

  it.each(["passive", "active"])(
    "bounds %s twenty-digit IDs before metadata reads",
    async (kind) => {
      const fixture = publicationFixture();
      Object.assign(
        fixture.diagnostic.children.pluginNpm!,
        kind === "active"
          ? {
              suppliedRunId: "12345678901234567890",
            }
          : {
              readbackArtifactId: "12345678901234567890",
              packageArtifactId: "12345678901234567",
              producerRunAttempt: "12345678901234567890",
            },
      );
      const result = await runPublicationCli(fixture);
      const publication = JSON.parse(result.stdout).publication;
      expect(result.status).toBe(kind === "active" ? 1 : 0);
      expect(publication.relationship.status).toBe("verified");
      expect(publication.surfaces.coreNpm.registryObservation.state).toBe("observed");
      if (kind === "active") {
        expect(publication.collection.error).toBe("limits");
      }
      expect(result.calls.flat().join(" ")).not.toContain("123456789012345");
    },
  );

  it.each(["main", "foreign", null])(
    "binds normal ClawHub dispatches to their recorded child ref %s",
    async (childRef) => {
      const fixture = publicationFixture();
      const parentRef = childRef === null ? PUBLISH_REF : "tideclaw/alpha/fixture";
      const fullRef = `refs/${childRef === null ? "tags" : "heads"}/${parentRef}`;
      fixture.publisher.head_branch = parentRef;
      fixture.publisher.path = `${PUBLISH_PATH}@${fullRef}`;
      fixture.diagnostic.context.suppliedToolingRef = fullRef;
      if (childRef !== null) {
        fixture.diagnostic.selection.clawHubWorkflowRef = "main";
      }
      const result = await runPublicationCli(fixture, undefined, async (responses, artifact) => {
        await artifact(4, fixture.publisher, "openclaw-release-children-88-1", "dispatch.json", {
          schemaVersion: 1,
          repository: REPOSITORY,
          parentRunId: "88",
          parentRunAttempt: "1",
          parentWorkflow: PUBLISH_PATH,
          toolingRef: parentRef,
          toolingFullRef: fullRef,
          toolingSha: PUBLISH_SHA,
          candidateSha: TARGET_SHA,
          normalClawHubRunId: childRef === null ? null : "909",
          normalClawHubRunAttempt: childRef === null ? null : "1",
        });
        if (childRef !== null) {
          responses[`repos/${REPOSITORY}/actions/runs/909`] = {
            ...fixture.publisher,
            id: 909,
            workflow_id: 9090,
            head_branch: childRef,
            path: ".github/workflows/plugin-clawhub-release.yml",
          };
          responses[`repos/${REPOSITORY}/actions/workflows/9090`] = {
            id: 9090,
            path: ".github/workflows/plugin-clawhub-release.yml",
          };
        }
      });
      expect(result.status).toBe(childRef === "foreign" ? 1 : 0);
      const publication = JSON.parse(result.stdout).publication;
      expect(publication.relationship.status).toBe("verified");
      expect(publication.dispatches[0]).toMatchObject({
        scope: "normal-clawhub",
        state: childRef === null ? "not-dispatched" : "acknowledged",
      });
      expect(publication.surfaces.pluginNpm.selection).toBe("unknown");
      if (childRef === "main") {
        expect(publication.surfaces.clawHub.children[0]).toMatchObject({
          runId: "909",
          workflowRef: "main",
          workflowSha: PUBLISH_SHA,
          recordedAttempt: 1,
        });
      }
    },
  );

  it.each(["in_progress", "failure", "legacy-failure"])(
    "observes detached Windows %s without equating acknowledgement and promotion",
    async (state) => {
      const failed = state !== "in_progress";
      const fixture = publicationFixture();
      fixture.publisherJobs.push({
        ...job("Dispatch Windows assets after publication"),
        id: 8802,
        run_id: 88,
        run_attempt: 1,
        steps: [
          {
            number: 1,
            name: "Upload Windows dispatch evidence",
            status: "completed",
            conclusion: "success",
          },
        ],
      });
      const native = {
        ...fixture.publisher,
        id: 909,
        workflow_id: 9090,
        path: ".github/workflows/windows-node-release.yml",
        status: failed ? "completed" : "in_progress",
        conclusion: failed ? "failure" : null,
      };
      const dispatch = {
        tag: "v2026.9.9",
        sourceTag: "windows-v1",
        installerDigests: "fixture-digests",
        state: "dispatched",
        childRunId: "909",
      };
      const result = await runPublicationCli(fixture, undefined, async (responses, artifact) => {
        await artifact(
          4,
          fixture.publisher,
          "windows-release-dispatch-88-1",
          "windows-dispatch.json",
          dispatch,
        );
        responses[`repos/${REPOSITORY}/actions/runs/909`] = native;
        responses[`repos/${REPOSITORY}/actions/workflows/9090`] = { id: 9090, path: native.path };
        responses[`repos/${REPOSITORY}/actions/runs/909/artifacts?per_page=100&page=1`] = {
          total_count: 0,
          artifacts: [],
        };
        if (failed) {
          await artifact(5, native, "windows-release-promotion-909-1", "windows-promotion.json", {
            schemaVersion: 1,
            ...dispatch,
            outcome: "success",
            runUrl: `https://github.com/${REPOSITORY}/actions/runs/909`,
          });
          responses[`repos/${REPOSITORY}/actions/runs/909/attempts/1/jobs?per_page=100&page=1`] = {
            total_count: 1,
            jobs: [
              {
                ...job(
                  state === "legacy-failure"
                    ? "Promote signed Windows installers"
                    : "Record detached Windows outcome",
                  state === "legacy-failure" ? "failure" : "success",
                ),
                id: 9091,
                run_id: 909,
                run_attempt: 1,
                steps: [
                  {
                    number: 1,
                    name: "Upload Windows promotion evidence",
                    status: "completed",
                    conclusion: "success",
                  },
                ],
              },
            ],
          };
        }
      });
      expect(result.status, result.stdout).toBe(0);
      const surface = JSON.parse(result.stdout).publication.surfaces.nativeWindows;
      expect(surface.target).toEqual({ tag: "v2026.9.9", sourceTag: "windows-v1" });
      expect(surface.children[0].recordedAttempt).toBeNull();
      expect(surface.children[0].status).toBe(native.status);
      expect(surface.children[0].conclusion).toBe(native.conclusion);
      expect(surface.operation.state).toBe("unknown");
      expect(surface.terminalMarker.state).toBe(failed ? "success" : "unknown");
      if (failed) {
        expect(surface.jobs).toContainEqual({
          jobId: 9091,
          runId: "909",
          runAttempt: 1,
          status: "completed",
          conclusion: state === "legacy-failure" ? "failure" : "success",
          steps: [],
        });
      }
    },
  );

  it.each([
    ["unconfirmed", "dispatch-unconfirmed"],
    ["awaiting", "awaiting-admission"],
    ["admitted", "success"],
    ["rejected", "failure"],
    ["wrong-source", "success"],
    ["foreign-request", "success"],
    ["legacy-attempt", "request-attempt-unknown"],
  ])("correlates the Linux builder through its owner admission (%s)", async (kind, operation) => {
    const fixture = publicationFixture();
    fixture.publisherJobs.push({
      ...job(
        "Request Linux assets after publication",
        kind === "unconfirmed" ? "failure" : "success",
      ),
      id: 8810,
      run_id: 88,
      run_attempt: 1,
      steps: [
        {
          number: 1,
          name: "Retain Linux request evidence",
          status: "completed",
          conclusion: "success",
        },
      ],
    });
    const request = {
      ...fixture.publisher,
      id: 909,
      workflow_id: 9090,
      head_branch: "main",
      head_sha: SHA,
      created_at: "2026-08-02T00:00:00Z",
      path: ".github/workflows/linux-app-release-request.yml",
      run_attempt: 1,
      display_title: "Linux App Release Request [v2026.8.2] desktop=false",
      conclusion: "success",
    };
    const builder = {
      ...request,
      id: 910,
      workflow_id: 9100,
      event: "workflow_run",
      path: ".github/workflows/linux-app-release.yml",
      display_title: "Linux App Release request=909 attempt=1",
      head_sha: kind === "rejected" ? "f".repeat(40) : SHA,
      conclusion: kind === "rejected" ? "failure" : "success",
    };
    const result = await runPublicationCli(fixture, undefined, async (responses, artifact) => {
      const tag = fixture.diagnostic.context.releaseTag!;
      request.display_title = `Linux App Release Request [${tag}] desktop=false`;
      await artifact(4, fixture.publisher, "linux-release-dispatch-88-1", "linux-dispatch.json", {
        tag,
        sourceSha: TARGET_SHA,
        state: kind === "unconfirmed" ? "dispatch-unconfirmed" : "request-dispatched",
        requestRunId: kind === "unconfirmed" ? undefined : "909",
        requestRunAttempt: ["unconfirmed", "legacy-attempt"].includes(kind) ? undefined : "1",
        workflowSha: kind === "unconfirmed" ? undefined : SHA,
      });
      if (kind === "unconfirmed") {
        return;
      }
      responses[`repos/${REPOSITORY}/actions/runs/909`] = request;
      responses[`repos/${REPOSITORY}/actions/runs/909/attempts/1`] = request;
      responses[`repos/${REPOSITORY}/actions/workflows/9090`] = { id: 9090, path: request.path };
      responses[
        `repos/${REPOSITORY}/actions/workflows/linux-app-release.yml/runs?event=workflow_run&branch=main&created=%3E%3D2026-08-02T00%3A00%3A00Z&per_page=100&page=1`
      ] = {
        total_count: kind === "awaiting" ? 1 : 2,
        workflow_runs: [
          { ...builder, id: 999, display_title: "Linux App Release request=908 attempt=1" },
          ...(kind === "awaiting" ? [] : [builder]),
        ],
      };
      if (kind === "awaiting") {
        return;
      }
      responses[`repos/${REPOSITORY}/actions/runs/910`] = builder;
      responses[`repos/${REPOSITORY}/actions/workflows/9100`] = { id: 9100, path: builder.path };
      await artifact(
        5,
        builder,
        "linux-release-admission-909-1-910-1",
        "linux-release-admission.json",
        {
          schemaVersion: 1,
          repository: REPOSITORY,
          request: {
            runId: kind === "foreign-request" ? "908" : "909",
            runAttempt: "1",
            headSha: SHA,
          },
          builder: { runId: "910", runAttempt: "1", toolingSha: builder.head_sha },
          tag: kind === "rejected" ? null : tag,
          sourceSha:
            kind === "rejected" ? null : kind === "wrong-source" ? "e".repeat(40) : TARGET_SHA,
          admission: kind === "rejected" ? "rejected" : "admitted",
        },
      );
      responses[`repos/${REPOSITORY}/actions/runs/910/attempts/1/jobs?per_page=100&page=1`] = {
        total_count: 1,
        jobs: [
          {
            ...job("Validate release tag", builder.conclusion),
            id: 9101,
            run_id: 910,
            run_attempt: 1,
            steps: [
              {
                number: 1,
                name: "Retain Linux builder admission",
                status: "completed",
                conclusion: "success",
              },
            ],
          },
        ],
      };
    });
    const surface = JSON.parse(result.stdout).publication.surfaces.nativeLinux;
    const mismatch = ["wrong-source", "foreign-request"].includes(kind);
    expect(result.status, result.stderr + result.stdout).toBe(mismatch ? 1 : 0);
    expect(surface.operation.state).toBe(operation);
    expect(surface.children.map((child: { runId: string }) => child.runId)).toEqual(
      ["unconfirmed", "awaiting", "legacy-attempt"].includes(kind) ? [] : ["910"],
    );
    expect(surface.terminalMarker.state).toBe(
      kind === "rejected" ? "rejected" : kind === "admitted" ? "admitted" : "unknown",
    );
    expect(surface.verification.state).toBe("unknown");
  });

  it.each(["complete", "denied", "duplicate", "changed-total"])(
    "handles a second artifact page: %s",
    async (kind) => {
      const result = await runPublicationCli(publicationFixture(), undefined, (responses) => {
        const prefix = `repos/${REPOSITORY}/actions/runs/88/artifacts?per_page=100&page=`;
        const first = responses[`${prefix}1`] as { artifacts: unknown[] };
        const diagnostic = first.artifacts[0];
        responses[`${prefix}1`] = {
          total_count: 101,
          artifacts: Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i, name: `other-${i}` })),
        };
        responses[`${prefix}2`] =
          kind === "denied"
            ? { failure: "403" }
            : {
                total_count: kind === "changed-total" ? 102 : 101,
                artifacts: [kind === "duplicate" ? { id: 1000, name: "duplicate" } : diagnostic],
              };
      });
      expect(result.status, result.stdout).toBe(kind === "complete" ? 0 : 1);
      expect(JSON.parse(result.stdout).publication.collection.complete).toBe(kind === "complete");
    },
  );

  it.each(["unexpected-entry", "expanded"])(
    "refuses %s archives before projecting diagnostics",
    async (kind) => {
      const fixture = publicationFixture();
      const result = await runPublicationCli(fixture, undefined, async (_responses, artifact) => {
        await artifact(
          3,
          fixture.publisher,
          "openclaw-release-postpublish-diagnostics-88-1",
          DIAGNOSTIC_FILE,
          fixture.diagnostic,
          (zip) => {
            if (kind === "unexpected-entry") {
              zip.file("extra.json", "{}");
            }
            if (kind === "expanded") {
              zip.file(DIAGNOSTIC_FILE, " ".repeat(128 * 1024 + 1));
            }
          },
        );
      });
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout).publication.verification.state).toBe("unknown");
    },
  );

  it.each(["metadata-drift", "postread-expiry", "page-limit", "json-limit"])(
    "bounds %s without fallback",
    async (kind) => {
      const result = await runPublicationCli(publicationFixture(), undefined, (responses) => {
        const metadataPath = `repos/${REPOSITORY}/actions/artifacts/3`;
        if (kind === "metadata-drift" || kind === "postread-expiry") {
          const original = responses[metadataPath] as object;
          responses[metadataPath] = {
            sequence: [
              original,
              {
                ...original,
                ...(kind === "metadata-drift" ? { id: 4 } : { expires_at: "2000-01-01T00:00:00Z" }),
              },
            ],
          };
        }
        if (kind === "page-limit") {
          responses[`repos/${REPOSITORY}/actions/runs/88/artifacts?per_page=100&page=1`] = {
            total_count: 1001,
            artifacts: [],
          };
        }
        if (kind === "json-limit") {
          responses[`repos/${REPOSITORY}/actions/runs/88`] = {
            raw: " ".repeat(2 * 1024 * 1024 + 1),
          };
        }
      });
      expect(result.status).toBe(1);
      expect(JSON.parse(result.stdout).publication.collection.complete).toBe(false);
    },
  );

  it("enforces the whole-command deadline independently of continuation settings", async () => {
    const result = await runPublicationCli(
      publicationFixture(),
      undefined,
      undefined,
      false,
      100000,
    );
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).publication.collection.error).toBe("deadline");
    expect(result.calls).toHaveLength(1);
  });

  it.each([
    [100, true],
    [100, false],
  ] as const)(
    "caps final output with %i steps (JSON=%s) without erasing observations",
    async (steps, json) => {
      const fixture = publicationFixture();
      Reflect.set(
        fixture.diagnostic.stages.pluginNpm,
        "packages",
        Array.from({ length: 256 }, (_, index) => ({
          name: `@openclaw/fixture-${index}`,
          state: "success",
          publication: "observed",
          error: null,
        })),
      );
      const args = [
        "status",
        "--run",
        "77",
        "--publication-run",
        "88",
        ...(json ? ["--json"] : []),
      ];
      const result = await runPublicationCli(fixture, args, (responses) => {
        const jobs = Array.from({ length: 999 }, (_, i) => ({
          ...job("Mirror Docker images to Vercel Container Registry / mirror"),
          id: 10000 + i,
          run_id: 88,
          run_attempt: 1,
          steps: Array.from({ length: steps }, (_step, index) => ({
            number: index + 1,
            name: "Copy and verify immutable release images",
            status: "completed",
            conclusion: "success",
          })),
        }));
        jobs.unshift(publicationFixture().publisherJobs[0]!);
        for (let page = 1; page <= 10; page++) {
          responses[
            `repos/${REPOSITORY}/actions/runs/88/attempts/1/jobs?per_page=100&page=${page}`
          ] = {
            total_count: jobs.length,
            jobs: jobs.slice((page - 1) * 100, page * 100),
          };
        }
      });
      expect(result.status).toBe(1);
      if (json) {
        const publication = JSON.parse(result.stdout).publication;
        expect(publication.collection).toEqual({
          complete: false,
          error: "limits",
          outputTruncated: true,
          validationStatusOmitted: true,
        });
        expect(publication.publisher).toMatchObject({ runId: "88", runAttempt: 1 });
        expect(publication.relationship).toMatchObject({
          status: "verified",
          originalPlanAttempt: 1,
          validationAttempt: 2,
        });
        expect(publication.diagnostics).toMatchObject({ state: "available", artifactId: 3 });
        expect(publication.surfaces.coreNpm.registryObservation.state).toBe("observed");
        expect(publication.surfaces.vcr.jobs).toHaveLength(4);
        expect(publication.surfaces.vcr.jobsOmitted).toBe(995);
        expect(publication.surfaces.vcr.jobs[0].steps).toHaveLength(steps);
        expect(publication.surfaces.vcr.jobs[0].steps[0].conclusion).toBe("success");
        expect(publication.surfaces.pluginNpm.packages).toHaveLength(4);
        expect(publication.surfaces.pluginNpm.packagesOmitted).toBe(252);
        expect(publication.surfaces.pluginNpm.packages[0]).toMatchObject({
          name: "@openclaw/fixture-0",
          state: "success",
          publication: "observed",
        });
      } else {
        expect(result.stdout).toContain("relationship: verified");
        expect(result.stdout).toContain("publisher: 88 attempt=1");
        expect(result.stdout).toContain("registry-observation=observed");
        expect(result.stdout).toContain("jobs omitted: 995");
        expect(result.stdout).toContain("packages omitted: 252");
        expect(result.stdout).toContain("validation detail omitted: output limit");
      }
      expect(Buffer.byteLength(result.stdout)).toBeLessThan(256 * 1024);
    },
  );

  it("preserves legacy status JSON and performs no publication reads without the selector", async () => {
    const result = await runPublicationCli(publicationFixture(), [
      "status",
      "--run",
      "77",
      "--json",
    ]);
    expect(result.status, result.stderr).toBe(0);
    const value = JSON.parse(result.stdout);
    expect(value.qualification).toMatchObject({ state: "passed", evidence: "accepted" });
    expect(value.children).toHaveLength(4);
    expect(value.passed).toHaveLength(4);
    expect(value.candidate).toMatchObject({ state: "current", tipSha: TARGET_SHA });
    expect(result.calls.flat().join(" ")).not.toMatch(
      /publication|runs\/88|workflows\/|artifacts\//u,
    );
  });

  it.each(["needs-refresh", "unavailable"] as const)(
    "labels green workloads with %s seal evidence separately",
    async (seal) => {
      const result = await runPublicationCli(
        publicationFixture(),
        ["status", "--run", "77", "--json"],
        undefined,
        false,
        0,
        seal,
      );
      expect(result.status, result.stderr).toBe(0);
      const value = JSON.parse(result.stdout);
      expect(value.passed).toHaveLength(4);
      expect(value.collectionComplete).toBe(seal !== "unavailable");
      expect(value.qualification).toMatchObject({
        state: seal === "needs-refresh" ? "blocked" : "observation-unavailable",
        evidence: seal,
      });
      expect(value.nextCommand).toContain(
        seal === "needs-refresh" ? "continue --failed --dry-run" : "verify",
      );
    },
  );

  it.each([
    [false, "Diagnostic Drain"],
    [true, "Diagnostic Drain"],
    [true, "Diagnostic Drain / Watch"],
  ] as const)(
    "keeps blocked Decision and active Diagnostic Drain distinct (json=%s, job=%s)",
    async (json, drainName) => {
      const fixture = publicationFixture();
      fixture.root.status = "in_progress";
      const result = await runPublicationCli(
        fixture,
        ["status", "--run", "77", ...(json ? ["--json"] : [])],
        (responses) => {
          responses[`repos/${REPOSITORY}/actions/runs/77/jobs?filter=all&per_page=100`] = {
            jobs: [
              {
                ...job(drainName),
                status: "in_progress",
                conclusion: null,
                run_attempt: 2,
              },
              { ...job("Prepare release npm artifacts", "failure"), run_attempt: 2 },
            ],
          };
        },
        false,
        0,
        "accepted",
        "blocked_diagnostics_running",
      );
      expect(result.status, result.stderr).toBe(0);
      if (json) {
        expect(JSON.parse(result.stdout)).toMatchObject({
          qualification: { state: "blocked", evidence: "pending" },
          drain: { status: "in_progress" },
          blockers: [
            {
              owner: "parent",
              job: "Prepare release npm artifacts",
              conclusion: "failure",
              runAttempt: 2,
            },
          ],
        });
        return;
      }
      expect(result.stdout).toContain("qualification: blocked; evidence: pending");
      expect(result.stdout).toContain("drain: in_progress");
      expect(result.stdout).toContain("actual test blocker");
      expect(result.stdout).toContain("Release Decision snapshot: blocked_diagnostics_running");
      expect(result.stdout).toContain("Diagnostic Drain is still collecting");
      expect(result.stdout).toContain(
        'blocker: parent job "Prepare release npm artifacts" failure (attempt 2)',
      );
      expect(result.stdout).toContain("next: pnpm frv watch --run 77");
    },
  );

  it("keeps an early Decision snapshot separate from a terminal Drain", async () => {
    const fixture = publicationFixture();
    fixture.root.conclusion = "failure";
    const result = await runPublicationCli(
      fixture,
      ["status", "--run", "77"],
      (responses) => {
        responses[`repos/${REPOSITORY}/actions/runs/77/jobs?filter=all&per_page=100`] = {
          jobs: [{ ...job("Diagnostic Drain"), run_attempt: 2 }],
        };
      },
      false,
      0,
      "accepted",
      "blocked_diagnostics_running",
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("qualification: blocked; evidence: not-accepted");
    expect(result.stdout).toContain("drain: completed success; active children: none");
    expect(result.stdout).toContain("Release Decision snapshot: blocked_diagnostics_running");
    expect(result.stdout).toContain("actual test blocker");
    expect(result.stdout).not.toContain("still collecting");
  });

  it("stops the shipped watcher on a current artifact blocker without mutating GitHub", async () => {
    const fixture = publicationFixture();
    fixture.root.status = "in_progress";
    fixture.root.conclusion = null;
    const result = await runPublicationCli(
      fixture,
      ["watch", "--run", "77", "--once", "--state", "watch.json", "--json"],
      (responses) => {
        responses[`repos/${REPOSITORY}/actions/runs/77/jobs?filter=all&per_page=100`] = {
          jobs: [{ ...job("Prepare release npm artifacts"), id: 7705, run_attempt: 2 }],
        };
        responses[`repos/${REPOSITORY}/actions/jobs/7705/logs`] = {
          raw: `Dispatched full-release-artifacts.yml: https://github.com/${REPOSITORY}/actions/runs/808 (attempt 1)`,
        };
        responses[`repos/${REPOSITORY}/actions/runs/808`] = {
          ...runFor(requiredChildren()[0]!, 1, "failure"),
          id: 808,
        };
        responses[`repos/${REPOSITORY}/actions/runs/808/attempts/1/jobs?per_page=100&page=1`] = {
          jobs: [
            { ...job("Prepare npm artifacts / Check npm dependencies", "failure"), run_attempt: 1 },
          ],
        };
      },
    );
    expect(result.status, result.stderr).toBe(1);
    const events = result.stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(events.filter((event) => event.blocker)).toEqual([
      expect.objectContaining({
        blocker: true,
        message: expect.stringContaining("Check npm dependencies"),
      }),
    ]);
    expect(result.stderr).toContain("stopped on blocker");
    expect(result.stderr).toContain("continue --failed --dry-run --run 77");
    expect(result.calls.flat()).not.toContain("POST");
  });

  it.each([
    ["current grant", true, false],
    ["removed grant", false, false],
    ["unrelated failure", true, true],
  ])("status reports current-Q blockers with %s", async (_label, granted, unrelated) => {
    const fixture = publicationFixture();
    fixture.executionPlan.targetVersion = "2099.1.1";
    fixture.root.conclusion = "failure";
    const result = await runPublicationCli(
      fixture,
      ["status", "--run", "77", "--json"],
      (responses) => {
        const prefix = "repos/" + REPOSITORY + "/";
        const source = JSON.stringify({
          schema: "openclaw.release-validation-waivers/v1",
          waivers: granted
            ? [
                {
                  targetVersion: "2099.1.1",
                  childRole: "normalCi",
                  jobName: "synthetic failure",
                  reason: "Synthetic Q status grant",
                },
              ]
            : [],
        });
        responses[prefix + "contents/scripts/lib/release-validation-waivers.json?ref=" + SHA] = {
          type: "file",
          path: "scripts/lib/release-validation-waivers.json",
          encoding: "base64",
          size: Buffer.byteLength(source),
          content: Buffer.from(source).toString("base64"),
          sha: createHash("sha1")
            .update("blob " + Buffer.byteLength(source) + "\0" + source)
            .digest("hex"),
        };
        Object.assign(responses[prefix + "actions/runs/101"] as object, { conclusion: "failure" });
        responses[prefix + "actions/runs/101/attempts/1/jobs?per_page=100&page=1"] = {
          jobs: [
            job("synthetic failure", "failure"),
            ...(unrelated ? [job("unrelated failure", "failure")] : []),
          ],
        };
      },
    );
    expect(result.status, result.stderr).toBe(0);
    const status = JSON.parse(result.stdout);
    expect(
      status.children.find((entry: { key: string }) => entry.key === "normalCi"),
    ).toMatchObject({
      conclusion: "failure",
      status: granted && !unrelated ? "passed" : "failed",
    });
    expect(
      status.blockers
        .filter((entry: { owner: string }) => entry.owner === "normalCi")
        .map((entry: { job: string }) => entry.job),
    ).toEqual(unrelated ? ["unrelated failure"] : granted ? [] : ["synthetic failure"]);
    expect(result.calls.flat()).not.toContain("POST");
  });

  it.each([false, true])("shows the current job step and its age (json=%s)", async (json) => {
    const fixture = publicationFixture();
    fixture.root.conclusion = "failure";
    const result = await runPublicationCli(
      fixture,
      ["status", "--run", "77", ...(json ? ["--json"] : [])],
      (responses) => {
        const active = `repos/${REPOSITORY}/actions/runs/202`;
        responses[active] = {
          ...(responses[active] as object),
          status: "in_progress",
          conclusion: null,
        };
        responses[`${active}/attempts/1/jobs?per_page=100&page=1`] = {
          jobs: [
            {
              ...job("slow build"),
              status: "in_progress",
              conclusion: null,
              completed_at: null,
              steps: [
                { name: "already done", status: "completed" },
                {
                  name: "Compile native app",
                  status: "in_progress",
                  started_at: new Date(Date.now() - 90_000).toISOString(),
                },
              ],
            },
          ],
        };
      },
    );
    expect(result.status, result.stderr).toBe(0);
    if (json) {
      const active = JSON.parse(result.stdout).children.find(
        (child: { key: string }) => child.key === "pluginPrerelease",
      );
      expect(active.activeJobs).toEqual([
        { name: "slow build", step: { name: "Compile native app", startedAt: expect.any(String) } },
      ]);
      expect(active.jobs[0]).not.toHaveProperty("steps");
    } else {
      expect(result.stdout).toMatch(/"slow build": step="Compile native app" age=9[0-9]+s/);
    }
    expect(result.stdout).not.toContain("already done");
    expect(result.calls.flat()).not.toContain("POST");
  });

  it("labels canceled children and never suggests retry while descendants remain active", async () => {
    const fixture = publicationFixture();
    fixture.root.conclusion = "failure";
    const result = await runPublicationCli(fixture, ["status", "--run", "77"], (responses) => {
      const canceled = `repos/${REPOSITORY}/actions/runs/101`;
      responses[canceled] = {
        ...(responses[canceled] as Record<string, unknown>),
        conclusion: "cancelled",
      };
      responses[`${canceled}/attempts/1/jobs?per_page=100&page=1`] = {
        jobs: [{ ...job("test"), conclusion: "cancelled" }],
      };
      const active = `repos/${REPOSITORY}/actions/runs/202`;
      responses[active] = {
        ...(responses[active] as Record<string, unknown>),
        status: "in_progress",
        conclusion: null,
      };
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("normalCi: failed (cancelled)");
    expect(result.stdout).toContain("next: pnpm frv watch --run 77");
    expect(result.calls.flat()).not.toContain("POST");
  });

  it("shows the release tip and refuses continuation when original parent artifacts cannot survive", async () => {
    const fixture = publicationFixture();
    fixture.root.conclusion = "failure";
    const tip = "d".repeat(40);
    const result = await runPublicationCli(fixture, ["status", "--run", "77"], (responses) => {
      responses[`repos/${REPOSITORY}/git/ref/heads/release/2026.9.9`] = {
        ref: "refs/heads/release/2026.9.9",
        object: { type: "commit", sha: tip },
      };
      responses[`repos/${REPOSITORY}/actions/runs/77/jobs?filter=all&per_page=100`] = {
        jobs: [
          { ...job("Diagnostic Drain"), run_attempt: fixture.root.run_attempt },
          {
            ...job("Prepare release Docker artifacts / Build"),
            run_attempt: fixture.executionPlan.parentRunAttempt,
          },
        ],
      };
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(
      `candidate ${TARGET_SHA} is superseded by release/2026.9.9 tip ${tip}`,
    );
    expect(result.stdout).toContain(
      "retry: parent-owned publication artifacts do not survive parent reruns; start a fresh all-group FRV",
    );
    expect(result.stdout).not.toContain("continue --failed");
    expect(result.calls.flat()).not.toContain("POST");
  });

  it.each(["superseded", "unavailable"] as const)(
    "labels a sealed candidate tip %s without claiming current-tip qualification",
    async (tipState) => {
      const result = await runPublicationCli(
        publicationFixture(),
        ["status", "--run", "77", "--json"],
        (responses) => {
          responses[`repos/${REPOSITORY}/git/ref/heads/release/2026.9.9`] =
            tipState === "superseded"
              ? {
                  ref: "refs/heads/release/2026.9.9",
                  object: { type: "commit", sha: "d".repeat(40) },
                }
              : { failure: "HTTP 403 Resource not accessible by integration" };
        },
      );
      expect(result.status, result.stderr).toBe(0);
      const value = JSON.parse(result.stdout);
      expect(value.qualification.state).toBe("passed");
      expect(value.collectionComplete).toBe(tipState !== "unavailable");
      expect(value.candidate).toMatchObject({
        sha: TARGET_SHA,
        state: tipState === "superseded" ? "superseded" : "unknown",
        tipSha: tipState === "superseded" ? "d".repeat(40) : null,
      });
      expect(result.calls.flat()).not.toContain("POST");
    },
  );

  it.each(["transport", "missing drain"] as const)(
    "retains collected child facts when parent job observation has %s",
    async (failure) => {
      const result = await runPublicationCli(
        publicationFixture(),
        ["status", "--run", "77", "--json"],
        (responses) => {
          responses[`repos/${REPOSITORY}/actions/runs/77/jobs?filter=all&per_page=100`] =
            failure === "transport"
              ? { failure: "HTTP 403 Resource not accessible by integration" }
              : { jobs: [] };
        },
      );
      expect(result.status, result.stderr).toBe(0);
      const value = JSON.parse(result.stdout);
      expect(value.qualification.state).toBe(
        failure === "transport" ? "observation-unavailable" : "passed",
      );
      expect(value.collectionComplete).toBe(false);
      expect(value.passed).toHaveLength(4);
      expect(result.calls.flat()).not.toContain("POST");
    },
  );

  it.each(["rerun", "continue", "verify"])(
    "preserves legacy %s refusal before publication reads or mutation",
    async (command) => {
      const fixture = publicationFixture();
      if (command !== "rerun") {
        Object.assign(fixture.executionPlan, historicalExecutionPlanArtifact());
        for (const key of [
          "attemptEvidenceVersion",
          "candidate",
          "candidateRequest",
          "repository",
        ]) {
          Reflect.deleteProperty(fixture.executionPlan, key);
        }
      }
      const result = await runPublicationCli(fixture, [
        command,
        "--run",
        "77",
        ...(command === "rerun"
          ? ["--job", "missing:test"]
          : command === "continue"
            ? ["--failed"]
            : []),
      ]);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        command === "rerun"
          ? "job selector names an unselected child: missing"
          : "predates attempt-aware immutable plans",
      );
      expect(result.calls).toHaveLength(1);
      expect(result.calls[0]?.slice(0, 3)).toEqual(["run", "download", "77"]);
    },
  );

  it("strips arbitrary artifact extras, job names, URLs and control characters from output", async () => {
    const fixture = publicationFixture();
    const unsafe = "synthetic-secret /private/fixture/key \u001b[31m";
    Reflect.set(fixture.diagnostic, "rawError", unsafe);
    fixture.publisher.display_title = unsafe;
    fixture.publisherJobs.push({ ...job(unsafe), id: 8899, run_id: 88, run_attempt: 1, steps: [] });
    const result = await runPublicationCli(fixture);
    expect(result.status).toBe(0);
    expect(
      JSON.parse(result.stdout).children.every(
        (child: Record<string, unknown>) => !Object.hasOwn(child, "jobs"),
      ),
    ).toBe(true);
    expect(result.stdout + result.stderr).not.toMatch(/synthetic-secret|private\/fixture/u);
    expect(result.stdout + result.stderr).not.toContain("\u001b");
  });
});
