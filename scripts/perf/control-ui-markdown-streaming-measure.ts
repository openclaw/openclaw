import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { chromium, type BrowserContext, type Page } from "playwright";
import { resolvePlaywrightChromiumExecutablePath } from "../../ui/src/test-helpers/playwright-chromium.ts";
import {
  mapColdLoadCpuProfile,
  summarizeCpuProfile,
  type ColdLoadCpuProfile,
} from "../lib/control-ui-cold-load-trace.ts";

type ScenarioName = "fence2" | "fence4" | "fenceAfterList" | "fencedDiff" | "listItemDiff";
type Stats = { median: number; p95: number; min: number; max: number; spread: number };
type WorkCounts = {
  innerHtmlSets: number;
  innerHtmlSetChars: number;
  innerHtmlSetCharsPerDelta: number;
  innerHtmlReads: number;
  innerHtmlReadChars: number;
  innerHtmlReadCharsPerDelta: number;
  sanitizeWalks: number;
  sanitizerNodesWalked: number;
  sanitizerNodesPerDelta: number;
  domMutations: number;
  domAddedNodes: number;
  domAddedNodesPerDelta: number;
};
type ScenarioResult = {
  deltas: number;
  measuredDeltas: number;
  prePreserved: boolean;
  finalHtmlLen: number;
  finalHtmlSha256: string;
  streamingFinalParity: boolean;
  renderMs: Stats;
  frameMs: Stats;
  cpuMs: { taskMs: number; scriptMs: number; layoutMs: number; recalcStyleMs: number };
  renderSamples: number[];
  frameSamples: number[];
  counts?: WorkCounts;
};
type RunResult = {
  label: string;
  runIndex: number;
  assets: string[];
  loadBefore: number[];
  loadAfter: number[];
  scenarios: Record<ScenarioName, ScenarioResult>;
};
type ObsState = {
  wsOpen: boolean;
  measuring: boolean;
  finalSeen: boolean;
  deltas: number;
  measuredDeltas: number;
  renderSamples: number[];
  frameSamples: number[];
  prePreserved: boolean;
  lastStreamingHtml: string;
  innerHtmlSets: number;
  innerHtmlSetChars: number;
  innerHtmlReads: number;
  innerHtmlReadChars: number;
  sanitizeWalks: number;
  sanitizerNodesWalked: number;
  domMutations: number;
  domAddedNodes: number;
  reset: (minLen: number) => void;
  resetSession: () => Promise<boolean>;
};
type ObsWindow = Window & { perfObs: ObsState; perfStripHtml: (value: string) => string };

const ALL_SCENARIOS: ScenarioName[] = [
  "fence2",
  "fence4",
  "fenceAfterList",
  "fencedDiff",
  "listItemDiff",
];
const TIMELINE_EVENTS = new Set([
  "FunctionCall",
  "EvaluateScript",
  "ParseHTML",
  "UpdateLayoutTree",
  "Layout",
  "Paint",
  "CompositeLayers",
  "MinorGC",
  "MajorGC",
]);
const r2 = (n: number) => Number((Number.isFinite(n) ? n : 0).toFixed(2));
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

function buildChunks(scenario: ScenarioName, paragraphs: number, appendPairs: number): string[] {
  const fence = (indent: string, lead = "", marker = "```", prefix = "") => [
    `${prefix}${lead}${marker}js\nfunction compute(value) {\n${indent}const doubled = value * 2;\n`,
    `${indent}return doubled;\n}\n${lead}${marker}\n\n`,
  ];
  const intro =
    scenario === "fence2"
      ? fence("  ")
      : scenario === "fence4"
        ? fence("    ")
        : scenario === "fenceAfterList"
          ? fence("    ", "  ", "~~~", "- before\n\nNext\n\n")
          : scenario === "fencedDiff"
            ? ["```diff\n-\n+\n-old\n", "+new\n```\n\n"]
            : ["1. Apply:\n\n   ```diff\n   -", "old\n   +new\n   ```\n\nDone.\n\n"];
  const body = Array.from(
    { length: paragraphs },
    (_, i) =>
      `Paragraph ${i} with **bold**, *italic*, \`inlineCode_${i}\`, and [link](https://example.com/${i}).\n\n`,
  ).join("");
  const tail = Array.from({ length: appendPairs }, (_, i) => [
    `Tail update ${i} part one with **bold_${i}** and \`code_${i}\`. `,
    `Tail update ${i} part two finishing paragraph ${i}.\n\n`,
  ]).flat();
  return [...intro, body, ...tail];
}

function prefixThreshold(scenario: ScenarioName, paragraphs: number): number {
  return buildChunks(scenario, paragraphs, 0).join("").length + 1;
}

function computeStats(samples: number[]): Stats {
  if (samples.length === 0) {
    return { median: 0, p95: 0, min: 0, max: 0, spread: 0 };
  }
  const s = [...samples].toSorted((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  const median = s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
  const p95 = s[Math.min(s.length - 1, Math.floor(0.95 * (s.length - 1)))]!;
  return {
    median: r2(median),
    p95: r2(p95),
    min: r2(s[0]!),
    max: r2(s[s.length - 1]!),
    spread: r2(s[s.length - 1]! - s[0]!),
  };
}

async function startSseStub(
  port: number,
  paragraphs: number,
  appendPairs: number,
  chunkMs: number,
): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || !req.url?.includes("/chat/completions")) {
      res.writeHead(404).end();
      return;
    }
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(parts)
        .toString("utf8")
        .match(/PERF_CASE:([A-Za-z0-9_]+)/)?.[1];
      const scenario: ScenarioName = ALL_SCENARIOS.includes(raw as ScenarioName)
        ? (raw as ScenarioName)
        : "fence4";
      const chunks = buildChunks(scenario, paragraphs, appendPairs);
      const prefixChunkCount = buildChunks(scenario, paragraphs, 0).length;
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      void (async () => {
        for (let i = 0; i < chunks.length; i++) {
          const chunk = chunks[i]!;
          if (res.writableEnded || res.destroyed) {
            return;
          }
          res.write(
            `data: ${JSON.stringify({ id: "cmpl-perf", object: "chat.completion.chunk", created: 1700000000, model: "m1", choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }] })}\n\n`,
          );
          const delayMs = i === prefixChunkCount - 1 ? Math.max(chunkMs, 1000) : chunkMs;
          await new Promise<void>((resolve) => {
            setTimeout(resolve, delayMs);
          });
        }
        if (!res.writableEnded && !res.destroyed) {
          res.write(
            `data: ${JSON.stringify({ id: "cmpl-perf", object: "chat.completion.chunk", created: 1700000000, model: "m1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
        }
      })();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  return server;
}

function buildObserverInitScript(countMode: boolean): string {
  return `(() => {
    const OrigWS = window.WebSocket;
    let activeWs = null, resetSeq = 0, inObs = false;
    const pendingResets = new Map();
    const obs = {
      wsOpen: false, measuring: false, finalSeen: false, minLen: 0, accumLen: 0,
      deltas: 0, measuredDeltas: 0, renderSamples: [], frameSamples: [],
      firstPre: null, prePreserved: true, lastStreamingHtml: "",
      innerHtmlSets: 0, innerHtmlSetChars: 0, innerHtmlReads: 0, innerHtmlReadChars: 0,
      sanitizeWalks: 0, sanitizerNodesWalked: 0, domMutations: 0, domAddedNodes: 0,
      reset(minLen) {
        Object.assign(this, {
          measuring: false, finalSeen: false, minLen, accumLen: 0, deltas: 0, measuredDeltas: 0,
          renderSamples: [], frameSamples: [], firstPre: null, prePreserved: true, lastStreamingHtml: "",
          innerHtmlSets: 0, innerHtmlSetChars: 0, innerHtmlReads: 0, innerHtmlReadChars: 0,
          sanitizeWalks: 0, sanitizerNodesWalked: 0, domMutations: 0, domAddedNodes: 0,
        });
      },
      resetSession() {
        return new Promise((resolve) => {
          if (!activeWs || activeWs.readyState !== OrigWS.OPEN) { resolve(false); return; }
          const id = "perf-reset-" + (++resetSeq);
          const t = setTimeout(() => { pendingResets.delete(id); resolve(false); }, 5000);
          pendingResets.set(id, (ok) => { clearTimeout(t); resolve(ok); });
          activeWs.send(JSON.stringify({ type: "req", id, method: "sessions.reset", params: { key: "agent:main:main" } }));
        });
      },
    };
    window.perfObs = obs;
    const stripHtml = (h) => h.replace(/<!--[\\s\\S]*?-->/g, "").replace(/<img\\b[^>]*class="markdown-link-favicon"[^>]*>/g, "").trim();
    window.perfStripHtml = stripHtml;
    if (${JSON.stringify(countMode)}) {
      const desc = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
      if (desc && desc.get && desc.set) {
        Object.defineProperty(Element.prototype, "innerHTML", {
          configurable: true,
          get() {
            const v = desc.get.call(this);
            if (!inObs && obs.measuring && typeof v === "string") { obs.innerHtmlReads += 1; obs.innerHtmlReadChars += v.length; }
            return v;
          },
          set(v) {
            if (!inObs && obs.measuring && typeof v === "string") { obs.innerHtmlSets += 1; obs.innerHtmlSetChars += v.length; }
            return desc.set.call(this, v);
          },
        });
      }
      const origIter = Document.prototype.createNodeIterator;
      Document.prototype.createNodeIterator = function (...args) {
        if (!inObs && obs.measuring) { obs.sanitizeWalks += 1; }
        const iter = origIter.apply(this, args);
        const origNext = iter.nextNode;
        iter.nextNode = function () {
          const n = origNext.call(this);
          if (!inObs && obs.measuring && n) { obs.sanitizerNodesWalked += 1; }
          return n;
        };
        return iter;
      };
      const mo = new MutationObserver((recs) => {
        if (!obs.measuring) { return; }
        for (const rec of recs) {
          const el = rec.target instanceof Element ? rec.target : rec.target.parentElement;
          if (el && el.closest(".chat-bubble.streaming .chat-text")) { obs.domMutations += 1; obs.domAddedNodes += rec.addedNodes.length; }
        }
      });
      window.addEventListener("DOMContentLoaded", () => {
        if (document.body) { mo.observe(document.body, { childList: true, subtree: true, characterData: true }); }
      });
    }
    const onMsg = (raw) => {
      if (typeof raw !== "string") { return; }
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (msg && msg.type === "res" && typeof msg.id === "string" && pendingResets.has(msg.id)) {
        const done = pendingResets.get(msg.id); pendingResets.delete(msg.id); done(msg.ok === true); return;
      }
      if (!msg || msg.type !== "event" || msg.event !== "chat") { return; }
      const p = msg.payload || {};
      if (p.state === "delta") {
        obs.deltas += 1;
        if (typeof p.deltaText === "string") { obs.accumLen += p.deltaText.length; }
        else {
          const c = p.message && p.message.content;
          const t = Array.isArray(c) ? c.map((x) => (x && typeof x.text === "string" ? x.text : "")).join("") : typeof c === "string" ? c : "";
          if (t.length > obs.accumLen) { obs.accumLen = t.length; }
        }
        const measure = obs.accumLen >= obs.minLen;
        if (measure) { obs.measuring = true; }
        const t0 = performance.now();
        let rafStart = 0;
        requestAnimationFrame(() => { rafStart = performance.now(); });
        queueMicrotask(() => requestAnimationFrame(() => setTimeout(() => {
          const after = performance.now();
          const bubble = document.querySelector(".chat-bubble.streaming .chat-text");
          if (!bubble) { return; }
          inObs = true;
          try { obs.lastStreamingHtml = stripHtml(bubble.innerHTML); } finally { inObs = false; }
          if (measure) {
            obs.measuredDeltas += 1;
            obs.renderSamples.push(rafStart > 0 ? Math.max(0, after - rafStart) : 0);
            obs.frameSamples.push(after - t0);
            const pre = bubble.querySelector("pre");
            if (pre) { if (!obs.firstPre) { obs.firstPre = pre; } else if (obs.firstPre !== pre) { obs.prePreserved = false; } }
          }
        }, 0)));
      } else if (p.state === "final") { obs.measuring = false; obs.finalSeen = true; }
    };
    function PatchedWS(...args) {
      const ws = new OrigWS(...args);
      ws.addEventListener("open", () => { activeWs = ws; obs.wsOpen = true; });
      ws.addEventListener("message", (ev) => onMsg(ev.data));
      return ws;
    }
    Object.assign(PatchedWS, { CONNECTING: OrigWS.CONNECTING, OPEN: OrigWS.OPEN, CLOSING: OrigWS.CLOSING, CLOSED: OrigWS.CLOSED });
    PatchedWS.prototype = OrigWS.prototype;
    window.WebSocket = PatchedWS;
  })();`;
}

async function openReadyChat(page: Page, url: string) {
  for (let attempt = 0; attempt < 6; attempt++) {
    await page.goto(url, { waitUntil: "domcontentloaded" });
    try {
      await page.locator(".agent-chat__composer-combobox textarea").waitFor({ timeout: 10_000 });
      await page.waitForFunction(
        () => (window as unknown as ObsWindow).perfObs?.wsOpen,
        undefined,
        { timeout: 10_000 },
      );
      await page.waitForTimeout(300);
      return;
    } catch (error) {
      if (attempt === 5) {
        throw error;
      }
      await page.waitForTimeout(1500);
    }
  }
}

async function prepareAndSubmit(
  page: Page,
  gatewayUrl: string,
  token: string,
  scenario: ScenarioName,
  minLen: number,
  beforeSubmit?: () => Promise<void>,
) {
  const url = `${new URL("/chat", gatewayUrl).toString()}${token ? `#token=${encodeURIComponent(token)}` : ""}`;
  await openReadyChat(page, url);
  const ok = await page.evaluate(() => (window as unknown as ObsWindow).perfObs.resetSession());
  if (!ok) {
    throw new Error("sessions.reset over Gateway WebSocket failed");
  }
  await openReadyChat(page, url);
  await page.evaluate((n) => (window as unknown as ObsWindow).perfObs.reset(n), minLen);
  if (beforeSubmit) {
    await beforeSubmit();
  }
  const composer = page.locator(".agent-chat__composer-combobox textarea");
  await composer.fill(`PERF_CASE:${scenario}`);
  await composer.press("Enter");
}

async function readAssets(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    performance
      .getEntriesByType("resource")
      .map((entry) => new URL(entry.name).pathname)
      .filter((p) => p.includes("chat-transcript-runtime") || p.includes("control-ui-connection")),
  );
}

async function readCpuMetrics(
  cdp: Awaited<ReturnType<BrowserContext["newCDPSession"]>>,
): Promise<Record<string, number>> {
  const res = (await cdp.send("Performance.getMetrics")) as {
    metrics: { name: string; value: number }[];
  };
  return Object.fromEntries(res.metrics.map(({ name, value }) => [name, value]));
}

async function runSinglePass(options: {
  context: BrowserContext;
  label: string;
  runIndex: number;
  gatewayUrl: string;
  token: string;
  scenarios: ScenarioName[];
  paragraphs: number;
  countMode: boolean;
}): Promise<RunResult> {
  const page = await options.context.newPage();
  page.setDefaultTimeout(60_000);
  await page.addInitScript({ content: buildObserverInitScript(options.countMode) });
  const cdp = await options.context.newCDPSession(page);
  await cdp.send("Performance.enable", { timeDomain: "threadTicks" });
  const loadBefore = os.loadavg().map(r2);
  const scenarios = {} as Record<ScenarioName, ScenarioResult>;
  let assets: string[] = [];
  try {
    for (const scenario of options.scenarios) {
      let cpuBefore: Record<string, number> = {};
      await prepareAndSubmit(
        page,
        options.gatewayUrl,
        options.token,
        scenario,
        prefixThreshold(scenario, options.paragraphs),
        async () => {
          cpuBefore = await readCpuMetrics(cdp);
        },
      );
      await page.waitForFunction(
        () => (window as unknown as ObsWindow).perfObs.finalSeen,
        undefined,
        { timeout: 60_000 },
      );
      await page.waitForFunction(
        () => !document.querySelector(".chat-bubble.streaming"),
        undefined,
        { timeout: 15_000 },
      );
      await page.waitForTimeout(200);
      const cpuAfter = await readCpuMetrics(cdp);
      if (assets.length === 0) {
        assets = await readAssets(page);
      }
      const raw = await page.evaluate(() => {
        const obs = (window as unknown as ObsWindow).perfObs;
        const bubbles = Array.from(
          document.querySelectorAll(
            ".chat-group.assistant .chat-bubble:not(.streaming) .chat-text",
          ),
        );
        const last = bubbles[bubbles.length - 1];
        return {
          ...obs,
          streamingHtml: obs.lastStreamingHtml,
          finalHtml: last ? (window as unknown as ObsWindow).perfStripHtml(last.innerHTML) : "",
        };
      });
      const denom = Math.max(1, raw.measuredDeltas);
      const cpuDelta = (k: string) => r2(((cpuAfter[k] ?? 0) - (cpuBefore[k] ?? 0)) * 1000);
      scenarios[scenario] = {
        deltas: raw.deltas,
        measuredDeltas: raw.measuredDeltas,
        prePreserved: raw.prePreserved,
        finalHtmlLen: raw.finalHtml.length,
        finalHtmlSha256: sha256(raw.finalHtml),
        streamingFinalParity: raw.streamingHtml === raw.finalHtml,
        renderMs: computeStats(raw.renderSamples),
        frameMs: computeStats(raw.frameSamples),
        cpuMs: {
          taskMs: cpuDelta("TaskDuration"),
          scriptMs: cpuDelta("ScriptDuration"),
          layoutMs: cpuDelta("LayoutDuration"),
          recalcStyleMs: cpuDelta("RecalcStyleDuration"),
        },
        renderSamples: raw.renderSamples.map(r2),
        frameSamples: raw.frameSamples.map(r2),
        ...(options.countMode
          ? {
              counts: {
                innerHtmlSets: raw.innerHtmlSets,
                innerHtmlSetChars: raw.innerHtmlSetChars,
                innerHtmlSetCharsPerDelta: Math.round(raw.innerHtmlSetChars / denom),
                innerHtmlReads: raw.innerHtmlReads,
                innerHtmlReadChars: raw.innerHtmlReadChars,
                innerHtmlReadCharsPerDelta: Math.round(raw.innerHtmlReadChars / denom),
                sanitizeWalks: raw.sanitizeWalks,
                sanitizerNodesWalked: raw.sanitizerNodesWalked,
                sanitizerNodesPerDelta: Math.round(raw.sanitizerNodesWalked / denom),
                domMutations: raw.domMutations,
                domAddedNodes: raw.domAddedNodes,
                domAddedNodesPerDelta: r2(raw.domAddedNodes / denom),
              },
            }
          : {}),
      };
    }
  } finally {
    await cdp.detach();
    await page.close();
  }
  return {
    label: options.label,
    runIndex: options.runIndex,
    assets,
    loadBefore,
    loadAfter: os.loadavg().map(r2),
    scenarios,
  };
}

async function runTracePass(options: {
  context: BrowserContext;
  label: string;
  gatewayUrl: string;
  token: string;
  assetsDir: string;
  scenario: ScenarioName;
  paragraphs: number;
}) {
  const minLen = prefixThreshold(options.scenario, options.paragraphs);
  const runWindow = async <T>(
    capture: (page: Page, cdp: Awaited<ReturnType<BrowserContext["newCDPSession"]>>) => Promise<T>,
  ) => {
    const page = await options.context.newPage();
    page.setDefaultTimeout(60_000);
    await page.addInitScript({ content: buildObserverInitScript(false) });
    const cdp = await options.context.newCDPSession(page);
    try {
      await prepareAndSubmit(page, options.gatewayUrl, options.token, options.scenario, minLen);
      const assets = await readAssets(page);
      await page.waitForFunction(
        () => (window as unknown as ObsWindow).perfObs.measuring,
        undefined,
        { timeout: 30_000 },
      );
      const result = await capture(page, cdp);
      return { assets, result };
    } finally {
      await cdp.detach();
      await page.close();
    }
  };

  const { assets, result: profile } = await runWindow(async (page, cdp) => {
    await cdp.send("Profiler.enable");
    await cdp.send("Profiler.start");
    await page.waitForFunction(
      () => (window as unknown as ObsWindow).perfObs.finalSeen,
      undefined,
      { timeout: 60_000 },
    );
    return ((await cdp.send("Profiler.stop")) as { profile: ColdLoadCpuProfile }).profile;
  });

  const mapped = await mapColdLoadCpuProfile(profile, {
    assetBaseUrl: new URL("/assets/", options.gatewayUrl).href,
    assetDirectory: path.resolve(options.assetsDir),
  });
  const summarized = summarizeCpuProfile(mapped.profile, { includeTables: true });
  const allFiles = summarized.tables?.files ?? [];
  const allFns = summarized.tables?.functions ?? [];
  const fileMs = (needle: string) =>
    r2(allFiles.filter((f) => f.url.includes(needle)).reduce((a, f) => a + f.inclusiveMs, 0));
  const fnMs = (name: string) =>
    r2(allFns.filter((f) => f.functionName === name).reduce((a, f) => a + f.inclusiveMs, 0));

  const { result: events } = await runWindow(async (page, cdp) => {
    const collected: { name?: string; ph?: string; dur?: number }[] = [];
    cdp.on("Tracing.dataCollected", (payload: { value?: unknown[] }) => {
      for (const item of payload.value ?? []) {
        if (item && typeof item === "object") {
          collected.push(item as { name?: string; ph?: string; dur?: number });
        }
      }
    });
    const done = new Promise<void>((resolve) => {
      cdp.once("Tracing.tracingComplete", () => resolve());
    });
    await cdp.send("Tracing.start", {
      traceConfig: { includedCategories: ["devtools.timeline", "v8.execute"] },
    });
    await page.waitForFunction(
      () => (window as unknown as ObsWindow).perfObs.finalSeen,
      undefined,
      { timeout: 60_000 },
    );
    await cdp.send("Tracing.end");
    await done;
    return collected;
  });

  const timelineMs: Record<string, { count: number; totalMs: number }> = {};
  for (const ev of events) {
    if (ev.ph !== "X" || !ev.name || typeof ev.dur !== "number" || !TIMELINE_EVENTS.has(ev.name)) {
      continue;
    }
    const row = timelineMs[ev.name] ?? { count: 0, totalMs: 0 };
    row.count += 1;
    row.totalMs = r2(row.totalMs + ev.dur / 1000);
    timelineMs[ev.name] = row;
  }

  return {
    label: options.label,
    scenario: options.scenario,
    assets,
    mappedFrames: mapped.mappedFrames,
    unmappedFrames: mapped.unmappedFrames,
    sampledMs: r2(summarized.sampledMs),
    idleMs: r2(summarized.idleMs),
    activeMs: r2(summarized.sampledMs - summarized.idleMs),
    attributionMs: {
      toStreamingMarkdownDomParts: fnMs("toStreamingMarkdownDomParts"),
      renderSanitizedMarkdown: fnMs("renderSanitizedMarkdown"),
      markdownLiveTs: fileMs("ui/src/components/markdown-live.ts"),
      markdownStreamingTs: fileMs("ui/src/components/markdown-streaming.ts"),
      markdownTs: fileMs("ui/src/components/markdown.ts"),
      dompurify: fileMs("dompurify"),
      markdownIt: fileMs("markdown-it"),
    },
    topFilesByInclusiveMs: allFiles
      .toSorted((a, b) => b.inclusiveMs - a.inclusiveMs)
      .slice(0, 12)
      .map((f) => ({ url: f.url, inclusiveMs: r2(f.inclusiveMs) })),
    topFunctionsByInclusiveMs: allFns
      .toSorted((a, b) => b.inclusiveMs - a.inclusiveMs)
      .slice(0, 15)
      .map((f) => ({
        fn: f.functionName,
        url: f.url,
        line: f.lineNumber,
        selfMs: r2(f.selfMs),
        inclusiveMs: r2(f.inclusiveMs),
      })),
    timelineMs,
  };
}

function summarizeLabel(runs: RunResult[], scenarios: ScenarioName[]) {
  return Object.fromEntries(
    scenarios.map((scenario) => {
      const entries = runs.map((r) => r.scenarios[scenario]);
      return [
        scenario,
        {
          runs: entries.length,
          perRunRenderMedians: entries.map((e) => e.renderMs.median),
          renderRunMedian: computeStats(entries.map((e) => e.renderMs.median)),
          renderPooledMs: computeStats(entries.flatMap((e) => e.renderSamples)),
          frameRunMedian: computeStats(entries.map((e) => e.frameMs.median)),
          framePooledMs: computeStats(entries.flatMap((e) => e.frameSamples)),
          scriptCpuMs: computeStats(entries.map((e) => e.cpuMs.scriptMs)),
          taskCpuMs: computeStats(entries.map((e) => e.cpuMs.taskMs)),
          allPrePreserved: entries.every((e) => e.prePreserved),
          allStreamingFinalParity: entries.every((e) => e.streamingFinalParity),
          finalHtmlHashes: Array.from(new Set(entries.map((e) => e.finalHtmlSha256))),
        },
      ];
    }),
  );
}

const { values } = parseArgs({
  options: {
    "gateway-url": { type: "string" },
    token: { type: "string", default: "" },
    "assets-dir": { type: "string", default: "dist/control-ui/assets" },
    "stub-port": { type: "string" },
    "compare-gateway-url": { type: "string" },
    "compare-token": { type: "string", default: "" },
    "compare-assets-dir": { type: "string" },
    "compare-stub-port": { type: "string" },
    runs: { type: "string", default: "5" },
    paragraphs: { type: "string", default: "380" },
    "append-pairs": { type: "string", default: "8" },
    "chunk-ms": { type: "string", default: "220" },
    cases: { type: "string", default: ALL_SCENARIOS.join(",") },
    count: { type: "boolean", default: false },
    trace: { type: "boolean", default: false },
    "trace-case": { type: "string", default: "fence4" },
    output: { type: "string" },
  },
});

if (!values["gateway-url"]) {
  throw new Error("Missing required --gateway-url");
}
if (values.count && values.trace) {
  throw new Error("Run --count and --trace in separate passes");
}
const runs = Number(values.runs);
const paragraphs = Number(values.paragraphs);
const appendPairs = Number(values["append-pairs"]);
const chunkMs = Number(values["chunk-ms"]);
const scenarios = values.cases.split(",").filter(Boolean) as ScenarioName[];
for (const s of scenarios) {
  if (!ALL_SCENARIOS.includes(s)) {
    throw new Error(`Unknown scenario: ${s}`);
  }
}
const traceCase = values["trace-case"] as ScenarioName;
if (!ALL_SCENARIOS.includes(traceCase)) {
  throw new Error(`Unknown --trace-case: ${values["trace-case"]}`);
}

const servers: http.Server[] = [];
if (values["stub-port"]) {
  servers.push(await startSseStub(Number(values["stub-port"]), paragraphs, appendPairs, chunkMs));
}
if (values["compare-stub-port"] && values["compare-stub-port"] !== values["stub-port"]) {
  servers.push(
    await startSseStub(Number(values["compare-stub-port"]), paragraphs, appendPairs, chunkMs),
  );
}

const browser = await chromium.launch({
  executablePath: resolvePlaywrightChromiumExecutablePath(chromium.executablePath()),
  args: ["--headless=new", "--no-sandbox"],
});

try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 840 } });
  const targets = [
    {
      label: values["compare-gateway-url"] ? "base" : "target",
      gatewayUrl: values["gateway-url"],
      token: values.token,
      assetsDir: values["assets-dir"],
    },
    ...(values["compare-gateway-url"]
      ? [
          {
            label: "head",
            gatewayUrl: values["compare-gateway-url"],
            token: values["compare-token"],
            assetsDir: values["compare-assets-dir"] ?? values["assets-dir"],
          },
        ]
      : []),
  ];

  let report: unknown;
  if (values.trace) {
    const traces = [];
    for (const target of targets) {
      traces.push(
        await runTracePass({
          context,
          label: target.label,
          gatewayUrl: target.gatewayUrl,
          token: target.token,
          assetsDir: target.assetsDir,
          scenario: traceCase,
          paragraphs,
        }),
      );
    }
    report = { mode: "trace", scenario: traceCase, loadAvg: os.loadavg().map(r2), traces };
  } else if (values.count) {
    const countRuns: RunResult[] = [];
    for (const target of targets) {
      countRuns.push(
        await runSinglePass({
          context,
          label: target.label,
          runIndex: 1,
          gatewayUrl: target.gatewayUrl,
          token: target.token,
          scenarios,
          paragraphs,
          countMode: true,
        }),
      );
    }
    report = { mode: "count", paragraphs, appendPairs, chunkMs, runs: countRuns };
  } else {
    const allRuns: RunResult[] = [];
    for (let i = 1; i <= runs; i++) {
      for (const target of targets) {
        allRuns.push(
          await runSinglePass({
            context,
            label: target.label,
            runIndex: i,
            gatewayUrl: target.gatewayUrl,
            token: target.token,
            scenarios,
            paragraphs,
            countMode: false,
          }),
        );
      }
    }
    const summary = Object.fromEntries(
      targets.map((t) => [
        t.label,
        summarizeLabel(
          allRuns.filter((r) => r.label === t.label),
          scenarios,
        ),
      ]),
    );
    const parity = Object.fromEntries(
      scenarios.map((scenario) => {
        const entries = allRuns.map((r) => r.scenarios[scenario]);
        const hashes = Array.from(new Set(entries.map((e) => e.finalHtmlSha256)));
        const ok =
          hashes.length === 1 &&
          entries.every(
            (e) => e.finalHtmlLen > 0 && e.measuredDeltas > 0 && e.streamingFinalParity,
          );
        if (!ok) {
          process.exitCode = 1;
        }
        return [scenario, { matching: ok, hashes }];
      }),
    );
    report = {
      mode: "timing",
      runs,
      interleaved: targets.length === 2,
      paragraphs,
      appendPairs,
      chunkMs,
      host: { cpus: os.cpus().length, platform: process.platform, node: process.version },
      parity,
      summary,
      samples: allRuns,
    };
  }
  await context.close();
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (values.output) {
    await writeFile(values.output, json, "utf8");
  } else {
    process.stdout.write(json);
  }
} finally {
  await browser.close();
  for (const server of servers) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}
