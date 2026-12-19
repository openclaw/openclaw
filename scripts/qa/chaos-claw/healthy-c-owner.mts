import { createHash, randomUUID } from "node:crypto";
import { constants, fstatSync } from "node:fs";
import { mkdir, open, readFile, realpath, stat, statfs } from "node:fs/promises";
import path from "node:path";
import type { Duplex } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, type Browser, type WebSocket as PageSocket } from "playwright";
import { authenticateControlUi } from "../../../extensions/qa-lab/src/control-ui-gateway.e2e.test-support.ts";
import {
  createQaGatewayChild,
  type QaHealthyChildSnapshot,
} from "../../../extensions/qa-lab/src/gateway-child.ts";
import {
  extractAllUserTexts,
  extractUserTurnTexts,
  extractLastUserText,
  normalizeResponsesInput,
} from "../../../extensions/qa-lab/src/providers/mock-openai/mock-openai-input.ts";
import { startQaProviderServer } from "../../../extensions/qa-lab/src/providers/server-runtime.ts";
import { prepareSystemPrompt } from "../../../packages/ai/src/utils/system-prompt-cache-boundary.ts";
import { stableStringify } from "../../../packages/normalization-core/src/stable-stringify.ts";
import { resolveUserTimezone } from "../../../src/agents/date-time.ts";
import { normalizeCurrentPromptTextForLlmBoundary } from "../../../src/agents/embedded-agent-runner/run/attempt-llm-boundary.ts";
import { parseSystemPromptRouteKey } from "../../../src/agents/embedded-agent-runner/session-prompt-state.ts";
import { readTranscriptIdentityByEventId } from "../../../src/config/sessions/session-accessor.sqlite-read.ts";
import { readTranscriptEventAtSeqInTransaction } from "../../../src/config/sessions/session-accessor.sqlite-transcript-metadata-read.ts";
import { readActiveTranscriptPathInTransaction } from "../../../src/config/sessions/session-accessor.sqlite-transcript-parent.ts";
import { buildControlUiSessionEntryUrl } from "../../../src/gateway/control-ui-session-entry-path.ts";
import { sr01EnvelopeDigest } from "../../../src/infra/sqlite-append-witness.ts";
import {
  isUserMessage,
  readModelPromptProjection,
} from "../../../src/sessions/user-turn-transcript.message.ts";
import {
  isOpenClawAgentDatabasePathCurrent,
  readOpenClawAgentDatabaseIdentity,
} from "../../../src/state/openclaw-agent-db-identity.ts";
import { withFreshOpenClawAgentDatabaseReadOnly } from "../../../src/state/openclaw-agent-db-readonly-open.ts";
import { resolveOpenClawAgentSqlitePath } from "../../../src/state/openclaw-agent-db.paths.ts";
import { waitForControlUiGatewayReady } from "../../../ui/src/test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../../../ui/src/test-helpers/control-ui-e2e-session-urls.ts";
import { continueAfterVerifiedC, type Nomination } from "./healthy-storage-nomination.ts";
import { watchChatSocket } from "./mounted-chat.ts";
import { runMountedControlTurn } from "./mounted-control-turn.ts";
import { captureStorage } from "./storage-fresh-reader.ts";
import {
  defer,
  wire as answerWire,
  knownAnswerRefusal,
  type Frame,
} from "./storage-gateway-wire.ts";

// The external owner verifies checkout ancestry and tracked source hashes before this process starts.
const hash = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const obj = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);
const id = (x: unknown): x is string =>
  typeof x === "string" && /^[A-Za-z0-9_:.|-]{1,256}$/.test(x);
export class BaselineGap extends Error {}
// Only fixed labels leave the guest. Playwright messages can include URLs, credentials and page content.
function browserErrorClass(error: unknown) {
  if (!(error instanceof Error)) return "unknown";
  const message = error.message.slice(0, 16384);
  if (
    /user namespace|CLONE_NEWUSER|namespace sandbox|zygote_host_impl_linux|No usable sandbox|sandboxing failed|cannot start.*sandbox|failed to move to new namespace/i.test(
      message,
    )
  )
    return "sandbox-error";
  if (/ENOSPC|no space left/i.test(message)) return "disk-full";
  if (/ENOMEM|out of memory|cannot allocate memory/i.test(message)) return "memory-error";
  if (/ERR_MODULE_NOT_FOUND|cannot find (?:package|module)/i.test(message)) return "module-error";
  if (
    /error while loading shared libraries|missing dependencies|host system is missing/i.test(
      message,
    )
  )
    return "library-error";
  if (/executable doesn't exist|ENOENT/i.test(message)) return "missing-file";
  if (/EACCES|EPERM|permission denied/i.test(message)) return "permission-error";
  if (error.name === "TimeoutError" || /timeout .*exceeded/i.test(message)) return "timeout";
  if (
    /browser has been closed|target closed|browser closed|context or browser has been closed/i.test(
      message,
    )
  )
    return "closed";
  if (/net::ERR_/i.test(message)) return "navigation-error";
  return "unclassified";
}
function need(x: unknown, code: string): asserts x {
  if (!x) throw new BaselineGap(code);
}
async function directory(v: string | undefined) {
  need(
    v && path.isAbsolute(v) && v === (await realpath(v)) && (await stat(v)).isDirectory(),
    "directory",
  );
  return v;
}

// Only the supervisor owns stdin. One bounded ASCII frame; nothing here can issue a send or fault.
type InspectedFrame = Readonly<{
  reportSha256: string;
  nominationSha256: string;
  fsid: string;
  nomination: unknown;
  frameSha256: string;
}>;
function supervisorInput(abort: AbortSignal, stop: () => void) {
  const input = process.stdin;
  let phase: "idle" | "writer" | "between" | "live" | "eof" | "done" | "failed" = "idle";
  let digest = "",
    buf = "",
    endNs = 0n,
    failure: BaselineGap | undefined,
    parsed: InspectedFrame | undefined;
  const verified = defer<void>(),
    closed = defer<InspectedFrame>();
  function fail(label: string) {
    if (phase === "done" || failure) return;
    failure = new BaselineGap(label);
    phase = "failed";
    verified.reject(failure);
    closed.reject(failure);
    stop();
  }
  const lost = () => fail("live-supervisor-lost");
  const cancelled = () => fail("live-supervisor-cut");
  function fresh() {
    if (failure) throw failure;
    need(!abort.aborted && process.hrtime.bigint() < endNs, "live-supervisor-cut");
  }
  function data(chunk: Buffer) {
    if (phase !== "writer" && phase !== "live") return fail("unsolicited-supervisor-input");
    const cap = phase === "writer" ? 128 : 4096;
    if (!Buffer.isBuffer(chunk) || buf.length + chunk.length > cap)
      return fail("live-frame-size-or-extra");
    buf += chunk.toString("latin1");
    if (!buf.includes("\n")) return;
    if (buf.indexOf("\n") !== buf.length - 1) return fail("live-frame-size-or-extra");
    try {
      fresh();
    } catch {
      return fail("live-supervisor-cut");
    }
    if (phase === "writer") {
      if (buf !== "CC_WRITER_VERIFIED_V1 " + digest + "\n")
        return fail("writer-verification-mismatch");
      phase = "between";
      buf = "";
      verified.resolve();
      return;
    }
    const v2 = "CC_HEALTHY_LIVE_DECISION_V2 " + digest + " ";
    if (buf === v2 + "STOP\n" || buf === "CC_HEALTHY_LIVE_DECISION_V1 " + digest + " STOP\n")
      return fail("live-stopped");
    if (!buf.startsWith(v2)) return fail("live-frame");
    const m =
      /^INSPECTED_CLOSE ([a-f0-9]{64}) ([a-f0-9]{64}) ([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}) ([A-Za-z0-9_-]+)$/.exec(
        buf.slice(v2.length, -1),
      );
    if (!m) return fail("live-frame-fields");
    try {
      const bytes = Buffer.from(m[4]!, "base64url");
      if (!bytes.length || bytes.length > 2816 || bytes.toString("base64url") !== m[4])
        return fail("live-frame-payload");
      const raw = bytes.toString("latin1");
      if (!/^[\x20-\x7e]+$/.test(raw)) return fail("live-frame-ascii");
      const nomination: unknown = JSON.parse(raw);
      if (!obj(nomination) || JSON.stringify(nomination) !== raw)
        return fail("live-frame-nomination");
      parsed = {
        reportSha256: m[1]!,
        nominationSha256: m[2]!,
        fsid: m[3]!,
        nomination,
        frameSha256: hash(buf),
      };
      phase = "eof";
      buf = "";
    } catch {
      fail("live-frame-json");
    }
  }
  function end() {
    if (phase !== "eof" || !parsed) return lost();
    try {
      fresh();
    } catch {
      return fail("live-supervisor-cut");
    }
    phase = "done";
    closed.resolve(parsed);
  }
  const detach = () => {
    input.off("data", data).off("end", end).off("close", lost).off("error", lost);
    abort.removeEventListener("abort", cancelled);
    input.pause();
  };
  input.on("data", data).once("end", end).once("close", lost).once("error", lost);
  abort.addEventListener("abort", cancelled, { once: true });
  input.resume();
  if (input.readableEnded || input.destroyed || abort.aborted) lost();
  function announce(label: string, sha: string, limit: bigint) {
    digest = sha;
    endNs = limit;
    fresh();
    need(/^[a-f0-9]{64}$/.test(sha) && buf === "", "supervisor-announcement");
    process.stdout.write(label + " " + sha + "\n", (err) => {
      if (err) lost();
    });
  }
  return {
    async verifyWriter(sha: string, limit: bigint) {
      if (failure) throw failure;
      need(phase === "idle", "writer-verification-reused");
      phase = "writer";
      const left = limit - process.hrtime.bigint();
      need(left > 0n, "writer-verification-deadline");
      const timer = setTimeout(
        () => fail("writer-verification-deadline"),
        Number((left + 999999n) / 1000000n),
      );
      try {
        announce("CC_WRITER_READY_V1", sha, limit);
        await verified.promise;
        fresh();
        return process.hrtime.bigint().toString();
      } finally {
        clearTimeout(timer);
      }
    },
    beforeClick() {
      fresh();
      need(phase === "between", "writer-not-verified");
    },
    async inspect(sha: string, limit: bigint) {
      if (failure) throw failure;
      need(phase === "between", "invalid-live-boundary");
      phase = "live";
      announce("CC_HEALTHY_LIVE_READY_V1", sha, limit);
      return await closed.promise;
    },
    failure: () => failure,
    detach,
  };
}

async function gatewayStartTicks(pid: number) {
  const value = await readFile(`/proc/${pid}/stat`, "utf8");
  const fields = value.slice(value.lastIndexOf(")") + 2).split(" ");
  need(
    value.startsWith(pid + " (") &&
      !["X", "Z", "x"].includes(fields[0]) &&
      /^[1-9][0-9]*$/.test(fields[19] ?? ""),
    "live-process-identity",
  );
  return fields[19]!;
}

export async function runMountedCOnly() {
  const workMs = 160_000;
  // Sample the cross-process monotonic clock first: this cutoff is no later than the existing work cut.
  const armEndNs = process.hrtime.bigint() + BigInt(workMs) * 1_000_000n;
  const begun = performance.now(),
    deadline = begun + workMs;
  need(
    process.platform === "linux" && process.getuid && process.getuid() !== 0,
    "nonroot-linux-required",
  );
  const pin = process.env.CC_HEAD;
  need(typeof pin === "string" && /^[a-f0-9]{40}$/.test(pin), "missing-external-source-pin");
  const attempt = process.env.CC_ATTEMPT;
  need(attempt && /^cbx_[0-9a-f]{12}$/.test(attempt), "attempt");
  const live = process.env.CC_LIVE_CHECKPOINT === "1";
  need(process.env.CC_LIVE_CHECKPOINT === undefined || live, "live-mode");
  const witness = process.env.CC_HEALTHY_ANSWER_WITNESS === "1";
  need(
    process.env.CC_HEALTHY_ANSWER_WITNESS === undefined || (witness && live),
    "answer-witness-mode",
  );
  need(live && witness, "c-only-requires-live-writer");
  if (live) {
    for (const fd of [0, 1]) {
      const f = fstatSync(fd);
      need(f.isFIFO() || f.isSocket(), "live-private-pipes-required");
    }
  }
  type CloseDecision = Readonly<{
    decision: "INSPECTED_CLOSE";
    admittedMenu: readonly [];
    nomination: Nomination;
  }>;
  let observedClose: CloseDecision | undefined;
  let completed:
    | (CloseDecision & Readonly<{ terminalSha256: string; joinedSha256: string }>)
    | undefined;
  let liveJoin: { readySha256: string; reportSha256: string; joinedSha256: string } | undefined;
  const state = await directory(process.env.CC_STATE),
    evidence = await directory(process.env.CC_EVIDENCE);
  const stateDev = (await stat(state, { bigint: true })).dev,
    evidenceDev = (await stat(evidence, { bigint: true })).dev;
  need(
    BigInt.asUintN(32, (await statfs(state, { bigint: true })).type) === 0x9123683en &&
      stateDev !== evidenceDev,
    "separate-btrfs-and-evidence-required",
  );
  const root = await realpath(process.cwd()),
    entry = path.join(root, "dist/index.js");
  need(
    (await stat(entry)).isFile() &&
      (await stat(path.join(root, "dist/control-ui/index.html"))).isFile(),
    "prepared-dist-required",
  );
  const dir = path.join(evidence, "one-chat-" + attempt);
  await mkdir(dir, { mode: 0o700 }); // never reuse another invocation's receipts
  async function saveBytes(name: string, bytes: Buffer) {
    const f = await open(path.join(dir, name), "wx", 0o600);
    try {
      await f.writeFile(bytes);
      await f.sync();
    } finally {
      await f.close();
    }
    const d = await open(dir, "r");
    try {
      await d.sync();
    } finally {
      await d.close();
    }
    return createHash("sha256").update(bytes).digest("hex");
  }
  const save = (name: string, value: unknown) =>
    saveBytes(name, Buffer.from(JSON.stringify(value) + "\n"));
  const abort = new AbortController();
  let stoppedAt: number | undefined;
  let cancelled = false;
  const stop = () => {
    stoppedAt ??= performance.now();
    abort.abort();
  };
  const alarm = setTimeout(stop, Math.max(1, deadline - performance.now()));
  const revoke = () => {
    cancelled = true;
    stop();
  };
  // Opt-in private control transport: a broken pipe must enter the same cancellation/cleanup path.
  if (live) {
    process.stdout.on("error", revoke);
    // stdin has just one owner for both digest verification and the later V2 reply.
  }
  process.on("SIGTERM", revoke);
  process.on("SIGINT", revoke);
  const left = () => {
    abort.signal.throwIfAborted();
    const n = Math.floor(deadline - performance.now());
    need(n > 0, "work-cut");
    return n;
  };
  function work<T>(p: Promise<T>): Promise<T> {
    // The owner retains pending acquisitions for cleanup even if this observation is cut.
    return new Promise((resolve, reject) => {
      const off = () => reject(new Error("work-cut"));
      abort.signal.addEventListener("abort", off, { once: true });
      p.then(resolve, reject).finally(() => abort.signal.removeEventListener("abort", off));
      if (abort.signal.aborted) off();
    });
  }
  const nonce = randomUUID();
  const answer = "CC-CHAT-" + nonce,
    prompt = "For this marker reply exactly: " + answer;
  const key = "agent:qa:dashboard:" + nonce;
  const model = "mock-openai/gpt-5.6-luna",
    owner = createQaGatewayChild();
  let mockP: ReturnType<typeof startQaProviderServer> | undefined,
    browserP: Promise<Browser> | undefined;
  let detach: (() => void) | undefined,
    phase = "setup",
    problem: string | undefined;
  let reason: string | undefined,
    proof: string | undefined,
    gatewayStarted = false,
    closed = false;
  const cleanup: Record<string, string> = {};
  let registeredChild: (() => QaHealthyChildSnapshot) | undefined;
  function registerChild(snapshot: () => QaHealthyChildSnapshot) {
    need(!registeredChild, "writer-child-already-registered");
    registeredChild = snapshot;
  }
  function childReceipt() {
    const r = registeredChild?.();
    if (!r) return { registered: false };
    const { nativeError, ...fields } = r;
    // Preserve the Error object at the owner. Export only a bounded system error code, never argv/paths.
    const errno: unknown = (nativeError as NodeJS.ErrnoException | null)?.code;
    return {
      registered: true,
      ...fields,
      nativeError:
        nativeError === null
          ? null
          : {
              observed: true,
              code: typeof errno === "string" && /^E[A-Z0-9_]{1,32}$/.test(errno) ? errno : null,
            },
    };
  }
  let clickState = "not-attempted";
  let counts = () => ({ sends: 0, ordinary: 0, selected: 0, replies: 0, terminals: 0, gaps: 0 });
  let verdictCut: ReturnType<typeof counts> | undefined;
  const armAck = defer<Frame>(),
    sealAck = defer<Frame>();
  const writerRows: Frame[] = [];
  let peer: ReturnType<typeof answerWire> | undefined, pipePid: number | undefined;
  let linkState: "new" | "attached" | "arming" | "armed" | "sealing" | "sealed" | "lost" = "new";
  let peerFailure: Readonly<{ code: string; phase: string; linkState: string }> | undefined;
  function rejectPeer(code: string) {
    peerFailure ??= Object.freeze({ code, phase, linkState });
    linkState = "lost";
    const why = new BaselineGap("answer-peer-" + peerFailure.code);
    armAck.reject(why);
    sealAck.reject(why);
  }
  const firstPeerFailure = () => peerFailure;
  function attachAnswer(pid: number, pipe: Duplex) {
    need(!peer && linkState === "new", "answer-peer-reused");
    pipePid = pid;
    linkState = "attached";
    peer = answerWire(
      pipe,
      attempt!,
      (m) => {
        if (
          m.kind === "refused" &&
          m.pid === pipePid &&
          knownAnswerRefusal(m.code) &&
          ((m.stage === "bootstrap" &&
            (linkState === "attached" || linkState === "arming") &&
            m.code.startsWith("bootstrap-")) ||
            (m.stage === "arm" && linkState === "arming" && m.code.startsWith("arm-")))
        ) {
          rejectPeer(m.code);
          return;
        }
        if (linkState === "arming" && m.kind === "armed" && m.pid === pipePid) {
          linkState = "armed";
          armAck.resolve(m);
        } else if (
          linkState === "sealing" &&
          m.kind === "row" &&
          obj(m.row) &&
          m.row.attempt === attempt &&
          m.row.seq === writerRows.length &&
          writerRows.length < 32
        ) {
          const allowed = new Set([
            "kind",
            "attempt",
            "source",
            "seq",
            "monoNs",
            "role",
            "boot",
            "pidNs",
            "mountNs",
            "pid",
            "processBirth",
            "tid",
            "taskBirth",
            "nodeThreadId",
            "turn",
            "session",
            "run",
            "event",
            "command",
            "digest",
            "actor",
            "request",
            "key",
            "mainFile",
            "readySlot",
            "operation",
            "messageDigest",
            "transaction",
            "generation",
            "openedRole",
            "appended",
            "loNs",
            "hiNs",
            "nativeSlot",
            "installed",
            "bad",
            "executeReturned",
            "outcome",
          ]);
          need(
            Object.entries(m.row).every(
              ([k, v]) =>
                allowed.has(k) &&
                ((typeof v === "number" && Number.isSafeInteger(v)) ||
                  (typeof v === "string" && /^[a-zA-Z0-9_:\[\]-]{1,128}$/.test(v))),
            ),
            "unexpected-answer-slot",
          );
          writerRows.push(m.row);
        } else if (
          linkState === "sealing" &&
          m.kind === "sealed" &&
          m.complete === true &&
          m.count === writerRows.length &&
          m.digest === hash(JSON.stringify(writerRows))
        ) {
          linkState = "sealed";
          sealAck.resolve(m);
        } else throw new BaselineGap("answer-peer-order");
      },
      (reason) => rejectPeer(reason),
    );
  }
  let channel: ReturnType<typeof supervisorInput> | undefined;
  let verifiedWriterArm: { sha256: string; verifiedNs: string } | undefined;
  let captureComplete = () => false;
  let browserStep = "not-started",
    browserStarted = false;
  let browserFailure: { step: string; category: string; acquired: boolean } | undefined;
  try {
    channel = supervisorInput(abort.signal, stop);
    left();
    mockP = startQaProviderServer("mock-openai", {
      host: "127.0.0.1",
      port: 0,
      modelRefs: [model],
    });
    const mock = await work(mockP);
    need(mock && new URL(mock.baseUrl).hostname === "127.0.0.1", "mock-origin");
    phase = "gateway";
    left();
    const gateway = await work(
      owner.start({
        repoRoot: root,
        command: {
          executablePath: process.execPath,
          argsPrefix: [entry],
          cwd: root,
          tempParentDir: state,
        },
        transportBaseUrl: "http://127.0.0.1",
        providerMode: "mock-openai",
        providerBaseUrl: mock.baseUrl + "/v1",
        ...(witness && {
          healthyAnswer: {
            attempt,
            key,
            digest: hash(answer),
            registered: registerChild,
            attach: attachAnswer,
          },
        }),
        primaryModel: model,
        alternateModel: model,
        forcedRuntime: "openclaw",
        runtimeSelection: "configured",
        controlUiEnabled: true,
        mutateConfig: (cfg) => ({
          ...cfg,
          cron: { ...cfg.cron, enabled: false },
          tools: { ...cfg.tools, deny: ["*"], codeMode: false, toolSearch: false },
          plugins: { ...cfg.plugins, slots: { ...cfg.plugins?.slots, memory: "none" } },
          memory: { ...cfg.memory, search: { ...cfg.memory?.search, enabled: false } },
          agents: {
            ...cfg.agents,
            entries: {
              ...cfg.agents?.entries,
              qa: { ...cfg.agents?.entries?.qa, tools: { deny: ["*"] } },
            },
          },
        }),
      }),
    );
    gatewayStarted = true;
    const pid = gateway.pid,
      temp = await realpath(gateway.tempRoot);
    need(
      pid && path.dirname(temp) === state && new URL(gateway.baseUrl).hostname === "127.0.0.1",
      "gateway-scope",
    );
    const originalBoot = gateway.evidenceIdentity?.bootSequence;
    const originalTicks = live ? await work(gatewayStartTicks(pid)) : undefined;
    if (live) need(Number.isSafeInteger(originalBoot) && originalBoot! >= 0, "live-original-boot");
    phase = "empty-session";
    const created = await work(
      gateway.call(
        "sessions.create",
        { key, agentId: "qa", label: "One chat baseline" },
        { timeoutMs: left() },
      ),
    );
    need(
      obj(created) &&
        created.ok === true &&
        created.key === key &&
        id(created.sessionId) &&
        created.runStarted === false,
      "empty-session-not-created",
    );
    const session = created.sessionId;
    const db = resolveOpenClawAgentSqlitePath({ agentId: "qa", env: gateway.runtimeEnv });
    need(
      db === path.join(temp, "state/agents/qa/agent/openclaw-agent.sqlite") &&
        (await realpath(db)) === db,
      "db-path",
    );
    const st = await stat(db, { bigint: true });
    need(
      st.isFile() &&
        st.dev === stateDev &&
        BigInt.asUintN(32, (await statfs(db, { bigint: true })).type) === 0x9123683en,
      "db-placement",
    );
    const mainFile = String(st.dev) + ":" + String(st.ino);
    const selected = { attempt, agent: "qa", key, physical: session, path: db, mainFile };
    phase = "browser";
    browserStep = "launch";
    left();
    browserP = chromium.launch({
      channel: "chrome",
      headless: true,
      chromiumSandbox: true,
      timeout: Math.min(left(), 20_000),
    });
    const browser = await work(browserP);
    browserStarted = true;
    browserStep = "context";
    const context = await work(browser.newContext({ locale: "en-US", serviceWorkers: "block" }));
    const origin = new URL(gateway.baseUrl).origin;
    browserStep = "request-routing";
    await work(
      context.route(/^https?:\/\//, (route) =>
        new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
      ),
    );
    browserStep = "new-page";
    const page = await work(context.newPage());
    const markers = {
      C: { input: prompt, answer },
      F: { input: "unused-F-input", answer: "unused-F-answer" },
      R: { input: "unused-R-input", answer: "unused-R-answer" },
    };
    type Fact = Parameters<Parameters<typeof watchChatSocket>[5]>[2];
    const wire: Array<{ epoch: number; fact: Fact }> = [];
    // Independent unfiltered framesent census on every WebSocket of this page.
    // Count the method BEFORE testing origin, RPC, destination, deliver, intent, content or session.
    let total = 0,
      ordinary = 0,
      gaps = 0;
    let observed:
      | { rpc: string; run: string; key: string; session: string; inputDigest: string }
      | undefined;
    const unlisten: Array<() => void> = [];
    const anySocket = (ws: PageSocket) => {
      const frame = ({ payload }: { payload: string | Buffer }) => {
        let q: unknown;
        try {
          q = JSON.parse(typeof payload === "string" ? payload : payload.toString("utf8"));
        } catch {
          gaps++;
          return;
        }
        if (!obj(q) || q.method !== "chat.send") return;
        total++;
        const p = q.params;
        if (
          q.type !== "req" ||
          !id(q.id) ||
          new URL(ws.url()).href !== new URL(gateway.wsUrl).href ||
          !obj(p) ||
          p.sessionKey !== key ||
          p.sessionId !== session ||
          p.deliver !== false ||
          Object.hasOwn(p, "intent") ||
          !id(p.idempotencyKey) ||
          p.message !== prompt ||
          (p.attachments !== undefined &&
            !(Array.isArray(p.attachments) && p.attachments.length === 0))
        )
          return;
        ordinary++;
        if (ordinary === 1)
          observed = {
            rpc: q.id,
            run: p.idempotencyKey,
            key: p.sessionKey as string,
            session: p.sessionId as string,
            inputDigest: hash(p.message as string),
          };
      };
      ws.on("framesent", frame);
      unlisten.push(() => {
        ws.off("framesent", frame);
      });
    };
    page.on("websocket", anySocket);
    counts = () => ({
      sends: total,
      ordinary,
      gaps,
      selected: wire.filter((r) => r.fact.kind === "send").length,
      replies: wire.filter((r) => r.fact.kind === "reply").length,
      terminals: wire.filter(
        (r) =>
          r.fact.kind === "event" &&
          !r.fact.event.yielded &&
          ["final", "error", "aborted"].includes(r.fact.event.state),
      ).length,
    });
    const final = Promise.withResolvers<void>();
    let overflow = false;
    captureComplete = () =>
      !overflow &&
      gaps === 0 &&
      wire.filter((r) => r.fact.kind === "open").length === 1 &&
      !wire.some(
        (r) =>
          r.fact.kind === "capture-gap" ||
          r.fact.kind === "abort-request" ||
          r.fact.kind === "abort-reply" ||
          (r.fact.kind === "event" &&
            (r.fact.event.state === "error" || r.fact.event.state === "aborted")),
      );
    browserStep = "observer";
    detach = () => {
      page.off("websocket", anySocket);
      for (const off of unlisten) off();
    };
    const detachSelected = watchChatSocket(
      page,
      gateway.wsUrl,
      key,
      session,
      markers,
      (epoch, _at, fact) => {
        if (fact.kind === "event" && fact.event.state === "delta") return;
        if (wire.length < 64) wire.push({ epoch, fact });
        else overflow = true;
        if (
          fact.kind === "event" &&
          !fact.event.yielded &&
          ["final", "error", "aborted"].includes(fact.event.state)
        )
          final.resolve();
      },
    );
    const detachCensus = detach;
    detach = () => {
      detachSelected();
      detachCensus();
    };
    browserStep = "ui-auth";
    await work(authenticateControlUi(page, gateway));
    browserStep = "navigate";
    // The canonical chat URL is the public document; open the private app through session entry.
    const chatUrl = new URL(controlUiSessionUrl(origin, key));
    const entryUrl = new URL(buildControlUiSessionEntryUrl(chatUrl.pathname, ""), chatUrl);
    const response = await work(
      page.goto(entryUrl.href, {
        waitUntil: "domcontentloaded",
        timeout: Math.min(left(), 30_000),
      }),
    );
    need(response, "ui-document-no-response");
    need(new URL(response.url()).origin === origin, "ui-document-wrong-origin");
    need(response.status() === 200, `ui-document-http-${response.status()}`);
    need((await work(page.locator("openclaw-app").count())) === 1, "ui-document-not-app");
    const uiEnd = Math.min(deadline, performance.now() + 35_000);
    const uiLeft = () => {
      const ms = Math.floor(Math.min(left(), uiEnd - performance.now()));
      need(ms > 0, "ui-ready-cut");
      return ms;
    };
    browserStep = "gateway-ready";
    await work(waitForControlUiGatewayReady(page, uiLeft()));
    browserStep = "session-ready";
    const ready = await work(
      page.waitForFunction(
        (expected) => {
          const ui = window.openclawControlUi?.snapshot();
          return (
            ui?.gatewayPhase === "connected" && ui.routeReady === true && ui.sessionKey === expected
          );
        },
        key,
        { timeout: uiLeft() },
      ),
    );
    await work(ready.dispose());
    browserStep = "composer-visible";
    const pane = page.locator('section.chat[data-chat-session-key="' + key + '"]:visible');
    const box = pane.locator(".agent-chat__composer-combobox textarea");
    await work(box.waitFor({ state: "visible", timeout: uiLeft() }));
    browserStep = "composer-empty";
    need((await work(box.inputValue())) === "", "draft-not-empty");
    const mockRead = async (suffix: string): Promise<unknown> => {
      const res = await work(
        fetch(new URL(suffix, mock.baseUrl), { signal: abort.signal, redirect: "error" }),
      );
      need(res.ok, "mock-ledger-http");
      return work(res.json());
    };
    phase = "provider-pristine";
    const cursor = await mockRead("/debug/request-cursor");
    need(
      obj(cursor) && Number.isSafeInteger(cursor.cursor) && cursor.cursor === 0,
      "non-pristine-provider",
    );
    phase = "composer-fill";
    const {
      prepared: { armRef, armTask, verifiedNs },
      dispatch: sendStartNs,
      terminal: { s, run, rpc, event, sendCut },
      rendered,
      answers,
      matching,
    } = await runMountedControlTurn({
      pane,
      key,
      prompt,
      answer,
      onlyAnswer: true,
      bound: work,
      sendMs: () => Math.min(left(), 10_000),
      answerMs: left,
      prepare: async () => {
        phase = "send-ready";
        need(
          total === 0 &&
            gaps === 0 &&
            !overflow &&
            wire.length === 1 &&
            wire[0].fact.kind === "open" &&
            wire[0].epoch === 1,
          "wire-not-pristine",
        );
        {
          need(
            peer &&
              pipePid === pid &&
              gateway.pid === pid &&
              (await work(gatewayStartTicks(pid))) === originalTicks,
            "no-owned-answer-peer",
          );
          const beforeArmFailure = firstPeerFailure();
          if (beforeArmFailure) throw new BaselineGap("answer-peer-" + beforeArmFailure.code);
          const armQuery = process.hrtime.bigint();
          need(armQuery < armEndNs, "late-pre-send-arm");
          linkState = "arming";
          try {
            await work(peer.send("arm", { session, mainFile, untilNs: armEndNs.toString() }));
          } catch (e) {
            const first = firstPeerFailure();
            if (first) throw new BaselineGap("answer-peer-" + first.code);
            if (abort.signal.aborted) throw e;
            rejectPeer("arm-send-failed");
            throw new BaselineGap("answer-peer-arm-send-failed");
          }
          const ack = await work(armAck.promise).catch((error: unknown) => {
            const first = firstPeerFailure();
            if (first) throw new BaselineGap("answer-peer-" + first.code);
            if (abort.signal.aborted || process.hrtime.bigint() >= armEndNs) {
              const code = cancelled ? "arm-wait-cancelled" : "arm-ack-unconfirmed";
              rejectPeer(code);
              throw new BaselineGap("answer-peer-" + code);
            }
            throw error;
          });
          need(process.hrtime.bigint() < armEndNs, "late-pre-send-arm");
          need(
            ack.untilNs === armEndNs.toString() &&
              typeof ack.firstCount === "number" &&
              Number.isSafeInteger(ack.firstCount) &&
              ack.firstCount >= 0 &&
              ack.firstCount < 0x40000000 &&
              ack.finalWord === 0 &&
              typeof ack.cutNs === "string" &&
              /^[1-9]\d{0,19}$/u.test(ack.cutNs) &&
              armQuery <= BigInt(ack.cutNs) &&
              BigInt(ack.cutNs) <= process.hrtime.bigint() &&
              BigInt(ack.cutNs) < armEndNs &&
              ack.session === session &&
              ack.key === key &&
              ack.mainFile === mainFile &&
              ack.digest === hash(answer) &&
              typeof ack.count === "number" &&
              Number.isInteger(ack.count) &&
              ack.count >= 2 &&
              ack.count < 32 &&
              id(ack.source) &&
              Number.isSafeInteger(ack.readySlot) &&
              Number(ack.readySlot) > 0 &&
              Number.isSafeInteger(ack.routeSlot) &&
              Number(ack.readySlot) < Number(ack.routeSlot) &&
              Number(ack.routeSlot) < ack.count &&
              typeof ack.prefix === "string" &&
              /^[a-f0-9]{64}$/.test(ack.prefix),
            "unbound-pre-send-arm",
          );
          need(
            typeof ack.tid === "number" &&
              Number.isSafeInteger(ack.tid) &&
              ack.tid > 0 &&
              ack.tid !== pid &&
              typeof ack.taskBirth === "string" &&
              /^[1-9]\d*$/.test(ack.taskBirth) &&
              typeof ack.nodeThreadId === "number" &&
              Number.isSafeInteger(ack.nodeThreadId) &&
              ack.nodeThreadId > 0 &&
              typeof originalTicks === "string" &&
              ack.processBirth === originalTicks &&
              typeof ack.boot === "string" &&
              /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(ack.boot) &&
              typeof ack.pidNs === "string" &&
              /^pid:\[\d+\]$/.test(ack.pidNs) &&
              typeof ack.mountNs === "string" &&
              /^mnt:\[\d+\]$/.test(ack.mountNs),
            "missing-ready-thread",
          );
          const armTask = Object.freeze({
            tid: ack.tid,
            taskBirth: ack.taskBirth,
            nodeThreadId: ack.nodeThreadId,
            processBirth: originalTicks,
            boot: ack.boot,
            pidNs: ack.pidNs,
            mountNs: ack.mountNs,
            source: ack.source,
            readySlot: Number(ack.readySlot),
            routeSlot: Number(ack.routeSlot),
            prefix: ack.prefix,
            count: ack.count,
          });
          const armRef = await work(
            save("writer-arm.json", {
              schema: "healthy-answer-arm-v1",
              attempt,
              pin,
              pid,
              processBirth: originalTicks,
              tid: armTask.tid,
              taskBirth: armTask.taskBirth,
              nodeThreadId: armTask.nodeThreadId,
              boot: armTask.boot,
              pidNs: armTask.pidNs,
              mountNs: armTask.mountNs,
              key,
              session,
              mainFile,
              source: ack.source,
              readySlot: ack.readySlot,
              routeSlot: ack.routeSlot,
              prefix: ack.prefix,
              count: ack.count,
              answerDigest: ack.digest,
              armQueryNs: armQuery.toString(),
              firstCount: ack.firstCount,
              finalWord: ack.finalWord,
              cutNs: ack.cutNs,
              armDeadlineNs: armEndNs.toString(),
              armedNs: process.hrtime.bigint().toString(),
            }),
          );
          need(channel && armRef, "writer-verification-unavailable");
          const verifiedNs = await channel.verifyWriter(armRef, armEndNs);
          need(
            BigInt(verifiedNs) < armEndNs &&
              total === 0 &&
              gateway.pid === pid &&
              (await work(gatewayStartTicks(pid))) === originalTicks,
            "send-before-arm",
          );
          verifiedWriterArm = { sha256: armRef, verifiedNs };
          return { armRef, armTask, verifiedNs };
        }
      },
      beforeDispatch: ({ armRef, verifiedNs }) => {
        const beforeClickFailure = firstPeerFailure();
        if (witness && beforeClickFailure)
          throw new BaselineGap("answer-peer-" + beforeClickFailure.code);
        if (witness) need(process.hrtime.bigint() < armEndNs, "late-pre-send-arm");
        need(
          channel &&
            armRef &&
            verifiedNs &&
            total === 0 &&
            !overflow &&
            gaps === 0 &&
            wire.length === 1 &&
            wire[0].fact.kind === "open" &&
            wire[0].epoch === 1 &&
            gateway.pid === pid,
          "preclick-drift",
        );
        channel.beforeClick();
        phase = "one-send";
        const at = process.hrtime.bigint();
        need(at < armEndNs, "late-pre-send-arm");
        clickState = "attempted";
        return at.toString();
      },
      returned: () => {
        clickState = "returned";
        phase = "terminal-frame";
      },
      terminal: async () => {
        await work(final.promise);
        const one = (kind: Fact["kind"]) => wire.filter((r) => r.fact.kind === kind);
        const sends = one("send"),
          replies = one("reply");
        const terminal = wire.filter(
          (r) =>
            r.fact.kind === "event" &&
            !r.fact.event.yielded &&
            ["final", "error", "aborted"].includes(r.fact.event.state),
        );
        const s = sends[0],
          ack = replies[0],
          t = terminal[0];
        need(
          sends.length === 1 &&
            replies.length === 1 &&
            terminal.length === 1 &&
            s.fact.kind === "send" &&
            ack.fact.kind === "reply" &&
            t.fact.kind === "event" &&
            s.epoch === 1 &&
            s.epoch === ack.epoch &&
            s.epoch === t.epoch &&
            s.fact.req.turn === "C" &&
            wire.indexOf(s) < wire.indexOf(ack) &&
            wire.indexOf(ack) < wire.indexOf(t) &&
            s.fact.req.sessionId === session &&
            s.fact.req.input === hash(prompt) &&
            ack.fact.req.rpc === s.fact.req.rpc &&
            ack.fact.req.key === s.fact.req.key &&
            ack.fact.reply.ok &&
            ack.fact.reply.status === "started" &&
            ack.fact.reply.run === s.fact.req.key &&
            t.fact.event.run === s.fact.req.key &&
            t.fact.event.state === "final" &&
            t.fact.event.answer === hash(answer),
          "wire-incomplete",
        );
        const run = s.fact.req.key,
          rpc = s.fact.req.rpc,
          event = t.fact.event;
        // TS cannot see the Playwright callback assign the captured record.
        const sendCut = observed as
          | { rpc: string; run: string; key: string; session: string; inputDigest: string }
          | undefined;
        need(
          sendCut &&
            counts().sends === 1 &&
            counts().ordinary === 1 &&
            gaps === 0 &&
            sendCut.rpc === rpc &&
            sendCut.run === run &&
            sendCut.key === key &&
            sendCut.session === session &&
            sendCut.inputDigest === s.fact.req.input &&
            sendCut.inputDigest === hash(prompt) &&
            event.sessionKey === key &&
            event.run === run,
          "unbound-ordinary-send",
        );
        return { s, run, rpc, event, sendCut };
      },
      rendering: () => {
        phase = "rendered-answer";
      },
    });
    need(
      rendered.text === answer &&
        (!event.entry || !rendered.entry || rendered.entry === event.entry),
      "render-mismatch",
    );
    phase = "fresh-database-read";
    const readPlan = {
      ...selected,
      control: {
        key: run,
        rpc: { id: rpc, key: run, run, session, inputTextSha256: sendCut.inputDigest },
        expectedAnswerTextSha256: hash(rendered.text),
      },
    };
    const readUntil = Math.min(deadline, performance.now() + 10_000);
    type Durable = Extract<ReturnType<typeof captureStorage>, { kind: "read" }>;
    function noContradiction(v: Durable) {
      const c = v.control,
        u = c.inputs[0],
        a = c.answers[0];
      need(
        v.session === session &&
          v.sessionKey === key &&
          v.mainFile === mainFile &&
          v.attempt === attempt &&
          c.key === run &&
          c.run === run &&
          c.rpcId === rpc &&
          c.inputKey === run + ":user" &&
          c.inputObservation === "single" &&
          c.answerObservation === "single" &&
          u &&
          a &&
          u.event !== a.event &&
          u.seq < a.seq &&
          u.matchesRpc === true &&
          u.onBranch &&
          u.textDigest === sendCut!.inputDigest &&
          a.onBranch &&
          a.matchesExpected === true &&
          a.storedRun === run &&
          a.textDigest === hash(answer) &&
          !v.runFailures.some((row) => row.run === run),
        "failed-or-mismatched-run",
      );
      // A brand new physical session permits only the two joined message events, on or off branch.
      need(
        v.census.length === 2 &&
          [u, a].every(
            (row, i) =>
              v.census.filter(
                (z) =>
                  z.event === row.event &&
                  z.seq === row.seq &&
                  z.onBranch &&
                  z.run === (row.storedRun ?? null) &&
                  (i === 0 ? z.key === c.inputKey : z.key === null || z.key !== c.inputKey),
              ).length === 1,
          ),
        "unexplained-message-census",
      );
      // In this schema a non-null consumed_event_id is the consumed receipt. The physical
      // state column is not required to spell "consumed"; see projectPendingInputReceipts.
      need(
        v.custody.length <= 1 &&
          c.pending.length === v.custody.length &&
          v.custody.every(
            (z, i) =>
              z.run === run &&
              z.requestKey === c.inputKey &&
              z.inputDigest === u.textDigest &&
              z.pointer === u.event &&
              c.pending[i].pointer === u.event &&
              c.pending[i].state === z.state,
          ),
        "unresolved-or-conflicting-custody",
      );
    }
    let snap = captureStorage(readPlan, "control");
    while (
      (snap.kind !== "read" || snap.coverage !== "observed" || snap.terminal.status !== "done") &&
      performance.now() < readUntil
    ) {
      need(
        snap.kind !== "read" ||
          (!snap.runFailures.some((z) => z.run === run) &&
            !(
              snap.terminal.lastRun === run &&
              ["failed", "killed", "timeout", "interrupted"].includes(snap.terminal.status ?? "")
            )),
        "contradictory-run-observed",
      );
      await work(
        sleep(Math.min(100, Math.max(1, readUntil - performance.now())), undefined, {
          signal: abort.signal,
        }),
      );
      left();
      snap = captureStorage(readPlan, "control");
    }
    if (snap.kind !== "read" || snap.coverage !== "observed" || snap.terminal.status !== "done") {
      await save("read-incomplete.json", { attempt, rpc, run, session, lastRead: snap });
    }
    need(
      snap.kind === "read" &&
        snap.coverage === "observed" &&
        snap.terminal.controlMatched &&
        snap.terminal.status === "done" &&
        snap.control.answers.length === 1 &&
        snap.control.answers[0].textDigest === hash(rendered.text) &&
        snap.control.answers[0].onBranch &&
        (!event.entry || event.entry === snap.control.answers[0].event) &&
        (!rendered.entry || rendered.entry === snap.control.answers[0].event) &&
        gateway.pid === pid,
      "durable-join-incomplete",
    );
    noContradiction(snap);
    need(performance.now() < readUntil, "durable-read-cut");
    need(
      (await work(answers.filter({ visible: true }).count())) === 1 &&
        (await work(matching.count())) === 1 &&
        (await work(matching.isVisible())),
      "render-no-longer-matches",
    );
    const lastDom = await work(
      matching.evaluate((el) => ({
        text: (el as HTMLElement).innerText,
        entry: el.closest<HTMLElement>(".chat-bubble")?.dataset.entryId ?? null,
      })),
    );
    need(
      lastDom.text === rendered.text &&
        (!lastDom.entry || lastDom.entry === snap.control.answers[0].event),
      "final-dom-db-mismatch",
    );
    phase = "answer-crop";
    // The element itself, not its pane, composer, whole bubble, browser window or desktop.
    const target = await work(matching.elementHandle({ timeout: left() }));
    need(
      target &&
        (await work(
          target.evaluate(
            (el, expected) =>
              el.isConnected &&
              (el as HTMLElement).innerText === expected &&
              !el.querySelector("img,video,canvas,iframe,input,textarea,button"),
            answer,
          ),
        )),
      "unsafe-answer-crop",
    );
    const png = await work(
      target.screenshot({ type: "png", timeout: left(), animations: "disabled", scale: "css" }),
    );
    need(
      png.length >= 33 &&
        png.length <= 1048576 &&
        png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
        png.toString("ascii", 12, 16) === "IHDR",
      "missing-answer-png",
    );
    const crop = {
      name: "answer.png",
      kind: "assistant-chat-text",
      bytes: png.length,
      width: png.readUInt32BE(16),
      height: png.readUInt32BE(20),
      textDigest: hash(lastDom.text),
      sha256: await work(saveBytes("answer.png", png)),
    };
    need(
      crop.width > 0 &&
        crop.height > 0 &&
        (await work(
          target.evaluate(
            (el, expected) => el.isConnected && (el as HTMLElement).innerText === expected,
            answer,
          ),
        )) &&
        (await work(target.isVisible())) &&
        context.pages().length === 1,
      "answer-crop-detached",
    );
    await work(target.dispose());
    phase = "provider-and-wire-close-cut";
    const log = await mockRead("/debug/requests?after=0");
    need(Array.isArray(log) && log.length === 1, "provider-count");
    const req: unknown = log[0];
    need(
      obj(req) &&
        req.cursor === 1 &&
        req.outcome === "success" &&
        req.requestKind === "agent-initial" &&
        req.model === "gpt-5.6-luna" &&
        req.sessionId === session &&
        typeof req.prompt === "string" &&
        obj(req.body) &&
        (req.body.tools === undefined ||
          (Array.isArray(req.body.tools) && !req.body.tools.length)) &&
        !req.plannedToolName &&
        !req.toolOutputCallId,
      "provider-session-or-tool-surface",
    );
    const input = normalizeResponsesInput(req.body.input);
    const authored = input.filter((item) => extractUserTurnTexts([item]).length === 1);
    need(
      authored.length === 1 && extractLastUserText(input) === req.prompt,
      "ambiguous-provider-user-turn",
    );
    const markerOccurrences = extractAllUserTexts(input).reduce(
      (n, text) => n + text.split(answer).length - 1,
      0,
    );
    need(markerOccurrences === 1 && req.imageInputCount === 0, "ambiguous-provider-marker");
    // The mock joins and trims text for req.prompt. Verify the original Responses parts, in order.
    const content = authored[0].content;
    const wireParts =
      Array.isArray(req.body.input) &&
      authored[0].type === "message" &&
      Array.isArray(content) &&
      content.length >= 1 &&
      content.length <= 2 &&
      content.every((b) => obj(b) && b.type === "input_text" && typeof b.text === "string")
        ? content.map((b) => b.text as string)
        : null;
    const firstUser = input.find((item) => item.type === "message" && item.role === "user");
    const user = snap.control.inputs[0],
      activePath = snap.lineage;
    const node = activePath.find((n) => n.event === user.event && n.seq === user.seq);
    type Anchor = (typeof activePath)[number];
    type Expected = { parts: string[]; runtime: Anchor | null };
    let expected: Expected | null = null;
    try {
      const read = withFreshOpenClawAgentDatabaseReadOnly(
        (handle): Expected | null => {
          const file = readOpenClawAgentDatabaseIdentity(handle);
          if (file.identity !== mainFile || file.canonicalPath !== db) return null;
          const at = (n: Anchor) => {
            const row = readTranscriptEventAtSeqInTransaction(handle, session, n.seq);
            const e = row?.event;
            return row?.seq === n.seq &&
              obj(e) &&
              e.id === n.event &&
              hash(stableStringify(e)) === n.eventDigest
              ? e
              : null;
          };
          const e = node && at(node);
          if (!e || e.type !== "message" || !isUserMessage(e.message)) return null;
          const m = e.message;
          const body =
            typeof m.content === "string"
              ? m.content
              : Array.isArray(m.content) && m.content.length === 1 && m.content[0]?.type === "text"
                ? m.content[0].text
                : null;
          const frozen = readModelPromptProjection(m);
          if (
            m.idempotencyKey !== run + ":user" ||
            body !== prompt ||
            !Number.isSafeInteger(m.timestamp) ||
            m.timestamp <= 0 ||
            (frozen !== undefined && frozen !== body)
          )
            return null;
          const parts = [
            normalizeCurrentPromptTextForLlmBoundary({
              prompt: body,
              currentUserTimestamp: m.timestamp,
              currentUserTranscriptMessage: m,
              timezone: resolveUserTimezone(),
            }),
          ];
          let runtime: Anchor | null = null;
          if (authored[0] === firstUser) {
            // Responses relocates only into the first user message. Use the persisted series,
            // not a "Runtime:" prefix match or values copied out of the provider request.
            let checkpoint: Anchor | null = null;
            for (const n of activePath) {
              const event = at(n);
              if (!event) return null;
              if (event.type !== "custom" || event.customType !== "openclaw.system-prompt")
                continue;
              const data = event.data;
              if (!obj(data)) return null;
              if (!checkpoint && data.restart === true && data.prefix === undefined) continue;
              const route = parseSystemPromptRouteKey(data.routeKey);
              if (
                checkpoint ||
                route?.provider !== "mock-openai" ||
                route.model !== req.model ||
                route.api !== "openai-responses" ||
                typeof data.prefix !== "string" ||
                data.hash !== hash(data.prefix)
              )
                return null;
              checkpoint = n;
              const tail = prepareSystemPrompt(data.prefix).relocation?.relocatable;
              if (tail !== undefined) {
                parts.push(tail);
                runtime = n;
              }
            }
            if (!checkpoint) return null;
          }
          return isOpenClawAgentDatabasePathCurrent(handle) ? { parts, runtime } : null;
        },
        { agentId: "qa", path: db },
        { snapshot: true },
      );
      expected = read.found ? read.value : null;
    } catch {
      // Unavailable or malformed metadata is not evidence of a match.
    }
    const inputIssue =
      !wireParts || wireParts.join("\n") !== req.prompt
        ? "provider-input-block"
        : !expected
          ? "provider-input-witness"
          : wireParts.length !== expected.parts.length
            ? "provider-input-block"
            : wireParts[0] !== expected.parts[0]
              ? "provider-input-value"
              : wireParts[1] !== expected.parts[1]
                ? "provider-input-runtime"
                : null;
    // The full projected authored block and any separate relocation have already matched.
    const observedPromptDigest =
      inputIssue === null && wireParts ? hash(wireParts[0].slice(-prompt.length)) : null;
    const cursorEnd = await mockRead("/debug/request-cursor");
    need(obj(cursorEnd) && cursorEnd.cursor === req.cursor, "provider-ledger-drift");
    const provider = {
      scope: "debug-ledger-window-only",
      before: cursor.cursor,
      after: cursorEnd.cursor,
      entries: log.length,
      cursor: req.cursor,
      kind: req.requestKind,
      outcome: req.outcome,
      model: req.model,
      session: req.sessionId,
      authoredTurns: authored.length,
      markerOccurrences,
      toolDeclarations: 0,
      promptDigest: observedPromptDigest,
      transportPromptDigest: wireParts ? hash(wireParts.join("\n")) : null,
      expectedTransportDigest: expected ? hash(expected.parts.join("\n")) : null,
      inputParts: wireParts?.length ?? null,
      runtimeWitness: expected?.runtime ?? null,
      inputEvent: user.event,
      inputSeq: user.seq,
    };
    need(
      !overflow &&
        one("send").length === 1 &&
        one("reply").length === 1 &&
        one("open").length === 1 &&
        ["close", "abort-request", "abort-reply", "capture-gap"].every(
          (k) => !wire.some((r) => r.fact.kind === k),
        ) &&
        wire.filter(
          (r) =>
            r.fact.kind === "event" &&
            !r.fact.event.yielded &&
            ["final", "error", "aborted"].includes(r.fact.event.state),
        ).length === 1,
      "wire-changed",
    );
    left();
    need(
      !wire.some(
        (r) =>
          r.fact.kind === "event" &&
          r.fact.event.run === run &&
          ["error", "aborted"].includes(r.fact.event.state),
      ),
      "contradictory-wire-event",
    );
    verdictCut = counts();
    need(
      verdictCut.sends === 1 &&
        verdictCut.ordinary === 1 &&
        verdictCut.selected === 1 &&
        verdictCut.replies === 1 &&
        verdictCut.terminals === 1 &&
        verdictCut.gaps === 0,
      "send-census-drift",
    );
    let writer;
    if (witness) {
      need(
        peer && armRef && sendStartNs && pipePid === pid && gateway.pid === pid,
        "lost-answer-arm",
      );
      linkState = "sealing";
      await work(peer.send("seal"));
      const seal = await work(sealAck.promise);
      const sealFailure = firstPeerFailure();
      if (sealFailure) throw new BaselineGap("answer-peer-" + sealFailure.code);
      need(
        armTask &&
          verifiedNs &&
          armRef &&
          sendStartNs &&
          BigInt(verifiedNs) <= BigInt(sendStartNs) &&
          writerRows.every((r, i) => r.attempt === attempt && r.seq === i) &&
          hash(JSON.stringify(writerRows.slice(0, armTask.count))) === armTask.prefix,
        "changed-selected-prefix",
      );
      const armFile = await open(
        path.join(dir, "writer-arm.json"),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = await armFile.stat();
        need(info.isFile() && info.nlink === 1 && info.size > 0 && info.size <= 8192, "arm-file");
        const bytes = Buffer.alloc(info.size + 1);
        let got = 0;
        while (got < bytes.length) {
          const read = await armFile.read(bytes, got, bytes.length - got, got);
          if (!read.bytesRead) break;
          got += read.bytesRead;
        }
        need(
          got === info.size &&
            createHash("sha256").update(bytes.subarray(0, got)).digest("hex") === armRef,
          "arm-file-changed",
        );
        const retained: unknown = JSON.parse(bytes.subarray(0, got).toString("utf8"));
        need(
          obj(retained) &&
            retained.attempt === attempt &&
            retained.pin === pin &&
            retained.session === session &&
            retained.key === key &&
            retained.mainFile === mainFile &&
            retained.pid === pid &&
            Object.entries(armTask).every(([k, v]) => retained[k] === v),
          "arm-identity-changed",
        );
      } finally {
        await armFile.close();
      }
      const selectedReady = writerRows[armTask.readySlot],
        creation = writerRows[armTask.routeSlot];
      const grantsForC = writerRows.filter((r) => r.kind === "granted");
      need(
        selectedReady?.kind === "ready" &&
          selectedReady.source === armTask.source &&
          selectedReady.pid === pid &&
          selectedReady.processBirth === armTask.processBirth &&
          selectedReady.tid === armTask.tid &&
          selectedReady.taskBirth === armTask.taskBirth &&
          selectedReady.nodeThreadId === armTask.nodeThreadId &&
          selectedReady.boot === armTask.boot &&
          selectedReady.pidNs === armTask.pidNs &&
          selectedReady.mountNs === armTask.mountNs &&
          creation?.kind === "endpoint-target" &&
          creation.operation === "creation-replace" &&
          creation.source === armTask.source &&
          creation.readySlot === armTask.readySlot &&
          creation.session === session &&
          creation.key === key &&
          creation.mainFile === mainFile &&
          grantsForC.length === 1 &&
          grantsForC[0].source === armTask.source &&
          grantsForC[0].readySlot === armTask.readySlot &&
          grantsForC[0].mainFile === mainFile,
        "changed-selected-thread",
      );
      const expected = snap.control.answers[0];
      const cutBegin = process.hrtime.bigint().toString();
      const lookup = withFreshOpenClawAgentDatabaseReadOnly(
        (h) => {
          const ident = readOpenClawAgentDatabaseIdentity(h);
          need(ident.identity === mainFile && ident.canonicalPath === db, "answer-db");
          const match = readTranscriptIdentityByEventId(h, session, expected.event);
          need(
            match && match.seq === expected.seq && match.eventId === expected.event,
            "answer-key",
          );
          const raw = readTranscriptEventAtSeqInTransaction(h, session, match.seq);
          const active = readActiveTranscriptPathInTransaction(h, session);
          const e = raw?.event;
          need(
            raw?.seq === expected.seq &&
              obj(e) &&
              e.type === "message" &&
              e.id === expected.event &&
              e.parentId === match.parentId &&
              obj(e.message) &&
              e.message.role === "assistant" &&
              e.message.stopReason === "stop" &&
              obj(e.message.__openclaw) &&
              e.message.__openclaw.runId === run &&
              Array.isArray(e.message.content) &&
              e.message.content.length === 1 &&
              obj(e.message.content[0]) &&
              e.message.content[0].type === "text" &&
              typeof e.message.content[0].text === "string" &&
              hash(e.message.content[0].text) === expected.textDigest &&
              active.length === snap.lineage.length &&
              active.every(
                (n, i) => n.id === snap.lineage[i].event && n.parentId === snap.lineage[i].parent,
              ) &&
              active.at(-1)?.id === e.id &&
              isOpenClawAgentDatabasePathCurrent(h),
            "answer-read-not-current",
          );
          return {
            session,
            run,
            mainFile: ident.identity,
            event: e.id,
            seq: raw.seq,
            leaf: active.at(-1)!.id,
            digest: hash(e.message.content[0].text),
            messageDigest: sr01EnvelopeDigest(e.message),
            eventDigest: sr01EnvelopeDigest(e),
            begin: cutBegin,
            end: process.hrtime.bigint().toString(),
          };
        },
        { agentId: "qa", path: db },
        { snapshot: true },
      );
      need(
        lookup.found &&
          (await work(gatewayStartTicks(pid))) === originalTicks &&
          gateway.pid === pid,
        "answer-read-missing",
      );
      writer = {
        schema: "healthy-answer-seal-v1",
        scope: "retrospective",
        armSha256: armRef,
        verifiedArmSha256: armRef,
        verifiedNs,
        sendStartNs,
        pid: pipePid,
        processBirth: originalTicks,
        complete: seal.complete,
        count: seal.count,
        rowsSha256: seal.digest,
        rows: writerRows,
        read: lookup.value,
      };
      peer.end();
    }
    proof = await save("observation.json", {
      schema: "one-chat-observation-v2",
      ...(writer && { answerWriter: writer }),
      pin,
      attempt,
      pid,
      session,
      key,
      rpc,
      run,
      epoch: s.epoch,
      ack: "started",
      final: event.state,
      send: sendCut,
      inputDigest: sendCut.inputDigest,
      wireCounts: verdictCut,
      renderDigest: hash(lastDom.text),
      domEntry: lastDom.entry,
      wireEntry: event.entry,
      domJoin: lastDom.entry ? "entry-id-and-content" : "session-and-unique-content",
      historyReconciliation: "not-observed",
      screenshot: crop,
      provider,
      stateDev: String(stateDev),
      evidenceDev: String(evidenceDev),
      mainFile,
      btrfsMagic: "9123683e",
      read: snap,
    });
    need(
      inputIssue === null && observedPromptDigest === sendCut.inputDigest,
      inputIssue ?? "provider-input-digest",
    );
    if (live) {
      phase = "live-checkpoint";
      const limit = Math.min(20_000, left());
      const until = process.hrtime.bigint() + BigInt(limit) * 1_000_000n;
      const timer = setTimeout(stop, limit); // never renew the original work or cleanup deadlines
      const original = snap;
      const expectedCounts = verdictCut;
      const answerId = original.control.answers[0].event;
      const assertTime = () => {
        left();
        need(process.hrtime.bigint() < until, "live-deadline");
      };
      const sample = async () => {
        assertTime();
        const resolved = await work(
          gateway.call(
            "sessions.resolve",
            { agentId: "qa", sessionId: session },
            { timeoutMs: Math.min(left(), 1500) },
          ),
        );
        need(
          obj(resolved) &&
            resolved.ok === true &&
            resolved.key === key &&
            resolved.agentId === "qa",
          "live-resolve",
        );
        const read = captureStorage(readPlan, "control");
        need(
          read.kind === "read" &&
            read.coverage === "observed" &&
            read.terminal.controlMatched &&
            read.terminal.status === "done" &&
            read.leaf === answerId &&
            read.clock === original.clock &&
            read.request !== original.request &&
            read.connection !== original.connection,
          "live-wal",
        );
        noContradiction(read);
        for (const field of [
          "control",
          "lineage",
          "census",
          "custody",
          "runFailures",
          "lastSequence",
        ] as const)
          need(
            stableStringify(read[field]) === stableStringify(original[field]),
            "live-store-drift",
          );
        need(
          !page.isClosed() &&
            browser.isConnected() &&
            context.pages().length === 1 &&
            context.pages()[0] === page &&
            new URL(page.url()).origin === origin &&
            (await work(
              page.evaluate((k) => {
                const ui = window.openclawControlUi?.snapshot();
                return (
                  ui?.gatewayPhase === "connected" && ui.routeReady === true && ui.sessionKey === k
                );
              }, key),
            )) &&
            (await work(answers.filter({ visible: true }).count())) === 1 &&
            (await work(matching.count())) === 1 &&
            (await work(matching.isVisible())),
          "live-ui",
        );
        const dom = await work(
          matching.evaluate((el) => ({
            entry: el.closest<HTMLElement>(".chat-bubble")?.dataset.entryId ?? null,
            text: (el as HTMLElement).innerText,
          })),
        );
        const ledger = await mockRead("/debug/request-cursor");
        need(
          dom.entry === answerId &&
            lastDom.entry === answerId &&
            hash(dom.text) === hash(answer) &&
            obj(ledger) &&
            ledger.cursor === provider.cursor &&
            gateway.pid === pid &&
            gateway.evidenceIdentity?.bootSequence === originalBoot &&
            (await work(gatewayStartTicks(pid))) === originalTicks &&
            captureComplete() &&
            !wire.some((v) => v.fact.kind === "close") &&
            stableStringify(counts()) === stableStringify(expectedCounts),
          "live-witness-drift",
        );
        assertTime();
        return {
          read,
          cursor: ledger.cursor,
          domEntry: dom.entry,
          renderDigest: hash(dom.text),
          wireCounts: counts(),
          bootSequence: originalBoot,
          startTicks: originalTicks,
          sampledNs: process.hrtime.bigint().toString(),
        };
      };
      try {
        const opening = await sample();
        const challenge = randomUUID();
        const readySha256 = await save("live-ready.json", {
          schema: "cc-healthy-live-ready-v1",
          attempt,
          pin,
          pid,
          startTicks: originalTicks,
          uid: process.getuid!(),
          session,
          key,
          run,
          rpc,
          mainFile,
          challenge,
          observationSha256: proof,
          clickState,
          opening,
          untilNs: until.toString(),
          admittedMenu: [],
        });
        assertTime();
        need(channel && verifiedNs, "writer-verification-unavailable");
        const reply = await channel.inspect(readySha256, until);
        assertTime();
        const grants = writerRows.filter((row) => row.kind === "granted");
        const grant = grants[0];
        need(
          witness &&
            writer &&
            writer.complete === true &&
            writer.armSha256 === armRef &&
            writer.rowsSha256 === hash(JSON.stringify(writerRows)) &&
            grant &&
            grants.length === 1 &&
            grant.turn === "C" &&
            grant.openedRole === "main" &&
            grant.attempt === attempt &&
            grant.run === run &&
            grant.session === session &&
            grant.key === key &&
            grant.mainFile === mainFile &&
            grant.event === answerId &&
            grant.digest === opening.renderDigest &&
            id(grant.source) &&
            id(grant.generation) &&
            id(grant.command) &&
            writer.read.event === answerId &&
            writer.read.leaf === answerId &&
            writer.read.mainFile === mainFile &&
            opening.domEntry === answerId &&
            opening.read.leaf === answerId &&
            typeof opening.startTicks === "string" &&
            writer.processBirth === opening.startTicks &&
            writer.pid === pid &&
            gateway.pid === pid &&
            !page.isClosed() &&
            proof,
          "live-original-C-unbound",
        );
        const { reportSha256, nominationSha256, frameSha256 } = reply;
        let inspected;
        try {
          inspected = continueAfterVerifiedC(reply.nomination, {
            ready: readySha256,
            report: reportSha256,
            observation: proof,
            visibleEvent: opening.domEntry,
            durableEvent: writer.read.event,
            control: {
              attempt,
              revision: pin,
              session,
              key,
              run,
              rpc,
              epoch: s.epoch,
              event: answerId,
              command: grant.command,
              pid,
              birth: opening.startTicks,
              source: grant.source,
              generation: grant.generation,
              mainFile,
              fsid: reply.fsid,
            },
          });
        } catch {
          throw new BaselineGap("live-C-nomination-mismatch");
        }
        need(
          inspected.decision === "INSPECTED_CLOSE" &&
            !inspected.admittedMenu.length &&
            inspected.nomination.choice === "inspect-main-writer" &&
            inspected.nomination.cut === "store/sqlite-main",
          "live-inspect-only",
        );
        assertTime();
        const ending = await sample();
        need(
          opening.read.request !== ending.read.request &&
            opening.read.connection !== ending.read.connection &&
            BigInt(opening.read.end) <= BigInt(ending.read.begin),
          "live-reused-read",
        );
        const joinedSha256 = await save("live-joined.json", {
          schema: "cc-healthy-live-joined-v1",
          attempt,
          pin,
          pid,
          session,
          key,
          run,
          challenge,
          readySha256,
          reportSha256,
          nominationSha256,
          frameSha256,
          supervisorFsid: reply.fsid,
          continuation: inspected,
          observationSha256: proof,
          ending,
          action: "inspected-close",
          admittedMenu: [],
        });
        assertTime();
        liveJoin = { readySha256, reportSha256, joinedSha256 };
        observedClose = inspected;
      } finally {
        clearTimeout(timer);
      }
    }
    left();
  } catch (error) {
    if (!(error instanceof BaselineGap)) error = channel?.failure() ?? error;
    problem = phase;
    if (phase !== "browser" && !(error instanceof BaselineGap)) reason = browserErrorClass(error);
    if (phase === "browser") {
      browserFailure = {
        step: browserStep,
        category: abort.signal.aborted ? "work-cut" : browserErrorClass(error),
        acquired: browserStarted,
      };
      console.error("CC_BROWSER_FAILURE", JSON.stringify(browserFailure));
    }
    reason =
      error instanceof BaselineGap
        ? error.message
        : abort.signal.aborted
          ? "work-cut"
          : (reason ?? "fixture-operation-incomplete");
  } finally {
    channel?.detach();
    peer?.drop();
    clearTimeout(alarm);
    const cleanupBegin = performance.now();
    const end = Math.min(deadline, stoppedAt ?? cleanupBegin) + 45_000;
    stop();
    const settle = async (name: string, act: () => Promise<string>) => {
      cleanup[name] = "pending";
      try {
        cleanup[name] = await act();
      } catch {
        cleanup[name] = "unconfirmed";
      }
    };
    const joining = Promise.all([
      settle("gateway", async () => {
        const r = await owner.stop();
        const child = registeredChild?.();
        if (child) {
          // Never reduce a registered handle to "never-spawned" just because Node supplied no PID.
          if (
            child.pid === null ||
            child.close === null ||
            child.stopResult?.process !== "confirmed-stopped" ||
            child.stopResult.errors !== 0 ||
            (child.close.code === null && child.close.signal === null)
          )
            return "unconfirmed";
          return r.process === "confirmed-stopped" && !r.errors.length ? r.process : "unconfirmed";
        }
        return r.process === "confirmed-stopped" && !r.errors.length
          ? r.process
          : !gatewayStarted && r.process === "never-spawned" && !r.errors.length
            ? r.process
            : "unconfirmed";
      }),
      settle("browser", async () => {
        if (!browserP) return "not-requested";
        const b = await browserP;
        await b.close();
        return !b.isConnected() ? "closed" : "unconfirmed";
      }),
      settle("mock", async () => {
        if (!mockP) return "not-requested";
        const server = await mockP;
        if (!server) return "unconfirmed";
        await server.stop();
        return "closed";
      }),
    ]);
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        joining,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("cleanup-cut")),
            Math.max(1, end - performance.now()),
          );
        }),
      ]);
      closed =
        !!proof &&
        !!liveJoin &&
        !!verifiedWriterArm &&
        !problem &&
        !cancelled &&
        (!witness || !firstPeerFailure()) &&
        cleanup.gateway === "confirmed-stopped" &&
        cleanup.browser === "closed" &&
        cleanup.mock === "closed" &&
        performance.now() < end;
    } catch {
      problem ??= "cleanup-cut";
    } finally {
      clearTimeout(timer);
    }
    try {
      detach?.();
    } catch {
      closed = false;
      problem ??= "wire-detach";
    }
    if (
      !verdictCut ||
      !captureComplete() ||
      JSON.stringify(counts()) !== JSON.stringify(verdictCut)
    ) {
      closed = false;
      problem ??= "wire-changed-during-close";
    }
    if (!closed) problem ??= cancelled ? "cancelled" : "cleanup-incomplete";
    const terminal = await save("terminal.json", {
      schema: "one-chat-terminal-v2",
      attempt,
      pin,
      status: closed ? "observed" : "incomplete",
      failedPhase: problem ?? null,
      reason: reason ?? null,
      observationSha256: proof ?? null,
      ...(live
        ? { liveCheckpoint: liveJoin ?? null, verifiedWriterArm: verifiedWriterArm ?? null }
        : {}),
      ...(browserFailure ? { browserFailure } : {}),
      ...(witness ? { writerChild: childReceipt(), writerPeerFailure: peerFailure ?? null } : {}),
      clickState,
      wireCounts: counts(),
      cleanup: { ...cleanup },
      workMs: Math.ceil(cleanupBegin - begun),
      cleanupMs: Math.ceil(performance.now() - cleanupBegin),
      elapsedMs: Math.ceil(performance.now() - begun),
    });
    process.off("SIGTERM", revoke);
    process.off("SIGINT", revoke);
    if (performance.now() >= end || cancelled || !closed)
      throw new BaselineGap(problem ?? "cleanup-incomplete");
    need(observedClose && liveJoin && verifiedWriterArm, "missing-live-C-decision");
    completed = Object.freeze({
      ...observedClose,
      terminalSha256: terminal,
      joinedSha256: liveJoin.joinedSha256,
    });
    console.log("CC_ONE_CHAT_OBSERVED " + terminal);
  }
  need(completed, "incomplete-C");
  return completed;
}
