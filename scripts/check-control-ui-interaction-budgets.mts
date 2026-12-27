#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { chromium, type Browser, type Page } from "playwright";
import {
  controlUiSessionUrl,
  createControlUiMockBootstrapConfig,
  defaultControlUiFeatureMethods,
  installMockGateway,
  resolvePlaywrightChromiumExecutablePath,
  startBuiltControlUiE2eServer,
  type ControlUiMockGatewayScenario,
} from "../ui/src/test-helpers/control-ui-e2e.ts";
import { summarizeBenchmarkDistribution } from "./lib/perf-duration-distribution.ts";
import { isRecord } from "./lib/record-shared.mjs";

const INTERACTIONS = [
  "CORE-SESSION-SWITCH",
  "CORE-SEND",
  "CORE-PALETTE-OPEN",
  "CORE-SETTINGS-OPEN",
] as const;
type InteractionId = (typeof INTERACTIONS)[number];
export type InteractionSampleMap = Record<InteractionId, number[]>;
type BudgetConfig = {
  version: 1;
  pairs: number;
  repetitionsPerRun: number;
  warmupRuns: number;
  maxAutomaticReruns: number;
  regression: { relativeRatio: number; minDeltaMs: number };
  absoluteCeilingP95Ms: number;
  absoluteCeilingBlocking: boolean;
  interactions: Record<InteractionId, { maxP95Ms: number }>;
};

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_ARM_TIMEOUT_MS = 60_000;
const SESSION_A = "agent:main:budget-a";
const SESSION_B = "agent:main:budget-b";
const MARKER_A = "Budget Session A seeded transcript";
const MARKER_B = "Budget Session B seeded transcript";
const PROFILE_NAME = "Budget User";

function reqNum(v: unknown, field: string, int: boolean, min: number): number {
  if (typeof v !== "number" || !Number.isFinite(v) || (int && !Number.isInteger(v)) || v < min) {
    throw new Error(`Invalid interaction budget config: ${field}`);
  }
  return v;
}

export function parseControlUiInteractionBudgetConfig(raw: unknown): BudgetConfig {
  if (
    !isRecord(raw) ||
    raw.version !== 1 ||
    !isRecord(raw.regression) ||
    !isRecord(raw.interactions)
  ) {
    throw new Error("Invalid interaction budget config: expected version 1 object");
  }
  const ceiling = reqNum(raw.absoluteCeilingP95Ms, "absoluteCeilingP95Ms", false, 0.001);
  if (typeof raw.absoluteCeilingBlocking !== "boolean") {
    throw new Error("Invalid interaction budget config: absoluteCeilingBlocking");
  }
  const interactions = {} as Record<InteractionId, { maxP95Ms: number }>;
  for (const key of Object.keys(raw.interactions)) {
    if (!(INTERACTIONS as readonly string[]).includes(key)) {
      throw new Error(`Invalid interaction budget config: unknown interaction "${key}"`);
    }
  }
  for (const id of INTERACTIONS) {
    const entry = raw.interactions[id];
    if (!isRecord(entry)) {
      throw new Error(`Invalid interaction budget config: missing "${id}"`);
    }
    const maxP95Ms =
      entry.maxP95Ms === undefined ? ceiling : reqNum(entry.maxP95Ms, id, false, 0.001);
    if (maxP95Ms > ceiling) {
      throw new Error(`Invalid interaction budget config: ${id} exceeds ceiling`);
    }
    interactions[id] = { maxP95Ms };
  }
  return {
    version: 1,
    pairs: reqNum(raw.pairs, "pairs", true, 1),
    repetitionsPerRun: reqNum(raw.repetitionsPerRun, "repetitionsPerRun", true, 1),
    warmupRuns: reqNum(raw.warmupRuns, "warmupRuns", true, 0),
    maxAutomaticReruns: reqNum(raw.maxAutomaticReruns, "maxAutomaticReruns", true, 0),
    regression: {
      relativeRatio: reqNum(raw.regression.relativeRatio, "regression.relativeRatio", false, 0.001),
      minDeltaMs: reqNum(raw.regression.minDeltaMs, "regression.minDeltaMs", false, 0.001),
    },
    absoluteCeilingP95Ms: ceiling,
    absoluteCeilingBlocking: raw.absoluteCeilingBlocking,
    interactions,
  };
}

export async function evaluateControlUiInteractionBudgets(
  config: BudgetConfig,
  runPass: (
    pass: number,
  ) => Promise<{ candidate: InteractionSampleMap; base?: InteractionSampleMap | null }>,
) {
  const evalPass = (
    pass: number,
    candMap: InteractionSampleMap,
    baseMap?: InteractionSampleMap | null,
  ) => {
    const rows = INTERACTIONS.map((id) => {
      const cand = summarizeBenchmarkDistribution(candMap[id]);
      const ref = baseMap ? summarizeBenchmarkDistribution(baseMap[id]) : null;
      const deltaMs = ref ? cand.median - ref.median : null;
      const rel =
        ref && deltaMs !== null
          ? ref.median > 0
            ? deltaMs / ref.median
            : deltaMs > 0
              ? Infinity
              : 0
          : null;
      const maxP95Ms = config.interactions[id].maxP95Ms;
      const regressed =
        deltaMs !== null &&
        rel !== null &&
        rel > config.regression.relativeRatio &&
        deltaMs > config.regression.minDeltaMs;
      return {
        id,
        cand,
        ref,
        deltaMs,
        rel,
        maxP95Ms,
        regressed,
        ceilingExceeded: cand.p95 > maxP95Ms,
      };
    });
    return {
      pass,
      rows,
      regressed: rows.filter((r) => r.regressed).map((r) => r.id),
      ceilingExceeded: rows.filter((r) => r.ceilingExceeded).map((r) => r.id),
    };
  };

  const first = await runPass(1);
  const passes = [evalPass(1, first.candidate, first.base)];
  let remaining = new Set<InteractionId>(passes[0]!.regressed);
  const unconfirmedSet = new Set<InteractionId>();
  const transientRegressions: InteractionId[] = [];
  const ceilingSet = new Set<InteractionId>(passes[0]!.ceilingExceeded);

  for (let r = 1; r <= config.maxAutomaticReruns && remaining.size > 0; r += 1) {
    const next = await runPass(r + 1);
    const evaluated = evalPass(r + 1, next.candidate, next.base);
    passes.push(evaluated);
    for (const id of evaluated.ceilingExceeded) {
      ceilingSet.add(id);
    }
    if (!next.base) {
      for (const id of remaining) {
        unconfirmedSet.add(id);
      }
      remaining = new Set();
      break;
    }
    const nextReg = new Set(evaluated.regressed);
    const still = new Set<InteractionId>();
    for (const id of remaining) {
      if (nextReg.has(id)) {
        still.add(id);
      } else {
        transientRegressions.push(id);
      }
    }
    remaining = still;
  }

  const confirmedRegressions = [...remaining];
  const unconfirmedRegressions = [...unconfirmedSet];
  const ceilingViolations = [...ceilingSet];
  return {
    passed:
      confirmedRegressions.length === 0 &&
      (!config.absoluteCeilingBlocking || ceilingViolations.length === 0),
    passes,
    confirmedRegressions,
    unconfirmedRegressions,
    transientRegressions,
    ceilingViolations,
  };
}

const waitFrame = (page: Page) =>
  page.evaluate(
    () =>
      new Promise<void>((r) => {
        requestAnimationFrame(() => r());
      }),
  );

async function armTimer(
  page: Page,
  ev: "click" | "keydown",
  readyExpr: string,
  arg: string,
  key: string | null = null,
) {
  await page.evaluate(`(() => {
    const ev = ${JSON.stringify(ev)}, key = ${JSON.stringify(key)}, val = ${JSON.stringify(arg)};
    const ready = (arg) => Boolean(${readyExpr});
    window.openclawInteractionBudgetPromise = new Promise((resolve, reject) => {
      let startedAt = null, settled = false, pendingResolve = false, observer = null, rafId = null;
      const tid = setTimeout(() => { cleanup(); reject(new Error("Interaction timeout: " + val)); }, 10000);
      function cleanup() {
        settled = true; clearTimeout(tid); document.removeEventListener(ev, onTrigger, true);
        if (observer) { observer.disconnect(); observer = null; }
        if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
      }
      function check() {
        if (settled || pendingResolve || startedAt === null || !ready(val)) return;
        const start = startedAt;
        pendingResolve = true;
        if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (settled) return;
          if (!ready(val)) { pendingResolve = false; rafId = requestAnimationFrame(poll); return; }
          cleanup();
          resolve(Math.max(0, performance.now() - start));
        }));
      }
      function poll() { rafId = null; check(); if (!settled && !pendingResolve && startedAt !== null) rafId = requestAnimationFrame(poll); }
      function onTrigger(e) {
        if (settled || startedAt !== null) return;
        if (key !== null && String(e.key || "").toLowerCase() !== key) return;
        startedAt = typeof e.timeStamp === "number" && Number.isFinite(e.timeStamp) && e.timeStamp > 0 ? e.timeStamp : performance.now();
        document.removeEventListener(ev, onTrigger, true);
        observer = new MutationObserver(check);
        observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
        check();
        if (!settled) rafId = requestAnimationFrame(poll);
      }
      document.addEventListener(ev, onTrigger, true);
    });
  })()`);
}

async function readTimer(page: Page): Promise<number> {
  return await page.evaluate(async () => {
    const win = window as unknown as Record<string, unknown>;
    const promise = win.openclawInteractionBudgetPromise as Promise<number>;
    delete win.openclawInteractionBudgetPromise;
    return await promise;
  });
}

function createScenario(distDir: string, now: number): ControlUiMockGatewayScenario {
  const html = fs.readFileSync(path.join(distDir, "index.html"), "utf8");
  const match = html.match(
    /globalThis\.OPENCLAW_CONTROL_UI_BUILD_INFO=(\{.*?\});<\/script>/su,
  )?.[1];
  const buildId = match ? (JSON.parse(match) as { buildId?: string }).buildId : undefined;
  return {
    featureMethods: [...defaultControlUiFeatureMethods],
    operatorScopes: ["operator.read", "operator.write"],
    presenceUsers: [
      { self: true, id: "budget-user", name: PROFILE_NAME, email: "budget@example.com" },
    ],
    methodResponses: {
      "users.self": {
        profile: {
          id: "budget-user",
          displayName: PROFILE_NAME,
          avatarMime: null,
          mergedInto: null,
          createdAt: now - 60_000,
          updatedAt: now - 5_000,
          emails: ["budget@example.com"],
          githubIdentity: null,
          hasAvatar: false,
        },
      },
    },
    ...(buildId ? { serverBuildId: buildId } : {}),
    sessions: [
      {
        key: SESSION_A,
        displayName: "Budget Session A",
        label: "Budget Session A",
        updatedAt: now - 5_000,
      },
      {
        key: SESSION_B,
        displayName: "Budget Session B",
        label: "Budget Session B",
        updatedAt: now - 10_000,
      },
    ],
    sessionTranscripts: {
      [SESSION_A]: {
        messages: [
          {
            role: "assistant",
            timestamp: now - 5_000,
            content: [{ type: "text", text: MARKER_A }],
          },
        ],
      },
      [SESSION_B]: {
        messages: [
          {
            role: "assistant",
            timestamp: now - 10_000,
            content: [{ type: "text", text: MARKER_B }],
          },
        ],
      },
    },
  };
}

const HAS_VISIBLE_THREAD_TEXT_FN =
  "((thread, needle) => { if (!thread || !needle) return false; let vt = 0, vl = 0, vb = window.innerHeight, vr = window.innerWidth; const clip = (el) => { const r = el.getBoundingClientRect(); vt = Math.max(vt, r.top); vl = Math.max(vl, r.left); vb = Math.min(vb, r.bottom); vr = Math.min(vr, r.right); }; const isHidden = (el) => { const cs = getComputedStyle(el); return cs.display === 'none' || cs.visibility === 'hidden' || Number.parseFloat(cs.opacity) <= 0; }; for (let cur = thread; cur; cur = cur.parentElement) { if (isHidden(cur)) return false; if (cur === thread) { clip(cur); continue; } if (cur !== document.body && cur !== document.documentElement) { const cs = getComputedStyle(cur); if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') clip(cur); } } if (vb <= vt || vr <= vl) return false; const walker = document.createTreeWalker(thread, NodeFilter.SHOW_TEXT); for (let node = walker.nextNode(); node; node = walker.nextNode()) { if (!(node.nodeValue || '').includes(needle)) continue; let visible = true; let ct = vt, cl = vl, cb = vb, cr = vr; for (let cur = node.parentElement; cur && cur !== thread; cur = cur.parentElement) { if (isHidden(cur)) { visible = false; break; } const cs = getComputedStyle(cur); if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') { const r = cur.getBoundingClientRect(); ct = Math.max(ct, r.top); cl = Math.max(cl, r.left); cb = Math.min(cb, r.bottom); cr = Math.min(cr, r.right); } } if (!visible || cb <= ct || cr <= cl) continue; const range = document.createRange(); range.selectNodeContents(node); const rect = range.getBoundingClientRect(); if (rect.width > 0 && rect.height > 0 && rect.bottom > ct && rect.top < cb && rect.right > cl && rect.left < cr) return true; } return false; })";
const SWITCH_READY = `(() => { const [k, m] = arg.split('|'); const p = document.querySelector('openclaw-chat-pane.chat-pane-cache__pane--active:not([inert])'); if (!p || p.sessionKey !== k || p.transcriptReady !== true || p.transcriptLoading === true || p.querySelector('.chat-main__conversation > .chat-history-error:first-child')) return false; const h = p.querySelector('.chat-thread'), c = p.querySelector('textarea[aria-label="Chat composer"]'); return Boolean(${HAS_VISIBLE_THREAD_TEXT_FN}(h, m) && c && !c.disabled && c.getBoundingClientRect().height > 0); })()`;
const SEND_READY = `(() => { const [k, t] = arg.split('|'); const gw = window.openclawControlUiE2eGateway; if (!gw || gw.findRequests('chat.send', { sessionKey: k, message: t }).length === 0) return false; const p = document.querySelector('openclaw-chat-pane.chat-pane-cache__pane--active:not([inert])'); const h = p?.querySelector('.chat-thread'), c = p?.querySelector('textarea[aria-label="Chat composer"]'); return Boolean(p?.sessionKey === k && ${HAS_VISIBLE_THREAD_TEXT_FN}(h, t) && c && c.value === ''); })()`;
const IS_ELEMENT_VISIBLE_FN =
  "((el) => { if (!el) return false; for (let cur = el; cur; cur = cur.parentElement) { const cs = getComputedStyle(cur); if (cs.display === 'none' || cs.visibility === 'hidden' || Number.parseFloat(cs.opacity) <= 0) return false; } const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth; })";
const PALETTE_READY = `(() => { const h = document.querySelector('openclaw-command-palette'); const f = h?.shadowRoot?.querySelector('.cmd-palette__input') || h?.querySelector('.cmd-palette__input'); const active = h?.shadowRoot?.activeElement || document.activeElement; return Boolean(f && active === f && ${IS_ELEMENT_VISIBLE_FN}(f)); })()`;
const SETTINGS_READY = `(() => { const [routePath, expectedName] = arg.split('|'); if (window.location.pathname !== routePath) return false; const s = document.querySelector('.settings-sidebar input[type="search"], .settings-sidebar input[aria-label="Search settings"]'); const p = document.querySelector('openclaw-profile-page'); const idSec = p?.querySelector('#settings-profile-identity'); const nameInput = idSec?.querySelector('input[aria-label="Display name"]'); return Boolean(s && ${IS_ELEMENT_VISIBLE_FN}(s) && idSec && !idSec.querySelector('[aria-busy="true"], [role="alert"], .settings-empty') && nameInput && !nameInput.disabled && nameInput.value === expectedName && ${IS_ELEMENT_VISIBLE_FN}(nameInput)); })()`;

async function measureArm(
  browser: Browser,
  baseUrl: string,
  scenario: ControlUiMockGatewayScenario,
  config: BudgetConfig,
  samples: InteractionSampleMap,
  signal?: AbortSignal,
) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  context.setDefaultTimeout(15_000);
  let closing: Promise<void> | null = null;
  const closeContext = () => {
    closing ??= context.close().catch(() => undefined);
    return closing;
  };
  const onAbort = () => {
    void closeContext();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const page = await context.newPage();
  const gateway = await installMockGateway(page, scenario);
  try {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Measurement aborted");
    }
    const res = await page.goto(controlUiSessionUrl(baseUrl, SESSION_A));
    if (!res || res.status() !== 200) {
      throw new Error(`Expected 200 for ${baseUrl}`);
    }
    await page.waitForFunction(
      `((arg) => ${SWITCH_READY})(${JSON.stringify(`${SESSION_A}|${MARKER_A}`)})`,
      undefined,
      { timeout: 15_000 },
    );
    const linkA = page.getByRole("link", { name: "Budget Session A" }).first();
    const linkB = page.getByRole("link", { name: "Budget Session B" }).first();
    await Promise.all([linkA.waitFor({ state: "visible" }), linkB.waitFor({ state: "visible" })]);
    await waitFrame(page);

    let onB = false;
    for (let iter = 0; iter < config.warmupRuns + config.repetitionsPerRun; iter += 1) {
      const record = iter >= config.warmupRuns;
      const targetKey = onB ? SESSION_A : SESSION_B;
      await armTimer(page, "click", SWITCH_READY, `${targetKey}|${onB ? MARKER_A : MARKER_B}`);
      await (onB ? linkA : linkB).click();
      const switchMs = await readTimer(page);
      onB = !onB;
      if (record) {
        samples["CORE-SESSION-SWITCH"].push(switchMs);
      }

      const composer = page
        .locator(
          'openclaw-chat-pane.chat-pane-cache__pane--active:not([inert]) textarea[aria-label="Chat composer"]:visible',
        )
        .first();
      await composer.waitFor({ state: "visible", timeout: 10_000 });
      const msg = `budget-msg-${iter}-${Math.random().toString(36).slice(2, 8)}`;
      await composer.fill(msg);
      await armTimer(page, "keydown", SEND_READY, `${targetKey}|${msg}`, "enter");
      await composer.press("Enter");
      const sendMs = await readTimer(page);
      const req = await gateway.waitForRequest("chat.send", {
        match: { sessionKey: targetKey, message: msg },
      });
      const runId =
        isRecord(req.params) && typeof req.params.idempotencyKey === "string"
          ? req.params.idempotencyKey
          : "";
      if (!runId) {
        throw new Error(`chat.send missing idempotencyKey for ${targetKey}`);
      }
      if (record) {
        samples["CORE-SEND"].push(sendMs);
      }
      await gateway.emitChatFinal({ runId, sessionKey: targetKey, text: "done" });
      await waitFrame(page);

      await armTimer(page, "keydown", PALETTE_READY, "palette", "k");
      await page.keyboard.press("ControlOrMeta+k");
      const paletteMs = await readTimer(page);
      if (record) {
        samples["CORE-PALETTE-OPEN"].push(paletteMs);
      }
      await page.keyboard.press("Escape");
      await waitFrame(page);

      await page.locator("button.sidebar-identity-card").first().click();
      const settingsItem = page.getByRole("menuitem", { name: "Settings" }).first();
      await settingsItem.waitFor({ state: "visible", timeout: 10_000 });
      await armTimer(page, "click", SETTINGS_READY, `/settings/profile|${PROFILE_NAME}`);
      await settingsItem.click();
      const settingsMs = await readTimer(page);
      if (record) {
        samples["CORE-SETTINGS-OPEN"].push(settingsMs);
      }

      await page.goBack();
      await page
        .locator('textarea[aria-label="Chat composer"]:visible')
        .first()
        .waitFor({ state: "visible", timeout: 10_000 });
      await waitFrame(page);
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await closeContext();
  }
}

async function runArmWithDeadline(
  timeoutMs: number,
  label: string,
  run: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  const timeoutError = new Error(`${label} timed out after ${timeoutMs}ms`);
  const work = run(controller.signal);
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
  });
  try {
    await Promise.race([work, deadline]);
  } catch (err) {
    if (timedOut) {
      let joinTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          work.catch(() => undefined),
          new Promise<void>((resolve) => {
            joinTimer = setTimeout(resolve, 5_000);
          }),
        ]);
      } finally {
        if (joinTimer !== null) {
          clearTimeout(joinTimer);
        }
      }
    }
    throw err;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

export function createEmptyInteractionSamples(): InteractionSampleMap {
  return {
    "CORE-SESSION-SWITCH": [],
    "CORE-SEND": [],
    "CORE-PALETTE-OPEN": [],
    "CORE-SETTINGS-OPEN": [],
  };
}

export async function collectInteractionPassSamples(
  pairs: number,
  measureCandidate: (samples: InteractionSampleMap, signal: AbortSignal) => Promise<void>,
  measureBase?: (samples: InteractionSampleMap, signal: AbortSignal) => Promise<void>,
  armTimeoutMs = DEFAULT_ARM_TIMEOUT_MS,
): Promise<{
  candidate: InteractionSampleMap;
  base: InteractionSampleMap | null;
  baseFailureReason: string | null;
}> {
  const candidate = createEmptyInteractionSamples();
  let base: InteractionSampleMap | null = measureBase ? createEmptyInteractionSamples() : null;
  let baseFailureReason: string | null = null;
  for (let p = 0; p < pairs; p += 1) {
    if (measureBase && base) {
      const currentBase = base;
      try {
        await runArmWithDeadline(armTimeoutMs, "Baseline arm", (signal) =>
          measureBase(currentBase, signal),
        );
      } catch (err: unknown) {
        base = null;
        baseFailureReason = err instanceof Error ? err.message : String(err);
      }
    }
    await runArmWithDeadline(armTimeoutMs, "Candidate arm", (signal) =>
      measureCandidate(candidate, signal),
    );
  }
  return { candidate, base, baseFailureReason };
}

async function main() {
  const { values } = parseArgs({
    options: {
      dist: { type: "string", default: path.join(REPO_ROOT, "dist/control-ui") },
      "base-dist": { type: "string" },
      "base-unavailable": { type: "string" },
      config: {
        type: "string",
        default: path.join(REPO_ROOT, "config/control-ui-interaction-budgets.json"),
      },
      pairs: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  const parsed = parseControlUiInteractionBudgetConfig(
    JSON.parse(fs.readFileSync(path.resolve(values.config), "utf8")),
  );
  const config =
    values.pairs !== undefined
      ? parseControlUiInteractionBudgetConfig({
          ...parsed,
          pairs: /^\d+$/u.test(values.pairs) ? Number(values.pairs) : Number.NaN,
        })
      : parsed;
  const candDist = path.resolve(values.dist);
  if (!fs.existsSync(path.join(candDist, "index.html"))) {
    throw new Error(`Missing index.html at ${candDist}`);
  }
  const baseDist = values["base-dist"] !== undefined ? path.resolve(values["base-dist"]) : null;
  const executablePath = resolvePlaywrightChromiumExecutablePath(chromium.executablePath());
  if (!executablePath) {
    throw new Error("Playwright Chromium is unavailable.");
  }

  const now = Date.now();
  const candScenario = createScenario(candDist, now);
  let baseScenario: ControlUiMockGatewayScenario | null = null;
  let baseFailureReason: string | null =
    !baseDist && values["base-unavailable"] ? values["base-unavailable"] : null;
  let candServer: Awaited<ReturnType<typeof startBuiltControlUiE2eServer>> | null = null;
  let baseServer: Awaited<ReturnType<typeof startBuiltControlUiE2eServer>> | null = null;
  let browser: Browser | null = null;
  try {
    candServer = await startBuiltControlUiE2eServer(
      candDist,
      createControlUiMockBootstrapConfig(candScenario),
    );
    if (baseDist) {
      try {
        if (!fs.existsSync(path.join(baseDist, "index.html"))) {
          throw new Error(`Missing index.html at ${baseDist}`);
        }
        baseScenario = createScenario(baseDist, now);
        baseServer = await startBuiltControlUiE2eServer(
          baseDist,
          createControlUiMockBootstrapConfig(baseScenario),
        );
      } catch (err: unknown) {
        baseScenario = null;
        baseServer = null;
        baseFailureReason = err instanceof Error ? err.message : String(err);
      }
    }
    browser = await chromium.launch({ executablePath, headless: true });
    const activeBrowser = browser;
    const activeCandServer = candServer;
    const activeBaseServer = baseServer;
    const activeBaseScenario = baseScenario;
    const result = await evaluateControlUiInteractionBudgets(config, async () => {
      const passResult = await collectInteractionPassSamples(
        config.pairs,
        (samples, signal) =>
          measureArm(
            activeBrowser,
            activeCandServer.baseUrl,
            candScenario,
            config,
            samples,
            signal,
          ),
        activeBaseServer && activeBaseScenario && baseFailureReason === null
          ? (samples, signal) =>
              measureArm(
                activeBrowser,
                activeBaseServer.baseUrl,
                activeBaseScenario,
                config,
                samples,
                signal,
              )
          : undefined,
      );
      if (passResult.baseFailureReason && baseFailureReason === null) {
        baseFailureReason = passResult.baseFailureReason;
      }
      return { candidate: passResult.candidate, base: passResult.base };
    });
    const confirmedSet = new Set(result.confirmedRegressions);
    const unconfirmedSet = new Set(result.unconfirmedRegressions);
    const ceilingSet = new Set(result.ceilingViolations);
    const summaryLines: string[] = [
      `### Control UI interaction budgets (${result.passed ? "PASS" : "FAIL"})`,
      "",
      "| Pass | Interaction | Base p50 | Cand p50 | Delta | Base p95 | Cand p95 | Ceiling | Pass status | Final |",
      "|---:|---|---:|---:|---:|---:|---:|---:|---|---|",
    ];
    for (const p of result.passes) {
      console.log(`Pass ${p.pass}:`);
      for (const r of p.rows) {
        const d =
          r.deltaMs === null
            ? "-"
            : `${r.deltaMs >= 0 ? "+" : ""}${r.deltaMs.toFixed(1)}ms (${((r.rel ?? 0) * 100).toFixed(1)}%)`;
        const ceilingLabel = config.absoluteCeilingBlocking ? "CEILING" : "CEILING(advisory)";
        const passSt =
          [
            r.regressed
              ? "REGRESSED"
              : r.ref === null && baseFailureReason
                ? "BASE_UNAVAILABLE"
                : "",
            r.ceilingExceeded ? ceilingLabel : "",
          ]
            .filter(Boolean)
            .join("+") || "OK";
        const finalSt =
          [
            confirmedSet.has(r.id) ? "REGRESSED" : unconfirmedSet.has(r.id) ? "UNCONFIRMED" : "",
            ceilingSet.has(r.id) ? ceilingLabel : "",
          ]
            .filter(Boolean)
            .join("+") || "OK";
        const baseP50 = r.ref ? `${r.ref.median.toFixed(1)}ms` : "-";
        const baseP95 = r.ref ? `${r.ref.p95.toFixed(1)}ms` : "-";
        console.log(
          `  ${r.id.padEnd(21)} base=${baseP50} cand=${r.cand.median.toFixed(1)}ms delta=${d} base_p95=${baseP95} p95=${r.cand.p95.toFixed(1)}ms/${r.maxP95Ms}ms ${passSt}`,
        );
        summaryLines.push(
          `| ${p.pass} | \`${r.id}\` | ${baseP50} | ${r.cand.median.toFixed(1)}ms | ${d} | ${baseP95} | ${r.cand.p95.toFixed(1)}ms | ${r.maxP95Ms}ms | ${passSt} | ${finalSt} |`,
        );
      }
    }
    if (baseFailureReason) {
      const msg = `WARN [baseline unavailable]: ${baseFailureReason}; continuing candidate-only validation.`;
      console.warn(msg);
      summaryLines.push("", `> ${msg}`);
    }
    if (result.unconfirmedRegressions.length) {
      const msg = `WARN [rule-a unconfirmed, baseline unavailable]: ${result.unconfirmedRegressions.join(", ")}`;
      console.warn(msg);
      summaryLines.push("", `> ${msg}`);
    }
    if (result.ceilingViolations.length && !config.absoluteCeilingBlocking) {
      const msg = `ADVISORY [rule-b p95 ceiling]: ${result.ceilingViolations.join(", ")}`;
      console.warn(msg);
      summaryLines.push("", `> ${msg}`);
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summaryLines.join("\n")}\n`, "utf8");
    }
    if (!result.passed) {
      if (result.confirmedRegressions.length) {
        console.error(`FAIL [rule-a ABAB]: ${result.confirmedRegressions.join(", ")}`);
      }
      if (config.absoluteCeilingBlocking && result.ceilingViolations.length) {
        console.error(`FAIL [rule-b p95 ceiling]: ${result.ceilingViolations.join(", ")}`);
      }
      process.exitCode = 1;
    } else {
      console.log("PASS: Control UI interaction budgets satisfied.");
    }
  } finally {
    await Promise.allSettled([browser?.close(), candServer?.close(), baseServer?.close()]);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
