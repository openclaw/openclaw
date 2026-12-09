import { channel } from "node:diagnostics_channel";
import { once, on } from "node:events";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { closeQaRuntimeStores } from "openclaw/plugin-sdk/qa-runtime";
import { afterAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { listenOnLoopback } from "../../test-support/hanging-loopback-server.js";
import type { QaParitySuiteSummary } from "./agentic-parity-report.js";
import { closeQaHttpServer } from "./bus-server.js";
import { runQaParityReportCommand } from "./cli-report.runtime.js";
import { buildAssistantEvents } from "./providers/mock-openai/mock-openai-events.js";
import { attachQaMockResponsesWebSocketServer } from "./providers/mock-openai/mock-openai-responses-websocket.js";
import {
  buildQaCacheContinuity,
  cacheEvidenceHash,
  qaCacheObservationSchema,
  stageQaCacheObserver,
  buildRuntimeParityCacheDiagnostics,
  type QaCacheObservation,
} from "./runtime-parity-cache-diagnostics.js";
import { captureRuntimeParityCell } from "./runtime-parity.js";
import { createRuntimeParityTranscriptHarness } from "./runtime-parity.test-helper.js";
import type {
  RuntimeParityCell,
  RuntimeParityResult,
  RuntimeParityToolCall,
} from "./runtime-parity.types.js";
import { createTempDirHarness } from "./temp-dir.test-helper.js";
import {
  buildTokenEfficiencyReport,
  renderTokenEfficiencyMarkdownReport,
} from "./token-efficiency-report.js";

function makeToolCall(tool: string): RuntimeParityToolCall {
  return { tool, argsHash: `${tool}-args`, resultHash: `${tool}-result` };
}

function usage(
  inputTokens: number,
  outputTokens = 0,
  totalTokens = inputTokens + outputTokens,
  cacheRead?: number,
  cacheWrite?: number,
): RuntimeParityCell["usage"] {
  return { inputTokens, outputTokens, totalTokens, cacheRead, cacheWrite };
}

type CellFixture = Omit<RuntimeParityCell, "runtime">;

function makeCell(
  cellUsage: RuntimeParityCell["usage"] = usage(100, 20),
  toolCalls: RuntimeParityToolCall[] = [],
  turns?: RuntimeParityCell["usage"][],
): CellFixture {
  return {
    transcriptBytes: '{"role":"assistant"}\n',
    toolCalls,
    finalText: "done",
    usage: cellUsage,
    wallClockMs: 10,
    bootStateLines: [],
    ...(turns ? { cacheDiagnostics: buildRuntimeParityCacheDiagnostics(turns) } : {}),
  };
}

function makeRuntimeParity(
  scenarioId: string,
  openclaw: CellFixture,
  codex: CellFixture,
  runtimeParityUsage?: RuntimeParityResult["runtimeParityUsage"],
): RuntimeParityResult {
  return {
    scenarioId,
    ...(runtimeParityUsage ? { runtimeParityUsage } : {}),
    drift: "none",
    cells: {
      openclaw: {
        runtimeSelection: "configured",
        usageRuntimes: ["openclaw"],
        ...openclaw,
        runtime: "openclaw",
        status: "pass",
      },
      codex: {
        runtimeSelection: "configured",
        usageRuntimes: ["codex"],
        ...codex,
        runtime: "codex",
        status: "pass",
      },
    },
  };
}

function makeSummary(
  runtimeParity: RuntimeParityResult[],
  providerMode = "live-frontier",
): QaParitySuiteSummary {
  return {
    scenarios: runtimeParity.map((result) => ({
      name: result.scenarioId,
      status: "pass" as const,
      runtimeParity: result,
    })),
    run: { providerMode, runtimePair: ["openclaw", "codex"] },
  };
}

function liveReport(...params: Parameters<typeof makeRuntimeParity>) {
  return buildTokenEfficiencyReport({ summary: makeSummary([makeRuntimeParity(...params)]) });
}

describe("token efficiency report", () => {
  it("detects a real cache regression even when cached-inclusive totals hide it", () => {
    const openclaw = makeCell(usage(7_403, 220, 435_810, 415_492, 12_695), [
      makeToolCall("fs.read"),
    ]);
    const codex = makeCell(
      usage(25_894, 220, 495_710, 445_189, 24_407),
      [makeToolCall("fs.read"), makeToolCall("fs.read")],
      [usage(3, 11, 24_421, 0, 24_407), usage(24_448, 11, 24_459, 0, 0)],
    );

    const report = liveReport("first-hour-cache-miss", openclaw, codex);

    expect(report.costDiagnosticPass).toBe(false);
    expect(report.rows[0]).toMatchObject({
      classification: "regression",
      flagged: true,
      toolsUsed: ["fs.read"],
      openclaw: { processedTokens: 20_318, cacheReadTokens: 415_492 },
      codex: {
        processedTokens: 50_521,
        cacheReadTokens: 445_189,
        cacheWriteTokens: 24_407,
        cacheMisses: [{ turn: 2, inputTokens: 24_448, cacheRead: 0, cacheWrite: 0 }],
      },
    });
    expect(report.rows[0]?.deltaPercent).toBeGreaterThan(145);
    expect(report.failures).toEqual([
      "first-hour-cache-miss token delta=+148.7% exceeds 15.0% Codex increase threshold",
    ]);
    expect(report.aggregate.codex).toMatchObject({
      processedTokens: 50_521,
      cacheMissCount: 1,
      cacheMissInputTokens: 24_448,
    });
    expect(renderTokenEfficiencyMarkdownReport(report)).toContain("turn 2 (24448 input)");
  });

  it("derives missing cache writes only from coherent measured cache reads", () => {
    const report = liveReport(
      "derived-cache-writes",
      makeCell(usage(10, 5, 115, 100)),
      makeCell(usage(10, 5, 135, 100)),
    );

    expect(report.costDiagnosticPass).toBe(false);
    expect(report.rows[0]).toMatchObject({
      classification: "regression",
      flagged: true,
      openclaw: { processedTokens: 15, processedTokenEvidence: "derived", cacheWriteTokens: null },
      codex: { processedTokens: 35, processedTokenEvidence: "derived", cacheWriteTokens: null },
    });
  });

  it("does not certify incomplete cache-write telemetry with unaccounted cache input", () => {
    const codex = makeCell(
      usage(100, 20, 1_120, 100, 200),
      [],
      [usage(3, 11, 314, 100, 200), usage(97, 9, 806)],
    );

    const report = liveReport("incomplete-cache-write-telemetry", makeCell(), codex);

    expect(report.costDiagnosticPass).toBe(false);
    expect(report.rows[0]?.codex).toMatchObject({
      cacheReadTokens: 100,
      cacheWriteTokens: 200,
      processedTokenEvidence: "unavailable",
      unmeasuredPostWarmTurns: [2],
    });
    expect(report.failures).toEqual([
      "incomplete-cache-write-telemetry codex live processed-token usage cannot be verified from cache-write telemetry or coherent cache-read totals",
    ]);
  });

  it.each([
    {
      name: "mixed-cache-telemetry",
      cell: makeCell(
        usage(1_053, 33, 2_086, 0, 1_000),
        [],
        [usage(3, 11, 1_014, 0, 1_000), usage(1_050, 11, 1_061, 0, 0), usage(0, 11)],
      ),
      misses: [{ turn: 2, inputTokens: 1_050, cacheRead: 0, cacheWrite: 0 }],
      unmeasured: [3],
      markdown: "turn 2 (1050 input); unmeasured turns 3",
    },
    {
      name: "partial-warm-telemetry",
      cell: makeCell(undefined, [], [usage(3, 11, 1_014, undefined, 1_000), usage(100, 11)]),
      misses: null,
      unmeasured: [2],
      markdown: "N/A (unmeasured turns 2)",
    },
  ])(
    "preserves unknown $name without discarding measured misses",
    ({ name, cell, misses, unmeasured, markdown }) => {
      const report = liveReport(name, makeCell(), cell);
      if (name === "partial-warm-telemetry") {
        expect(report.costDiagnosticPass).toBe(true);
      }
      expect(report).toMatchObject({
        rows: [{ codex: { cacheMisses: misses, unmeasuredPostWarmTurns: unmeasured } }],
        aggregate: { codex: { cacheMissCount: null, cacheMissInputTokens: null } },
      });
      expect(renderTokenEfficiencyMarkdownReport(report)).toContain(markdown);
    },
  );

  it.each([
    [
      "zero",
      usage(0),
      usage(0),
      ["openclaw live usage totalTokens=0", "codex live usage totalTokens=0"],
    ],
    ["missing-codex", usage(100), usage(0), ["codex live usage totalTokens=0"]],
    ["missing-openclaw", usage(0), usage(100), ["openclaw live usage totalTokens=0"]],
    [
      "fractional",
      usage(100.5),
      usage(101),
      [
        "openclaw live usage inputTokens must be a non-negative integer",
        "openclaw live usage totalTokens must be a non-negative integer",
      ],
    ],
  ] as const)("rejects %s live token usage", (name, openclaw, codex, failures) => {
    const report = liveReport(name, makeCell(openclaw), makeCell(codex));
    expect(report.costDiagnosticPass).toBe(false);
    expect(report.rows).toEqual([]);
    expect(report.aggregate).toMatchObject({
      openclaw: { totalTokens: 0 },
      codex: { totalTokens: 0 },
    });
    expect(report.failures).toEqual(failures.map((failure) => `${name} ${failure}`));
  });

  it.each([
    { runtimeSelection: "forced" as const },
    { runtimeSelection: undefined },
    { usageRuntimes: ["codex", "openclaw"] as RuntimeParityCell["usageRuntimes"] },
  ])("excludes unverified configured usage from live efficiency: %j", (provenance) => {
    const report = liveReport("image", makeCell(), { ...makeCell(), ...provenance });
    expect(report).toMatchObject({
      pass: false,
      rows: [],
      aggregate: { codex: { totalTokens: 0 } },
    });
    expect(report.failures.join("\n")).toContain("image codex");
  });

  it("excludes a yield missing its own usage without discarding the billed control", () => {
    const codex = makeCell(usage(130), [makeToolCall("sessions_yield")]);
    const scenario = (name: string, billedTurn: string) => {
      const transcriptBytes = [
        {
          id: "first:tool:y:call",
          content: [{ type: "toolCall", id: "y", name: "sessions_yield" }],
          total: 0,
        },
        { id: `${billedTurn}:assistant`, content: [{ type: "text", text: "done" }], total: 130 },
      ]
        .map(({ id, content, total }) =>
          JSON.stringify({
            type: "message",
            message: {
              role: "assistant",
              __openclaw: { mirrorOrigin: "codex-app-server", mirrorIdentity: id },
              content,
              usage: { totalTokens: total },
            },
          }),
        )
        .join("\n");
      return makeRuntimeParity(name, makeCell(usage(100)), { ...codex, transcriptBytes });
    };
    const report = buildTokenEfficiencyReport({
      summary: makeSummary([scenario("partial", "resumed"), scenario("complete", "first")]),
    });

    expect(report.rows.map((row) => row.scenarioId)).toEqual(["complete"]);
    expect(report.aggregate.codex.processedTokens).toBe(130);
    expect(report.aggregate.flaggedScenarios).toEqual(["complete"]);
    expect(report.failures).toContainEqual(
      expect.stringMatching(/partial codex: missing billed assistant usage.*already \+30\.0%/),
    );
  });

  it("keeps completed measurements but fails a live report with an incomplete pair", () => {
    const cell = makeCell(usage(100, 20, 120, 0, 0));
    const summary = makeSummary([makeRuntimeParity("completed", cell, cell)]);
    expect(buildTokenEfficiencyReport({ summary }).costDiagnosticPass).toBe(true);

    summary.scenarios.push({ name: "incomplete", status: "fail" });
    const report = buildTokenEfficiencyReport({ summary });
    expect(report.rows.map((row) => row.scenarioId)).toEqual(["completed"]);
    expect(report.costDiagnosticPass).toBe(false);
    expect(report.failures).toEqual(["incomplete: runtime parity capture missing"]);
  });

  it.each([
    { status: "fail" },
    { status: "skip" },
    { status: "pass", runtimeErrorClass: "gateway-log-error" },
    { status: "pass", transportErrorClass: "gateway-unreachable" },
  ] as const)(
    "excludes unsuccessful live cells while retaining successful pairs: %j",
    (outcome) => {
      const cell = makeCell(usage(100, 20, 120, 0, 0));
      for (const runtime of ["openclaw", "codex"] as const) {
        const failed = makeRuntimeParity("unsuccessful", cell, makeCell(usage(240)));
        Object.assign(failed.cells[runtime], outcome);
        const report = buildTokenEfficiencyReport({
          summary: makeSummary([
            failed,
            makeRuntimeParity("successful", { ...cell, runtimeErrorClass: "tool-error" }, cell),
          ]),
        });

        expect(report.costDiagnosticPass).toBe(false);
        expect(report.rows.map((row) => row.scenarioId)).toEqual(["successful"]);
        expect(report.aggregate).toMatchObject({
          openclaw: { processedTokens: 120, p50PerScenario: 120, p90PerScenario: 120 },
          codex: { processedTokens: 120, p50PerScenario: 120, p90PerScenario: 120 },
          deltaPercent: 0,
          flaggedScenarios: [],
          savingsScenarios: [],
        });
        expect(report.failures.join("\n")).toContain(
          `unsuccessful ${runtime}: status=${outcome.status === "skip" ? "skip" : "fail"}`,
        );
        expect(renderTokenEfficiencyMarkdownReport(report)).not.toContain("| unsuccessful |");
      }
    },
  );

  it("fails live reports with only usage-not-applicable captures", () => {
    const report = liveReport("local-fixture", makeCell(usage(0)), makeCell(usage(0)), {
      expectation: "not-applicable",
      reason: "Local fixture only; no assistant turn runs.",
    });

    expect(report).toMatchObject({ status: "evaluated", pass: false, rows: [] });
    expect(report.failures).toEqual([
      "No usage-applicable runtime parity captures were present in the suite summary.",
    ]);
    expect(renderTokenEfficiencyMarkdownReport(report)).toContain("- Verdict: fail");
  });

  it("keeps empty mock runtime summaries skipped as non-live estimates", () => {
    const report = buildTokenEfficiencyReport({
      summary: makeSummary([], "mock-openai"),
    });

    expect(report).toMatchObject({ status: "skipped", pass: true, failures: [] });
  });

  it("labels mock-estimated Codex increases as regressions without failing the live gate", () => {
    const report = buildTokenEfficiencyReport({
      summary: makeSummary(
        [makeRuntimeParity("mock-regression", makeCell(usage(100)), makeCell(usage(130)))],
        "mock-openai",
      ),
    });

    expect(report).toMatchObject({
      status: "estimated",
      pass: true,
      aggregate: { flaggedScenarios: [] },
      rows: [{ usageSource: "mock-estimate", classification: "regression", flagged: false }],
    });
  });

  it("renders savings and regression classifications in the markdown report", () => {
    const report = buildTokenEfficiencyReport({
      generatedAt: "2026-05-10T00:00:00.000Z",
      summary: makeSummary([
        makeRuntimeParity("codex-savings", makeCell(usage(100, 100)), makeCell(usage(50, 50))),
        makeRuntimeParity("codex-regression", makeCell(usage(100)), makeCell(usage(130))),
      ]),
    });

    const markdown = renderTokenEfficiencyMarkdownReport(report);
    expect(markdown).toContain("p50 per scenario");
    expect(markdown).toContain("| codex-savings | live-usage |");
    expect(markdown).toContain("| -50.0% | savings | no |");
    expect(markdown).toContain("| codex-regression | live-usage |");
    expect(markdown).toContain("| +30.0% | regression | yes |");
  });
});

const cacheDirs = createTempDirHarness();
afterAll(() => cacheDirs.cleanup());
async function captureCache(runtime = "openclaw") {
  const dir = await cacheDirs.makeTempDir("cache-evidence-");
  const recorder: { startQaCacheObserver: (file: string) => () => void } = await import(
    await stageQaCacheObserver(dir)
  );
  const file = path.join(dir, "wire.jsonl");
  const stop = recorder.startQaCacheObserver(file);
  const publish = (event: object) => channel("openclaw.provider.responses").publish(event);
  const request = (
    id: string,
    input: unknown[],
    extra = {},
    generation?: string,
    affinity = "same",
  ) =>
    publish({
      kind: "request",
      id,
      runtime,
      ...(generation ? { generation } : { sessionId: "session" }),
      affinity,
      body: JSON.stringify({ model: "model", input, ...extra }),
    });
  const response = (
    id: string,
    output: unknown[] = [],
    read = 90,
    extra = {},
    type = "response.completed",
  ) =>
    publish({
      kind: "response",
      id,
      body: JSON.stringify({
        type,
        response: {
          id,
          output,
          usage: {
            input_tokens: 100,
            output_tokens: 5,
            total_tokens: 105,
            input_tokens_details: { cached_tokens: read },
          },
          ...extra,
        },
      }),
    });
  const read = async () =>
    (await fs.readFile(file, "utf8"))
      .trim()
      .split("\n")
      .map((line) => qaCacheObservationSchema.parse(JSON.parse(line)));
  const inspect = async () =>
    buildQaCacheContinuity({
      observations: await read(),
      sessionHashes: [cacheEvidenceHash("session")],
      runtime,
    });
  return { dir, publish, request, response, read, inspect, stop };
}

it("joins native generations without settling uncertain attempts or counting empty history", async () => {
  for (const fault of [
    "none",
    "missing binding",
    "unknown",
    "unsettled",
    "no reference",
    "output accepted",
  ] as const) {
    const c = await captureCache("codex");
    try {
      if (fault !== "missing binding") {
        c.publish({ kind: "binding", id: "native-generation-secret", sessionId: "session" });
      }
      c.request("first", [], {}, "native-generation-secret");
      c.response("first");
      c.request(
        "retry",
        [],
        fault === "no reference" ? {} : { previous_response_id: "first" },
        "native-generation-secret",
      );
      if (fault === "output accepted") {
        c.publish({
          kind: "response-chunk",
          id: "retry",
          chunk: 'data: {"type":"response.output_text.delta","delta":"paid output"}\n\n',
        });
      }
      if (fault !== "unsettled") {
        c.publish({
          kind: "response-chunk",
          id: "retry",
          chunk:
            "data: " +
            JSON.stringify({
              type: "error",
              status: fault === "unknown" ? 500 : 400,
              error: { code: fault === "unknown" ? "server_error" : "previous_response_not_found" },
            }) +
            "\n\n",
        });
      }
      c.publish({ kind: "end", id: "retry" });
      c.request("last", [], {}, "native-generation-secret");
      c.response("last");
      const proof = await c.inspect();
      expect(proof.evidenceComplete).toBe(fault === "none");
      if (fault === "none") {
        expect(proof).toMatchObject({ comparisons: 0, failures: [] });
      }
      expect(JSON.stringify(await c.read())).not.toContain("native-generation-secret");
    } finally {
      c.stop();
    }
  }
});

it.each(["unrelated", "selected", "ancestor", "unknown", "unattributed"] as const)(
  "scopes identified native capture errors to selected history (%s)",
  async (scope) => {
    const c = await captureCache("codex");
    try {
      const user = { role: "user", content: "retained history" };
      c.publish({ kind: "binding", id: "selected", sessionId: "session" });
      c.publish({ kind: "binding", id: "background", sessionId: "other-session" });
      if (scope === "unattributed") {
        c.publish({
          kind: "request",
          id: "other",
          runtime: "codex",
          affinity: "same",
          body: JSON.stringify({ model: "model", input: [user] }),
        });
      } else {
        c.request("other", [user], {}, "background");
      }
      if (scope === "ancestor") {
        c.response("other");
      }
      c.request(
        "first",
        scope === "ancestor" ? [] : [user],
        scope === "ancestor" ? { previous_response_id: "other" } : {},
        "selected",
      );
      c.response("first");
      c.request("next", [], { previous_response_id: "first" }, "selected");
      c.response("next");
      c.publish({
        kind: "error",
        id: scope === "selected" ? "first" : scope === "unknown" ? "uncaptured" : "other",
      });
      const proof = buildQaCacheContinuity({
        observations: await c.read(),
        sessionHashes: [cacheEvidenceHash("session")],
        runtime: "codex",
        expectedUsage: usage(20, 10, 210, 180, 0),
      });
      expect(proof).toMatchObject({
        evidenceComplete: scope === "unrelated",
        failures:
          scope === "unrelated" ? [] : ["Provider request or receipt observation was incomplete."],
      });
      if (scope === "unrelated") {
        expect(proof.comparisons).toBe(1);
        expect((await c.read()).at(-1)).toMatchObject({
          kind: "error",
          id: cacheEvidenceHash("other"),
        });
      }
    } finally {
      c.stop();
    }
  },
);

it("retains raw native history, billed incomplete replay and compaction checkpoints", async () => {
  const c = await captureCache();
  try {
    const user = { role: "user", content: "first" },
      call = { type: "function_call", call_id: "call", name: "probe", arguments: "{}" };
    c.request("1", [user]);
    c.publish({
      kind: "response-chunk",
      id: "1",
      chunk:
        "data: " +
        JSON.stringify({
          type: "response.incomplete",
          response: {
            id: "1",
            output: [{ type: "web_search_call" }, call],
            usage: {
              input_tokens: 100,
              output_tokens: 5,
              total_tokens: 105,
              input_tokens_details: { cached_tokens: 90 },
            },
          },
        }) +
        "\n\n",
    });
    c.publish({ kind: "replay", id: "1", body: JSON.stringify([call]) });
    c.request("2", [user, call]);
    c.response("2");
    expect(await c.inspect()).toMatchObject({ evidenceComplete: true, failures: [] });
    const captured = await c.read();
    for (const observations of [
      captured.filter((e) => e.kind !== "replay"),
      captured.map((e) =>
        e.kind === "request" ? Object.assign({}, e, { runtime: "codex" as const }) : e,
      ),
    ]) {
      expect(
        buildQaCacheContinuity({
          observations,
          sessionHashes: [cacheEvidenceHash("session")],
          runtime: observations.some((e) => e.kind === "request" && e.runtime === "codex")
            ? "codex"
            : "openclaw",
        }).failures,
      ).toEqual(["Previous provider history was rewritten."]);
    }
    const checkpoint = { type: "compaction", encrypted_content: "checkpoint" };
    c.request("3", [user, call]);
    c.response("3", [checkpoint]);
    c.request("4", [], { previous_response_id: "3" });
    c.response("4", [], 20);
    c.request("5", [checkpoint]);
    c.response("5", [], 20);
    expect(await c.inspect()).toMatchObject({ evidenceComplete: true, failures: [] });
    const valid = await c.read();
    const check = (observations: QaCacheObservation[]) =>
      buildQaCacheContinuity({
        observations,
        sessionHashes: [cacheEvidenceHash("session")],
        runtime: "openclaw",
      });
    expect(check(valid.slice(0, -1)).evidenceComplete).toBe(false);
    for (const damage of ["history", "usage", "status", "stale checkpoint"] as const) {
      const altered = structuredClone(valid);
      const request = altered.at(-2),
        terminal = altered.at(-1);
      if (request?.kind !== "request" || terminal?.kind !== "response") {
        throw new Error("missing pair");
      }
      if (damage === "history") {
        request.input = [];
        request.compaction = [];
      }
      if (damage === "usage") {
        terminal.usage = undefined;
      }
      if (damage === "status") {
        terminal.status = "failed";
      }
      if (damage === "stale checkpoint" && terminal.usage) {
        terminal.usage.cacheRead = 0;
        terminal.compaction = request.compaction;
      }
      expect(check(altered).failures.length).toBeGreaterThan(0);
    }
  } finally {
    c.stop();
  }
});

it.each([
  "eviction",
  "instructions",
  "prompt_cache_key",
  "prompt_cache_retention",
  "context_management",
])("rejects measured loss or changed %s on the real mock socket", async (fault) => {
  const c = await captureCache();
  const cache = new Map<string, string>();
  const server = createServer();
  const ws = attachQaMockResponsesWebSocketServer({
    server,
    dispatch: async ({ body }) => {
      const prefix = JSON.stringify([body.instructions, body.tools, body.input]);
      const key = String(body.model);
      const prior = cache.get(key);
      cache.set(key, prefix);
      const events = buildAssistantEvents("OK");
      for (const event of events) {
        if (event.type === "response.completed") {
          const output_tokens = event.response.usage.output_tokens;
          const measuredUsage = {
            input_tokens: 100,
            output_tokens,
            total_tokens: 100 + output_tokens,
            input_tokens_details: {
              cached_tokens: prior && prefix.startsWith(prior.slice(0, -2)) ? 90 : 0,
            },
          };
          event.response.usage = measuredUsage;
        }
      }
      return { model: String(body.model), events };
    },
  });
  const socket = new WebSocket(
    "ws://127.0.0.1:" + (await listenOnLoopback(server)) + "/v1/responses",
  );
  try {
    await once(socket, "open");
    let seq = 0;
    const input: unknown[] = [];
    const base = {
      model: "model",
      instructions: "stable",
      prompt_cache_key: "key",
      prompt_cache_retention: "24h",
      context_management: [{ type: "compaction", compact_threshold: 10000 }],
    };
    const send = async (extra = {}) => {
      const id = String(++seq);
      c.request(id, input, { ...base, ...extra });
      const messages = on(socket, "message", { signal: AbortSignal.timeout(5000) });
      try {
        socket.send(JSON.stringify({ type: "response.create", ...base, input, ...extra }));
        for await (const [bytes] of messages) {
          const event = JSON.parse(String(bytes));
          if (event.type === "response.completed") {
            c.publish({ kind: "response", id, body: JSON.stringify(event) });
            return event.response;
          }
        }
      } finally {
        await messages.return?.();
      }
      throw new Error("Missing terminal provider response");
    };
    for (let i = 0; i < 4; i++) {
      const response = await send();
      input.push(...response.output);
    }
    expect(await c.inspect()).toMatchObject({
      comparisons: 3,
      failures: [],
      evidenceComplete: true,
    });
    base.model = "reset";
    input.splice(0, input.length, { type: "compaction", encrypted_content: "checkpoint" });
    for (let i = 0; i < 2; i++) {
      const response = await send();
      input.push(...response.output);
    }
    expect((await c.inspect()).failures).toEqual([]);
    if (fault === "eviction") {
      cache.clear();
    }
    const response = await send(
      fault === "eviction"
        ? {}
        : {
            [fault]:
              fault === "instructions"
                ? undefined
                : fault === "context_management"
                  ? [{ type: "compaction", compact_threshold: 20000 }]
                  : "changed",
          },
    );
    if (fault === "eviction") {
      expect(response.usage.input_tokens_details.cached_tokens).toBe(0);
    }
    expect((await c.inspect()).failures).toEqual([
      fault === "eviction" ? "Measured post-warm cache loss." : fault + " changed",
    ]);
  } finally {
    c.stop();
    socket.terminate();
    await ws.close();
    await closeQaHttpServer(server);
  }
});

it("keeps cost arithmetic diagnostic while the real CLI blocks continuity loss", async () => {
  const c = await captureCache();
  const exitCode = process.exitCode;
  try {
    const user = { role: "user", content: "first" };
    const answer = { role: "assistant", content: "answer" };
    c.request("1", [user]);
    c.response("1", [answer]);
    c.request("2", [user, answer, { role: "user", content: "next" }]);
    c.response("2", [{ role: "assistant", content: "second answer" }]);
    const proof = await c.inspect();
    const result = makeRuntimeParity(
      "runtime-tool-fs-read",
      makeCell(usage(10, 5, 105, 90, 0)),
      makeCell(usage(100, 5, 105, 0, 0)),
    );
    for (const cell of Object.values(result.cells)) {
      cell.cacheDiagnostics = { ...buildRuntimeParityCacheDiagnostics([]), continuity: proof };
    }
    for (const loss of [false, true]) {
      result.cells.codex.cacheDiagnostics!.continuity = {
        ...proof,
        failures: loss ? ["Measured post-warm cache loss."] : [],
      };
      const summary = makeSummary([result]);
      const report = buildTokenEfficiencyReport({ summary });
      expect(report).toMatchObject({ pass: !loss, costDiagnosticPass: false });
      expect(report.rows[0]).toMatchObject({
        deltaPercent: 600,
        flagged: true,
        openclaw: { processedTokens: 15 },
        codex: { processedTokens: 105 },
      });
      await fs.writeFile(
        path.join(c.dir, "summary.json"),
        JSON.stringify({ ...summary, run: { ...summary.run, status: "completed" } }),
      );
      process.exitCode = 0;
      await runQaParityReportCommand({
        repoRoot: c.dir,
        runtimeAxis: true,
        tokenEfficiency: true,
        summary: "summary.json",
        outputDir: "report",
      });
      expect(process.exitCode).toBe(loss ? 1 : 0);
    }
    result.scenarioId = "runtime-long-context-cache-stability";
    expect(buildTokenEfficiencyReport({ summary: makeSummary([result]) }).pass).toBe(true);
    result.cells.openclaw.cacheDiagnostics!.continuity = { ...proof, comparisons: 0 };
    expect(buildTokenEfficiencyReport({ summary: makeSummary([result]) }).pass).toBe(false);
    result.cells.codex.cacheDiagnostics!.continuity!.evidenceComplete = false;
    expect(buildTokenEfficiencyReport({ summary: makeSummary([result]) }).cacheExclusions).toEqual(
      [],
    );
  } finally {
    process.exitCode = exitCode;
    c.stop();
  }
});

it.each([
  [true, "missing"],
  [true, "incoherent"],
  [true, "zero"],
  [false, "missing"],
  [false, "incoherent"],
  [false, "failed"],
  [false, "incomplete"],
  [false, "unrelated"],
] as const)(
  "qualifies required response ancestry without billing it (%s/%s)",
  async (warmup, state) => {
    const c = await captureCache(warmup ? "openclaw" : "codex");
    try {
      c.publish({ kind: "binding", id: "background", sessionId: "other-session" });
      const user = { role: "user", content: "retained history" };
      c.request("ancestor", [user], { generate: !warmup }, warmup ? undefined : "background");
      c.response(
        "ancestor",
        [],
        90,
        {
          usage:
            state === "missing"
              ? undefined
              : {
                  input_tokens: warmup ? 0 : 100,
                  output_tokens: warmup ? 0 : 5,
                  total_tokens: state === "incoherent" ? 1 : warmup ? 0 : 105,
                  input_tokens_details: { cached_tokens: warmup ? 0 : 90 },
                },
        },
        state === "incomplete"
          ? "response.incomplete"
          : state === "failed" || state === "unrelated"
            ? "response.failed"
            : "response.completed",
      );
      c.request(
        "first",
        state === "unrelated" ? [user] : [],
        state === "unrelated" ? {} : { previous_response_id: "ancestor" },
      );
      c.response("first", [], warmup ? 0 : 90);
      c.request("next", [], { previous_response_id: "first" });
      c.response("next", [], warmup ? 0 : 90);
      const proof = buildQaCacheContinuity({
        observations: await c.read(),
        sessionHashes: [cacheEvidenceHash("session")],
        runtime: warmup ? "openclaw" : "codex",
        expectedUsage: usage(warmup ? 200 : 20, 10, 210, warmup ? 0 : 180, 0),
      });
      const valid = state === "zero" || state === "incomplete" || state === "unrelated";
      expect(proof.evidenceComplete).toBe(valid);
      if (valid) {
        expect(proof).toMatchObject({ comparisons: warmup ? 2 : 1, failures: [] });
      } else {
        expect(proof.failures).not.toEqual([]);
      }
    } finally {
      c.stop();
    }
  },
);

it.each([
  [false, 0, 90, 90, 10, 90, true],
  [false, 0, 90, 20, 80, 20, false],
  [true, 90, 0, 90, 10, 90, true],
  [true, 90, 0, 20, 80, 20, false],
] as const)(
  "uses measured read/write warm baselines without billing prewarm (%s/%s/%s/%s)",
  async (warmup, read, write, nextRead, input, billedRead, pass) => {
    const c = await captureCache();
    try {
      c.request("warm", [], { generate: !warmup });
      c.response("warm", [], read, {
        usage: {
          input_tokens: 100,
          output_tokens: 0,
          total_tokens: 100,
          input_tokens_details: { cached_tokens: read, cache_write_tokens: write },
        },
      });
      c.request("next", [], warmup ? { previous_response_id: "warm" } : {});
      c.response("next", [], nextRead);
      const observations = await c.read();
      const check = (expectedUsage: RuntimeParityCell["usage"]) =>
        buildQaCacheContinuity({
          observations,
          sessionHashes: [cacheEvidenceHash("session")],
          runtime: "openclaw",
          expectedUsage,
        });
      const expected = usage(
        input + (warmup ? 0 : 10),
        5,
        warmup ? 105 : 205,
        billedRead,
        warmup ? 0 : 90,
      );
      expect(check(expected)).toMatchObject({
        evidenceComplete: true,
        failures: pass ? [] : ["Measured post-warm cache loss."],
      });
      expect(check({ ...expected, inputTokens: expected.inputTokens + 1 }).evidenceComplete).toBe(
        false,
      );
      expect(
        check({ ...expected, cacheWrite: (expected.cacheWrite ?? 0) + 1 }).evidenceComplete,
      ).toBe(false);
      expect(check({ ...expected, cacheWrite: undefined }).evidenceComplete).toBe(true);
    } finally {
      c.stop();
    }
  },
);

it.each(["contradictory status", "incoherent counters"])(
  "refuses %s at the raw capture boundary",
  async (fault) => {
    const c = await captureCache();
    try {
      c.request("first", []);
      c.response(
        "first",
        [],
        90,
        fault === "contradictory status"
          ? { status: "failed" }
          : {
              usage: {
                input_tokens: 100,
                output_tokens: 5,
                total_tokens: 1,
                input_tokens_details: { cached_tokens: 90 },
              },
            },
      );
      expect((await c.inspect()).evidenceComplete).toBe(false);
    } finally {
      c.stop();
    }
  },
);

it("does not reset a lineage when an old compaction checkpoint returns", async () => {
  const c = await captureCache();
  try {
    const checkpoint = (id: string) => ({ type: "compaction", encrypted_content: id });
    for (const [id, checkpointId, read] of [
      ["1", "A", 90],
      ["2", "B", 20],
      ["3", "A", 0],
    ] as const) {
      c.request(id, [checkpoint(checkpointId)]);
      c.response(id, [], read);
      if (id === "2") {
        expect((await c.inspect()).failures).toEqual([]);
      }
    }
    expect((await c.inspect()).failures).toContain("Previous provider history was rewritten.");
  } finally {
    c.stop();
  }
});

it.each([
  [0, "tools"],
  [90, "tools"],
  [90, "instructions"],
  [90, "affinity"],
  [90, "model"],
  [90, "compaction"],
] as const)("qualifies referenced warmup continuity (%s/%s)", async (read, change) => {
  const c = await captureCache("codex");
  try {
    const user = { role: "user", content: "retained warmup prompt" };
    const declarations = { tools: [{ type: "function", name: "probe" }], instructions: "stable" };
    c.request("warmup", [user], { ...declarations, generate: false });
    c.response("warmup", [], read, {
      usage: {
        input_tokens: read ? 100 : 0,
        output_tokens: 0,
        total_tokens: read ? 100 : 0,
        input_tokens_details: { cached_tokens: read },
      },
    });
    const next = {
      tools: change === "tools" ? [] : declarations.tools,
      instructions: change === "instructions" ? "changed" : declarations.instructions,
      model: change === "model" ? "other" : "model",
    };
    const affinity = change === "affinity" ? "changed" : "same";
    c.request(
      "first",
      change === "compaction" ? [{ type: "compaction", encrypted_content: "checkpoint" }] : [],
      { ...next, previous_response_id: "warmup" },
      undefined,
      affinity,
    );
    c.response("first", [], 0);
    c.request("next", [], { ...next, previous_response_id: "first" }, undefined, affinity);
    c.response("next", [], 0);
    const proof = buildQaCacheContinuity({
      observations: await c.read(),
      sessionHashes: [cacheEvidenceHash("session")],
      runtime: "codex",
      expectedUsage: usage(200, 10, 210, 0, 0),
    });
    expect(proof.evidenceComplete).toBe(true);
    expect(proof.failures).toEqual(
      change === "model" || change === "compaction"
        ? []
        : [change === "affinity" ? "Cache affinity changed." : change + " changed"],
    );
  } finally {
    c.stop();
  }
});

it("keeps explicitly selected missing transcripts incomplete while rendering cells", async () => {
  const c = await captureCache();
  const { seedRuntimeParityTranscript } = createRuntimeParityTranscriptHarness();
  try {
    const user = { role: "user", content: "retained" };
    c.request("first", [user]);
    c.response("first");
    c.request("next", [], { previous_response_id: "first" });
    c.response("next");
    await seedRuntimeParityTranscript({
      tempRoot: c.dir,
      sessionId: "session",
      sessionKey: "agent:qa:healthy",
      messages: [1, 2].flatMap(() => [
        user,
        {
          role: "assistant",
          provider: "openai",
          api: "openai-responses",
          content: "done",
          usage: { input: 10, output: 5, totalTokens: 105, cacheRead: 90, cacheWrite: 0 },
        },
      ]),
    });
    const missing = {
      tempRoot: c.dir,
      sessionId: "missing",
      sessionKey: "agent:qa:missing",
      messages: [],
    };
    await seedRuntimeParityTranscript(missing);
    await seedRuntimeParityTranscript({
      ...missing,
      sessionId: "heartbeat",
      sessionKey: "agent:qa:heartbeat",
      heartbeatIsolatedBaseSessionKey: "agent:qa:healthy",
    });
    const capture = (keys: string[], status: "pass" | "fail" = "pass") =>
      captureRuntimeParityCell({
        runtime: "openclaw",
        runtimeSelection: "configured",
        gateway: { tempRoot: c.dir },
        scenarioResult: { status, runtimeParitySessionKeys: keys },
        wallClockMs: 1,
        cacheEvidencePath: path.join(c.dir, "wire.jsonl"),
      });
    const healthy = await capture(["agent:qa:healthy", "agent:qa:heartbeat"]);
    expect(healthy.cacheDiagnostics?.continuity).toEqual({
      comparisons: 1,
      evidenceComplete: true,
      failures: [],
    });
    expect((await capture([])).cacheDiagnostics?.continuity).toEqual(
      healthy.cacheDiagnostics?.continuity,
    );
    for (const status of ["pass", "fail"] as const) {
      const incomplete = await capture(["agent:qa:healthy", missing.sessionKey], status);
      expect(incomplete.usage).toEqual(healthy.usage);
      expect(incomplete.finalText).toBe("done");
      expect(incomplete.cacheDiagnostics?.continuity).toEqual({
        comparisons: 1,
        evidenceComplete: false,
        failures: ["Selected session transcript evidence is missing or unreadable."],
      });
    }
    await seedRuntimeParityTranscript({ ...missing, messages: [{ role: "user", content: [] }] });
    const readable = await capture(["agent:qa:healthy", missing.sessionKey]);
    expect(readable.usage).toEqual(healthy.usage);
    expect(readable.cacheDiagnostics?.continuity).toEqual(healthy.cacheDiagnostics?.continuity);
  } finally {
    c.stop();
    await closeQaRuntimeStores(c.dir);
  }
});
