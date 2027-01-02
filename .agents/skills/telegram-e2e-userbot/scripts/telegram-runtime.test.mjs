import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createTelegramRuntimeEnvironment,
  prepareTelegramRuntime,
  telegramDriverResult,
} from "./telegram-runtime.mjs";

test("a failed driver cannot report success or disclose malformed output", () => {
  const failure = { status: 1, timedOut: false, stdout: '{"ok":true}' };
  assert.throws(() => telegramDriverResult(failure, "failed"), /failed/u);
  assert.throws(
    () => telegramDriverResult({ ...failure, status: 0, timedOut: true }, "timeout"),
    /timeout/u,
  );
  assert.throws(() => telegramDriverResult({ ...failure, stdout: "private" }, "failed"), {
    message: "failed: invalid driver output",
  });
  assert.deepEqual(telegramDriverResult({ ...failure, stdout: '{"ok":false}' }, "failed"), {
    ok: false,
  });
});

test("an aborted preflight never runs discovery", async () => {
  const reason = new Error("lease cancelled");
  await assert.rejects(prepareTelegramRuntime(AbortSignal.abort(reason)), (err) => err === reason);
});

test("the offline probe and detached worker share a directory and receive no broker environment", (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tg-probe-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const scripts = path.join(root, "scripts");
  fs.mkdirSync(scripts);
  const probe = path.join(scripts, "telegram-tdlib.mjs");
  fs.writeFileSync(
    probe,
    `
 import assert from "node:assert/strict";
 assert.equal(process.env.OPENCLAW_QA_CONVEX_SECRET_CI,undefined);
 assert.deepEqual(process.argv.slice(2),["--json"]);
 if (["linux","darwin"].includes(process.platform)) {
   const key=process.platform==="darwin"?"DYLD_LIBRARY_PATH":"LD_LIBRARY_PATH";
   const search = process.platform==="darwin" ? ${JSON.stringify(scripts)} + ":/synthetic/libs" : "/synthetic/libs";
   assert.equal(process.env[key],process.env.TELEGRAM_USER_DRIVER_TDLIB_PATH ? search : undefined);
 }
 console.log(JSON.stringify({path:process.env.TELEGRAM_USER_DRIVER_TDLIB_PATH || process.execPath,version:"1.8.71"}));`,
  );
  const run = (extra = {}) =>
    spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
 import { prepareTelegramRuntime, USER_DRIVER_PATH } from ${JSON.stringify(new URL("./telegram-runtime.mjs", import.meta.url))};
 import { sanitizeChildEnvironment } from ${JSON.stringify(new URL("./run-mock-sut-user-e2e.mjs", import.meta.url))};
 import assert from "node:assert/strict";
 const env={ ...sanitizeChildEnvironment(), ...await prepareTelegramRuntime() };
 const custom=Boolean(process.env.TELEGRAM_USER_DRIVER_TDLIB_PATH);
 assert.equal(env.DYLD_LIBRARY_PATH,custom && process.platform==="darwin" ? ${JSON.stringify(scripts)} + ":/synthetic/libs" : undefined);
 assert.equal(env.LD_LIBRARY_PATH,custom && process.platform==="linux" ? "/synthetic/libs" : undefined);
 console.log(USER_DRIVER_PATH,env.TELEGRAM_USER_DRIVER_TDLIB_PATH);`,
      ],
      {
        env: {
          ...process.env,
          HOME: root,
          LD_LIBRARY_PATH: "/synthetic/libs",
          DYLD_LIBRARY_PATH: "/synthetic/libs",
          TELEGRAM_E2E_SKILL_DIR: root,
          OPENCLAW_QA_CONVEX_SECRET_CI: "synthetic",
          ...extra,
        },
        encoding: "utf8",
      },
    );
  const ready = run();
  assert.equal(ready.status, 0, ready.stderr);
  const driver = path.join(scripts, "user-driver.mjs");
  assert.equal(ready.stdout.trim(), driver + " " + process.execPath);
  const explicit = run({ TELEGRAM_USER_DRIVER_TDLIB_PATH: probe });
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(explicit.stdout.trim(), driver + " " + probe);
  if (process.platform !== "win32") {
    assert.match(run({ PATH: scripts }).stderr, /Install tar/u);
  }
  fs.writeFileSync(probe, 'throw new Error("private details");');
  const failed = run();
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /npm ci --include=optional --ignore-scripts/u);
  assert.doesNotMatch(failed.stderr, /private details/u);
});

test("the private runtime needs no interpreter or host library cache", (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tg-env-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = createTelegramRuntimeEnvironment(root, {
    HOME: root,
    PATH: "",
    TELEGRAM_USER_DRIVER_TDLIB_PATH: "unsupported",
  });
  for (const [key, dir] of Object.entries(env)) {
    assert.doesNotMatch(key, /^(UV_|PYTHON|TELEGRAM_USER_DRIVER_TDLIB_)/u);
    assert.equal(path.relative(root, dir).split(path.sep)[0], "runtime");
    assert.equal(fs.statSync(dir).isDirectory(), true);
  }
});

test("preflight selects a local TDLib path without importing restored credentials", (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tg-local-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, "operator");
  fs.mkdirSync(home);
  const env = { HOME: home, TELEGRAM_USER_DRIVER_STATE_DIR: home };
  const resolve = (overrides = {}) =>
    createTelegramRuntimeEnvironment(path.join(root, "restored"), { ...env, ...overrides })
      .TELEGRAM_USER_DRIVER_TDLIB_PATH;
  const saved = path.join(home, "saved.so");
  const explicit = path.join(home, "explicit.so");
  fs.writeFileSync(saved, "");
  fs.writeFileSync(explicit, "");
  fs.writeFileSync(
    path.join(home, "config.local.json"),
    JSON.stringify({ tdlibPath: "~/saved.so" }),
  );
  assert.equal(resolve(), saved);
  assert.equal(resolve({ TELEGRAM_USER_DRIVER_TDLIB_PATH: "" }), saved);
  const choice = {
    TELEGRAM_USER_DRIVER_TDLIB_PATH: "~/explicit.so",
    LD_LIBRARY_PATH: "/local/linux",
    DYLD_LIBRARY_PATH: "/local/mac",
  };
  const worker = createTelegramRuntimeEnvironment(path.join(root, "restored"), {
    ...env,
    ...choice,
  });
  assert.equal(
    worker.LD_LIBRARY_PATH,
    process.platform === "linux" ? choice.LD_LIBRARY_PATH : undefined,
  );
  assert.equal(
    worker.DYLD_LIBRARY_PATH,
    process.platform === "darwin" ? home + path.delimiter + choice.DYLD_LIBRARY_PATH : undefined,
  );
  assert.equal(resolve(choice), explicit);
  if (process.platform === "darwin") {
    const dir = path.join(home, "build:local");
    fs.mkdirSync(dir);
    const library = path.join(dir, "libtdjson.dylib");
    fs.writeFileSync(library, "");
    assert.throws(
      () => resolve({ ...choice, TELEGRAM_USER_DRIVER_TDLIB_PATH: library }),
      /colon.*DYLD_LIBRARY_PATH/u,
    );
    assert.equal(resolve({ TELEGRAM_USER_DRIVER_TDLIB_PATH: library }), library);
  }
  for (const key of ["TELEGRAM_PROOF_PARENT_PID", "TELEGRAM_PROOF_AUTHORITY_FILE"]) {
    const pinned = createTelegramRuntimeEnvironment(path.join(root, "restored"), {
      ...env,
      ...choice,
      [key]: "proof",
    });
    assert.equal(pinned.TELEGRAM_USER_DRIVER_TDLIB_PATH, undefined);
    assert.equal(pinned.LD_LIBRARY_PATH, undefined);
    assert.equal(pinned.DYLD_LIBRARY_PATH, undefined);
  }
  assert.throws(() => resolve({ TELEGRAM_USER_DRIVER_TDLIB_PATH: home }), /regular TDLib/u);
  if (["darwin", "linux"].includes(process.platform) && ["arm64", "x64"].includes(process.arch)) {
    const cacheRoot = path.join(home, "cache");
    const spec =
      process.platform === "linux" ? `linux-${process.arch}-glibc` : `darwin-${process.arch}`;
    const lock = JSON.parse(
      fs.readFileSync(new URL("../runtime/package-lock.json", import.meta.url), "utf8"),
    );
    const digest = lock.packages[`node_modules/@prebuilt-tdlib/${spec}`].integrity;
    const key = Buffer.from(digest.split("-")[1], "base64").toString("hex").slice(0, 16);
    const cached = path.join(
      cacheRoot,
      key,
      "package",
      process.platform === "linux" ? "libtdjson.so" : "libtdjson.dylib",
    );
    fs.mkdirSync(path.dirname(cached), { recursive: true });
    fs.writeFileSync(cached, "");
    const original = fs.statSync(cached);
    const readOnly = { TELEGRAM_USER_DRIVER_TDLIB_READ_CACHE_DIR: "~/cache" };
    assert.equal(resolve(readOnly), cached);
    assert.equal(resolve({ ...choice, ...readOnly }), explicit);
    assert.equal(resolve({ TELEGRAM_USER_DRIVER_TDLIB_CACHE_DIR: cacheRoot }), saved);
    fs.unlinkSync(saved);
    assert.equal(resolve({ TELEGRAM_USER_DRIVER_TDLIB_CACHE_DIR: cacheRoot }), cached);
    assert.equal(fs.statSync(cached).mtimeMs, original.mtimeMs);
  }
});

test("the private HOME still finds the host's installed Playwright browsers", (context) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "telegram-browsers-"));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const hostEnv = { HOME: path.join(root, "host"), PATH: root };
  const browsers = path.join(
    hostEnv.HOME,
    process.platform === "darwin" ? "Library/Caches" : ".cache",
    "ms-playwright",
  );
  const resolve = (env) => createTelegramRuntimeEnvironment(root, env).PLAYWRIGHT_BROWSERS_PATH;
  assert.equal(resolve(hostEnv), undefined);
  fs.mkdirSync(browsers, { recursive: true });
  assert.equal(resolve(hostEnv), browsers);
  for (const key of [
    "PLAYWRIGHT_BROWSERS_PATH",
    "npm_config_playwright_browsers_path",
    "npm_package_config_playwright_browsers_path",
  ]) {
    assert.equal(resolve({ ...hostEnv, [key]: "/opt/qa/chromium" }), undefined, key);
  }
});
