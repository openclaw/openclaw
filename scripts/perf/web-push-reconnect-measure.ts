import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { loadavg } from "node:os";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { chromium, type Page } from "playwright";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../test/helpers/openclaw-test-instance.ts";
import { pairControlUiPage } from "../../ui/src/test-helpers/control-ui-browser-pairing.ts";
import { waitForControlUiGatewayReady } from "../../ui/src/test-helpers/control-ui-e2e-readiness.ts";

const [baseline, candidate, destination = ".artifacts/web-push-reconnect/report.json"] =
  process.argv.slice(2);
assert(
  baseline && candidate && process.argv.length <= 5,
  "Usage: web-push-reconnect-measure.ts <baseline checkout> <candidate checkout> [report.json]",
);
const browser = await chromium.launch({
  headless: true,
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
});
const instances: OpenClawTestInstance[] = [];
const variants: Array<{
  variant: string;
  head: string;
  page: Page;
  requests: Map<string, number>;
}> = [];
const samples: Array<{ variant: string; readyMs: number; requests: Record<string, number> }> = [];
const hostLoad = loadavg();
function reportFailure(error: unknown) {
  let message = error instanceof Error ? error.message : String(error);
  for (const instance of instances) {
    for (const value of [instance.gatewayToken, instance.hookToken]) {
      if (value) {
        message = message.replaceAll(value, "[redacted]");
      }
    }
  }
  console.error(message);
  process.exitCode = 1;
}
try {
  for (const [index, root] of [baseline, candidate].entries()) {
    const variant = index === 0 ? "baseline" : "candidate";
    const instance = await createOpenClawTestInstance({
      name: `web-push-reconnect-${variant}`,
      cwd: path.resolve(root),
      config: { gateway: { controlUi: { enabled: true } } },
      env: { OPENCLAW_TEST_MINIMAL_GATEWAY: undefined, VITEST: undefined },
    });
    instances.push(instance);
    await instance.startGateway();
    const context = await browser.newContext({
      permissions: ["notifications"],
      viewport: { width: 1200, height: 820 },
    });
    const page = await context.newPage();
    const requests = new Map<string, number>();
    page.on("websocket", (socket) => {
      socket.on("framesent", (frame) => {
        let message: unknown;
        try {
          message = JSON.parse(String(frame.payload));
        } catch {
          return;
        }
        if (isRecord(message) && message.type === "req" && typeof message.method === "string") {
          requests.set(message.method, (requests.get(message.method) ?? 0) + 1);
        }
      });
    });
    await pairControlUiPage(page, async (args) => {
      const result = await instance.cli(args);
      assert.equal(result.code, 0);
      return result.stdout;
    });
    await page.goto(`http://127.0.0.1:${instance.port}/settings/notifications`);
    await waitForControlUiGatewayReady(page);
    await page.getByRole("button", { name: "Enable notifications", exact: true }).waitFor();
    await page.waitForFunction(async () =>
      Boolean((await navigator.serviceWorker.getRegistration())?.active),
    );
    assert.equal(
      await page.evaluate(
        async () =>
          (await (await navigator.serviceWorker.getRegistration())!.getNotifications()).length,
      ),
      0,
    );
    variants.push({
      variant,
      head: execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim(),
      page,
      requests,
    });
  }
  for (let iteration = 0; iteration < 5; iteration++) {
    for (const { variant, page, requests } of variants) {
      await page.bringToFront();
      requests.clear();
      const started = performance.now();
      await page.reload();
      await waitForControlUiGatewayReady(page);
      await page.getByRole("button", { name: "Enable notifications", exact: true }).waitFor();
      const readyMs = performance.now() - started;
      assert.equal(requests.get("question.get") ?? 0, 0);
      samples.push({ variant, readyMs, requests: Object.fromEntries(requests) });
    }
  }
  const summary = variants.map(({ variant, head }) => {
    const times = samples
      .filter((sample) => sample.variant === variant)
      .map((sample) => sample.readyMs)
      .toSorted((left, right) => left - right);
    return {
      variant,
      head,
      count: times.length,
      medianMs: times[Math.floor(times.length / 2)],
      p95Ms: times[Math.ceil(times.length * 0.95) - 1],
      minMs: times[0],
      maxMs: times.at(-1),
    };
  });
  const report = {
    workload: "Warm Notifications page reload with a registered worker and empty notification tray",
    browser: await browser.version(),
    hostLoad,
    endingHostLoad: loadavg(),
    summary,
    samples,
  };
  await mkdir(path.dirname(path.resolve(destination)), { recursive: true });
  await writeFile(destination, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} catch (error) {
  reportFailure(error);
} finally {
  const cleanup = await Promise.allSettled([
    browser.close(),
    ...instances.map((instance) => instance.cleanup()),
  ]);
  for (const result of cleanup) {
    if (result.status === "rejected") {
      reportFailure(result.reason);
    }
  }
}
