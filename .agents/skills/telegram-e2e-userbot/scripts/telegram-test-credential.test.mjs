import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { credentialFixture, packCredential } from "./credential.test-support.mjs";
import { resumeQaLease } from "./qa-credential-lease.mjs";
import { runCommand, runTelegramTestScenario } from "./run-mock-sut-user-e2e.mjs";
import {
  acquireTelegramTestCredential,
  parseTelegramTestCredential,
  restoreTelegramTestCredential,
} from "./telegram-test-credential.mjs";
import { checkTelegramTestCredential } from "./telegram-test-doctor.mjs";

const brokerEnv = {
  OPENCLAW_QA_CONVEX_SITE_URL: "https://broker.example.test",
  OPENCLAW_QA_CONVEX_SECRET_CI: "ci-secret",
};
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
function makeCredential(context) {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "tg-test-credential-fixture-"));
  context.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  return { fixture, ...credentialFixture(fixture) };
}

test(
  "the prepared driver restores the lease without discovering a host interpreter",
  { skip: process.platform === "win32" },
  (context) => {
    const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "tg-prepared-"));
    context.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
    fs.mkdirSync(path.join(fixture, "prepared"));
    const marker = path.join(fixture, "uv");
    fs.writeFileSync(marker, '#!/bin/sh\n: > "$0.called"\nexit 1\n', { mode: 0o700 });
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
 import {credentialFixture} from ${JSON.stringify(new URL("./credential.test-support.mjs", import.meta.url))};
 import {restorePreparedTelegramTestCredential} from ${JSON.stringify(new URL("./telegram-test-credential.mjs", import.meta.url))};
 const {payload}=credentialFixture(process.argv[1]);
 const {driverEnv}=restorePreparedTelegramTestCredential(payload,process.argv[2]);
 console.log(JSON.stringify(driverEnv));
 `,
        path.join(fixture, "prepared"),
        path.join(fixture, "state"),
      ],
      {
        encoding: "utf8",
        env: { ...process.env, PATH: fixture + path.delimiter + process.env.PATH },
      },
    );
    assert.equal(child.status, 0, child.stderr);
    assert.equal(fs.existsSync(marker + ".called"), false);
    const env = JSON.parse(child.stdout);
    assert.equal(env.TELEGRAM_USER_DRIVER_SUT_ID, "100");
    assert.equal(env.TELEGRAM_USER_DRIVER_STATE_DIR, path.join(fixture, "state", "user-driver"));
    assert.equal(fs.statSync(env.HOME).mode & 0o777, 0o700);
    assert(!Object.keys(env).some((key) => /^(UV_|PYTHON)/u.test(key)));
  },
);

test("leased configuration cannot choose a native library", (context) => {
  const { fixture, payload, hostEnv } = makeCredential(context);
  const config = path.join(fixture, "config.local.json");
  const original = readJson(config);
  fs.writeFileSync(config, JSON.stringify({ ...original, tdlibPath: process.execPath }));
  const restored = restoreTelegramTestCredential(
    { ...payload, ...packCredential(fixture) },
    path.join(fixture, "state"),
    hostEnv,
  );
  assert.deepEqual(readJson(path.join(restored.userDriverDir, "config.local.json")), original);
  assert.equal(restored.driverEnv.TELEGRAM_USER_DRIVER_TDLIB_PATH, undefined);
  assert.equal(readJson(config).tdlibPath, process.execPath);
});

test("validates and restores one isolated Test Server credential", (context) => {
  const { fixture, payload, hostEnv } = makeCredential(context);
  const stateRoot = path.join(fixture, "restored");
  const restored = restoreTelegramTestCredential(payload, stateRoot, hostEnv);
  assert.equal(restored.groupId, "-1001");
  assert.equal(
    restored.driverEnv.TELEGRAM_USER_DRIVER_STATE_DIR,
    path.join(stateRoot, "user-driver"),
  );
  assert.equal(restored.driverEnv.TELEGRAM_USER_DRIVER_SUT_ID, payload.sutBotId);
  assert.equal(restored.driverEnv.TELEGRAM_USER_DRIVER_SUT_USERNAME, payload.sutUsername);
  assert.equal(restored.driverEnv.TELEGRAM_E2E_STATE_DIR, stateRoot);
  assert.equal(Object.hasOwn(restored.driverEnv, "TELEGRAM_E2E_SUT_BOT_TOKEN"), false);
  assert.equal(JSON.stringify(restored.driverEnv).includes(payload.sutToken), false);
  for (const key of [
    "HOME",
    "OPENCLAW_HOME",
    "TMPDIR",
    "TMP",
    "TEMP",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
    "NODE_COMPILE_CACHE",
  ]) {
    const directory = restored.driverEnv[key];
    assert.equal(typeof directory, "string", `${key} must be runner-owned`);
    assert.equal(
      path.relative(stateRoot, directory).startsWith(".."),
      false,
      `${key} escaped state`,
    );
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  }
  for (const directory of [stateRoot, restored.userDriverDir]) {
    assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
  }
  assert.equal(fs.statSync(path.join(stateRoot, "credentials.local.json")).mode & 0o777, 0o600);
  assert.equal(
    readJson(path.join(stateRoot, "credentials.local.json")).sutBotToken,
    payload.sutToken,
  );
  assert.equal(fs.existsSync(path.join(stateRoot, "user-driver", "db", "td_test.binlog")), true);
});

test(
  "scenario readiness runs the native Node driver setup with shared temp ancestors confined",
  {
    skip: process.platform !== "darwin",
  },
  async (context) => {
    const { payload } = makeCredential(context);
    const root = fs.mkdtempSync("/private/tmp/telegram-readiness-test-");
    context.after(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });
    const restored = restoreTelegramTestCredential(payload, path.join(root, "state"));
    const script = `
      import {restoredTelegramUser} from ${JSON.stringify(new URL("./telegram-user.mjs", import.meta.url))};
      const user=restoredTelegramUser(process.env);
      console.log(JSON.stringify({ok:true,authorized:true,testDc:user.config.testDc,tdlibVersion:"1.8.71",user:{id:42}}));
    `;

    const policy = path.join(root, "isolation.sb");
    fs.writeFileSync(
      policy,
      `(version 1)
(allow default)
(deny network*)
(deny file-write*)
(allow file-write* (subpath ${JSON.stringify(root)}))
(deny file-read* (require-all (subpath "/private/tmp") (require-not (subpath ${JSON.stringify(root)}))))
`,
    );
    let releases = 0;
    let driven = false;
    const credential = {
      ...restored,
      driverEnv: restored.driverEnv,
      assertLeaseHealthy() {},
      whenLeaseUnhealthy: new Promise(() => {}),
      async release() {
        releases++;
        fs.rmSync(restored.stateRoot, { recursive: true });
      },
    };
    await runTelegramTestScenario({
      args: { dm: true },
      acquireCredential: async () => credential,
      checkCredential: (leasedCredential) =>
        checkTelegramTestCredential({
          credential: leasedCredential,
          dm: true,
          runCommandImpl: (command, args, options) =>
            runCommand(
              "/usr/bin/sandbox-exec",
              ["-f", policy, command, "--input-type=module", "-e", script, "--", ...args.slice(1)],
              options,
            ),
          fetchImpl: async () =>
            Response.json({ ok: true, result: { id: 100, username: "sut_bot" } }),
        }),
      driveScenario: async () => {
        driven = true;
      },
    });
    assert.equal(driven, true);
    assert.equal(releases, 1);
    assert.equal(fs.existsSync(restored.stateRoot), false);
  },
);

test("rejects an archive hash mismatch and production credentials", (context) => {
  const { fixture, payload } = makeCredential(context);
  assert.throws(
    () =>
      restoreTelegramTestCredential(
        { ...payload, tdlibArchiveSha256: "0".repeat(64) },
        path.join(fixture, "bad"),
      ),
    /hash mismatch/u,
  );
  assert.throws(
    () => parseTelegramTestCredential({ ...payload, environment: "production" }),
    /unsupported schema or environment/u,
  );
});

test(
  "rejects symbolic links in a leased TDLib archive",
  { skip: process.platform === "win32" },
  (context) => {
    const { fixture, payload } = makeCredential(context);
    fs.rmSync(path.join(fixture, "db", "td_test.binlog"));
    fs.symlinkSync("../config.local.json", path.join(fixture, "db", "td_test.binlog"));
    const archive = packCredential(fixture, "db/td_test.binlog", "linked-session.tgz");
    assert.throws(
      () =>
        restoreTelegramTestCredential(
          {
            ...payload,
            ...archive,
          },
          path.join(fixture, "linked-restored"),
        ),
      /unexpected layout/u,
    );
  },
);

test("preflight failure or cancellation does not acquire a lease", async (context) => {
  let calls = 0;
  context.mock.method(globalThis, "fetch", async () => {
    calls++;
    throw new Error("unexpected call");
  });
  const controller = new AbortController();
  await assert.rejects(
    acquireTelegramTestCredential({
      env: brokerEnv,
      prepareRuntime: async () => {
        throw new Error("runtime missing");
      },
    }),
    /runtime missing/u,
  );
  await assert.rejects(
    acquireTelegramTestCredential({
      env: brokerEnv,
      signal: controller.signal,
      prepareRuntime: async () => controller.abort(new Error("cancelled")),
    }),
    /cancelled/u,
  );
  assert.equal(calls, 0);
});
test("removes restored Convex state before releasing the lease", async (context) => {
  const { payload, hostEnv } = makeCredential(context);
  let stateRoot = undefined;
  let releaseObservedStateRemoved = false;
  context.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).endsWith("/acquire")) {
      return Response.json({
        status: "ok",
        credentialId: "credential-1",
        leaseToken: "lease-token-1",
        payload,
      });
    }
    if (String(url).endsWith("/release")) {
      releaseObservedStateRemoved = stateRoot !== undefined && !fs.existsSync(stateRoot);
    }
    return Response.json({ status: "ok" });
  });

  const credential = await acquireTelegramTestCredential({
    prepareRuntime: async (_, host) => {
      assert.equal(host, hostEnv);
      return { TELEGRAM_USER_DRIVER_TDLIB_PATH: process.execPath };
    },
    hostEnv,
    env: brokerEnv,
    publishedUpgradeRunId: "upgrade-123456abcdef",
  });
  stateRoot = credential.stateRoot;
  assert.equal(credential.driverEnv.TELEGRAM_USER_DRIVER_TDLIB_PATH, process.execPath);
  const receipt = path.join(path.dirname(stateRoot), "lease.json");
  const recovery = readJson(receipt);
  assert.equal(recovery.publishedUpgrade, true);
  assert.equal(recovery.publishedUpgradeRunId, "upgrade-123456abcdef");
  assert.deepEqual(recovery.publishedUpgradeIdentity, {
    sutBotId: payload.sutBotId,
    testerUserId: payload.testerUserId,
  });
  assert.equal(recovery.identity.credentialId, "credential-1");
  assert.equal(recovery.identity.leaseToken, "lease-token-1");
  assert.equal(fs.statSync(receipt).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(stateRoot), true);
  await credential.release();
  assert.equal(releaseObservedStateRemoved, true);
  assert.equal(fs.existsSync(receipt), false);
});

test("failed broker release retains only the private handle for same-owner recovery", async (context) => {
  const { payload, hostEnv } = makeCredential(context);
  const env = brokerEnv;
  let failRelease = true;
  let acquisitions = 0;
  let leaseDir = undefined;
  context.after(() => {
    if (leaseDir) {
      fs.rmSync(leaseDir, { recursive: true, force: true });
    }
  });
  context.mock.method(globalThis, "fetch", async (url) => {
    if (String(url).endsWith("/acquire")) {
      acquisitions += 1;
      return Response.json({
        status: "ok",
        credentialId: "retained-credential",
        leaseToken: "retained-token",
        payload,
      });
    }
    if (String(url).endsWith("/release") && failRelease) {
      return Response.json(
        { status: "error", code: "TEMPORARY_FAILURE", message: "release unavailable" },
        { status: 503 },
      );
    }
    return Response.json({ status: "ok" });
  });

  const credential = await acquireTelegramTestCredential({
    env,
    hostEnv,
    prepareRuntime: async () => {},
  });
  leaseDir = path.dirname(credential.stateRoot);
  const first = credential.release();
  const second = credential.release();
  const failure = await first.catch((error) => error);
  assert.match(failure.message, /TEMPORARY_FAILURE/);
  await assert.rejects(second, (error) => error === failure);
  await assert.rejects(credential.release(), (error) => error === failure);
  assert.equal(
    fs.existsSync(credential.stateRoot),
    false,
    "credential material must be removed before release",
  );
  const recovery = readJson(path.join(leaseDir, "lease.json"));
  failRelease = false;
  const held = await resumeQaLease({ recovery, env });
  assert.equal(held.credentialId, "retained-credential");
  await held.release();
  assert.equal(acquisitions, 1);
});

test("validates optional forum and distinct participant fixtures without echoing private fields", () => {
  const base = {
    schemaVersion: 1,
    environment: "test",
    groupId: "-1001",
    sutToken: "synthetic-token",
    sutUsername: "sut_bot",
    sutBotId: "200",
    testerUserId: "100",
    tdlibArchiveBase64: "YQ==",
    tdlibArchiveSha256: "a".repeat(64),
    tdlibVersion: "1.8.67",
  };
  const second = {
    alias: "second",
    testerUserId: "101",
    tdlibArchiveBase64: "Yg==",
    tdlibArchiveSha256: "b".repeat(64),
    tdlibVersion: "1.8.67",
  };
  assert.deepEqual(
    parseTelegramTestCredential({
      ...base,
      forumGroupId: "-1002",
      forumTopicId: 42,
      participants: [second],
    }).participants,
    [second],
  );
  for (const patch of [
    { participants: [second, second] },
    { participants: [{ ...second, testerUserId: "100" }] },
    { participants: [{ ...second, alias: "primary" }] },
    { participants: [{ ...second, tdlibArchiveBase64: "private-invalid-value" }] },
    { participants: [{ ...second, tdlibArchiveSha256: "private-invalid-value" }] },
    { forumGroupId: "1002" },
    { forumTopicId: 0 },
  ]) {
    assert.throws(
      () => parseTelegramTestCredential({ ...base, ...patch }),
      (error) => {
        assert.equal(error.message.includes("private-invalid-value"), false);
        assert.equal(error.message.includes(base.sutToken), false);
        return true;
      },
    );
  }
});
