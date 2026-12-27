import { execFileSync } from "node:child_process";
import { afterEach, expect, it } from "vitest";
import { findNewFixedTimeouts } from "../../scripts/check-configurable-timeouts.mts";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { createNestedGitEnv } from "../helpers/temp-repo.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("rejects new fixed runtime deadlines but permits defaults, delays and existing debt", () => {
  const root = tempDirs.make("openclaw-timeout-check-");
  const { write } = fixtureFiles(root);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], {
      cwd: root,
      env: createNestedGitEnv(),
      stdio: "ignore",
    });
  git("init");
  const old = "request({ timeoutMs: 20 });\n";
  write("src/client.ts", old);
  write("src/reused.ts", "const defaults = { timeoutMs: 2100 }; Object.keys(defaults);");
  git("add", ".");
  git("commit", "-m", "base");
  write("src/client.ts", old + "request({ timeoutMs: 20 });");
  write(
    "extensions/example/index.ts",
    "const LIMIT = 5 * 1_000;\nAbortSignal.timeout(\n LIMIT\n);",
  );
  write("packages/example/src/request.ts", "setTimeout(() => controller.abort(), 9000);");
  write("ui/src/request.ts", "request({ requestTimeoutMs: 3000 });");
  write("src/client.test.ts", "AbortSignal.timeout(1000);");
  write(
    "src/preference.ts",
    "const timeoutMs = 1000; function requestFromUser(timeoutMs: number) { request({ timeoutMs }); }",
  );
  write(
    "src/destructured.ts",
    "const deadline = 1000; function send({deadline}) { return AbortSignal.timeout(deadline); }",
  );
  git("add", ".");
  write("src/client.ts", old + "request({ timeoutMs: cfg.timeoutMs ?? 20 });");
  write(
    "extensions/example/index.ts",
    "const DEFAULT = 5000; AbortSignal.timeout(options.timeoutMs ?? DEFAULT);",
  );
  write(
    "packages/example/src/request.ts",
    'setTimeout(() => refresh("abort"), 9000); // AbortSignal.timeout(30)',
  );
  write("ui/src/request.ts", "request({ requestTimeoutMs: configured, timeout: 0 });");
  expect(findNewFixedTimeouts(root, ["--staged"])).toEqual([
    "extensions/example/index.ts:3 fixed AbortSignal.timeout: 5 * 1000",
    "packages/example/src/request.ts:1 fixed setTimeout: 9000",
    "src/client.ts:2 fixed timeoutMs: 20",
    "ui/src/request.ts:1 fixed requestTimeoutMs: 3000",
  ]);
  expect(findNewFixedTimeouts(root, ["--base", "HEAD"])).toEqual([]);
  write(
    "src/configurable.ts",
    [
      "const defaults = { timeoutMs: 1000 };",
      "Object.keys(defaults);",
      "console.table(Object.entries(defaults));",
      "const entries = Object.entries(defaults); console.table(entries);",
      "console.log(Object.values(defaults));",
      "new Map(Object.entries(defaults));",
      'Reflect.has(defaults, "timeoutMs");',
      'Object.prototype.hasOwnProperty.call(defaults, "timeoutMs");',
      "request({ timeoutMs: options.timeoutMs ?? defaults.timeoutMs });",
    ].join("\n"),
  );
  write(
    "src/report.ts",
    [
      "const summary = JSON.stringify({ timeoutMs: 4000 });",
      'writeFileSync("diagnostics.json", JSON.stringify({ timeoutMs: 4500 }, null, 2));',
    ].join("\n"),
  );
  const advice: string[] = [];
  expect(findNewFixedTimeouts(root, ["--base", "HEAD"], (message) => advice.push(message))).toEqual(
    [],
  );
  expect(advice).toEqual([
    "src/configurable.ts:1 fixed timeoutMs: 1000",
    "src/report.ts:1 fixed timeoutMs: 4000",
    "src/report.ts:2 fixed timeoutMs: 4500",
  ]);
  write(
    "src/browser.ts",
    [
      "page.goto(url, { timeout: 9000 });",
      'page.getByRole("button").click({ timeout: 5000 });',
      'const button = page.getByRole("button");',
      "button.click({ timeout: 5000 });",
      "button.innerText({ timeout: 6000 });",
    ].join("\n"),
  );
  write(
    "src/sdk.ts",
    'execa("git", ["status"], { timeout: 5000 }); new OpenAI({ timeout: 30_000 });',
  );
  write("src/entries.ts", "request(Object.fromEntries(Object.entries({ timeoutMs: 2400 })));");
  write(
    "src/filtered.ts",
    "const entries = Object.entries({ timeoutMs: 2600, headers }).filter(([, value]) => value !== undefined); request(Object.fromEntries(entries));",
  );
  write(
    "src/roundtrip.ts",
    "const entries = Object.entries({ timeoutMs: 2500 }); request(Object.fromEntries(entries));",
  );
  write(
    "src/removed.ts",
    [
      'const without = Object.fromEntries(Object.entries({ timeoutMs: 2700, headers }).filter(([key]) => key !== "timeoutMs"));',
      "request(without);",
      "request({ timeoutMs: 2800, ...without });",
    ].join("\n"),
  );
  write(
    "src/kept.ts",
    [
      'request(Object.fromEntries(Object.entries({ timeoutMs: 2900, headers }).filter(([key]) => key !== "headers")));',
      'request(Object.fromEntries(Object.entries({ timeoutMs: 3100, headers }).filter(([key]) => key === "timeoutMs")));',
      'request(Object.fromEntries(Object.entries({ timeoutMs: 3200, headers }).filter(([key]) => key === "headers")));',
    ].join("\n"),
  );
  write("src/array.ts", "request({ timeoutMs: 3300, ...Object.values({ timeoutMs: 3400 }) });");
  write(
    "src/partial.ts",
    [
      "request({ timeoutMs: 3500, ...Object.fromEntries(Object.entries({ timeoutMs: cfg.timeoutMs }).filter(([,value]) => value !== undefined)) });",
      "request(Object.fromEntries(Object.entries({ timeoutMs: 3600, headers }).filter(([,value]) => value !== undefined && value !== null)));",
    ].join("\n"),
  );
  write(
    "src/tuples.ts",
    [
      'request(Object.fromEntries([...Object.entries({ timeoutMs: 3700 }), ["headers", headers]]));',
      'request(Object.fromEntries([...Object.entries({ timeoutMs: 3800 }), ["timeoutMs", configured]]));',
      'request(Object.fromEntries([["timeoutMs", 3900]]));',
    ].join("\n"),
  );
  write("src/axios.ts", "axios.create({ timeout: 5000 });");
  write(
    "src/serialized.ts",
    [
      "axios.get(url, JSON.parse(JSON.stringify({ timeout: 5000 })));",
      "const saved = JSON.stringify({ timeout: 5100 }); axios.get(url, JSON.parse(saved));",
      "axios.get(url, JSON.parse(JSON.stringify({ timeout: 5200 }, undefined, 2)));",
      "const data = JSON.stringify({ timeout: 5300 }); axios.get(url, JSON.parse(data, undefined));",
      'axios.get(url, JSON.parse(JSON.stringify({ timeout: 5400 }, ["headers"])));',
      'axios.get(url, JSON.parse(JSON.stringify({ timeout: 5500 }), (key, value) => key === "timeout" ? undefined : value));',
      'function send(undefined = ["headers"]) { axios.get(url, JSON.parse(JSON.stringify({ timeout: 5600 }, undefined))); }',
      '{ const undefined = (key, value) => key === "timeout" ? 0 : value; axios.get(url, JSON.parse(JSON.stringify({ timeout: 5700 }), undefined)); }',
    ].join("\n"),
  );
  write("src/consumed.ts", "const opts = { timeoutMs: 1800 }; inspect(opts); api.request(opts);");
  write("src/constructor.ts", "new GatewayClient({ timeoutMs: 1900 });");
  write(
    "src/overridden.ts",
    "const defaults = { timeoutMs: 1000 }; request({ ...defaults, timeoutMs: cfg.timeoutMs ?? defaults.timeoutMs });",
  );
  write(
    "src/shared-override.ts",
    "const configured = { timeoutMs: cfg.timeoutMs }; request(flag ? configured : { timeoutMs: 1000, ...configured });",
  );
  write("src/reused.ts", "const defaults = { timeoutMs: 2100 }; axios.get(url, defaults);");
  write("src/spread.ts", "const options = { timeoutMs: 5000 }; request({ ...options, signal });");
  write("src/conditional.ts", "request(interactive ? { timeoutMs: 1400 } : { timeoutMs: 1500 });");
  write("src/fixed-options.ts", "const options = { timeoutMs: 1200 }; request(options);");
  write(
    "src/local-options.ts",
    "function send() { const options = { timeoutMs: 1300 }; return request(options); }",
  );
  write(
    "src/frozen.ts",
    [
      "const defaults = Object.freeze({ timeoutMs: 1000 });",
      "request({ timeoutMs: cfg.timeoutMs ?? defaults.timeoutMs });",
      "const options = Object.freeze({ timeoutMs: 1600 });",
      "request(options);",
      "request(Object.freeze({ timeoutMs: 1700 }));",
    ].join("\n"),
  );
  write("apps/ios/Client.swift", "request.timeoutInterval = 42");
  write("apps/android/Client.kt", "withTimeout(2_000L) { fetch() }");
  write("apps/linux/worker.py", "request(url, timeout=3)");
  write("crates/client/src/request.rs", "client.timeout(Duration::from_secs(8))");
  write("scripts/download.sh", "curl --max-time 60 example.test");
  write("apps/android/Other.kt", "withTimeout(settings.timeoutMs ?: 5000) { fetch() }");
  write(
    "src/extra.ts",
    "const timeoutSeconds = 30; request({ timeoutSeconds });\nraceWithTimeout(work, 200, fail);\nwithTimeout(job, 5000); socket.setTimeout(8000);",
  );
  const finalAdvice: string[] = [];
  expect(
    findNewFixedTimeouts(root, ["--base", "HEAD"], (message) => finalAdvice.push(message)),
  ).toEqual([
    "src/reused.ts:1 fixed timeoutMs: 2100",
    "apps/android/Client.kt:1 fixed withTimeout(2_000L",
    "apps/ios/Client.swift:1 fixed timeoutInterval = 42",
    "apps/linux/worker.py:1 fixed timeout=3",
    "crates/client/src/request.rs:1 fixed timeout(Duration::from_secs(8",
    "scripts/download.sh:1 fixed --max-time 60",
    "src/array.ts:1 fixed timeoutMs: 3300",
    "src/axios.ts:1 fixed timeout: 5000",
    "src/browser.ts:1 fixed timeout: 9000",
    "src/browser.ts:2 fixed timeout: 5000",
    "src/browser.ts:4 fixed timeout: 5000",
    "src/browser.ts:5 fixed timeout: 6000",
    "src/conditional.ts:1 fixed timeoutMs: 1400",
    "src/conditional.ts:1 fixed timeoutMs: 1500",
    "src/constructor.ts:1 fixed timeoutMs: 1900",
    "src/consumed.ts:1 fixed timeoutMs: 1800",
    "src/entries.ts:1 fixed timeoutMs: 2400",
    "src/extra.ts:1 fixed timeoutSeconds: 30",
    "src/extra.ts:2 fixed raceWithTimeout: 200",
    "src/extra.ts:3 fixed withTimeout: 5000",
    "src/extra.ts:3 fixed socket.setTimeout: 8000",
    "src/filtered.ts:1 fixed timeoutMs: 2600",
    "src/fixed-options.ts:1 fixed timeoutMs: 1200",
    "src/frozen.ts:3 fixed timeoutMs: 1600",
    "src/frozen.ts:5 fixed timeoutMs: 1700",
    "src/kept.ts:1 fixed timeoutMs: 2900",
    "src/kept.ts:2 fixed timeoutMs: 3100",
    "src/local-options.ts:1 fixed timeoutMs: 1300",
    "src/partial.ts:1 fixed timeoutMs: 3500",
    "src/partial.ts:2 fixed timeoutMs: 3600",
    "src/removed.ts:3 fixed timeoutMs: 2800",
    "src/roundtrip.ts:1 fixed timeoutMs: 2500",
    "src/sdk.ts:1 fixed timeout: 5000",
    "src/sdk.ts:1 fixed timeout: 30000",
    "src/serialized.ts:1 fixed timeout: 5000",
    "src/serialized.ts:2 fixed timeout: 5100",
    "src/serialized.ts:3 fixed timeout: 5200",
    "src/serialized.ts:4 fixed timeout: 5300",
    "src/spread.ts:1 fixed timeoutMs: 5000",
    "src/tuples.ts:1 fixed timeoutMs: 3700",
    "src/tuples.ts:3 fixed timeoutMs: 3900",
  ]);
  expect(finalAdvice.filter((message) => message.startsWith("src/serialized.ts:"))).toEqual([
    "src/serialized.ts:5 fixed timeout: 5400",
    "src/serialized.ts:6 fixed timeout: 5500",
    "src/serialized.ts:7 fixed timeout: 5600",
    "src/serialized.ts:8 fixed timeout: 5700",
  ]);
});
