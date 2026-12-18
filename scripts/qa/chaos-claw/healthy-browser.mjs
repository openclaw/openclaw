function browserErrorClass(error) {
  if (!(error instanceof Error)) return "unknown";
  const message = error.message.slice(0, 16384);
  if (
    /user namespace|CLONE_NEWUSER|namespace sandbox|zygote_host_impl_linux|No usable sandbox|sandboxing failed|cannot start.*sandbox|failed to move to new namespace/i.test(
      message,
    )
  )
    return "sandbox-error";
  if (/ENOSPC|no space left/i.test(message)) return "disk-full";
  if (/ENOMEM|out of memory|cannot allocate memory/i.test(message)) return "memory-error";
  if (/ERR_MODULE_NOT_FOUND|cannot find (?:package|module)/i.test(message)) return "module-error";
  if (
    /error while loading shared libraries|missing dependencies|host system is missing/i.test(
      message,
    )
  )
    return "library-error";
  if (/executable doesn't exist|ENOENT/i.test(message)) return "missing-file";
  if (/EACCES|EPERM|permission denied/i.test(message)) return "permission-error";
  if (error.name === "TimeoutError" || /timeout .*exceeded/i.test(message)) return "timeout";
  if (
    /browser has been closed|target closed|browser closed|context or browser has been closed/i.test(
      message,
    )
  )
    return "closed";
  if (/net::ERR_/i.test(message)) return "navigation-error";
  return "unclassified";
}

let step = "import",
  browser,
  failure;
try {
  const { chromium } =
    process.argv[2] === "core" ? await import("playwright-core") : await import("playwright");
  step = "launch";
  browser = await chromium.launch({
    channel: "chrome",
    headless: true,
    chromiumSandbox: true,
    timeout: 20000,
  });
  step = "context";
  const context = await browser.newContext({ locale: "en-US", serviceWorkers: "block" });
  step = "page";
  const page = await context.newPage();
  step = "blank";
  if (
    page.url() !== "about:blank" ||
    (await page.evaluate(() => document.readyState)) !== "complete"
  )
    throw new Error("blank");
  step = "callbacks";
  // The UI helper needs serializable init scripts and page callbacks, not just --version.
  await page.addInitScript(() => {
    window.__ccInit = "ready";
  });
  await page.goto("data:text/html,<title>Check</title>", { waitUntil: "load", timeout: 5000 });
  if ((await page.evaluate(() => window.__ccInit)) !== "ready") throw new Error("callback");
  step = "context-close";
  await context.close();
} catch (e) {
  failure = step + ":" + browserErrorClass(e);
} finally {
  if (browser) {
    try {
      await browser.close();
      if (browser.isConnected()) failure ??= "close:connected";
    } catch (e) {
      failure ??= "close:" + browserErrorClass(e);
    }
  }
}
process.stdout.write((failure ?? "ok") + "\n");
process.exitCode = failure ? 2 : 0;
