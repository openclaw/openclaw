import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { sealInstallSmokeCandidatePayload } from "../../scripts/install-smoke-candidate-payload.mts";
import { shouldRunPublishedDriverUpdate } from "../../scripts/lib/ci-published-driver-update-plan.mts";
import { mainLanes } from "../../scripts/lib/docker-e2e-scenarios.mts";
import { WORKSPACE_BOOTSTRAP_FILENAMES } from "../../src/agents/workspace-bootstrap-policy.js";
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

it("uses a supported workspace RPC filename for the cutover write witness", () => {
  const qualifier = readFileSync(
    "scripts/e2e/lib/upgrade-survivor/postgres-cutover/qualify.mjs",
    "utf8",
  );
  const filenames = Array.from(
    qualifier.matchAll(/\bname:\s*"([^"\n]+\.md)"/gu),
    (match) => match[1],
  );
  expect(filenames).toHaveLength(1);
  for (const name of filenames) {
    expect(WORKSPACE_BOOTSTRAP_FILENAMES).toContain(name);
  }
});

it("reports the producer verification stage without exposing command diagnostics", () => {
  const f = fixture("producer-stage");
  f.executable("gh", ['printf "must-not-be-printed\\n" >&2', "exit 1"]);
  const result = f.run('node "$QUALIFIER" authenticate-producer', {
    QUALIFIER: path.resolve("scripts/e2e/lib/upgrade-survivor/postgres-cutover/qualify.mjs"),
    GITHUB_REPOSITORY: "openclaw/openclaw",
    T_SOURCE: "a".repeat(40),
    CUTOVER_HARNESS_SHA: "a".repeat(40),
    CUTOVER_ARTIFACT_ID: "123",
    CUTOVER_ARTIFACT_RUN_ID: "456",
    GITHUB_OUTPUT: f.file("output"),
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("stage: artifact-metadata");
  expect(result.stderr).not.toContain("must-not-be-printed");
  expect(result.stdout).toBe("");
  expect(existsSync(f.file("output"))).toBe(false);
});

it.each([
  "during",
  "fresh ledger",
  "teardown after capture",
  "after capture",
  "different run",
  "wrong seed",
] as const)(
  "qualifies a completed read-only Gateway RPC only during the same capture: %s",
  (timing) => {
    const f = fixture("during-capture");
    f.file("package.json", "{}");
    f.file(
      "node_modules/pg/index.js",
      `
      exports.escapeIdentifier = () => '"fixture_state"';
      exports.Client = class {
        async connect() {} async end() {}
        async query(sql) {
          if (sql.startsWith("SELECT to_regclass")) return {rows:[{ledger:globalThis.window.ledger ? "fixture_state.update_runs" : null}]};
          if (!globalThis.window.ledger) throw Object.assign(new Error("relation update_runs does not exist"), {code:"42P01"});
          if (!sql.startsWith("SELECT run_id") || !sql.includes("recovery:prepare") ||
              !sql.includes("in_progress")) throw new Error("expected read-only capture observation");
          const run_id = globalThis.window.run;
          if (globalThis.window.read) globalThis.window.finish();
          return { rows: run_id ? [{run_id}] : [] };
        }
      };
    `,
    );
    f.file(
      "observe.mjs",
      `
      export const live = "fixture-anchor", prefix = "/release", trialFile = "trial", armFile = "arm", launcher = "launcher", tag = "tag";
      export const sha = () => "", sqlFile = () => [];
      export const json = () => ({ runId:"capture-a", phase:"pending", attempts:0, version:"next", buildId:"b" });
      export const inspect = async () => ({version:1, anchor:{schema:"fixture_state"}, vals:{"voicewake.triggers":[globalThis.window.seed]}});
    `,
    );
    f.file(
      "probe.mjs",
      `
      import { registerHooks } from "node:module";
      import { pathToFileURL } from "node:url";
      const impl = pathToFileURL(process.argv[2]).href;
      const timing = process.argv[3];
      registerHooks({resolve(name,ctx,next) {
        if (ctx.parentURL === impl && name === "./observe.mjs") return {url:new URL("./observe.mjs",import.meta.url).href,shortCircuit:true};
        return next(name,ctx);
      }});
      const {qualify}= await import(impl);
      const state = globalThis.window = { read:false, ledger:timing!=="fresh ledger" };
      const rec = {trigger:"cli",phase:"activating",status:"running",before:{version:"old"},after:{version:"next",buildId:"b"},runId:"capture-a",steps:[{step:"recovery:prepare",status:"completed"}]};
      try {
        await qualify({
          packageRoot:process.cwd(), env:{CELL_DEADLINE_EPOCH_SECONDS:String(Date.now()/1000+100)}, bound:{previous:{schema:1,version:"old",buildId:"a"},next:{version:"next",buildId:"b"}},
          probe:async()=>({server:{buildId:"a"}}), output:()=>rec,
          updateTo:async()=>{state.ledger=true;state.run="capture-a"; await new Promise(resolve=>{state.finish=resolve;setTimeout(resolve,800);}); return {exitCode:0};},
          gateway:async(name,method,params,onStdout)=>{
            if(method==="voicewake.set"){state.seed=params.triggers[0];return params;}
            if(method!=="voicewake.get") throw new Error("unexpected RPC");
            if(name==="during-capture-read") {
              if(state.run!=="capture-a") throw new Error("not in capture");
              state.read=true;
              if(timing==="after capture") state.run=undefined;
              if(timing==="different run") state.run="capture-b";
              const response={triggers:[timing==="wrong seed"?"wrong":state.seed]};
              if(timing==="wrong seed")state.finish();
              onStdout(Buffer.from(JSON.stringify(response)+"\\n"));
              if(timing==="teardown after capture"){
                await new Promise(resolve=>setImmediate(resolve));
                state.run=undefined;state.finish();
              }
              return response;
            }
            return {triggers:[state.seed]};
          },
          writeJson:(name,data)=>{if(name==="during-capture-rpc" && data.runId==="capture-a" && data.method==="voicewake.get" && data.seed===state.seed) throw new Error("verified RPC witness");}
        });
      } catch(e) { console.log(JSON.stringify({read:state.read, result:e.message})); }
    `,
    );
    const result = f.run('node probe.mjs "$QUALIFY" "$TIMING"', {
      QUALIFY: path.resolve("scripts/e2e/lib/upgrade-survivor/postgres-cutover/qualify.mjs"),
      TIMING: timing,
    });
    expect(result.status).toBe(0);
    const observed = JSON.parse(result.stdout);
    expect(observed.read).toBe(true);
    if (timing === "during" || timing === "fresh ledger" || timing === "teardown after capture") {
      expect(observed.result).toBe("verified RPC witness");
    } else if (timing === "wrong seed") {
      expect(observed.result).toContain("deep-equal");
    } else {
      expect(observed.result).toContain("did not finish during the same capture");
    }
  },
);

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
  ["pull_request", "scripts/e2e/install-npm-resident-systemd.sh", true],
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

function sealedBetaFixture(announcedSchema = 42) {
  const f = fixture("cutover-sealed-beta");
  const source = "a".repeat(40),
    version = "2026.12.14-beta.2";
  const previous = {
    version,
    buildId: "sealed-beta",
    commit: source,
    schema: 42,
    announcedSchema,
    agentSchema: 48,
  };
  const next = {
    version: "2026.12.15-beta.1",
    buildId: "next-build",
    commit: source,
    schema: announcedSchema + 1,
    agentSchema: 48,
  };
  for (const [file, b] of [
    ["t", previous],
    ["next", next],
  ] as const) {
    f.file(
      "package/package.json",
      JSON.stringify({
        name: "openclaw",
        version: b.version,
        openclaw: {
          schemaVersions: {
            state: file === "t" ? announcedSchema : b.schema,
            agent: b.agentSchema,
          },
        },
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
  f.file(
    "provenance.json",
    JSON.stringify({
      builds: { sourceCommit: source, previous, next, hasLogicalMinReader: false },
    }),
  );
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
  return { f, version, source, t, n, previous, next };
}

it.each([42, 43])(
  "checks the exact sealed beta tuple before using the driver (announced %i)",
  (announcedSchema) => {
    const { f, version, source, t, n, previous, next } = sealedBetaFixture(announcedSchema);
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
    for (const altered of [
      { previous: { ...previous, announcedSchema: announcedSchema === 43 ? 42 : 43 }, next },
      { previous: { ...previous, schema: 43 }, next },
      { previous, next: { ...next, schema: announcedSchema } },
      { previous, next: { ...next, agentSchema: previous.agentSchema + 1 } },
    ]) {
      f.file(
        "provenance.json",
        JSON.stringify({
          builds: { sourceCommit: source, hasLogicalMinReader: false, ...altered },
        }),
      );
      expect(run(version).status).not.toBe(0);
    }
    f.file(
      "provenance.json",
      JSON.stringify({
        builds: {
          sourceCommit: source,
          previous: { ...previous, buildId: "other-build" },
          next,
          hasLogicalMinReader: false,
        },
      }),
    );
    expect(run(version).status).not.toBe(0);
  },
);

it.each([
  ["digest", "driver-inputs", 1],
  ["npm", "install-driver", 37],
  ["identity", "installed-identity", 1],
  ["fresh", "postgres-fresh", 1],
  ["cleanup", "seed-state", 23],
] as const)("retains the generated installed driver's first failure: %s", (fault, phase, code) => {
  const { f, version, source, t, n, previous } = sealedBetaFixture();
  const stock = path.resolve("scripts/e2e/lib/upgrade-survivor/published-driver.mjs");
  const kit = path.join(path.dirname(stock), "postgres-cutover");
  expect(
    f.run('python3 -B "$RENDER" "$REPO" projected', {
      RENDER: path.join(kit, "render.py"),
      REPO: path.resolve("."),
    }).status,
  ).toBe(0);
  const generated = f
    .read("projected/published-driver.mjs")
    .replaceAll('"/inputs', '"' + path.dirname(f.file("t.tgz")))
    .replaceAll('"/proof/qualify.mjs"', JSON.stringify(path.join(kit, "qualify.mjs")))
    .replace('"/.dockerenv"', JSON.stringify(f.file("container", "")))
    .replace("os.userInfo().homedir", "process.env.HOME")
    .replace('"/home/appuser"', JSON.stringify(f.file("home")));
  f.file("entry.mjs", generated);
  f.file(
    "mount.mjs",
    `
    import {readFileSync} from "node:fs";
    import {registerHooks} from "node:module";
    import {pathToFileURL} from "node:url";
    registerHooks({load(url,ctx,next){
      return url===pathToFileURL(process.env.STOCK).href
        ? {format:"module",source:readFileSync(process.env.ENTRY,"utf8"),shortCircuit:true}
        : next(url,ctx);
    }});
  `,
  );
  const db = "cutover_reuse_0123456789ab";
  f.file(
    "pg.cjs",
    `
    exports.Client=class {
      async connect(){ ${fault === "fresh" ? 'throw new Error("private-fixture-canary")' : ""} }
      async query(sql){return {rows:sql.includes("pg_roles")?[{db:"${db}",role:"${db}",rolsuper:false,
        rolcreatedb:false,rolcreaterole:false,rolreplication:false,rolbypassrls:false}]:[]}}
      async end(){}
    };
  `,
  );
  f.executable("npm", [
    "#!/bin/sh",
    fault === "npm" ? "echo private-fixture-canary >&2; exit 37" : ":",
    'p="$npm_config_prefix/lib/node_modules/openclaw"; mkdir -p "$p/dist" "$p/node_modules/pg"',
    "cp " +
      JSON.stringify(f.file("previous.json", JSON.stringify(previous))) +
      ' "$p/package.json"',
    "cp " +
      JSON.stringify(
        f.file(
          "installed.json",
          JSON.stringify({
            ...previous,
            buildId: fault === "identity" ? "other" : previous.buildId,
          }),
        ),
      ) +
      ' "$p/dist/build-info.json"',
    "cp " + JSON.stringify(f.file("pg.cjs")) + ' "$p/node_modules/pg/index.js"',
  ]);
  f.executable("failed-stop", [
    "#!/bin/sh",
    'dir=$(dirname "$OPENCLAW_UPGRADE_SURVIVOR_SYSTEMCTL_SHIM_LOG")',
    'cat "$dir/phase.txt" >"$dir/phase-at-cleanup.txt"',
    "exit 54",
  ]);
  f.executable("openclaw", [
    "#!/bin/sh",
    'cp "$(command -v failed-stop)" "$npm_config_prefix/bin/systemctl"',
    "exit 23",
  ]);
  mkdirSync(f.file("tmp"));
  const result = f.run(
    'node --import ./mount.mjs "$STOCK" "$PWD/next.tgz" "$PWD/raw" "$VERSION" >driver.out 2>driver.err',
    {
      STOCK: stock,
      ENTRY: f.file("entry.mjs"),
      VERSION: version,
      HOME: f.file("home"),
      TMPDIR: f.file("tmp"),
      CUTOVER_MODE: "reuse",
      CUTOVER_T_COMMIT: source,
      CUTOVER_T_SHA256: t,
      CUTOVER_NEXT_SHA256: fault === "digest" ? "0".repeat(64) : n,
      OPENCLAW_UPGRADE_TEST_POSTGRES_DSN: "postgres://fixture.invalid/" + db,
      CELL_DEADLINE_EPOCH_SECONDS: String(Math.floor(Date.now() / 1000) + 180),
    },
  );
  expect(result.status).toBe(code);
  expect(f.read("raw/phase.txt")).toBe(phase + "\n");
  const locationText = f.read("raw/failure-location.json");
  const location = JSON.parse(locationText);
  expect(location).toEqual({
    source: fault === "digest" || fault === "fresh" ? "qualify" : "driver",
    line: expect.any(Number),
    column: expect.any(Number),
  });
  expect(location.line).toBeGreaterThan(0);
  expect(location.column).toBeGreaterThan(0);
  expect(locationText).not.toContain("private-fixture-canary");
  if (fault === "digest") {
    expect(existsSync(f.file("raw/install-driver-exit.json"))).toBe(false);
  }
  if (fault === "cleanup") {
    expect(JSON.parse(f.read("raw/stop-service-exit.json")).exitCode).toBe(54);
    expect(f.read("raw/phase-at-cleanup.txt")).toBe("seed-state\n");
  }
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

const cutoverGitHeader = [
  "#!/bin/sh",
  'stat() { echo "stat unavailable in fake git" >&2; return 1; }',
];

function runFakeCutover(
  marker: string,
  badOutput = "",
  {
    hasLogicalMinReader = false,
    packedOpenclaw,
    selectedDdlBytes,
    failureLocation,
    witnessDirectory,
    announcedSchema = 42,
  }: {
    announcedSchema?: number;
    hasLogicalMinReader?: boolean;
    packedOpenclaw?: string;
    selectedDdlBytes?: number;
    failureLocation?: string;
    witnessDirectory?: string;
  } = {},
) {
  const f = fixture("cutover-failure");
  const source = "a".repeat(40),
    version = "2026.12.14-beta.2",
    id = "fixture-build";
  const pkg = JSON.stringify({
    name: "openclaw",
    version,
    openclaw: { schemaVersions: { state: announcedSchema, agent: 48 } },
  });
  const previous = {
    version,
    commit: source,
    buildId: id,
    schema: 42,
    announcedSchema,
    agentSchema: 48,
    debug: "private-builder-note",
  };
  const next = {
    ...previous,
    version: "2026.12.15-beta.1",
    buildId: `fixture-build-schema-${announcedSchema + 1}`,
    schema: announcedSchema + 1,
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
  if (failureLocation !== undefined) {
    f.file("failure-location.fixture", failureLocation);
  }
  const ddl = [
    'CREATE TABLE "schema_meta" (',
    '  "meta_key" text NOT NULL,',
    '  "schema_version" bigint NOT NULL,',
    ...(hasLogicalMinReader ? ['  "min_reader" bigint,'] : []),
    '  PRIMARY KEY ("meta_key")',
    ");",
    "-- sélection",
  ].join("\n");
  f.file(
    "src/src/state/postgres-schema.generated/state.postgres.sql",
    selectedDdlBytes === undefined
      ? ddl
      : ddl + " ".repeat(selectedDdlBytes - Buffer.byteLength(ddl)),
  );
  f.file("src/package.json", pkg);
  f.file(
    "package/package.json",
    packedOpenclaw === undefined
      ? pkg
      : `{"name":"openclaw","version":"${version}","openclaw":${packedOpenclaw}}`,
  );
  f.file("package/dist/build-info.json", JSON.stringify({ version, commit: source, buildId: id }));
  expect(f.run("tar -czf candidate.tgz package", {}).status).toBe(0);
  const sdir = "scripts/e2e/lib/upgrade-survivor/";
  f.file(
    "scripts/lib/release-changelog.mjs",
    readFileSync("scripts/lib/release-changelog.mjs", "utf8"),
  );
  for (const name of ["published-driver.mjs", "release-fixture.mjs", "written-schemas.mjs"]) {
    f.file(sdir + name, readFileSync(sdir + name, "utf8"));
  }
  f.file(
    sdir + "postgres-cutover/render.py",
    readFileSync(sdir + "postgres-cutover/render.py", "utf8"),
  );
  const wrapper = "scripts/e2e/published-driver-postgres-cutover.sh";
  f.file(wrapper, readFileSync(wrapper, "utf8"));
  f.executable("git", [
    ...cutoverGitHeader,
    'case "$3" in rev-parse) echo "$CUTOVER_HARNESS_SHA";; status) :;; ls-tree) printf "100644 %s\\n" "$(wc -c < "$2/package.json" | tr -d "[:space:]")";; cat-file) cat "$2/package.json";; show) [ "$4" = "$CUTOVER_T_COMMIT:src/state/postgres-schema.generated/state.postgres.sql" ] && cat "$2/src/state/postgres-schema.generated/state.postgres.sql";; *) exit 2;; esac',
  ]);
  f.executable("docker", ["#!/bin/sh", "exit 99"]);
  f.file(
    "scripts/lib/docker-e2e-image.sh",
    [
      'docker_e2e_docker_cmd() { touch reached-docker; case "$1 $2" in "image inspect") echo fixture;; "network create") echo network;; esac',
      'if [[ $1 == create ]]; then echo pg; elif [[ $1 == inspect ]]; then echo \'[{"HostConfig":{"PortBindings":{},"Tmpfs":{"/var/lib/postgresql/data":""}},"Mounts":[]}]\'; fi; }',
      "docker_e2e_build_or_reuse() { :; }",
      'docker_e2e_docker_run_cmd() { echo marker >"$work/inputs/next.tgz"; cp "$PWD/builder.json" "$work/inputs/fixture.json"; case "$BAD_OUTPUT" in next.tgz|fixture.json) mv "$work/inputs/$BAD_OUTPUT" "$work/inputs/local-alias"; ln -s local-alias "$work/inputs/$BAD_OUTPUT";; esac; }',
      'docker_e2e_run_with_harness() { if [[ "$BAD_OUTPUT" == entry ]]; then while [[ "$1" != bash ]]; do shift; done; local cell="${3//\\/tmp\\/cutover-evidence/$raw}"; node() { return 33; }; (export -f node; bash -euc "$cell" "$4" "$5"); return; fi',
      'if [[ "$BAD_OUTPUT" == views-* ]]; then',
      '  while [[ "$1" != bash ]]; do shift; done; local cell="${3//\\/tmp\\/cutover-evidence/$raw}"; cell="${cell//\\/proof\\//$kit/}";',
      '  cp -a "$WITNESS_DIRECTORY/." "$raw/"; if [[ "$BAD_OUTPUT" == views-unreadable ]]; then chmod 000 "$raw/witness-hook-1.json"; fi; if [[ "$BAD_OUTPUT" == views-write-refused ]]; then mkdir "$raw/app-view.json"; fi; node() { return 37; }; local code=0;',
      '  (export -f node; bash -euc "$cell" "$4" "$5") || code=$?;',
      '  case "$BAD_OUTPUT" in',
      '    views-host-failure) python3() { if [[ "${3:-}" == public-witness-views ]]; then return 86; fi; command python3 "$@"; };;',
      '    views-disagree) rm -f "$raw/witness-hook-1.json"; docker_e2e_docker_cmd() { if [[ "$1" == ps ]]; then rm -f "$raw"/witness-*.json "$raw/app-view.json"; fi; :; };;',
      '    views-corrupt) printf "%s" private-fixture-canary >"$raw/app-view.json";;',
      '    views-oversized) printf "%02048d" 1 >"$raw/app-view.json";;',
      '    views-symlink) rm -f "$raw/app-view.json"; ln -s witness-hook-1.json "$raw/app-view.json";;',
      '    views-extra) echo \'{"binding":"matched","extra":"private-fixture-canary"}\' >"$raw/app-view.json";;',
      '    views-unavailable) rm -f "$raw/app-view.json";;',
      '  esac; return "$code"; fi',
      'if [[ "$BAD_OUTPUT" == detail-unavailable ]]; then driver_phase() { return 86; }; driver_observations() { return 86; }; fi',
      'printf "%s" "$MARKER" >"$raw/phase.txt"',
      'if [[ -n "$WITNESS_DIRECTORY" ]]; then cp -a "$WITNESS_DIRECTORY/." "$raw/"; fi',
      'if [[ -f "$PWD/failure-location.fixture" ]]; then cp "$PWD/failure-location.fixture" "$raw/failure-location.json"; if [[ "$BAD_OUTPUT" == location-link ]]; then mv "$raw/failure-location.json" "$raw/failure-location.saved"; ln -s failure-location.saved "$raw/failure-location.json"; fi; fi',
      'if [[ "$BAD_OUTPUT" == observations-* ]]; then printf "%064d" 1 >"$DOCKER_E2E_CONTAINER_CIDFILE"; printf "%s" "private-builder-note" >"$raw/state-before.json"; : >"$raw/during-capture-read.stdout"; fi',
      'case "$BAD_OUTPUT" in observations-links|observations-directories) for file in "$DOCKER_E2E_CONTAINER_CIDFILE" "$raw/phase.txt" "$raw/state-before.json" "$raw/during-capture-read.stdout"; do mv "$file" "$file.saved"; if [[ "$BAD_OUTPUT" == observations-links ]]; then ln -s "$file.saved" "$file"; else mkdir "$file"; fi; done;; observations-invalid-id) printf "%s" "secret-canary" >"$DOCKER_E2E_CONTAINER_CIDFILE";; observations-oversize-id) printf "%066d" 1 >"$DOCKER_E2E_CONTAINER_CIDFILE";; esac',
      'echo "Authorization: Bearer secret-canary" >&2; echo "postgresql://user:secret-canary@fixture/db"; return 37; }',
    ].join("\n"),
  );
  const result = f.run(
    'bash "$WRAPPER" "$PWD/src" "$PWD/candidate.tgz" "$HASH" "$CUTOVER_HARNESS_SHA" "$PWD/evidence"',
    {
      WRAPPER: f.file(wrapper),
      MARKER: marker,
      WITNESS_DIRECTORY: witnessDirectory ?? "",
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

it.each([42, 43])(
  "binds package announcement separately from written PostgreSQL schema (%i)",
  (announcedSchema) => {
    const { f, result } = runFakeCutover("assertions\\n", "", { announcedSchema });
    expect(result.status, result.stderr).toBe(37);
    const { builds } = JSON.parse(f.read("evidence/public/provenance.json"));
    expect(builds.previous).toMatchObject({ announcedSchema, schema: 42, agentSchema: 48 });
    expect(builds.next).toMatchObject({
      schema: announcedSchema + 1,
      buildId: `fixture-build-schema-${announcedSchema + 1}`,
      agentSchema: 48,
    });
    expect(JSON.parse(f.read("evidence/public/cleanup.json")).resourcesAbsent).toBe(true);
  },
);

it.each([
  ["missing schemaVersions", "{}"],
  ["missing agent", '{"schemaVersions":{"state":42}}'],
  ["null state", '{"schemaVersions":{"state":null,"agent":48}}'],
  ["boolean agent", '{"schemaVersions":{"state":42,"agent":true}}'],
  ["string state", '{"schemaVersions":{"state":"42","agent":48}}'],
  ["floating-point state", '{"schemaVersions":{"state":42.0,"agent":48}}'],
  ["fractional agent", '{"schemaVersions":{"state":42,"agent":1.5}}'],
  ["zero state", '{"schemaVersions":{"state":0,"agent":48}}'],
  [
    "agent at the exclusive upper bound",
    '{"schemaVersions":{"state":42,"agent":9007199254740991}}',
  ],
])(
  "rejects invalid packed cutover schemas before evidence or Docker: %s",
  (_label, packedOpenclaw) => {
    const { f, result } = runFakeCutover("", "", { packedOpenclaw });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("invalid or oversized cutover package metadata");
    expect(existsSync(f.file("evidence"))).toBe(false);
    expect(existsSync(f.file("reached-docker"))).toBe(false);
  },
);

it.each([0, 1])(
  "bounds selected PostgreSQL DDL by bytes before decoding (overflow: %i)",
  (extra) => {
    const { f, result } = runFakeCutover("", "", { selectedDdlBytes: 1024 * 1024 + extra });
    expect(existsSync(f.file("evidence/public/provenance.json"))).toBe(extra === 0);
    if (extra) {
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("invalid cutover successor metadata");
    }
  },
);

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
  ["valid", '{"source":"qualify","line":137,"column":9}', true],
  ["private", '{"source":"secret-canary","line":137,"column":9}', false],
  ["extra", '{"source":"qualify","line":137,"column":9,"message":"secret-canary"}', false],
  ["boolean", '{"source":"qualify","line":true,"column":9}', false],
  ["oversize", " ".repeat(513), false],
  ["linked", '{"source":"qualify","line":137,"column":9}', false],
] as const)("publishes only a bounded failure source location: %s", (fault, location, valid) => {
  const { f, result } = runFakeCutover("assertions\n", fault === "linked" ? "location-link" : "", {
    failureLocation: location,
  });
  expect(result.status).toBe(37);
  const text = f.read("evidence/public/failure.json");
  expect(JSON.parse(text).failureLocation).toEqual(
    valid ? { source: "qualify", line: 137, column: 9 } : undefined,
  );
  expect(text).not.toMatch(/secret-canary|private-builder-note|postgresql:\/\//u);
  expect(JSON.parse(f.read("evidence/public/cleanup.json")).resourcesAbsent).toBe(true);
});

it.each([
  ["observations-present", true, true],
  ["observations-links", false, false],
  ["observations-directories", false, false],
  ["observations-invalid-id", false, true],
  ["observations-oversize-id", false, true],
] as const)(
  "exports only boolean failure boundary observations: %s",
  (fault, cidValid, filesPresent) => {
    const { f, result } = runFakeCutover("during-capture-read\n", fault);
    expect(result.status).toBe(37);
    const receipt = f.read("evidence/public/failure.json");
    expect(JSON.parse(receipt).observations).toEqual({
      containerIdValid: cidValid,
      phaseFilePresent: filesPresent,
      stateBeforePresent: filesPresent,
      captureRpcOutputPresent: filesPresent,
    });
    expect(receipt).not.toMatch(/secret-canary|private-builder-note|postgresql:\/\//u);
    expect(JSON.parse(f.read("evidence/public/cleanup.json"))).toEqual({
      exitCode: 37,
      resourcesAbsent: true,
    });
  },
);

it.each([
  ["entry", "app-entry", 33],
  ["detail-unavailable", "unknown", 37],
] as const)(
  "exports wrapper status when the installed driver fails at %s",
  (fault, phase, exitCode) => {
    const { f, result } = runFakeCutover("prepare\n", fault);
    expect(result.status).toBe(exitCode);
    expect(JSON.parse(f.read("evidence/public/failure.json"))).toEqual({
      stage: "installed-driver",
      mode: "reuse",
      phase,
      exitCode,
      observations: {
        containerIdValid: fault === "detail-unavailable" ? null : false,
        phaseFilePresent: fault === "detail-unavailable" ? null : true,
        stateBeforePresent: fault === "detail-unavailable" ? null : false,
        captureRpcOutputPresent: fault === "detail-unavailable" ? null : false,
      },
    });
    expect(JSON.parse(f.read("evidence/public/cleanup.json")).resourcesAbsent).toBe(true);
  },
);

it.each([
  ["prepare\n", "prepare"],
  ["assertions\n", "assertions"],
  ["app-entry\n", "app-entry"],
  ["driver-inputs\n", "driver-inputs"],
  ["installed-identity\n", "installed-identity"],
  ["postgres-fresh\n", "postgres-fresh"],
  ["during-capture-read\n", "during-capture-read"],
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
    observations: {
      containerIdValid: false,
      phaseFilePresent: true,
      stateBeforePresent: false,
      captureRpcOutputPresent: false,
    },
  });
  const publicFiles = [
    "admission.json",
    "cleanup.json",
    "failure.json",
    "provenance.json",
    "witness-views.json",
  ];
  expect(readdirSync(f.file("evidence/public")).toSorted()).toEqual(
    [...publicFiles, "reuse"].toSorted(),
  );
  expect(readdirSync(f.file("evidence/public/reuse"))).toEqual([]);
  const projection = JSON.parse(f.read("evidence/public/provenance.json")).builds;
  const known = ["agentSchema", "buildId", "commit", "schema", "version"];
  expect(Object.keys(projection).toSorted()).toEqual([
    "hasLogicalMinReader",
    "next",
    "previous",
    "sourceCommit",
  ]);
  expect(projection.hasLogicalMinReader).toBe(false);
  expect(Object.keys(projection.previous).toSorted()).toEqual(
    [...known, "announcedSchema"].toSorted(),
  );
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
  "metadataAtLimits",
  "oversizedBuildMetadata",
  "oversizedPackageMetadata",
  "oversizedSourcePackage",
  "symlinkSourcePackage",
  "oversizedProducerManifest",
  "nonScalarSourceDigest",
  "nonHexSourceDigest",
  "shortSourceDigest",
  "invalidBuildMetadata",
  "targetSha",
  "runId",
  "repository",
  "checksum",
  "manifest",
  "size",
  "packageCommit",
  "noSeal",
  "bareNull",
  "unverifiedProducer",
  "unrelatedArtifact",
  "producerHarness",
  "producerAttempt",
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
  const pkg = JSON.stringify({
    name: "openclaw",
    version,
    openclaw: { schemaVersions: { state: 1, agent: Number.MAX_SAFE_INTEGER - 1 } },
  });
  f.file("repo/scripts/install.sh", "#!/bin/sh\ntrue\n");
  f.file("repo/scripts/install-cli.sh", "#!/bin/sh\ntrue\n");
  const atLimits = variant === "metadataAtLimits";
  const admitted = variant === "valid" || atLimits;
  const boundary = (metadata: string, limit: number, overflow: boolean) =>
    atLimits || overflow ? metadata.padEnd(limit + Number(overflow), "\n") : metadata;
  f.file("src/package.json", boundary(pkg, 1024 * 1024, variant === "oversizedSourcePackage"));
  if (variant === "symlinkSourcePackage") {
    expect(
      f.run("cd src && mv package.json metadata.json && ln -s metadata.json package.json", {})
        .status,
    ).toBe(0);
  }
  const build = JSON.stringify({
    buildId: variant === "buildId" ? "" : buildId,
    version,
    commit: variant === "packageCommit" ? other : null,
    note: "synthetic-private-metadata",
  });
  f.file(
    "package/package.json",
    boundary(pkg, 1024 * 1024, variant === "oversizedPackageMetadata"),
  );
  f.file(
    "package/dist/build-info.json",
    variant === "invalidBuildMetadata"
      ? "synthetic-private-metadata"
      : boundary(build, 16 * 1024, variant === "oversizedBuildMetadata"),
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
  const manifestPath = "payload/install-smoke-candidate-payload.json";
  if (atLimits || variant === "oversizedProducerManifest") {
    f.file(manifestPath, boundary(JSON.stringify(manifest), 16 * 1024, !atLimits));
  } else if (
    variant === "nonScalarSourceDigest" ||
    variant === "nonHexSourceDigest" ||
    variant === "shortSourceDigest"
  ) {
    const value =
      variant === "nonScalarSourceDigest"
        ? [manifest.sourceArchiveSha256]
        : variant === "nonHexSourceDigest"
          ? "x".repeat(64)
          : "a".repeat(63);
    f.file(manifestPath, JSON.stringify({ ...manifest, sourceArchiveSha256: value }));
  }
  const sha = (file: string) =>
    createHash("sha256")
      .update(readFileSync(f.file(file)))
      .digest("hex");
  const digest = sha("payload/candidate.tgz"),
    manifestSha = sha("payload/install-smoke-candidate-payload.json");
  f.executable("git", [
    ...cutoverGitHeader,
    'case "$3" in rev-parse) if [ "$2" = "$SOURCE_DIR" ]; then echo "$CHECKOUT"; else echo "$CUTOVER_HARNESS_SHA"; fi;; status) if [ "$DIRTY" = 1 ]; then echo " M package.json"; fi;; ls-tree) printf "100644 %s\\n" "$(wc -c < "$2/package.json" | tr -d "[:space:]")";; cat-file) cat "$2/package.json";; *) exit 2;; esac',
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
      CUTOVER_PRODUCER_BINDING:
        variant === "unverifiedProducer"
          ? ""
          : JSON.stringify({
              repository: "openclaw/openclaw",
              source: variant === "targetSha" ? other : head,
              artifactId: variant === "unrelatedArtifact" ? "46" : "45",
              runId: variant === "runId" ? "124" : "123",
              harnessSha: variant === "producerHarness" ? "d".repeat(40) : other,
              attempt: variant === "producerAttempt" ? "3" : "2",
              jobId: "456",
              artifactDigest: "sha256:" + "c".repeat(64),
            }),
      CUTOVER_REPOSITORY: "openclaw/openclaw",
      CUTOVER_MANIFEST_SHA256:
        variant === "noSeal" || variant === "bareNull"
          ? ""
          : variant === "manifest"
            ? "f".repeat(64)
            : manifestSha,
    },
  );
  expect(result.stdout + result.stderr).not.toContain("synthetic-private-metadata");
  expect(existsSync(f.file("reached-docker")), result.stderr).toBe(admitted);
  expect(sha("payload/candidate.tgz")).toBe(digest);
  if (admitted) {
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
      oversizedBuildMetadata: "invalid or oversized cutover build metadata",
      oversizedPackageMetadata: "invalid or oversized cutover package metadata",
      oversizedSourcePackage: "invalid or oversized cutover source package metadata",
      symlinkSourcePackage: "invalid cutover source package metadata",
      oversizedProducerManifest: "invalid or oversized cutover producer manifest",
      nonScalarSourceDigest: "invalid or oversized cutover producer manifest",
      nonHexSourceDigest: "invalid or oversized cutover producer manifest",
      shortSourceDigest: "invalid or oversized cutover producer manifest",
      invalidBuildMetadata: "invalid or oversized cutover build metadata",
      targetSha: "targetSha",
      runId: "runId",
      repository: "repository",
      checksum: "checksum mismatch",
      manifest: "manifest digest",
      size: "digest does not match for candidate.tgz",
      packageCommit: "archive source mismatch",
      noSeal: "manifest digest required",
      unverifiedProducer: "missing authenticated Install Smoke producer",
      unrelatedArtifact: "invalid authenticated Install Smoke producer",
      producerHarness: "harnessSha",
      producerAttempt: "runAttempt",
      bareNull: "archive source mismatch",
      filename: "invalid install-smoke payload",
      buildId: "archive build ID missing",
      checkout: "checkout source mismatch",
      dirty: "source is not clean",
    };
    expect(result.stderr).toContain(expected[variant]);
  }
});

it.each([
  "install-smoke",
  "release-checks",
  "different-workflow",
  "different-ref",
  "different-attempt",
  "wrong-job",
  "wrong-upload",
  "other-step",
  "foreign-repo",
  "missing-callee",
  "expired",
  "failed-seal",
  "duplicate-upload",
  "incomplete-inventory",
] as const)("authenticates the Install Smoke artifact at the workflow boundary: %s", (variant) => {
  const f = fixture("producer-auth"),
    repo = "openclaw/openclaw",
    head = "a".repeat(40),
    target = variant === "install-smoke" ? head : "b".repeat(40);
  const caller = variant === "install-smoke" ? "install_smoke" : "install_smoke_release_checks";
  const jobName = caller + " / installer_smoke_candidate_payload",
    stepName = "Upload candidate payload artifact";
  const artifactName = `install-smoke-candidate-payload-${target}-123-2`;
  const artifact = {
    id: 45,
    name: artifactName,
    digest: "sha256:" + "c".repeat(64),
    expired: variant === "expired",
    size_in_bytes: 1000,
    created_at: "2026-12-17T19:00:00Z",
    workflow_run: { id: 123, head_sha: head },
  };
  const pathName =
    variant === "different-workflow"
      ? "ci.yml"
      : variant === "install-smoke"
        ? "install-smoke.yml"
        : "openclaw-release-checks.yml";
  const branch = variant === "different-ref" ? "unrelated" : "main";
  const run = {
    id: 123,
    run_attempt: variant === "different-attempt" ? 3 : 2,
    head_sha: head,
    head_branch: branch,
    repository: { full_name: repo },
    head_repository: { full_name: variant === "foreign-repo" ? "example/fork" : repo },
    event: "workflow_dispatch",
    path: ".github/workflows/" + pathName,
    status: "completed",
    conclusion: "success",
    referenced_workflows:
      variant === "missing-callee"
        ? []
        : [
            {
              path: repo + "/.github/workflows/install-smoke-reusable.yml@" + head,
              sha: head,
              ref: "refs/heads/" + branch,
            },
          ],
  };
  const job = {
    id: 456,
    run_id: 123,
    run_attempt: 2,
    head_sha: head,
    name: variant === "wrong-job" ? "unrelated job" : jobName,
    status: "completed",
    conclusion: "success",
    steps: ["Seal candidate payload in clean pinned harness", stepName].map((name) => ({
      name,
      status: "completed",
      conclusion: variant === "failed-seal" && name !== stepName ? "failure" : "success",
      started_at: name === stepName ? "2026-12-17T18:59:59Z" : "2026-12-17T18:58:00Z",
      completed_at: name === stepName ? "2026-12-17T19:00:01Z" : "2026-12-17T18:58:30Z",
    })),
  };
  f.file("artifact.json", JSON.stringify(artifact));
  f.file("run.json", JSON.stringify(run));
  f.file(
    "jobs.json",
    JSON.stringify([{ total_count: variant === "incomplete-inventory" ? 2 : 1, jobs: [job] }]),
  );
  f.file(
    "upload.log",
    `\u001b[32mPreparing upload\u001b[0m\n${variant === "other-step" ? "2026-12-17T18:58:15Z" : "2026-12-17T19:00:00.1234567Z"} Artifact ${artifactName} has been successfully uploaded! Final size is 1000 bytes. Artifact ID is ${variant === "wrong-upload" ? 999 : 45}\n`,
  );
  if (variant === "duplicate-upload") {
    const line = f.read("upload.log");
    f.file("upload.log", line + line);
  }
  f.executable("gh", [
    "#!/bin/sh",
    'case "$*" in "api repos/openclaw/openclaw/actions/artifacts/45") cat artifact.json;; "api repos/openclaw/openclaw/actions/runs/123/attempts/2") cat run.json;; *"/actions/runs/123/attempts/2/jobs?per_page=100"*) cat jobs.json;; "api repos/openclaw/openclaw/actions/jobs/456/logs --allow-escape-sequences") cat upload.log;; *) exit 99;; esac',
  ]);
  const steps = updateWorkflow.jobs["postgres-cutover"].steps;
  const auth = requiredWorkflowStep(steps, "Authenticate Install Smoke producer");
  const download = steps.find((s: WorkflowStep) =>
    s.uses?.startsWith("actions/download-artifact@"),
  );
  expect(steps.indexOf(auth)).toBeLessThan(steps.indexOf(download));
  expect(auth.if).toBe("inputs.cutover_manifest_sha256 != ''");
  const cell = requiredWorkflowStep(steps, "Qualify installed reuse and recapture");
  expect(cell.env.CUTOVER_PRODUCER_BINDING).toBe("${{ steps.producer.outputs.binding }}");
  expect(cell.env.GH_TOKEN).toBeUndefined();
  const result = f.run(auth.run, {
    GITHUB_REPOSITORY: repo,
    GITHUB_OUTPUT: f.file("outputs"),
    CUTOVER_ARTIFACT_ID: "45",
    CUTOVER_ARTIFACT_RUN_ID: "123",
    T_SOURCE: target,
    CUTOVER_HARNESS_SHA: "d".repeat(40),
    HARNESS_ROOT: path.resolve("."),
  });
  const admitted = variant === "install-smoke" || variant === "release-checks";
  expect(result.status === 0, result.stderr).toBe(admitted);
  if (admitted) {
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
    expect(JSON.parse(readWorkflowOutputs(f.file("outputs")).binding ?? "")).toEqual({
      repository: repo,
      source: target,
      artifactId: "45",
      runId: "123",
      harnessSha: head,
      attempt: "2",
      jobId: "456",
      artifactDigest: artifact.digest,
    });
  } else {
    expect(existsSync(f.file("outputs"))).toBe(false);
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
  const run = requiredWorkflowStep(steps, "Exercise native shell installer");
  expect(evaluateWorkflowExpression(run.env.REGISTRY_IDENTITY_JSON, context)).toBe(registryJson);
});

it
  .runIf(process.platform === "linux")
  .each([
    "one",
    "supervisor-handoff",
    "disk-exact",
    "disk-prefix",
    "disk-wrong-tail",
    "disk-untruncated",
    "disk-no-stop",
    "disk-foreign-stop",
    "disk-late-stop",
    "disk-wrong-job",
    "disk-failed-stop",
    "disk-sigint",
    "disk-no-verify",
    "disk-duplicate-restore",
    "chunks-only",
    "wrong-trigger",
    "extra-suffix",
    "wrong-predecessor",
    "unknown-predecessor",
    "wrong-record-build",
    "wrong-old-owner",
    "wrong-new-owner",
    "missing-old-endpoint",
    "missing-new-endpoint",
    "foreign-manager",
    "reversed-journal",
    "late-start",
    "missing-timestamp",
    "conflicting-link",
    "changed-final-pid",
    "not-planned",
    "extra-boot",
    "duplicate-restore",
    "other-stop",
    "wrong-install",
    "replacement",
    "unexplained",
    "missing-reason",
    "chunks-unavailable",
    "wrong-disk-build",
    "missing-middle",
    "missing-old",
    "unfinished-middle",
    "forced-middle",
    "overlap",
    "wrong-original-pid",
    "closed-current",
    "missing-invocation",
    "duplicate-invocation",
    "wrong-pid",
    "wrong-rpc-version",
    "one-fallback",
    "oversize-fallback",
    "disk-fallback",
    "disk-wrong-job-fallback",
    "wrong-new-owner-fallback",
    "wrong-unit",
    "wrong-port",
    "wrong-candidate",
    "wrong-version",
    "fallback",
    "extra-start",
    "missing-doctor",
  ])("checks published-running systemd evidence: %s", (scenario) => {
  const disk = scenario.startsWith("disk-");
  const published = disk
    ? `2026.11.33-release-${"p".repeat(12)}-2026-12-13T09-00-31.903Z`
    : "published";
  const candidate = disk ? `2026.11.34-${"c".repeat(12)}-2026-12-19T10-27-59.010Z` : "candidate";
  const f = fixture("published-running");
  const before = "a".repeat(32);
  const middle = "b".repeat(32);
  const after = "c".repeat(32);
  const unit = "openclaw-gateway.service";
  const version = scenario === "wrong-version" ? "2026.11.35" : "2026.11.34";
  const start = (id: string, pid: string) => [
    {
      _COMM: "systemd",
      _UID: scenario === "foreign-manager" ? "1003" : "1002",
      __REALTIME_TIMESTAMP:
        scenario === "missing-timestamp"
          ? undefined
          : pid === "42" && scenario !== "late-start"
            ? "2500"
            : "4500",
      USER_UNIT: unit,
      USER_INVOCATION_ID: id,
      MESSAGE_ID: "39f53479d3a045ac8e11786248231fbf",
    },
    { _UID: "1002", _SYSTEMD_USER_UNIT: unit, _PID: pid, _SYSTEMD_INVOCATION_ID: id },
  ];
  const intermediate =
    scenario === "missing-invocation" ? "" : scenario === "duplicate-invocation" ? after : middle;
  const stop = {
    _COMM: "systemd",
    _UID: "1002",
    USER_UNIT: unit,
    USER_INVOCATION_ID: scenario === "disk-foreign-stop" ? after : middle,
    JOB_ID: "7",
  };
  const journal = [
    ...(scenario.startsWith("one")
      ? []
      : start(intermediate, scenario === "wrong-pid" ? "99" : "42")),
    ...(disk && scenario !== "disk-no-stop"
      ? [
          { ...stop, MESSAGE_ID: "de5b426a63be47a7b6ac3eaac82e2f6f", __REALTIME_TIMESTAMP: "3500" },
          {
            ...stop,
            MESSAGE_ID: "9d1aaa27d60140bd96365438aad20286",
            __REALTIME_TIMESTAMP: scenario === "disk-late-stop" ? "5200" : "4200",
            JOB_ID: scenario.startsWith("disk-wrong-job") ? "8" : stop.JOB_ID,
            JOB_RESULT: scenario === "disk-failed-stop" ? "failed" : "done",
          },
        ]
      : []),
    ...(scenario === "extra-start" ? start("d".repeat(32), "44") : []),
    ...start(after, "43"),
  ];
  if (scenario === "conflicting-link") {
    journal.push({
      _UID: "1002",
      _SYSTEMD_USER_UNIT: unit,
      _PID: "42",
      _SYSTEMD_INVOCATION_ID: after,
    });
  }
  if (scenario === "reversed-journal") {
    journal.reverse();
  }
  f.file(
    "journal",
    scenario === "oversize-fallback"
      ? "{}\n".repeat(4097)
      : journal.map((row) => JSON.stringify(row)).join("\n") + "\n",
  );
  f.file("package/dist/build-info.json", JSON.stringify({ version, buildId: candidate }));
  f.file("native.sh", readFileSync("scripts/e2e/install-cli-stopped-systemd.sh", "utf8"));
  f.executable("id", [
    "#!/bin/bash",
    "if [[ $1 == -un ]]; then echo openclaw-e2e; else echo 1002; fi",
  ]);
  f.executable("curl", ["#!/bin/bash", "exit 0"]);
  f.executable("npm", ["#!/bin/bash", "exit 0"]);
  f.executable("journalctl", [
    "#!/bin/bash",
    'if [[ "$*" == *--show-cursor* ]]; then echo "-- cursor: test"; else cat journal; fi',
  ]);
  f.executable("systemctl", [
    "#!/bin/bash",
    `
    if [[ "$2" == start ]]; then exit 0; fi
    case "$4" in
      --property=LoadState) echo not-found ;;
      --property=InvocationID) if [[ -f installed ]]; then echo ${after}; else echo ${before}; fi ;;
      --property=MainPID) if [[ -f switched ]]; then echo 55; elif [[ -f installed ]]; then echo 43; else echo 41; fi ;;
      --property=FragmentPath) echo "$HOME/.config/systemd/user/${scenario === "wrong-unit" ? "other.service" : unit}" ;;
      --property=ExecStart) echo "$HOME/.local/lib/node_modules/openclaw/dist/index.js gateway --port ${scenario === "wrong-port" ? 1234 : 28789}" ;;
      --property=ActiveState) echo active ;;
      *) exit 1 ;;
    esac`,
  ]);
  f.file(
    "install.sh",
    `touch installed
    if [[ "$OPENCLAW_DIAGNOSTIC_EXPECTED_BUILD" == "${candidate}" ]]; then echo 'archive available'; fi
    cp package/dist/build-info.json "$HOME/.local/lib/node_modules/openclaw/dist/"
    ${disk ? "echo 'Could not check whether the Gateway was running; leaving it unchanged'" : ":"}
    echo 'Doctor: maintenance begin'
    ${disk ? ":" : "echo 'WARNING: The running Gateway restarted itself for the replaced installation during this stop; its service was inspected again and the restarted process is drained and stopped instead.'"}
    echo 'Stopped the managed Gateway for Doctor repair.'
    echo 'Doctor: maintenance finish'
    echo 'Restarted systemd service: openclaw-gateway.service'
    ${scenario.endsWith("duplicate-restore") ? "echo 'Restarted systemd service: openclaw-gateway.service'" : ":"}
    ${scenario === "missing-doctor" || scenario === "disk-no-verify" ? ":" : "echo 'Gateway restarted and verified after Doctor maintenance.'"}
    ${disk ? ":" : "echo 'Warning: Replaced stale Gateway PID 41 through its service manager; verified 2026.11.34 build candidate after Doctor maintenance.'"}
    echo 'Doctor: maintenance release'
    ${scenario.endsWith("fallback") ? "echo 'Gateway daemon detected; restarting'" : ":"}`,
  );
  const reasonPrefix =
    "gateway.installation_replaced: Installation replaced: running 2026.11.33 build published; on-disk ";
  const chunks = `${reasonPrefix}runtime chunks unavailable.`;
  const handoff = `${chunks}; restart (SIGUSR2: ${chunks})`;
  const reasons: Record<string, string | null> = {
    replacement: `${reasonPrefix}2026.11.34 build candidate.`,
    "chunks-only": "runtime chunks unavailable.",
    "wrong-trigger": `${chunks}; restart (SIGUSR2: other)`,
    "extra-suffix": `${handoff}; other`,
    "wrong-record-build": handoff.replaceAll("build published;", "build other;"),
    unexplained: "unrelated-private-shutdown-text",
    "missing-reason": null,
    "chunks-unavailable": chunks,
    "wrong-disk-build": `${reasonPrefix}2026.11.34 build other-private-build.`,
  };
  const context = `gateway.installation_replaced: Installation replaced: running 2026.11.33 build ${published}; on-disk 2026.11.34 build ${candidate}.`;
  if (disk) {
    expect(context).toHaveLength(211);
    reasons[scenario] = `${context}; restart (SIGUSR2: ${context.slice(0, 200)})`;
    reasons["disk-prefix"] = context;
    reasons["disk-wrong-tail"] = `${context}; restart (SIGUSR2: other)`;
    reasons["disk-untruncated"] = `${context}; restart (SIGUSR2: ${context})`;
  }
  const reason = Object.hasOwn(reasons, scenario) ? reasons[scenario] : handoff;
  const boots = [
    ...(scenario === "missing-old"
      ? []
      : [
          [
            scenario === "wrong-original-pid" ? 99 : 41,
            1,
            scenario === "overlap" ? 4 : 2,
            scenario === "not-planned" ? "clean_stop" : "planned_restart",
            reason,
          ],
        ]),
    ...(scenario === "missing-middle"
      ? []
      : [
          [
            42,
            3,
            scenario === "unfinished-middle" ? null : 4,
            scenario === "forced-middle" ? "forced_stop" : "clean_stop",
            scenario === "other-stop" || scenario === "disk-sigint"
              ? "stop (SIGINT)"
              : "stop (SIGTERM)",
          ],
        ]),
    ...(scenario === "extra-boot" ? [[44, 4, 5, "clean_stop", "stop (SIGTERM)"]] : []),
    [43, 5, scenario === "closed-current" ? 6 : null, null, null],
  ];
  const endpoint = (phase: "old" | "new") => {
    const pid = phase === "old" ? 41 : 43;
    const rpcVersion =
      phase === "old" || scenario === "wrong-rpc-version" ? "2026.11.33" : "2026.11.34";
    const buildId =
      phase === "old"
        ? scenario === "wrong-predecessor"
          ? "other"
          : scenario === "unknown-predecessor"
            ? "unknown"
            : published
        : scenario === "wrong-candidate"
          ? "other"
          : candidate;
    return JSON.stringify({
      service: {
        loaded: true,
        runtime: { state: "active", status: "running", pid, systemd: { scope: "user", unit } },
        layout: {
          packageRootReal:
            scenario === "wrong-install" ? "/other" : f.file(".local/lib/node_modules/openclaw"),
        },
      },
      gateway: { port: 28789, portSource: "service args" },
      port:
        scenario === `missing-${phase}-endpoint`
          ? undefined
          : {
              port: 28789,
              status: "busy",
              listeners: [{ pid: scenario.startsWith(`wrong-${phase}-owner`) ? 99 : pid }],
            },
      rpc: { ok: true, server: { version: rpcVersion, buildId } },
    });
  };
  const result = f.run(
    `
    mkdir -p .local/bin .local/lib/node_modules/openclaw/dist
    echo '{"version":"2026.11.33","buildId":"${published}"}' > .local/lib/node_modules/openclaw/dist/build-info.json
    tar -czf candidate.tgz package
    cat > .local/bin/openclaw <<'SH'
#!/bin/bash
case "$*" in
  'gateway status '*)
    if [[ -f installed ]]; then
      ${scenario === "changed-final-pid" ? "touch switched" : ":"}
      echo '${endpoint("new")}'
    else
      echo '${endpoint("old")}'
    fi ;;
  'gateway install '*)
    mkdir -p .openclaw/state
    node -e 'const db = new (require("node:sqlite").DatabaseSync)(".openclaw/state/openclaw.sqlite");
      db.exec("CREATE TABLE gateway_boot_lifecycle(pid,started_at_ms,completed_at_ms,outcome,reason)");
      const row = db.prepare("INSERT INTO gateway_boot_lifecycle VALUES (?,?,?,?,?)");
      for (const boot of ${JSON.stringify(boots)}) row.run(...boot);' ;;
  --version) echo 'OpenClaw 2026.11.34' ;;
esac
SH
    chmod +x .local/bin/openclaw
    bash native.sh candidate.tgz install.sh published-running`,
    { HOME: f.file(".") },
  );
  expect(result.status, result.stderr + result.stdout).toBe(
    scenario === "one" || scenario === "supervisor-handoff" ? 0 : 1,
  );
  expect(result.stderr.includes("supervisor-handoff=true")).toBe(scenario === "supervisor-handoff");
  expect(result.stderr).not.toContain(before.slice(0, 8));
  if (scenario.endsWith("fallback")) {
    expect(result.stdout).toContain("archive available");
    expect(result.stderr.trim().split("\n")).toEqual([
      "Unexpected installer fallback after published Gateway upgrade.",
      `Published-running: fallback old-owned=true new-owned=${scenario !== "wrong-new-owner-fallback"}`,
      scenario === "oversize-fallback"
        ? "Published-running: fallback journal unavailable"
        : `Published-running: fallback starts=${scenario === "one-fallback" ? 1 : 2} linked=true stop-events=${disk ? 2 : 0} stop-job=${scenario === "disk-fallback"}`,
    ]);
  } else if (disk) {
    expect(result.stderr).toContain(
      `disk-trigger=${!["disk-prefix", "disk-wrong-tail", "disk-untruncated"].includes(scenario)}`,
    );
    expect(result.stderr).toContain(
      `manager-stop=${!["disk-no-stop", "disk-foreign-stop", "disk-late-stop", "disk-wrong-job", "disk-failed-stop"].includes(scenario)}`,
    );
    expect(result.stderr).toContain(
      `doctor-repair=${!["disk-no-verify", "disk-duplicate-restore"].includes(scenario)}`,
    );
    expect(result.stderr).toContain(`middle-sigterm=${scenario !== "disk-sigint"}`);
    expect(result.stderr).toContain("Expected one published-running systemd start, observed 2");
    expect(result.stderr).not.toContain(published);
    expect(result.stderr).not.toContain(candidate);
  }
  const linkage = result.stderr
    .split("\n")
    .find((line) => line.startsWith("Published-running: rejected "));
  if (scenario === "missing-middle" || scenario === "missing-old") {
    expect(linkage).toBe(
      `Published-running: rejected manager=true invocations=true first-process=true final-process=true boot-roles=${scenario === "missing-middle" ? "old,current" : "middle,current"} stop-pair=false`,
    );
  } else if (scenario === "conflicting-link") {
    expect(linkage).toContain(
      "first-process=false final-process=true boot-roles=old,other,current",
    );
  } else if (scenario === "duplicate-invocation" || scenario === "missing-invocation") {
    expect(linkage).toContain("invocations=false first-process=false");
  } else if (scenario === "foreign-manager") {
    expect(linkage).toContain("manager=false");
  } else if (scenario === "disk-exact" || scenario === "disk-wrong-job") {
    expect(linkage).toContain(`stop-pair=${scenario === "disk-exact"}`);
  } else if (
    scenario === "one" ||
    scenario === "supervisor-handoff" ||
    scenario.endsWith("fallback")
  ) {
    expect(linkage).toBeUndefined();
  }
  const failures: Record<string, string> = {
    unexplained: "reason:unexpected",
    "missing-reason": "reason:missing",
    "chunks-unavailable": "disk:chunks-unavailable",
    "extra-boot": "rows:extra",
    "wrong-disk-build": "disk:mismatch",
    "missing-middle": "rows:missing",
    "missing-old": "rows:missing",
    "unfinished-middle": "middle-end:missing",
    "forced-middle": "middle-outcome:forced_stop",
    overlap: "old-to-middle:overlap",
    "wrong-original-pid": "old-pid:mismatch",
    "closed-current": "current-end:present",
  };
  if (Object.hasOwn(failures, scenario)) {
    expect(result.stderr.match(/lifecycle-failures=([^ ]+)/)?.[1]?.split(",")).toContain(
      failures[scenario],
    );
    expect(result.stderr).not.toContain("private-");
    expect(result.stderr).toContain("replacement-correlated=false");
  } else if (
    ["missing-invocation", "duplicate-invocation", "wrong-pid", "missing-doctor"].includes(scenario)
  ) {
    expect(result.stderr).toContain("lifecycle-failures=disk:chunks-unavailable");
    expect(result.stderr).toContain("replacement-correlated=false");
  }
  expect(result.stderr.includes("replacement-correlated=true"), result.stderr).toBe(
    scenario === "replacement",
  );
});

it.each([
  ["2026.11.34", "extended-stable/2026.11.33", "openclaw@2026.11.33", "published-running"],
  ["2026.11.34", "extended-stable/2026.11.33", "openclaw@2026.10.34", ""],
  ["2026.11.34", "", "openclaw@2026.11.33", ""],
  ["2026.11.35", "extended-stable/2026.11.33", "openclaw@2026.11.33", ""],
  ["2026.12.12", "", "", ""],
  ["2026.12.16", "main", "openclaw@2026.12.15", "resident"],
  ["2026.12.18-beta.2", "", "", "resident"],
])("routes native installer %s on %j from %j to %j", (version, target, baseline, expected) => {
  const caller = readWorkflow(".github/workflows/openclaw-cross-os-release-checks-reusable.yml")
    .jobs.linux_shell_installer;
  const context = {
    ...baseContext,
    targetContextRef: target,
    additionalNeeds: { prepare: { outputs: { baseline_spec: baseline } } },
  };
  const inputs = {
    target_context_ref: evaluateWorkflowExpression(caller.with.target_context_ref, context),
    shell_installer_baseline: evaluateWorkflowExpression(
      caller.with.shell_installer_baseline,
      context,
    ),
  };
  const f = fixture("native-installer");
  for (const name of ["standalone-installers.mjs", "release-version.mjs"]) {
    f.file(`scripts/lib/${name}`, readFileSync(`scripts/lib/${name}`, "utf8"));
  }
  f.file("installer-source/scripts/install.sh", "exit 1");
  f.file("package/package.json", JSON.stringify({ name: "openclaw", version }));
  f.executable("sudo", ["#!/bin/bash", 'printf "%s" "${!#}" > scenario']);
  const step = requiredWorkflowStep(
    updateWorkflow.jobs["shell-installer"].steps,
    "Exercise native shell installer",
  );
  const result = f.run(
    `mkdir shell-installer-package
    tar -czf shell-installer-package/test.tgz package
    CANDIDATE_SHA256=$(sha256sum shell-installer-package/test.tgz | cut -d' ' -f1)
    ${step.run}`,
    {
      RUNNER_TEMP: f.file("."),
      CANDIDATE_FILE_NAME: "test.tgz",
      REGISTRY_IDENTITY_JSON: "",
      INSTALLER_SCENARIO: "resident",
      TARGET_CONTEXT_REF: String(
        evaluateWorkflowExpression(step.env.TARGET_CONTEXT_REF, { ...baseContext, inputs }),
      ),
      BASELINE_SPEC: String(
        evaluateWorkflowExpression(step.env.BASELINE_SPEC, { ...baseContext, inputs }),
      ),
    },
  );
  if (expected) {
    expect(result.status, result.stderr).toBe(0);
    expect(f.read("scenario")).toBe(expected);
  } else {
    expect(result.status).not.toBe(0);
    expect(existsSync(f.file("scenario"))).toBe(false);
  }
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
      'const fs = process.getBuiltinModule("node:fs");',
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
async function observe(label, mutation, expectedPresence = true, expectedLogicalMinReader) {
  db.exec(mutation);
  try {
    const { minReader, logicalMinReader, hasLogicalMinReader } = await inspect("rows.sqlite", process.cwd(), "rows.sqlite", undefined, expectedPresence, expectedLogicalMinReader);
    observations.push([label, minReader, logicalMinReader, hasLogicalMinReader]);
  } catch (error) {
    observations.push([label, error.message]);
  }
}
await observe("prior", "SELECT 1", false);
await observe("stale migrated floor", \`ALTER TABLE schema_meta ADD COLUMN min_reader;
  UPDATE openclaw_schema_meta SET version=43,min_reader=NULL;
  UPDATE schema_meta SET schema_version=43,min_reader=40;\`);
await observe("raised", "UPDATE schema_meta SET min_reader=NULL");
await observe("cleared populated floor", "SELECT 1", true, 43);
await observe("advanced populated floor", "UPDATE schema_meta SET min_reader=43", true, 43);
await observe("missing migrated column", "ALTER TABLE schema_meta DROP COLUMN min_reader");
db.exec("ALTER TABLE schema_meta ADD COLUMN min_reader");
await observe("changed rollback floor", \`UPDATE openclaw_schema_meta SET version=42,min_reader=40;
  UPDATE schema_meta SET schema_version=42,min_reader=41;\`);
await observe("restored", "UPDATE schema_meta SET min_reader=40");
await observe("restored NULL", "UPDATE schema_meta SET min_reader=NULL");
await observe("lost rollback column", "ALTER TABLE schema_meta DROP COLUMN min_reader");
db.close();
console.log(JSON.stringify(observations));`,
  );
  const result = f.run("node inspect.mjs", {
    OBSERVER: path.resolve("scripts/e2e/lib/upgrade-survivor/postgres-cutover/observe.mjs"),
  });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([
    ["prior", 40, null, false],
    ["stale migrated floor", expect.stringContaining("reader floor mismatch")],
    ["raised", 43, null, true],
    ["cleared populated floor", expect.stringContaining("raw logical reader floor")],
    ["advanced populated floor", 43, 43, true],
    ["missing migrated column", expect.stringContaining("logical reader-floor column")],
    ["changed rollback floor", expect.stringContaining("reader floor mismatch")],
    ["restored", 40, 40, true],
    ["restored NULL", 40, null, true],
    ["lost rollback column", expect.stringContaining("logical reader-floor column")],
  ]);
});

const receiptCanary = "synthetic/private-receipt-detail";
const receiptLivePath = "/home/appuser/.openclaw/state/openclaw.sqlite";

function cutoverDriverReceipts(mode: "reuse" | "recapture", hasLogicalMinReader = true) {
  const uuid = (n: number) =>
    `00000000-0000-4000-8000-${String(n + (mode === "reuse" ? 0 : 100)).padStart(12, "0")}`;
  const runId = uuid(1);
  const source = {
    store_id: uuid(2),
    engine: "postgres",
    schema: "cutover_1234abcd_state_0000000000004000",
    private: receiptCanary,
  };
  const clone = (n: number) => ({ ...source, schema: "restore_" + uuid(n).replaceAll("-", "") });
  const prepared = clone(3);
  const restoredAnchor = mode === "reuse" ? prepared : clone(4);
  const preparedMarker = "cutover-seed-" + uuid(5);
  const postCaptureAck = {
    method: mode === "reuse" ? "agents.files.set" : "voicewake.set",
    value: "cutover-ack-" + uuid(6),
    pid: 10,
    buildId: "fixture-build",
    private: receiptCanary,
  };
  const originalMarker = mode === "reuse" ? preparedMarker : postCaptureAck.value;
  const postRestoreMarker = "cutover-restored-" + uuid(7);
  const launcherSha = "c".repeat(64);
  const image = (anchor: typeof source, version: number, marker: string, isPrepared: boolean) => ({
    anchor,
    version,
    minReader: version === 42 ? 40 : 43,
    logicalMinReader:
      hasLogicalMinReader && mode === "recapture" ? (version === 42 ? 40 : 43) : null,
    hasLogicalMinReader,
    vals: {
      "voicewake.triggers": [marker],
      "state.schema.contentVersion": version,
      ...(version === 43 ? { "proof.cutover.migrated": true } : {}),
    },
    run: { run_id: runId, prepared: isPrepared },
    ownedNamespaces: [source.schema, clone(8).schema, anchor.schema]
      .filter((n, i, a) => a.indexOf(n) === i)
      .toSorted(),
  });
  const captured = {
    runId,
    receipt: {
      source_path: receiptLivePath,
      run_id: runId,
      refresh_metadata: 1,
      anchor_name: createHash("sha256").update(receiptLivePath).digest("hex") + ".sqlite",
      anchor_sha256: "d".repeat(64),
      source_generation: "e".repeat(64),
      image_generation: "f".repeat(64),
      database_identity: "b".repeat(64),
      private: receiptCanary,
    },
    image: image(prepared, 42, preparedMarker, false),
  };
  const migration = {
    trial: { runId },
    attempt: 1,
    build: { buildId: "fixture-build-schema-43" },
    pid: 11,
    launcherSha,
    imageSha: (mode === "reuse" ? "d" : "a").repeat(64),
    image: receiptLivePath + ".pre-fixture-build-schema-43",
    active: image(source, 43, originalMarker, true),
    pre: image(restoredAnchor, 42, originalMarker, true),
  };
  const product = {
    mode,
    runId,
    attempts: 1,
    decision: mode === "reuse" ? "reused" : "copied",
    source,
    prepared,
    restoredAnchor,
    postCaptureAck,
    restoredPid: 14,
    preparedMarker,
    originalMarker,
    postRestoreMarker,
    ownedNamespaces: migration.pre.ownedNamespaces,
    ledger: {
      phase: "finished",
      status: "rolled-back",
      verification: {
        runningBuildId: "fixture-build",
        runningVersion: "2026.12.14-beta.2",
        rollbackOutcome: { status: "succeeded" },
        coreReady: true,
      },
    },
  };
  return {
    "during-capture-rpc": {
      method: "voicewake.get",
      runId,
      seed: preparedMarker,
      private: receiptCanary,
    },
    "state-before": image(source, 42, preparedMarker, false),
    "state-restored": {
      ...image(restoredAnchor, 42, postRestoreMarker, true),
      run: {
        run_id: runId,
        prepared: true,
        phase: "finished",
        status: "rolled-back",
        running_build_id: "fixture-build",
      },
    },
    "pre-activation": {
      runId,
      mode,
      postCaptureAck,
      sourceMarker: originalMarker,
      preparedMarker,
      launcherSha,
    },
    captured,
    "product-evidence": product,
    "migration-11": migration,
    "stop-service-exit": { exitCode: 0, processTreeState: "terminated" },
  };
}

function nestedReceiptFixture(hasLogicalMinReader = true, reportedPresence = hasLogicalMinReader) {
  const { f } = runFakeCutover("", "", { hasLogicalMinReader });
  const library = "scripts/lib/docker-e2e-image.sh";
  f.file(
    library,
    f.read(library) +
      `
docker_e2e_docker_cmd() {
  case "$1 \${2:-}" in
    "image inspect") printf 'sha256:%064d\\n' 1;;
    "network create") printf '%064d\\n' 2;;
    "create "*) printf '%064d\\n' 3;;
    "inspect "*) echo '[{"HostConfig":{"PortBindings":{},"Tmpfs":{"/var/lib/postgresql/data":""}},"Mounts":[]}]';;
  esac
}
docker_e2e_run_with_harness() {
  cp -P "$PWD/$CUTOVER_MODE"/* "$raw/"
  printf '%064d\\n' 4 > "$DOCKER_E2E_CONTAINER_CIDFILE"
}
`,
  );
  for (const mode of ["reuse", "recapture"] as const) {
    for (const [name, value] of Object.entries(cutoverDriverReceipts(mode, reportedPresence))) {
      f.file(`${mode}/${name}.json`, JSON.stringify(value));
    }
  }
  return {
    f,
    run: () =>
      f.run(
        'bash scripts/e2e/published-driver-postgres-cutover.sh "$PWD/src" "$PWD/candidate.tgz" "$HASH" "$CUTOVER_HARNESS_SHA" "$PWD/proof"',
        {
          HASH: createHash("sha256")
            .update(readFileSync(f.file("candidate.tgz")))
            .digest("hex"),
          CUTOVER_HARNESS_SHA: "a".repeat(40),
          CUTOVER_ARTIFACT_ID: "42",
          CUTOVER_ARTIFACT_RUN_ID: "73",
          CUTOVER_REPOSITORY: "openclaw/openclaw",
          BAD_OUTPUT: "",
        },
      ),
  };
}

it.each([true, false])(
  "exports only typed cutover receipts for sealed reader-column presence %s",
  (present) => {
    const { f, run } = nestedReceiptFixture(present);
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    for (const mode of ["reuse", "recapture"] as const) {
      const dir = "proof/public/" + mode + "/";
      const sample = cutoverDriverReceipts(mode, present);
      expect(readdirSync(f.file(dir)).toSorted()).toEqual([
        "captured.json",
        "cleanup.json",
        "migrations.json",
        "product.json",
      ]);
      const product = JSON.parse(f.read(dir + "product.json"));
      expect(product.runId).toBe(sample.captured.runId);
      expect(product.duringCaptureRpc).toEqual({
        method: "voicewake.get",
        runId: sample.captured.runId,
        seed: sample["product-evidence"].preparedMarker,
      });
      expect(product.postCaptureAck.method).toBe(sample["product-evidence"].postCaptureAck.method);
      expect(JSON.parse(f.read(dir + "captured.json"))).toMatchObject({
        runId: product.runId,
        image: {
          hasLogicalMinReader: present,
          logicalMinReader: sample.captured.image.logicalMinReader,
        },
      });
      expect(JSON.parse(f.read(dir + "migrations.json"))).toMatchObject([
        {
          runId: product.runId,
          preimage: product.restoredAnchor,
          hasLogicalMinReader: present,
          preHasLogicalMinReader: present,
          logicalMinReader: sample["migration-11"].active.logicalMinReader,
        },
      ]);
      for (const receipt of readdirSync(f.file(dir))) {
        expect(f.read(dir + receipt)).not.toContain(receiptCanary);
      }
      expect(f.read("proof/private/" + mode + "/captured.json")).toContain(receiptCanary);
    }
    expect(result.stdout + result.stderr).not.toContain(receiptCanary);
  },
);

it.each([
  ["during-capture-rpc", '.method = "voicewake.set"'],
  ["during-capture-rpc", '.runId = "12345678-1234-4234-8234-123456789abc"'],
  ["during-capture-rpc", '.seed = "cutover-seed-12345678-1234-4234-8234-123456789abc"'],
  ["during-capture-rpc", ".private = ($canary * 8192)"],
  ["product-evidence", ".source.engine = $canary"],
  ["product-evidence", ".postCaptureAck.value = $canary"],
  [
    "product-evidence",
    '.postRestoreMarker = "cutover-restored-12345678-1234-4234-8234-123456789abc"',
  ],
  ["product-evidence", ".attempts = 2"],
  ["product-evidence", ".ownedNamespaces += [$canary]"],
  ["product-evidence", ".ownedNamespaces = [range(100) | tostring]"],
  ["product-evidence", '.ledger.verification.runningVersion = "2026.1.1"'],
  ["captured", '.image.anchor.store_id = "12345678-1234-4234-8234-123456789abc"'],
  ["product-evidence", '.ledger.status = "failed"'],
  ["captured", '.receipt.run_id = "12345678-1234-4234-8234-123456789abc"'],
  ["migration-11", ".pre.anchor.schema = $canary"],
  ["migration-11", '.build.buildId = "other-valid-build"'],
  ["migration-11", ".pre.minReader = true"],
  ["migration-11", ".active.hasLogicalMinReader = false"],
  ["migration-11", ".pre.hasLogicalMinReader = false"],
  ["migration-11", ".pre.logicalMinReader = 40"],
  ["state-restored", ".hasLogicalMinReader = false"],
  ["captured", ".image.hasLogicalMinReader = 1"],
  ["migration-11", ".attempt = 2"],
  ["migration-11", ".private = ($canary * 8192)"],
  ["stop-service-exit", ".exitCode = false"],
])("withholds all cutover receipts for invalid %s %s", (name, mutation) => {
  const { f, run } = nestedReceiptFixture();
  const changed = f.run(
    'jq --arg canary "$CANARY" "$MUTATION" "$FILE" > changed && mv changed "$FILE"',
    {
      FILE: f.file("reuse/" + name + ".json"),
      MUTATION: mutation,
      CANARY: receiptCanary,
    },
  );
  expect(changed.status, changed.stderr).toBe(0);
  const result = run();
  expect(result.status).not.toBe(0);
  expect(result.stdout + result.stderr).not.toContain(receiptCanary);
  expect(readdirSync(f.file("proof/public/reuse"))).toEqual([]);
  expect(JSON.parse(f.read("proof/public/failure.json")).stage).toBe("verify-receipts");
  expect(JSON.parse(f.read("proof/public/cleanup.json")).resourcesAbsent).toBe(true);
});

it("withholds public evidence when the during-capture RPC witness is missing", () => {
  const { f, run } = nestedReceiptFixture();
  expect(f.run("rm reuse/during-capture-rpc.json", {}).status).toBe(0);
  expect(run().status).not.toBe(0);
  expect(readdirSync(f.file("proof/public/reuse"))).toEqual([]);
  expect(JSON.parse(f.read("proof/public/failure.json")).stage).toBe("verify-receipts");
});

it.each(["reuse", "recapture"] as const)("rejects an extra recovery namespace after %s", (mode) => {
  const { f, run } = nestedReceiptFixture();
  const extra = "restore_12345678123442348234123456789abc";
  for (const name of ["state-restored", "product-evidence"]) {
    const file = `${mode}/${name}.json`;
    const receipt = JSON.parse(f.read(file));
    receipt.ownedNamespaces.push(extra);
    f.file(file, JSON.stringify(receipt));
  }
  const result = run();
  expect(result.status, result.stderr).not.toBe(0);
  expect(JSON.parse(f.read("proof/public/failure.json")).stage).toBe("verify-receipts");
  expect(readdirSync(f.file("proof/public/" + mode))).toEqual([]);
});

it("withholds a migrated receipt that cleared a populated logical floor", () => {
  const { f, run } = nestedReceiptFixture();
  const file = "recapture/migration-11.json";
  const witness = JSON.parse(f.read(file));
  witness.active.logicalMinReader = null;
  f.file(file, JSON.stringify(witness));
  const result = run();
  expect(result.status).not.toBe(0);
  expect(JSON.parse(f.read("proof/public/failure.json")).stage).toBe("verify-receipts");
  expect(readdirSync(f.file("proof/public/recapture"))).toEqual([]);
});

it("withholds consistently absent receipt columns when the sealed schema defines min_reader", () => {
  const { f, run } = nestedReceiptFixture(true, false);
  expect(run().status).not.toBe(0);
  expect(readdirSync(f.file("proof/public/reuse"))).toEqual([]);
});

it("rejects a cutover receipt symlink even when the target is a valid receipt", () => {
  const { f, run } = nestedReceiptFixture();
  expect(f.run("cd reuse && mv captured.json copy && ln -s copy captured.json", {}).status).toBe(0);
  expect(run().status).not.toBe(0);
  expect(readdirSync(f.file("proof/public/reuse"))).toEqual([]);
});

const witnessRun = "00000000-0000-4000-8000-000000000001";
const witnessCapture = {
  method: "voicewake.get",
  runId: witnessRun,
  seed: "cutover-seed-" + witnessRun,
};

const okView = {
  binding: "matched",
  hook1: "matched",
  fault1: { source: "observe", line: 11, column: 4 },
  hook2: "missing",
  fault2: "missing",
};

function viewFixture() {
  const f = fixture("uid-views");
  f.file("raw/during-capture-rpc.json", JSON.stringify(witnessCapture));
  f.file("raw/witness-hook-1.json", JSON.stringify({ runId: witnessRun, pid: 17 }));
  f.file("raw/witness-fault-1.json", JSON.stringify({ pid: 17, ...okView.fault1 }));
  return f;
}

function failedViews(input: string, variant: string) {
  const { f, result } = runFakeCutover("assertions\n", "views-" + variant, {
    witnessDirectory: input,
  });
  expect(result.status).toBe(37);
  expect(JSON.parse(f.read("evidence/public/cleanup.json"))).toEqual({
    exitCode: 37,
    resourcesAbsent: true,
  });
  const receipt = f.read("evidence/public/witness-views.json");
  expect(receipt).not.toMatch(
    /private-fixture-canary|secret-canary|postgresql:|cutover-seed|00000000-0000|"pid"/u,
  );
  return JSON.parse(receipt);
}

it("collects UID witness views at driver failure, before host cleanup", () => {
  const f = viewFixture();
  const views = failedViews(f.file("raw"), "disagree");
  expect(views).toEqual({
    mode: "reuse",
    app: okView,
    host: { ...okView, hook1: "missing", fault1: "unbound" },
  });
});

it.each([
  ["missing", "missing"],
  ["malformed", "rejected"],
  ["oversized", "rejected"],
  ["symlink", "rejected"],
  ["extra-field", "rejected"],
  ["other-run", "unbound"],
] as const)("classifies UID witness views without exporting hook content: %s", (bad, status) => {
  const f = viewFixture();
  const file = f.file("raw/witness-hook-1.json");
  rmSync(file);
  switch (bad) {
    case "missing":
      break;
    case "malformed":
      f.file("raw/witness-hook-1.json", "private-fixture-canary");
      break;
    case "oversized":
      f.file("raw/witness-hook-1.json", " ".repeat(600));
      break;
    case "symlink":
      symlinkSync(f.file("canary", "private-fixture-canary"), file);
      break;
    case "extra-field":
      f.file(
        "raw/witness-hook-1.json",
        JSON.stringify({ runId: witnessRun, pid: 17, private: "private-fixture-canary" }),
      );
      break;
    case "other-run":
      f.file(
        "raw/witness-hook-1.json",
        JSON.stringify({ runId: "00000000-0000-4000-8000-000000000002", pid: 17 }),
      );
      break;
  }
  const view = { ...okView, hook1: status, fault1: "unbound" };
  expect(failedViews(f.file("raw"), "same")).toEqual({ mode: "reuse", host: view, app: view });
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "distinguishes unreadable UID witness views from absent evidence",
  () => {
    const f = viewFixture();
    const view = { ...okView, hook1: "unreadable", fault1: "unbound" };
    expect(failedViews(f.file("raw"), "unreadable")).toEqual({
      mode: "reuse",
      host: view,
      app: view,
    });
  },
);

it("rejects a UID witness fault location from an unlisted source", () => {
  const f = viewFixture();
  f.file(
    "raw/witness-fault-1.json",
    JSON.stringify({ pid: 17, source: "private-fixture-canary", line: 11, column: 4 }),
  );
  const view = { ...okView, fault1: "rejected" };
  expect(failedViews(f.file("raw"), "same")).toEqual({ mode: "reuse", host: view, app: view });
});

it.each(["corrupt", "oversized", "symlink", "extra", "unavailable", "write-refused"] as const)(
  "withholds invalid app UID witness views without masking the driver exit: %s",
  (fault) => {
    const f = viewFixture();
    expect(failedViews(f.file("raw"), fault)).toEqual({
      mode: "reuse",
      host: okView,
      app: fault === "unavailable" ? "missing" : "rejected",
    });
  },
);

it("does not bind UID witness observations to a missing capture run", () => {
  const f = viewFixture();
  rmSync(f.file("raw/during-capture-rpc.json"));
  const unbound = { ...okView, binding: "missing", hook1: "unbound", fault1: "unbound" };
  expect(failedViews(f.file("raw"), "same")).toEqual({
    mode: "reuse",
    host: unbound,
    app: unbound,
  });
});

it("preserves the original exit and cleanup if the host UID witness projection fails", () => {
  const input = viewFixture().file("raw");
  const { f, result } = runFakeCutover("assertions\n", "views-host-failure", {
    witnessDirectory: input,
  });
  expect(result.status).toBe(37);
  expect(JSON.parse(f.read("evidence/public/failure.json")).exitCode).toBe(37);
  expect(JSON.parse(f.read("evidence/public/cleanup.json"))).toEqual({
    exitCode: 37,
    resourcesAbsent: true,
  });
  expect(existsSync(f.file("evidence/public/witness-views.json"))).toBe(false);
});

function witnessProjection(dir: string) {
  const { f, result } = runFakeCutover("assertions\n", "", { witnessDirectory: dir });
  expect(result.status).toBe(37);
  const text = f.read("evidence/public/failure.json");
  expect(text).not.toContain("private-fixture-canary");
  return JSON.parse(text).observations.witnessAttempts;
}

it.each([
  "corrupt",
  "oversize",
  "link",
  "extra-field",
  "wrong-run",
  "wrong-pid",
  "wrong-source",
  "wrong-type",
] as const)("projects only validated per-attempt migration witness records: %s", (fault) => {
  const f = fixture("witness-fields");
  const hook = { runId: witnessRun, pid: 17 };
  const location = { pid: 17, source: "observe", line: 120, column: 5 };
  f.file("raw/during-capture-rpc.json", JSON.stringify(witnessCapture));
  f.file("raw/witness-hook-1.json", JSON.stringify({ ...hook, pid: 11 }));
  const dir = f.file("raw");
  const h = (value: unknown) => f.file("raw/witness-hook-2.json", JSON.stringify(value));
  const o = (value: unknown) => f.file("raw/witness-fault-2.json", JSON.stringify(value));
  h(hook);
  o(location);
  switch (fault) {
    case "corrupt":
      f.file("raw/witness-hook-2.json", "private-fixture-canary");
      break;
    case "oversize":
      f.file("raw/witness-hook-2.json", JSON.stringify(hook) + " ".repeat(1024));
      break;
    case "link": {
      const file = f.file("raw/witness-hook-2.json");
      rmSync(file);
      symlinkSync(f.file("elsewhere", JSON.stringify(hook)), file);
      break;
    }
    case "extra-field":
      h({ ...hook, private: "private-fixture-canary" });
      break;
    case "wrong-run":
      h({ ...hook, runId: "00000000-0000-4000-8000-000000000002" });
      break;
    case "wrong-pid":
      o({ ...location, pid: 11 });
      break;
    case "wrong-source":
      o({ ...location, source: "private-fixture-canary/observe.mjs" });
      break;
    case "wrong-type":
      o({ ...location, line: true });
      break;
  }
  const expected = [{ attempt: 1, hookEntered: true }];
  if (fault === "wrong-pid" || fault === "wrong-source" || fault === "wrong-type") {
    expected.push({ attempt: 2, hookEntered: true });
  }
  expect(witnessProjection(dir)).toEqual(expected);
});

function projectCutoverFixture(label: string) {
  const f = fixture(label);
  const kit = path.resolve("scripts/e2e/lib/upgrade-survivor/postgres-cutover");
  const files = [
    "package.json",
    "CHANGELOG.md",
    "src/state/openclaw-schema-versions.ts",
    "scripts/generate-postgres-schema.mts",
    "scripts/lib/sqlite-schema-inputs.mts",
    "src/infra/database-engine/state-port-descriptor.ts",
    "src/state/openclaw-state-db-engine.ts",
    "src/gateway/server-start.ts",
  ];
  for (const file of files) {
    f.file("tree/" + file, readFileSync(file, "utf8"));
  }
  f.file(
    "project.mjs",
    [
      'import fs from "node:fs"; import {projectSource} from "./projected/release-fixture.mjs"; import {writtenSchemas} from "./projected/written-schemas.mjs";',
      'const pkg=JSON.parse(fs.readFileSync("tree/package.json"));',
      'projectSource("tree",pkg,{...pkg, schema:writtenSchemas(pkg.openclaw.schemaVersions).state,agentSchema:pkg.openclaw.schemaVersions.agent});',
    ].join("\n"),
  );
  expect(
    f.run('python3 -B "$KIT/render.py" "$REPO" projected && node project.mjs', {
      KIT: kit,
      REPO: path.resolve("."),
    }).status,
  ).toBe(0);
  return { f, kit };
}

it("retains the serving PostgreSQL layout when generating the cutover successor", () => {
  const { f } = projectCutoverFixture("successor-layout");
  for (const name of ["extensions", "packages", "node_modules"]) {
    symlinkSync(path.resolve(name), f.file("tree/" + name), "dir");
  }
  for (const directory of [
    "src/state",
    "src/infra/database-engine",
    "src/infra",
    "src",
    "scripts/lib",
  ]) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const name = path.join(directory, entry.name);
      const target = f.file("tree/" + name);
      if (!existsSync(target)) {
        symlinkSync(path.resolve(name), target, entry.isDirectory() ? "dir" : "file");
      }
    }
  }
  const tsEnv = {
    TSX: path.resolve("scripts/tsx.mjs"),
    TSX_TSCONFIG_PATH: path.resolve("tsconfig.json"),
  };
  f.file(
    "tree/check-chain.mts",
    `import { stateEngineSchema as state } from "./src/state/openclaw-state-db-engine.ts";
const layout = (schema) => schema.postgres === state.postgres ? "current" :
  schema.postgres === state.postgresWithdrawal?.fromSchema.postgres ? "withdrawn" : "unknown";
console.log(JSON.stringify(state.postgresMigrations.filter(step => step.version > 42)
  .map(step => [step.version, layout(step.fromSchema), layout(step.schema)])));`,
  );
  const chain = f.run('node --import "$TSX" tree/check-chain.mts', tsEnv);
  expect(chain.status, chain.stderr).toBe(0);
  expect(JSON.parse(chain.stdout)).toEqual([
    [43, "current", "withdrawn"],
    [44, "withdrawn", "current"],
  ]);
  const result = f.run(
    'node --import "$TSX" tree/scripts/generate-postgres-schema.mts --out generated',
    tsEnv,
  );
  expect(result.status, result.stderr).toBe(0);
  const previous = JSON.parse(readFileSync("package.json", "utf8")).openclaw.schemaVersions;
  const next = JSON.parse(f.read("tree/package.json")).openclaw.schemaVersions;
  expect(next).toEqual({ ...previous, state: previous.state + 1 });
  expect(f.read("generated/sqlite-state-catalogs.ts")).toContain(
    `// state, state-before-v${next.state}\n`,
  );
  expect(f.read("tree/src/state/openclaw-state-db-engine.ts")).toContain(
    `statePostgresVersionSql(${next.state}) +`,
  );
  expect(f.read("tree/src/state/openclaw-state-db-engine.ts")).toContain(
    "'proof.cutover.migrated', 'true'",
  );
  const changed = ["state.postgres.sql", "state-port.json"].filter(
    (name) =>
      !readFileSync(f.file("generated/" + name)).equals(
        readFileSync("src/state/postgres-schema.generated/" + name),
      ),
  );
  expect(changed).toEqual([]);
});

it("records per-attempt migration witness entry and the observer's own failure without changing either exit", () => {
  const { f, kit } = projectCutoverFixture("witness-entry");
  const server = f.read("tree/src/gateway/server-start.ts");
  const hook = server.slice(
    server.indexOf("    if (process.env.OPENCLAW_LAUNCHER_IPC"),
    server.indexOf("    const transport = await createGatewayHttpTransport("),
  );
  const mount = (source: string) =>
    source
      .replaceAll("/home/appuser/.openclaw", f.file("state"))
      .replaceAll("/tmp/cutover-evidence", f.file("raw"))
      .replaceAll("/.dockerenv", f.file("container", ""))
      .replaceAll("/proof/observe.mjs", f.file("observe.mjs"));
  f.file("hook.mts", mount(hook));
  const observer = mount(readFileSync(path.join(kit, "observe.mjs"), "utf8"));
  f.file("observe.mjs", observer);
  const raw = f.file("raw");
  const state = f.file("state");
  f.file("raw/during-capture-rpc.json", JSON.stringify(witnessCapture));
  const root = "state/git-install/releases/next/openclaw";
  const live = f.file("state/state/openclaw.sqlite"),
    image = live + ".pre-next";
  f.file("state/git-install/openclaw-launcher.mjs", "launcher");
  f.file(
    root + "/dist/build-info.json",
    JSON.stringify({ buildId: "next", commit: "a".repeat(40) }),
  );
  symlinkSync(f.file(root), f.file("state/git-install/openclaw"), "dir");
  f.file(
    "state/git-install/releases/next/.restore",
    JSON.stringify({
      v: 1,
      runId: witnessRun,
      files: [
        { live, preimage: image },
        ...["-wal", "-shm", "-journal", ".seal"].map((suffix) => ({
          live: live + suffix,
          preimage: null,
        })),
      ],
    }),
  );
  mkdirSync(path.dirname(live), { recursive: true });
  f.file(
    "anchors.mjs",
    'import {DatabaseSync} from "node:sqlite"; for(const [file,schema] of [[process.argv[2],"active"],[process.argv[3],"prepared"]]){const db=new DatabaseSync(file);db.exec("CREATE TABLE openclaw_engine_anchor(store_id,engine,schema)"); db.prepare("INSERT INTO openclaw_engine_anchor VALUES(?,?,?)").run("store","postgres",schema);db.close();}',
  );
  expect(f.run('node anchors.mjs "$LIVE" "$IMAGE"', { LIVE: live, IMAGE: image }).status).toBe(0);
  f.file(
    root + "/node_modules/pg/index.js",
    [
      "exports.escapeIdentifier=s=>s; exports.Client=class{ async connect(){} async end(){} async query(sql){",
      'const version=sql.includes("prepared.")?42:43;',
      'if(sql.includes("pg_namespace"))return {rows:[{nspname:"active"},{nspname:"prepared"}]};',
      'if(sql.includes("openclaw_schema_meta"))return {rows:[{version,store:"state",store_id:"store"}]};',
      'if(sql.includes("schema_meta"))return {rows:[{schema_version:version}]};',
      'if(sql.includes("config_machine_state"))return {rows:[{state_key:"voicewake.triggers",value_json:"[\\"seed\\"]"},{state_key:"state.schema.contentVersion",value_json:String(version)},...(version===43?[{state_key:"proof.cutover.migrated",value_json:"true"}]:[])]};',
      'if(sql.includes("update_runs"))return {rows:[{run_id:"' +
        witnessRun +
        '",prepared:true}]};return {rows:[]};}};',
    ].join("\n"),
  );
  const arm = {
    runId: witnessRun,
    next: { buildId: "next", version: "next", commit: "a".repeat(40), schema: 43 },
    previous: { schema: 42 },
    artifacts: raw,
    sourceSchema: "active",
    storeId: "store",
    mode: "reuse",
    marker: "seed",
    preparedSchema: "prepared",
    preparedSha: createHash("sha256").update(readFileSync(image)).digest("hex"),
    floor: 42,
    logicalMinReader: null,
    migratedLogicalMinReader: null,
    hasLogicalMinReader: false,
    oldPid: 1,
  };
  f.file("state/cutover-arm.json", JSON.stringify(arm));
  const invoke = (attempt: number, version: string) => {
    f.file(
      "state/git-install/releases/.trial",
      JSON.stringify({
        phase: "trial",
        runId: witnessRun,
        buildId: "next",
        target: "releases/next/openclaw",
        version,
        attempts: attempt,
      }),
    );
    return f.run("node hook.mts > hook.out 2> hook.err", {
      OPENCLAW_LAUNCHER_IPC: "1",
      OPENCLAW_STATE_DIR: state,
    });
  };
  expect(witnessProjection(raw)).toBeUndefined();
  const success = invoke(1, "next");
  expect(
    success.status,
    f
      .read("hook.err")
      .match(/(?:observe\.mjs|hook\.mjs|pg\/index\.js):[0-9]+/gu)
      ?.slice(0, 5)
      .join(","),
  ).toBe(73);
  const tag = "fixture: verified committed PostgreSQL migration before listen";
  expect(f.read("hook.err")).toContain(tag);
  const migrations = () => readdirSync(raw).filter((name) => /^migration-\d+\.json$/u.test(name));
  expect(migrations()).toHaveLength(1);
  expect(JSON.parse(f.read("raw/" + migrations()[0])).attempt).toBe(1);
  expect(invoke(2, "private-fixture-canary").status).toBe(1);
  expect(f.read("hook.err")).not.toContain(tag);
  expect(migrations()).toHaveLength(1);
  const line =
    observer
      .split("\n")
      .findIndex((l) => l.includes("assert.equal(trial.version, arm.next.version)")) + 1;
  expect(witnessProjection(raw)).toEqual([
    { attempt: 1, hookEntered: true },
    {
      attempt: 2,
      hookEntered: true,
      failureLocation: { source: "observe", line, column: expect.any(Number) },
    },
  ]);
  for (const file of ["witness-fault-2.json", "witness-hook-1.json"]) {
    rmSync(f.file("raw/" + file), { force: true });
    mkdirSync(f.file("raw/" + file));
  }
  rmSync(f.file("raw/witness-hook-2.json"), { force: true });
  expect(invoke(2, "private-fixture-canary").status).toBe(1);
  expect(f.read("hook.err")).not.toContain(tag);
  expect(invoke(1, "next").status).toBe(73);
  expect(f.read("hook.err")).toContain(tag);
});
