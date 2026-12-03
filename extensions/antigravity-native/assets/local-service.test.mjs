import assert from "node:assert/strict";
import { once } from "node:events";
import {
  access,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { text as readStream } from "node:stream/consumers";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ownedChild } from "./local-service-process.mjs";
import { startLocalService } from "./local-service.mjs";

const owner = { agentId: "main", generation: "af2aea07-a094-4dea-9dfb-9d905f515206" };
const wrong = { ...owner, generation: "8d38ee00-bcd5-458d-b3fd-bea623ae3b70" };
const cursor = "476a7938-d38e-4e0a-ab94-e1f858ecd93f";
const models = [{ id: "fixture-model", label: "Synthetic model" }];
const settlement = { event: "openclaw_service_exit", ok: true };
const quoted = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const line = (value) => JSON.stringify(value) + "\n";
const available = process.platform === "linux" && Boolean(process.getuid?.());
const options = { timeout: 15_000, skip: !available };

async function eventually(fn) {
  const end = Date.now() + 2500;
  for (;;) {
    if (await fn()) {
      return;
    }
    if (Date.now() > end) {
      assert.fail("synthetic state did not settle");
    }
    await sleep(20);
  }
}

test(
  "native exit joins TERM-resistant orphans with and without a retained pipe",
  options,
  async (t) => {
    const cwd = await mkdtemp(join(tmpdir(), "agy-owner-"));
    t.after(() => rm(cwd, { recursive: true, force: true }));
    for (const [output, detached, status] of [
      ["inherit", false, 0],
      ["ignore", true, 7],
    ]) {
      const proc = ownedChild(
        process.execPath,
        [
          "-e",
          `const { spawn } = require("node:child_process");
        const { writeSync } = require("node:fs");
        process.stdin.once("data", (input) => {
          writeSync(3, JSON.stringify([process.cwd(), process.env, input.toString()]));
          const nested = spawn(process.execPath, ["-e", ${JSON.stringify(`
            process.on("SIGTERM", () => require("node:fs").writeFileSync("term", "received"));
            process.send("ready");
            process.disconnect();
            setTimeout(() => require("node:fs").writeFileSync("survived", "not cleaned"), 3000);
          `)}], { detached: ${detached}, stdio: ["ignore", ${JSON.stringify(output)}, "ignore", "ipc"] });
          nested.once("message", () => process.stdout.write(String(nested.pid), () => process.exit(${status})));
        });`,
        ],
        { cwd, env: { FIXTURE: output }, stdio: ["pipe", "pipe", "ignore", "pipe"] },
        AbortSignal.timeout(5000),
        () => assert.fail("the synthetic native process owner lost custody"),
      );
      try {
        await proc.spawned;
        proc.child.stdin.end("fixture input");
        const [stdout, fd3, exited] = await Promise.all([
          readStream(proc.child.stdout),
          readStream(proc.child.stdio[3]),
          proc.exited,
        ]);
        assert.equal(exited, status === 0);
        assert.deepEqual(JSON.parse(fd3), [cwd, { FIXTURE: output }, "fixture input"]);
        assert.equal(await readFile(join(cwd, "term"), "utf8"), "received");
        await rm(join(cwd, "term"));
        await assert.rejects(access(join(cwd, "survived")), { code: "ENOENT" });
        await assert.rejects(access("/proc/" + stdout), { code: "ENOENT" });
      } finally {
        await proc.dispose();
      }
    }
  },
);

test(
  "fatal process-owner loss reports refusal instead of terminating its caller",
  options,
  async () => {
    let losses = 0;
    const proc = ownedChild(
      process.execPath,
      ["-e", "setTimeout(() => {}, 600)"],
      { cwd: process.cwd(), env: {}, stdio: ["ignore", "ignore", "ignore"] },
      AbortSignal.timeout(5000),
      () => {
        losses += 1;
      },
    );
    await proc.spawned;
    assert.equal(proc.child.kill("SIGKILL"), true);
    assert.equal(await proc.exited, false);
    assert.equal(losses, 1);
  },
);

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "agy-svc-"));
  const state = join(root, "state");
  const runtime = join(root, "run");
  const path = relative(process.cwd(), join(runtime, "ctl"));
  const executable = join(root, "agy");
  const source = fileURLToPath(new URL("./service-native.fixture.mjs", import.meta.url));
  const profile = join(state, "profiles", owner.agentId, owner.generation);
  const home = join(profile, "home");
  await mkdir(state, { mode: 0o700 });
  await mkdir(runtime, { mode: 0o700 });
  await writeFile(
    executable,
    "#!/bin/sh\nexec " + quoted(process.execPath) + " " + quoted(source) + ' "$@"\n',
    { mode: 0o700 },
  );
  const sockets = new Set();
  const browserHomes = [];
  const browser = async (run, signal) => {
    browserHomes.push(run.attempt);
    let verification = false;
    const rfbPath = relative(process.cwd(), join(run.attempt, "fixture-rfb"));
    const viewers = new Set();
    const server = createServer((socket) => {
      socket.on("error", () => {});
      viewers.add(socket);
      socket.once("close", () => viewers.delete(socket));
      socket.write("RFB 003.008\n");
      socket.on("data", (chunk) => {
        if (chunk.toString() !== "synthetic operator input\n") {
          socket.destroy();
          return;
        }
        const marker = verification ? "verification-completed" : "viewer-confirmed";
        void writeFile(join(run.env.HOME, marker), "connected", { mode: 0o600 }).then(() => {
          socket.write("synthetic frame\n");
        });
      });
    });
    server.listen(rfbPath);
    await once(server, "listening");
    return {
      path: rfbPath,
      signal,
      openVerification: async (action) => {
        assert.equal(action, "https://accounts.google.com/verify?state=PRIVATE_FIXTURE");
        verification = true;
      },
      nativeEnv: {},
      dispose: async () => {
        for (const socket of viewers) {
          socket.destroy();
        }
        await new Promise((resolve) => {
          server.close(resolve);
        });
      },
    };
  };
  const start = () => startLocalService({ state, runtime, path, executable, browser });
  let service = await start();
  t.after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  assert.equal((await lstat(path)).mode & 0o777, 0o660);
  async function open(op, fields = {}, identity = owner) {
    const socket = createConnection({ path });
    socket.on("error", () => {});
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    const closed = once(socket, "close");
    await once(socket, "connect");
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    socket.write(line({ version: 1, op, ...identity, ...fields }));
    return {
      socket,
      closed,
      next: async () => (await lines.next()).value,
      json: async () => JSON.parse((await lines.next()).value),
      end: async () => {
        const frames = [];
        for await (const value of lines) {
          frames.push(JSON.parse(value));
        }
        return frames;
      },
    };
  }
  async function enroll() {
    const login = await open("login", { method: "oauth-personal" });
    assert.deepEqual(await login.json(), { ok: true });
    assert.deepEqual(await (await open("view", {}, { ...owner, agentId: "other" })).json(), {
      ok: false,
      error: "viewer-unavailable",
    });
    assert.deepEqual(await (await open("catalog")).json(), { ok: false, error: "busy" });
    const view = await open("view");
    assert.deepEqual(await view.json(), { ok: true });
    assert.equal(await view.next(), "RFB 003.008");
    view.socket.write("synthetic operator input\n");
    assert.equal(await view.next(), "synthetic frame");
    assert.deepEqual(await login.json(), { ok: true, models });
    assert.deepEqual(await (await open("catalog")).json(), { ok: true, models });
    await login.closed;
    await view.closed;
    assert.deepEqual(await (await open("view")).json(), { ok: false, error: "viewer-unavailable" });
  }
  return {
    open,
    enroll,
    home,
    profile,
    browserHomes,
    restart: async () => {
      await service.close();
      service = await start();
    },
  };
}

const turn = (model, extras = {}) => ({
  model,
  developerInstructions: "Current synthetic rule",
  toolNames: ["safe_tool"],
  bridge: { url: "http://127.0.0.1:54123/mcp", authorization: "Bearer " + "a".repeat(64) },
  ...extras,
});
const prompt = { event: "user", message: { content: "Synthetic prompt" } };

await test("pairs through terminal sign-in and rechecks without a viewer", options, async (t) => {
  const service = await fixture(t);
  const login = await service.open("login", { method: "terminal-login" });
  assert.deepEqual(await login.json(), {
    ok: true,
    url: "https://accounts.google.com/o/oauth2/auth?state=FIXTURE",
  });
  assert.deepEqual(await (await service.open("catalog")).json(), { ok: false, error: "busy" });
  login.socket.write(line({ code: "synthetic-code" }));
  assert.deepEqual(await login.json(), { ok: true, models });
  const launch = { model: "fixture-verification" };
  assert.deepEqual(await (await service.open("setup-verification-link", launch, wrong)).json(), {
    ok: false,
    error: "profile-not-found",
  });
  const check = async () =>
    (await service.open("setup-check", { ...launch, mode: "startup" })).json();
  const blocked = { ok: true, readiness: "verification-required", canVerify: true };
  assert.deepEqual(await check(), blocked);
  assert.deepEqual(await (await service.open("setup-verification-link", launch)).json(), {
    ok: true,
    url: "https://accounts.google.com/verify?state=PRIVATE_FIXTURE",
  });
  assert.deepEqual(await check(), blocked);
  await writeFile(join(service.home, "verification-completed"), "synthetic provider outcome");
  assert.deepEqual(await check(), { ok: true, readiness: "admitted" });
  assert.equal(service.browserHomes.length, 0);
  await assert.rejects(access(join(service.home, "setup-prompts")), { code: "ENOENT" });
});

await test(
  "verification viewer finishes and rechecks the same staged profile without inference",
  options,
  async (t) => {
    const service = await fixture(t);
    await service.enroll();
    const launch = { model: "fixture-verification" };
    const startup = { ...launch, mode: "startup" };
    assert.deepEqual(await (await service.open("setup-check", startup)).json(), {
      ok: true,
      readiness: "verification-required",
      canVerify: true,
    });
    assert.deepEqual(await (await service.open("setup-verify", launch, wrong)).json(), {
      ok: false,
      error: "profile-not-found",
    });
    const challenge = await service.open("setup-verify", launch);
    assert.deepEqual(await challenge.json(), { ok: true, opened: true });
    assert.deepEqual(await (await service.open("view", {}, wrong)).json(), {
      ok: false,
      error: "viewer-unavailable",
    });
    const viewer = await service.open("view");
    assert.deepEqual(await viewer.json(), { ok: true });
    assert.equal(await viewer.next(), "RFB 003.008");
    // Merely closing the viewer permits recheck, but cannot clear the refusal.
    challenge.socket.write("finish\n");
    assert.deepEqual(await challenge.json(), { ok: true, finished: true });
    await viewer.closed;
    assert.deepEqual(await (await service.open("setup-check", startup)).json(), {
      ok: true,
      readiness: "verification-required",
      canVerify: true,
    });
    const resumed = await service.open("setup-verify", launch);
    assert.deepEqual(await resumed.json(), { ok: true, opened: true });
    const second = await service.open("view");
    assert.deepEqual(await second.json(), { ok: true });
    assert.equal(await second.next(), "RFB 003.008");
    second.socket.write("synthetic operator input\n");
    assert.equal(await second.next(), "synthetic frame");
    resumed.socket.write("finish\n");
    assert.deepEqual(await resumed.json(), { ok: true, finished: true });
    assert.deepEqual(await (await service.open("setup-check", startup)).json(), {
      ok: true,
      readiness: "admitted",
    });
    await assert.rejects(access(join(service.home, "setup-prompts")), { code: "ENOENT" });
    assert.equal(service.browserHomes.length, 1);
    assert.deepEqual(await (await service.open("release")).json(), { ok: true });
    await assert.rejects(access(service.browserHomes[0]), { code: "ENOENT" });
  },
);

await test(
  "exact staged login owns its viewer and durable catalog; restart retires stale policy",
  options,
  async (t) => {
    const service = await fixture(t);
    const aborted = await service.open("login", { method: "oauth-business" }, wrong);
    assert.deepEqual(await aborted.json(), { ok: true });
    aborted.socket.destroy();
    const cancelled = join(service.profile, "..", wrong.generation);
    assert.deepEqual(await (await service.open("release", {}, wrong)).json(), { ok: true });
    await assert.rejects(access(cancelled), { code: "ENOENT" });
    await service.enroll();
    assert.deepEqual(await (await service.open("catalog")).json(), { ok: true, models });
    assert.deepEqual(await (await service.open("catalog", {}, wrong)).json(), {
      ok: false,
      error: "profile-not-found",
    });
    assert.deepEqual(await (await service.open("release", {}, wrong)).json(), { ok: true });
    assert.deepEqual(await (await service.open("login", { method: "oauth-personal" })).json(), {
      ok: false,
      error: "profile-exists",
    });
    const config = join(service.home, ".gemini", "config");
    const marker = join(service.profile, ".managed-policy");
    const stockMcp = join(config, "mcp_config.json");
    const vendorConfig = await readFile(join(config, "config.json"), "utf8");
    const stockInode = (await lstat(stockMcp)).ino;
    // A previous attempt died after publishing only the hook and backing up the placeholder.
    await mkdir(marker, { mode: 0o700 });
    await rename(stockMcp, join(marker, "stock-mcp-config.json"));
    await writeFile(join(marker, "hooks.json"), "synthetic stale policy");
    await link(join(marker, "hooks.json"), join(config, "hooks.json"));
    await mkdir(cancelled, { mode: 0o700 });
    await service.restart();
    await assert.rejects(access(join(config, "hooks.json")), { code: "ENOENT" });
    await assert.rejects(access(marker), { code: "ENOENT" });
    assert.equal((await lstat(stockMcp)).ino, stockInode);
    assert.equal(await readFile(join(config, "config.json"), "utf8"), vendorConfig);
    await assert.rejects(access(cancelled), { code: "ENOENT" });
    assert.equal(
      await readFile(join(service.home, "vendor-state"), "utf8"),
      "credential-free fixture",
    );
    assert.deepEqual(await (await service.open("catalog")).json(), { ok: true, models });
    assert.deepEqual(await (await service.open("release")).json(), { ok: true });
    assert.deepEqual(await (await service.open("catalog")).json(), {
      ok: false,
      error: "profile-not-found",
    });
  },
);

await test(
  "turn admits only the exact prompt, enforces managed policy, and cannot forge settlement",
  options,
  async (t) => {
    const service = await fixture(t);
    await service.enroll();
    const config = join(service.home, ".gemini", "config");
    const stockMcp = join(config, "mcp_config.json");
    const stockInode = (await lstat(stockMcp)).ino;
    const unmanaged = '{"mcpServers":{"unexpected":{}}}';
    await writeFile(stockMcp, unmanaged);
    const refused = await service.open("turn", turn("fixture-model"));
    assert.deepEqual(await refused.json(), { ok: false, error: "turn-failed" });
    assert.equal(await readFile(stockMcp, "utf8"), unmanaged);
    await writeFile(stockMcp, "");
    const invalid = await service.open("turn", turn("fixture-model", { cwd: "/" }));
    assert.deepEqual(await invalid.json(), { ok: false, error: "invalid-request" });
    const nonBridge = await service.open(
      "turn",
      turn("fixture-model", {
        bridge: { ...turn("fixture-model").bridge, url: "http://localhost:54123/mcp" },
      }),
    );
    assert.deepEqual(await nonBridge.json(), { ok: false, error: "invalid-request" });
    const eligibility = await service.open("turn", turn("fixture-ineligible"));
    assert.deepEqual(await eligibility.json(), { ok: true });
    assert.deepEqual(await eligibility.end(), [
      { event: "openclaw_service_exit", ok: false, reason: "account-verification-required" },
    ]);
    await assert.rejects(access(join(service.home, "turn-starts")), { code: "ENOENT" });
    await assert.rejects(access(join(service.home, "turn-prompts")), { code: "ENOENT" });
    assert.deepEqual(await (await service.open("catalog")).json(), { ok: true, models });
    const check = (model, mode) => service.open("setup-check", { model, mode });
    assert.deepEqual(await (await check("fixture-ineligible", "startup")).json(), {
      ok: true,
      readiness: "verification-required",
    });
    assert.deepEqual(await (await check("fixture-model", "startup")).json(), {
      ok: true,
      readiness: "admitted",
    });
    await assert.rejects(access(join(service.home, "setup-prompts")), { code: "ENOENT" });
    assert.deepEqual(await (await service.open("catalog")).json(), { ok: true, models });
    assert.deepEqual(await (await check("fixture-model", "inference")).json(), {
      ok: true,
      readiness: "verified",
    });
    assert.equal(await readFile(join(service.home, "setup-prompts"), "utf8"), "1\n");
    assert.deepEqual(await (await service.open("catalog")).json(), {
      ok: true,
      models,
      verifiedModel: "fixture-model",
    });
    const run = async (model, conversationId = cursor) => {
      const child = await service.open("turn", turn(model, { conversationId }));
      assert.deepEqual(await child.json(), { ok: true });
      assert.deepEqual(await child.json(), {
        event: "init",
        conversation_id: cursor,
        init: { model },
      });
      return child;
    };
    const exact = await run("fixture-model");
    assert.deepEqual(await (await service.open("catalog")).json(), { ok: false, error: "busy" });
    exact.socket.write(line(prompt));
    const expectedResult = {
      event: "result",
      result: { status: "SUCCESS", response: "Synthetic response", conversation_id: cursor },
    };
    assert.deepEqual(await exact.end(), [expectedResult, settlement]);
    await assert.rejects(access(join(config, "hooks.json")), { code: "ENOENT" });
    assert.equal(await readFile(stockMcp, "utf8"), "");
    assert.equal((await lstat(stockMcp)).ino, stockInode);
    const mismatch = await run("fixture-model", "af2aea07-a094-4dea-9dfb-9d905f515206");
    assert.deepEqual(await mismatch.end(), []);
    const spoof = await run("fixture-spoof");
    spoof.socket.write(line(prompt));
    assert.deepEqual(await spoof.end(), [expectedResult]);
    const cancelled = await run("fixture-cancel");
    cancelled.socket.write(line(prompt));
    const descendant = join(service.home, "descendant");
    await eventually(
      async () =>
        await access(descendant).then(
          () => true,
          () => false,
        ),
    );
    const pid = (await readFile(descendant, "utf8")).trim();
    cancelled.socket.end(); // A client FIN is cancellation, not permission to continue.
    assert.deepEqual(await cancelled.end(), []);
    await eventually(async () => {
      const status = await readFile("/proc/" + pid + "/stat", "utf8").catch(() => "");
      return !status || status.split(") ").at(-1).startsWith("Z ");
    });
    await eventually(
      async () =>
        await access(join(service.profile, ".managed-policy")).then(
          () => false,
          () => true,
        ),
    );
    assert.equal(await readFile(join(service.home, "cancel-term"), "utf8"), "received");
    assert.equal(
      await readFile(join(service.home, "turn-starts"), "utf8"),
      "fixture-model\nfixture-model\nfixture-spoof\nfixture-cancel\n",
    );
    assert.equal(
      await readFile(join(service.home, "turn-prompts"), "utf8"),
      "fixture-model\nfixture-spoof\nfixture-cancel\n",
    );
  },
);
