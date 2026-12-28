import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import type { GatewayFrame } from "../../../packages/gateway-protocol/src/schema/frames.js";
import { waitForControlUiFrameLayout } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { waitForControlUiRoute } from "../test-helpers/control-ui-e2e.ts";
import { observeLayoutShifts } from "../test-helpers/control-ui-layout-shift.ts";
import { assertServedUi } from "./chat-lifecycle.test-support.ts";
import { controlUiE2eBuiltModuleRequest } from "./control-ui-built-module.test-support.ts";
import * as ui from "./control-ui-e2e-suite.test-support.ts";
import { createModelGatewayFixture } from "./model-gateway.test-support.ts";
import { createProviderProofCapture, observeModelsEntry } from "./model-providers.test-support.ts";
import { installWarmConnectSocketTrace } from "./warm-connect-socket.test-support.ts";

const root = path.resolve("dist/control-ui");
const models = "/settings/model-providers";
const profile = "/settings/profile";
const modulePath = "ui/src/pages/model-setup/model-setup-page.tsx";
const targets = {
  connect: '[data-models-catalog-provider="anthropic"] button[aria-label="Connect: Anthropic"]',
  remove: '[data-provider-id="lmstudio"] button[aria-label="Remove provider: LM Studio"]',
  pull: '.model-providers__inline-form input[aria-label="Model"]',
};
type Action = keyof typeof targets;
const modelKey = "cold-layout-fixture";
const modelRef = `lmstudio/${modelKey}`;
const listing = JSON.stringify({
  models: Array.from({ length: 120 }, (_, index) => ({
    type: "llm",
    key: index === 119 ? modelKey : `example-${index}`,
    capabilities: { trained_for_tool_use: true },
    max_context_length: 65536,
    loaded_instances: index === 119 ? [{ id: modelKey, config: { context_length: 32768 } }] : [],
  })),
});
let modelListGets = 0;
const saved = createModelGatewayFixture({
  name: "Models cold layout real Gateway",
  instanceName: "models-cold-layout",
  createUpstream: () =>
    createServer((req, res) => {
      if (req.method !== "GET" || req.url !== "/api/v1/models") {
        res.writeHead(404).end();
        return;
      }
      res.once("finish", () => modelListGets++);
      res.writeHead(200, { "content-type": "application/json" }).end(listing);
    }),
  config: (base) => ({
    gateway: { controlUi: { enabled: true, root } },
    agents: { entries: { main: {} } },
    plugins: { allow: ["anthropic", "lmstudio", "ollama", "llama-cpp"] },
    models: { providers: { lmstudio: { baseUrl: `${base}/v1`, api: "openai-completions" } } },
  }),
});
const fresh = createModelGatewayFixture({
  name: "Models cold layout before connecting a provider",
  instanceName: "models-fresh-layout",
  createUpstream: () => createServer((_req, res) => res.writeHead(404).end()),
  config: () => ({
    gateway: { controlUi: { enabled: true, root } },
    agents: { entries: { main: {} } },
    plugins: {
      allow: ["anthropic", "lmstudio", "ollama", "llama-cpp"],
      entries: { ollama: { enabled: true } },
    },
  }),
});
const options = "openclaw.setup.options";
const detect = "openclaw.setup.detect";
const mutation =
  /^(openclaw\.setup\.|wizard\.(start|next|cancel)|config\.(set|patch|apply)|models\.auth(Set|Login|Logout|OrderSet|ProfileRename))/u;

// Gate real replies without changing their bytes; retain only method names in the wire proof.
async function gateInventory(page: Page, fixture: typeof saved) {
  const gates = new Map([options, detect].map((m) => [m, Promise.withResolvers<void>()]));
  const replyIds = new Map<string, string>();
  const replies: string[] = [],
    unexpected: string[] = [],
    scanGets: number[] = [];
  await page.routeWebSocket(`ws://127.0.0.1:${fixture.instance.port}/**`, (socket) => {
    const server = socket.connectToServer();
    const pending = new Map<string, { method: string; gets: number }>();
    socket.onMessage((msg) => {
      const f: GatewayFrame = JSON.parse(String(msg));
      if (f.type === "req" && gates.has(f.method)) {
        pending.set(f.id, { method: f.method, gets: modelListGets });
        if ((f.params as { agentId?: string })?.agentId !== "main") {
          unexpected.push(f.method);
        }
      } else if (f.type === "req" && mutation.test(f.method)) {
        unexpected.push(f.method);
      }
      server.send(msg);
    });
    server.onMessage(async (msg) => {
      const f: GatewayFrame = JSON.parse(String(msg));
      const request = f.type === "res" && pending.get(f.id);
      if (f.type === "res" && request) {
        const { method, gets } = request;
        if (method === detect) {
          scanGets.push(modelListGets - gets);
        }
        replies.push(method);
        replyIds.set(f.id, method);
        const data = f.payload as { candidates?: { kind: string; modelRef: string }[] } | undefined;
        const found = data?.candidates?.some(
          (c) => c.kind === "provider-auto:lmstudio" && c.modelRef === modelRef,
        );
        if (!f.ok || (fixture === saved && found !== (method === detect))) {
          unexpected.push(method);
        }
        await gates.get(method)!.promise;
      }
      socket.send(msg);
    });
  });
  // Install after routing so message events belong to the page-facing socket, not its upstream.
  await page.addInitScript(installWarmConnectSocketTrace);
  const received = () =>
    page.evaluate(
      (ids) =>
        window.warmConnectSocketTrace!.events.flatMap(({ direction, type, ok, id }) => {
          const method = id && ids[id];
          return direction === "receive" && type === "res" && ok && method ? [method] : [];
        }),
      Object.fromEntries(replyIds),
    );
  return {
    replies,
    received,
    unexpected,
    scanGets,
    release: (m: string) => gates.get(m)!.resolve(),
  };
}

function trackTarget(page: Page, target: string) {
  return page.evaluateHandle((selector) => {
    if (!PerformanceObserver.supportedEntryTypes.includes("layout-shift")) {
      throw new Error("Chromium layout-shift required");
    }
    const button = () => document.querySelector<HTMLButtonElement | HTMLInputElement>(selector);
    const r = button()!.getBoundingClientRect();
    const point = { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    const read = () => {
      const el = button();
      const scroll = [[scrollX, scrollY]];
      for (let p = el?.parentElement; p; p = p.parentElement) {
        if (p.scrollTop || p.scrollLeft) {
          scroll.push([p.scrollLeft, p.scrollTop]);
        }
      }
      return {
        box: el?.getBoundingClientRect().toJSON(),
        scroll,
        viewport: [innerWidth, innerHeight],
        focused: Boolean(el) && document.activeElement === el,
        enabled: el !== null && !el.disabled && el.checkVisibility(),
        hit: Boolean(el?.contains(document.elementFromPoint(point.x, point.y))),
      };
    };
    const initial = read();
    const samples = [{ phase: "held", at: performance.now(), state: initial }];
    const mark = (phase = "paint") => {
      const state = read();
      if (phase !== "paint" || JSON.stringify(state) !== JSON.stringify(samples.at(-1)!.state)) {
        samples.push({ phase, at: performance.now(), state });
      }
    };
    let raf: number;
    const tick = () => {
      mark();
      raf = requestAnimationFrame(tick);
    };
    tick();
    return { initial, point, samples, mark, stop: () => cancelAnimationFrame(raf) };
  }, target);
}

async function enterModels(page: Page, fixture: typeof saved, entry: string, width: number) {
  const url = await fixture.open(entry === "direct" ? models : profile);
  await page.goto(url, { waitUntil: "domcontentloaded" });
  if (entry === "profile-nav") {
    await waitForControlUiRoute(page, { pathname: profile, routeId: "profile" });
    if (width < 1280) {
      await page.locator(".topbar-nav-toggle").click();
    }
    await page.getByRole("link", { name: "Models", exact: true }).click();
  }
  await page.waitForURL((u) => u.pathname === models && !u.search);
}

async function measure(
  page: Page,
  entry: string,
  width: number,
  order: string,
  label: string,
  action: Action,
) {
  const fixture = action === "pull" ? fresh : saved;
  const { suite } = fixture;
  const capture = createProviderProofCapture(() => suite.artifactDir);
  const before = await readFile(fixture.instance.configPath);
  const chunk = await ui.holdModuleResponse(page, controlUiE2eBuiltModuleRequest(modulePath, root));
  const { release, received, ...wire } = await gateInventory(page, fixture);
  const { replies, unexpected, scanGets } = wire;
  const catalog = page.locator("[data-models-catalog]");
  const control = page.locator(targets[action]);
  const refresh = page.getByRole("button", { name: "Refresh local models", exact: true });
  const local = catalog.locator(".model-providers__catalog-group").filter({ has: refresh });
  const rows = local.locator("[data-models-catalog-provider]");
  const frames: string[] = [];
  const proof: Record<string, unknown> = {
    entry,
    order,
    action,
    viewport: page.viewportSize(),
    frames,
    ...wire,
  };
  const expectReceived = (...methods: string[]) =>
    expect
      .poll(async () => {
        const delivered = await received();
        proof.delivered = delivered;
        return delivered;
      })
      .toEqual(methods);
  const frame = async (phase: string) => {
    const name = `${label}-${phase}.png`;
    await capture(name, action === "connect" ? catalog : control);
    frames.push(name);
  };
  try {
    await enterModels(page, fixture, entry, width);
    await control.waitFor();
    await expect.poll(() => control.isEnabled()).toBe(true);
    await assertServedUi(page, suite.server.baseUrl);
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    await control.scrollIntoViewIfNeeded();
    await control.focus(); // No further scroll or focus actions until the original coordinate click.
    await frame(
      action === "pull" ? "pull-visible" : action === "remove" ? "saved-visible" : "remote-visible",
    );
    await expect.poll(() => chunk.requests()).toBeGreaterThan(0);
    expect(await page.locator("[data-models-login-discover]").isDisabled()).toBe(true);
    proof.chunk = new URL(await chunk.request).pathname;
    expect(await rows.count()).toBe(0);
    const probe = await trackTarget(page, targets[action]);
    const shifts = await observeLayoutShifts(page);
    const { point, initial } = await probe.evaluate((state) => ({
      point: state.point,
      initial: state.initial,
    }));
    const click = { ...point, sent: false, destination: null as string | null };
    Object.assign(proof, { initial, click });
    expect(initial).toMatchObject({ enabled: true, focused: true, hit: true });
    expect(initial.viewport).toEqual([width, page.viewportSize()!.height]);
    await frame("delayed");
    if (order !== "held-click") {
      chunk.release();
      await expect.poll(() => new Set(replies).size, { timeout: 45_000 }).toBe(2);
      expect(scanGets).toHaveLength(1);
      if (action === "pull") {
        expect(await page.locator(".provider-row__remove").count()).toBe(0);
      } else {
        expect(scanGets[0]).toBeGreaterThan(0);
      }
      expect(unexpected).toEqual([]);
      await expectReceived();
      expect(await rows.count()).toBe(0);
      const first = order === "options-first" ? options : detect;
      const second = first === options ? detect : options;
      release(first);
      await expectReceived(first);
      for (const name of ["LM Studio", "Ollama"]) {
        await local.getByRole("heading", { name, exact: true }).waitFor();
      }
      await expect.poll(() => refresh.isEnabled()).toBe(first === detect);
      proof.firstInventoryRows = await rows.count();
      await probe.evaluate((p) => p.mark("first-inventory"));
      release(second);
      await expectReceived(first, second);
      await expect.poll(() => refresh.isEnabled()).toBe(true);
      await waitForControlUiFrameLayout([control]);
      await probe.evaluate((p) => p.mark("settled"));
      await frame("settled");
    }
    const samples = await probe.evaluate((p) => {
      p.stop();
      p.mark("pre-click");
      return p.samples;
    });
    const shift = await shifts.evaluate((s) => s.read());
    proof.samples = samples;
    proof.shiftSum = shift.value;
    proof.shifts = shift.entries;
    // Record the measured rollback before failing; never click a displaced action.
    for (const { state, phase } of samples) {
      expect(state, phase).toEqual(initial);
    }
    expect(shift.value).toBe(0);
    expect(unexpected).toEqual([]);
    expect((await readFile(fixture.instance.configPath)).equals(before)).toBe(true);
    await page.mouse.click(point.x, point.y);
    click.sent = true;
    if (action === "pull") {
      await page.keyboard.type("fixture-model");
      expect(await control.inputValue()).toBe("fixture-model");
      expect(await control.evaluate((input) => input === document.activeElement)).toBe(true);
      click.destination = "Pull a model input";
      expect(unexpected).toEqual([]);
      expect((await readFile(fixture.instance.configPath)).equals(before)).toBe(true);
      return;
    }
    if (action === "remove") {
      const dialog = page.getByRole("dialog", { name: "Remove LM Studio?", exact: true });
      await dialog.getByRole("button", { name: "Remove provider", exact: true }).waitFor();
      click.destination = "LM Studio removal confirmation";
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
      expect(await control.isEnabled()).toBe(true);
      expect(unexpected).toEqual([]);
      expect((await readFile(fixture.instance.configPath)).equals(before)).toBe(true);
      return;
    }
    const form = page.getByRole("dialog", { name: "Add provider", exact: true });
    await form.getByLabel("API key", { exact: true }).waitFor();
    await form.getByRole("heading", { name: "Anthropic", exact: true }).waitFor();
    click.destination = "Anthropic API key form";
    if (order !== "held-click") {
      // Connected can mask the inline Detected badge. The Advanced setup row is owned by detect alone.
      await form
        .locator(".oc-dialog__header")
        .getByRole("button", { name: "Close", exact: true })
        .click();
      await page.locator("[data-models-login-discover]").click();
      const choice = page
        .getByRole("dialog")
        .locator('[data-candidate-kind="provider-auto:lmstudio"]');
      const description = choice.locator(".settings-row__desc").first();
      await description.waitFor({ state: "visible" });
      const [observedModel] = ((await description.textContent()) ?? "").trim().split(" · ");
      expect(observedModel).toBe(modelRef);
      expect(replies).toHaveLength(2);
      expect(scanGets).toHaveLength(1);
      proof.retainedCandidate = observedModel;
    }
    expect(unexpected).toEqual([]);
  } finally {
    chunk.release();
    release(options);
    release(detect);
    await writeFile(path.join(suite.artifactDir, `${label}-geometry.json`), JSON.stringify(proof));
  }
}

function defineLayoutCases({ suite }: typeof saved, actions: Action[]) {
  suite.define(() => {
    const media = { colorScheme: "light", reducedMotion: "reduce", deviceScaleFactor: 1 } as const;
    const defaults = { ...ui.createControlUiE2eContextOptions(), ...media };
    if (suite === saved.suite) {
      it.each([400, 820, 1280])(
        "settles the undelayed provider inventory at %i px",
        async (width) => {
          const height = width === 400 ? 844 : width === 820 ? 1180 : 900;
          const before = await readFile(saved.instance.configPath);
          for (const entry of ["direct", "profile-nav"]) {
            for (let visit = 1; visit <= 3; visit++) {
              await suite.withPage(
                { ...defaults, viewport: { width, height } },
                async ({ page }) => {
                  await page.addInitScript(observeModelsEntry, [
                    targets.connect,
                    targets.remove,
                    '[data-models-catalog-provider="lmstudio"] button',
                    '[data-models-catalog-provider="ollama"] button',
                  ]);
                  const reads = modelListGets;
                  await enterModels(page, saved, entry, width);
                  const ready = await page.waitForFunction(() => {
                    const measurement = performance.getEntriesByName("models-ready", "measure")[0];
                    if (measurement instanceof PerformanceMeasure) {
                      const shifts: unknown = measurement.detail;
                      return { ms: measurement.duration, shifts };
                    }
                    return null;
                  });
                  const result = await ready.jsonValue();
                  if (!result || !Array.isArray(result.shifts)) {
                    throw new Error("Missing Models readiness or layout measurement");
                  }
                  console.log(
                    "[models-real-ready]",
                    JSON.stringify({ entry, width, visit, ...result }),
                  );
                  expect(result.ms).toBeGreaterThan(0);
                  expect(result.shifts).toEqual([]);
                  for (const name of ["LM Studio", "Ollama"]) {
                    const group = page.locator(".model-providers__catalog-group").filter({
                      has: page.getByRole("button", { name: "Refresh local models", exact: true }),
                    });
                    await group.getByRole("heading", { name, exact: true }).waitFor();
                  }
                  expect(modelListGets).toBeGreaterThan(reads);
                  await assertServedUi(page, suite.server.baseUrl);
                  expect((await readFile(saved.instance.configPath)).equals(before)).toBe(true);
                },
              );
            }
          }
        },
        120_000,
      );
    }
    for (const entry of ["direct", "profile-nav"]) {
      for (const width of [400, 820, 1280]) {
        const height = width === 400 ? 844 : width === 820 ? 1180 : 900;
        const orders = ["options-first", "detect-first", ...(width === 820 ? ["held-click"] : [])];
        for (const order of orders) {
          const label = `${entry}-${width}x${height}-${order}`;
          const context = { ...defaults, viewport: { width, height } };
          for (const action of actions) {
            if (order === "held-click" && action !== "connect") {
              continue;
            }
            const name = action === "connect" ? label : `${label}-${action}`;
            const run = () =>
              suite.withPage(context, ({ page }) =>
                measure(page, entry, width, order, name, action),
              );
            it(name, run, 120_000);
          }
        }
      }
    }
  });
}

defineLayoutCases(saved, ["connect", "remove"]);
defineLayoutCases(fresh, ["pull"]);

const listed = createModelGatewayFixture({
  name: "Models listed provider real Gateway",
  instanceName: "models-listed-provider",
  createUpstream: () => createServer((_req, res) => res.writeHead(404).end()),
  config: () => ({
    gateway: { controlUi: { enabled: true, root } },
    agents: { defaults: { model: "openai/gpt-5" }, entries: { main: {} } },
    plugins: {
      allow: ["openai", "lmstudio", "ollama", "llama-cpp"],
      entries: { lmstudio: { enabled: true } },
    },
  }),
});

listed.suite.define(() => {
  it("keeps Set API key under the original pointer as local choices arrive", async () => {
    const { suite } = listed;
    const before = await readFile(listed.instance.configPath);
    await suite.withPage(
      {
        ...ui.createControlUiE2eContextOptions(),
        viewport: { width: 1280, height: 900 },
        colorScheme: "light",
        reducedMotion: "reduce",
      },
      async ({ page }) => {
        const { release, replies, unexpected, received } = await gateInventory(page, listed);
        try {
          await enterModels(page, listed, "direct", 1280);
          const target = '[data-provider-id="openai"] button[aria-label="Set API key: OpenAI"]';
          const action = page.locator(target);
          await action.waitFor();
          await expect.poll(() => action.isEnabled()).toBe(true);
          await expect.poll(() => replies, { timeout: 45000 }).toEqual([options]);
          await assertServedUi(page, suite.server.baseUrl);
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          await action.scrollIntoViewIfNeeded();
          await action.focus();
          await waitForControlUiFrameLayout([action]);
          const probe = await trackTarget(page, target);
          const { point, initial } = await probe.evaluate((state) => ({
            point: state.point,
            initial: state.initial,
          }));
          expect(initial).toMatchObject({ enabled: true, focused: true, hit: true });
          const local = page.locator('[data-models-catalog-provider="lmstudio"]');
          expect(await local.count()).toBe(0);
          release(options);
          await expect.poll(received).toEqual([options]);
          await local.waitFor();
          await waitForControlUiFrameLayout([action, local]);
          const samples = await probe.evaluate((p) => {
            p.stop();
            p.mark("settled");
            return p.samples;
          });
          for (const sample of samples) {
            expect(sample.state, sample.phase).toEqual(initial);
          }
          await page.mouse.click(point.x, point.y);
          const editor = page
            .locator('[data-provider-id="openai"]')
            .getByLabel("API key", { exact: true });
          await editor.waitFor();
          expect(await editor.inputValue()).toBe("");
          expect(unexpected).toEqual([]);
          expect((await readFile(listed.instance.configPath)).equals(before)).toBe(true);
        } finally {
          release(options);
          release(detect);
        }
      },
    );
  }, 90000);
});
