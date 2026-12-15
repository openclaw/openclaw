import assert from "node:assert/strict";
import { appendFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, type Page } from "playwright";
import type { GatewayClient } from "../../src/gateway/client.ts";
import type { SessionsListResult } from "../../src/gateway/session-utils.types.ts";
import { controlUiSessionUrl } from "../../ui/src/test-helpers/control-ui-e2e-session-urls.ts";
import { resolvePlaywrightChromiumExecutablePath } from "../../ui/src/test-helpers/playwright-chromium.ts";
import { startWarmReloadSurfaceCapture } from "../perf/warm-reload-browser.ts";
import { prepareColdLoadTraceEvent } from "./control-ui-cold-load-trace.ts";
import { startEngineMeasurement } from "./control-ui-engine-metrics.ts";

type Receipt = { tick: number; at: number };
const gapLimit = 2000;
type Options = {
  count: number;
  hold?: boolean;
  expanded?: boolean;
  bottom?: boolean;
  unselected?: boolean;
  profile?: boolean;
};
const paneSelector = ".chat-pane-cache__pane--active";
const editor = paneSelector + " .agent-chat__composer-combobox textarea";
const keys = Array.from({ length: 25 }, (_, i) => "agent:main:move-" + i);
const foreground = keys[0]!;
export async function runGroupMove(
  client: GatewayClient,
  port: number,
  output: string,
  { mode, pairs, profile }: { mode: string; pairs: number; profile?: boolean },
  streams: { running: number; grow: boolean; moved: Receipt[] },
) {
  const plan: Options[] = Array.from({ length: mode === "20" ? 0 : pairs }, () => ({ count: 0 }));
  const rounds = mode === "0" ? 0 : pairs;
  for (let i = 0; i < rounds; i++) {
    plan.push({ count: 20 });
    if (mode === "matrix") {
      plan.push(
        { count: 20, expanded: true },
        { count: 20, unselected: true },
        { count: 20 },
        { count: 20, hold: true },
        { count: 20, bottom: true },
      );
    }
  }
  if (profile) {
    plan.push({ count: mode === "0" ? 0 : 20, profile, expanded: true, hold: true });
  }
  for (const name of ["Planning", "Ready", "Other"]) {
    await client.request("sessions.groups.create", { name });
  }
  for (const [i, key] of keys.entries()) {
    await client.request("sessions.create", {
      key,
      label: "Move " + i,
      category: i < 2 ? "Planning" : i < 5 ? "Ready" : "Other",
    });
  }

  const browser = await chromium.launch({
    executablePath: resolvePlaywrightChromiumExecutablePath(chromium.executablePath()),
  });
  try {
    const report = path.join(output, "moves.jsonl");
    let failed = 0;
    let captureFailed = false;
    let started = 0;
    for (const [pair, options] of plan.entries()) {
      const { count } = options;
      const page = await browser.newPage({ viewport: { width: 1440, height: 1200 } });
      try {
        await page.addInitScript("window.__name=fn=>fn");
        await page.addInitScript(installTraffic, { ...options, selected: foreground });
        if (options.bottom) {
          await page.exposeFunction("growReading", () => {
            streams.grow = true;
          });
        }
        await page.goto(controlUiSessionUrl("http://127.0.0.1:" + port, foreground));
        await page.waitForFunction(
          (key) => window.openclawControlUi?.snapshot().sessionKey === key,
          foreground,
        );
        await page.locator(editor).waitFor();
        const asset = await page.evaluate(() =>
          performance
            .getEntriesByType("resource")
            .map((entry) => new URL(entry.name).pathname)
            .find((name) => /\/assets\/index-[\w-]+\.js$/.test(name)),
        );
        if (started < count + 1) {
          await Promise.all(
            [foreground, keys[1]!, ...keys.slice(5)].slice(started, count + 1).map((sessionKey) =>
              client.request("chat.send", {
                sessionKey,
                message: "Reading sample " + keys.indexOf(sessionKey),
                idempotencyKey: sessionKey,
              }),
            ),
          );
          started = count + 1;
          const deadline = Date.now() + 90000;
          while (streams.running < count + 1 && Date.now() < deadline) {
            await delay(100);
          }
        }
        const moved = options.unselected ? keys[1]! : foreground;
        const subscription = { key: moved, subscriptionId: "moved" };
        if (options.unselected) {
          await client.request("sessions.messages.subscribe", subscription);
        }
        for (const warm of [false, true]) {
          assert.equal(streams.running, count + 1, "Synthetic workload unavailable or drained");
          const cdp = options.profile ? await page.context().newCDPSession(page) : undefined;
          const capture = cdp
            ? await startWarmReloadSurfaceCapture(cdp, path.join(output, warm ? "return" : "first"))
            : undefined;
          const running = streams.running;
          const result = await gesture(page, options, warm, moved, streams.moved);
          if (streams.running !== running) {
            result.failures.push("drained");
          }
          const sample = {
            pair,
            warm,
            options,
            asset,
            running,
            load: os.loadavg(),
            ...result,
          };
          let savedCategory: string | null | undefined;
          let stage = "capture";
          try {
            if (capture) {
              const origin = await page.evaluate(() => performance.timeOrigin);
              await capture(origin + (result.drop || result.down)).catch((error: unknown) => {
                if (
                  !(error instanceof Error) ||
                  !error.message.startsWith("Invalid or backward compositor timestamp")
                ) {
                  throw error;
                }
                result.failures.push("capture-timestamp");
                captureFailed = true;
              });
              await cdp?.detach();
            }
            if (!warm) {
              stage = "persistence";
              const list = await client.request<SessionsListResult>("sessions.list", {});
              savedCategory = list.sessions.find((row) => row.key === moved)?.category ?? null;
              if (savedCategory !== "Ready") {
                result.failures.push(stage);
              }
            } else {
              stage = "reload";
              if (options.unselected) {
                await client.request("sessions.messages.unsubscribe", subscription);
              }
              await page.reload();
              await page
                .locator(
                  '[data-session-section="category:Planning"] [data-session-key="' + moved + '"]',
                )
                .waitFor();
            }
          } catch (error) {
            result.failures.push(stage);
            throw error;
          } finally {
            await appendFile(report, JSON.stringify({ ...sample, savedCategory }) + "\n");
          }
          if (result.failures.length) {
            failed++;
          }
        }
      } catch (error) {
        await appendFile(
          report,
          JSON.stringify({
            pair,
            options,
            running: streams.running,
            failed: true,
            stage: error instanceof Error ? error.name : "unknown",
          }) + "\n",
        );
        throw error;
      } finally {
        await page.close();
      }
    }
    if (failed) {
      process.exitCode = captureFailed ? 2 : 1;
      process.stderr.write(`${failed} failed gestures; see moves.jsonl\n`);
    }
  } finally {
    await browser.close();
  }
}
type Traffic = {
  leases: Map<string, string>;
  deltas: Receipt[];
  background: number;
  history: number;
  writes: number;
  onHold?: () => void;
  onAck?: (time: number) => void;
  patch?: {
    id: string;
    key: string;
    category: string;
    sent: number;
    received?: number;
    ack?: number;
    ok?: boolean;
  };
};
declare global {
  interface Window {
    moveTraffic: Traffic;
    growReading?: () => Promise<void>;
  }
}
function installTraffic({ selected, hold, expanded }: Options & { selected: string }) {
  localStorage.setItem("openclaw:sidebar:sessions:sort-mode", "created");
  localStorage.setItem("openclaw:sidebar:sessions:grouping", "category");
  localStorage.setItem(
    "openclaw:sidebar:sessions:collapsed-sections",
    JSON.stringify(expanded ? [] : ["category:Other"]),
  );
  const stats: Traffic = { leases: new Map(), deltas: [], background: 0, history: 0, writes: 0 };
  window.moveTraffic = stats;
  window.WebSocket = class extends WebSocket {
    constructor(...args: ConstructorParameters<typeof WebSocket>) {
      super(...args);
      const subscriptions = new Map<
        string,
        { method: string; params: { subscriptionId: string; key: string } }
      >();
      this.addEventListener("message", (event) => {
        const { id, event: name, payload, ok } = JSON.parse(event.data);
        if (name === "session.narration" || (name === "chat" && payload.state === "delta")) {
          if (payload.sessionKey === selected) {
            if (name === "chat" && typeof payload.deltaText === "string") {
              const token = payload.deltaText.match(/S0Tick\d+/g)?.at(-1);
              const tick = Number(token?.slice(6));
              if (tick > (stats.deltas.at(-1)?.tick ?? 0)) {
                stats.deltas.push({ tick, at: performance.now() });
              }
            }
          } else if (payload.sessionKey?.startsWith("agent:main:move-")) {
            stats.background++;
          }
        }
        const sub = subscriptions.get(id);
        if (sub && ok) {
          if (sub.method === "sessions.messages.subscribe") {
            stats.leases.set(sub.params.subscriptionId, sub.params.key);
          } else {
            stats.leases.delete(sub.params.subscriptionId);
          }
          subscriptions.delete(id);
        }
        const patch = stats.patch;
        if (patch && patch.id === id) {
          if (!patch.received) {
            patch.received = performance.now();
            if (hold) {
              stats.onHold?.();
              event.stopImmediatePropagation();
              setTimeout(
                () => this.dispatchEvent(new MessageEvent("message", { data: event.data })),
                750,
              );
              return;
            }
          }
          patch.ack = performance.now();
          patch.ok = ok;
          stats.onAck?.(patch.ack);
        }
      });
      this.addEventListener("close", () => stats.leases.clear());
      const send = this.send.bind(this);
      this.send = (data) => {
        if (typeof data === "string") {
          const req = JSON.parse(data);
          if (
            ["sessions.messages.subscribe", "sessions.messages.unsubscribe"].includes(req.method)
          ) {
            subscriptions.set(req.id, req);
          }
          if (req.method === "chat.history") {
            stats.history++;
          }
          if (req.method === "sessions.patch") {
            stats.writes++;
            stats.patch = {
              id: req.id,
              key: req.params.key,
              category: req.params.category,
              sent: performance.now(),
            };
          }
        }
        send(data);
      };
    }
  };
}
function observe({
  key,
  selected,
  fixture,
  from,
  to,
  composer,
  bottom,
  expanded = false,
  hold,
  draft,
  stallMs,
}: Options & {
  key: string;
  selected: string;
  fixture: string[];
  from: string;
  to: string;
  composer: string;
  draft: string;
  stallMs: number;
}) {
  const traffic = window.moveTraffic;
  const before = { ...traffic };
  const failures = new Set<string>();
  const url = location.href;
  const textarea = () => document.querySelector<HTMLTextAreaElement>(composer);
  const thread = () =>
    document.querySelector<HTMLElement>(".chat-pane-cache__pane--active .chat-thread");
  let field = textarea(),
    pane = thread();
  const rendered = (el: Element) =>
    el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  const intersects = (el: Element, rect: DOMRect) => {
    let left = Math.max(0, rect.left),
      right = Math.min(innerWidth, rect.right),
      top = Math.max(0, rect.top),
      base = Math.min(innerHeight, rect.bottom);
    for (let p: Element | null = el; p; p = p.parentElement) {
      const css = getComputedStyle(p);
      const r = p.getBoundingClientRect();
      if (css.overflowX !== "visible") {
        left = Math.max(left, r.left);
        right = Math.min(right, r.right);
      }
      if (css.overflowY !== "visible") {
        top = Math.max(top, r.top);
        base = Math.min(base, r.bottom);
      }
    }
    return right > left && base > top;
  };
  const visible = (el: Element) => rendered(el) && intersects(el, el.getBoundingClientRect());
  const renderedTail = (root: Element, token: string) => {
    const node = document
      .createTreeWalker(root, NodeFilter.SHOW_TEXT, {
        acceptNode: (n) =>
          n.textContent?.includes(token) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
      })
      .lastChild();
    const el = node?.parentElement;
    if (!node || !el || !rendered(el)) {
      return false;
    }
    const start = node.textContent!.lastIndexOf(token);
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + token.length);
    const rect = range.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && (!bottom || intersects(el, rect));
  };
  const paragraphs = Array.from(pane!.querySelectorAll("p")).filter(
    (el) => el.textContent?.startsWith("Paragraph ") && visible(el),
  );
  const anchor = paragraphs[Math.floor(paragraphs.length / 2)]?.textContent;
  const section = (group: string) => '[data-session-section="category:' + group + '"]';
  const rows = (group: string) =>
    Array.from(document.querySelectorAll<HTMLElement>(section(group) + " [data-session-key]"));
  const toggle = document.querySelector(section("Other") + " .sidebar-session-group-toggle");
  const other = rows("Other");
  if (
    !toggle ||
    !visible(toggle) ||
    toggle.getAttribute("aria-expanded") !== String(expanded) ||
    (expanded ? !other.some(visible) : other.length !== 0)
  ) {
    throw new Error("Other sidebar workload mismatch before " + from + " drag");
  }
  const order = (items: HTMLElement[]) => items.map((el) => el.dataset.sessionKey!);
  const planning = fixture.slice(0, 2).toReversed();
  const ready = fixture.slice(2).toReversed();
  const remaining = planning.filter((id) => id !== key);
  const moved = [...ready, key];
  const outbound = to === "Ready";
  const sourceBefore = order(rows(from));
  const initialRows = rows(to);
  const destinationBefore = order(initialRows);
  const expectedSource = (outbound ? remaining : ready).join(",");
  const expectedDestination = (outbound ? moved : planning).join(",");
  const correctOrder = (sourceIds: string[], destinationIds: string[]) =>
    sourceIds.join(",") === expectedSource && destinationIds.join(",") === expectedDestination;
  const leases = () => Array.from(traffic.leases.values());
  const startLeases = leases();
  if (
    sourceBefore.join(",") !== (outbound ? planning : moved).join(",") ||
    destinationBefore.join(",") !== (outbound ? ready : remaining).join(",") ||
    !initialRows.every(visible)
  ) {
    failures.add("destination");
  }
  const mounted = document.querySelectorAll(".sidebar-recent-session[data-session-key]").length;
  let source = false,
    target = false,
    down = 0,
    drop = 0,
    first = 0,
    settled = 0,
    receipts = 0,
    background = 0,
    missing = 0,
    duplicates = 0,
    paneChanges = 0,
    editorChanges = 0;
  const start = performance.now();
  let previousFrame = start,
    longestGap = 0;
  const placements: Array<{ time: number; source: number; destination: number; visible: boolean }> =
    [];
  let lastOrder = "";

  let lastBottom = 0;
  let maxBottom = 0;
  let minBottom = Infinity;
  const tokens = (text: string) => text.match(/(?:S\d+)?Tick\d+/g) ?? [];
  const countTicks = () => tokens(thread()?.textContent ?? "").length;
  let lastText: string | undefined;
  let tick = 0;
  const { deltas } = traffic;
  let progressTick = 0,
    renderedTick = 0,
    progress = 0;
  let downTick = 0,
    dragTick = 0,
    dropTick = 0;
  let lastAdvance = 0,
    downIndex = 0,
    lastIndex = 0;
  let longestStall = { start: 0, ms: 0, deltas: 0, firstAt: 0, previousFrame };
  const closeInterval = (now: number) => {
    const ms = now - lastAdvance;
    const firstAt = deltas[lastIndex]?.at ?? 0;
    const count = deltas.length - lastIndex;
    if (lastAdvance && ms > longestStall.ms) {
      longestStall = { start: lastAdvance, ms, deltas: count, firstAt, previousFrame };
    }
    if (lastAdvance && ms >= stallMs) {
      failures.add("render-gap");
      if (
        firstAt &&
        (now - firstAt >= stallMs ||
          (firstAt < lastAdvance + stallMs && (count > 1 || firstAt <= previousFrame)))
      ) {
        failures.add("buffering");
      }
    }
    lastAdvance = now;
    lastIndex = deltas.length;
  };
  let holdTick = 0;
  let heldTick = 0;
  let holdStart = 0;
  let heldDeltas = 0;
  let ackTick = 0,
    ackIndex = 0;
  let ackHeight = 0;
  let growth = 0;
  let growthFrames = 0;
  let offBottom = 0;
  let followError = 0;
  let deadline = 0;
  const advanced = (baseline: number, index: number) =>
    renderedTick > baseline && renderedTick >= (deltas[index]?.tick ?? Infinity);
  traffic.onHold = () => {
    holdTick = countTicks();
    holdStart = deltas.length;
  };
  traffic.onAck = (time) => {
    deadline = time + stallMs;
    ackTick = countTicks();
    ackIndex = deltas.length;
    if (hold) {
      heldDeltas = deltas.length - holdStart;
      heldTick = renderedTick;
      if (!holdTick || !advanced(holdTick, holdStart) || ackTick < heldTick) {
        failures.add("hold");
      }
    }
    if (bottom) {
      ackHeight = thread()?.scrollHeight ?? 0;
      void window.growReading?.();
    }
  };
  const hit = (e: MouseEvent, attr: string) =>
    document
      .elementFromPoint(e.clientX, e.clientY)
      ?.closest("[" + attr + "]")
      ?.getAttribute(attr);
  const pressed = (e: MouseEvent) => {
    down = performance.now();
    downTick = countTicks();
    lastAdvance = down;
    lastIndex = downIndex = deltas.length;
    source =
      hit(e, "data-session-key") === key &&
      e.target instanceof Element &&
      Boolean(e.target.closest(".sidebar-recent-session__link")) &&
      rows(from).some((el) => e.target instanceof Node && el.contains(e.target));
    before.background = traffic.background;
  };
  const dropped = (e: DragEvent) => {
    drop = performance.mark("group-move-drop").startTime;
    dropTick = countTicks();
    dragTick = renderedTick;
    if (!downTick || !advanced(downTick, downIndex) || dropTick < dragTick) {
      failures.add("drag-stream");
    }
    target =
      hit(e, "data-session-section") === "category:" + to &&
      e.target instanceof Element &&
      Boolean(e.target.closest(".sidebar-recent-sessions__head"));
    receipts = deltas.length - downIndex;
    background = traffic.background - before.background;
  };
  addEventListener("mousedown", pressed, true);
  addEventListener("drop", dropped, true);
  let raf = 0;
  const sample = () => {
    const now = performance.now();
    longestGap = Math.max(longestGap, now - previousFrame);
    if (location.href !== url || window.openclawControlUi?.snapshot().sessionKey !== selected) {
      failures.add("selection");
    }
    if (field !== textarea()) {
      field = textarea();
      editorChanges++;
    }
    if (pane !== thread()) {
      pane = thread();
      paneChanges++;
    }
    if (field?.value !== draft) {
      failures.add("draft");
    }
    if (
      !bottom &&
      (!anchor ||
        !Array.from(pane?.querySelectorAll("p") ?? []).some(
          (el) => el.textContent === anchor && visible(el),
        ))
    ) {
      failures.add("paragraph");
    }
    if (pane) {
      lastBottom = pane.scrollHeight - pane.clientHeight - pane.scrollTop;
      maxBottom = Math.max(maxBottom, lastBottom);
      minBottom = Math.min(minBottom, lastBottom);
      if (bottom) {
        if (ackHeight) {
          growth = pane.scrollHeight - ackHeight;
          growthFrames = growth >= 72 ? growthFrames + 1 : 0;
        }
        offBottom = lastBottom > 24 ? offBottom + 1 : 0;
        if (offBottom >= 2) {
          followError = Math.max(followError, lastBottom);
        }
      } else if (lastBottom <= 8) {
        failures.add("follow");
      }
    }
    const text = pane?.textContent ?? "";
    if (text !== lastText) {
      lastText = text;
      const ticks = tokens(text);
      if (!ticks.length || ticks.length < tick || ticks.some((v, i) => v !== "S0Tick" + (i + 1))) {
        failures.add("stream");
        tick = 0;
      } else {
        tick = ticks.length;
      }
    }
    if (
      down &&
      pane &&
      tick > Math.max(renderedTick, downTick) &&
      renderedTail(pane, "S0Tick" + tick)
    ) {
      closeInterval(now);
      renderedTick = tick;
      if (now <= deadline && advanced(ackTick, ackIndex)) {
        progress ||= now;
        progressTick ||= renderedTick;
      }
    }
    const src = rows(from),
      dest = rows(to);
    const a = src.filter((el) => el.dataset.sessionKey === key);
    const b = dest.filter((el) => el.dataset.sessionKey === key);
    if (a.length + b.length > 1) {
      duplicates++;
    }
    const shown = [...a, ...b].some(visible);
    const last = placements.at(-1);
    if (last?.source !== a.length || last.destination !== b.length || last.visible !== shown) {
      placements.push({ time: now, source: a.length, destination: b.length, visible: shown });
    }
    if (!shown) {
      missing++;
    }
    let current = "";
    if (drop && !a.length && b.length === 1 && shown) {
      const destination = order(dest);
      if (correctOrder(order(src), destination)) {
        first ||= performance.now();
        if (deadline) {
          current = destination.join(",");
        }
      }
    }
    settled = current && current === lastOrder ? settled || now : 0;
    lastOrder = current;
    previousFrame = now;
    if (now - start < 60_000) {
      raf = requestAnimationFrame(sample);
    }
  };
  sample();
  return {
    done: () =>
      settled > 0 &&
      ((progress > 0 && (!bottom || growthFrames >= 3)) || performance.now() >= deadline),
    stop: () => {
      cancelAnimationFrame(raf);
      const stop = performance.now();
      closeInterval(stop);
      delete traffic.onHold;
      delete traffic.onAck;
      removeEventListener("mousedown", pressed, true);
      removeEventListener("drop", dropped, true);
      const patch = traffic.patch;
      const writes = traffic.writes - before.writes;
      const historyRequests = traffic.history - before.history;
      if (!down || !source || !target || !drop) {
        failures.add("gesture");
      }
      const sourceAfter = order(rows(from));
      const destinationAfter = order(rows(to));
      if (!correctOrder(sourceAfter, destinationAfter)) {
        failures.add("order");
      }
      if (!first || !settled || destinationAfter.join(",") !== lastOrder) {
        failures.add("placement");
      }
      if (
        !patch?.ok ||
        patch.key !== key ||
        patch.category !== to ||
        patch.sent < drop ||
        writes !== 1
      ) {
        failures.add("patch");
      }
      if (!receipts) {
        failures.add("foreground");
      }
      if (missing || duplicates || paneChanges || editorChanges || historyRequests) {
        failures.add("continuity");
      }
      const fresh = deadline ? deltas[ackIndex] : undefined;
      if (!fresh || fresh.at > deadline) {
        failures.add("post-ack-wire");
      }
      if (!progress) {
        failures.add("stream");
      }
      if (bottom && (growthFrames < 3 || followError > 24 || lastBottom > 24)) {
        failures.add("bottom");
      }
      return {
        failures: [...failures],
        source,
        target,
        down,
        drop,
        first,
        settled,
        dispatch: patch?.sent,
        received: patch?.received,
        ack: patch?.ack,
        ok: patch?.ok,
        longestGap,
        placements,
        growth,
        followError,
        lastBottom,
        maxBottom,
        minBottom,
        foreground: receipts,
        background,
        startLeases,
        endLeases: leases(),
        mounted,
        otherMounted: other.length,
        missing,
        duplicates,
        paneChanges,
        editorChanges,
        history: historyRequests,
        writes,
        sourceBefore,
        destinationBefore,
        sourceAfter,
        order: destinationAfter,
        downTick,
        dragFresh: receipts ? deltas[downIndex] : undefined,
        dragTick,
        dropTick,
        holdTick,
        holdFresh: heldDeltas ? deltas[holdStart] : undefined,
        heldTick,
        heldDeltas,
        renderedTick,
        longestStall,
        stop,
        arrivals: deltas.slice(downIndex),
        ackWireTick: deltas[ackIndex - 1]?.tick,
        fresh,
        ackTick,
        progress,
        progressTick,
        tick,
        anchor: Boolean(anchor),
      };
    },
  };
}
function wireGap(press: number, arrivals: Receipt[], stop: number) {
  let start = press;
  let longest = { start, ms: 0 };
  for (const at of [...arrivals.map((r) => r.at), stop]) {
    if (at - start > longest.ms) {
      longest = { start, ms: at - start };
    }
    start = at;
  }
  return longest;
}
async function gesture(page: Page, options: Options, warm: boolean, key: string, moved: Receipt[]) {
  const from = warm ? "Ready" : "Planning",
    to = warm ? "Planning" : "Ready";
  const section = (name: string) => page.locator('[data-session-section="category:' + name + '"]');
  const source = section(from).locator(
    '[data-session-key="' + key + '"] .sidebar-recent-session__link',
  );
  const target = section(to).locator(".sidebar-recent-sessions__head");
  const draft = "Half finished";
  const caret = draft.length - 1;
  const field = await page.locator(editor).elementHandle();
  await field.fill(draft);
  await field.press("ArrowLeft");
  await page.waitForFunction(
    () =>
      window.moveTraffic.deltas.length > 2 &&
      document.querySelector(".chat-thread")?.textContent?.includes("Tick"),
  );
  await source.waitFor();
  await target.waitFor();
  await section(to).locator("[data-session-key]").first().waitFor();
  const transcript = page.locator(paneSelector + " .chat-thread");
  if (options.bottom) {
    await transcript.press("End");
  } else {
    await transcript.hover();
    const offset = await transcript.evaluate((el) => el.scrollTop);
    await page.mouse.wheel(0, 650 - offset);
  }
  await delay(400);
  const start = await source.boundingBox(),
    end = await target.boundingBox();
  assert(start && end);
  const measurement = options.profile
    ? await startEngineMeasurement(page, "chromium", { trace: true })
    : undefined;
  const probe = await page.evaluateHandle(observe, {
    key,
    selected: foreground,
    fixture: keys.slice(0, 5),
    from,
    to,
    composer: editor,
    ...options,
    draft,
    stallMs: gapLimit,
  });
  await page.mouse.move(start.x + 20, start.y + start.height / 2);
  const movedTick = () => moved.at(-1)?.tick ?? 0;
  const startIndex = moved.length;
  const movedStart = movedTick();
  const press = performance.now();
  await page.mouse.down();
  await page.mouse.move(end.x + 30, end.y + end.height / 2, { steps: 8 });
  await delay(600);
  await page.mouse.move(end.x + 31, end.y + end.height / 2);
  const movedDrop = movedTick();
  await page.mouse.up();
  await page
    .waitForFunction((p) => p.done(), probe, { timeout: 30_000 })
    .catch((error: unknown) => {
      if (!(error instanceof Error) || error.name !== "TimeoutError") {
        throw error;
      }
    });
  const { arrivals, ...result } = await probe.evaluate((p) => p.stop());
  const stopIndex = moved.length;
  const movedStop = movedTick();
  const deadline = performance.now() + gapLimit;
  const foregroundGap = wireGap(result.down, arrivals, result.stop);
  if (foregroundGap.ms >= gapLimit) {
    result.failures.push("wire-gap");
  }
  const trace = await measurement?.stop().catch(() => {
    result.failures.push("trace");
    return undefined;
  });
  const timeline = trace?.timeline?.map(prepareColdLoadTraceEvent);
  const traceDrop = timeline?.find((e) => e.name === "group-move-drop")?.ts;
  const paint = timeline?.filter((e) => e.name === "Paint").map((e) => ({ ts: e.ts, dur: e.dur }));
  let movedGap;
  let movedTicks;
  if (options.unselected) {
    while (!moved[stopIndex] && performance.now() < deadline) {
      await delay(25);
    }
    const next = moved[stopIndex];
    movedTicks = [movedStart, movedDrop, movedStop, next?.tick ?? movedStop];
    movedGap = wireGap(press, moved.slice(startIndex, stopIndex), next?.at ?? performance.now());
    if (movedGap.ms >= gapLimit) {
      result.failures.push("moved-gap");
    }
    if (movedDrop <= movedStart || !next || next.at >= deadline) {
      result.failures.push("moved-stream");
    }
  }
  let stage = "focus";
  try {
    await field.focus();
    stage = "caret";
    if (
      !(await field.evaluate(
        (el, pos) =>
          el instanceof HTMLTextAreaElement &&
          el === document.activeElement &&
          el.selectionStart === pos &&
          el.selectionEnd === pos,
        caret,
      ))
    ) {
      result.failures.push(stage);
    }
    stage = "edit";
    await page.keyboard.press("x");
    if (
      !(await field.evaluate(
        (el, expected) =>
          el instanceof HTMLTextAreaElement && el.isConnected && el.value === expected,
        draft.slice(0, caret) + "x" + draft.slice(caret),
      ))
    ) {
      result.failures.push(stage);
    }
  } catch {
    result.failures.push(stage);
  }
  return {
    ...result,
    foregroundGap,
    movedGap,
    movedTicks,
    metrics: trace?.metrics,
    paint,
    traceDrop,
  };
}
