// BENCH_URL and BENCH_CONTROL_URL are private dashboard handoffs from two isolated
// Gateways. Do not print or publish them. Both must resolve the same public release.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { loadavg } from "node:os";
import { chromium } from "playwright-core";

const { BENCH_URL, BENCH_CONTROL_URL, BENCH_LOADS = "5" } = process.env;
assert(BENCH_URL && BENCH_CONTROL_URL, "Set both isolated dashboard handoffs");
const repeats = Number(BENCH_LOADS);
assert(Number.isSafeInteger(repeats) && repeats > 0);
const release = "/templates/packages/%40etzelm%2Fopenclaw-contributor?version=0.4.5";
const browser = await chromium.launch();
try {
  const arms = [];
  for (const [name, link] of [
    ["base", BENCH_CONTROL_URL],
    ["candidate", BENCH_URL],
  ]) {
    const url = new URL(link);
    assert(
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname),
      "Use loopback test Gateways",
    );
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    let reads = 0;
    cdp.on("Network.webSocketFrameSent", ({ response }) => {
      if (
        response.opcode === 1 &&
        response.payloadData.startsWith("{") &&
        JSON.parse(response.payloadData).method === "templates.catalog.preview"
      ) {
        reads++;
      }
    });
    const target = new URL(release, url.origin);
    target.hash = url.hash;
    // Pair outside the timed interval. A fresh handoff is single-use.
    await page.goto(target.href);
    await page.locator(".templates-personality").waitFor({ timeout: 45000 });
    target.hash = "";
    arms.push({ name, page, cdp, target, reads: () => reads });
  }
  let expected;
  for (let sample = 1; sample <= repeats; sample++) {
    for (const arm of sample % 2 ? arms : arms.toReversed()) {
      await arm.cdp.send("Network.clearBrowserCache");
      await arm.page.goto(arm.target.href, { waitUntil: "commit" });
      const personality = arm.page.locator(".templates-personality");
      const button = personality.getByRole("button", { name: "Show more", exact: true });
      await button.waitFor({ timeout: 45000 });
      const detailReadyMs = await arm.page.evaluate(() => Math.round(performance.now()));
      await button.scrollIntoViewIfNeeded();
      const priorReads = arm.reads();
      const result = await button.evaluate(
        (el) =>
          new Promise((resolve, reject) => {
            const section = el.closest(".templates-personality");
            const start = performance.now();
            let loading = false;
            const timer = setTimeout(() => {
              observer.disconnect();
              reject(new Error("No expanded personality"));
            }, 30000);
            const check = () => {
              loading ||= Boolean(section.querySelector('[role="status"]'));
              const article = section.querySelector(".templates-personality__markdown");
              if (el.getAttribute("aria-expanded") !== "true" || !article) {
                return;
              }
              observer.disconnect();
              requestAnimationFrame(() =>
                requestAnimationFrame(() => {
                  clearTimeout(timer);
                  resolve({
                    expandMs: Math.round(performance.now() - start),
                    loading,
                    body: article.textContent,
                  });
                }),
              );
            };
            const observer = new MutationObserver(check);
            observer.observe(section, {
              subtree: true,
              childList: true,
              attributes: true,
              characterData: true,
            });
            el.click();
            check();
          }),
      );
      assert(result.body.trim());
      const hash = createHash("sha256").update(result.body).digest("hex");
      expected ??= hash;
      assert.equal(hash, expected, "Expanded text changed between runs");
      console.log(
        JSON.stringify({
          arm: arm.name,
          sample,
          detailReadyMs,
          expandMs: result.expandMs,
          loading: result.loading,
          previewReads: arm.reads() - priorReads,
          hash,
          loadavg: loadavg(),
        }),
      );
    }
  }
} finally {
  await browser.close();
}
