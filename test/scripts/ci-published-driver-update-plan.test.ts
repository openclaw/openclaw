import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { sealInstallSmokeCandidatePayload } from "../../scripts/install-smoke-candidate-payload.mts";
import { shouldRunPublishedDriverUpdate } from "../../scripts/lib/ci-published-driver-update-plan.mts";
import { mainLanes } from "../../scripts/lib/docker-e2e-scenarios.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { runCiManifestFixture } from "./ci-workflow-manifest.test-support.js";
import {
  evaluateWorkflowExpression,
  readWorkflow,
  readWorkflowOutputs,
  runWorkflowShellScript,
  type WorkflowStep,
  requiredWorkflowStep,
  writeExecutable,
} from "./ci-workflow.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const updateWorkflow = readWorkflow(".github/workflows/ci-published-driver-update.yml");
const updateJob = updateWorkflow.jobs.update;
const updateStep = (name: string) => requiredWorkflowStep(updateJob.steps, name);
const actionStep = (action: string) =>
  updateJob.steps.find((step: WorkflowStep) =>
    action.endsWith("@") ? step.uses?.startsWith(action) : step.uses === action,
  );
const baseContext = {
  eventName: "workflow_dispatch",
  repository: "openclaw/openclaw",
  runAttempt: 1,
} as const;
const candidatePackage = "synthetic candidate package\n";
const cellScript = 'bash "$CELL_SCRIPT" "$CANDIDATE" "$ARTIFACTS"';
function fixture(
  label: string,
  inherited: NodeJS.ProcessEnv = { SystemRoot: process.env.SystemRoot, BASH_ENV: "", ENV: "" },
) {
  const root = tempDirs.make(`openclaw-published-driver-${label}-`);
  const file = (name: string, content?: string) => {
    const target = path.join(root, name);
    if (content !== undefined) {
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    return target;
  };
  mkdirSync(file("bin"));
  return {
    file,
    read: (name: string) => readFileSync(file(name), "utf8"),
    executable: (name: string, lines: string[]) => writeExecutable(file(`bin/${name}`), lines),
    run: (script: string, env: NodeJS.ProcessEnv) =>
      runWorkflowShellScript(script, {
        cwd: root,
        env: {
          ...inherited,
          PATH: `${file("bin")}${path.delimiter}${process.env.PATH ?? ""}`,
          ...env,
        },
      }),
  };
}

it.each([
  { paths: ["src\\infra\\update-runner.ts"], expected: true },
  { paths: ["src/state/openclaw-state-lease.ts"], expected: false },
  { paths: null, expected: true },
  { paths: [""], expected: true },
])("retains dispatch owner selection for $paths: $expected", ({ paths, expected }) => {
  expect(shouldRunPublishedDriverUpdate(paths, "workflow_dispatch")).toBe(expected);
  expect(shouldRunPublishedDriverUpdate(paths, "pull_request")).toBe(false);
});

it.each<
  [NonNullable<Parameters<typeof runCiManifestFixture>[0]["eventName"]>, string, boolean, boolean?]
>([
  ["pull_request", "src/infra/update-managed-service-handoff.ts", false],
  ["pull_request", "scripts/install.sh", true],
  ["pull_request", "scripts/install-policy.sh", true],
  ["pull_request", ".github/workflows/ci.yml", true],
  ["pull_request", "src/daemon/systemd.ts", true],
  ["push", "src/agents/context-window-guard.ts", true],
  ["workflow_dispatch", "src/plugins/plugin-native-assignments.ts", true],
  ["schedule", "src/state/openclaw-state-db-open.ts", true],
  ["pull_request", "scripts/update-gateway.sh", false],
  ["workflow_dispatch", "src/infra/update-runner.ts", false, true],
] as const)(
  "connects %s %s to the required job",
  (eventName, file, selected, historical = false) => {
    const result = runCiManifestFixture({
      bundledPlanner: true,
      historicalCompatibility: historical,
      publishedDriverUpdateCapability: !historical,
      eventName,
      changedPaths: [file],
      runNode: file !== "scripts/update-gateway.sh",
      scopeEnv:
        eventName === "schedule"
          ? {
              OPENCLAW_CI_VALIDATION_TIER: "main",
              OPENCLAW_CI_WORKFLOW_REVISION: "a".repeat(40),
            }
          : {},
    });
    expect(result.status, result.output).toBe(0);
    expect(result.outputs.run_published_driver_update).toBe(String(selected));
    if (selected) {
      expect(result.outputs.run_build_artifacts).toBe("true");
    }
  },
);

it("keeps candidate execution read-only with permissions granted by its caller", () => {
  const checkout = actionStep("actions/checkout@");
  const revision = "a".repeat(40);
  expect(
    evaluateWorkflowExpression(checkout.with.ref, {
      ...baseContext,
      sha: revision,
      targetRef: "b".repeat(40),
    }),
  ).toBe(revision);
  expect(updateWorkflow.permissions).toEqual({ contents: "read", actions: "read" });
  expect(
    readWorkflow(".github/workflows/ci.yml").jobs["published-driver-update"].permissions,
  ).toEqual(updateWorkflow.permissions);
  expect(checkout.with["persist-credentials"]).toBe(false);
  const download = actionStep("actions/download-artifact@");
  expect(download.with["artifact-ids"]).toBe("${{ inputs.candidate_artifact_id }}");
  expect(download.with["github-token"]).toBe("${{ github.token }}");
});

it("routes the installed PostgreSQL proof only with a selected source commit", () => {
  const cutover = updateWorkflow.jobs["postgres-cutover"];
  expect(cutover).toBeDefined();
  for (const [source, installer, old, proof, shell] of [
    ["", "", true, false, false],
    ["", "b".repeat(40), false, false, true],
    ["a".repeat(40), "", false, true, false],
    ["a".repeat(40), "b".repeat(40), false, true, false],
  ] as const) {
    const context = {
      ...baseContext,
      inputs: { cutover_source_sha: source, shell_installer_ref: installer },
    };
    for (const [job, expected] of [
      [updateJob, old],
      [cutover, proof],
      [updateWorkflow.jobs["shell-installer"], shell],
    ] as const) {
      expect(evaluateWorkflowExpression(`\${{ ${job.if} }}`, context)).toBe(expected);
    }
  }
  expect(cutover.permissions ?? updateWorkflow.permissions).toEqual({
    contents: "read",
    actions: "read",
  });
  const download = cutover.steps.find((step: WorkflowStep) =>
    step.uses?.startsWith("actions/download-artifact@"),
  );
  const cell = requiredWorkflowStep(cutover.steps, "Qualify installed reuse and recapture");
  expect(cell.env.CUTOVER_ARTIFACT_ID).toBe(download?.with?.["artifact-ids"]);
  expect(cell.env.CUTOVER_ARTIFACT_RUN_ID).toBe(download?.with?.["run-id"]);
  expect(cell.env.CUTOVER_MANIFEST_SHA256).toBe("${{ inputs.cutover_manifest_sha256 }}");
  expect(cell.env.CUTOVER_REPOSITORY).toBe("${{ github.repository }}");
  const refs = cutover.steps.filter((s: WorkflowStep) => s.uses?.startsWith("actions/checkout@"));
  expect(refs.map((s: WorkflowStep) => s.with?.ref)).toEqual([
    "${{ steps.workflow.outputs.sha }}",
    "${{ inputs.cutover_source_sha }}",
  ]);
  expect(refs.every((s: WorkflowStep) => s.with?.["persist-credentials"] === false)).toBe(true);
});

it("binds the cutover harness to the authenticated callee, independently of caller and package", () => {
  const steps = updateWorkflow.jobs["postgres-cutover"].steps;
  const resolve = requiredWorkflowStep(steps, "Resolve exact cutover workflow identity");
  expect(resolve.env.EXPECTED_WORKFLOW_REPOSITORY).toBe("${{ github.repository }}");
  expect(resolve.env.JOB_CONTEXT).toBe("${{ toJSON(job) }}");
  const f = fixture("cutover-callee"),
    repo = "openclaw/openclaw";
  const caller = "a".repeat(40),
    callee = "b".repeat(40);
  const run = (repository: string, sha: string) =>
    f.run(resolve.run, {
      EXPECTED_WORKFLOW_REPOSITORY: repo,
      GITHUB_SHA: caller,
      GITHUB_OUTPUT: f.file("output"),
      JOB_CONTEXT: JSON.stringify({ workflow_repository: repository, workflow_sha: sha }),
    });
  expect(run(repo, callee).status).toBe(0);
  expect(readWorkflowOutputs(f.file("output"))).toMatchObject({ repository: repo, sha: callee });
  expect(run("example/fork", callee).status).not.toBe(0);
  expect(run(repo, "main").status).not.toBe(0);
  const harness = steps.find((step: WorkflowStep) => step.uses?.startsWith("actions/checkout@"));
  expect(steps.indexOf(resolve)).toBeLessThan(steps.indexOf(harness));
  expect(harness?.with?.repository).toBe("${{ steps.workflow.outputs.repository }}");
  expect(harness?.with?.path).toBe(".release-harness");
  expect(harness?.with?.ref).toBe("${{ steps.workflow.outputs.sha }}");
  const verify = requiredWorkflowStep(steps, "Verify checked-out cutover harness");
  f.executable("git", [
    "#!/bin/sh",
    'case "$3" in remote) echo "$ORIGIN";; rev-parse) echo "$HEAD";; *) exit 2;; esac',
  ]);
  const check = (head: string, origin: string) =>
    f.run(verify.run, { HARNESS_REPOSITORY: repo, HARNESS_SHA: callee, HEAD: head, ORIGIN: origin })
      .status;
  expect(check(callee, "https://github.com/openclaw/openclaw.git")).toBe(0);
  expect(check(caller, "https://github.com/openclaw/openclaw.git")).not.toBe(0);
  expect(check(callee, "https://github.com/example/fork.git")).not.toBe(0);

  expect(
    requiredWorkflowStep(steps, "Qualify installed reuse and recapture").env.CUTOVER_HARNESS_SHA,
  ).toBe(harness?.with?.ref);
});

it.each([
  ["a".repeat(40), "b".repeat(64), "candidate.tgz", "", true],
  ["main", "b".repeat(64), "candidate.tgz", "", false],
  ["a".repeat(40), "b".repeat(64), "../candidate.tgz", "", false],
  ["a".repeat(40), "b".repeat(64), "candidate.tgz", "main", false],
])(
  "admits only an unambiguous sealed cutover request (%s, %s, %s, %s)",
  (source, digest, filename, installer, accepted) => {
    const f = fixture("cutover-inputs");
    const step = requiredWorkflowStep(
      updateWorkflow.jobs["postgres-cutover"].steps,
      "Validate cutover inputs",
    );
    const result = f.run(step.run, {
      CUTOVER_ARTIFACT_ID: "42",
      CUTOVER_ARTIFACT_RUN_ID: "73",
      T_SOURCE: source,
      T_SHA256: digest,
      T_FILENAME: filename,
      INSTALLER: installer,
    });
    expect(result.status === 0).toBe(accepted);
  },
);

it.each([
  ["42", "73", true],
  ["42,43", "73", false],
  ["42", "73,74", false],
  ["0", "73", false],
  ["42", "", false],
  ["42\n43", "73", false],
])(
  "validates a single cutover artifact and producer run before download: %j / %j",
  (artifact, run, accepted) => {
    const steps = updateWorkflow.jobs["postgres-cutover"].steps;
    const check = requiredWorkflowStep(steps, "Validate cutover inputs");
    const download = steps.find((s: WorkflowStep) =>
      s.uses?.startsWith("actions/download-artifact@"),
    );
    const f = fixture("cutover-ids");
    expect(
      f.run(check.run, {
        INSTALLER: "",
        T_SOURCE: "a".repeat(40),
        T_SHA256: "b".repeat(64),
        T_FILENAME: "openclaw-candidate.tgz",
        CUTOVER_ARTIFACT_ID: artifact,
        CUTOVER_ARTIFACT_RUN_ID: run,
      }).status === 0,
    ).toBe(accepted);
    expect(steps.indexOf(check)).toBeLessThan(steps.indexOf(download));
    expect(check.env.CUTOVER_ARTIFACT_ID).toBe(download?.with?.["artifact-ids"]);
    expect(check.env.CUTOVER_ARTIFACT_RUN_ID).toBe(download?.with?.["run-id"]);
  },
);

it("allows an exact beta version through the generated driver preamble, not the public driver", () => {
  const f = fixture("cutover-beta");
  const env = {
    REPO: path.resolve("."),
    RENDER: path.resolve("scripts/e2e/lib/upgrade-survivor/postgres-cutover/render.py"),
  };
  expect(f.run('python3 -B "$RENDER" "$REPO" projected', env).status).toBe(0);
  const stock = readFileSync("scripts/e2e/lib/upgrade-survivor/published-driver.mjs", "utf8");
  for (const [driver, allowed] of [
    [stock, false],
    [f.read("projected/published-driver.mjs"), true],
  ] as const) {
    const start =
      'assert(candidateArg && artifactsArg, "Expected candidate tarball and artifact directory");';
    const end = "const candidate = fs.realpathSync(candidateArg);";
    expect(driver.split(start)).toHaveLength(2);
    expect(driver.split(end)).toHaveLength(2);
    const admission = driver.split(start)[1]?.split(end)[0];
    f.file(
      "admit.mjs",
      [
        'import assert from "node:assert/strict";',
        "const {parseReleaseVersion,classifyReleaseTrain}=await import(process.env.VERSION_MODULE);",
        'const driverTag="2026.12.14-beta.2";',
        admission,
      ].join("\n"),
    );
    expect(
      f.run("node admit.mjs", { VERSION_MODULE: path.resolve("scripts/lib/release-version.mjs") })
        .status === 0,
    ).toBe(allowed);
  }
});

it("checks the exact sealed beta tuple before using the driver", () => {
  const f = fixture("cutover-sealed-beta");
  const source = "a".repeat(40),
    version = "2026.12.14-beta.2";
  const previous = { version, buildId: "sealed-beta", commit: source, schema: 42, agentSchema: 48 };
  const next = { ...previous, version: "2026.12.15-beta.1", buildId: "next-build", schema: 43 };
  for (const [file, b] of [
    ["t", previous],
    ["next", next],
  ] as const) {
    f.file(
      "package/package.json",
      JSON.stringify({
        name: "openclaw",
        version: b.version,
        openclaw: { schemaVersions: { state: b.schema, agent: b.agentSchema } },
      }),
    );
    f.file(
      "package/dist/build-info.json",
      JSON.stringify({ version: b.version, buildId: b.buildId, commit: b.commit }),
    );
    expect(f.run('tar -czf "$FILE.tgz" package', { FILE: file }).status).toBe(0);
  }
  const hash = (file: string) =>
    createHash("sha256")
      .update(readFileSync(f.file(file)))
      .digest("hex");
  const t = hash("t.tgz"),
    n = hash("next.tgz");
  f.file("fixture.json", JSON.stringify({ sourceCommit: source, previous, next }));
  f.file(
    "admission.json",
    JSON.stringify({
      source,
      version,
      tSha256: t,
      buildId: previous.buildId,
      packageCommit: source,
    }),
  );
  f.file(
    "check.mjs",
    "const {inputs}=await import(process.env.QUALIFIER); await inputs(process.cwd(),process.env.SELECTED);",
  );
  const run = (selected: string, sha = t, commit = source) =>
    f.run("node check.mjs", {
      QUALIFIER: path.resolve("scripts/e2e/lib/upgrade-survivor/postgres-cutover/qualify.mjs"),
      SELECTED: selected,
      CUTOVER_T_SHA256: sha,
      CUTOVER_NEXT_SHA256: n,
      CUTOVER_T_COMMIT: commit,
    });
  const ok = run(version);
  expect(ok.status, ok.stderr).toBe(0);
  expect(run("2026.12.14").status).not.toBe(0);
  expect(run(version, "b".repeat(64)).status).not.toBe(0);
  expect(run(version, t, "b".repeat(40)).status).not.toBe(0);
  f.file(
    "fixture.json",
    JSON.stringify({
      sourceCommit: source,
      previous: { ...previous, buildId: "other-build" },
      next,
    }),
  );
  expect(run(version).status).not.toBe(0);
});

it("publishes a fixed fallback phase without overwriting detailed driver failure evidence", () => {
  const f = fixture("cutover-fallback");
  const step = requiredWorkflowStep(
    updateWorkflow.jobs["postgres-cutover"].steps,
    "Record missing cutover failure phase",
  );
  const env = { RUNNER_TEMP: f.file("tmp"), PROOF_OUTCOME: "skipped" };
  expect(f.run(step.run, env).status).toBe(0);
  const file = "tmp/postgres-cutover/public/failure.json";
  expect(JSON.parse(f.read(file))).toEqual({
    stage: "workflow-setup",
    mode: "setup",
    phase: "unknown",
    exitCode: null,
  });
  const prior = '{"stage":"installed-driver","mode":"recapture","phase":"ledger","exitCode":1}';
  f.file(file, prior);
  expect(f.run(step.run, { ...env, PROOF_OUTCOME: "failure" }).status).toBe(0);
  expect(f.read(file)).toBe(prior);
});

function runFakeCutover(marker: string, badOutput = "") {
  const f = fixture("cutover-failure");
  const source = "a".repeat(40),
    version = "2026.12.14-beta.2",
    id = "fixture-build";
  const pkg = JSON.stringify({
    name: "openclaw",
    version,
    openclaw: { schemaVersions: { state: 42, agent: 48 } },
  });
  const previous = {
    version,
    commit: source,
    buildId: id,
    schema: 42,
    agentSchema: 48,
    debug: "private-builder-note",
  };
  const next = {
    ...previous,
    version: "2026.12.15-beta.1",
    buildId: "fixture-build-schema-43",
    schema: 43,
  };
  const builder = { sourceCommit: source, previous, next, trace: "private-builder-note" };
  switch (badOutput) {
    case "invalid-build":
      next.buildId = "confidential/private-builder-note";
      break;
    case "unbound-build":
      next.buildId = "other-valid-looking-build";
      break;
    case "oversize-fixture":
      builder.trace = "z".repeat(32768);
      break;
    case "invalid-schema":
      next.schema = 42.5;
      break;
  }
  f.file("builder.json", JSON.stringify(builder));
  f.file("src/package.json", pkg);
  f.file("package/package.json", pkg);
  f.file("package/dist/build-info.json", JSON.stringify({ version, commit: source, buildId: id }));
  expect(f.run("tar -czf candidate.tgz package", {}).status).toBe(0);
  const sdir = "scripts/e2e/lib/upgrade-survivor/";
  for (const name of ["published-driver.mjs", "release-fixture.mjs"]) {
    f.file(sdir + name, readFileSync(sdir + name, "utf8"));
  }
  f.file(
    sdir + "postgres-cutover/render.py",
    readFileSync(sdir + "postgres-cutover/render.py", "utf8"),
  );
  const wrapper = "scripts/e2e/published-driver-postgres-cutover.sh";
  f.file(wrapper, readFileSync(wrapper, "utf8"));
  f.executable("git", [
    "#!/bin/sh",
    'case "$3" in rev-parse) echo "$CUTOVER_HARNESS_SHA";; status) :;; *) exit 2;; esac',
  ]);
  f.executable("docker", ["#!/bin/sh", "exit 99"]);
  f.file(
    "scripts/lib/docker-e2e-image.sh",
    [
      'docker_e2e_docker_cmd() { case "$1 $2" in "image inspect") echo fixture;; "network create") echo network;; esac',
      'if [[ $1 == create ]]; then echo pg; elif [[ $1 == inspect ]]; then echo \'[{"HostConfig":{"PortBindings":{},"Tmpfs":{"/var/lib/postgresql/data":""}},"Mounts":[]}]\'; fi; }',
      "docker_e2e_build_or_reuse() { :; }",
      'docker_e2e_docker_run_cmd() { echo marker >"$work/inputs/next.tgz"; cp "$PWD/builder.json" "$work/inputs/fixture.json"; case "$BAD_OUTPUT" in next.tgz|fixture.json) mv "$work/inputs/$BAD_OUTPUT" "$work/inputs/local-alias"; ln -s local-alias "$work/inputs/$BAD_OUTPUT";; esac; }',
      'docker_e2e_run_with_harness() { printf "%s" "$MARKER" >"$raw/phase.txt"; echo "Authorization: Bearer secret-canary" >&2; echo "postgresql://user:secret-canary@fixture/db"; return 37; }',
    ].join("\n"),
  );
  const result = f.run(
    'bash "$WRAPPER" "$PWD/src" "$PWD/candidate.tgz" "$HASH" "$CUTOVER_HARNESS_SHA" "$PWD/evidence"',
    {
      WRAPPER: f.file(wrapper),
      MARKER: marker,
      BAD_OUTPUT: badOutput,
      HASH: createHash("sha256")
        .update(readFileSync(f.file("candidate.tgz")))
        .digest("hex"),
      CUTOVER_HARNESS_SHA: source,
      CUTOVER_ARTIFACT_ID: "42",
      CUTOVER_ARTIFACT_RUN_ID: "73",
    },
  );
  return { f, result };
}

it.each(["next.tgz", "fixture.json"])(
  "refuses a non-regular successor output before hashing or reading: %s",
  (file) => {
    const { f, result } = runFakeCutover("", file);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("invalid cutover successor output: " + file);
    expect(existsSync(f.file("evidence/public/provenance.json"))).toBe(false);
    expect(existsSync(f.file("evidence/public/reuse"))).toBe(false);
  },
);

it.each(["invalid-build", "unbound-build", "invalid-schema", "oversize-fixture"])(
  "keeps invalid successor identity private: %s",
  (field) => {
    const { f, result } = runFakeCutover("", field);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("invalid cutover successor metadata");
    expect(result.stderr).not.toContain("private-builder-note");
    expect(existsSync(f.file("evidence/public/provenance.json"))).toBe(false);
  },
);

it.each([
  ["prepare\n", "prepare"],
  ["", "unknown"],
  ["prepare\nsecret-canary\n", "unknown"],
  ["postgresql://user:secret-canary@fixture/db\n", "unknown"],
  ["x".repeat(256), "unknown"],
])("exports only a bounded phase receipt on installed-driver failure (%#)", (marker, phase) => {
  const { f, result } = runFakeCutover(marker);
  expect(result.status, result.stderr).toBe(37);
  expect(f.read("evidence/private/reuse.log")).toContain("secret-canary");
  expect(JSON.parse(f.read("evidence/public/failure.json"))).toEqual({
    stage: "installed-driver",
    mode: "reuse",
    phase,
    exitCode: 37,
  });
  const publicFiles = ["admission.json", "cleanup.json", "failure.json", "provenance.json"];
  expect(readdirSync(f.file("evidence/public")).toSorted()).toEqual([...publicFiles, "reuse"]);
  expect(readdirSync(f.file("evidence/public/reuse"))).toEqual([]);
  const projection = JSON.parse(f.read("evidence/public/provenance.json")).builds;
  const known = ["agentSchema", "buildId", "commit", "schema", "version"];
  expect(Object.keys(projection).toSorted()).toEqual(["next", "previous", "sourceCommit"]);
  expect(Object.keys(projection.previous).toSorted()).toEqual(known);
  expect(Object.keys(projection.next).toSorted()).toEqual(known);
  expect(projection.next).toMatchObject({
    schema: 43,
    agentSchema: 48,
    buildId: "fixture-build-schema-43",
    version: "2026.12.15-beta.1",
  });
  for (const name of publicFiles) {
    expect(f.read("evidence/public/" + name)).not.toContain("private-builder-note");
    expect(f.read("evidence/public/" + name)).not.toMatch(
      /secret-canary|postgresql:\/\/|Authorization:/u,
    );
  }
  expect(result.stdout + result.stderr).not.toContain("secret-canary");
  expect(JSON.parse(f.read("evidence/public/cleanup.json"))).toEqual({
    exitCode: 37,
    resourcesAbsent: true,
  });
});

it.each(["checksum", "source"] as const)(
  "refuses an installed cutover %s mismatch before setup",
  (bad) => {
    const f = fixture("cutover-seal");
    const expected = "a".repeat(40);
    f.file(
      "package/dist/build-info.json",
      JSON.stringify({ commit: "b".repeat(40), buildId: "fixture" }),
    );
    const packed = f.run("tar -czf candidate.tgz package", {});
    expect(packed.status).toBe(0);
    const digest = createHash("sha256")
      .update(readFileSync(f.file("candidate.tgz")))
      .digest("hex");
    f.executable("docker", ["#!/bin/sh", "touch unexpected-docker", "exit 1"]);
    const outcome = f.run(
      'bash "$WRAPPER" "$PWD" "$PWD/candidate.tgz" "$HASH" "$SOURCE" "$PWD/evidence"',
      {
        WRAPPER: path.resolve("scripts/e2e/published-driver-postgres-cutover.sh"),
        HASH: bad === "checksum" ? "0".repeat(64) : digest,
        SOURCE: expected,
        CUTOVER_ARTIFACT_ID: "42",
        CUTOVER_ARTIFACT_RUN_ID: "73",
      },
    );
    expect(outcome.status).not.toBe(0);
    expect(outcome.stderr).toContain(
      bad === "checksum" ? "cutover archive checksum mismatch" : "cutover archive source mismatch",
    );
    expect(existsSync(f.file("unexpected-docker"))).toBe(false);
    expect(existsSync(f.file("evidence"))).toBe(false);
  },
);

it.each([
  "valid",
  "targetSha",
  "runId",
  "repository",
  "checksum",
  "manifest",
  "size",
  "packageCommit",
  "noSeal",
  "bareNull",
  "filename",
  "buildId",
  "checkout",
  "dirty",
] as const)("binds the install-smoke payload before Docker: %s", async (variant) => {
  const f = fixture("cutover-install-smoke");
  const head = "a".repeat(40),
    other = "b".repeat(40),
    version = "2026.12.14",
    buildId = "compiled-from-source-archive";
  const pkg = JSON.stringify({ name: "openclaw", version });
  f.file("repo/scripts/install.sh", "#!/bin/sh\ntrue\n");
  f.file("repo/scripts/install-cli.sh", "#!/bin/sh\ntrue\n");
  f.file("src/package.json", pkg);
  f.file("package/package.json", pkg);
  f.file(
    "package/dist/build-info.json",
    JSON.stringify({
      buildId: variant === "buildId" ? "" : buildId,
      version,
      commit: variant === "packageCommit" ? other : null,
    }),
  );
  expect(
    f.run(
      "mkdir package-output; tar -czf repo.tgz repo && tar -czf package-output/candidate.tgz package",
      {},
    ).status,
  ).toBe(0);
  const manifest = await sealInstallSmokeCandidatePayload({
    archivePath: f.file("repo.tgz"),
    packageDir: f.file("package-output"),
    outputDir: f.file("payload"),
    harnessRepository: "openclaw/openclaw",
    harnessSha: other,
    repository: variant === "repository" ? "example/fork" : "openclaw/openclaw",
    targetSha: head,
    runId: "123",
    runAttempt: "2",
  });
  if (variant === "size") {
    for (const file of manifest.files) {
      if (file.role === "package") {
        file.size++;
      }
    }
    f.file("payload/install-smoke-candidate-payload.json", JSON.stringify(manifest));
  }
  const sha = (file: string) =>
    createHash("sha256")
      .update(readFileSync(f.file(file)))
      .digest("hex");
  const digest = sha("payload/candidate.tgz"),
    manifestSha = sha("payload/install-smoke-candidate-payload.json");
  f.executable("git", [
    "#!/bin/sh",
    'case "$3" in rev-parse) if [ "$2" = "$SOURCE_DIR" ]; then echo "$CHECKOUT"; else echo "$CUTOVER_HARNESS_SHA"; fi;; status) if [ "$DIRTY" = 1 ]; then echo " M package.json"; fi;; *) exit 2;; esac',
  ]);
  f.executable("docker", ["#!/bin/sh", "touch reached-docker; exit 42"]);
  if (variant === "filename") {
    copyFileSync(f.file("payload/candidate.tgz"), f.file("payload/other.tgz"));
  }
  const archive =
    variant === "filename"
      ? "payload/other.tgz"
      : variant === "bareNull"
        ? "package-output/candidate.tgz"
        : "payload/candidate.tgz";
  const result = f.run(
    'bash "$WRAPPER" "$SOURCE_DIR" "$ARCHIVE" "$HASH" "$SOURCE" "$PWD/evidence"',
    {
      WRAPPER: path.resolve("scripts/e2e/published-driver-postgres-cutover.sh"),
      SOURCE_DIR: f.file("src"),
      ARCHIVE: f.file(archive),
      HASH: variant === "checksum" ? "0".repeat(64) : digest,
      SOURCE: variant === "targetSha" ? other : head,
      CHECKOUT: variant === "checkout" ? other : head,
      DIRTY: variant === "dirty" ? "1" : "0",
      CUTOVER_HARNESS_SHA: "c".repeat(40),
      CUTOVER_ARTIFACT_ID: "45",
      CUTOVER_ARTIFACT_RUN_ID: variant === "runId" ? "124" : "123",
      CUTOVER_REPOSITORY: "openclaw/openclaw",
      CUTOVER_MANIFEST_SHA256:
        variant === "noSeal" || variant === "bareNull"
          ? ""
          : variant === "manifest"
            ? "f".repeat(64)
            : manifestSha,
    },
  );
  expect(existsSync(f.file("reached-docker")), result.stderr).toBe(variant === "valid");
  expect(sha("payload/candidate.tgz")).toBe(digest);
  if (variant === "valid") {
    expect(JSON.parse(f.read("evidence/public/admission.json"))).toMatchObject({
      source: head,
      packageCommit: null,
      buildId,
      tSha256: digest,
      producerRun: "123",
      manifestSha256: manifestSha,
      producerHarness: other,
      harness: "c".repeat(40),
    });
  } else {
    expect(result.status).not.toBe(0);
    expect(existsSync(f.file("evidence"))).toBe(false);
    const expected = {
      targetSha: "targetSha",
      runId: "runId",
      repository: "repository",
      checksum: "checksum mismatch",
      manifest: "manifest digest",
      size: "digest does not match for candidate.tgz",
      packageCommit: "archive source mismatch",
      noSeal: "manifest digest required",
      bareNull: "archive source mismatch",
      filename: "invalid install-smoke payload",
      buildId: "archive build ID missing",
      checkout: "checkout source mismatch",
      dirty: "source is not clean",
    };
    expect(result.stderr).toContain(expected[variant]);
  }
});

it("passes the candidate companion registry through the native installer job", () => {
  const registry = {
    prepublishPluginRegistryArtifactId: "987654",
    prepublishPluginRegistryArtifactRunId: "123456",
    prepublishPluginRegistryManifestSha256: "a".repeat(64),
  };
  const registryJson = JSON.stringify(registry);
  const caller = readWorkflow(".github/workflows/openclaw-cross-os-release-checks-reusable.yml")
    .jobs.linux_shell_installer;
  const forwarded = evaluateWorkflowExpression(caller.with.prepublish_plugin_registry_json, {
    ...baseContext,
    additionalNeeds: { prepare: { outputs: { prepublish_plugin_registry_json: registryJson } } },
  });
  expect(forwarded).toBe(registryJson);
  const context = { ...baseContext, inputs: { prepublish_plugin_registry_json: forwarded } };
  const steps = updateWorkflow.jobs["shell-installer"].steps;
  const download = requiredWorkflowStep(steps, "Download matching prerelease companion registry");
  expect(evaluateWorkflowExpression(download.with["artifact-ids"], context)).toBe("987654");
  expect(evaluateWorkflowExpression(download.with["run-id"], context)).toBe("123456");
  const run = requiredWorkflowStep(steps, "Upgrade running and stopped systemd snapshots");
  expect(evaluateWorkflowExpression(run.env.REGISTRY_IDENTITY_JSON, context)).toBe(registryJson);
});

it.each(["", "123456"])("downloads the selected candidate run %j", (candidateRunId) => {
  const download = actionStep("actions/download-artifact@");
  expect(
    evaluateWorkflowExpression(download.with["run-id"], {
      ...baseContext,
      runId: 654321,
      inputs: { candidate_run_id: candidateRunId },
    }),
  ).toBe(candidateRunId || 654321);
});

it.each<[number, number, boolean, boolean, boolean?]>([
  [124, 1, true, false],
  [42, 42, false, false],
  [0, 0, false, false],
  [0, 1, false, true],
  [0, 1, false, false, true],
] as const)(
  "reports command exit %s (expected=%s timeout=%s expired=%s checksum=%s) without cancelling the workflow",
  (commandExit, expectedExit, timedOut, expired, checksumMismatch = false) => {
    const f = fixture("budget", process.env);
    const actualSha256 = createHash("sha256").update(candidatePackage).digest("hex");
    const expectedSha256 = checksumMismatch ? "0".repeat(64) : actualSha256;
    f.file(".artifacts/published-driver-package/openclaw-candidate.tgz", candidatePackage);
    f.file("summary.md", "");
    f.executable("date", ["#!/bin/sh", "echo 1000"]);
    f.executable("timeout", [
      "#!/bin/sh",
      "printf '%s\\n' update > .artifacts/published-driver-update/phase.txt",
      `exit ${commandExit}`,
    ]);
    const step = updateStep("Update published driver to candidate");
    const result = f.run(step.run, {
      CELL_DEADLINE_EPOCH_SECONDS: expired ? "999" : "1525",
      CANDIDATE_SHA256: expectedSha256,
      DRIVER_VERSION: "2026.9.7",
      GITHUB_STEP_SUMMARY: f.file("summary.md"),
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(expectedExit);
    if (checksumMismatch) {
      expect(result.stdout).toContain("::error title=Candidate checksum mismatch::");
      expect(existsSync(f.file(".artifacts/published-driver-update/phase.txt"))).toBe(false);
    } else if (expired) {
      expect(f.read("summary.md")).toContain("candidate preparation exhausted the cell budget");
    } else if (timedOut) {
      expect(result.stdout).toContain("::error title=Published-driver cell stopped::");
      expect(f.read("summary.md")).toContain(
        `timed out or was killed during update (exit ${commandExit})`,
      );
    } else {
      expect(f.read("summary.md")).toBe("");
    }
  },
);

it.each([
  ["pull_request", false, { ref: "refs/pull/42/merge" }],
  ["pull_request_target", false, {}],
  ["schedule", true, {}],
  ["push", true, {}],
  ["workflow_dispatch", true, {}],
  ["workflow_dispatch", false, { ref: "refs/heads/release" }],
  ["schedule", false, { hit: "true" }],
  ["push", false, { repository: "contributor/openclaw" }],
] as const)("cache authorization: %s / allowed=%s / %j", (eventName, allowed, overrides) => {
  const prepare = updateStep("Prepare main published driver seed");
  const save = actionStep("actions/cache/save@");
  const restore = actionStep("actions/cache/restore@");
  const driver = updateJob.steps.find((step: WorkflowStep) => step.id === "driver");
  const context = {
    ...baseContext,
    eventName,
    ref: "refs/heads/main",
    hit: "false",
    ...overrides,
  };
  const cacheMode = String(evaluateWorkflowExpression(driver.env.DRIVER_CACHE_MODE, context));
  const f = fixture("cache-mode");
  f.file("package.json", JSON.stringify({ version: "2026.9.7" }));
  f.file(
    "scripts/lib/release-version.mjs",
    readFileSync("scripts/lib/release-version.mjs", "utf8"),
  );
  f.executable("npm", ["#!/bin/sh", `echo '"2026.9.7"'`]);
  const resolved = f.run(driver.run, {
    DRIVER_CACHE_MODE: cacheMode,
    GITHUB_OUTPUT: f.file("outputs"),
  });
  expect(resolved.status, `${resolved.stdout}${resolved.stderr}`).toBe(0);
  const driverOutputs = readWorkflowOutputs(f.file("outputs"));
  expect(driverOutputs).toMatchObject({ version: "2026.9.7", "cache-mode": cacheMode });
  for (const step of [prepare, save]) {
    expect(
      evaluateWorkflowExpression(`\${{ ${step.if} }}`, {
        ...context,
        steps: {
          driver: { outputs: driverOutputs },
          driver_cache: { outputs: { "cache-hit": context.hit } },
        },
      }),
    ).toBe(allowed);
  }
  expect(save.with.key).toBe(restore.with.key);
  expect(save.with.key).toContain("steps.driver.outputs.version");
  expect(restore.with["restore-keys"]).toBeUndefined();
});

it.each([0, 42])(
  "preserves the cell envelope and cleans its private volume after exit %s",
  (commandExit) => {
    const { CELL_DEADLINE_EPOCH_SECONDS: _inherited, ...env } = process.env;
    const f = fixture("envelope", env);
    f.file("github.env", "");
    f.file("candidate.tgz", candidatePackage);
    f.executable("docker", [
      `#!${process.execPath}`,
      'const fs = require("node:fs");',
      "const args = process.argv.slice(2);",
      `fs.appendFileSync(${JSON.stringify(f.file("docker.log"))}, JSON.stringify(args) + "\\n");`,
      'if (args[0] === "volume" && args[1] === "create") console.log("fixture-runtime-volume");',
      'if (args[0] === "run") {',
      `  fs.writeFileSync(${JSON.stringify(f.file("deadline.txt"))}, process.env.CELL_DEADLINE_EPOCH_SECONDS);`,
      '  fs.writeFileSync(args[args.indexOf("--cidfile") + 1], "fixture-container");',
      `  process.exitCode = ${commandExit};`,
      "}",
    ]);
    const budgetStep = updateStep("Start cell budget");

    const ciStarted = Math.floor(Date.now() / 1000);
    const ci = f.run(budgetStep.run, { GITHUB_ENV: f.file("github.env") });
    expect(ci.status, `${ci.stdout}${ci.stderr}`).toBe(0);
    const ciDeadline = /^CELL_DEADLINE_EPOCH_SECONDS=(\d+)$/m.exec(f.read("github.env"));
    const ciBudget = Number(ciDeadline?.[1]) - ciStarted;

    const directStarted = Math.floor(Date.now() / 1000);
    const direct = f.run(cellScript, {
      CELL_SCRIPT: path.resolve("scripts/e2e/published-driver-update-docker.sh"),
      CANDIDATE: f.file("candidate.tgz"),
      ARTIFACTS: f.file("artifacts"),
      OPENCLAW_SKIP_DOCKER_BUILD: "1",
    });
    expect(direct.status, `${direct.stdout}${direct.stderr}`).toBe(commandExit);
    const calls: string[][] = f
      .read("docker.log")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(calls.filter(([command]) => command === "volume")).toEqual([
      ["volume", "create"],
      ["volume", "rm", "fixture-runtime-volume"],
    ]);
    const run = calls.find(([command]) => command === "run")!;
    expect(run[run.indexOf("--mount") + 1]).toBe(
      "type=volume,source=fixture-runtime-volume,target=/tmp",
    );
    expect(calls.some(([command]) => command === "build" || command === "pull")).toBe(false);
    const directBudget = Number(f.read("deadline.txt")) - directStarted;

    expect(Math.abs(directBudget - ciBudget)).toBeLessThanOrEqual(2);
    const releaseLane = mainLanes.find((lane) => lane.name === "published-driver-update");
    expect(releaseLane?.timeoutMs).toBeGreaterThan(ciBudget * 1000);
  },
);

it.each([
  ["extended-stable/2026.10.33", "2026.10.33", "2026.9.37", "false"],
  ["release-prep/2026.10.33-final-notes", "2026.10.33", "2026.9.37", "false"],
  ["", "2026.10.33", "2026.9.37", "false"],
  ["main", "2026.11.4", "2026.11.5", "false"],
  ["main", "2026.11.5", "2026.11.5", "true"],
])(
  "resolves published upgrade coverage for context %j and candidate %s",
  (targetContextRef, candidateVersion, driverVersion, postgres) => {
    const driver = readWorkflow(
      ".github/workflows/ci-published-driver-update.yml",
    ).jobs.update.steps.find((step: WorkflowStep) => step.id === "driver");
    const root = tempDirs.make("openclaw-frozen-published-driver-");
    const bin = path.join(root, "bin");
    const lib = path.join(root, "scripts/lib");
    const output = path.join(root, "outputs");
    mkdirSync(bin);
    mkdirSync(lib, { recursive: true });
    for (const name of [
      "release-version.mjs",
      "release-upgrade-baseline.mjs",
      "canonical-json.mjs",
    ]) {
      copyFileSync(`scripts/lib/${name}`, path.join(lib, name));
    }
    writeFileSync(path.join(root, "package.json"), JSON.stringify({ version: candidateVersion }));
    writeExecutable(path.join(bin, "npm"), ["#!/bin/sh", `echo '"2026.11.5"'`]);
    const result = runWorkflowShellScript(driver.run, {
      cwd: root,
      env: {
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
        SystemRoot: process.env.SystemRoot,
        BASH_ENV: "",
        ENV: "",
        TARGET_CONTEXT_REF: targetContextRef,
        QUALIFICATION_BASELINES_JSON: JSON.stringify({
          upgradeBaseline: "openclaw@2026.9.37",
          upgradeSurvivorBaselines: ["openclaw@2026.10.10", "openclaw@2026.9.37"],
        }),
        DRIVER_CACHE_MODE: "restore",
        GITHUB_OUTPUT: output,
      },
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(readWorkflowOutputs(output)).toEqual({
      version: driverVersion,
      "cache-mode": "restore",
      postgres,
    });
  },
);

it("rejects contradictory reader floors in the migrated and rollback cutover observations", () => {
  const f = fixture("cutover-floor");
  f.file(
    "node_modules/pg/index.js",
    `const { DatabaseSync } = require("node:sqlite");
exports.escapeIdentifier = (name) => '"' + name.replaceAll('"', '""') + '"';
exports.Client = class {
  constructor({ connectionString }) { this.db = new DatabaseSync(connectionString, { readOnly: true }); }
  connect() {}
  end() { this.db.close(); }
  query(sql) {
    if (sql.startsWith("BEGIN ")) return { rows: [] };
    if (sql.includes("FROM pg_namespace")) return { rows: [{ nspname: "main" }] };
    return { rows: this.db.prepare(sql.replaceAll("::int", "")).all() };
  }
};`,
  );
  f.file(
    "inspect.mjs",
    `import { DatabaseSync } from "node:sqlite";
const { inspect } = await import(process.env.OBSERVER);
const db = new DatabaseSync("rows.sqlite");
db.exec(\`CREATE TABLE openclaw_engine_anchor(store_id, engine, schema);
  INSERT INTO openclaw_engine_anchor VALUES ('one','postgres','main');
  CREATE TABLE openclaw_schema_meta(store_id, store, version, min_reader);
  INSERT INTO openclaw_schema_meta VALUES ('one','state',42,40);
  CREATE TABLE schema_meta(meta_key, schema_version);
  INSERT INTO schema_meta VALUES ('primary',42);
  CREATE TABLE config_machine_state(state_key, value_json);\`);
const observations = [];
async function observe(label, mutation) {
  db.exec(mutation);
  try {
    const { minReader } = await inspect("rows.sqlite", process.cwd(), "rows.sqlite");
    observations.push([label, minReader]);
  } catch (error) {
    observations.push([label, error.message]);
  }
}
await observe("prior", "SELECT 1");
await observe("stale migrated floor", \`ALTER TABLE schema_meta ADD COLUMN min_reader;
  UPDATE openclaw_schema_meta SET version=43,min_reader=NULL;
  UPDATE schema_meta SET schema_version=43,min_reader=40;\`);
await observe("raised", "UPDATE schema_meta SET min_reader=NULL");
await observe("changed rollback floor", \`UPDATE openclaw_schema_meta SET version=42,min_reader=40;
  UPDATE schema_meta SET schema_version=42,min_reader=41;\`);
await observe("restored", "UPDATE schema_meta SET min_reader=40");
db.close();
console.log(JSON.stringify(observations));`,
  );
  const result = f.run("node inspect.mjs", {
    OBSERVER: path.resolve("scripts/e2e/lib/upgrade-survivor/postgres-cutover/observe.mjs"),
  });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([
    ["prior", 40],
    ["stale migrated floor", expect.stringContaining("reader floor mismatch")],
    ["raised", 43],
    ["changed rollback floor", expect.stringContaining("reader floor mismatch")],
    ["restored", 40],
  ]);
});
