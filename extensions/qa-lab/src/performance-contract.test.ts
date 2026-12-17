import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  QA_PERFORMANCE_METHOD,
  QA_PERFORMANCE_SCHEMA,
  evaluateQaPerformanceReport,
  renderQaPerformanceMarkdown,
  selectQaPerformanceCells,
  verifyQaPerformanceArtifacts,
  type QaPerformanceReport,
  type QaPerformanceSample,
} from "./performance-contract.js";
import { qaPerformanceFixtureIdentity } from "./performance-fixtures.js";
import type { QaPerformancePhase } from "./performance-resource-contract.js";

const mib = 1024 * 1024;
const gatewayPhases = ["cold-start", "status", "plugins-list", "models-list"];
const reportPhases: Record<string, string[]> = {
  "fresh-install": [...gatewayPhases, "plugins-update", "health-tail"],
  "bundled-plugin-startup": [...gatewayPhases, "warm-start", "plugins-registry", "health-tail"],
  "gateway-performance": [...gatewayPhases, "warm-start", "health-tail"],
  "agent-cold-warm-message": ["cold-agent-turn", "warm-agent-turn", "status"],
  "gateway-cold-turn-calibration": ["cold-start", "settled", "cold-session-turn"],
};

function makePhase(name: string): QaPerformancePhase {
  const metrics: Record<string, number> = name.endsWith("agent-turn")
    ? { preProviderMs: 100, providerMs: 100, postProviderMs: 100, providerRequestCount: 1 }
    : name === "settled"
      ? { rssBytes: 100 * mib, elapsedMs: 120_000 }
      : name === "cold-session-turn"
        ? { firstStreamMs: 100 }
        : name === "health-tail"
          ? { healthP95Ms: 10, healthMaxMs: 20 }
          : {};
  return {
    name,
    role: name.endsWith("agent-turn")
      ? "agent-cli-tree"
      : ["status", "plugins-list", "models-list", "plugins-update", "plugins-registry"].includes(
            name,
          )
        ? "command-tree"
        : "gateway-tree",
    durationMs: name === "settled" ? 120_000 : 1000,
    metrics: {
      ...metrics,
      cpuPercentMax: 4,
      rootCpuPercentMax: 4,
      rootRssPeakBytes: 100 * mib,
      eventLoopMaxMs: 10,
    },
    resources: [0, 250].map((atMs, index) => ({
      atMs,
      rootPid: 123,
      rssBytes: 100 * mib,
      cpuMs: (index + 1) * 10,
      rootRssBytes: 100 * mib,
      rootCpuMs: (index + 1) * 10,
      collectionMs: 1,
      harnessRssBytes: 50 * mib,
    })),
    sampling: {
      requestedIntervalMs: 250,
      observedMaxGapMs: 250,
      collectionMs: 2,
      observedPeakRssBytes: 100 * mib,
      observedMaxCpuMs: 20,
    },
  };
}

function makeReport(
  options: Partial<Pick<QaPerformanceReport, "profile" | "lane" | "repeat" | "gate">> = {},
): QaPerformanceReport {
  const profile = options.profile ?? "smoke";
  const lane = options.lane ?? "mock-provider";
  const repeat = options.repeat ?? 1;
  const samples = selectQaPerformanceCells(profile, lane).flatMap((cell) =>
    Array.from({ length: repeat }, (_, index): QaPerformanceSample => {
      const artifacts = ["CPU.cpuprofile", "Heap.heapsnapshot.br", "trace-123.json.gz"].map(
        (file) => `raw/${cell.scenario}-${cell.fixture}/${index + 1}/profiling/${file}`,
      );
      const phases = reportPhases[cell.scenario];
      if (!phases) {
        throw new Error(`missing fixture phases for ${cell.scenario}`);
      }
      return {
        ...cell,
        repeat: index + 1,
        fixtureSha256: qaPerformanceFixtureIdentity(cell.fixture),
        configSha256: "c".repeat(64),
        instrumentation: lane === "mock-deep-profile" ? "cpu-heap-trace" : "none",
        status: "pass",
        cleanup: "confirmed",
        assertions: [{ name: "real result", passed: true }],
        phases: phases.map(makePhase),
        artifacts: lane === "mock-deep-profile" ? artifacts : [],
        errors: [],
      };
    }),
  );
  return {
    schemaVersion: QA_PERFORMANCE_SCHEMA,
    methodology: QA_PERFORMANCE_METHOD,
    targetSha: "a".repeat(40),
    harnessSha: "b".repeat(40),
    targetRoot: "/qa/target",
    startedAt: "2026-12-17T00:00:00.000Z",
    finishedAt: "2026-12-17T01:00:00.000Z",
    profile,
    lane,
    repeat,
    model: "mock/model",
    host: {
      platform: "linux",
      arch: "x64",
      node: "v24.22.1",
      cpuModel: "QA CPU",
      cpuCount: 4,
      totalMemoryBytes: 8 * 1024 * mib,
      loadAverage: [0, 0, 0],
    },
    coverage: { expected: [], observed: [], missing: [] },
    samples,
    correctness: { status: "pass", reasons: [] },
    regression: { status: "pass", reasons: [] },
    status: "pass",
    gate: options.gate ?? false,
    errors: [],
  };
}

function sample(report: QaPerformanceReport, scenario = "agent-cold-warm-message") {
  const value = report.samples.find((item) => item.scenario === scenario);
  if (!value) {
    throw new Error(`missing test sample ${scenario}`);
  }
  return value;
}

function phase(report: QaPerformanceReport, name: string, scenario = "agent-cold-warm-message") {
  const value = sample(report, scenario).phases.find((item) => item.name === name);
  if (!value) {
    throw new Error(`missing test phase ${name}`);
  }
  return value;
}

function setRss(value: QaPerformancePhase, bytes: number) {
  for (const row of value.resources) {
    row.rssBytes = bytes;
    row.rootRssBytes = bytes;
  }
  value.metrics.rootRssPeakBytes = bytes;
  value.sampling.observedPeakRssBytes = bytes;
}

describe("QA performance report integrity", () => {
  it("retains selected coverage and setup errors when a failed sample has no runtime config identity", () => {
    const report = makeReport();
    const failed = report.samples[0];
    if (!failed) {
      throw new Error("missing selected fixture");
    }
    failed.configSha256 = "";
    failed.status = "fail";
    failed.errors.push("owned target setup failed before config staging");
    report.samples.pop();
    const result = evaluateQaPerformanceReport(report);
    expect(result.status).toBe("fail");
    expect(result.coverage.expected).toHaveLength(4);
    expect(result.coverage.missing).toHaveLength(1);
    expect(result.correctness.reasons).toContain("owned target setup failed before config staging");
  });
  it("renders actual phase timing and resource distributions with units", () => {
    const report = evaluateQaPerformanceReport(makeReport({ repeat: 2 }));
    const markdown = renderQaPerformanceMarkdown(report);
    expect(markdown).toContain("Median ms | p95 ms | Max ms");
    expect(markdown).toContain("Observed tree RSS median / max MiB");
    expect(markdown).toContain(
      "agent-cold-warm-message:mock-openai-provider / cold-agent-turn (none) | 2 | 1000.0 | 1000.0 | 1000.0 | 100.0 / 100.0",
    );
  });
  it.each(["smoke", "diagnostic", "soak", "release"] as const)(
    "recomputes complete selected %s coverage for every repeat",
    (profile) => {
      const report = makeReport({ profile, repeat: 2 });
      report.coverage = { expected: ["forged"], observed: ["forged"], missing: ["forged"] };
      const result = evaluateQaPerformanceReport(report);
      expect(result.correctness).toEqual({ status: "pass", reasons: [] });
      const keys = report.samples.map(
        ({ scenario, fixture, repeat }) => `${scenario}:${fixture}#${repeat}`,
      );
      expect(result.coverage).toEqual({ expected: keys, observed: keys, missing: [] });
      expect(result.status).toBe("pass");
    },
  );

  it.each(["preProviderMs", "providerMs", "postProviderMs", "providerRequestCount"])(
    "requires local %s even when the metrics object is empty",
    (metric) => {
      const report = makeReport();
      delete phase(report, "cold-agent-turn").metrics[metric];
      expect(evaluateQaPerformanceReport(report).correctness.reasons).toContain(
        `missing measurement agent-cold-warm-message:mock-openai-provider#1/cold-agent-turn/${metric}`,
      );
    },
  );

  it("rejects a wholly empty local metric object and zero provider requests", () => {
    const report = makeReport();
    phase(report, "cold-agent-turn").metrics = {};
    phase(report, "warm-agent-turn").metrics.providerRequestCount = 0;
    expect(evaluateQaPerformanceReport(report).correctness.status).toBe("fail");
    expect(report.correctness.reasons).toContain(
      "no provider request agent-cold-warm-message:mock-openai-provider#1/warm-agent-turn",
    );
  });

  it.each(["rssBytes", "elapsedMs", "firstStreamMs"])("requires calibration %s", (metric) => {
    const report = makeReport({ lane: "gateway-cold-turn-calibration" });
    const name = metric === "firstStreamMs" ? "cold-session-turn" : "settled";
    delete phase(report, name, "gateway-cold-turn-calibration").metrics[metric];
    expect(evaluateQaPerformanceReport(report).correctness.status).toBe("fail");
  });

  it("requires at least 120 seconds of actual settling and bounds the first stream by its phase", () => {
    const report = makeReport({ lane: "gateway-cold-turn-calibration" });
    expect(evaluateQaPerformanceReport(report).correctness.status).toBe("pass");
    phase(report, "settled", "gateway-cold-turn-calibration").durationMs = 119_999;
    phase(report, "cold-session-turn", "gateway-cold-turn-calibration").metrics.firstStreamMs =
      1001;
    expect(evaluateQaPerformanceReport(report).correctness.reasons).toEqual(
      expect.arrayContaining([
        "unsettled RSS gateway-cold-turn-calibration:mock-openai-provider#1",
        "first stream outside phase gateway-cold-turn-calibration:mock-openai-provider#1",
      ]),
    );
  });

  it.each(["healthP95Ms", "healthMaxMs"])("requires health-tail %s", (metric) => {
    const report = makeReport();
    delete phase(report, "health-tail", "gateway-performance").metrics[metric];
    expect(evaluateQaPerformanceReport(report).correctness.status).toBe("fail");
  });

  it.each([
    "observedPeakRssBytes",
    "observedMaxCpuMs",
    "observedMaxGapMs",
    "collectionMs",
  ] as const)("does not trust the %s resource summary", (metric) => {
    const report = makeReport();
    phase(report, "cold-agent-turn").sampling[metric] = 0;
    expect(evaluateQaPerformanceReport(report).correctness.reasons).toContain(
      `resource summary mismatch agent-cold-warm-message:mock-openai-provider#1/cold-agent-turn/${metric}`,
    );
  });

  it("requires raw resource observations, not just a plausible summary", () => {
    const report = makeReport();
    phase(report, "cold-agent-turn").resources = [];
    expect(evaluateQaPerformanceReport(report).correctness.reasons).toContain(
      "no process-tree samples agent-cold-warm-message:mock-openai-provider#1/cold-agent-turn",
    );
  });

  it("rejects out-of-order and out-of-phase resource observations", () => {
    const report = makeReport();
    const value = phase(report, "cold-agent-turn");
    value.resources.reverse();
    value.durationMs = 100;
    expect(evaluateQaPerformanceReport(report).correctness.reasons).toContain(
      "invalid resource timeline agent-cold-warm-message:mock-openai-provider#1/cold-agent-turn",
    );
  });

  it.each(["phase", "sample"] as const)("rejects duplicate %s evidence", (kind) => {
    const report = makeReport();
    const value = sample(report);
    if (kind === "phase") {
      value.phases.push(structuredClone(phase(report, "cold-agent-turn")));
    } else {
      report.samples.push(structuredClone(value));
    }
    expect(
      evaluateQaPerformanceReport(report).correctness.reasons.some((reason) =>
        reason.startsWith(`duplicate ${kind} `),
      ),
    ).toBe(true);
  });

  it("rejects a missing repeat even when summary coverage claims completion", () => {
    const report = makeReport({ repeat: 2 });
    const removed = report.samples.pop();
    expect(removed).toBeDefined();
    expect(evaluateQaPerformanceReport(report).coverage.missing).toHaveLength(1);
    expect(report.correctness.status).toBe("fail");
  });

  it.each([
    "fixture",
    "repeat",
    "boundary",
    "fixtureSha256",
    "role",
    "cleanup",
    "assertions",
    "errors",
    "phase",
  ] as const)("fails closed for wrong or missing %s evidence", (kind) => {
    const report = makeReport();
    const value = sample(report);
    if (kind === "fixture") {
      value.fixture = "fresh";
    }
    if (kind === "repeat") {
      value.repeat = 2;
    }
    if (kind === "boundary") {
      value.boundary = "gateway-session";
    }
    if (kind === "fixtureSha256") {
      value.fixtureSha256 = "e".repeat(64);
    }
    if (kind === "role") {
      phase(report, "cold-agent-turn").role = "gateway-tree";
    }
    if (kind === "cleanup") {
      value.cleanup = "unconfirmed";
    }
    if (kind === "assertions") {
      value.assertions = [];
    }
    if (kind === "errors") {
      value.errors = ["producer failed"];
    }
    if (kind === "phase") {
      value.phases.pop();
    }
    expect(evaluateQaPerformanceReport(report).status).toBe("fail");
  });

  it("rejects a wrong schema version on the report path", () => {
    const report = makeReport();
    Object.assign(report, { schemaVersion: "other.v1" });
    expect(evaluateQaPerformanceReport(report).correctness.reasons).toEqual(
      expect.arrayContaining([expect.stringContaining("invalid report schemaVersion:")]),
    );
    expect(report.status).toBe("fail");
  });

  it("rejects nonfinite measurements", () => {
    const report = makeReport();
    phase(report, "cold-agent-turn").metrics.providerMs = Number.NaN;
    expect(evaluateQaPerformanceReport(report).correctness.status).toBe("fail");
  });

  it("gates real measurement results without inventing a migration-qualification policy", () => {
    const report = evaluateQaPerformanceReport(makeReport({ gate: true }));
    expect(report.correctness.status).toBe("pass");
    expect(report.regression.status).toBe("pass");
    expect(report.status).toBe("pass");
    expect(renderQaPerformanceMarkdown(report)).toContain("correctness: pass");
  });
});

describe("preserved performance policy boundaries", () => {
  it("uses the scenario cold-turn limit at equality and one millisecond above it", () => {
    const report = makeReport();
    phase(report, "cold-agent-turn").durationMs = 45_000;
    phase(report, "warm-agent-turn").durationMs = 15_000;
    expect(evaluateQaPerformanceReport(report).regression.status).toBe("pass");
    phase(report, "cold-agent-turn").durationMs++;
    expect(evaluateQaPerformanceReport(report).regression.reasons).toContain(
      "agent-cold-warm-message:mock-openai-provider#1/cold-agent-turn/durationMs 45001 exceeds 45000",
    );
  });

  it("uses the diagnostic surface override instead of the scenario gateway startup limit", () => {
    const report = makeReport({ profile: "diagnostic" });
    phase(report, "cold-start", "gateway-performance").durationMs = 60_000;
    expect(evaluateQaPerformanceReport(report).regression.status).toBe("pass");
    phase(report, "cold-start", "gateway-performance").durationMs++;
    expect(evaluateQaPerformanceReport(report).regression.reasons).toContain(
      "gateway-performance:many-bundled-plugins#1/cold-start/durationMs 60001 exceeds 60000",
    );
  });

  it("preserves scenario precedence over release warm-pre-provider calibration", () => {
    const report = makeReport({ profile: "release" });
    phase(report, "warm-agent-turn").metrics.preProviderMs = 10000;
    expect(evaluateQaPerformanceReport(report).regression.status).toBe("pass");
    phase(report, "warm-agent-turn").metrics.preProviderMs = 10001;
    expect(evaluateQaPerformanceReport(report).regression.reasons).toContain(
      "agent-cold-warm-message:mock-openai-provider#1/warm-agent-turn/preProviderMs 10001 exceeds 10000",
    );
  });

  it("uses the native providerMs measurement for the preserved provider-final threshold", () => {
    const report = makeReport();
    phase(report, "cold-agent-turn").metrics.providerMs = 3000;
    expect(evaluateQaPerformanceReport(report).regression.status).toBe("pass");
    phase(report, "cold-agent-turn").metrics.providerMs = 3001;
    expect(evaluateQaPerformanceReport(report).regression.reasons).toContain(
      "agent-cold-warm-message:mock-openai-provider#1/cold-agent-turn/providerMs 3001 exceeds 3000",
    );
  });

  it.each([
    ["diagnostic", "gateway-performance", "cold-start", 1070 * 1.1],
    ["release", "gateway-performance", "cold-start", 1070 * 1.1],
    ["release", "agent-cold-warm-message", "cold-agent-turn", 1150],
  ] as const)(
    "applies the strictest scenario and %s role RSS threshold for %s",
    (profile, scenario, name, rssMb) => {
      const report = makeReport({ profile });
      setRss(phase(report, name, scenario), rssMb * mib);
      expect(evaluateQaPerformanceReport(report).regression.status).toBe("pass");
      setRss(phase(report, name, scenario), rssMb * mib + 1);
      expect(evaluateQaPerformanceReport(report).regression.status).toBe("fail");
      expect(report.correctness.status).toBe("pass");
    },
  );

  it("retains the Node-major-specific RSS scenario regression budget", () => {
    const report = makeReport();
    const limit = 1070 * 1.1 * mib;
    setRss(phase(report, "cold-start", "gateway-performance"), limit);
    expect(evaluateQaPerformanceReport(report).regression.status).toBe("pass");
    setRss(phase(report, "cold-start", "gateway-performance"), limit + 1);
    expect(evaluateQaPerformanceReport(report).regression.status).toBe("fail");
  });

  it("retains the post-ready health p95 threshold", () => {
    const report = makeReport();
    const value = phase(report, "health-tail", "gateway-performance");
    value.metrics = { ...value.metrics, healthP95Ms: 1000, healthMaxMs: 1001 };
    expect(evaluateQaPerformanceReport(report).regression.status).toBe("pass");
    value.metrics.healthP95Ms = 1001;
    expect(evaluateQaPerformanceReport(report).regression.status).toBe("fail");
  });

  it("records threshold failures without turning non-gated diagnostic collection into acceptance", () => {
    const report = makeReport();
    phase(report, "status").durationMs = 10_001;
    expect(evaluateQaPerformanceReport(report).regression.status).toBe("fail");
    expect(report.status).toBe("pass");
    report.gate = true;
    expect(evaluateQaPerformanceReport(report).status).toBe("fail");
  });
});

describe("diagnostic artifact integrity", () => {
  it("excludes instrumented samples from regression gates and acceptance baselines", () => {
    const report = makeReport({ lane: "mock-deep-profile" });
    phase(report, "cold-agent-turn").durationMs = 100_000;
    expect(evaluateQaPerformanceReport(report).correctness.status).toBe("pass");
    expect(report.regression).toEqual({
      status: "not-evaluated",
      reasons: [],
    });
  });

  it.each([".cpuprofile", ".heapsnapshot.br", ".json.gz"])(
    "requires a reference to each actual diagnostic artifact kind: %s",
    (extension) => {
      const report = makeReport({ lane: "mock-deep-profile" });
      sample(report).artifacts = sample(report).artifacts.filter(
        (file) => !file.endsWith(extension),
      );
      expect(
        evaluateQaPerformanceReport(report).correctness.reasons.some((reason) =>
          reason.startsWith("missing diagnostic artifact "),
        ),
      ).toBe(true);
    },
  );

  it("does not count an ordinary JSON file as a trace artifact", () => {
    const report = makeReport({ lane: "mock-deep-profile" });
    sample(report).artifacts = sample(report).artifacts.map((file) =>
      file.replace("trace-123.json.gz", "timings.json.gz"),
    );
    expect(evaluateQaPerformanceReport(report).correctness.status).toBe("fail");
  });

  it("checks the referenced files on disk and rejects empty, missing and out-of-sample files", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "qa-performance-contract-"));
    try {
      const value = sample(makeReport({ lane: "mock-deep-profile" }));
      for (const file of value.artifacts) {
        const target = path.join(root, file);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, "{}");
      }
      expect(await verifyQaPerformanceArtifacts(value, root)).toEqual([]);
      const cpu = value.artifacts.find((file) => file.endsWith(".cpuprofile"));
      const heap = value.artifacts.find((file) => file.endsWith(".heapsnapshot.br"));
      if (!cpu || !heap) {
        throw new Error("missing test artifacts");
      }
      await fs.writeFile(path.join(root, cpu), "");
      await fs.rm(path.join(root, heap));
      value.artifacts.push("raw/other-sample/1/profiling/CPU.cpuprofile");
      expect(await verifyQaPerformanceArtifacts(value, root)).toEqual(
        expect.arrayContaining([
          `missing or invalid artifact file ${cpu}`,
          `missing or invalid artifact file ${heap}`,
          "invalid artifact reference raw/other-sample/1/profiling/CPU.cpuprofile",
        ]),
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

it.each(["rss", "cpu"])(
  "gates Gateway descendants exceeding the declared tree %s limit",
  (metric) => {
    const report = makeReport({ gate: true });
    const gateway = phase(report, "cold-start", "gateway-performance");
    if (metric === "rss") {
      for (const row of gateway.resources) {
        row.rssBytes = 1600 * mib;
      }
      gateway.sampling.observedPeakRssBytes = 1600 * mib;
    } else {
      gateway.resources[1]!.cpuMs = 1010;
      gateway.sampling.observedMaxCpuMs = 1010;
      gateway.metrics.cpuPercentMax = 400;
    }
    expect(evaluateQaPerformanceReport(report).regression.status).toBe("fail");
    expect(report.regression.reasons.some((reason) => reason.includes("/tree/"))).toBe(true);
  },
);

it("enforces the status CLI root budget independently of the command-tree budget", () => {
  const report = makeReport({ gate: true });
  const status = phase(report, "status", "fresh-install");
  status.resources[1]!.cpuMs = 635;
  status.resources[1]!.rootCpuMs = 635;
  status.sampling.observedMaxCpuMs = 635;
  status.metrics.cpuPercentMax = 250;
  status.metrics.rootCpuPercentMax = 250;
  expect(evaluateQaPerformanceReport(report).regression.status).toBe("fail");
});

it("accepts honest unavailable CPU percentages for a successful sub-window command", () => {
  const report = makeReport({ gate: true });
  const status = phase(report, "status", "fresh-install");
  status.durationMs = 100;
  status.resources[1]!.atMs = 100;
  status.sampling.observedMaxGapMs = 100;
  status.metrics.cpuPercentMax = null;
  status.metrics.rootCpuPercentMax = null;
  expect(evaluateQaPerformanceReport(report).status).toBe("pass");
});

it("still rejects unavailable CPU percentages for a full measurement window", () => {
  const report = makeReport();
  const status = phase(report, "status", "fresh-install");
  status.metrics.cpuPercentMax = null;
  status.metrics.rootCpuPercentMax = null;
  expect(evaluateQaPerformanceReport(report).correctness.status).toBe("fail");
});
