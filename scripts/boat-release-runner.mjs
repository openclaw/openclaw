import { spawnSync } from "node:child_process";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { inspectActionsArtifactZipWithPolicy } from "./lib/actions-artifact-archive.mjs";
import { resolveTimeoutMs } from "./lib/plain-gh.mjs";

const [command, role] = process.argv.slice(2);
if (
  !["recover", "provision", "register", "cleanup", "seal-vm", "seal-runner"].includes(command) ||
  !["decision", "drain", "nightly"].includes(role)
) {
  throw new Error(
    "Usage: boat-release-runner.mjs recover|provision|register|cleanup|seal-vm|seal-runner decision|drain|nightly",
  );
}
const env = process.env;
for (const name of [
  "GITHUB_REPOSITORY",
  "GITHUB_WORKFLOW_REF",
  "GITHUB_RUN_ID",
  "GITHUB_RUN_ATTEMPT",
  "RUNNER_TEMP",
]) {
  if (!env[name]) {
    throw new Error(`Missing ${name}`);
  }
}
const [org, repo] = env.GITHUB_REPOSITORY.split("/");
const attempt =
  command === "cleanup" && env.BOAT_RUNNER_ATTEMPT
    ? env.BOAT_RUNNER_ATTEMPT
    : env.GITHUB_RUN_ATTEMPT;
if (!/^[1-9]\d*$/.test(attempt)) {
  throw new Error("Invalid Boat runner workflow attempt.");
}
function allocationIdentity(runAttempt) {
  const identity = [
    env.GITHUB_REPOSITORY,
    env.GITHUB_WORKFLOW_REF,
    env.GITHUB_RUN_ID,
    runAttempt,
    role,
  ].join("\n");
  const hash = createHash("sha256").update(identity).digest("hex");
  return { leaseID: `cbx_${hash.slice(0, 12)}`, label: `release-${role}-${hash.slice(0, 20)}` };
}
const { leaseID, label } = allocationIdentity(attempt);
const receiptPath = join(env.RUNNER_TEMP, `boat-${role}-runner.json`);
const receiptLogPrefix = "OPENCLAW_BOAT_RECEIPT_V1";
const crabbox = env.CRABBOX_BIN || "crabbox";
const providerArgs = [
  "--provider",
  "ascii-box",
  "--ascii-box-cli",
  "boat",
  "--ascii-box-base-url",
  "https://boat.dev",
  "--ascii-box-no-env",
  "--ascii-box-no-snapshots",
  "--ascii-box-visibility",
  "private",
];
const childEnv = {
  ...env,
  BOAT_WORKFLOW_TOKEN: undefined,
  JOB_CONTEXT: undefined,
  GITHUB_TOKEN: undefined,
  BOX_ORG: env.BOAT_ORG,
  CRABBOX_ASCII_BOX_API_KEY: env.BOAT_API_KEY,
  CRABBOX_ASCII_BOX_CLI: "boat",
  CRABBOX_ASCII_BOX_BASE_URL: "https://boat.dev",
  CRABBOX_MAX_TTL: "24h",
  BOAT_NO_UPDATE: "1",
};
const githubEnv = {
  ...childEnv,
  BOAT_API_KEY: undefined,
  CRABBOX_ASCII_BOX_API_KEY: undefined,
};

function run(binary, args, timeout, input, environment = childEnv) {
  return spawnSync(binary, args, {
    env: environment,
    input,
    encoding: "utf8",
    timeout: timeout ?? resolveTimeoutMs("release.boat-command", 180_000),
    maxBuffer: 1024 * 1024,
  });
}
function checked(binary, args, timeout) {
  const result = run(binary, args, timeout);
  if (result.error || result.status !== 0) {
    throw new Error(
      `${binary} ${args[0]} failed (${result.error?.code || result.status}); cleanup receipts are retained.`,
    );
  }
  return result.stdout;
}
function output(name, value) {
  if (!env.GITHUB_OUTPUT) {
    throw new Error("Missing GITHUB_OUTPUT");
  }
  appendFileSync(
    env.GITHUB_OUTPUT,
    `${name}=${typeof value === "string" ? value : JSON.stringify(value)}\n`,
  );
}
function vmReceipt(text, expectedLease = leaseID) {
  const receipt = JSON.parse(text);
  if (
    !receipt ||
    Object.keys(receipt).toSorted().join(",") !== "createdAt,id,leaseID" ||
    receipt.leaseID !== expectedLease ||
    !/^bx_[A-Za-z0-9_-]+$/.test(receipt.id) ||
    !Number.isFinite(Date.parse(receipt.createdAt))
  ) {
    throw new Error("Boat VM receipt does not match this workflow job.");
  }
  return receipt;
}
function runnerReceipt(text, expected = { leaseID, label }) {
  const receipt = JSON.parse(text);
  const fields = receipt && Object.keys(receipt).toSorted().join(",");
  if (
    fields !== "leaseID,name,runnerID,scope,version" ||
    receipt.version !== 1 ||
    receipt.leaseID !== expected.leaseID ||
    receipt.scope !== `orgs/${org}` ||
    receipt.name !== expected.label ||
    !Number.isSafeInteger(receipt.runnerID) ||
    receipt.runnerID <= 0
  ) {
    throw new Error("Actions runner receipt does not match this workflow job.");
  }
  return receipt;
}

function receiptSignature(receipt) {
  if (!env.BOAT_API_KEY || !env.GITHUB_SHA) {
    throw new Error("Authenticating Boat receipts requires the hosted Boat key and source SHA.");
  }
  return createHmac("sha256", env.BOAT_API_KEY)
    .update(JSON.stringify(["openclaw-boat-receipt-v1", env.GITHUB_SHA, receipt]))
    .digest("hex");
}

function authenticateReceipt(text, kind, previous) {
  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch {}
  if (
    !envelope ||
    Object.keys(envelope).toSorted().join(",") !== "receipt,signature" ||
    typeof envelope.signature !== "string" ||
    !/^[a-f0-9]{64}$/.test(envelope.signature) ||
    !timingSafeEqual(
      Buffer.from(envelope.signature, "hex"),
      Buffer.from(receiptSignature(envelope.receipt), "hex"),
    )
  ) {
    throw new Error(
      `Original Boat ${kind} receipt for attempt ${previous} is not authenticated; reconcile that allocation and start a new workflow run.`,
    );
  }
  return JSON.stringify(envelope.receipt);
}

function githubCollection(endpoint, field, token, subject = `prior Boat ${field}`) {
  const result = run(
    "gh",
    ["api", "--paginate", "--slurp", endpoint],
    resolveTimeoutMs("release.boat-github-read", 60_000),
    undefined,
    {
      ...githubEnv,
      GH_TOKEN: token,
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `Could not read ${subject} (${result.error?.code || result.signal || result.status}); check token access before retrying.`,
    );
  }
  let pages;
  try {
    pages = JSON.parse(result.stdout);
  } catch {}
  if (
    !Array.isArray(pages) ||
    pages.length === 0 ||
    pages.some((page) => !Array.isArray(page?.[field]))
  ) {
    throw new Error(`Invalid ${subject} response. Check GitHub access before retrying.`);
  }
  const entries = pages.flatMap((page) => page[field]);
  if (entries.some((entry) => typeof entry?.name !== "string")) {
    throw new Error(`Invalid ${subject} identity. Check the GitHub response before retrying.`);
  }
  return entries;
}

function downloadReceipt(artifact, kind, previous) {
  if (
    artifact.expired !== false ||
    artifact.workflow_run?.id !== Number(env.GITHUB_RUN_ID) ||
    artifact.workflow_run?.head_sha !== env.GITHUB_SHA
  ) {
    throw new Error(
      `Original Boat ${kind} artifact for attempt ${previous} is unavailable or belongs to another source; reconcile that allocation and start a new workflow run.`,
    );
  }
  const maxArchiveBytes = 64 * 1024;
  if (
    !Number.isSafeInteger(artifact.id) ||
    artifact.id <= 0 ||
    !Number.isSafeInteger(artifact.size_in_bytes) ||
    artifact.size_in_bytes <= 0 ||
    artifact.size_in_bytes > maxArchiveBytes
  ) {
    throw new Error(`Original Boat ${kind} archive identity or size is invalid.`);
  }
  const downloaded = spawnSync(
    "gh",
    ["api", `repos/${env.GITHUB_REPOSITORY}/actions/artifacts/${artifact.id}/zip`],
    {
      env: { ...githubEnv, GH_TOKEN: env.BOAT_WORKFLOW_TOKEN },
      timeout: resolveTimeoutMs("release.boat-github-read", 60_000),
      maxBuffer: maxArchiveBytes,
    },
  );
  if (downloaded.error || downloaded.status !== 0) {
    throw new Error(`Original Boat ${kind} receipt could not be downloaded.`);
  }
  const file = `boat-${role}-${kind}.json`;
  const files = inspectActionsArtifactZipWithPolicy(downloaded.stdout, {
    expectedEntries: [file],
    maxArchiveBytes,
    maxCompressedEntryBytes: () => maxArchiveBytes,
    maxEntryBytes: () => 4096,
    maxExpandedBytes: 4096,
  });
  return authenticateReceipt(files.get(file).toString("utf8"), kind, previous);
}

function readLoggedReceipts(job, previous) {
  if (!Number.isSafeInteger(job.id) || job.id <= 0) {
    throw new Error(`Original Boat job identity is invalid for attempt ${previous}.`);
  }
  const result = spawnSync(
    "gh",
    [
      "api",
      "--allow-escape-sequences",
      `repos/${env.GITHUB_REPOSITORY}/actions/jobs/${job.id}/logs`,
    ],
    {
      env: { ...githubEnv, GH_TOKEN: env.BOAT_WORKFLOW_TOKEN },
      encoding: "utf8",
      timeout: resolveTimeoutMs("release.boat-github-read", 60_000),
      maxBuffer: 4 * 1024 * 1024,
    },
  );
  if (result.error || result.status !== 0) {
    return null;
  }
  const receipts = new Map();
  for (const line of result.stdout.split("\n")) {
    const start = line.indexOf(`${receiptLogPrefix} `);
    if (start < 0) {
      continue;
    }
    const entry = line.slice(start).trim();
    const match = /^OPENCLAW_BOAT_RECEIPT_V1 (vm|runner) ([A-Za-z0-9+/]+={0,2})$/.exec(entry);
    if (!match || match[2].length > 5464) {
      throw new Error(`Original Boat receipt log is invalid for attempt ${previous}.`);
    }
    const [, kind, encoded] = match;
    const bytes = Buffer.from(encoded, "base64");
    if (bytes.length > 4096 || bytes.toString("base64") !== encoded || receipts.has(kind)) {
      throw new Error(`Original Boat receipt log is inconsistent for attempt ${previous}.`);
    }
    receipts.set(kind, authenticateReceipt(bytes.toString("utf8"), kind, previous));
  }
  return receipts;
}

function recover() {
  if (attempt === "1") {
    return;
  }
  if (!env.BOAT_WORKFLOW_TOKEN || !env.GH_TOKEN || !env.GITHUB_SHA) {
    throw new Error("Prior Boat recovery requires workflow read access and the runner App token.");
  }
  const artifacts = githubCollection(
    `repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/artifacts?per_page=100`,
    "artifacts",
    env.BOAT_WORKFLOW_TOKEN,
  );
  const jobName =
    role === "nightly" ? "Provision Boat nightly runner" : `Provision Boat ${role} watcher`;
  const stepName = role === "nightly" ? "Provision nightly runner" : "Provision Boat watcher";
  const root = mkdtempSync(join(env.RUNNER_TEMP, `boat-${role}-recovery-`));
  try {
    for (let previous = 1; previous < Number(attempt); previous++) {
      const prefix = `boat-release-${env.GITHUB_RUN_ID}-${previous}-${role}-`;
      const receiptArtifact = (kind) => {
        const matches = artifacts.filter((artifact) => artifact.name === `${prefix}${kind}`);
        if (matches.length > 1) {
          throw new Error(`Multiple original Boat ${kind} artifacts for attempt ${previous}.`);
        }
        return matches[0];
      };
      const vmArtifact = receiptArtifact("vm");
      const runnerArtifact = receiptArtifact("runner");
      const jobs = githubCollection(
        `repos/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}/attempts/${previous}/jobs?per_page=100`,
        "jobs",
        env.BOAT_WORKFLOW_TOKEN,
      );
      const matches = jobs.filter(
        (job) => job.name === jobName || job.name.endsWith(` / ${jobName}`),
      );
      if (matches.length === 0 && !vmArtifact && !runnerArtifact) {
        continue;
      }
      if (
        matches.length !== 1 ||
        matches[0].status !== "completed" ||
        matches[0].head_sha !== env.GITHUB_SHA
      ) {
        throw new Error(`Prior Boat allocation job is unconfirmed for attempt ${previous}.`);
      }
      const job = matches[0];
      if (!Array.isArray(job.steps)) {
        throw new Error(`Prior Boat allocation steps are unconfirmed for attempt ${previous}.`);
      }
      const step = job.steps.find((candidate) => candidate.name === stepName);
      const neverStarted =
        step?.conclusion === "skipped" ||
        (step?.started_at === null && ["pending", "queued"].includes(step.status)) ||
        (job.steps.length === 0 && ["skipped", "cancelled"].includes(job.conclusion));
      if (neverStarted && !vmArtifact && !runnerArtifact) {
        continue;
      }
      if (!step || neverStarted) {
        throw new Error(
          `Original Boat VM receipt is missing or inconsistent for attempt ${previous}; reconcile that allocation and start a new workflow run.`,
        );
      }
      let logged;
      const readReceipt = (kind, artifact) => {
        if (artifact) {
          return downloadReceipt(artifact, kind, previous);
        }
        if (logged === undefined) {
          logged = readLoggedReceipts(job, previous);
        }
        return logged?.get(kind);
      };
      const expected = allocationIdentity(String(previous));
      const vm = readReceipt("vm", vmArtifact);
      if (!vm) {
        throw new Error(
          `Original Boat VM receipt is missing for attempt ${previous}; reconcile that allocation and start a new workflow run.`,
        );
      }
      vmReceipt(vm, expected.leaseID);
      const runner = readReceipt("runner", runnerArtifact) || "";
      if (runner) {
        runnerReceipt(runner, expected);
      } else {
        const runners = githubCollection(
          `orgs/${org}/actions/runners?name=${encodeURIComponent(expected.label)}&per_page=100`,
          "runners",
          env.GH_TOKEN,
        );
        if (runners.some((candidate) => candidate.name === expected.label)) {
          throw new Error(
            `Original Boat runner receipt is missing for attempt ${previous}; reconcile its registered runner before retrying.`,
          );
        }
      }
      const cleaned = run(
        process.execPath,
        [fileURLToPath(import.meta.url), "cleanup", role],
        resolveTimeoutMs("release.boat-recover-cleanup", 600_000),
        undefined,
        {
          ...childEnv,
          RUNNER_TEMP: root,
          BOAT_VM_RECEIPT: vm,
          BOAT_RUNNER_RECEIPT: runner,
          BOAT_RUNNER_ATTEMPT: String(previous),
        },
      );
      if (cleaned.error || cleaned.status !== 0) {
        if (cleaned.stderr) {
          process.stderr.write(cleaned.stderr);
        }
        throw new Error(
          `Boat cleanup remains unconfirmed for attempt ${previous}; no replacement was allocated.`,
        );
      }
      console.log(`Reconciled Boat ${role} allocation from attempt ${previous}.`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function checkRunnerGroup() {
  if (!env.GH_TOKEN) {
    throw new Error("Checking Boat runner group access requires the runner App token.");
  }
  const groups = githubCollection(
    `orgs/${org}/actions/runner-groups?visible_to_repository=${encodeURIComponent(repo)}&per_page=100`,
    "runner_groups",
    env.GH_TOKEN,
    "Boat runner groups",
  ).filter((group) => group.name === env.BOAT_RUNNER_GROUP);
  const [group] = groups;
  if (groups.length !== 1 || group?.allows_public_repositories !== true) {
    throw new Error("Select one Boat runner group that allows this public repository.");
  }
  if (group.restricted_to_workflows === false) {
    return;
  }
  let workflowRef;
  try {
    workflowRef = JSON.parse(env.JOB_CONTEXT).workflow_ref;
  } catch {}
  if (
    group.restricted_to_workflows !== true ||
    typeof workflowRef !== "string" ||
    !workflowRef.startsWith(`${env.GITHUB_REPOSITORY}/.github/workflows/`) ||
    !Array.isArray(group.selected_workflows) ||
    !group.selected_workflows.includes(workflowRef)
  ) {
    throw new Error(
      "Boat runner group access is unconfirmed. Check the exact job workflow ref against the group's allowed workflows before retrying.",
    );
  }
}

function preflight() {
  if (!env.BOAT_API_KEY || !env.BOAT_ORG) {
    throw new Error("Set BOAT_API_KEY and BOAT_ORG before provisioning.");
  }
  if (!env.BOAT_RUNNER_GROUP) {
    throw new Error("Set the release organization runner group before provisioning.");
  }
  const help = run(crabbox, ["actions", "register", "--help"]);
  if (
    help.error ||
    help.status !== 0 ||
    !/^\s*--?receipt(?:[=\s]|$)/mu.test(`${help.stdout}\n${help.stderr}`)
  ) {
    throw new Error(
      "Install a Crabbox release with portable Actions cleanup receipts before provisioning.",
    );
  }
}

if (command === "seal-vm" || command === "seal-runner") {
  const kind = command === "seal-vm" ? "vm" : "runner";
  const receipt =
    kind === "vm"
      ? vmReceipt(env.BOAT_VM_RECEIPT || "null")
      : runnerReceipt(env.BOAT_RUNNER_RECEIPT || "null");
  const path = join(env.RUNNER_TEMP, `boat-${role}-${kind}.json`);
  const sealed = JSON.stringify({ receipt, signature: receiptSignature(receipt) });
  writeFileSync(path, sealed, {
    mode: 0o600,
  });
  chmodSync(path, 0o600);
  console.log(`${receiptLogPrefix} ${kind} ${Buffer.from(sealed).toString("base64")}`);
} else if (command === "recover") {
  preflight();
  recover();
  checkRunnerGroup();
} else if (command === "provision") {
  const smallNightly = role === "nightly";
  preflight();
  const acquired = run(
    crabbox,
    [
      "warmup",
      ...providerArgs,
      "--lease-id",
      leaseID,
      "--slug",
      label,
      "--class",
      smallNightly ? "small" : "standard",
      "--type",
      smallNightly ? "small" : "default",
      "--arch",
      "amd64",
      "--target",
      "linux",
      "--network",
      "public",
      "--tailscale=false",
      "--ttl",
      "24h",
      "--idle-timeout",
      "24h",
      "--keep",
    ],
    resolveTimeoutMs("release.boat-warmup", 900_000),
  );
  const inspected = run(crabbox, ["inspect", "--provider", "ascii-box", "--id", leaseID, "--json"]);
  if (!inspected.error && inspected.status === 0) {
    const status = JSON.parse(inspected.stdout);
    const receipt = vmReceipt(
      JSON.stringify({
        leaseID,
        id: status.serverId,
        createdAt: status.labels?.ascii_box_created_at,
      }),
    );
    output("vm", receipt);
    const expires =
      typeof status.expiresAt === "string" && /^\d+$/.test(status.expiresAt)
        ? Number(status.expiresAt)
        : Date.parse(status.expiresAt);
    if (!Number.isFinite(expires) || expires - Date.now() < 13 * 60 * 60_000) {
      throw new Error("Boat granted less than thirteen hours; runner was not registered.");
    }
  } else {
    throw new Error(
      `Boat VM identity is unconfirmed (warmup=${acquired.error?.code || acquired.signal || acquired.status}, inspect=${inspected.error?.code || inspected.signal || inspected.status}); inspect the task lease before retrying.`,
    );
  }
  if (acquired.error || acquired.status !== 0) {
    throw new Error("Boat warmup failed after acquiring its VM; cleanup is required.");
  }
} else if (command === "register") {
  vmReceipt(env.BOAT_VM_RECEIPT || "null");
  if (!env.BOAT_RUNNER_GROUP) {
    throw new Error("Set the release organization runner group before registering.");
  }
  const result = run(
    crabbox,
    [
      "actions",
      "register",
      ...providerArgs,
      "--id",
      leaseID,
      "--org",
      org,
      "--runner-group",
      env.BOAT_RUNNER_GROUP,
      "--name",
      label,
      "--labels",
      label,
      "--ephemeral",
      "--receipt",
      receiptPath,
    ],
    resolveTimeoutMs("release.boat-register", 600_000),
  );
  if (existsSync(receiptPath)) {
    output("runner", runnerReceipt(readFileSync(receiptPath, "utf8")));
  }
  if (result.error || result.status !== 0) {
    let stage;
    for (const match of result.stderr?.matchAll(
      /^actions runner setup stage=(bootstrap|registration-token|release-metadata|archive-download|checksum|extraction|configure|service-start)\r?$/gm,
    ) ?? []) {
      stage = match[1];
    }
    throw new Error(
      `Boat runner registration failed (${result.error?.code || result.signal || result.status})${stage ? ` during ${stage}` : ""}; cleanup is required.`,
    );
  }
  if (!existsSync(receiptPath)) {
    throw new Error("Crabbox did not publish an Actions cleanup receipt.");
  }
  output("label", label);
} else {
  const failures = [];
  if (env.BOAT_RUNNER_RECEIPT) {
    try {
      writeFileSync(receiptPath, JSON.stringify(runnerReceipt(env.BOAT_RUNNER_RECEIPT)), {
        mode: 0o600,
      });
      checked(crabbox, ["actions", "unregister", "--receipt", receiptPath]);
    } catch (error) {
      failures.push(error.message);
    }
  }
  if (env.BOAT_VM_RECEIPT) {
    try {
      const receipt = vmReceipt(env.BOAT_VM_RECEIPT);
      if (!env.BOAT_API_KEY || !env.BOAT_ORG) {
        throw new Error("Missing Boat cleanup credentials.");
      }
      const login = run(
        "boat",
        ["--no-update", "--json", "login", "--key-stdin"],
        resolveTimeoutMs("release.boat-login", 60_000),
        env.BOAT_API_KEY,
      );
      if (login.error || login.status !== 0) {
        throw new Error("Boat cleanup authentication failed.");
      }
      const inspected = run("boat", ["--no-update", "--json", "info", receipt.id]);
      const inspectionError = new Error(
        `Boat VM inspection failed (${inspected.error?.code || inspected.signal || inspected.status}); cleanup is unconfirmed.`,
      );
      if (inspected.error || inspected.signal) {
        throw inspectionError;
      }
      let info;
      try {
        info = JSON.parse(inspected.stdout);
      } catch {
        throw inspectionError;
      }
      const missing =
        inspected.status === 1 &&
        info?.event === "error" &&
        info?.code === "not_found" &&
        info?.status === 404;
      if (!missing) {
        if (inspected.status !== 0) {
          throw inspectionError;
        }
        const actual = info?.sandbox;
        if (
          actual?.id !== receipt.id ||
          !Number.isFinite(Date.parse(actual.createdAt)) ||
          Math.abs(Date.parse(actual.createdAt) - Date.parse(receipt.createdAt)) > 5000
        ) {
          throw new Error("Boat VM creation identity changed; refusing deletion.");
        }
        const deletionMs = resolveTimeoutMs("release.boat-deletion", 180_000);
        const requestMs = resolveTimeoutMs("release.boat-deletion-request", 30_000);
        const deadline = performance.now() + deletionMs;
        let result = run(
          "boat",
          ["--no-update", "--json", "delete", receipt.id, "--yes"],
          Math.min(deletionMs, requestMs),
        );
        let deletion;
        for (;;) {
          let operation;
          try {
            operation = JSON.parse(result.stdout).operation;
          } catch {}
          if (
            !operation ||
            !/^bdop_[a-f0-9]{32}$/.test(operation.id) ||
            operation.targetId !== receipt.id ||
            !["box", "sandbox"].includes(operation.kind) ||
            (deletion && (operation.id !== deletion.id || operation.kind !== deletion.kind))
          ) {
            throw new Error(
              `Boat deletion is unconfirmed for ${receipt.id}; reconcile before retrying.`,
            );
          }
          deletion ??= operation;
          if (
            result.error ||
            result.status !== 0 ||
            !["pending", "processing", "blocked", "completed"].includes(operation.status) ||
            (operation.status === "completed" &&
              !Number.isFinite(Date.parse(operation.completedAt))) ||
            performance.now() >= deadline
          ) {
            throw new Error(
              `Boat deletion ${deletion.id} is not confirmed complete; inspect it with boat deletion status.`,
            );
          }
          if (operation.status === "completed") {
            break;
          }
          await setTimeout(Math.min(2000, deadline - performance.now()));
          const remaining = Math.floor(deadline - performance.now());
          if (remaining <= 0) {
            throw new Error(
              `Boat deletion ${deletion.id} is not confirmed complete; inspect it with boat deletion status.`,
            );
          }
          result = run(
            "boat",
            ["--no-update", "--json", "deletion", "status", deletion.id],
            Math.min(requestMs, remaining),
          );
        }
      }
    } catch (error) {
      failures.push(error.message);
    }
  }
  if (failures.length) {
    throw new Error(failures.join("\n"));
  }
}
