import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { classifyReleaseTrain, parseReleaseVersion } from "./lib/release-version.mjs";

const core = "openclaw/openclaw";
const packaging = "openclaw/openclaw-windows-packaging";
const requestWorkflow = "windows-gateway-release.yml";
const buildWorkflow = "gateway-msix.yml";
const { RELEASE_TAG: tag = "", RELEASE_SHA: sha = "", GITHUB_RUN_ID: currentId } = process.env;
const titlePrefix = `Windows Gateway Release Request [${tag}] source=`;
const title = `${titlePrefix}${sha}`;
const evidencePath = process.env.WINDOWS_GATEWAY_RELEASE_EVIDENCE;
const version = tag.startsWith("v") ? parseReleaseVersion(tag.slice(1)) : null;
const channel = version && classifyReleaseTrain(version);
const runUrl = (repository, id) => `https://github.com/${repository}/actions/runs/${id}`;

function requireValue(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function gh(args, input) {
  try {
    return execFileSync("gh", args, { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] });
  } catch {
    throw new Error(
      `GitHub operation failed (${args[0]}). Inspect retained dispatch evidence and existing runs before retrying.`,
    );
  }
}

function api(endpoint, body, selection) {
  return JSON.parse(
    gh(
      [
        "api",
        "-H",
        "X-GitHub-Api-Version: 2026-03-10",
        endpoint,
        ...(selection ? ["--jq", selection] : []),
        ...(body ? ["--method", "POST", "--input", "-"] : []),
      ],
      body ? JSON.stringify(body) : undefined,
    ),
  );
}

function collection(endpoint, key) {
  const fields = {
    workflow_runs: "{id,run_number,event,head_branch,display_title,status,conclusion}",
  };
  const values = [];
  for (let page = 1; ; page += 1) {
    const result = api(
      `${endpoint}?per_page=100&page=${page}`,
      undefined,
      `{total_count,items:[.${key}[]|${fields[key]}]}`,
    );
    requireValue(
      Array.isArray(result.items) &&
        Number.isSafeInteger(result.total_count) &&
        result.total_count >= 0,
      "GitHub history or artifact inventory is invalid.",
    );
    values.push(...result.items);
    if (values.length >= result.total_count) {
      return values;
    }
    requireValue(
      result.items.length > 0,
      "GitHub history or artifact inventory is incomplete; refusing a potentially duplicate dispatch.",
    );
  }
}

function record(fields) {
  requireValue(evidencePath, "WINDOWS_GATEWAY_RELEASE_EVIDENCE is required.");
  const previous = existsSync(evidencePath) ? JSON.parse(readFileSync(evidencePath, "utf8")) : {};
  writeFileSync(
    evidencePath,
    `${JSON.stringify({ schemaVersion: 1, tag, releaseSha: sha, channel, ...previous, ...fields }, null, 2)}\n`,
  );
}

function report(message) {
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
  }
}

async function authorize(workflow) {
  const workflows = [workflow].flat();
  let current;
  for (let read = 1; ; read++) {
    current = api(`repos/${core}/actions/runs/${currentId}`);
    requireValue(
      process.env.GITHUB_REPOSITORY === core &&
        current.repository.full_name === core &&
        current.head_repository.full_name === core &&
        current.event === "workflow_dispatch" &&
        workflows.some((name) => current.path === `.github/workflows/${name}`) &&
        current.head_sha === process.env.GITHUB_SHA &&
        String(current.id) === currentId &&
        String(current.run_attempt) === process.env.GITHUB_RUN_ATTEMPT &&
        (workflow !== requestWorkflow || current.head_branch === "main"),
      "The executing release request is no longer current or does not use the canonical workflow.",
    );
    if (current.status === "in_progress") {
      break;
    }
    requireValue(
      workflow !== requestWorkflow && current.status === "queued" && read < 4,
      "The executing release request is not in progress. Inspect the parent run before recovery.",
    );
    await delay(2000);
  }
  const release = api(`repos/${core}/releases/tags/${tag}`);
  requireValue(
    release.tag_name === tag && !release.draft && release.prerelease === (channel === "beta"),
    "The Gateway release must already be public with the matching stable/beta classification.",
  );
  const ref = api(`repos/${core}/git/ref/tags/${tag}`);
  requireValue(ref.object.type === "tag", "The Gateway release needs an annotated signed tag.");
  const annotated = api(`repos/${core}/git/tags/${ref.object.sha}`);
  requireValue(
    annotated.tag === tag &&
      annotated.object.type === "commit" &&
      annotated.object.sha === sha &&
      annotated.verification.verified === true,
    "The signed Gateway release tag does not match the requested source.",
  );
  return current;
}

function previousRequests() {
  return collection(
    `repos/${core}/actions/workflows/${requestWorkflow}/runs`,
    "workflow_runs",
  ).filter(
    (run) =>
      run.event === "workflow_dispatch" &&
      run.head_branch === "main" &&
      run.display_title.startsWith(titlePrefix),
  );
}

function dispatch(repository, workflow, inputs) {
  const result = api(`repos/${repository}/actions/workflows/${workflow}/dispatches`, {
    ref: "main",
    inputs,
  });
  const id = String(result.workflow_run_id);
  requireValue(
    /^[1-9][0-9]*$/.test(id),
    "Dispatch acceptance is unconfirmed. Inspect existing runs; do not blindly redispatch.",
  );
  return id;
}

async function main() {
  requireValue(
    (channel === "stable" || channel === "beta") && /^[a-f0-9]{40}$/.test(sha),
    "An exact regular stable or beta Gateway tag and full source SHA are required; alpha and extended-stable are excluded.",
  );
  requireValue(/^[1-9][0-9]*$/.test(currentId ?? ""), "GITHUB_RUN_ID is required.");
  const mode = process.argv[2];
  requireValue(mode === "request" || mode === "publish", "Use request or publish.");
  if (mode === "request") {
    await authorize(["openclaw-release-publish.yml", "openclaw-release-promote.yml"]);
    const existing = previousRequests();
    requireValue(
      existing.every((run) => run.display_title === title),
      "A Gateway release request already exists for this tag with a different source.",
    );
    if (existing.length) {
      record({ state: "existing-request", requestRunId: String(existing[0].id) });
      report(
        `Gateway release request already exists: ${runUrl(core, existing[0].id)} (${existing[0].status}/${existing[0].conclusion ?? "pending"}). Recover that request; npm remains complete.`,
      );
      return;
    }
    record({ state: "request-dispatch-attempted" });
    const id = dispatch(core, requestWorkflow, { tag, release_sha: sha });
    record({ state: "requested", requestRunId: id });
    report(
      `Gateway ${channel} publication requested: ${runUrl(core, id)}. Downstream build and publication remain pending.`,
    );
    return;
  }

  const current = await authorize(requestWorkflow);
  requireValue(
    current.run_attempt === 1,
    "Do not rerun a Gateway release request. Recover the packaging/Store run IDs in its retained evidence.",
  );
  const previous = previousRequests().find((run) => run.run_number < current.run_number);
  requireValue(
    !previous,
    `A prior request owns this Gateway release: ${runUrl(core, previous?.id)}. Recover its downstream runs instead.`,
  );
  const packagingHead = api(`repos/${packaging}/git/ref/heads/main`).object.sha;
  await authorize(requestWorkflow);
  record({ state: "build-dispatch-attempted", packagingHead });
  const buildId = dispatch(packaging, buildWorkflow, {
    openclaw_ref: sha,
    ...(channel === "beta" ? { release_channel: "beta", gateway_version: tag.slice(1) } : {}),
    signing_mode: "official",
    publish_release: "true",
    request_store_publication: "true",
  });
  record({ state: "building", buildRunId: buildId });
  report(`Gateway MSIX build: ${runUrl(packaging, buildId)}`);
  report(
    "Packaging owns signing, GitHub publication, and the completion-triggered Store approval request. Follow the build; publication is not complete yet.",
  );
}

try {
  await main();
} catch (error) {
  console.error(
    `::error::${error instanceof Error ? error.message : "Gateway release handoff failed."}`,
  );
  process.exitCode = 1;
}
