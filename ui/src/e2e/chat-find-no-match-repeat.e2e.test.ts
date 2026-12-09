import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { appendTranscriptMessages } from "../../../src/config/sessions/session-accessor.ts";
import { ensureGatewayOwnerProfile } from "../../../src/state/user-profiles.ts";
import type { OpenClawTestInstance } from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { createControlUiPaneRuntimeTestAdapterScript } from "../test-helpers/control-ui-pane-runtime.test-support.ts";
import { chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { connectChatGateway, createChatGatewayInstance } from "./chat-real-gateway.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const root = path.resolve(".artifacts/chat-find-boundary");
const key = "agent:main:find-long-chat";
const servedRoot = path.join(root, "served-ui");
const stagedRoot = (label: string) => path.join(root, "staged-" + label);
let served = "main";
let instance: OpenClawTestInstance;
let client: Awaited<ReturnType<typeof connectChatGateway>>;
const suite = createControlUiE2eSuite({
  name: "One long chat Find comparison",
  startServerBeforeBrowser: true,
  resources: {
    async run(signal) { client = await connectChatGateway(instance, signal); },
    async close() { await client?.stopAndWait(); },
  },
  async startServer() {
    await mkdir(root, { recursive: true });
    for (const label of ["main", "fix"]) {
      await cp(path.join(root, label + "-ui"), stagedRoot(label), { recursive: true });
    }
    await rename(stagedRoot("main"), servedRoot);
    instance = await createChatGatewayInstance({
      name: "find-long-chat", provider: "history-fixture", identity: "Release assistant",
      model: "unused", baseUrl: "http://127.0.0.1:9/v1", apiKey: "synthetic-unused-key",
      models: [{ id: "unused", name: "Unused fixture model" }], entrypoint: ["dist/index.js"],
      config: { update: { checkOnStart: false }, browser: { enabled: false },
        gateway: { controlUi: { enabled: true, root: servedRoot } } },
    });
    try {
      ensureGatewayOwnerProfile("Synthetic viewer", { env: instance.env });
      await instance.startGateway();
      return { baseUrl: "http://127.0.0.1:" + instance.port + "/", close: () => instance.cleanup() };
    } catch (error) {
      return runQaGatewayFixture(async () => { throw error; }, () => instance.cleanup());
    }
  },
});

suite.define(() => {
  it("compares phrase searches in main-fix and fix-main order", async () => {
    const { sessionId } = await client.request<{ sessionId: string }>("sessions.create", {
      key, agentId: "main", label: "Release planning and implementation",
    });
    for (const [suffix, label] of [["design-notes", "Design notes"], ["release-log", "Release log"]]) {
      await client.request("sessions.create", { key: "agent:main:" + suffix, agentId: "main", label });
    }
    const messages = Array.from({ length: 1000 }, (_, index) => {
      const turn = Math.floor(index / 2);
      let text = "Status update " + turn + ": review the implementation and describe the next check.";
      if (index % 2) {
        text = "### Checkpoint " + turn + "\n\nThe implementation keeps existing behavior while the release team checks the changed paths. I inspected the caller and recorded the next verification step. The remaining notes describe test coverage, operational impact, and the rollback procedure.";
        if (turn % 9 === 0) text += "\n\n~~~ts\nconst result = input.trim();\nreturn result;\n~~~";
        if (turn % 13 === 0) text += "\n\n| Check | Result |\n| --- | --- |\n| Types | Complete |\n| Tests | Recorded |";
        if (turn % 25 === 0) text += "\n\nBackground: agent:main:release-log.";
        if ([65, 460].includes(turn)) text += "\n\nFollow the release checklist before publishing.";
        if ([85, 470].includes(turn)) text += "\n\nThis is **ready** for _review_.";
        if ([130, 490].includes(turn)) text += "\n\nFor the release, see agent:main:design-notes.";
      }
      return { eventId: index % 2 ? "reply-" + turn : "prompt-" + turn,
        message: { role: index % 2 ? "assistant" : "user", content: [{ type: "text", text }], timestamp: 1796760000000 + index * 1000 } };
    });
    await appendTranscriptMessages({ agentId: "main", sessionKey: key, sessionId, env: instance.env }, { messages });
    const queries = [{ query: "quiet cobalt release", ids: [] as string[], baselineBug: false }];
    type Timing = { query: string; ms: number | null; resultIds: string[]; validation: string };
    const samples: Array<{ order: string; label: string; load: number[]; assets: number; timings: Timing[] }> = [];
    const validationFailures: string[] = [];
    const orders = Array.from({ length: 5 }, (_, index) => ({
      order: "repeat " + (index + 1) + (index % 2 === 0 ? ": main -> fix" : ": fix -> main"),
      labels: index % 2 === 0 ? ["main", "fix"] : ["fix", "main"],
    }));
    const report = { baseline: "34aedde020887ef0e14644a83a8e23788651c9db", messages: 1000,
      fixture: "One persisted synthetic release-planning chat with prose, formatted text, code, tables and session links",
      measurement: "Warm loaded-chat input event to a filtered list unchanged for two consecutive animation frames; result validation is separate",
      browser: suite.browser.version(), repeatsPerBuild: 5, orders: orders.map((entry) => entry.order), samples, validationFailures };
    const save = () => writeFile(path.join(root, "results.json"), JSON.stringify(report, null, 2));
    for (const { order, labels } of orders) {
      for (const label of labels) {
        if (served !== label) {
          await rename(servedRoot, stagedRoot(served));
          await rename(stagedRoot(label), servedRoot);
          served = label;
        }
        const context = await suite.newBrowserContext({ viewport: { width: 1280, height: 900 }, colorScheme: "light", reducedMotion: "reduce", serviceWorkers: "block" });
        await context.addInitScript({ content: createControlUiPaneRuntimeTestAdapterScript() });
        await context.addInitScript("globalThis.__name = (fn) => fn");
        const page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        try {
          await pairFixture(page, instance);
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
          await waitForControlUiGatewayReady(page);
          const { pane, composer } = chatControls(page);
          await composer.waitFor();
          await composer.press("ControlOrMeta+f");
          const input = pane.getByRole("textbox", { name: "Search loaded messages" });
          await input.fill("warmup absent sapphire phrase");
          await page.waitForFunction(() => {
            const pane = document.querySelector("openclaw-chat-pane.chat-pane-cache__pane--active") as HTMLElement & { state?: { chatMessages: unknown[] }; loadingOlder?: boolean; historyIntentTimer?: unknown };
            return pane?.state?.chatMessages.length === 1000 && !pane.loadingOlder && pane.historyIntentTimer == null;
          }, null, { timeout: 120000 });
          await input.fill("agent:main:design-notes");
          await pane.locator("a.markdown-session-link--titled").getByText("Design notes", { exact: true }).first().waitFor();
          await input.fill("ready for review");
          await page.waitForFunction(() => JSON.stringify([...document.querySelectorAll<HTMLElement>("openclaw-chat-pane.chat-pane-cache__pane--active .chat-thread [data-entry-id]")].map((entry) => entry.dataset.entryId).sort()) === JSON.stringify(["reply-470", "reply-85"]));
          const sample = { order, label, load: loadavg(), assets: 0, timings: [] as Timing[] };
          samples.push(sample);
          for (const expected of queries) {
            await input.fill("");
            await page.waitForFunction(() => document.querySelectorAll("openclaw-chat-pane.chat-pane-cache__pane--active .chat-thread [data-entry-id]").length > 2);
            await page.evaluate(() => new Promise<void>((resolve, reject) => {
              const thread = document.querySelector("openclaw-chat-pane.chat-pane-cache__pane--active .chat-thread")!;
              let previous: string | undefined;
              let stable = 0;
              let frame = 0;
              const timeout = setTimeout(() => { cancelAnimationFrame(frame); reject(new Error("Starting list did not settle")); }, 10000);
              function check() {
                const signature = JSON.stringify([...thread.querySelectorAll<HTMLElement>("[data-entry-id]")].map((entry) => [entry.dataset.entryId, entry.textContent]));
                stable = signature === previous ? stable + 1 : 0;
                previous = signature;
                if (stable >= 2) { clearTimeout(timeout); resolve(); }
                else frame = requestAnimationFrame(check);
              }
              frame = requestAnimationFrame(check);
            }));
            await input.evaluate((element) => {
              const pane = element.closest("openclaw-chat-pane") as HTMLElement & { loadingOlder?: boolean; transcriptLoading?: boolean };
              const thread = pane.querySelector(".chat-thread")!;
              const scope = window as typeof window & { findOnce?: { done: boolean; ms?: number; resultIds?: string[]; error?: string } };
              scope.findOnce = { done: false };
              let start = 0;
              let timer = 0;
              let frame = 0;
              let stable = 0;
              let previous: string | undefined;
              function snapshot() {
                const entries = [...thread.querySelectorAll<HTMLElement>("[data-entry-id]")];
                return {
                  ids: entries.map((entry) => entry.dataset.entryId!).sort(),
                  signature: entries.map((entry) => [entry.dataset.entryId, entry.textContent]),
                };
              }
              function check() {
                const current = snapshot();
                const signature = JSON.stringify(current.signature);
                stable = signature === previous && !pane.loadingOlder && !pane.transcriptLoading ? stable + 1 : 0;
                previous = signature;
                if (stable >= 2) {
                  scope.findOnce = { done: true, ms: performance.now() - start, resultIds: current.ids };
                  window.clearTimeout(timer);
                } else {
                  frame = requestAnimationFrame(check);
                }
              }
              element.addEventListener("input", () => {
                start = performance.now();
                frame = requestAnimationFrame(check);
                timer = window.setTimeout(() => {
                  cancelAnimationFrame(frame);
                  scope.findOnce = { done: true, resultIds: snapshot().ids, error: "Filtered list did not settle" };
                }, 10000);
              }, { once: true, capture: true });
            });
            await input.fill(expected.query);
            await page.waitForFunction(() => (window as typeof window & { findOnce?: { done: boolean } }).findOnce?.done, null, { timeout: 15000 });
            const result = await page.evaluate(() => (window as typeof window & { findOnce: { ms?: number; resultIds: string[]; error?: string } }).findOnce);
            const checked = label === "fix" || !expected.baselineBug;
            const correct = JSON.stringify(result.resultIds) === JSON.stringify([...expected.ids].sort());
            const validation = result.error ?? (checked ? (correct ? "PASS" : "FAIL") : "known main bug: recorded only");
            if (result.error || (checked && !correct)) validationFailures.push(order + " / " + label + " / " + expected.query + ": " + validation + " " + JSON.stringify(result.resultIds));
            sample.timings.push({ query: expected.query, ms: result.ms ?? null, resultIds: result.resultIds, validation });
            await save();
            console.log("FIND_ONCE", JSON.stringify({ order, label, query: expected.query, ...result }));
          }
          const assets = await page.evaluate(() => [...new Set(performance.getEntriesByType("resource").map((entry) => new URL(entry.name).pathname).filter((name) => name.startsWith("/assets/") && name.endsWith(".js")))]);
          for (const asset of assets) {
            const response = await context.request.get(new URL(asset, suite.server.baseUrl).href);
            const built = await readFile(path.join(servedRoot, asset.slice(1)));
            expect(createHash("sha256").update(await response.body()).digest("hex")).toBe(createHash("sha256").update(built).digest("hex"));
          }
          sample.assets = assets.length;
          validationFailures.push(...errors.map((error) => order + " / " + label + ": " + error));
          await save();
        } finally {
          await suite.closeBrowserContext(context);
        }
      }
    }
    const format = (ms: number | null) => ms === null ? "unsettled" : ms.toFixed(3);
    const median = (label: string, query: string) => {
      const values = samples.filter((sample) => sample.label === label).flatMap((sample) => sample.timings.filter((timing) => timing.query === query && timing.ms !== null).map((timing) => timing.ms!)).sort((a, b) => a - b);
      return values.length === 5 ? values[2]! : null;
    };
    const medians = queries.map(({ query, baselineBug }) => ({ query, ordinary: !baselineBug, mainMs: median("main", query), fixMs: median("fix", query) }));
    const ordinaryNoSlower = validationFailures.length === 0 && medians.filter((entry) => entry.ordinary).every((entry) => entry.mainMs !== null && entry.fixMs !== null && entry.fixMs <= entry.mainMs);
    await writeFile(path.join(root, "results.json"), JSON.stringify({ ...report, medians, ordinaryNoSlower }, null, 2));
    const lines = ["Chat Find: 5 alternating repeats per query and build", "", "Baseline: " + report.baseline, "Messages: 1000", report.fixture, "Chromium: " + report.browser, "Metric: " + report.measurement, "", "Query | Main median ms | Fix median ms | Difference ms"];
    for (const entry of medians) lines.push([entry.query, format(entry.mainMs), format(entry.fixMs), entry.mainMs !== null && entry.fixMs !== null ? (entry.fixMs - entry.mainMs).toFixed(3) : "n/a"].join(" | "));
    lines.push("Ordinary-query median acceptance (fix <= main for each): " + ordinaryNoSlower, "", "Order | Query | Main ms | Fix ms | Difference ms | Main IDs / check | Fix IDs / check");
    for (const order of report.orders) {
      const main = samples.find((sample) => sample.order === order && sample.label === "main")!;
      const fix = samples.find((sample) => sample.order === order && sample.label === "fix")!;
      for (const { query } of queries) {
        const a = main.timings.find((timing) => timing.query === query)!;
        const b = fix.timings.find((timing) => timing.query === query)!;
        lines.push([order, query, format(a.ms), format(b.ms), a.ms !== null && b.ms !== null ? (b.ms - a.ms).toFixed(3) : "n/a", JSON.stringify(a.resultIds) + " / " + a.validation, JSON.stringify(b.resultIds) + " / " + b.validation].join(" | "));
      }
    }
    lines.push("", "All 1000 messages loaded before timing. Session titles resolved through the real UI before timing.", "Both builds must return zero results. Each cell starts from the same ordinary ready-for-review result, then clears and settles the unfiltered list before timing.", "Validation failures: " + JSON.stringify(validationFailures), "Five alternating repeats per query per build; not a statistical tail or cold-start claim. No inference provider called.", "The supplied builds and loaded JavaScript assets were verified. Host load and raw samples are in results.json.");
    await writeFile(path.join(root, "performance.txt"), lines.join("\n") + "\n");
    console.log(lines.join("\n"));
    expect(validationFailures).toEqual([]);
  }, 360000);
});
