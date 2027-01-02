import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { credentialFixture } from "./credential.test-support.mjs";
import { restoreTelegramTestCredential } from "./telegram-test-credential.mjs";

function restoreCredential(root, directory) {
  const { payload, hostEnv } = credentialFixture(path.join(root, "archive-source"), "db");
  const previousUmask = process.umask(0o022);
  try {
    return restoreTelegramTestCredential(payload, path.join(directory, "state"), hostEnv);
  } finally {
    process.umask(previousUmask);
  }
}

async function fixture(context, upgrade = false) {
  const root = fs.mkdtempSync(
    path.join(
      os.tmpdir(),
      upgrade ? "openclaw-telegram-published-upgrade-" : "telegram-recovery-test-",
    ),
  );
  const temp = path.join(root, "tmp");
  fs.mkdirSync(temp, { mode: 0o700 });
  const directory = fs.mkdtempSync(path.join(temp, "openclaw-tg-test-credential-"));
  const receipt = path.join(directory, "lease.json");
  const identity = {
    kind: "telegram-test-userbot",
    credentialId: "owned",
    ownerId: "test-owner",
    actorRole: "ci",
    leaseToken: "synthetic",
  };
  fs.writeFileSync(
    receipt,
    JSON.stringify({
      identity,
      leaseTtlMs: 1200000,
      heartbeatIntervalMs: 30000,
    }),
    { mode: 0o600 },
  );
  const methods = [];
  const stateAtRelease = [];
  let rejectRelease = false;
  let rejected = false;
  let liveLeaseToken = identity.leaseToken;
  fs.mkdirSync(path.join(root, "scripts"));
  fs.writeFileSync(
    path.join(root, "scripts", "telegram-tdlib.mjs"),
    `import assert from "node:assert/strict";
    assert.equal(process.env.OPENCLAW_QA_CONVEX_SECRET_CI, undefined);
    assert.equal(process.env.TELEGRAM_USER_DRIVER_TDLIB_PATH, undefined);
    console.log(JSON.stringify({ path: process.execPath, version: "1.8.71" }));`,
  );
  const server = http.createServer(async (request, response) => {
    methods.push(request.url.split("/").at(-1));
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const matchingIdentity = Object.entries({ ...identity, leaseToken: liveLeaseToken }).every(
      ([key, value]) => body[key] === value,
    );
    const release = request.url.endsWith("/release");
    if (release) {
      stateAtRelease.push(fs.existsSync(path.join(directory, "state")));
    }
    const code =
      rejected || (release && rejectRelease)
        ? "LEASE_EXPIRED"
        : matchingIdentity
          ? undefined
          : "LEASE_NOT_OWNER";
    if (release) {
      rejectRelease = false;
    }
    response.writeHead(code ? 409 : 200, { "content-type": "application/json" });
    response.end(
      JSON.stringify(code ? { status: "error", code, message: code } : { status: "ok" }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => {
      server.close(resolve);
    });
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    temp,
    directory,
    receipt,
    methods,
    stateAtRelease,
    rejectNextRelease() {
      rejectRelease = true;
    },
    rejectLease() {
      rejected = true;
    },
    replaceLease() {
      liveLeaseToken = "replacement";
    },
    async run(target = directory, command = "release") {
      const child = spawn(
        process.execPath,
        [fileURLToPath(new URL("./telegram-test-recover.mjs", import.meta.url)), target, command],
        {
          env: {
            PATH: process.env.PATH,
            TELEGRAM_E2E_SKILL_DIR: root,
            TELEGRAM_USER_DRIVER_STATE_DIR: path.join(directory, "state", "user-driver"),
            HOME: root,
            TMPDIR: temp,
            OPENCLAW_QA_CONVEX_SITE_URL: `http://127.0.0.1:${server.address().port}`,
            OPENCLAW_QA_CONVEX_SECRET_CI: "synthetic",
            OPENCLAW_QA_ALLOW_INSECURE_HTTP: "1",
          },
        },
      );
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (data) => {
        stdout += data;
      });
      child.stderr.on("data", (data) => {
        stderr += data;
      });
      const [code] = await once(child, "close");
      return { code, stdout, stderr };
    },
  };
}

// A held lease heartbeats every 30 s, so a stalled host can add heartbeats before release.
function assertHeldLeaseCalls(methods, final) {
  const held = final ? methods.slice(0, -1) : methods;
  assert.ok(held.length > 0 && held.every((method) => method === "heartbeat"), methods.join(","));
  if (final) {
    assert.equal(methods.at(-1), final);
  }
}

test("release removes its receipt but preserves unknown sibling files", async (context) => {
  const f = await fixture(context);
  fs.writeFileSync(path.join(f.directory, "operator-notes"), "keep", { mode: 0o600 });
  const result = await f.run();
  assert.equal(
    fs.existsSync(path.join(f.directory, "operator-notes")),
    true,
    "unrelated files must survive broker release",
  );
  assert.equal(fs.readFileSync(path.join(f.directory, "operator-notes"), "utf8"), "keep");
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.existsSync(f.receipt), false);
  assertHeldLeaseCalls(f.methods, "release");
});

test("published upgrade broker release retries after confirmed fixture cleanup removed credential state", async (context) => {
  const f = await fixture(context);
  const original = JSON.parse(fs.readFileSync(f.receipt, "utf8"));
  fs.writeFileSync(f.receipt, JSON.stringify({ ...original, publishedUpgrade: true }));
  const result = await f.run(f.directory, "release");
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).leaseReleased, true);
  assertHeldLeaseCalls(f.methods, "release");
  assert.equal(fs.existsSync(f.receipt), false);
});

test("general cleanup cannot release a retained published upgrade lease", async (context) => {
  const f = await fixture(context);
  const restored = restoreCredential(f.root, f.directory);
  const recovery = JSON.parse(fs.readFileSync(f.receipt, "utf8"));
  fs.writeFileSync(f.receipt, JSON.stringify({ ...recovery, publishedUpgrade: true }));
  const result = await f.run(f.directory, "cleanup");
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /Reconcile the published upgrade/u);
  assert.deepEqual(f.methods, []);
  assert.equal(fs.existsSync(f.receipt), true);
  assert.equal(fs.existsSync(restored.userDriverDir), true);
});

function stageUpgrade(f, kind, { legacy = false } = {}) {
  const credential = restoreCredential(f.root, f.directory);
  const save = (name, value) =>
    fs.writeFileSync(path.join(f.root, name), JSON.stringify(value), { mode: 0o600 });
  const runId = "upgrade-123456abcdef";
  if (!legacy) {
    const recovery = JSON.parse(fs.readFileSync(f.receipt, "utf8"));
    fs.writeFileSync(
      f.receipt,
      JSON.stringify({
        ...recovery,
        publishedUpgrade: true,
        publishedUpgradeRunId: runId,
        publishedUpgradeIdentity: {
          testerUserId: credential.testerUserId,
          sutBotId: credential.sutBotId,
        },
      }),
    );
  }
  fs.rmSync(path.join(f.root, "scripts", "telegram-tdlib.mjs"));
  if (kind === "unstarted") {
    const cleanup = { ok: true, deleted: 0, reason: "fixture-never-started", runId };
    save("cleanup.json", cleanup);
    return { cleanup, save, credential };
  }
  const shared = kind === "shared";
  const spec = {
    owned: !shared,
    runId,
    chatId: "-1001",
    topicId: 3,
    eventsPath: path.join(f.root, "events.ndjson"),
    summaryPath: path.join(f.root, "summary.json"),
    userTexts: ["fixture"],
  };
  const record = {
    schemaVersion: 1,
    runId,
    environment: "test",
    chatId: -1001,
    topicId: 3,
    testerUserId: "42",
    sutBotId: "100",
    status: "deleted",
    pending: null,
    deletionReceipt: { "@type": "ok" },
  };
  save("fixture.json", spec);
  if (!shared) {
    save("owned-forum.json", record);
  } else {
    save("events.ndjson", {
      kind: "action",
      actionType: "send",
      status: "completed",
      messageId: 7,
      text: "fixture",
    });
    save("summary.json", { recordingComplete: true });
  }
  const cleanup = {
    ok: true,
    ...(legacy ? {} : { runId }),
    ...(shared
      ? { deleted: 1, permanentDeletionObserved: true, readback404: true }
      : { deleted: 0, groupDeleted: true }),
  };
  save("cleanup.json", cleanup);
  return { spec, record, cleanup, save, credential };
}

for (const kind of ["owned", "shared", "unstarted"]) {
  for (const legacy of kind === "unstarted" ? [false] : [false, true]) {
    test(`interrupted ${legacy ? "shipped" : "current"} ${kind} cleanup releases only the original upgrade lease`, async (context) => {
      const f = await fixture(context, true);
      const { cleanup, credential } = stageUpgrade(f, kind, { legacy });
      const result = await f.run(f.directory, "cleanup");
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {
        ok: true,
        publishedUpgradeCleanupConfirmed: true,
        leaseReleased: true,
      });
      assertHeldLeaseCalls(f.methods, "release");
      assert.deepEqual(f.stateAtRelease, [false]);
      assert.equal(fs.existsSync(credential.stateRoot), false);
      assert.equal(fs.existsSync(f.receipt), false);
      assert.deepEqual(
        JSON.parse(fs.readFileSync(path.join(f.root, "cleanup.json"), "utf8")),
        cleanup,
      );
    });
  }
}

for (const kind of ["owned", "shared", "unstarted"]) {
  test(`resumes partial state removal after confirmed ${kind} cleanup`, async (context) => {
    const f = await fixture(context, true);
    const { credential } = stageUpgrade(f, kind);
    if (kind !== "shared") {
      fs.unlinkSync(credential.credentialsPath);
    }
    if (kind !== "owned") {
      fs.rmSync(credential.userDriverDir, { recursive: true });
    }
    const result = await f.run(f.directory, "cleanup");
    assert.equal(result.code, 0, result.stderr);
    assertHeldLeaseCalls(f.methods, "release");
    assert.deepEqual(f.stateAtRelease, [false]);
    assert.equal(fs.existsSync(f.receipt), false);
  });
}

for (const [caseName, kind, change] of [
  [
    "conflicting retained identity",
    "shared",
    ({ credential }) =>
      fs.writeFileSync(
        credential.credentialsPath,
        JSON.stringify({ testerUserId: "43", sutBotId: "100" }),
      ),
  ],
  [
    "missing cleanup after partial removal",
    "owned",
    ({ credential }, f) => {
      fs.unlinkSync(credential.credentialsPath);
      fs.rmSync(credential.userDriverDir, { recursive: true });
      fs.unlinkSync(path.join(f.root, "cleanup.json"));
    },
  ],
  [
    "unrelated state after partial removal",
    "unstarted",
    ({ credential }) => {
      fs.rmSync(credential.userDriverDir, { recursive: true });
      fs.writeFileSync(path.join(credential.stateRoot, "unrelated"), "keep");
    },
  ],
  ["unexpected recorder", "unstarted", ({ save }) => save("events.ndjson", {})],
  ["unexpected ownership", "unstarted", ({ save }) => save("owned-forum.json", {})],
  [
    "wrong receipt",
    "unstarted",
    ({ save, cleanup }) => save("cleanup.json", { ...cleanup, runId: "upgrade-000000000000" }),
  ],
  [
    "prior run",
    "owned",
    ({ save, spec }) => save("fixture.json", { ...spec, runId: "upgrade-000000000000" }),
  ],
  ["missing proof", "owned", (_, f) => fs.unlinkSync(path.join(f.root, "cleanup.json"))],
  [
    "foreign tester",
    "owned",
    ({ save, record }) => save("owned-forum.json", { ...record, testerUserId: "43" }),
  ],
  [
    "pending deletion",
    "owned",
    ({ save, record }) => save("owned-forum.json", { ...record, pending: "deleteChat" }),
  ],
  ["unfinished receipt", "owned", ({ save }) => save("owned-forum.json.next", {})],
  [
    "second lease",
    "owned",
    (_, f) => fs.mkdtempSync(path.join(f.temp, "openclaw-tg-test-credential-")),
  ],
  [
    "retained failure",
    "shared",
    ({ save, cleanup }) => save("cleanup.json", { ...cleanup, retainedLease: true }),
  ],
  [
    "missing readback",
    "shared",
    ({ save, cleanup }) => save("cleanup.json", { ...cleanup, readback404: false }),
  ],
  [
    "unmatched count",
    "shared",
    ({ save, cleanup }) => save("cleanup.json", { ...cleanup, deleted: 2 }),
  ],
  [
    "uncertain send",
    "shared",
    ({ save }) =>
      save("events.ndjson", {
        kind: "action",
        actionType: "send",
        status: "failed",
        sendOutcome: "unknown",
      }),
  ],
  [
    "incomplete recording",
    "shared",
    ({ save }) => save("summary.json", { recordingComplete: false }),
  ],
]) {
  test(`preserves an interrupted published upgrade with ${String(caseName)}`, async (context) => {
    const f = await fixture(context, true);
    const data = stageUpgrade(f, kind, { legacy: caseName === "retained failure" });
    change(data, f);
    const result = await f.run(f.directory, "cleanup");
    assert.notEqual(result.code, 0);
    assert.equal(fs.existsSync(data.credential.stateRoot), true);
    assert.equal(fs.existsSync(f.receipt), true);
    assert.equal(f.methods.includes("release"), false);
  });
}

test("a replaced broker owner keeps confirmed upgrade state untouched", async (context) => {
  const f = await fixture(context, true);
  const { credential } = stageUpgrade(f, "owned");
  f.replaceLease();
  const result = await f.run(f.directory, "cleanup");
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /LEASE_NOT_OWNER/u);
  assert.equal(fs.existsSync(credential.stateRoot), true);
  assert.equal(fs.existsSync(f.receipt), true);
  assert.deepEqual(f.methods, ["heartbeat"]);
});

test("broker rejection after upgrade cleanup permits a broker-only retry", async (context) => {
  const f = await fixture(context, true);
  const { credential } = stageUpgrade(f, "shared");
  f.rejectNextRelease();
  const result = await f.run(f.directory, "cleanup");
  assert.notEqual(result.code, 0);
  assert.equal(fs.existsSync(credential.stateRoot), false);
  assert.equal(fs.existsSync(f.receipt), true);
  assertHeldLeaseCalls(f.methods, "release");
  f.methods.length = 0;
  const retry = await f.run();
  assert.equal(retry.code, 0, retry.stderr);
  assertHeldLeaseCalls(f.methods, "release");
  assert.deepEqual(f.stateAtRelease, [false, false]);
  assert.equal(fs.existsSync(f.receipt), false);
});

test("cleanup recovers a restored archive after TDLib and Node wrote ordinary modes", async (context) => {
  const f = await fixture(context);
  const restored = restoreCredential(f.root, f.directory);
  fs.writeFileSync(
    path.join(restored.userDriverDir, "owned-test-dm-topic.json"),
    JSON.stringify({ status: "mode-disabled", chatId: "100", forumTopicId: 777 }),
    { mode: 0o600 },
  );
  assert.equal(fs.statSync(path.join(restored.userDriverDir, "db")).mode & 0o777, 0o755);
  // TDLib 1.8.67 creates its database with the inherited umask (0644 under 022).
  const configPath = path.join(restored.userDriverDir, "config.local.json");
  const archived = {
    ...JSON.parse(fs.readFileSync(configPath, "utf8")),
    tdlibPath: path.join(f.root, "archived.so"),
  };
  fs.writeFileSync(archived.tdlibPath, "legacy-build");
  fs.writeFileSync(configPath, JSON.stringify(archived));
  const database = path.join(restored.userDriverDir, "db", "db_test.sqlite");
  fs.writeFileSync(database, "tdlib-database");
  fs.chmodSync(database, 0o644);
  const cache = path.join(restored.stateRoot, "runtime", "node-cache", "tool-created");
  fs.mkdirSync(cache);
  fs.chmodSync(cache, 0o755);
  fs.writeFileSync(path.join(cache, "CACHEDIR.TAG"), "ordinary cache metadata", { mode: 0o644 });
  fs.writeFileSync(
    path.join(f.root, "scripts", "user-driver.mjs"),
    `#!${process.execPath}
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
assert.equal(process.env.TELEGRAM_USER_DRIVER_TDLIB_PATH, process.execPath);
const command = ["status", "cleanup-dm-topic", "cleanup-forum", "cleanup-group"].find((name) => process.argv.includes(name));
assert.ok(command);
assert.equal(fs.readFileSync(path.join(process.env.TELEGRAM_USER_DRIVER_STATE_DIR, "db", "td_test.binlog"), "utf8"), "tdlib-session");
console.log(JSON.stringify({ ok: true, command }));
`,
    { mode: 0o700 },
  );
  const status = await f.run(f.directory, "status");
  assert.equal(status.code, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).command, "status");
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")), archived);
  const result = await f.run(f.directory, "cleanup");
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    ok: true,
    dmTopic: { ok: true, command: "cleanup-dm-topic" },
    forum: { ok: true, command: "cleanup-forum" },
    group: { ok: true, command: "cleanup-group" },
    leaseReleased: true,
  });
  assert.equal(fs.existsSync(f.directory), false);
  assertHeldLeaseCalls(f.methods, "release");
});

test("failed recovery probe preserves the database without starting a driver", async (context) => {
  const f = await fixture(context);
  const restored = restoreCredential(f.root, f.directory);
  fs.writeFileSync(
    path.join(f.root, "scripts", "telegram-tdlib.mjs"),
    'console.log(JSON.stringify({ path: "relative", version: "1.8.71" }));',
  );
  fs.writeFileSync(
    path.join(f.root, "scripts", "user-driver.mjs"),
    'throw new Error("unexpected driver");',
  );
  const result = await f.run(f.directory, "cleanup");
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /TDLib probe failed/u);
  assert.equal(fs.existsSync(restored.stateRoot), true);
  assert.equal(fs.existsSync(f.receipt), true);
  assertHeldLeaseCalls(f.methods);
});

test("an unconfirmed cleanup names its cause and keeps the lease", async (context) => {
  const f = await fixture(context);
  restoreCredential(f.root, f.directory);
  fs.writeFileSync(
    path.join(f.root, "scripts", "user-driver.mjs"),
    `#!${process.execPath}
if (process.argv.includes("cleanup-dm-topic")) {
  console.log(JSON.stringify({ ok: true, status: "not-created" }));
} else if (process.argv.includes("cleanup-forum")) {
  console.log(JSON.stringify({ ok: false, status: "uncertain-creation", error: "create failed (500)" }));
  process.exitCode=1;
} else {
  process.exit(1);
}
`,
    { mode: 0o700 },
  );
  const result = await f.run(f.directory, "cleanup");
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /recovery was not confirmed\. create failed \(500\)/u);
  assert.equal(fs.existsSync(f.receipt), true);
  assertHeldLeaseCalls(f.methods);
});

test("recovery accepts another spelling of the configured temporary root", async (context) => {
  const f = await fixture(context);
  const alias = path.join(f.root, "tmp-alias");
  fs.symlinkSync(f.temp, alias);
  const result = await f.run(path.join(alias, path.basename(f.directory)), "status");
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).leaseHealthy, true);
  assertHeldLeaseCalls(f.methods);
});

for (const layout of [
  "wrong-root",
  "linked-directory",
  "linked-receipt",
  "linked-state",
  "linked-db",
  "public-directory",
  "public-state",
  "public-user-driver",
  "public-runtime",
  "public-receipt",
]) {
  test(`recovery rejects ${layout} before broker access or deletion`, async (context) => {
    const f = await fixture(context);
    let target = f.directory;
    if (layout === "wrong-root") {
      target = path.join(f.root, path.basename(f.directory));
      fs.renameSync(f.directory, target);
    } else if (layout === "linked-directory") {
      target = path.join(f.temp, "openclaw-tg-test-credential-link");
      fs.symlinkSync(f.directory, target);
    } else if (layout === "linked-receipt") {
      const saved = path.join(f.root, "saved-receipt");
      fs.renameSync(f.receipt, saved);
      fs.symlinkSync(saved, f.receipt);
    } else if (layout === "linked-state") {
      fs.symlinkSync(f.root, path.join(f.directory, "state"));
    } else if (layout === "linked-db") {
      const restored = restoreCredential(f.root, f.directory);
      const db = path.join(restored.userDriverDir, "db");
      fs.renameSync(db, path.join(f.root, "saved-db"));
      fs.symlinkSync(path.join(f.root, "saved-db"), db);
    } else {
      const restored = restoreCredential(f.root, f.directory);
      const boundary = {
        "public-directory": f.directory,
        "public-state": restored.stateRoot,
        "public-user-driver": restored.userDriverDir,
        "public-runtime": path.join(restored.stateRoot, "runtime"),
        "public-receipt": f.receipt,
      }[layout];
      fs.chmodSync(boundary, layout === "public-receipt" ? 0o644 : 0o755);
    }
    const result = await f.run(target);
    assert.notEqual(result.code, 0);
    assert.equal(fs.existsSync(path.join(target, "lease.json")), true);
    assert.deepEqual(f.methods, []);
  });
}

test("expired recovery leaves its receipt and never releases a replacement", async (context) => {
  const f = await fixture(context);
  f.rejectLease();
  const result = await f.run();
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /LEASE_EXPIRED/);
  assert.equal(fs.existsSync(f.receipt), true);
  assert.deepEqual(f.methods, ["heartbeat"]);
});

test("a replaced lease cannot clean up retained credential state or release its new owner", async (context) => {
  const f = await fixture(context);
  const restored = restoreCredential(f.root, f.directory);
  f.replaceLease();
  const result = await f.run(f.directory, "cleanup");
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /LEASE_NOT_OWNER/);
  assert.equal(fs.existsSync(f.receipt), true);
  assert.equal(fs.existsSync(restored.stateRoot), true);
  assert.deepEqual(f.methods, ["heartbeat"]);
});

test("status revalidates a retained broker receipt after credential state was removed", async (context) => {
  const f = await fixture(context);
  const result = await f.run(f.directory, "status");
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    ok: true,
    leaseHealthy: true,
    credentialStatePresent: false,
    leaseReleased: false,
  });
  assert.equal(fs.existsSync(f.receipt), true);
  assertHeldLeaseCalls(f.methods);
});

test("failed fixture cleanup preserves both credential state and recovery receipt", async (context) => {
  const f = await fixture(context);
  const { stateRoot: state } = restoreCredential(f.root, f.directory);
  fs.writeFileSync(
    path.join(f.root, "scripts", "user-driver.mjs"),
    "console.error('unconfirmed group creation');process.exitCode=1;\n",
    { mode: 0o700 },
  );
  const result = await f.run(f.directory, "cleanup");
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /unconfirmed group creation/);
  assert.equal(fs.existsSync(f.receipt), true);
  assert.equal(fs.existsSync(state), true);
  assertHeldLeaseCalls(f.methods);
});
