// Report repeated assertions on independent PR heads without rerunning or exempting tests.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const repo = "openclaw/openclaw";
const proof = "docker-seed-upgrade-survivor-proof";
const member = "upgrade-survivor/release-update-survivor/downgrade/schema-downgrade.json";
const artifactLimit = 4_000_000;
const memberLimit = 1_000_000;
const title =
  /^(?:\[[^\]]+\] )?((?:src|test|extensions|packages|ui)\/[\p{L}\p{N}_./-]+\.(?:test|spec)\.[cm]?[jt]sx?) > ([^\n]+)$/u;
const transientError =
  /^(?:TimeoutError:|Error: (?:(?:Test |Hook )?timed out\b|(?:connect|listen|read) (?:ECONNRESET|EADDRINUSE)\b))/iu;

class ReadError extends Error {}
class MalformedProof extends Error {}

function gh(route) {
  return spawnSync("gh", ["api", "--method", "GET", "--include", `repos/${repo}/${route}`], {
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
}

function reader(request, wait, warn) {
  let limitedUntil = 0;
  async function get(route) {
    if (performance.now() < limitedUntil) {
      throw new ReadError("GitHub rate limit is still active");
    }
    for (let attempt = 0; ; attempt++) {
      const { status, stdout, stderr, error } = request(route);
      if (error) {
        throw new ReadError(
          error.code === "ETIMEDOUT" ? "GitHub read timed out" : "GitHub read failed",
        );
      }
      // Header lines from gh can use LF or CRLF. Keep the artifact body as bytes.
      const head = stdout.toString("latin1", 0, 65_536);
      const separator = /\r?\n\r?\n/u.exec(head);
      const lines = head.slice(0, separator?.index).split(/\r?\n/u);
      const code = Number(/^HTTP\/\S+ (\d{3})\b/u.exec(lines.shift())?.[1]);
      if (!separator || !code) {
        throw new ReadError("GitHub CLI returned no HTTP status");
      }
      const body = stdout.subarray(separator.index + separator[0].length);
      if (status === 0 && code >= 200 && code < 300) {
        return body;
      }
      const headers = new Map(
        lines.map((line) => {
          const colon = line.indexOf(":");
          return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
        }),
      );
      const after = headers.get("retry-after");
      const reset = headers.get("x-ratelimit-reset");
      const exhausted = headers.get("x-ratelimit-remaining") === "0";
      const limited =
        code === 429 ||
        (code === 403 && (exhausted || after || /rate limit/iu.test(body + stderr)));
      const failure = new ReadError(`GitHub HTTP ${code}`);
      if (!limited && (code < 500 || code >= 600)) {
        throw failure;
      }
      const delays = [2 ** attempt];
      if (/^\d+$/u.test(after)) {
        delays.push(Number(after));
      }
      if (limited && exhausted && /^\d+$/u.test(reset)) {
        delays.push(Number(reset) - Math.floor(Date.now() / 1000));
      }
      if (limited && delays.length === 1) {
        delays.push(60 * 2 ** attempt);
      }
      const delay = Math.max(...delays);
      if (attempt === 2 || delay > 60) {
        if (limited) {
          limitedUntil = performance.now() + delay * 1000;
        }
        throw failure;
      }
      warn(`GitHub HTTP ${code}; retrying GET in ${delay}s`);
      await wait(delay * 1000);
    }
  }
  async function api(route) {
    const body = await get(route);
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      throw new ReadError("GitHub returned invalid JSON");
    }
  }
  return { get, api };
}

function proofRecord(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new MalformedProof("Expected a JSON object in the Docker proof");
  }
  return value;
}

function readProof(bytes) {
  if (bytes.length > artifactLimit) {
    return null;
  }
  const dir = mkdtempSync(join(tmpdir(), "ci-failure-clusters-"));
  try {
    const archive = join(dir, "proof.zip");
    writeFileSync(archive, bytes);
    // Ask Info-ZIP about just this member before inflation. Never extract siblings or write archive paths.
    const unzip = (flag) => {
      const result = spawnSync("unzip", [flag, archive, member], {
        env: { PATH: process.env.PATH, LC_ALL: "C" },
        maxBuffer: memberLimit,
        timeout: 30_000,
      });
      if (result.error && result.error.code !== "ENOBUFS") {
        throw result.error;
      }
      return result;
    };
    const listing = unzip("-lqq");
    if (listing.status === 11) {
      return null;
    }
    const row = listing.stdout?.toString().trim().split(/\s+/u);
    if (listing.status !== 0 || row?.length !== 4 || row[3] !== member || !/^\d+$/u.test(row[0])) {
      throw new MalformedProof("Malformed ZIP member listing");
    }
    const size = Number(row[0]);
    if (size > memberLimit) {
      return null;
    }
    const content = unzip("-p");
    if (content.status !== 0 || content.stdout.length !== size) {
      throw new MalformedProof("Malformed ZIP member");
    }
    const report = proofRecord(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content.stdout)),
    );
    const { gate = {} } = report;
    return { scope: report.scope, gate: proofRecord(gate) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function signatures(run, job, { api, get }) {
  if (job.name === "docker-seed-e2e" || job.name === "docker-seed-e2e-shared") {
    if (run.run_attempt !== 1) {
      return [];
    }
    const { artifacts } = await api(`actions/runs/${run.id}/artifacts?name=${proof}`);
    if (
      artifacts.length !== 1 ||
      artifacts[0].expired ||
      artifacts[0].size_in_bytes > artifactLimit
    ) {
      return [];
    }
    const bytes = await get(`actions/artifacts/${artifacts[0].id}/zip`);
    let report;
    try {
      report = readProof(bytes);
    } catch (error) {
      // A local I/O failure leaves the run unreadable, just like a failed artifact GET.
      if (error.code && !(error instanceof TypeError)) {
        throw new ReadError(`Could not inspect Docker proof ZIP (${error.code})`);
      }
      throw error;
    }
    if (report?.gate?.enforced !== true || report.gate.result !== "failed") {
      return [];
    }
    return report.gate.failures
      .map((failure) => {
        const { relativePath, message } = proofRecord(failure);
        return [report.scope, relativePath, message];
      })
      .filter((key) => key.every((field) => typeof field === "string" && field));
  }
  const keys = [];
  if (job.name.startsWith("checks-node-") || job.name.startsWith("checks-ui")) {
    const annotations = await api(`check-runs/${job.id}/annotations?per_page=100`);
    for (const annotation of annotations) {
      const match = title.exec(annotation.title ?? "");
      if (!match || annotation.annotation_level !== "failure") {
        continue;
      }
      const message = annotation.message.split("\n", 1)[0].trim();
      if (/^[\p{L}\p{N}_]*Error: ./u.test(message) && !transientError.test(message)) {
        const file =
          job.name.startsWith("checks-ui") && match[1].startsWith("src/")
            ? `ui/${match[1]}`
            : match[1];
        keys.push([file, match[2], message]);
      }
    }
  }
  return keys;
}

function count(counts, name, value = 1) {
  counts.set(name, (counts.get(name) ?? 0) + value);
}

async function collectRun(run, github) {
  const counts = new Map();
  const hits = [];
  const prs = run.pull_requests?.length
    ? run.pull_requests
    : await github.api(`commits/${run.head_sha}/pulls`);
  const matches = prs.filter(
    (pr) =>
      pr.base.ref === "main" &&
      pr.head.ref === run.head_branch &&
      pr.head.repo?.id === run.head_repository?.id,
  );
  if (matches.length !== 1) {
    count(counts, "ambiguous or missing main PR");
    return { counts, hits };
  }
  count(counts, "PR runs scanned");
  for (let page = 1; page <= 4; page++) {
    const { jobs, total_count } = await github.api(
      `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`,
    );
    for (const job of jobs) {
      if (job.conclusion !== "failure") {
        continue;
      }
      let keys;
      try {
        keys = new Set((await signatures(run, job, github)).map((key) => JSON.stringify(key)));
      } catch (error) {
        if (
          !(
            error instanceof SyntaxError ||
            error instanceof TypeError ||
            error instanceof MalformedProof
          )
        ) {
          throw error;
        }
        count(counts, "malformed job reports");
        continue;
      }
      count(counts, keys.size ? "failed jobs with a signature" : "failed jobs without a signature");
      for (const key of keys) {
        hits.push({ key, pr: matches[0].number, sha: run.head_sha, run: run.id, job: job.id });
      }
    }
    if (page * 100 >= total_count) {
      return { counts, hits };
    }
  }
  count(counts, "incomplete job inventories");
  return { counts, hits };
}

function escapeHtml(s) {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
}

function compareText(left, right) {
  return Buffer.compare(Buffer.from(left), Buffer.from(right));
}

function sortSignatures([left], [right]) {
  for (let i = 0; i < left.length; i++) {
    const order = compareText(left[i], right[i]);
    if (order) {
      return order;
    }
  }
  return 0;
}

export async function scan(
  start,
  end,
  { request = gh, wait = sleep, print = console.log, warn = console.error } = {},
) {
  const github = reader(request, wait, warn);
  print(`## Cross-PR CI failures (${start} to ${end})\n`);
  const listing = await github.api(
    `actions/workflows/ci.yml/runs?event=pull_request&status=failure&created=${start}..${end}&per_page=100`,
  );
  const counts = new Map();
  const groups = new Map();
  const unreadable = new Map();
  count(counts, "older runs not scanned", listing.total_count - listing.workflow_runs.length);
  for (const run of listing.workflow_runs.toReversed()) {
    if (run.updated_at > end) {
      count(counts, "settled after cutoff");
      continue;
    }
    try {
      // A failed late page or annotation read invalidates this entire run's hits and counters.
      const collected = await collectRun(run, github);
      for (const hit of collected.hits) {
        if (!groups.has(hit.key)) {
          groups.set(hit.key, []);
        }
        groups.get(hit.key).push(hit);
      }
      for (const [label, n] of collected.counts) {
        count(counts, label, n);
      }
    } catch (error) {
      if (!(error instanceof ReadError)) {
        throw error;
      }
      unreadable.set(run.id, error.message);
    }
  }

  if (unreadable.size) {
    print("Incomplete scan. Unreadable runs:");
    for (const [id, reason] of unreadable) {
      print(`- [Run ${id}](https://github.com/${repo}/actions/runs/${id}): ${reason}`);
    }
    count(counts, "unreadable runs", unreadable.size);
  }
  const comparisons = new Map();
  async function compare(left, right) {
    const pair = `${left}...${right}`;
    if (!comparisons.has(pair)) {
      try {
        const { status, merge_base_commit } = await github.api(`compare/${pair}?per_page=1`);
        // Compare payloads can include file patches. Keep only the ancestry evidence.
        comparisons.set(pair, { status, base: merge_base_commit.sha });
      } catch (error) {
        if (!(error instanceof ReadError)) {
          throw error;
        }
        comparisons.set(pair, null);
      }
    }
    const comparison = comparisons.get(pair);
    if (!comparison) {
      count(counts, "unverified ancestry comparisons");
    }
    return comparison;
  }
  let main;
  let alerts = 0;
  const entries = [...groups]
    .map(([key, hits]) => [JSON.parse(key), hits])
    .toSorted(sortSignatures);
  for (const [key, hits] of entries) {
    const independent = new Map();
    for (const [i, hit] of hits.entries()) {
      for (let j = 0; j < i; j++) {
        const other = hits[j];
        if (
          hit.pr === other.pr ||
          hit.sha === other.sha ||
          (independent.has(hit.pr) && independent.has(other.pr))
        ) {
          continue;
        }
        const [left, right] = [hit.sha, other.sha].toSorted(compareText);
        const pair = await compare(left, right);
        if (pair?.status !== "diverged") {
          continue;
        }
        main ??= (await github.api(`commits?sha=main&until=${end}&per_page=1`))[0].sha;
        const ancestry = await compare(pair.base, main);
        if (ancestry?.status === "ahead" || ancestry?.status === "identical") {
          for (const candidate of [hit, other]) {
            if (!independent.has(candidate.pr)) {
              independent.set(candidate.pr, candidate);
            }
          }
        }
      }
    }
    if (independent.size) {
      alerts++;
      const links = [...independent.values()]
        .toSorted((a, b) => a.pr - b.pr)
        .map(
          ({ pr, run, job }) =>
            `[PR ${pr}, job ${job}](https://github.com/${repo}/actions/runs/${run}/job/${job})`,
        );
      const assertion = [...key.join(" > ")].slice(0, 1000).join("");
      print(
        `- **Possible main break**: ${links.join(", ")}\n  <pre>${escapeHtml(assertion)}</pre>`,
      );
    }
  }
  if (!alerts) {
    print(
      unreadable.size || counts.has("unverified ancestry comparisons")
        ? "No matches confirmed in the available evidence; scan incomplete."
        : "No matching assertions on independent PR heads.",
    );
  }
  const labels = [...counts.keys()].toSorted(compareText);
  print("\n" + labels.map((label) => `${counts.get(label)} ${label}`).join("; ") + ".");
  return alerts;
}

if (import.meta.main) {
  const end = Date.now();
  const utc = (timestamp) => new Date(timestamp).toISOString().replace(/\.\d{3}Z$/u, "Z");
  const bounds =
    process.argv.length > 2 ? process.argv.slice(2) : [utc(end - 4 * 3600_000), utc(end)];
  if (
    bounds.length !== 2 ||
    !bounds.every((value) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u.test(value))
  ) {
    console.error("usage: ci-failure-clusters.mjs [START_UTC END_UTC]");
    process.exitCode = 1;
  } else {
    try {
      if ((await scan(...bounds)) && process.env.GITHUB_STEP_SUMMARY) {
        console.error(
          "::warning::Possible main break. See the cross-PR job summary for the matching assertions.",
        );
      }
    } catch (error) {
      if (!(error instanceof ReadError)) {
        throw error;
      }
      console.log(`Incomplete scan: ${error.message}. Could not finish the cross-PR report.`);
      process.exitCode = 1;
    }
  }
}
