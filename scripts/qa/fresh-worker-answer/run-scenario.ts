import { createHash, randomBytes } from "node:crypto";
import { constants as flags } from "node:fs";
import fs from "node:fs/promises";
import { createConnection } from "node:net";
import path from "node:path";
import { createQaScriptEvidenceWriter } from "../../../test/e2e/qa-lab/runtime/script-evidence.js";
import {
  parseQaProducerOptions,
  type QaProducerOptions,
} from "../../../test/e2e/qa-lab/runtime/script-options.js";
import { isDirectRunUrl } from "../../lib/direct-run.mjs";

const id = "cloud-worker-settled-owner-answer";
const selector = "src/worker/worker.fresh-owner-settled-answer.test.ts";
const sourcePin = "e033ae5c1b813ddfb172e321def784129d4bc927";

type Exit = 0 | 1 | 2;
type JoinedTarget = {
  outputDir: string;
  selector: string;
  sourcePin: string;
  invocationId: string;
  targetId: string;
  releaseRef: string;
  jobId: string;
  releaseSha256: string;
  coordinatorPid: number;
  coordinatorWait: number;
  terminalSha256: string;
};

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function receiveJoined(repoRoot: string, outputDir: string): Promise<JoinedTarget> {
  // These are rendezvous coordinates for the single QA child, never placement credentials.
  const channel = process.env.OPENCLAW_FWA_ONCE;
  const invocationId = process.env.OPENCLAW_FWA_INVOCATION;
  const tie = process.env.OPENCLAW_FWA_TIE;
  if (
    !channel ||
    !/^\/tmp\/oc-fwa-once-[a-zA-Z0-9_-]+\/occurrence\.sock$/u.test(channel) ||
    !invocationId ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(invocationId) ||
    !tie ||
    !/^[0-9a-f]{64}$/u.test(tie)
  ) {
    throw new Error("No enclosing settled-owner bootstrap");
  }
  const dir = path.dirname(channel);
  const mode = await fs.lstat(dir);
  if (
    (await fs.realpath(dir)) !== dir ||
    !mode.isDirectory() ||
    mode.uid !== process.getuid?.() ||
    (mode.mode & 0o077) !== 0 ||
    !(await fs.lstat(channel)).isSocket()
  ) {
    throw new Error("Invalid one-use rendezvous");
  }
  const challenge = randomBytes(16).toString("hex");
  const request = {
    invocationId,
    tie,
    challenge,
    pid: process.pid,
    toolingRoot: repoRoot,
    outputDir,
    scenarioId: id,
    selector,
  };
  const bytes = await new Promise<Buffer>((resolve, reject) => {
    const socket = createConnection({ path: channel });
    const chunks: Buffer[] = [];
    let length = 0;
    let ended = false;
    socket.once("connect", () => socket.write(JSON.stringify(request) + "\n"));
    socket.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > 8192) {
        socket.destroy(new Error("Oversized bootstrap receipt"));
      } else {
        chunks.push(chunk);
      }
    });
    socket.once("error", reject);
    socket.once("end", () => {
      ended = true;
      resolve(Buffer.concat(chunks));
    });
    socket.once("close", () => {
      if (!ended) {
        reject(new Error("Incomplete bootstrap return"));
      }
    });
    socket.setTimeout(2400000, () => socket.destroy(new Error("Missing bootstrap return")));
  });
  const response: unknown = JSON.parse(bytes.toString("utf8"));
  if (!object(response) || response.challenge !== challenge || !object(response.joined)) {
    throw new Error("No joined reply to this occurrence");
  }
  const r = response.joined;
  if (
    r.invocationId !== invocationId ||
    r.outputDir !== outputDir ||
    r.selector !== selector ||
    r.sourcePin !== sourcePin ||
    typeof r.jobId !== "string" ||
    !r.jobId ||
    typeof r.targetId !== "string" ||
    !r.targetId ||
    typeof r.releaseRef !== "string" ||
    !r.releaseRef ||
    typeof r.releaseSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(r.releaseSha256) ||
    typeof r.terminalSha256 !== "string" ||
    !/^[a-f0-9]{64}$/u.test(r.terminalSha256) ||
    typeof r.coordinatorPid !== "number" ||
    !Number.isSafeInteger(r.coordinatorPid) ||
    r.coordinatorPid <= 0 ||
    (r.coordinatorWait !== 0 && r.coordinatorWait !== 1 && r.coordinatorWait !== 2)
  ) {
    throw new Error("Bootstrap reply does not bind this occurrence");
  }
  return {
    invocationId,
    selector,
    outputDir,
    sourcePin,
    jobId: r.jobId,
    targetId: r.targetId,
    releaseRef: r.releaseRef,
    releaseSha256: r.releaseSha256,
    coordinatorPid: r.coordinatorPid,
    coordinatorWait: r.coordinatorWait,
    terminalSha256: r.terminalSha256,
  };
}

async function snapshotStreams(output: string, nonce: string, receipt: unknown): Promise<string[]> {
  const run = path.join(output, nonce);
  if (!object(receipt) || (await fs.realpath(run)) !== run) {
    throw new Error("Unbound stream root");
  }
  const root = await fs.open(run, flags.O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW);
  try {
    const anchored = `/proc/self/fd/${root.fd}`;
    const verified: Array<{ name: string; bytes: Buffer }> = [];
    for (const channel of ["stdout", "stderr"] as const) {
      const name = `test.${channel}.log`;
      const row = receipt[channel];
      const fd = await fs.open(
        path.join(anchored, name),
        flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK,
      );
      try {
        const st = await fd.stat();
        if (
          !st.isFile() ||
          st.nlink !== 1 ||
          !object(row) ||
          row.sensitiveLinesMasked !== 0 ||
          row.bytesObserved !== st.size ||
          row.bytesRetained !== st.size ||
          row.sha256Observed !== row.sha256Retained
        ) {
          throw new Error("Incomplete raw stream");
        }
        const bytes = await fd.readFile();
        if (
          bytes.length !== st.size ||
          createHash("sha256").update(bytes).digest("hex") !== row.sha256Observed
        ) {
          throw new Error("Raw stream and bound receipt disagree");
        }
        verified.push({ name, bytes });
      } finally {
        await fd.close();
      }
    }
    const dest = path.join(anchored, "verified-streams");
    await fs.mkdir(dest, { mode: 0o700 });
    const dir = await fs.open(dest, flags.O_RDONLY | flags.O_DIRECTORY | flags.O_NOFOLLOW);
    try {
      for (const { name, bytes } of verified) {
        await fs.writeFile(`/proc/self/fd/${dir.fd}/${name}`, bytes, { flag: "wx", mode: 0o400 });
      }
      const actual = await dir.stat();
      const finalDir = path.join(run, "verified-streams");
      const linked = await fs.lstat(finalDir);
      if (
        (await fs.realpath(finalDir)) !== finalDir ||
        actual.ino !== linked.ino ||
        actual.dev !== linked.dev
      ) {
        throw new Error("Export directory changed");
      }
      return verified.map(({ name }) => path.join(nonce, "verified-streams", name));
    } finally {
      await dir.close();
    }
  } finally {
    await root.close();
  }
}

async function readTerminal(
  outputDir: string,
  nonce: string,
  joined: JoinedTarget,
): Promise<{ code: Exit; receipts: string[]; missingTerminal: boolean }> {
  if (
    joined.invocationId !== nonce ||
    !joined.targetId ||
    !joined.releaseRef ||
    !Number.isSafeInteger(joined.coordinatorWait) ||
    !/^[a-f0-9]{64}$/u.test(joined.terminalSha256)
  ) {
    throw new Error("Incomplete execution-owner receipt");
  }
  const terminal = path.join(outputDir, nonce, "coordinator-terminal.json");
  if ((await fs.realpath(terminal)) !== terminal || !(await fs.lstat(terminal)).isFile()) {
    throw new Error("Coordinator terminal is not an invocation-owned file");
  }
  const bytes = await fs.readFile(terminal);
  const result: unknown = JSON.parse(bytes.toString("utf8"));
  if (
    createHash("sha256").update(bytes).digest("hex") !== joined.terminalSha256 ||
    !object(result) ||
    result.nativeRunId !== nonce ||
    result.targetId !== joined.targetId ||
    result.releaseRef !== joined.releaseRef ||
    result.jobId !== joined.jobId ||
    result.releaseSha256 !== joined.releaseSha256 ||
    result.outputDir !== outputDir ||
    result.exitCode !== joined.coordinatorWait
  ) {
    throw new Error("Coordinator terminal and execution-owner receipt disagree");
  }
  const code = result.exitCode;
  if (code !== 0 && code !== 1 && code !== 2) {
    throw new Error("Unknown coordinator exit");
  }
  if (
    code === 0 &&
    !(
      result.outerGate === true &&
      result.installClosed === true &&
      result.oracleRun === true &&
      result.oracleExit === 0 &&
      object(result.oracleResult) &&
      result.oracleResult.exitCode === 0 &&
      result.oracleResult.status === "CONSISTENT_RECEIPTS_ONLY"
    )
  ) {
    throw new Error("Coordinator success lacks outer qualification or consistent receipts");
  }
  const receipts = [path.join(nonce, "coordinator-terminal.json")];
  if (!object(result.receiptHashes)) {
    throw new Error("Missing coordinator receipt bindings");
  }
  let streamReceipt: unknown;
  for (const name of [
    "invocation.json",
    "test-terminal.json",
    "test-streams.json",
    "worker-answer-runner.json",
    "worker-answer-observers.json",
    "oracle.stdout",
  ]) {
    const digest = result.receiptHashes[name];
    if (digest === undefined && code !== 0) {
      continue;
    }
    const file = path.join(outputDir, nonce, name);
    if ((await fs.realpath(file)) !== file) {
      throw new Error("Aliased receipt artifact");
    }
    const fd = await fs.open(file, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK);
    try {
      const st = await fd.stat();
      if (!st.isFile() || st.nlink !== 1) {
        throw new Error("Not a private regular receipt");
      }
      const raw = await fd.readFile();
      if (createHash("sha256").update(raw).digest("hex") !== digest) {
        throw new Error("Receipt artifact does not match the joined coordinator terminal");
      }
      if (name === "test-streams.json") {
        streamReceipt = JSON.parse(raw.toString("utf8"));
      }
    } finally {
      await fd.close();
    }
    receipts.push(path.join(nonce, name));
  }
  if (code === 0 || code === 1) {
    receipts.push(...(await snapshotStreams(outputDir, nonce, streamReceipt)));
  }
  const missingTerminal =
    code === 1 &&
    object(result.oracleResult) &&
    object(result.oracleResult.contradiction) &&
    result.oracleResult.contradiction.type === "missing-B-terminal" &&
    result.oracleResult.contradiction.invocationId === nonce &&
    result.oracleResult.contradiction.file === selector &&
    result.oracleResult.contradiction.rowCount === 0;
  return { code, receipts, missingTerminal };
}

export async function produceFreshWorkerAnswer(options: QaProducerOptions): Promise<Exit> {
  const { repoRoot, artifactBase } = options;
  const relative = path.relative(repoRoot, artifactBase);
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative) ||
    path.basename(artifactBase) !== id ||
    (await fs.realpath(repoRoot)) !== repoRoot ||
    (await fs.realpath(artifactBase)) !== artifactBase ||
    (await fs.readdir(artifactBase)).length !== 0
  ) {
    throw new Error("QA must allocate a fresh scenario directory in the tooling checkout");
  }
  const started = Date.now();
  const writer = createQaScriptEvidenceWriter({
    repoRoot,
    artifactBase,
    logFileName: "producer.log",
    providerMode: "mock-openai",
    primaryModel: "fixture-only",
    target: {
      id,
      title: "Chaos Claw — a settled worker hands off to a fresh owner",
      sourcePath: `qa/scenarios/runtime/${id}.yaml`,
      codeRefs: [selector, "scripts/qa/fresh-worker-answer/run-scenario.ts"],
      docsRefs: ["docs/help/testing/qa-runners.md"],
    },
  });

  let code: Exit = 2;
  let details =
    "No joined verdict from the bootstrap for this occurrence; execution is unqualified.";
  const artifacts: Array<{ filePath: string; kind: string }> = [];
  try {
    const joined = await receiveJoined(repoRoot, artifactBase);
    const result = await readTerminal(artifactBase, joined.invocationId, joined);
    await fs.writeFile(
      path.join(artifactBase, "placement-receipt.json"),
      JSON.stringify(joined) + "\n",
      { flag: "wx", mode: 0o600 },
    );
    artifacts.push(
      { filePath: "request.json", kind: "invocation" },
      { filePath: "adapter-wait.json", kind: "process-wait" },
      { filePath: "adapter-frame.bin", kind: "terminal-digest-frame" },
      { filePath: "placement-receipt.json", kind: "execution-receipt" },
      ...result.receipts.map((filePath) => ({
        filePath,
        kind: filePath.endsWith("/test.stdout.log")
          ? "launcher-stdout"
          : filePath.endsWith("/test.stderr.log")
            ? "launcher-stderr"
            : "receipt",
      })),
    );
    code = result.code;
    details =
      code === 0
        ? "Isolated settled-owner run, durable observations and cleanup qualified."
        : code === 1
          ? result.missingTerminal
            ? "B completed, but its successful exact-key read returned no terminal row."
            : "Bound contradiction or observed execution failure."
          : "The released attempt did not establish every required observation.";
  } catch {
    // Never turn a denied admission, signal, incomplete pipe or stale file into a test verdict.
  }
  writer.appendLog(`producerExit=${code}; ${details}\n`);
  await writer.write({
    artifacts,
    details,
    durationMs: Math.max(1, Date.now() - started),
    status: code === 0 ? "pass" : code === 1 ? "fail" : "blocked",
  });
  return code;
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  produceFreshWorkerAnswer(parseQaProducerOptions(process.argv.slice(2))).then(
    (exit) => {
      process.exitCode = exit;
    },
    () => {
      process.stderr.write("Unable to publish fresh settled-owner producer evidence.\n");
      process.exitCode = 2;
    },
  );
}
