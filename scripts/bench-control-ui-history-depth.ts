import { randomUUID } from "node:crypto";
import { cp, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { availableParallelism, loadavg } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { CDPSession, Page } from "playwright";
import { runtimeProcessEntrypoints } from "../src/infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../src/infra/runtime-worker-url.js";
import { bindInheritedNativeProcessOwner } from "../src/process/supervisor/inherited-process-lineage.js";
import { ensureGatewayOwnerProfile } from "../src/state/user-profiles.js";
import { acquireGatewayTestClient } from "../test/helpers/gateway-client.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../test/helpers/openclaw-test-instance.ts";
import { waitForControlUiGatewayReady } from "../ui/src/test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../ui/src/test-helpers/control-ui-e2e-session-urls.ts";
import { createControlUiPaneRuntimeTestAdapterScript } from "../ui/src/test-helpers/control-ui-pane-runtime.test-support.ts";
import { startHistoryStream } from "./bench-control-ui-history-stream.ts";
import { parseBenchmarkInteger, summarizeBenchmarkTimings } from "./lib/benchmark-harness.mts";
import {
  formatCpuTables,
  mapColdLoadCpuProfile,
  summarizeCpuProfile,
  type ColdLoadCpuProfile,
} from "./lib/control-ui-cold-load-trace.ts";
import { startEngineMeasurement, type EngineMetrics } from "./lib/control-ui-engine-metrics.ts";
import { trackHistoryRpc, type HistoryRpc } from "./lib/control-ui-history-rpc.ts";
import { createControlUiInjectionCommitOwner } from "./lib/control-ui-injection-commit.ts";
import { launchControlUiObservationBrowser } from "./lib/control-ui-observation-browser.ts";
import { formatErrorMessage } from "./lib/error-format.mts";

const { values } = parseArgs({
  options: {
    "bundle-dir": { type: "string", default: "dist/control-ui" },
    scenario: { type: "string", default: "depth" },
    variant: { type: "string", default: "candidate" },
    "branch-results": { type: "string" },
    "profile-branch-phase": { type: "string", default: "" },
    "compare-bundle-dir": { type: "string" },
    pairs: { type: "string", default: "1" },
    "selected-stream": { type: "boolean", default: false },
    "hold-page": { type: "boolean", default: false },
    messages: { type: "string", default: "30000" },
    pages: { type: "string", default: "0" },
    "early-pages": { type: "string", default: "5" },
    skills: { type: "string", default: "0" },
    "other-sessions": { type: "string", default: "0" },
    "inject-interval-ms": { type: "string", default: "1000" },
    "cpu-throttle": { type: "string", default: "1" },
    "profile-pages": { type: "string", default: "" },
    "settle-ms": { type: "string", default: "250" },
    "gateway-start-timeout-ms": { type: "string", default: "180000" },
    "gateway-stop-timeout-ms": { type: "string", default: "60000" },
    output: { type: "string" },
    help: { type: "boolean", default: false },
  },
  strict: true,
});
if (values.help) {
  console.log(
    "Usage: node --import ./scripts/tsx.mjs scripts/bench-control-ui-history-depth.ts [--scenario depth|branch-demand --variant baseline|candidate] [--bundle-dir <built UI>] [--compare-bundle-dir <head UI> --pairs N] [--messages 30000] [--selected-stream] [--hold-page] [--pages N] [--skills N] [--other-sessions N --inject-interval-ms 1000] [--cpu-throttle 4] [--profile-pages 1,20] [--output <dir>]",
  );
  process.exit(0);
}
if (
  !["depth", "branch-demand"].includes(values.scenario) ||
  !["baseline", "candidate"].includes(values.variant)
) {
  throw new Error("Expected --scenario depth|branch-demand and --variant baseline|candidate");
}
if (values.scenario === "branch-demand" && (values["compare-bundle-dir"] || values.pairs !== "1")) {
  throw new Error("Branch comparisons require one full-stack invocation per ABAB observation");
}
if (values["branch-results"]) {
  await summarizeBranchResults(
    values["branch-results"].split(","),
    values.output ?? ".artifacts/branch-demand-summary",
  );
  process.exit();
}
if (
  values["profile-branch-phase"] &&
  !["warm-return", "versions-open", "observed-final"].includes(values["profile-branch-phase"])
) {
  throw new Error("Expected --profile-branch-phase warm-return|versions-open|observed-final");
}
const integer = (flag: keyof typeof values, min: number, max: number) =>
  parseBenchmarkInteger(String(values[flag]), `--${flag}`, min, max);
const options = {
  selectedStream: values["selected-stream"],
  holdPage: values["hold-page"],
  pairs: integer("pairs", 1, 100),
  messages: integer("messages", 10, 1_000_000),
  pages: integer("pages", 0, 10_000),
  earlyPages: integer("early-pages", 1, 100),
  skills: integer("skills", 0, 10_000),
  otherSessions: integer("other-sessions", 0, 1_000),
  injectIntervalMs: integer("inject-interval-ms", 10, 600_000),
  cpuThrottle: integer("cpu-throttle", 1, 20),
  profilePages: new Set(
    values["profile-pages"]
      ? values["profile-pages"]
          .split(",")
          .map((page) => parseBenchmarkInteger(page, "--profile-pages", 1, 10_000))
      : [],
  ),
  settleMs: integer("settle-ms", 0, 60_000),
  gatewayStartTimeoutMs: integer("gateway-start-timeout-ms", 1_000, 3_600_000),
  gatewayStopTimeoutMs: integer("gateway-stop-timeout-ms", 1_000, 3_600_000),
};
const bundles = [
  {
    label: values["compare-bundle-dir"] ? "base" : "bundle",
    dir: path.resolve(values["bundle-dir"]),
  },
  ...(values["compare-bundle-dir"]
    ? [{ label: "head", dir: path.resolve(values["compare-bundle-dir"]) }]
    : []),
];
if (
  values.scenario === "branch-demand" &&
  (await realpath(bundles[0]!.dir)) !== (await realpath(path.resolve("dist/control-ui")))
) {
  throw new Error("Branch demand requires this checkout's own dist/control-ui and Gateway build");
}
const output = path.resolve(
  values.output ??
    `.artifacts/control-ui-history-depth/${new Date().toISOString().replaceAll(":", "-")}`,
);
if (options.selectedStream && values.scenario !== "depth") {
  throw new Error("--selected-stream requires the depth scenario");
}
const sessionKey = "agent:main:history-depth-proof";
const branchKeys = Array.from({ length: 4 }, (_, index) => `agent:main:branch-demand-${index}`);
const streamPrompt = "Describe the next steps in parts.";
const viewport = { width: 1440, height: 900 };
const wheelDeltaY = -1_000_000;
const wheelAttempts = 3;
const wheelAttemptTimeoutMs = 5_000;
const pageTimeoutMs = 120_000;
const otherSessionMessages = 200;

type BenchPane = HTMLElement & {
  sessionKey: string;
  transcriptLoading?: boolean;
  loadingOlder: boolean;
  historyIntentTimer: number | null;
  state?: {
    chatMessages: unknown[];
    chatRunId: string | null;
    chatStream: string | null;
    client: {
      request: (
        method: string,
        params: { cursor?: string },
        ...rest: unknown[]
      ) => Promise<unknown>;
    };
  };
};
type ProbeResult = {
  before: number;
  after: number;
  wheels: number;
  wheelToChangeMs: number | null;
  wheelToIdleMs: number | null;
  longTasks: { count: number; totalMs: number; maxMs: number };
  renderedRows: number;
  frameGapMs: number;
  lineShiftPx: number | null;
  selectionKept: boolean | null;
  streamChars: number;
};
type ProbeWindow = typeof window & {
  historyDepthProbe: {
    arm: () => void;
    held: () => boolean;
    release: () => void;
    state: () => { started: boolean; idle: boolean };
    result: () => ProbeResult;
  };
};

function seedTranscript(count: number, label: string, baseTime: number) {
  const topics = ["session routing", "history paging", "model catalog", "plugin loader"];
  const files = ["gateway/server", "ui/chat-thread", "agents/runtime", "plugins/registry"];
  const messages: Array<{ message: Record<string, unknown> }> = [];
  const push = (message: Record<string, unknown>) => {
    if (messages.length < count) {
      messages.push({ message: { ...message, timestamp: baseTime + messages.length * 1_000 } });
    }
  };
  for (let turn = 0; messages.length < count; turn += 1) {
    const topic = topics[turn % topics.length]!;
    const file = files[(turn * 7) % files.length]!;
    if (options.holdPage && turn % 40 === 12) {
      push({ role: "system", content: "Review checkpoint reached." });
    }
    push({
      role: "user",
      content: [
        {
          type: "text",
          text: `${label} turn ${turn + 1}: can you check **${topic}** in \`src/${file}.ts\`?\n\n- keep the public contract\n- compare with [the docs](https://docs.openclaw.ai/${topic.replace(" ", "-")})`,
        },
      ],
    });
    if (turn % 3 !== 2) {
      const toolCallId = `call-${label}-${turn}`;
      const lines = 20 + ((turn * 37) % 201);
      push({
        role: "assistant",
        content: [
          { type: "text", text: `Reading \`src/${file}.ts\` before answering.` },
          {
            type: "toolCall",
            id: toolCallId,
            name: "exec",
            arguments: { command: `sed -n 1,${lines}p src/${file}.ts` },
          },
        ],
      });
      push({
        role: "toolResult",
        toolCallId,
        toolName: "exec",
        isError: false,
        content: [
          {
            type: "text",
            text: Array.from(
              { length: lines },
              (_, line) =>
                `${String(line + 1).padStart(4)}  export const ${topic.split(" ")[0]}${line} = resolve("${file}", ${(turn * line) % 997});`,
            ).join("\n"),
          },
        ],
      });
    }
    push({
      role: "assistant",
      ...(options.holdPage && turn % 8 === 4 ? { openclawDelivery: { replyToCurrent: true } } : {}),
      content: [
        {
          type: "text",
          text: `### ${topic} findings (${label} ${turn + 1})\n\nThe [${file}](https://github.com/openclaw/openclaw/blob/main/src/${file}.ts) owner keeps ${topic} consistent.\n\n| Check | Result |\n| --- | --- |\n| Types | ok |\n| Tests | ${turn % 50} passed |\n\n\`\`\`ts\nexport function check${turn}(input: string) {\n  return input.trim().length > ${turn % 10};\n}\n\`\`\`\n\nNext I would review the callers.`,
        },
      ],
    });
  }
  return messages;
}

async function summarizeBranchResults(files: string[], destination: string) {
  const expectedPhases = [
    "cold-open",
    "switch-away",
    "warm-return",
    "unobserved-final",
    "menu-open",
    "versions-open",
    "versions-reopen",
    "observed-final",
  ];
  const phases = new Map<string, BranchPhase[]>();
  // File copies must not count the same producer run or browser twice.
  const runIds = new Set<string>();
  const observationIds = new Set<string>();
  const physicalFiles = await Promise.all(files.map((file) => realpath(file)));
  if (new Set(physicalFiles).size !== files.length) {
    throw new Error("Each branch report may be counted only once");
  }
  for (const file of files) {
    const report = JSON.parse(await readFile(file, "utf8"));
    if (typeof report.runId !== "string" || !report.runId || runIds.has(report.runId)) {
      throw new Error(`Missing or duplicated run identity: ${file}`);
    }
    runIds.add(report.runId);
    const sessionKeys = new Set<string>();
    if (report.options?.scenario !== "branch-demand" || report.options.profileBranchPhase) {
      throw new Error(`Not a branch demand report: ${file}`);
    }
    if (report.gateway?.cleanup?.ok !== true) {
      throw new Error(`Gateway cleanup was not confirmed: ${file}`);
    }
    const variant = report.options.variant;
    if (variant !== "baseline" && variant !== "candidate") {
      throw new Error(`Unknown variant in ${file}`);
    }
    for (const sample of report.samples) {
      if (sample.error || sample.branchSamples?.length !== 4) {
        throw new Error(`Failed or incomplete branch sample: ${file}`);
      }
      for (const browser of sample.branchSamples) {
        const identity = browser.branchDemand?.observationId;
        const session = browser.branchDemand?.sessionKey;
        if (
          typeof identity !== "string" ||
          !identity ||
          observationIds.has(identity) ||
          typeof session !== "string" ||
          !session ||
          sessionKeys.has(session)
        ) {
          throw new Error(`Missing or duplicated observation identity: ${file}`);
        }
        observationIds.add(identity);
        sessionKeys.add(session);
        if (
          !browser.verification?.ok ||
          browser.browserCleanup?.ok !== true ||
          !browser.branchDemand?.observations
        ) {
          throw new Error(`Unverified branch observation: ${file}`);
        }
        const observedPhases = browser.branchDemand.observations.map(
          (phase: BranchPhase) => phase.phase,
        );
        if (
          observedPhases.length !== expectedPhases.length ||
          expectedPhases.some(
            (phase) => observedPhases.filter((item: string) => item === phase).length !== 1,
          )
        ) {
          throw new Error(`Missing or duplicated phase in ${file}`);
        }
        for (const phase of browser.branchDemand.observations as BranchPhase[]) {
          if (!Number.isFinite(phase.durationMs)) {
            throw new Error("Invalid phase timing");
          }
          const key = `${variant}:${phase.phase}`;
          const cohort = phases.get(key) ?? [];
          cohort.push(phase);
          phases.set(key, cohort);
        }
      }
    }
  }
  for (const variant of ["baseline", "candidate"]) {
    for (const phase of expectedPhases) {
      if (!phases.has(`${variant}:${phase}`)) {
        throw new Error(`Missing ${variant}:${phase}`);
      }
    }
  }
  const summary = Object.fromEntries(
    [...phases].map(([key, rows]) => {
      if (rows.length < 20) {
        throw new Error(`${key} needs at least20 observations`);
      }
      return [
        key,
        {
          latency: summarizeBenchmarkTimings(rows.map((row) => row.durationMs)),
          branchCalls: rows.reduce((sum, row) => sum + row.branchCalls, 0),
          decodedBytes: rows.reduce((sum, row) => sum + row.decodedBytes, 0),
          heapBytes: rows.flatMap((row) => (row.heapBytes === null ? [] : [row.heapBytes])),
        },
      ];
    }),
  );
  const regressions: string[] = [];
  const worsened: string[] = [];
  for (const [key, candidate] of Object.entries(summary)) {
    if (!key.startsWith("candidate:")) {
      continue;
    }
    const baseline = summary[key.replace("candidate:", "baseline:")];
    if (!baseline) {
      throw new Error(`Missing baseline for ${key}`);
    }
    for (const quantile of ["p50", "p95"] as const) {
      if (candidate.latency[quantile]! > baseline.latency[quantile]!) {
        worsened.push(`${key} ${quantile} worsened; requires owner assessment`);
      }
      if (candidate.latency[quantile]! > baseline.latency[quantile]! * 1.2) {
        regressions.push(`${key} ${quantile} exceeds baseline by20%`);
      }
    }
  }
  if (!Object.keys(summary).some((key) => key.startsWith("candidate:"))) {
    throw new Error("Missing candidate cohorts");
  }
  await mkdir(destination, { recursive: true });
  await writeFile(
    path.join(destination, "summary.json"),
    JSON.stringify({ files, summary, worsened, regressions }, null, 2),
  );
  console.log(JSON.stringify({ summary, worsened, regressions }, null, 2));
  if (regressions.length) {
    process.exitCode = 1;
  }
}

function median(numbers: number[]) {
  return numbers.length ? summarizeBenchmarkTimings(numbers).p50 : null;
}

async function cliJson(owner: OpenClawTestInstance, args: string[]) {
  let lastError = "";
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const result = await owner.cli(["--no-color", ...args], { timeoutMs: 120_000 });
    if (result.code === 0) {
      try {
        return { value: JSON.parse(result.stdout) as Record<string, unknown>, attempts: attempt };
      } catch (error) {
        lastError = formatErrorMessage(error);
      }
    } else {
      lastError = `exit ${String(result.code)}: ${[result.stderr, result.stdout].join("\n")}`;
    }
    await sleep(attempt * 2_000);
  }
  throw new Error(
    `${args.join(" ")} failed after 4 attempts: ${lastError.replaceAll(owner.gatewayToken, "[redacted]")}`,
  );
}

async function readBuildId(dir: string) {
  const source = await readFile(path.join(dir, "sw.js"), "utf8").catch(() => "");
  return /EMBEDDED_CACHE_VERSION = "([^"]+)"/u.exec(source)?.[1] ?? null;
}

async function waitForHistoryQuiet(
  page: Page,
  inFlight: () => number,
  settleMs: number,
  isReady?: (remainingMs: number) => Promise<boolean>,
) {
  const deadline = Date.now() + pageTimeoutMs;
  const quiet = () =>
    page.evaluate(() => {
      const pane = document.querySelector<BenchPane>(
        "openclaw-chat-pane.chat-pane-cache__pane--active:not([inert])",
      );
      return Boolean(pane && !pane.loadingOlder && pane.historyIntentTimer === null);
    });
  for (let settled = 0; settled < 2;) {
    if (Date.now() > deadline) {
      throw new Error(
        isReady
          ? "Injected message persistence did not settle"
          : "Older history did not become quiet",
      );
    }
    if (
      (!isReady || (await isReady(Math.max(1, deadline - Date.now())))) &&
      inFlight() === 0 &&
      (await quiet())
    ) {
      settled += 1;
      await sleep(settled === 1 ? settleMs : 0);
    } else {
      settled = 0;
      await sleep(50);
    }
  }
}

async function installProbe(page: Page) {
  await page.evaluate(
    ({ holdPage, selectedStream }) => {
      const pane = document.querySelector<BenchPane>(
        "openclaw-chat-pane.chat-pane-cache__pane--active:not([inert])",
      )!;
      const longTasks: Array<{ start: number; end: number }> = [];
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          longTasks.push({ start: entry.startTime, end: entry.startTime + entry.duration });
        }
      }).observe({ type: "longtask", buffered: true });
      type Sample = {
        frameGapMs: number;
        anchor?: { range: Range; top: number; text: string; key: string; source: string };
        streamChars: number;
        first: unknown;
        before: number;
        wheels: number;
        wheelAt?: number;
        changeAt?: number;
        idleAt?: number;
      };
      let current: Sample | undefined;
      function* lines() {
        const thread = pane.querySelector(".chat-thread")!;
        const walker = document.createTreeWalker(thread, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const key = node.parentElement?.closest<HTMLElement>(
            ".chat-virtual-row:not([data-prepared-row])",
          )?.dataset.virtualRowKey;
          const source = node.textContent;
          if (
            !key ||
            !source ||
            source.trim().length < 8 ||
            !node.parentElement?.closest(".chat-text")
          ) {
            continue;
          }
          const range = document.createRange();
          range.setStart(node, 0);
          range.setEnd(node, 8);
          yield { range, key, source };
        }
      }
      function lineShift(anchor: Sample["anchor"]) {
        if (anchor) {
          for (const line of lines()) {
            if (line.key === anchor.key && line.source === anchor.source) {
              return line.range.getBoundingClientRect().top - anchor.top;
            }
          }
        }
        return null;
      }
      let release: (() => void) | undefined;
      if (holdPage) {
        const client = pane.state!.client;
        const request = client.request.bind(client);
        client.request = async (method, params, ...rest) => {
          const result = await request(method, params, ...rest);
          if (method === "chat.history" && params.cursor) {
            await new Promise<void>((resolve) => {
              release = resolve;
            });
          }
          return result;
        };
      }
      const started = (sample: Sample) =>
        sample.changeAt !== undefined ||
        pane.state!.chatMessages[0] !== sample.first ||
        pane.loadingOlder ||
        pane.historyIntentTimer !== null;
      pane.addEventListener(
        "wheel",
        (event) => {
          if (current && !started(current)) {
            current.wheelAt = event.timeStamp;
            current.wheels += 1;
          }
        },
        { capture: true, passive: true },
      );
      (window as ProbeWindow).historyDepthProbe = {
        held: () => Boolean(release),
        release() {
          if (!current || !release) {
            throw new Error("No earlier page held");
          }
          const box = pane.querySelector(".chat-thread")!.getBoundingClientRect();
          let distance = Infinity;
          for (const { range, key, source } of lines()) {
            const { top, bottom } = range.getBoundingClientRect();
            const delta = Math.abs(top - box.top - box.height / 2);
            if (top > box.top && bottom < box.bottom && delta < distance) {
              current.anchor = { range, top, text: range.toString(), key, source };
              distance = delta;
            }
          }
          if (!current.anchor) {
            throw new Error("No readable history line");
          }
          const selection = window.getSelection()!;
          selection.removeAllRanges();
          selection.addRange(current.anchor.range);
          current.streamChars = pane.state!.chatStream?.length ?? 0;
          if (selectedStream && (!pane.state!.chatRunId || !current.streamChars)) {
            throw new Error("Selected chat is not streaming");
          }
          release();
          release = undefined;
        },
        arm() {
          if (holdPage) {
            window.getSelection()?.removeAllRanges();
          }
          const sample: Sample = {
            frameGapMs: 0,
            streamChars: pane.state!.chatStream?.length ?? 0,
            first: pane.state!.chatMessages[0],
            before: pane.state!.chatMessages.length,
            wheels: 0,
          };
          current = sample;
          let quietFrames = 0;
          let lastFrame = performance.now();
          const tick = () => {
            const now = performance.now();
            sample.frameGapMs = Math.max(sample.frameGapMs, now - lastFrame);
            lastFrame = now;
            if (sample.changeAt === undefined && pane.state!.chatMessages[0] !== sample.first) {
              sample.changeAt = now;
            }
            if (sample.changeAt !== undefined) {
              quietFrames =
                !pane.loadingOlder && pane.historyIntentTimer === null ? quietFrames + 1 : 0;
              if (quietFrames >= 2) {
                sample.idleAt = now;
                return;
              }
            }
            requestAnimationFrame(tick);
          };
          requestAnimationFrame(tick);
        },
        state: () => ({
          started: current !== undefined && started(current),
          idle: current?.idleAt !== undefined,
        }),
        result() {
          const sample = current!;
          const start = sample.wheelAt ?? Infinity;
          const end = performance.now();
          const durations = longTasks
            .filter((task) => task.end >= start && task.start <= end)
            .map((task) => task.end - task.start);
          const elapsed = (at: number | undefined) =>
            at !== undefined && sample.wheelAt !== undefined ? at - sample.wheelAt : null;
          return {
            frameGapMs: sample.frameGapMs,
            lineShiftPx: lineShift(sample.anchor),
            selectionKept: sample.anchor
              ? window.getSelection()?.toString() === sample.anchor.text
              : null,
            streamChars: (pane.state!.chatStream?.length ?? 0) - sample.streamChars,
            before: sample.before,
            after: pane.state!.chatMessages.length,
            wheels: sample.wheels,
            wheelToChangeMs: elapsed(sample.changeAt),
            wheelToIdleMs: elapsed(sample.idleAt),
            longTasks: {
              count: durations.length,
              totalMs: durations.reduce((sum, value) => sum + value, 0),
              maxMs: Math.max(0, ...durations),
            },
            renderedRows: pane.querySelectorAll(".chat-virtual-row").length,
          };
        },
      };
    },
    { holdPage: options.holdPage, selectedStream: options.selectedStream },
  );
}

async function startProfiler(page: Page) {
  const session: CDPSession = await page.context().newCDPSession(page);
  await session.send("Profiler.enable");
  await session.send("Profiler.start");
  return async () => {
    try {
      return (await session.send("Profiler.stop")).profile as ColdLoadCpuProfile;
    } finally {
      await session.detach();
    }
  };
}

type PageRecord = ProbeResult & {
  arrivalScriptMs?: number | null;
  page: number;
  profiled: boolean;
  scriptMs: number | null;
  taskMs: number | null;
  layoutMs: number | null;
  styleMs: number | null;
  layoutCount: number | null;
  styleCount: number | null;
  heapMb: number | null;
  chatHistory: Array<HistoryRpc & { latencyMs?: number }>;
  cpuProfile?: string;
};

type BranchPhase = {
  phase: string;
  durationMs: number;
  branchCalls: number;
  decodedBytes: number;
  heapBytes: number | null;
  engine: EngineMetrics | null;
};

async function runBranchActions(
  page: Page,
  client: Awaited<ReturnType<typeof acquireGatewayTestClient>>,
  key: string,
  rpc: ReturnType<typeof trackHistoryRpc>,
  bootMs: number,
  sampleDir: string,
  profileSource: Parameters<typeof mapColdLoadCpuProfile>[1],
) {
  const observationId = randomUUID();
  const observations: BranchPhase[] = [];
  const finish = async (phase: string, durationMs: number, engine: EngineMetrics | null = null) => {
    if (!rpc.eventsComplete) {
      throw new Error("History event trace exceeded its bounded metadata budget");
    }
    await waitForHistoryQuiet(page, rpc.inFlight, options.settleMs);
    if (!rpc.eventsComplete) {
      throw new Error("History event trace exceeded its bounded metadata budget");
    }
    const reads = rpc.records.filter(
      (read) => read.phase === phase && read.method === "sessions.branches.list",
    );
    if (reads.some((read) => !read.ok || read.receivedAt === undefined)) {
      throw new Error(`Branch read did not succeed in ${phase}`);
    }
    observations.push({
      phase,
      durationMs,
      branchCalls: reads.length,
      decodedBytes: reads.reduce((sum, read) => sum + (read.responseBytes ?? 0), 0),
      heapBytes: engine?.jsHeapUsedBytes ?? null,
      engine,
    });
  };
  const measure = async (phase: string, action: () => Promise<void>) => {
    rpc.setPhase(phase);
    const metric = await startEngineMeasurement(page, "chromium", {
      trace: false,
      cpuProfile: values["profile-branch-phase"] === phase,
    });
    const started = Date.now();
    let engine: EngineMetrics | null;
    let durationMs: number;
    try {
      await action();
      durationMs = Date.now() - started;
      await waitForHistoryQuiet(page, rpc.inFlight, options.settleMs);
    } finally {
      const measured = await metric.stop();
      engine = measured.metrics;
      if (measured.profile) {
        const mapped = await mapColdLoadCpuProfile(
          measured.profile as ColdLoadCpuProfile,
          profileSource,
        );
        const summary = summarizeCpuProfile(mapped.profile, { includeTables: true });
        await writeFile(
          path.join(sampleDir, `${phase}.cpuprofile`),
          JSON.stringify(mapped.profile),
        );
        await writeFile(
          path.join(sampleDir, `${phase}.cpu.txt`),
          `${formatCpuTables(`${phase} (profiled; excluded from timing cohorts)`, summary.tables!)}\nMapped frames: ${mapped.mappedFrames}; unmapped: ${mapped.unmappedFrames}\n`,
        );
      }
    }
    await finish(phase, durationMs!, engine);
  };
  const activePane = () =>
    page.locator("openclaw-chat-pane.chat-pane-cache__pane--active:not([inert])");
  const navigate = async (target: string) => {
    await page.locator(`openclaw-app-sidebar [data-session-key="${target}"] > a`).first().click();
    await page.waitForFunction(
      (expected) => {
        const pane = document.querySelector<BenchPane>(
          "openclaw-chat-pane.chat-pane-cache__pane--active:not([inert])",
        );
        return (
          pane?.sessionKey === expected &&
          !pane.transcriptLoading &&
          JSON.stringify(pane.state?.chatMessages.at(-1)).includes(expected)
        );
      },
      target,
      { timeout: pageTimeoutMs },
    );
  };
  const inject = async (phase: string) => {
    const marker = `${key} ${phase}`;
    const owner = await page.evaluateHandle(createControlUiInjectionCommitOwner, key);
    let outcome: { marker: string; messageId: string };
    try {
      const readPersistence = rpc.capturePersistence(key);
      const result = await client.request<{ messageId: string }>("chat.inject", {
        sessionKey: key,
        message: marker,
      });
      if (!result.messageId) {
        throw new Error("Injection did not return its message identity");
      }
      await activePane().getByText(marker, { exact: false }).first().waitFor({ state: "visible" });
      // Injected text arrives before persistence notification and its history reconciliation.
      await waitForHistoryQuiet(page, rpc.inFlight, 0, async (remainingMs) => {
        const sequence = readPersistence(result.messageId);
        if (sequence === undefined) {
          await owner.evaluate((owned) => owned.assertCurrent());
          return false;
        }
        const committed = await page.waitForFunction(
          ({ owned, messageId, sequence: expectedSequence }) =>
            owned.isCommitted(messageId, expectedSequence),
          { owned: owner, messageId: result.messageId, sequence },
          { timeout: remainingMs },
        );
        await committed.dispose();
        return readPersistence(result.messageId) === sequence;
      });
      outcome = { marker, messageId: result.messageId };
    } catch (error) {
      try {
        await owner.dispose();
      } catch (cleanupError) {
        console.warn(
          `[history-depth] failed to release injection handle: ${formatErrorMessage(cleanupError)}`,
        );
      }
      throw error;
    }
    await owner.dispose();
    return outcome;
  };
  try {
    await finish("cold-open", bootMs);
    const buddy = branchKeys[(branchKeys.indexOf(key) + 1) % branchKeys.length]!;
    await measure("switch-away", () => navigate(buddy));
    await measure("warm-return", () => navigate(key));
    await measure("unobserved-final", async () => {
      await inject("unobserved-final");
    });
    await measure("menu-open", async () => {
      await activePane().locator(".chat-header-session-menu__trigger").first().click();
      await activePane().locator('[data-value="submenu:versions"]').waitFor({ state: "visible" });
    });
    await measure("versions-open", async () => {
      await activePane().locator('[data-value="submenu:versions"]').click();
      await activePane().locator('[data-value^="version:"]').nth(1).waitFor({ state: "visible" });
    });
    await measure("versions-reopen", async () => {
      const trigger = activePane().locator('[data-value="submenu:versions"]');
      await trigger.click();
      await trigger.click();
      await activePane().locator('[data-value^="version:"]').nth(1).waitFor({ state: "visible" });
    });
    let injected: { marker: string; messageId: string } | undefined;
    await measure("observed-final", async () => {
      injected = await inject("observed-final");
      const row = activePane().locator(
        `[data-value="version:${injected.messageId}"][data-active="true"]`,
      );
      await row.waitFor({ state: "visible" });
      if (!(await row.textContent())?.includes(injected.marker)) {
        throw new Error("Visible active branch does not show the injected final");
      }
    });
    const refreshed = rpc.records.findLast(
      (read) =>
        read.phase === "observed-final" &&
        read.method === "sessions.branches.list" &&
        read.sessionKey === key,
    );
    if (
      !injected ||
      refreshed?.activeLeaf !== injected.messageId ||
      !refreshed.activeHeadline?.includes(injected.marker)
    ) {
      throw new Error("Observed final did not publish the injected active branch");
    }
    if (values.variant === "candidate") {
      const expected: Record<string, number> = {
        "cold-open": 0,
        "switch-away": 0,
        "warm-return": 0,
        "unobserved-final": 0,
        "menu-open": 0,
        "versions-open": 1,
        "versions-reopen": 0,
        "observed-final": 1,
      };
      for (const phase of observations) {
        const expectedKey = phase.phase === "switch-away" ? buddy : key;
        if (
          rpc.records.some(
            (read) =>
              read.phase === phase.phase &&
              read.method === "sessions.branches.list" &&
              read.sessionKey !== expectedKey,
          )
        ) {
          throw new Error(`Unexpected branch request target in ${phase.phase}`);
        }
        if (phase.branchCalls !== expected[phase.phase]) {
          throw new Error(
            `${phase.phase}: expected ${expected[phase.phase]} branch reads, received ${phase.branchCalls}`,
          );
        }
      }
    }
    return {
      observationId,
      observations,
      rpc: rpc.records,
      events: rpc.events,
      sockets: rpc.sockets,
      eventsComplete: rpc.eventsComplete,
      variant: values.variant,
      sessionKey: key,
    };
  } finally {
    await writeFile(
      path.join(sampleDir, "branch-demand.json"),
      JSON.stringify(
        {
          observationId,
          observations,
          rpc: rpc.records,
          events: rpc.events,
          sockets: rpc.sockets,
          eventsComplete: rpc.eventsComplete,
          variant: values.variant,
          sessionKey: key,
        },
        null,
        2,
      ),
    );
  }
}

async function runSample(params: {
  owner: OpenClawTestInstance;
  bundle: (typeof bundles)[number];
  sampleDir: string;
  branchTarget?: string;
  client?: Awaited<ReturnType<typeof acquireGatewayTestClient>>;
  live?: { key: string; start: () => Promise<void>; advance: () => string };
}) {
  const { owner, bundle, sampleDir } = params;
  const targetKey = params.branchTarget ?? params.live?.key ?? sessionKey;
  await mkdir(sampleDir, { recursive: true });
  const handoff = await cliJson(owner, ["dashboard", "--json"]);
  await params.live?.start();
  const baseUrl = `http://127.0.0.1:${owner.port}/`;
  // Session routes do not move assets; map profiles against the served bundle.
  const profileSource = {
    assetBaseUrl: new URL("assets/", baseUrl).href,
    assetDirectory: path.join(bundle.dir, "assets"),
  };
  const url = new URL(controlUiSessionUrl(baseUrl, targetKey));
  url.hash = new URL(String(handoff.value.browserUrl)).hash;
  const browser = await launchControlUiObservationBrowser({
    viewport,
    artifactDir: sampleDir,
    artifactPrefix: "browser",
    colorScheme: "light",
    args: ["--disable-smooth-scrolling"],
  });
  const pages: PageRecord[] = [];
  let page!: Page;
  let rpc: ReturnType<typeof trackHistoryRpc> | undefined;
  const browserCleanup: { ok: boolean; error?: string } = { ok: true };
  try {
    await browser.context.addInitScript({ content: createControlUiPaneRuntimeTestAdapterScript() });
    await browser.context.addInitScript("globalThis.__name = (fn) => fn");
    page = await browser.context.newPage();
    await page.addInitScript(() =>
      window.localStorage.setItem(
        "openclaw:control-ui:community-invite:v3",
        JSON.stringify({ dismissedAtMs: 1770000000000 }),
      ),
    );
    rpc = trackHistoryRpc(page, {
      sessionKeys: values.scenario === "branch-demand" ? branchKeys : [targetKey],
      trackBranches: values.scenario === "branch-demand",
      traceEvents: values.scenario === "branch-demand",
    });
    const bootStarted = Date.now();
    await page.goto(url.toString());
    const login = page.getByRole("link", { name: "Log in", exact: true });
    const entryUrl = await login.evaluate((element: HTMLAnchorElement) => element.href);
    const [navigation] = await Promise.all([
      page.waitForResponse(
        (response) => response.request().isNavigationRequest() && response.url() === entryUrl,
      ),
      login.click(),
    ]);
    if (navigation.status() !== 200) {
      throw new Error(`Session entry returned HTTP ${navigation.status()}`);
    }
    await waitForControlUiGatewayReady(page, pageTimeoutMs);
    await page.waitForFunction(
      ({ key, requireMarker }) => {
        const pane = document.querySelector<BenchPane>(
          "openclaw-chat-pane.chat-pane-cache__pane--active:not([inert])",
        );
        return (
          pane?.sessionKey === key &&
          !pane.transcriptLoading &&
          (pane.state?.chatMessages.length ?? 0) > 0 &&
          (!requireMarker || JSON.stringify(pane.state?.chatMessages.at(-1)).includes(key))
        );
      },
      { key: targetKey, requireMarker: Boolean(params.branchTarget) },
      { timeout: pageTimeoutMs },
    );
    const bootMs = Date.now() - bootStarted;
    if (params.branchTarget && params.client) {
      const branchDemand = await runBranchActions(
        page,
        params.client,
        params.branchTarget,
        rpc,
        bootMs,
        sampleDir,
        profileSource,
      );
      await page.screenshot({ path: path.join(sampleDir, "final.png") });
      return {
        handoffAttempts: handoff.attempts,
        bootMs,
        pages: [],
        branchDemand,
        browserCleanup,
        verification: { ok: true, complete: true },
      };
    }
    const pane = page.locator("openclaw-chat-pane.chat-pane-cache__pane--active:not([inert])");
    const box = await pane.locator(".chat-thread").boundingBox();
    if (!box) {
      throw new Error("Chat thread has no layout box");
    }
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    const throttle = await page.context().newCDPSession(page);
    await throttle.send("Emulation.setCPUThrottlingRate", { rate: options.cpuThrottle });
    await installProbe(page);
    const waitForStream = (text: string) =>
      page.waitForFunction(
        (expected) => {
          const state = document.querySelector<BenchPane>(
            "openclaw-chat-pane.chat-pane-cache__pane--active:not([inert])",
          )?.state;
          return state?.chatRunId && state.chatStream?.trim() === expected;
        },
        text,
        { timeout: 60000 },
      );
    if (params.live) {
      await waitForStream("Part 1.");
    }
    const loadedCount = () =>
      pane.evaluate((element) => (element as BenchPane).state!.chatMessages.length);
    const initialMessages = await loadedCount();
    let stalled = false;
    for (let index = 1; options.pages === 0 || index <= options.pages; index += 1) {
      await waitForHistoryQuiet(page, rpc.inFlight, options.settleMs);
      if ((await loadedCount()) >= options.messages) {
        break;
      }
      const profiled = options.profilePages.has(index);
      const startedAt = Date.now();
      const measurement = await startEngineMeasurement(page, "chromium", { trace: false });
      const stopProfiler = profiled ? await startProfiler(page) : undefined;
      await page.evaluate(() => (window as ProbeWindow).historyDepthProbe.arm());
      const probeState = () =>
        page.evaluate(() => (window as ProbeWindow).historyDepthProbe.state());
      let started = false;
      for (let attempt = 0; attempt < wheelAttempts && !started; attempt += 1) {
        await page.mouse.wheel(0, wheelDeltaY);
        started = await page
          .waitForFunction(() => (window as ProbeWindow).historyDepthProbe.state().started, null, {
            timeout: wheelAttemptTimeoutMs,
          })
          .then(
            () => true,
            async () => (await probeState()).started,
          );
      }
      let arrival;
      if (started) {
        if (options.holdPage) {
          await page.waitForFunction(() => (window as ProbeWindow).historyDepthProbe.held(), null, {
            timeout: 10000,
          });
          if (index > 1) {
            await page.mouse.wheel(0, 4800);
          }
          await sleep(options.settleMs);
          arrival = await startEngineMeasurement(page, "chromium", { trace: false });
          await page.evaluate(() => (window as ProbeWindow).historyDepthProbe.release());
        }
        if (params.live) {
          await waitForStream(params.live.advance());
        }
        await page.waitForFunction(
          () => (window as ProbeWindow).historyDepthProbe.state().idle,
          null,
          { timeout: pageTimeoutMs },
        );
        await waitForHistoryQuiet(page, rpc.inFlight, options.settleMs);
      }
      const arrivalMetrics = await arrival?.stop();
      const profile = await stopProfiler?.();
      const { metrics } = await measurement.stop();
      const endedAt = Date.now();
      const probe = await page.evaluate(() => (window as ProbeWindow).historyDepthProbe.result());
      const record: PageRecord = {
        page: index,
        profiled,
        ...probe,
        arrivalScriptMs: arrivalMetrics?.metrics.scriptMs,
        scriptMs: metrics.scriptMs,
        taskMs: metrics.taskMs,
        layoutMs: metrics.layoutMs,
        styleMs: metrics.styleMs,
        layoutCount: metrics.layoutCount,
        styleCount: metrics.styleCount,
        heapMb: metrics.jsHeapUsedBytes === null ? null : metrics.jsHeapUsedBytes / 1024 / 1024,
        chatHistory: rpc.records
          .filter((read) => read.sentAt >= startedAt && read.sentAt <= endedAt)
          .map((read) =>
            Object.assign({}, read, {
              sentAt: read.sentAt - startedAt,
              receivedAt: read.receivedAt === undefined ? undefined : read.receivedAt - startedAt,
              closedAt: read.closedAt === undefined ? undefined : read.closedAt - startedAt,
              disposedAt: read.disposedAt === undefined ? undefined : read.disposedAt - startedAt,
              latencyMs: read.receivedAt === undefined ? undefined : read.receivedAt - read.sentAt,
            }),
          ),
      };
      if (profile) {
        const mapped = await mapColdLoadCpuProfile(profile, profileSource);
        const summary = summarizeCpuProfile(mapped.profile, { includeTables: true });
        record.cpuProfile = path.join(sampleDir, `page-${index}.cpuprofile`);
        await writeFile(record.cpuProfile, JSON.stringify(mapped.profile));
        await writeFile(
          path.join(sampleDir, `page-${index}.cpu.txt`),
          `${formatCpuTables(`Page ${index} CPU (profiled; timings inflated)`, summary.tables!)}\nMapped frames: ${mapped.mappedFrames}; unmapped: ${mapped.unmappedFrames}\n`,
        );
      }
      pages.push(record);
      console.log(
        `[history-depth] ${bundle.label} page ${index}: ${probe.before} -> ${probe.after} messages, wheel->change ${probe.wheelToChangeMs?.toFixed(0) ?? "n/a"} ms, script ${metrics.scriptMs?.toFixed(0) ?? "n/a"} ms${profiled ? " (profiled)" : ""}`,
      );
      if (!started) {
        stalled = true;
        break;
      }
    }
    await throttle.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    const verification = await pane.evaluate((element) => {
      const metadata = (
        (element as BenchPane).state!.chatMessages as Array<
          Record<string, { id?: unknown; seq?: unknown } | undefined>
        >
      ).map((message) => message["__openclaw"]);
      const ids = metadata.flatMap((meta) => (meta?.id == null ? [] : [meta.id]));
      const seqs = metadata.flatMap((meta) => (typeof meta?.seq === "number" ? [meta.seq] : []));
      return {
        loaded: metadata.length,
        withId: ids.length,
        uniqueIds: new Set(ids).size,
        withSeq: seqs.length,
        seqAscending: seqs.every((seq, index) => index === 0 || seq > seqs[index - 1]!),
        firstSeq: seqs[0] ?? null,
        lastSeq: seqs.at(-1) ?? null,
      };
    });
    await page.screenshot({ path: path.join(sampleDir, "final.png") });
    return {
      handoffAttempts: handoff.attempts,
      browserCleanup,
      bootMs,
      initialMessages,
      stalled,
      pages,
      verification: {
        ...verification,
        expected: options.messages,
        ok:
          verification.uniqueIds === verification.withId &&
          verification.withSeq === verification.loaded &&
          verification.seqAscending,
        complete: verification.loaded === options.messages,
      },
    };
  } catch (error) {
    if (!page) {
      throw error;
    }
    await page.screenshot({ path: path.join(sampleDir, "failure.png") }).catch(() => {});
    const panes = await page
      .evaluate(() =>
        [...document.querySelectorAll<BenchPane>("openclaw-chat-pane")].map((pane) => ({
          className: pane.className,
          sessionKey: pane.sessionKey,
          transcriptLoading: pane.transcriptLoading,
          messages: pane.state?.chatMessages.length ?? null,
        })),
      )
      .catch(() => []);
    await writeFile(
      path.join(sampleDir, "failure.json"),
      JSON.stringify({ url: new URL(page.url()).pathname, panes }, null, 2),
    );
    throw error;
  } finally {
    rpc?.dispose();
    await browser.close().catch(async (error: unknown) => {
      process.exitCode = 1;
      browserCleanup.ok = false;
      browserCleanup.error = formatErrorMessage(error);
      await writeFile(
        path.join(sampleDir, "browser-cleanup.json"),
        JSON.stringify({
          ok: false,
          error: formatErrorMessage(error),
        }),
      );
      console.warn(`[history-depth] browser close failed: ${formatErrorMessage(error)}`);
    });
  }
}

const metricNames = [
  "wheelToChangeMs",
  "wheelToIdleMs",
  "scriptMs",
  "taskMs",
  "layoutMs",
  "styleMs",
  "longTaskTotalMs",
  "longTaskMaxMs",
  "heapMb",
  "historyLatencyMs",
  "historyBytes",
] as const;
type MetricName = (typeof metricNames)[number];

function readMetric(page: PageRecord, name: MetricName): number | null {
  const value =
    name === "longTaskTotalMs"
      ? page.longTasks.totalMs
      : name === "longTaskMaxMs"
        ? page.longTasks.maxMs
        : name === "historyLatencyMs"
          ? median(page.chatHistory.flatMap((read) => read.latencyMs ?? []))
          : name === "historyBytes"
            ? page.chatHistory.reduce((sum, read) => sum + (read.responseBytes ?? 0), 0)
            : page[name];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function summarize(samples: ReadonlyArray<{ label: string; pages?: PageRecord[] }>) {
  return Object.fromEntries(
    bundles.flatMap(({ label }) => {
      const runs = samples.flatMap((sample) =>
        sample.label === label && sample.pages?.length ? [sample.pages] : [],
      );
      if (runs.length === 0) {
        return [];
      }
      const measured = Math.min(...runs.map((pages) => pages.length));
      const width = Math.max(1, Math.min(options.earlyPages, Math.floor(measured / 2)));
      const early = Array.from({ length: width }, (_, index) => index + 1);
      const late = Array.from({ length: width }, (_, index) => measured - width + index + 1);
      const pick = (indexes: number[], name: MetricName) =>
        median(
          runs.flatMap((run) =>
            run.flatMap((page) =>
              indexes.includes(page.page) && !page.profiled ? (readMetric(page, name) ?? []) : [],
            ),
          ),
        );
      const perPage = Array.from({ length: measured }, (_, index) => ({
        page: index + 1,
        loadedAfter: median(runs.map((run) => run[index]!.after)),
        ...Object.fromEntries(
          metricNames.map((name) => [
            name,
            median(
              runs.flatMap((run) =>
                run[index]!.profiled ? [] : (readMetric(run[index]!, name) ?? []),
              ),
            ),
          ]),
        ),
      })) as Array<
        { page: number; loadedAfter: number | null } & Record<MetricName, number | null>
      >;
      const metrics = Object.fromEntries(
        metricNames.map((name) => {
          const earlyValue = pick(early, name);
          const lateValue = pick(late, name);
          return [
            name,
            {
              early: earlyValue,
              late: lateValue,
              ratio: earlyValue && lateValue !== null ? lateValue / earlyValue : null,
            },
          ];
        }),
      ) as Record<MetricName, { early: number | null; late: number | null; ratio: number | null }>;
      return [
        [label, { samples: runs.length, measuredPages: measured, early, late, metrics, perPage }],
      ];
    }),
  );
}

function formatSummary(summary: ReturnType<typeof summarize>, hostLoad: unknown) {
  const format = (value: number | null, digits = 1) =>
    value === null ? "n/a" : value.toFixed(digits);
  const lines = [
    `# Control UI older-history depth: ${options.messages} messages, ${options.cpuThrottle}x CPU`,
    "",
    `Host load (1/5/15 min, ${availableParallelism()} CPUs): ${JSON.stringify(hostLoad)}`,
    "",
  ];
  for (const [label, entry] of Object.entries(summary)) {
    lines.push(
      `## ${label}: ${entry.samples} sample(s), ${entry.measuredPages} pages (early ${entry.early.join(",")}; late ${entry.late.join(",")})`,
      "",
      "| Metric (median) | Early | Late | Late/early |",
      "| --- | ---: | ---: | ---: |",
      ...metricNames.map((name) => {
        const metric = entry.metrics[name];
        return `| ${name} | ${format(metric.early)} | ${format(metric.late)} | ${format(metric.ratio, 2)} |`;
      }),
      "",
      "| Page | Loaded | Wheel→change ms | Script ms | Task ms | Layout ms | Style ms | Max long task ms | Heap MB | chat.history ms |",
      "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
      ...entry.perPage.map(
        (row) =>
          `| ${row.page} | ${format(row.loadedAfter, 0)} | ${format(row.wheelToChangeMs, 0)} | ${format(row.scriptMs, 0)} | ${format(row.taskMs, 0)} | ${format(row.layoutMs, 0)} | ${format(row.styleMs, 0)} | ${format(row.longTaskMaxMs, 0)} | ${format(row.heapMb, 0)} | ${format(row.historyLatencyMs, 0)} |`,
      ),
      "",
    );
  }
  return lines.join("\n");
}

await mkdir(output, { recursive: true });
const resultsPath = path.join(output, "results.json");
const report: Record<string, unknown> = {
  benchmark: "control-ui-history-depth",
  runId: randomUUID(),
  startedAt: new Date().toISOString(),
  argv: process.argv.slice(2),
  options: {
    ...options,
    scenario: values.scenario,
    variant: values.variant,
    profileBranchPhase: values["profile-branch-phase"],
    profilePages: [...options.profilePages],
  },
  bundles: await Promise.all(
    bundles.map(async (bundle) => ({
      ...bundle,
      realPath: await realpath(bundle.dir),
      buildId: await readBuildId(bundle.dir),
    })),
  ),
};
const hostLoad: { cpus: number; start: number[]; end?: number[] } = {
  cpus: availableParallelism(),
  start: loadavg(),
};
const gateway: Record<string, unknown> = {};
const samples: Array<Record<string, unknown> & { label: string; pages?: PageRecord[] }> = [];
const save = () =>
  writeFile(resultsPath, `${JSON.stringify({ ...report, hostLoad, gateway, samples }, null, 2)}\n`);

bindInheritedNativeProcessOwner(
  resolveRuntimeWorkerUrl({
    ...runtimeProcessEntrypoints.serviceChildGroupAnchor,
    root: fileURLToPath(new URL("..", import.meta.url)),
  }).href,
);
const owner = await createOpenClawTestInstance({
  name: "history-depth",
  env: { OPENCLAW_TEST_MINIMAL_GATEWAY: "0" },
  startTimeoutMs: options.gatewayStartTimeoutMs,
  stopTimeoutMs: options.gatewayStopTimeoutMs,
});
for (const key of ["OPENCLAW_HOME", "OPENCLAW_STATE_DIR", "OPENCLAW_CONFIG_PATH"]) {
  process.env[key] = owner.env[key];
}
let stopInjection: (() => Promise<void>) | undefined;
let setupClient: Awaited<ReturnType<typeof acquireGatewayTestClient>> | undefined;
let stream: Awaited<ReturnType<typeof startHistoryStream>> | undefined;
try {
  const workspace = owner.state.path("workspace");
  for (let index = 0; index < options.skills; index += 1) {
    const name = `bench-skill-${index}`;
    await mkdir(path.join(workspace, "skills", name), { recursive: true });
    await writeFile(
      path.join(workspace, "skills", name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Synthetic benchmark skill ${index} that crowds the skill catalog.\n---\n\n# ${name}\n\nFollow synthetic procedure ${index}.\n`,
    );
  }
  await mkdir(workspace, { recursive: true });
  const servedRoot = owner.state.path("control-ui");
  const stagedRoot = (label: string) => owner.state.path(`control-ui-${label}`);
  for (const bundle of bundles) {
    await cp(bundle.dir, stagedRoot(bundle.label), { recursive: true });
  }
  let served = bundles[0]!.label;
  await rename(stagedRoot(served), servedRoot);
  stream = options.selectedStream ? await startHistoryStream() : undefined;
  const config = {
    models: stream?.models,
    agents: {
      defaults: {
        workspace,
        ...(stream
          ? { model: "fixture/history", timeoutSeconds: 3600, compaction: { enabled: false } }
          : {}),
      },
      entries: { main: { workspace, identity: { name: "History depth assistant" } } },
    },
    gateway: {
      port: owner.port,
      auth: { mode: "token" as const, token: owner.gatewayToken },
      controlUi: { enabled: true, root: servedRoot },
    },
  };
  await owner.state.writeConfig(config);
  ensureGatewayOwnerProfile("Synthetic Viewer", { env: owner.env });
  const gatewayStarted = Date.now();
  await owner.startGateway();
  gateway.startMs = Date.now() - gatewayStarted;
  console.log(`[history-depth] Gateway ready in ${String(gateway.startMs)} ms`);

  const { appendTranscriptMessages } = await import("../src/config/sessions/session-accessor.js");
  const client = await acquireGatewayTestClient(
    {
      url: owner.url,
      token: owner.gatewayToken,
      env: owner.env,
      clientName: "cli",
      mode: "cli",
      role: "operator",
      instanceId: randomUUID(),
      scopes: ["operator.admin"],
      caps: ["ultrafast"],
      deviceIdentity: null,
      deviceAuthScope: owner.url,
      sharedStateMode: "read-only",
      requestTimeoutMs: 60_000,
    },
    {
      timeoutMs: 60_000,
      timeoutMessage: "History depth setup client did not connect",
      closeMessage: "History depth setup client closed during connect",
    },
  );
  setupClient = client;
  const seedStarted = Date.now();
  const otherKeys = Array.from(
    { length: options.otherSessions },
    (_, index) => `agent:main:history-depth-other-${index}`,
  );
  const seedSession = async (key: string, count: number, selected: boolean) => {
    const created = await client.request("sessions.create", {
      key,
      agentId: "main",
      label: key === sessionKey ? "History depth proof" : key.split(":").at(-1),
    });
    if (created.ok !== true) {
      throw new Error(`sessions.create failed for ${key}`);
    }
    const controlledTail = selected && (stream || options.holdPage);
    const messages = seedTranscript(
      controlledTail ? count - 1 : count,
      selected ? "Depth" : "Other",
      1_780_000_000_000,
    );
    if (controlledTail && !stream) {
      messages.push({ message: { role: "user", content: streamPrompt, timestamp: Date.now() } });
    }
    for (let offset = 0; offset < messages.length; offset += 2_000) {
      await appendTranscriptMessages(
        { agentId: "main", sessionKey: key, sessionId: String(created.sessionId), env: owner.env },
        { config, messages: messages.slice(offset, offset + 2_000) },
      );
    }
  };
  if (!stream && values.scenario === "depth") {
    await seedSession(sessionKey, options.messages, true);
  }
  for (const other of otherKeys) {
    await seedSession(other, otherSessionMessages, false);
  }
  if (values.scenario === "branch-demand") {
    for (const key of branchKeys) {
      await seedSession(key, options.messages, false);
      const history = await client.request<{ messages: Array<Record<string, unknown>> }>(
        "chat.history",
        {
          sessionKey: key,
          limit: 80,
          maxBytes: 256 * 1024,
        },
      );
      const question = history.messages.findLast((message) => message.role === "user");
      const id = (question?.["__openclaw"] as { id?: string } | undefined)?.id;
      if (!id) {
        throw new Error("Branch fixture has no user entry identity");
      }
      await client.request("sessions.rewind", { sessionKey: key, entryId: id });
      await client.request("chat.inject", {
        sessionKey: key,
        message: `${key} alternate branch fixture`,
      });
      const result = await client.request<{ branches: unknown[] }>("sessions.branches.list", {
        sessionKey: key,
      });
      if (result.branches.length < 2) {
        throw new Error("Branch fixture did not create an alternate leaf");
      }
    }
  }
  Object.assign(gateway, {
    seedMs: Date.now() - seedStarted,
    skills: options.skills,
    otherSessions: options.otherSessions,
  });
  console.log(`[history-depth] Seeded transcripts in ${String(gateway.seedMs)} ms`);

  const runDepth = async (bundle: (typeof bundles)[number], sampleDir: string) => {
    if (!stream) {
      return runSample({ owner, bundle, sampleDir });
    }
    const key = `${sessionKey}-${randomUUID()}`;
    await seedSession(key, options.messages, true);
    const runId = randomUUID();
    let started = false;
    try {
      return await runSample({
        owner,
        bundle,
        sampleDir,
        live: {
          key,
          start: async () => {
            started = true;
            await client.request("chat.send", {
              sessionKey: key,
              message: streamPrompt,
              idempotencyKey: runId,
            });
          },
          advance: stream.advance,
        },
      });
    } finally {
      if (started) {
        await client.request("chat.abort", { sessionKey: key, runId });
      }
    }
  };

  if (otherKeys.length > 0) {
    const injection = {
      intervalMs: options.injectIntervalMs,
      sent: 0,
      ok: 0,
      failed: 0,
      lastError: undefined as string | undefined,
    };
    gateway.injection = injection;
    const stop = new AbortController();
    const loop = (async () => {
      for (let index = 0; !stop.signal.aborted; index += 1) {
        const started = Date.now();
        injection.sent += 1;
        await client
          .request("chat.inject", {
            sessionKey: otherKeys[index % otherKeys.length]!,
            message: `Background update ${index}: synthetic activity.`,
          })
          .then(
            () => (injection.ok += 1),
            (error: unknown) => {
              injection.failed += 1;
              injection.lastError = formatErrorMessage(error);
            },
          );
        await sleep(Math.max(0, options.injectIntervalMs - (Date.now() - started)));
      }
    })();
    stopInjection = () => {
      stop.abort();
      return loop;
    };
  }

  for (let pair = 0; pair < options.pairs; pair += 1) {
    for (const bundle of pair % 2 === 0 ? bundles : bundles.toReversed()) {
      if (served !== bundle.label) {
        await rename(servedRoot, stagedRoot(served));
        await rename(stagedRoot(bundle.label), servedRoot);
        served = bundle.label;
      }
      const sampleDir = path.join(output, `pair-${pair + 1}-${bundle.label}`);
      const loadBefore = loadavg();
      let branchSamples: Awaited<ReturnType<typeof runSample>>[] | undefined;
      try {
        if (values.scenario === "branch-demand") {
          branchSamples = [];
          for (const key of branchKeys) {
            branchSamples.push(
              await runSample({
                owner,
                bundle,
                client,
                branchTarget: key,
                sampleDir: path.join(sampleDir, key.split(":").at(-1)!),
              }),
            );
          }
        }
        const result = branchSamples
          ? { pages: [], branchSamples, verification: { ok: true, complete: true } }
          : await runDepth(bundle, sampleDir);
        samples.push({
          label: bundle.label,
          pair: pair + 1,
          loadBefore,
          loadAfter: loadavg(),
          ...result,
        });
        if (!result.verification.ok || !result.verification.complete) {
          if (!result.verification.ok || options.pages === 0) {
            process.exitCode = 1;
          }
          console.warn(
            `[history-depth] ${bundle.label} verification: ${JSON.stringify(result.verification)}`,
          );
        }
      } catch (error) {
        samples.push({
          label: bundle.label,
          pair: pair + 1,
          loadBefore,
          error: formatErrorMessage(error),
          ...(branchSamples ? { branchSamples } : {}),
        });
        process.exitCode = 1;
        console.error(
          `[history-depth] ${bundle.label} pair ${pair + 1} failed: ${formatErrorMessage(error)}`,
        );
      }
      await save();
    }
  }
} finally {
  try {
    await stream?.close();
    await stopInjection?.();
    hostLoad.end = loadavg();
    report.finishedAt = new Date().toISOString();
    const summary = summarize(samples);
    report.summary = summary;
    await save();
    if (Object.keys(summary).length > 0) {
      const text = formatSummary(summary, hostLoad);
      await writeFile(path.join(output, "summary.md"), `${text}\n`);
      console.log(text);
    }
    await writeFile(
      path.join(output, "gateway.log"),
      [owner.gatewayToken, owner.hookToken].reduce(
        (log, token) => log.replaceAll(token, "[redacted]"),
        owner.logs(),
      ),
    );
  } finally {
    try {
      try {
        await setupClient?.stopAndWait({ timeoutMs: 5_000 });
      } finally {
        await owner.cleanup();
      }
      gateway.cleanup = { ok: true };
    } catch (error) {
      process.exitCode = 1;
      gateway.cleanup = { ok: false, error: formatErrorMessage(error) };
      console.warn(
        `[history-depth] Gateway cleanup failed; results kept: ${formatErrorMessage(error)}`,
      );
    }
    await save();
    console.log(`[history-depth] Results: ${resultsPath}`);
  }
}
