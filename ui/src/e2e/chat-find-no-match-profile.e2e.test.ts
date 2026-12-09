import { mapColdLoadCpuProfile, summarizeCpuProfile, formatCpuTables, type ColdLoadCpuProfile } from "../../../scripts/lib/control-ui-cold-load-trace.ts";
import { startEngineMeasurement } from "../../../scripts/lib/control-ui-engine-metrics.ts";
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

const root = path.resolve(".artifacts/chat-find-no-match-profile");
const key = "agent:main:find-long-chat";
const servedRoot = path.join(root, "served-ui");
const stagedRoot = (label: string) => path.join(root, "staged-" + label);
let served = "main";
let instance: OpenClawTestInstance;
let client: Awaited<ReturnType<typeof connectChatGateway>>;
const suite = createControlUiE2eSuite({
  name: "No-match Find CPU and work profiling",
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
  it("profiles only the no-match query on both builds", async () => {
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
    const unprofiled = {"main":[21.70000000006985,22.800000000046566,22.20000000006985,23,22.599999999976717],"fix":[27.099999999976717,27.900000000023283,17.20000000006985,32.800000000046566,20.300000000046566]};
    const query = "quiet cobalt release";
    const records: unknown[] = [];
    const lines = ["Chat Find no-match CPU/work profiling", "Baseline: 34aedde020887ef0e14644a83a8e23788651c9db", "One 1000-message persisted synthetic mixed chat; exact current fix source is recorded separately.", "CPU profiles and work counters are separate instrumented passes, not latency measurements.", "Previously collected unprofiled no-match samples (ms): " + JSON.stringify(unprofiled), ""];
    const orders = [["main", "fix"], ["fix", "main"]];
    for (const [orderIndex, labels] of orders.entries()) {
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
          const prepare = async () => {
            await input.fill("");
            await page.waitForFunction(() => document.querySelectorAll("openclaw-chat-pane.chat-pane-cache__pane--active .chat-thread [data-entry-id]").length > 2);
            await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
            await input.evaluate((element) => {
              const pane = element.closest("openclaw-chat-pane") as HTMLElement & { loadingOlder?: boolean; transcriptLoading?: boolean };
              const thread = pane.querySelector(".chat-thread")!;
              const scope = window as typeof window & { findProfile?: { done: boolean; resultIds?: string[]; error?: string } };
              scope.findProfile = { done: false };
              let stable = 0;
              let previous: string | undefined;
              let frame = 0;
              let timer = 0;
              const snapshot = () => [...thread.querySelectorAll<HTMLElement>("[data-entry-id]")].map((entry) => [entry.dataset.entryId!, entry.textContent ?? ""]);
              function check() {
                const current = snapshot();
                const signature = JSON.stringify(current);
                stable = signature === previous && !pane.loadingOlder && !pane.transcriptLoading ? stable + 1 : 0;
                previous = signature;
                if (stable >= 2) {
                  scope.findProfile = { done: true, resultIds: current.map(([id]) => id!).sort() };
                  clearTimeout(timer);
                } else frame = requestAnimationFrame(check);
              }
              element.addEventListener("input", () => {
                frame = requestAnimationFrame(check);
                timer = window.setTimeout(() => {
                  cancelAnimationFrame(frame);
                  scope.findProfile = { done: true, error: "Filtered list did not settle", resultIds: snapshot().map(([id]) => id!) };
                }, 10000);
              }, { once: true, capture: true });
            });
          };
          const search = async (text: string) => {
            await input.fill(text);
            await page.waitForFunction(() => (window as typeof window & { findProfile?: { done: boolean } }).findProfile?.done, null, { timeout: 15000 });
            const result = await page.evaluate(() => (window as typeof window & { findProfile: { done: boolean; resultIds: string[]; error?: string } }).findProfile);
            expect(result.error).toBeUndefined();
            return result.resultIds;
          };
          for (const warm of ["release checklist", "ready for review", "see Design notes"]) {
            await prepare();
            await search(warm);
          }
          const file = "order-" + (orderIndex + 1) + "-" + label;
          await prepare();
          const measurement = await startEngineMeasurement(page, "chromium", { trace: true });
          let measured: Awaited<ReturnType<typeof measurement.stop>>;
          try {
            expect(await search(query)).toEqual([]);
          } finally {
            measured = await measurement.stop();
          }
          const raw = measured.profile as ColdLoadCpuProfile;
          await writeFile(path.join(root, file + ".raw.cpuprofile"), JSON.stringify(raw));
          await writeFile(path.join(root, file + ".trace.json"), JSON.stringify(measured.timeline));
          const mapped = await mapColdLoadCpuProfile(raw, { assetBaseUrl: new URL("assets/", suite.server.baseUrl).href, assetDirectory: path.join(servedRoot, "assets") });
          const cpu = summarizeCpuProfile(mapped.profile, { includeTables: true });
          await writeFile(path.join(root, file + ".mapped.cpuprofile"), JSON.stringify(mapped.profile));
          const tables = formatCpuTables(file, cpu.tables!);
          await writeFile(path.join(root, file + ".cpu.txt"), tables);
          await prepare();
          await page.evaluate(() => {
            const scope = window as typeof window & { findWork?: { searchCalls: number; searchCharacters: number; normalizeCalls: number; normalizeCharacters: number }; restoreFindWork?: () => void };
            const counts = { searchCalls: 0, searchCharacters: 0, normalizeCalls: 0, normalizeCharacters: 0 };
            const originalSearch = String.prototype.search;
            const originalNormalize = String.prototype.normalize;
            scope.findWork = counts;
            String.prototype.search = function (this: string, regexp: string | RegExp) {
              if (regexp instanceof RegExp && regexp.source.includes("quiet") && regexp.source.includes("cobalt") && regexp.source.includes("release")) {
                counts.searchCalls += 1;
                counts.searchCharacters += String(this).length;
              }
              return Reflect.apply(originalSearch, this, [regexp]);
            };
            String.prototype.normalize = function (this: string, form?: string) {
              counts.normalizeCalls += 1;
              counts.normalizeCharacters += String(this).length;
              return Reflect.apply(originalNormalize, this, [form]);
            };
            scope.restoreFindWork = () => {
              String.prototype.search = originalSearch;
              String.prototype.normalize = originalNormalize;
            };
          });
          let work;
          try {
            expect(await search(query)).toEqual([]);
          } finally {
            work = await page.evaluate(() => {
              const scope = window as typeof window & { findWork?: { searchCalls: number; searchCharacters: number; normalizeCalls: number; normalizeCharacters: number }; restoreFindWork?: () => void };
              scope.restoreFindWork?.();
              return scope.findWork;
            });
          }
          const assets = await page.evaluate(() => [...new Set(performance.getEntriesByType("resource").map((entry) => new URL(entry.name).pathname).filter((name) => name.startsWith("/assets/") && name.endsWith(".js")))]);
          for (const asset of assets) {
            const response = await context.request.get(new URL(asset, suite.server.baseUrl).href);
            const built = await readFile(path.join(servedRoot, asset.slice(1)));
            expect(createHash("sha256").update(await response.body()).digest("hex")).toBe(createHash("sha256").update(built).digest("hex"));
          }
          expect(errors).toEqual([]);
          const record = { order: labels.join(" -> "), label, query, fixtureMessages: 1000, resultIds: [], load: loadavg(), assets: assets.length, metrics: measured.metrics, work, mappedFrames: mapped.mappedFrames, unmappedFrames: mapped.unmappedFrames, sampledMs: cpu.sampledMs, idleMs: cpu.idleMs, tables: cpu.tables, hotspots: cpu.hotspots };
          records.push(record);
          await writeFile(path.join(root, "profiles.json"), JSON.stringify({ unprofiled, records }, null, 2));
          lines.push(file, "Renderer main-thread metrics (instrumented): " + JSON.stringify(measured.metrics), "Separate work-count pass: " + JSON.stringify(work), "Source-map frames: " + mapped.mappedFrames + " mapped / " + mapped.unmappedFrames + " unmapped", tables, "");
          await writeFile(path.join(root, "profile-report.txt"), lines.join("\n") + "\n");
          console.log("FIND_PROFILE", JSON.stringify({ label, order: labels.join(" -> "), metrics: measured.metrics, work, mappedFrames: mapped.mappedFrames, unmappedFrames: mapped.unmappedFrames }));
        } finally {
          await suite.closeBrowserContext(context);
        }
      }
    }
    lines.push("Intervals include the settling observer and Playwright polling; counters run separately from CPU profiling.", "searchCharacters counts UTF-16 input units offered to the target phrase regex, not regex-engine instructions.", "normalize counts cover the observed no-match interval and are not a stack-attributed call count.", "Do not compare profiled wall times with the saved unprofiled settle times or infer absence from unsampled frames.");
    await writeFile(path.join(root, "profile-report.txt"), lines.join("\n") + "\n");
  }, 360000);
});
