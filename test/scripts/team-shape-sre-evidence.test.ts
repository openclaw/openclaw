import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { runManagedCommand } from "../../scripts/lib/managed-child-process.mts";
import {
  controlSrePreload,
  preloadEvidenceProblem,
} from "../../scripts/perf/team-shape-preload.ts";
import {
  startSreFaultModes,
  resolveRefusedCallStormOptions,
  stormEvidenceProblem,
  probeEvidenceProblem,
} from "../../scripts/perf/team-shape-sre.ts";
import { createTeamStressFanoutReceipts } from "../../scripts/perf/team-shape-stress-receipts.ts";
import { judgeUsabilityTargets } from "../../scripts/perf/team-shape-usability-targets.ts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";

const temporary = useAutoCleanupTempDirTracker(afterEach);
it("writes preload evidence only for acknowledged control boundaries", async ({ signal }) => {
  const root = temporary.make("preload-ipc-");
  const output = path.join(root, "sre-preload.json");
  const moduleUrl = new URL("../../scripts/perf/sre-preload-evidence.mjs", import.meta.url).href;
  const script = `import {installPreloadEvidence} from ${JSON.stringify(moduleUrl)};
    let start=0,end=0;
    installPreloadEvidence("root-pileup",new URL(${JSON.stringify(moduleUrl)}),
      value=>{start=value},value=>{end=value},()=>({start,end}));
    process.send("ready");`;
  const abort = new AbortController();
  let failure: unknown;
  const start = Date.now();
  const status = await runManagedCommand({
    bin: process.execPath,
    args: ["--input-type=module", "-e", script],
    env: { ...process.env, OPENCLAW_SRE_EVIDENCE_PATH: output },
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    timeoutMs: 10_000,
    signal: AbortSignal.any([signal, abort.signal]),
    onReady(child) {
      void (async () => {
        await once(child, "message");
        await controlSrePreload(child, "start", { start });
        await controlSrePreload(child, "stop", { start, end: start + 1000 });
        child.disconnect();
      })().catch((error) => {
        failure = error;
        abort.abort();
      });
    },
  });
  expect(failure).toBeUndefined();
  expect(status).toBe(0);
  expect(JSON.parse(fs.readFileSync(output, "utf8"))).toMatchObject({
    format: "openclaw-team-sre-preload-v1",
    mode: "root-pileup",
    window: { start, end: start + 1000 },
    effect: { start, end: start + 1000 },
  });
});
it("requires every preset client and method, not just matching aggregate counts", () => {
  const storm = resolveRefusedCallStormOptions({ preset: "workboard-forbidden" })!;
  const window = { start: 1, end: 4001 };
  const coverage = Object.fromEntries(
    storm.methods.map((method) => [
      method,
      { first: 1, last: 2001, completed: 2003, longestGapMs: 1998, calls: 2, lastDurationMs: 2 },
    ]),
  );
  const evidence = {
    ...storm,
    valid: true,
    window,
    grantedScopes: storm.scopes,
    calls: 108,
    participants: Array.from({ length: 27 }, (_, connection) => ({ connection, coverage })),
    byMethod: Object.fromEntries(
      storm.methods.map((method) => [
        method,
        {
          count: 54,
          p99Ms: 2,
          codes: { FORBIDDEN: 54 },
          messages: { "missing scope: operator.read": 54 },
        },
      ]),
    ),
  };
  expect(stormEvidenceProblem(evidence, storm, window)).toBeUndefined();
  for (const participants of [
    evidence.participants.slice(1),
    evidence.participants.map((p) => ({ ...p, connection: 0 })),
    evidence.participants.map((p, i) => (i === 26 ? { ...p, coverage: {} } : p)),
  ]) {
    expect(stormEvidenceProblem({ ...evidence, participants }, storm, window)).toBeTruthy();
  }
  expect(
    stormEvidenceProblem(
      {
        ...evidence,
        byMethod: Object.fromEntries(
          storm.methods.map((method) => [
            method,
            {
              count: 54,
              p99Ms: 2,
              codes: { FORBIDDEN: 54 },
              messages: { "missing scope: operator.admin": 54 },
            },
          ]),
        ),
      },
      storm,
      window,
    ),
  ).toBeTruthy();
});

it("cancels and joins an in-progress setup batch without opening later clients", async () => {
  const abort = new AbortController();
  const closes: ReturnType<typeof vi.fn>[] = [];
  const starting = startSreFaultModes({
    signal: abort.signal,
    connectParams: {},
    paramsFor: () => ({}),
    storm: resolveRefusedCallStormOptions({ preset: "workboard-forbidden" }),
    createClient: () => {
      const pending = Promise.withResolvers<void>();
      const close = vi.fn(() => pending.reject(new Error("closed")));
      closes.push(close);
      return {
        close,
        waitOpen: () => pending.promise,
        request: async () => ({ type: "res", id: "unused", ok: true }),
      };
    },
  });
  expect(closes).toHaveLength(8);
  abort.abort();
  await expect(starting).rejects.toThrow(/closed|aborted/);
  expect(closes).toHaveLength(8);
  expect(closes.every((close) => close.mock.calls.length > 0)).toBe(true);
});

it("withholds paired comparisons after probe cancellation but retains full-window outages", () => {
  const window = { start: 1, end: 1001 };
  const span = {
    first: 1,
    last: 501,
    completed: 503,
    longestGapMs: 498,
    calls: 2,
    lastDurationMs: 2,
  };
  const probes = {
    window,
    intervalMs: 500,
    coverage: { health: span, "chat.abort": span },
    byMethod: {
      health: { count: 0, codes: { RPC_TRANSPORT: 2 } },
      "chat.abort": { count: 2, codes: { IDLE: 2 } },
    },
  };
  expect(probeEvidenceProblem(probes, window)).toBeUndefined();
  expect(
    probeEvidenceProblem({ ...probes, failure: "chat.abort probe: NOT_IDLE" }, window),
  ).toBeTruthy();
  expect(probeEvidenceProblem(probes, { start: 2, end: 1002 })).toBeTruthy();
});

it("validates attained built-in preload effects against this source and workload window", () => {
  const resultDir = temporary.make("sre-preload-evidence-");
  const run = { resultDir, workloadWindow: { start: 1000, end: 11000 } };
  const sha256 = "a".repeat(64);
  const save = (mode: string, effect: unknown, delta = {}) =>
    fs.writeFileSync(
      path.join(resultDir, "sre-preload.json"),
      JSON.stringify({
        format: "openclaw-team-sre-preload-v1",
        mode,
        sourceSha256: sha256,
        initializedAt: 900,
        window: run.workloadWindow,
        effect,
        ...delta,
      }),
    );
  const heap = {
    heapSizeLimitBytes: 2 ** 31,
    goalBytes: Math.floor(2 ** 31 * 0.8),
    usedHeapAfterBytes: Math.floor(2 ** 31 * 0.8),
  };
  save("heap-limit", heap);
  expect(preloadEvidenceProblem(run, { mode: "heap-limit", sha256 }, true)).toBeUndefined();
  for (const effect of [
    { ...heap, usedHeapAfterBytes: 0 },
    { ...heap, goalBytes: 1 },
  ]) {
    save("heap-limit", effect);
    expect(preloadEvidenceProblem(run, { mode: "heap-limit", sha256 }, true)).toBeTruthy();
  }
  save("root-pileup", {
    everyMs: 3000,
    held: 3,
    refused: 0,
    attempts: 3,
    first: 4000,
    last: 10000,
  });
  expect(preloadEvidenceProblem(run, { mode: "root-pileup", sha256 }, true)).toBeUndefined();
  save("root-pileup", { everyMs: 3000, held: 1, refused: 0, attempts: 1, first: 4000, last: 4000 });
  expect(preloadEvidenceProblem(run, { mode: "root-pileup", sha256 }, true)).toBeTruthy();
  save("heap-limit", heap, { window: { start: 1, end: 10001 } });
  expect(preloadEvidenceProblem(run, { mode: "heap-limit", sha256 }, true)).toBeTruthy();
  expect(preloadEvidenceProblem(run, { mode: "unverified", sha256 }, false)).toBeUndefined();
});

it("separates strict event parity from optional body delivery and compares tool identity", () => {
  const envelope = { sessionKey: "parent", messageId: "one", session: { hasActiveRun: true } };
  const body = {
    role: "toolResult",
    toolName: "read",
    toolCallId: "one",
    isError: false,
    content: "text",
  };
  const strict = createTeamStressFanoutReceipts(2, [], { requiresBody: (i) => i === 0 });
  strict.trackForeground(["parent"], false);
  strict.observe(0, "session.message", { ...envelope, message: body });
  strict.observe(1, "session.message", envelope);
  expect(() => strict.assertComplete()).not.toThrow();
  for (const changed of [
    { ...body, toolCallId: undefined },
    { ...body, isError: true },
  ]) {
    const receipts = createTeamStressFanoutReceipts(2, [], { requiresBody: () => true });
    receipts.trackForeground(["parent"], false);
    receipts.observe(0, "session.message", { ...envelope, message: body });
    receipts.observe(1, "session.message", { ...envelope, message: changed });
    expect(() => receipts.assertComplete()).toThrow();
  }
});

it("keeps a confirmed restart failure when another restart has incomplete evidence", () => {
  const rows = judgeUsabilityTargets({
    restarts: [
      { shutdownMs: 1, deadlineMs: NaN, deadlineReached: false, exitCode: 0 },
      { shutdownMs: 10, deadlineMs: 100, deadlineReached: false, exitCode: 1 },
    ],
  });
  expect(rows.find((row) => row.id === "T4")?.verdict).toBe("FAIL");
});
