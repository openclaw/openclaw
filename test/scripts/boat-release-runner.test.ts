import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, expect, it } from "vitest";
import { cleanupTempDirs } from "../helpers/temp-dir.js";
import { makeStoredZip } from "./actions-artifact-zip.test-support.js";

const linuxRunnerTest = it.skipIf(process.platform === "win32");
const caller = "example/project/.github/workflows/release.yml@refs/heads/main";
const watcher = `example/project/.github/workflows/watcher.yml@${"a".repeat(40)}`;
const nightly = "example/project/.github/workflows/nightly.yml@refs/heads/main";
const runnerGroup = {
  name: "release",
  allows_public_repositories: true,
  restricted_to_workflows: true,
  selected_workflows: [watcher, nightly],
};

const roots: string[] = [];
afterEach(() => cleanupTempDirs(roots));

function fixture(mode = "", role = "decision") {
  const root = mkdtempSync(join(tmpdir(), "boat-runner-test-"));
  roots.push(root);
  const binary = `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const root = process.env.FIXTURE_ROOT;
const value = (name) => args[args.indexOf(name) + 1];
const statePath = path.join(root, "state.json");
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath)) : {};
fs.appendFileSync(path.join(root, "calls"), JSON.stringify(args) + "\\n");
if (process.env.FIXTURE_VERIFY_ISOLATION === "1") {
  const github = path.basename(process.argv[1]) === "gh";
  if (process.env.BOAT_WORKFLOW_TOKEN || process.env.GITHUB_TOKEN || process.env.JOB_CONTEXT) process.exit(95);
  if (github && (process.env.BOAT_API_KEY || process.env.CRABBOX_ASCII_BOX_API_KEY)) process.exit(96);
}
if (path.basename(process.argv[1]) === "gh") {
  if (process.env.FIXTURE_MODE === "history-forbidden") { console.error("fixture-secret fixture-private-key"); process.exit(7); }
  if (args.at(-1) === "orgs/example/actions/runner-groups?visible_to_repository=project&per_page=100") {
    if (process.env.GH_TOKEN !== "app-token") process.exit(91);
    console.log(JSON.stringify([{runner_groups: []}, {runner_groups: JSON.parse(process.env.FIXTURE_GROUPS)}]));
    process.exit(0);
  }
  const history = JSON.parse(fs.readFileSync(path.join(root, "history.json")));
  if (args[0] === "api") {
    const endpoint = args.at(-1);
    const organization = endpoint.startsWith("orgs/");
    if (process.env.GH_TOKEN !== (organization ? "app-token" : "workflow-token")) process.exit(91);
    if (endpoint.endsWith("/zip")) process.stdout.write(fs.readFileSync(path.join(root, "artifact-" + endpoint.match(/artifacts\\/(\\d+)\\/zip/)[1] + ".zip")));
    else if (endpoint.includes("/artifacts")) console.log(JSON.stringify([{artifacts: []}, ...history.artifacts.map(artifact => ({artifacts: [artifact]}))]));
    else if (endpoint.endsWith("/logs")) {
      if (process.env.FIXTURE_MODE === "logs-unavailable") { console.error("fixture-secret"); process.exit(7); }
      process.stdout.write(history.logs?.[endpoint.match(/jobs\\/(\\d+)\\/logs/)[1]] || "");
    }
    else if (endpoint.includes("/jobs")) console.log(JSON.stringify([{jobs: []}, {jobs: history.jobs[endpoint.match(/attempts\\/(\\d+)\\//)[1]] || []}]));
    else if (organization) console.log(JSON.stringify([{runners: []}, {runners: history.runners || []}]));
    else process.exit(92);
  } else if (args[0] === "run" && args[1] === "download") {
    if (process.env.GH_TOKEN !== "workflow-token") process.exit(93);
    const artifact = history.artifacts.find(item => item.name === value("--name"));
    fs.mkdirSync(value("--dir"), {recursive: true});
    fs.writeFileSync(path.join(value("--dir"), artifact.file), JSON.stringify(artifact.receipt));
  } else process.exit(94);
  process.exit(0);
}
if (args.includes("--help")) { console.log(process.env.FIXTURE_MODE === "unsupported-receipt" ? "old client" : "  -receipt string"); process.exit(0); }
if (args[0] === "warmup") {
  fs.writeFileSync(statePath, JSON.stringify({leaseID: value("--lease-id"), createdAt: new Date().toISOString()}));
  process.exit(process.env.FIXTURE_MODE === "warmup-failed" ? 1 : 0);
}
if (args[0] === "inspect") {
  if (process.env.FIXTURE_INSPECT_FAILURE === "signal") process.kill(process.pid, "SIGTERM");
  if (process.env.FIXTURE_INSPECT_FAILURE === "exit") {
    console.error("fixture-secret fixture-private-key");
    process.exit(7);
  }
  console.log(JSON.stringify({id: state.leaseID, serverId: "bx_owned", labels: {ascii_box_created_at: state.createdAt, private: "fixture-secret"}, sshKey: "fixture-private-key", expiresAt: new Date(Date.now() + (process.env.FIXTURE_MODE === "short-ttl" ? 3600000 : 86400000)).toISOString()}));
}
if (args[0] === "actions" && args[1] === "register") {
  if (process.env.FIXTURE_MODE === "register-no-receipt") process.exit(23);
  fs.writeFileSync(value("--receipt"), JSON.stringify({version: 1, leaseID: value("--id"), scope: "orgs/example", runnerID: 43, name: value("--name")}));
  if (process.env.FIXTURE_MODE === "register-failed") {
    if (process.env.FIXTURE_RUNNER_STAGE) {
      console.error("actions runner setup stage=bootstrap");
      console.error("actions runner setup stage=" + process.env.FIXTURE_RUNNER_STAGE);
    }
    console.error("fixture-secret fixture-private-key");
    process.exit(23);
  }
}
if (args[0] === "actions" && args[1] === "unregister" && process.env.FIXTURE_MODE === "unregister-failed") process.exit(1);
if (args.includes("info")) {
  if (process.env.FIXTURE_MODE === "info-signal") process.kill(process.pid, "SIGTERM");
  if (state.deleted || process.env.FIXTURE_MODE.startsWith("info-")) {
    if (process.env.FIXTURE_MODE === "info-malformed") { console.log("leakmark fixture-secret fixture-private-key not found (404)"); process.exit(1); }
    console.log(JSON.stringify({event: process.env.FIXTURE_MODE === "info-event" ? "notice" : "error", code: process.env.FIXTURE_MODE === "info-auth" ? "forbidden" : "not_found", status: process.env.FIXTURE_MODE === "info-status" ? 403 : 404}));
    process.exit(process.env.FIXTURE_MODE === "info-success" ? 0 : 1);
  }
  console.log(JSON.stringify({sandbox: {id: "bx_owned", createdAt: process.env.FIXTURE_MODE === "changed-vm" ? "2000-01-01T00:00:00Z" : state.createdAt}}));
}
const operation = {id: "bdop_" + "a".repeat(32), kind: "sandbox", targetId: "bx_owned", status: "completed", completedAt: new Date().toISOString()};
if (args.includes("delete")) {
  fs.writeFileSync(statePath, JSON.stringify({...state, deleted: true}));
  if (process.env.FIXTURE_MODE.startsWith("delete-")) operation.status = "pending";
  console.log(JSON.stringify({operation}));
}
if (args.includes("deletion")) {
  if (process.env.FIXTURE_MODE === "delete-failed") operation.status = "failed";
  if (process.env.FIXTURE_MODE === "delete-mismatch") operation.id = "bdop_" + "b".repeat(32);
  console.log(JSON.stringify({operation}));
}
`;
  for (const name of ["crabbox", "boat", "gh"]) {
    writeFileSync(join(root, name), binary, { mode: 0o755 });
  }
  const output = join(root, "output");
  writeFileSync(output, "");
  const env = {
    PATH: `${root}:${process.env.PATH}`,
    HOME: root,
    RUNNER_TEMP: root,
    FIXTURE_ROOT: root,
    GITHUB_OUTPUT: output,
    GITHUB_REPOSITORY: "example/project",
    GITHUB_WORKFLOW_REF: role === "nightly" ? nightly : caller,
    JOB_CONTEXT: JSON.stringify({ workflow_ref: role === "nightly" ? nightly : watcher }),
    FIXTURE_GROUPS: JSON.stringify([runnerGroup]),
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_SHA: "f".repeat(40),
    GH_TOKEN: "app-token",
    BOAT_WORKFLOW_TOKEN: "workflow-token",
    BOAT_API_KEY: "fixture-secret",
    BOAT_ORG: "fixture-org",
    BOAT_RUNNER_GROUP: "release",
    FIXTURE_MODE: mode,
  };
  const run = (command: string, extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, [resolve("scripts/boat-release-runner.mjs"), command, role], {
      env: { ...env, ...extra },
      encoding: "utf8",
    });
  const value = (name: "vm" | "runner" | "label") =>
    expectDefined(
      Object.fromEntries(
        readFileSync(output, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
      )[name],
      `Missing ${name} workflow output`,
    );
  const calls = () =>
    (existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8") : "")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as string[]);
  const history = (data: {
    artifacts: { id: number; file: string; receipt: unknown; size_in_bytes?: number }[];
    jobs: Record<string, unknown[]>;
    runners?: { name: string }[];
    logs?: Record<string, string>;
  }) => {
    const artifacts = data.artifacts.map((artifact) => {
      const archive = makeStoredZip({ [artifact.file]: JSON.stringify(artifact.receipt) });
      writeFileSync(join(root, `artifact-${artifact.id}.zip`), archive);
      return { ...artifact, size_in_bytes: artifact.size_in_bytes ?? archive.length };
    });
    writeFileSync(join(root, "history.json"), JSON.stringify({ ...data, artifacts }));
  };
  const freshJob = () => {
    rmSync(join(root, "boat-" + role + "-runner.json"), { force: true });
    writeFileSync(output, "");
  };
  return { run, value, calls, history, freshJob, output, root };
}

function authenticatedFixtureReceipt<T>(receipt: T) {
  return {
    receipt,
    signature: createHmac("sha256", "fixture-secret")
      .update(JSON.stringify(["openclaw-boat-receipt-v1", "f".repeat(40), receipt]))
      .digest("hex"),
  };
}

function priorAllocationJob() {
  return {
    id: 812,
    name: "Release decision / Provision Boat decision watcher",
    head_sha: "f".repeat(40),
    status: "completed",
    conclusion: "failure",
    steps: [
      {
        name: "Provision Boat watcher",
        status: "completed",
        conclusion: "failure",
        started_at: "2026-01-01T00:00:00Z" as string | null,
      },
    ],
  };
}

function recoveryFixture() {
  const f = fixture();
  expect(f.run("provision").status).toBe(0);
  expect(f.run("register", { BOAT_VM_RECEIPT: f.value("vm") }).status).toBe(0);
  const artifacts = (["vm", "runner"] as const).map((kind, index) => ({
    id: index + 1,
    name: `boat-release-123-1-decision-${kind}`,
    expired: false,
    size_in_bytes: undefined as number | undefined,
    workflow_run: { id: 123, head_sha: "f".repeat(40) },
    file: `boat-decision-${kind}.json`,
    receipt: authenticatedFixtureReceipt(JSON.parse(f.value(kind))),
  }));
  const job = priorAllocationJob();
  const history = {
    artifacts,
    jobs: { "1": [job] } as Record<string, (typeof job)[]>,
    runners: [] as { name: string }[],
    logs: {} as Record<string, string>,
  };
  const recover = (attempt = "2", extra: Record<string, string> = {}) => {
    f.history(history);
    return f.run("recover", { GITHUB_RUN_ATTEMPT: attempt, ...extra });
  };
  return { ...f, history, job, recover };
}

function loggedFixtureReceipts(f: ReturnType<typeof recoveryFixture>) {
  return (["vm", "runner"] as const)
    .map((kind) => {
      const sealed = JSON.stringify(authenticatedFixtureReceipt(JSON.parse(f.value(kind))));
      return `2026-01-01T00:00:00Z OPENCLAW_BOAT_RECEIPT_V1 ${kind} ${Buffer.from(sealed).toString("base64")}`;
    })
    .join("\n");
}

linuxRunnerTest.each(["decision", "drain", "nightly"])(
  "checks group access without reading prior allocations on a first %s attempt",
  (role) => {
    const f = fixture("", role);
    const result = f.run("recover");
    expect(result.status, result.stderr).toBe(0);
    expect(f.calls()).toEqual([
      ["actions", "register", "--help"],
      [
        "api",
        "--paginate",
        "--slurp",
        "orgs/example/actions/runner-groups?visible_to_repository=project&per_page=100",
      ],
    ]);
  },
);

linuxRunnerTest.each([
  ["caller only", [{ ...runnerGroup, selected_workflows: [caller] }]],
  [
    "another watcher revision",
    [{ ...runnerGroup, selected_workflows: [watcher.slice(0, -1) + "b"] }],
  ],
  ["missing list", [{ ...runnerGroup, selected_workflows: undefined }]],
  ["unknown restriction", [{ ...runnerGroup, restricted_to_workflows: null }]],
  ["private only", [{ ...runnerGroup, allows_public_repositories: false }]],
  ["invisible", [{ ...runnerGroup, name: "another" }]],
  ["ambiguous", [runnerGroup, runnerGroup]],
] as const)("stops before provisioning if group access is invalid (%s)", (_, groups) => {
  const f = fixture();
  const result = f.run("recover", { FIXTURE_GROUPS: JSON.stringify(groups) });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Boat runner group");
  expect(f.calls().some((args) => args[0] === "warmup")).toBe(false);
});

linuxRunnerTest.each(["", "unreadable", "{}"])(
  "requires the defining job workflow for restricted runners (%s)",
  (context) => {
    const result = fixture().run("recover", { JOB_CONTEXT: context });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("exact job workflow ref");
  },
);

linuxRunnerTest("ignores stale workflow selections when the group allows all workflows", () => {
  const f = fixture();
  const group = { ...runnerGroup, restricted_to_workflows: false, selected_workflows: [] };
  expect(f.run("recover", { FIXTURE_GROUPS: JSON.stringify([group]) }).status).toBe(0);
});

linuxRunnerTest("refuses unreadable group access without printing the API response", () => {
  const f = fixture("history-forbidden");
  const result = f.run("recover");
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Could not read Boat runner groups (7)");
  expect(result.stderr).not.toContain("fixture-secret");
});

linuxRunnerTest("finishes earlier cleanup even if the workflow lost access", () => {
  const f = recoveryFixture();
  const result = f.recover("2", { FIXTURE_GROUPS: JSON.stringify([]) });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Boat runner group");
  expect(f.calls().filter((args) => args[1] === "unregister")).toHaveLength(1);
  expect(f.calls().filter((args) => args.includes("delete"))).toHaveLength(1);
  expect(f.calls().filter((args) => args[0] === "warmup")).toHaveLength(1);
});

linuxRunnerTest.each(["missing-group", "unsupported-receipt"])(
  "rejects %s before the allocation marker can start",
  (mode) => {
    const f = fixture(mode);
    expect(
      f.run("recover", mode === "missing-group" ? { BOAT_RUNNER_GROUP: "" } : {}).status,
    ).not.toBe(0);
    expect(f.calls().some((args) => args[0] === "warmup")).toBe(false);
    const job = priorAllocationJob();
    job.steps[0] = {
      ...expectDefined(job.steps[0], "Allocation step"),
      conclusion: "skipped",
      started_at: null,
    };
    f.history({ artifacts: [], jobs: { "1": [job] } });
    expect(f.run("recover", { GITHUB_RUN_ATTEMPT: "2", FIXTURE_MODE: "" }).status).toBe(0);
  },
);

linuxRunnerTest("keeps workflow reads and provider credentials in separate children", () => {
  const f = recoveryFixture();
  expect(
    f.recover("2", { FIXTURE_VERIFY_ISOLATION: "1", GITHUB_TOKEN: "alternate-repository-token" })
      .status,
  ).toBe(0);
});

linuxRunnerTest("seals each validated receipt without exposing the hosted key", () => {
  const f = fixture();
  expect(f.run("provision").status).toBe(0);
  expect(f.run("register", { BOAT_VM_RECEIPT: f.value("vm") }).status).toBe(0);
  for (const kind of ["vm", "runner"] as const) {
    const receipt = f.value(kind);
    const result = f.run(`seal-${kind}`, {
      [kind === "vm" ? "BOAT_VM_RECEIPT" : "BOAT_RUNNER_RECEIPT"]: receipt,
    });
    expect(result.status).toBe(0);
    const file = join(f.root, `boat-decision-${kind}.json`);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(
      authenticatedFixtureReceipt(JSON.parse(receipt)),
    );
    expect(result.stdout.trim()).toBe(
      `OPENCLAW_BOAT_RECEIPT_V1 ${kind} ${Buffer.from(readFileSync(file, "utf8")).toString("base64")}`,
    );
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(`${result.stdout}${result.stderr}`).not.toContain("fixture-secret");
  }
});

linuxRunnerTest("recovers signed job-log receipts after a full rerun deletes artifacts", () => {
  const f = recoveryFixture();
  f.history.logs[String(f.job.id)] = loggedFixtureReceipts(f);
  f.history.artifacts = [];
  const result = f.recover();
  expect(result.status, result.stderr).toBe(0);
  expect(f.calls().filter((args) => args.includes("delete"))).toHaveLength(1);
  expect(f.calls().filter((args) => args[1] === "unregister")).toHaveLength(1);
  expect(f.calls().filter((args) => args.at(-1)?.endsWith("/logs"))).toHaveLength(1);
});

linuxRunnerTest.each(["forged", "duplicate", "oversized", "malformed"])(
  "rejects a %s job-log receipt before cleanup",
  (mode) => {
    const f = recoveryFixture();
    const log = loggedFixtureReceipts(f);
    f.history.artifacts = [];
    f.history.logs[String(f.job.id)] =
      mode === "duplicate"
        ? `${log}\n${log}`
        : mode === "oversized"
          ? `OPENCLAW_BOAT_RECEIPT_V1 vm ${"A".repeat(5500)}`
          : mode === "malformed"
            ? `OPENCLAW_BOAT_RECEIPT_V1 vm ${Buffer.from("leakmark private malformed JSON").toString("base64")}`
            : `OPENCLAW_BOAT_RECEIPT_V1 vm ${Buffer.from(JSON.stringify({ receipt: {}, signature: "0".repeat(64) })).toString("base64")}`;
    const result = f.recover();
    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toContain("leakmark");
    expect(f.calls().some((args) => args.includes("delete") || args[1] === "unregister")).toBe(
      false,
    );
  },
);

linuxRunnerTest.each([false, true])(
  "checks runner absence when its log is unavailable: registered=%s",
  (registered) => {
    const f = recoveryFixture();
    const name = JSON.parse(f.value("runner")).name;
    f.history.artifacts = f.history.artifacts.filter((artifact) => artifact.name.endsWith("-vm"));
    f.history.runners = registered ? [{ name }] : [];
    const result = f.recover("2", { FIXTURE_MODE: "logs-unavailable" });
    expect(result.status === 0, result.stderr).toBe(!registered);
    expect(f.calls().some((args) => args.includes("delete"))).toBe(!registered);
    expect(`${result.stdout}${result.stderr}`).not.toContain("fixture-secret");
  },
);

linuxRunnerTest("does not accept missing VM proof when its log is unavailable", () => {
  const f = recoveryFixture();
  f.history.artifacts = [];
  const result = f.recover("2", { FIXTURE_MODE: "logs-unavailable" });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Original Boat VM receipt is missing");
  expect(f.calls().some((args) => args.includes("delete") || args[1] === "unregister")).toBe(false);
});

linuxRunnerTest("does not ignore an invalid runner log when its VM artifact exists", () => {
  const f = recoveryFixture();
  f.history.artifacts = f.history.artifacts.filter((artifact) => artifact.name.endsWith("-vm"));
  f.history.logs[String(f.job.id)] =
    `OPENCLAW_BOAT_RECEIPT_V1 runner ${Buffer.from(JSON.stringify({ receipt: {}, signature: "0".repeat(64) })).toString("base64")}`;
  const result = f.recover();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("not authenticated");
  expect(f.calls().some((args) => args.includes("delete") || args[1] === "unregister")).toBe(false);
});

linuxRunnerTest("refuses unsigned workflow artifacts before resource cleanup", () => {
  const f = recoveryFixture();
  for (const artifact of f.history.artifacts) {
    artifact.receipt = artifact.receipt.receipt;
  }
  const result = f.recover();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("not authenticated");
  expect(f.calls().some((args) => args.includes("delete") || args[1] === "unregister")).toBe(false);
});

linuxRunnerTest.each(["vm", "runner"])("refuses a forged %s artifact", (kind) => {
  const f = recoveryFixture();
  const artifact = expectDefined(
    f.history.artifacts.find((candidate) => candidate.name.endsWith(`-${kind}`)),
    "Artifact",
  );
  artifact.receipt.receipt = { ...artifact.receipt.receipt, injected: true };
  const result = f.recover();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("not authenticated");
  expect(f.calls().some((args) => args.includes("delete") || args[1] === "unregister")).toBe(false);
});

linuxRunnerTest("refuses artifact authentication after the hosted key changes", () => {
  const f = recoveryFixture();
  const result = f.recover("2", { BOAT_API_KEY: "rotated-fixture-key" });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("not authenticated");
  expect(f.calls().some((args) => args.includes("delete") || args[1] === "unregister")).toBe(false);
});

linuxRunnerTest("refuses oversized archives before downloading them", () => {
  const f = recoveryFixture();
  expectDefined(f.history.artifacts[0], "VM artifact").size_in_bytes = 65537;
  const result = f.recover();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("archive identity or size is invalid");
  expect(f.calls().some((args) => args.at(-1)?.endsWith("/zip") || args[1] === "download")).toBe(
    false,
  );
});

linuxRunnerTest("bounds expanded receipt bytes before authentication", () => {
  const f = recoveryFixture();
  expectDefined(f.history.artifacts[0], "VM artifact").receipt = authenticatedFixtureReceipt(
    "x".repeat(4096),
  );
  const result = f.recover();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("ZIP entry is too large");
  expect(f.calls().some((args) => args.includes("delete") || args[1] === "unregister")).toBe(false);
});

linuxRunnerTest("reconciles old receipts before a replacement can be allocated", () => {
  const f = recoveryFixture();
  expect(f.recover().status).toBe(0);
  expect(f.calls().filter((args) => args.includes("delete"))).toHaveLength(1);
  expect(f.calls().filter((args) => args[1] === "unregister")).toHaveLength(1);
  expect(f.calls().filter((args) => args[0] === "warmup")).toHaveLength(1);
  const recoveryFailure = structuredClone(f.job);
  recoveryFailure.steps[0] = {
    ...expectDefined(recoveryFailure.steps[0], "Provision step"),
    conclusion: "skipped",
    started_at: null,
  };
  f.history.jobs["2"] = [recoveryFailure];
  expect(f.recover("3").status).toBe(0);
  expect(f.calls().filter((args) => args.includes("delete"))).toHaveLength(1);
});

linuxRunnerTest("refuses an unknown old allocation without replacing it", () => {
  const f = recoveryFixture();
  f.history.artifacts = [];
  const result = f.recover();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("VM receipt");
  expect(f.calls().some((args) => args.includes("delete"))).toBe(false);
  expect(f.calls().filter((args) => args[0] === "warmup")).toHaveLength(1);
});

linuxRunnerTest("keeps replacement blocked until earlier partial cleanup succeeds", () => {
  const f = recoveryFixture();
  const failure = f.recover("2", { FIXTURE_MODE: "unregister-failed" });
  expect(failure.status).not.toBe(0);
  expect(failure.stderr).toContain("no replacement was allocated");
  expect(f.recover().status).toBe(0);
  expect(f.calls().filter((args) => args.includes("delete"))).toHaveLength(1);
  expect(f.calls().filter((args) => args[0] === "warmup")).toHaveLength(1);
});

linuxRunnerTest("does not leave an old cleanup receipt in the next registration path", () => {
  const f = recoveryFixture();
  f.freshJob();
  expect(f.recover().status).toBe(0);
  expect(f.run("provision", { GITHUB_RUN_ATTEMPT: "2" }).status).toBe(0);
  const registration = f.run("register", {
    GITHUB_RUN_ATTEMPT: "2",
    BOAT_VM_RECEIPT: f.value("vm"),
    FIXTURE_MODE: "register-no-receipt",
  });
  expect(registration.status).not.toBe(0);
  expect(registration.stderr).toContain("Boat runner registration failed (23)");
  expect(readFileSync(f.output, "utf8")).not.toContain("runner=");
});

linuxRunnerTest("reports inaccessible history without exposing provider output", () => {
  const f = recoveryFixture();
  const result = f.recover("2", { FIXTURE_MODE: "history-forbidden" });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Could not read prior Boat artifacts (7)");
  expect(`${result.stdout}${result.stderr}`).not.toMatch(/fixture-secret|fixture-private-key/);
  expect(f.calls().some((args) => args.includes("delete"))).toBe(false);
});

linuxRunnerTest("allows a retry after App setup fails before allocation", () => {
  const f = fixture();
  const job = priorAllocationJob();
  job.steps[0] = {
    ...expectDefined(job.steps[0], "Provision step"),
    conclusion: "skipped",
    started_at: null,
  };
  job.steps.unshift({
    name: "Recover earlier Boat allocations",
    status: "completed",
    conclusion: "failure",
    started_at: "2026-01-01T00:00:00Z",
  });
  f.history({ artifacts: [], jobs: { "1": [job] } });
  expect(f.run("recover", { GITHUB_RUN_ATTEMPT: "2" }).status).toBe(0);
  expect(f.calls().some((args) => args.includes("delete"))).toBe(false);
});

linuxRunnerTest("does not confuse an unscheduled role with an unreceipted allocation", () => {
  const f = fixture();
  f.history({ artifacts: [], jobs: { "1": [] } });
  expect(f.run("recover", { GITHUB_RUN_ATTEMPT: "2" }).status).toBe(0);
  expect(f.calls().some((args) => args.includes("delete"))).toBe(false);
});

linuxRunnerTest.each([false, true])(
  "requires missing-runner absence: registered=%s",
  (registered) => {
    const f = recoveryFixture();
    const runner = expectDefined(
      f.history.artifacts.find((artifact) => artifact.name.endsWith("-runner")),
      "Runner receipt",
    ).receipt.receipt;
    f.history.artifacts = f.history.artifacts.filter((artifact) => artifact.name.endsWith("-vm"));
    f.history.runners = registered ? [{ name: runner.name }] : [];
    const result = f.recover();
    expect(result.status === 0).toBe(!registered);
    expect(f.calls().some((args) => args.includes("delete"))).toBe(!registered);
  },
);

linuxRunnerTest.each(["expired", "different-head", "different-job-head", "different-lease"])(
  "refuses unusable original receipts: %s",
  (mode) => {
    const f = recoveryFixture();
    const artifact = expectDefined(f.history.artifacts[0], "VM receipt");
    if (mode === "expired") {
      artifact.expired = true;
    }
    if (mode === "different-head") {
      artifact.workflow_run.head_sha = "e".repeat(40);
    }
    if (mode === "different-job-head") {
      f.job.head_sha = "e".repeat(40);
    }
    if (mode === "different-lease") {
      artifact.receipt = authenticatedFixtureReceipt({
        ...artifact.receipt.receipt,
        leaseID: "cbx_other",
      });
    }
    const result = f.recover();
    expect(result.status).not.toBe(0);
    if (mode === "expired") {
      expect(result.stderr).toContain("attempt 1");
      expect(result.stderr).toContain("start a new workflow run");
    }
    expect(f.calls().some((args) => args.includes("delete"))).toBe(false);
  },
);

linuxRunnerTest.each([
  ["nightly", "small", "small"],
  ["decision", "standard", "default"],
  ["drain", "standard", "default"],
])("selects the Boat profile for %s", (role, size, type) => {
  const f = fixture("", role);
  expect(f.run("provision").status).toBe(0);
  const args = expectDefined(
    f.calls().find(([command]) => command === "warmup"),
    "Missing Boat warmup command",
  );
  expect(args.at(args.indexOf("--class") + 1)).toBe(size);
  expect(args.at(args.indexOf("--type") + 1)).toBe(type);
});

linuxRunnerTest("publishes only public identities and cleans up both resources", () => {
  const f = fixture();
  expect(f.run("provision").status).toBe(0);
  const vm = f.value("vm");
  expect(Object.keys(JSON.parse(vm)).toSorted()).toEqual(["createdAt", "id", "leaseID"]);
  expect(vm).not.toMatch(/fixture-secret|fixture-private-key/);
  expect(f.run("register", { BOAT_VM_RECEIPT: vm }).status).toBe(0);
  expect(f.value("label")).toBe(JSON.parse(f.value("runner")).name);
  for (const call of f
    .calls()
    .filter(
      (args) => args[0] === "warmup" || (args[1] === "register" && !args.includes("--help")),
    )) {
    expect(call).toEqual(
      expect.arrayContaining(["--ascii-box-no-env", "--ascii-box-no-snapshots"]),
    );
    expect(
      call.slice(
        call.indexOf("--ascii-box-visibility"),
        call.indexOf("--ascii-box-visibility") + 2,
      ),
    ).toEqual(["--ascii-box-visibility", "private"]);
  }
  expect(
    f.run("cleanup", { BOAT_VM_RECEIPT: vm, BOAT_RUNNER_RECEIPT: f.value("runner") }).status,
  ).toBe(0);
  expect(f.calls().filter((args) => args.includes("delete"))).toHaveLength(1);
  expect(f.calls().filter((args) => args[1] === "unregister")).toHaveLength(1);
});

linuxRunnerTest("cleans an earlier attempt using its original allocation identity", () => {
  const f = fixture();
  expect(f.run("provision").status).toBe(0);
  const vm = f.value("vm");
  expect(f.run("register", { BOAT_VM_RECEIPT: vm }).status).toBe(0);
  const receipts = { BOAT_VM_RECEIPT: vm, BOAT_RUNNER_RECEIPT: f.value("runner") };
  expect(f.run("cleanup", { ...receipts, GITHUB_RUN_ATTEMPT: "2" }).status).not.toBe(0);
  expect(f.calls().some((args) => args.includes("delete"))).toBe(false);
  expect(
    f.run("cleanup", {
      ...receipts,
      GITHUB_RUN_ATTEMPT: "2",
      BOAT_RUNNER_ATTEMPT: "1",
    }).status,
  ).toBe(0);
  expect(f.calls().filter((args) => args.includes("delete"))).toHaveLength(1);
});

linuxRunnerTest.each([
  { mode: "", failure: "exit", warmup: "0", inspection: "7" },
  { mode: "warmup-failed", failure: "exit", warmup: "1", inspection: "7" },
  { mode: "", failure: "signal", warmup: "0", inspection: "SIGTERM" },
])(
  "reports safe provisioning failures: $mode/$failure",
  ({ mode, failure, warmup, inspection }) => {
    const f = fixture(mode);
    const result = f.run("provision", { FIXTURE_INSPECT_FAILURE: failure });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(
      `Boat VM identity is unconfirmed (warmup=${warmup}, inspect=${inspection}); inspect the task lease before retrying.`,
    );
    expect(`${result.stdout}${result.stderr}`).not.toMatch(/fixture-secret|fixture-private-key/);
    expect(readFileSync(f.output, "utf8")).toBe("");
  },
);

linuxRunnerTest.each(["short-ttl", "warmup-failed"])(
  "retains cleanup identity after %s",
  (mode) => {
    const f = fixture(mode);
    expect(f.run("provision").status).not.toBe(0);
    expect(JSON.parse(f.value("vm")).id).toBe("bx_owned");
    expect(f.calls().some((args) => args[1] === "register" && !args.includes("--help"))).toBe(
      false,
    );
  },
);

linuxRunnerTest.each([
  ["", ""],
  ["configure", " during configure"],
  ["fixture-secret", " during bootstrap"],
])("reports safe registration errors and retains cleanup receipts (%s)", (stage, detail) => {
  const f = fixture("register-failed");
  expect(f.run("provision").status).toBe(0);
  const result = f.run("register", {
    BOAT_VM_RECEIPT: f.value("vm"),
    FIXTURE_RUNNER_STAGE: stage,
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain(
    `Boat runner registration failed (23)${detail}; cleanup is required.`,
  );
  expect(`${result.stdout}${result.stderr}`).not.toMatch(/fixture-secret|fixture-private-key/);
  expect(JSON.parse(f.value("runner")).runnerID).toBe(43);
});

linuxRunnerTest("retries partial cleanup after the VM was deleted", () => {
  const f = fixture();
  expect(f.run("provision").status).toBe(0);
  const vm = f.value("vm");
  expect(f.run("register", { BOAT_VM_RECEIPT: vm }).status).toBe(0);
  expect(
    f.run("cleanup", {
      BOAT_VM_RECEIPT: vm,
      BOAT_RUNNER_RECEIPT: f.value("runner"),
      FIXTURE_MODE: "unregister-failed",
    }).status,
  ).not.toBe(0);
  expect(f.calls().filter((args) => args.includes("delete"))).toHaveLength(1);
  const receipts = {
    BOAT_VM_RECEIPT: vm,
    BOAT_RUNNER_RECEIPT: f.value("runner"),
    GITHUB_RUN_ATTEMPT: "2",
    BOAT_RUNNER_ATTEMPT: "1",
  };
  expect(f.run("cleanup", { ...receipts, FIXTURE_MODE: "unregister-failed" }).status).not.toBe(0);
  expect(f.run("cleanup", receipts).status).toBe(0);
  expect(f.calls().filter((args) => args.includes("delete"))).toHaveLength(1);
  expect(f.calls().filter((args) => args[1] === "unregister")).toHaveLength(3);
});

linuxRunnerTest.each(["info-auth", "info-status", "info-event", "info-success", "info-malformed"])(
  "does not accept an unconfirmed missing VM: %s",
  (mode) => {
    const f = fixture();
    expect(f.run("provision").status).toBe(0);
    const result = f.run("cleanup", { BOAT_VM_RECEIPT: f.value("vm"), FIXTURE_MODE: mode });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).not.toMatch(
      /leakmark|fixture-secret|fixture-private-key/,
    );
    expect(f.calls().some((args) => args.includes("delete"))).toBe(false);
  },
);

linuxRunnerTest("reports safe process metadata when VM inspection is interrupted", () => {
  const f = fixture();
  expect(f.run("provision").status).toBe(0);
  const result = f.run("cleanup", {
    BOAT_VM_RECEIPT: f.value("vm"),
    FIXTURE_MODE: "info-signal",
  });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("Boat VM inspection failed (SIGTERM)");
  expect(f.calls().some((args) => args.includes("delete"))).toBe(false);
});

linuxRunnerTest("refuses to delete a VM whose creation identity changed", () => {
  const f = fixture();
  expect(f.run("provision").status).toBe(0);
  expect(
    f.run("cleanup", { BOAT_VM_RECEIPT: f.value("vm"), FIXTURE_MODE: "changed-vm" }).status,
  ).not.toBe(0);
  expect(f.calls().some((args) => args.includes("delete"))).toBe(false);
});

linuxRunnerTest.each([
  { mode: "delete-pending", status: 0 },
  { mode: "delete-failed", status: 1 },
  { mode: "delete-mismatch", status: 1 },
])("settles asynchronous deletion: $mode", ({ mode, status }) => {
  const f = fixture(mode);
  expect(f.run("provision").status).toBe(0);
  expect(f.run("cleanup", { BOAT_VM_RECEIPT: f.value("vm") }).status).toBe(status);
  expect(f.calls().filter((args) => args.includes("delete"))).toHaveLength(1);
  expect(f.calls().filter((args) => args.includes("deletion"))).toEqual([
    ["--no-update", "--json", "deletion", "status", "bdop_" + "a".repeat(32)],
  ]);
});
