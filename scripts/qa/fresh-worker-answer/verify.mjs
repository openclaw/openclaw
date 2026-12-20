import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { digest, PIN, reviewPair } from "./checker.mjs";

const planText = readFileSync(new URL("./plan.json", import.meta.url), "utf8");
const planDigest = "9bf0fb0db3551a5a066fd740f9da76d94992a110a3537c6e916e5294d41baa94";
const arms = ["control", "replacement"];
const names = ["frozen", "export", "cleanup"];
const marker = "FWA02-EXPORT ";
const file = "src/worker/worker.fresh-owner-settled-answer.test.ts";
const title = "observes a fresh owner's durable answer only after the original execution settled";
const invocationId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function incomplete(reason) {
  return { status: "INCONCLUSIVE", reason, exitCode: 2 };
}

function requireEvidence(condition, reason) {
  if (!condition) {
    throw new Error(reason);
  }
}

function readStreams(stdout) {
  const streams = new Map();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith(marker)) {
      continue;
    }
    const part = JSON.parse(line.slice(marker.length));
    requireEvidence(
      arms.includes(part?.arm) &&
        names.includes(part.name) &&
        typeof part.sha === "string" &&
        /^[0-9a-f]{64}$/.test(part.sha) &&
        Number.isSafeInteger(part.total) &&
        Number.isSafeInteger(part.part) &&
        part.part >= 1 &&
        part.part <= part.total &&
        typeof part.data === "string" &&
        part.data.length > 0 &&
        part.data.length <= 1000,
      "invalid-export-fragment",
    );
    const key = part.arm + "." + part.name;
    const stream = streams.get(key) ?? { sha: part.sha, total: part.total, parts: new Map() };
    requireEvidence(
      stream.sha === part.sha && stream.total === part.total && !stream.parts.has(part.part),
      "conflicting-fragment:" + key,
    );
    stream.parts.set(part.part, part.data);
    streams.set(key, stream);
  }
  function bytes(arm, name) {
    const key = arm + "." + name;
    const stream = streams.get(key);
    requireEvidence(stream && stream.parts.size === stream.total, "incomplete-stream:" + key);
    const encoded = Array.from(stream.parts)
      .toSorted(([a], [b]) => a - b)
      .map(([, s]) => s)
      .join("");
    const data = Buffer.from(encoded, "base64");
    requireEvidence(
      data.toString("base64") === encoded && digest(data) === stream.sha,
      "corrupt-stream:" + key,
    );
    const text = data.toString("utf8");
    requireEvidence(Buffer.from(text).equals(data), "invalid-utf8:" + key);
    return text;
  }
  return arms.map((arm) => Object.fromEntries(names.map((name) => [name, bytes(arm, name)])));
}

function checkArmFiles(arm, files) {
  const frozen = JSON.parse(files.frozen);
  const exported = JSON.parse(files.export);
  const cleanup = JSON.parse(files.cleanup);
  requireEvidence(
    exported?.arm === arm && exported.kind === "observed" && Array.isArray(exported.events),
    "unobserved:" + arm,
  );
  const begin = exported.events.at(-2);
  requireEvidence(
    frozen?.status === "observed" &&
      frozen.error === null &&
      typeof frozen.phase === "string" &&
      begin?.tag === "teardown.begin" &&
      begin.v?.lastPhase === frozen.phase &&
      begin.v?.frozenSha256 === digest(files.frozen) &&
      isDeepStrictEqual(frozen.events, exported.events.slice(0, -2)),
    "unbound-or-incomplete-freeze:" + arm,
  );
  requireEvidence(
    cleanup?.root === exported.root &&
      exported.events.at(-1)?.tag === "teardown.end" &&
      exported.events.at(-1).v.status === "fulfilled" &&
      exported.events.at(-1).v.root === exported.root &&
      cleanup.confirmed === true &&
      Array.isArray(cleanup.afterFreeze) &&
      cleanup.afterFreeze.length === 0 &&
      Array.isArray(cleanup.cleanupLog) &&
      cleanup.cleanupLog.length > 0 &&
      cleanup.cleanupLog.every((op) => typeof op?.name === "string" && op.status === "fulfilled"),
    "unconfirmed-arm-cleanup:" + arm,
  );
}

function checkRunner(r) {
  if (r?.sourcePin !== PIN) {
    return incomplete("unbound-runtime-pin");
  }
  for (const name of ["selectorExit", "launcherExit", "supervisorExit"]) {
    if (!Number.isSafeInteger(r[name])) {
      return incomplete("unknown:" + name);
    }
    if (r[name] !== 0) {
      return { ...incomplete("unqualified-exit:" + name), actual: r[name] };
    }
  }
  if (
    typeof r.containerName !== "string" ||
    !r.containerName ||
    r.finalExists?.containerName !== r.containerName ||
    !Number.isSafeInteger(r.finalExists.exit)
  ) {
    return incomplete("unknown-final-absence");
  }
  if (r.finalExists.exit === 0) {
    return incomplete("container-still-present");
  }
  if (r.finalExists.exit !== 1) {
    return incomplete("unknown-final-absence");
  }
  return undefined;
}

export function reviewFreshWorkerAnswerFiles(control, replacement) {
  const pair = reviewPair(planText, planDigest, control?.export, replacement?.export);
  try {
    checkArmFiles("control", control);
    checkArmFiles("replacement", replacement);
    if (pair.status === "REJECTED_EXPORT") {
      return { ...pair, exitCode: 1 };
    }
    if (pair.status !== "CONSISTENT_EXPORT_ONLY") {
      return { ...incomplete(pair.reason ?? "unqualified-arm-exports"), arms: pair.arms };
    }
    return { status: "CONSISTENT_EXPORT_ONLY", exitCode: 0 };
  } catch (error) {
    return {
      ...incomplete(error instanceof SyntaxError ? "invalid-evidence-json" : error.message),
      arms: pair.arms,
    };
  }
}

export function verifyFreshWorkerAnswer(stdoutBytes, runner) {
  if (!Buffer.isBuffer(stdoutBytes) || digest(stdoutBytes) !== runner?.stdoutSha256) {
    return incomplete("unbound-launcher-stdout");
  }
  if (
    runner.sourcePin !== PIN ||
    !invocationId.test(runner.nativeRunId ?? "") ||
    runner.file !== file ||
    runner.title !== title
  ) {
    return incomplete("unbound-invocation-or-case");
  }
  const runtime = checkRunner(runner);
  let observations;
  try {
    const [control, replacement] = readStreams(stdoutBytes.toString("utf8"));
    observations = reviewFreshWorkerAnswerFiles(control, replacement);
  } catch (error) {
    observations = incomplete(error instanceof SyntaxError ? "invalid-export-json" : error.message);
  }
  if (observations.status === "REJECTED_EXPORT") {
    const results = observations.arms ?? [];
    const wrongAnswer = (a) =>
      a.status === "REJECTED_EXPORT" &&
      ["missing-B-terminal", "wrong-B-terminal-answer", "wrong-B-active-answer"].includes(
        a.detail?.type,
      );
    const wrong = results.find(wrongAnswer);
    const boundArms =
      results.length === 2 &&
      results.every((a) => a.status === "CONSISTENT_EXPORT_ONLY" || wrongAnswer(a)) &&
      ["root", "statePath", "target"].every(
        (field) =>
          results.every((a) => typeof a.detail?.[field] === "string") &&
          results[0].detail[field] !== results[1].detail[field],
      );
    if (
      wrong &&
      boundArms &&
      [runner.selectorExit, runner.launcherExit, runner.supervisorExit].every(
        (code) => code === 1,
      ) &&
      runner.containerName &&
      runner.finalExists?.containerName === runner.containerName &&
      runner.finalExists.exit === 1
    ) {
      return {
        ...observations,
        contradiction: {
          ...wrong.detail,
          invocationId: runner.nativeRunId,
          file: runner.file,
          title: runner.title,
        },
      };
    }
    return incomplete("unqualified-contradiction");
  }
  if (observations.exitCode !== 0) {
    return { ...observations, ...(runtime && { runtime }) };
  }
  return runtime ?? { status: "CONSISTENT_RECEIPTS_ONLY", exitCode: 0 };
}

if (import.meta.main) {
  let result;
  try {
    const [log, receipt, ...extra] = process.argv.slice(2);
    result =
      !log || !receipt || extra.length
        ? incomplete("expected-stdout-and-runner-receipt")
        : verifyFreshWorkerAnswer(readFileSync(log), JSON.parse(readFileSync(receipt, "utf8")));
  } catch {
    result = incomplete("unreadable-input");
  }
  process.stdout.write(JSON.stringify(result) + "\n");
  process.exitCode = result.exitCode;
}
