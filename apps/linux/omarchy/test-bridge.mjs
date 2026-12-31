import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const source = dirname(fileURLToPath(import.meta.url));
const build = mkdtempSync(join(tmpdir(), "openclaw-panel-build-"));
const worker = join(build, "openclaw-panel");
const peer = join(build, "bridge-fixture");
before(() => {
  execFileSync("bash", [join(source, "build-worker.sh"), worker], { stdio: "inherit" });
  execFileSync("qmake6", [join(source, "bridge-fixture.pro")], { cwd: build, stdio: "inherit" });
  execFileSync("make", [], { cwd: build, stdio: "inherit" });
});
after(() => rmSync(build, { recursive: true, force: true }));

function sessionRows({ sessionKey = "agent:builder:review", owners = false } = {}) {
  const now = Date.now();
  const agents = {
    defaultId: "research",
    selectionRequired: true,
    agents: [
      { id: "research", name: "Research", model: { primary: "example/model" } },
      { id: "builder", name: "Builder" },
    ],
  };
  if (owners) {
    const key = "agent:builder:review:é";
    return {
      agents,
      recent: [{ key }, { key, agentId: "research" }, { key: "shared:review" }],
      active: [],
      global: [],
    };
  }
  const recent = [
    {
      key: "agent:research:report",
      agentId: "research",
      label: "Release research",
      hasActiveRun: true,
      updatedAt: now - 60000,
      observerDigest: { health: "on-track", headline: "Comparing release notes" },
      lastMessagePreview: "Summarize changes.",
      model: "example/model",
      totalTokens: 12500,
    },
    {
      key: sessionKey,
      agentId: "builder",
      label: "Review the widget",
      status: "done",
      unread: false,
      updatedAt: now - 180000,
      observerDigest: { health: "waiting-on-user", headline: "Choose a layout" },
    },
    {
      key: "agent:research:notes",
      agentId: "research",
      status: "done",
      unread: true,
      updatedAt: now - 3600000,
    },
    {
      key: "agent:builder:choice",
      agentId: "builder",
      status: "done",
      agentStatus: { attention: "needs-user" },
      updatedAt: now - 4000000,
    },
  ];
  return {
    agents,
    recent,
    active: [recent[0]],
    global: [
      {
        key: "global",
        agentId: "research",
        label: "Research global",
        hasActiveRun: true,
        updatedAt: now,
        totalTokens: 700,
      },
      {
        key: "global",
        agentId: "builder",
        label: "Builder global",
        hasActiveRun: true,
        updatedAt: now,
        totalTokens: 1300,
      },
    ],
  };
}
function gateway(scenario) {
  const { agents, recent, active, global } = sessionRows(scenario);
  const page = (rows) => ({
    sessions: rows,
    hasMore: false,
    path: "private state path not for presentation",
  });
  return {
    snapshot: {
      agents,
      recent: page([...recent, ...global]),
      active: page([...active, ...global]),
    },
    local: { recent: page(recent), active: page(active) },
    started: { status: "started", runId: "run-fixture" },
  };
}
async function bounded(promise, ms, what) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Timed out waiting for " + what)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function until(check, ms, what) {
  const start = performance.now();
  while (!check()) {
    if (performance.now() - start >= ms) throw new Error("Timed out waiting for " + what);
    await delay(15);
  }
}
class Bridge {
  constructor(t, scenario) {
    this.folder = mkdtempSync(join(tmpdir(), "openclaw-omarchy-"));
    this.workspace = this.path("workspace");
    t.after(async () => {
      try {
        await this.stop();
      } finally {
        rmSync(this.folder, { recursive: true, force: true });
      }
    });
    mkdirSync(this.workspace);
    this.env = {
      HOME: this.folder,
      XDG_CONFIG_HOME: this.path("config"),
      FIXTURE_DIR: this.folder,
      OPENCLAW_DESKTOP_CLI: this.path("openclaw"),
      PATH: this.folder + ":/usr/bin:/bin",
      LANG: "C.UTF-8",
    };
    symlinkSync(process.execPath, this.path("node"));
    symlinkSync(join(source, "fixture-cli.mjs"), this.path("openclaw"));
    for (const name of ["omarchy-launch-terminal", "fixture-probe"])
      symlinkSync(peer, this.path(name));
    writeFileSync(this.path("gateway.json"), JSON.stringify(gateway(scenario)));
    this.configure();
    this.serial = 0;
  }
  path(name) {
    return join(this.folder, name);
  }
  configure(change = {}) {
    const state = {
      route: "remote-fixture/1",
      ready: true,
      fail: false,
      cliUrl: "ws://127.0.0.1:18789",
      ...change,
    };
    writeFileSync(this.path("desktop.tmp"), JSON.stringify(state));
    renameSync(this.path("desktop.tmp"), this.path("desktop.json"));
  }
  calls(transport = "cli", method) {
    const file = this.path(transport + ".jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .trimEnd()
      .split("\n")
      .filter(Boolean)
      .map((s) => JSON.parse(s))
      .filter((row) => method === undefined || row.method === method);
  }
  spawn(program, args, expectedExit = 0) {
    this.expectedExit = expectedExit;
    this.diagnostics = "";
    this.child = spawn(program, args, { cwd: this.workspace, env: this.env, detached: true });
    this.exit = new Promise((resolve) => {
      this.child.once("error", (error) => {
        this.diagnostics += error.message;
        resolve(null);
      });
      this.child.once("exit", (code) => resolve(code));
    });
    this.child.stderr.on("data", (part) => {
      this.diagnostics = (this.diagnostics + part).slice(-4096);
    });
    this.child.stdin.on("error", (error) => {
      this.diagnostics += error.message;
    });
    this.lines = createInterface({ input: this.child.stdout })[Symbol.asyncIterator]();
  }
  async start(mode = "cli", command = [worker]) {
    this.spawn("dbus-run-session", ["--", peer, mode, ...command]);
    this.state = await this.receive((item) => item.op === "state");
    return this.state;
  }
  async receive(predicate, ms = 10000) {
    return await bounded(
      (async () => {
        for (;;) {
          const row = await this.lines.next();
          assert(!row.done, "Worker exited. " + this.diagnostics);
          const message = JSON.parse(row.value);
          if (predicate(message)) return message;
        }
      })(),
      ms,
      "worker reply",
    );
  }
  write(op, params = {}) {
    const id = ++this.serial;
    this.child.stdin.write(
      JSON.stringify({ id, op, routeId: this.state.routeId, ...params }) + "\n",
    );
    return id;
  }
  request(op, params, ms) {
    const id = this.write(op, params);
    return this.receive((row) => row.id === id, ms);
  }
  prompt(params = {}) {
    return this.request("send", {
      agentId: "builder",
      sessionKey: "agent:builder:review",
      message: "Draft a checklist",
      ...params,
    });
  }
  async close(ms) {
    if (!this.child.stdin.writableEnded) this.child.stdin.end();
    assert.equal(
      await bounded(this.exit, ms, "private bus launcher exit"),
      this.expectedExit,
      this.diagnostics,
    );
  }
  async stop() {
    try {
      if (this.child) await this.close(5000);
    } catch (error) {
      const launcher = this.child;
      if (launcher.pid && launcher.exitCode === null && launcher.signalCode === null) {
        process.kill(-launcher.pid, "SIGKILL"); // nosemgrep: security.opengrep.ghsa-jfv4-h8mc-jcp8.immediate-process-tree-sigkill -- EOF had five seconds to stop this fixture's live detached group.
        await bounded(this.exit, 5000, "fixture teardown");
      }
      throw error;
    } finally {
      await this.releaseSlowCli();
    }
  }
  async releaseSlowCli() {
    const marker = this.path("snapshot-entered");
    if (!existsSync(marker)) return;
    const pid = Number(readFileSync(marker, "utf8"));
    assert(Number.isSafeInteger(pid) && pid > 0);
    rmSync(marker);
    await until(() => !existsSync("/proc/" + pid), 3000, "the released fixture CLI to exit");
  }
}
function globalSessions(snapshot) {
  const globals = snapshot.sessions.filter((s) => s.key === "global");
  assert.equal(globals.length, 2);
  assert.deepEqual(Object.fromEntries(globals.map((s) => [s.agentId, s.totalTokens])), {
    research: 700,
    builder: 1300,
  });
  assert.equal(new Set(snapshot.sessions.map((s) => s.id)).size, 6);
}

test("CLI fixture rejects malformed Gateway params before recording or replying", (t) => {
  const b = new Bridge(t);
  const call = (params) =>
    spawnSync(
      b.path("openclaw"),
      [
        "gateway",
        "call",
        "agents.list",
        "--expect-url",
        "ws://127.0.0.1:18789",
        "--params",
        params,
      ],
      { cwd: b.workspace, env: b.env, encoding: "utf8" },
    );
  for (const raw of ["not-json", "{},{}", String.raw`"bad\q"`]) {
    const result = call(raw);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--params must be valid JSON/);
    assert.equal(result.stdout, "");
  }
  assert.deepEqual(b.calls("cli"), []);
  for (const raw of ["{}", "null", '"quarterly notes"']) {
    const result = call(raw);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).defaultId, "research");
  }
  assert.deepEqual(
    b.calls("cli").map((row) => row.params),
    [{}, null, "quarterly notes"],
  );
});
test("CLI snapshot preserves selection and attention and deduplicates pages", async (t) => {
  const b = new Bridge(t);
  assert.equal((await b.start()).desktop, false);
  const result = await b.request("snapshot");
  assert.equal(result.ok, true);
  assert.equal(result.selectionRequired, true);
  assert.equal(result.sessions.length, 6);
  globalSessions(result);
  const rows = Object.fromEntries(result.sessions.map((s) => [s.key, s]));
  assert.equal(rows["agent:builder:review"].waiting, true);
  for (const key of ["agent:builder:review", "agent:builder:choice", "agent:research:notes"])
    assert.equal(rows[key].attention, true);
  assert.equal(rows["agent:research:report"].status, "running");
  assert(!JSON.stringify(result).includes("private state path"));
  assert.deepEqual(
    new Set(b.calls().map((r) => r.method)),
    new Set(["agents.list", "sessions.list"]),
  );
});
test("CLI session IDs preserve explicit, inferred and ownerless keys", async (t) => {
  const b = new Bridge(t, { owners: true });
  await b.start();
  const { sessions } = await b.request("snapshot");
  const key = "agent:builder:review:é";
  assert.deepEqual(
    sessions.map((s) => [s.agentId, s.key]).sort(),
    [
      ["builder", key],
      ["research", key],
      ["", "shared:review"],
    ].sort(),
  );
  // The public ID uses the released worker's ASCII-escaped JSON representation.
  for (const s of sessions)
    assert.equal(s.id, JSON.stringify([s.agentId, s.key]).replace("é", "\\u00e9"));
});
test("CLI prompt preserves literal text and the new session destination", async (t) => {
  const b = new Bridge(t);
  // Trace only the worker and its children. A second local command could run
  // without changing the delivered text or leaving a file in the workspace.
  await b.start("cli", [
    "strace",
    "-f",
    "-qq",
    "-z",
    "-xx",
    "--trace=execve,execveat",
    "--signal=none",
    "-o",
    b.path("exec"),
    "--",
    worker,
  ]);
  const note = "Release notes $5.md";
  const contents = "Original working copy\n";
  writeFileSync(join(b.workspace, note), contents);
  const message = `Please read "${note}".\nKeep the author's wording and the café entry.`;
  assert.equal((await b.prompt({ message })).ok, true);
  const { params } = b.calls()[0];
  assert.equal(params.message, message);
  assert.deepEqual(readdirSync(b.workspace), [note]);
  assert.equal(readFileSync(join(b.workspace, note), "utf8"), contents);
  assert.equal(params.sessionKey, "agent:builder:review");
  assert.equal(params.deliver, false);
  assert(params.idempotencyKey);
  const created = await b.prompt({ sessionKey: "" });
  assert.equal(created.ok, true);
  assert.equal(created.sessionKey, "agent:builder:new-fixture");
  assert.equal(b.calls()[1].method, "sessions.create");
  assert.equal(b.calls()[1].params.agentId, "builder");
  assert.equal((await b.prompt({ sessionKey: "global" })).ok, true);
  assert.equal(b.calls()[2].params.agentId, "builder");
  assert.equal(b.calls()[2].params.sessionKey, "global");
  await b.close(5000);
  const programs = readFileSync(b.path("exec"), "utf8").trimEnd().split("\n").map((line) => {
    const match = /^\d+\s+execve\("((?:\\x[0-9a-f]{2})+)",/.exec(line);
    assert.ok(match, `unexpected worker execution: ${line}`);
    return Buffer.from(match[1].replaceAll("\\x", ""), "hex").toString();
  });
  // Linux starts the fixture's /usr/bin/env shebang in the same exec. The
  // interpreter then executes our node symlink once for each recorded call.
  const calls = [...b.calls("status"), ...b.calls()];
  assert.deepEqual(
    programs.sort(),
    [worker, ...calls.flatMap(() => [b.path("openclaw"), b.path("node")])].sort(),
  );
});
test("Unicode session identity survives prompt and refresh", async (t) => {
  const key = "agent:builder:café-🦞";
  const b = new Bridge(t, { sessionKey: key });
  await b.start();
  const before = (await b.request("snapshot")).sessions.find((s) => s.key === key);
  const result = await b.prompt({ sessionKey: key });
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, before.id);
  const after = (await b.request("snapshot")).sessions.find((s) => s.id === result.sessionId);
  assert.deepEqual([after.agentId, after.key], ["builder", key]);
  assert.equal((await b.prompt({ sessionKey: after.key })).ok, true);
  const created = await b.prompt({ sessionKey: "" });
  assert.deepEqual(JSON.parse(created.sessionId), ["builder", created.sessionKey]);
});
test("CLI activation preserves the global session owner", async (t) => {
  const b = new Bridge(t);
  await b.start();
  let n = 0;
  for (const [key, expected] of [
    ["agent:builder:review", "agent:builder:review"],
    ["global", "agent:builder:global"],
  ]) {
    assert.equal(
      (await b.request("activate", { action: "session", sessionKey: key, agentId: "builder" })).ok,
      true,
    );
    n++;
    await until(() => b.calls("terminal").length >= n, 3000, "detached terminal arguments");
    const calls = b.calls("terminal");
    assert.equal(calls.length, n);
    assert.deepEqual(calls.at(-1).params, [
      b.env.OPENCLAW_DESKTOP_CLI,
      "tui",
      "--session",
      expected,
    ]);
  }
  assert.deepEqual(b.calls(), []);
});
test("CLI route change rejects a prompt from the previous snapshot", async (t) => {
  const b = new Bridge(t);
  await b.start();
  assert.equal((await b.request("snapshot")).ok, true);
  b.configure({ cliUrl: "wss://other-gateway.example" });
  const result = await b.prompt();
  assert.equal(result.ok, false);
  assert.equal(result.uncertain, false);
  assert.deepEqual(b.calls("cli", "chat.send"), []);
  assert.deepEqual(b.calls("cli", "sessions.create"), []);
});
test("CLI expected URL blocks a route change after status resolution", async (t) => {
  const b = new Bridge(t);
  await b.start();
  assert.equal((await b.request("snapshot")).ok, true);
  b.configure({ changeAfterStatus: "wss://other-gateway.example" });
  const result = await b.prompt();
  assert.equal(result.ok, false);
  assert.equal(result.uncertain, true);
  assert.deepEqual(b.calls("guard"), [
    {
      method: "chat.send",
      params: { expected: "ws://127.0.0.1:18789", actual: "wss://other-gateway.example" },
    },
  ]);
  assert.deepEqual(b.calls("cli", "chat.send"), []);
  assert.deepEqual(b.calls("cli", "sessions.create"), []);
});
test("unknown CLI send redacts diagnostics and is never retried", async (t) => {
  const b = new Bridge(t);
  b.env.FIXTURE_FAIL = "1";
  await b.start();
  const result = await b.prompt();
  assert.equal(result.ok, false);
  assert.equal(result.uncertain, true);
  assert.equal(result.sessionKey, "agent:builder:review");
  assert(!JSON.stringify(result).includes("private connection detail"));
  assert.equal((await b.request("snapshot")).ok, true);
  assert.equal(b.calls("cli", "chat.send").length, 1);
});
test("stdin EOF stops a worker with a CLI snapshot in flight", async (t) => {
  const b = new Bridge(t);
  b.env.FIXTURE_SLOW = "1";
  await b.start();
  b.write("snapshot");
  await until(() => existsSync(b.path("snapshot-entered")), 3000, "slow CLI snapshot to enter");
  const pid = Number(readFileSync(b.path("snapshot-entered"), "utf8"));
  assert(Number.isSafeInteger(pid) && pid > 0);
  await b.close(2000);
  assert.equal(existsSync("/proc/" + pid), false, "the worker must reap its in-flight CLI");
  assert.deepEqual(b.calls("cli", "chat.send"), []);
  assert.deepEqual(b.calls("cli", "sessions.create"), []);
});
test("teardown releases a slow fixture CLI after the launcher has exited", async (t) => {
  const b = new Bridge(t);
  b.env.FIXTURE_SLOW = "1";
  const slow = spawn(
    b.path("openclaw"),
    ["gateway", "call", "agents.list", "--expect-url", "ws://127.0.0.1:18789", "--params", "{}"],
    { cwd: b.workspace, env: b.env, stdio: "ignore" },
  );
  const exited = new Promise((resolve) => {
    slow.once("error", (error) => resolve(error));
    slow.once("exit", (code) => resolve(code));
  });
  t.after(async () => assert.equal(await bounded(exited, 7000, "the slow CLI to exit"), 0));
  await until(() => existsSync(b.path("snapshot-entered")), 3000, "the fixture CLI to enter");
  const pid = Number(readFileSync(b.path("snapshot-entered"), "utf8"));
  assert.equal(pid, slow.pid);
  b.spawn("/bin/true", []);
  await b.close(2000);
  assert(existsSync("/proc/" + pid), "the private fixture CLI outlived the launcher");
  await b.stop();
  assert.equal(existsSync("/proc/" + pid), false);
});
test("invalid prompts never reach the gateway", async (t) => {
  const b = new Bridge(t);
  await b.start();
  for (const message of [" ", "x".repeat(8001)]) {
    const result = await b.prompt({ message });
    assert.equal(result.ok, false);
    assert.equal(result.uncertain, false);
  }
  assert.deepEqual(b.calls(), []);
});
test("desktop owns snapshot, send and session activation", async (t) => {
  const b = new Bridge(t);
  const state = await b.start("desktop");
  assert.deepEqual([state.desktop, state.yield, state.ready], [true, false, true]);
  const snapshot = await b.request("snapshot");
  assert.equal(snapshot.selectionRequired, true);
  globalSessions(snapshot);
  assert.equal((await b.prompt()).ok, true);
  assert.equal((await b.prompt({ sessionKey: "" })).ok, true);
  for (const key of ["agent:builder:review", "global"]) {
    assert.equal(
      (await b.request("activate", { action: "session", sessionKey: key, agentId: "builder" })).ok,
      true,
    );
  }
  assert.deepEqual(
    b.calls("desktop", "Activate").map((r) => r.params),
    [
      ["remote-fixture/1", "session", "agent:builder:review", "builder"],
      ["remote-fixture/1", "session", "global", "builder"],
    ],
  );
  assert(b.calls("desktop", "ClaimPresenter").length > 0);
  const sends = b.calls("desktop", "SendPrompt");
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[0].params.slice(0, 4), [
    "remote-fixture/1",
    "builder",
    "agent:builder:review",
    "Draft a checklist",
  ]);
  assert.equal(sends[1].params[2], "");
  assert(sends[0].params[4]);
  assert.deepEqual(b.calls(), []);
  assert.deepEqual(b.calls("status"), []);
});
test("slow desktop snapshot renews the lease with the same D-Bus sender", async (t) => {
  const b = new Bridge(t);
  b.env.FIXTURE_SLOW_DESKTOP = "1";
  await b.start("desktop");
  assert.equal((await b.request("snapshot", {}, 17000)).ok, true);
  const [start] = b.calls("slow-snapshot");
  const [end] = b.calls("snapshot-complete");
  const claims = b.calls("renewals");
  assert(claims.every((r) => r.method === start.method));
  const renewals = claims.map((r) => r.params).filter((n) => n > start.params && n <= end.params);
  assert(renewals.length >= 2);
  const points = [start.params, ...renewals, end.params];
  for (let i = 1; i < points.length; i++) assert(points[i] - points[i - 1] < 10);
  assert.deepEqual(b.calls(), []);
});
test("outstanding claim does not delay a snapshot or final close", async (t) => {
  const b = new Bridge(t);
  b.env.FIXTURE_DELAY_CLAIM = "1";
  await b.start("desktop");
  await until(() => b.calls("pending-claim").length > 0, 8000, "outstanding presenter claim");
  assert.equal((await b.request("snapshot", {}, 3000)).ok, true);
  await b.close(2000);
});
test("disconnected desktop never falls back to CLI", async (t) => {
  const b = new Bridge(t);
  b.configure({ ready: false });
  assert.equal((await b.start("desktop")).ready, false);
  assert.equal((await b.request("snapshot")).ok, false);
  assert.equal((await b.prompt()).ok, false);
  assert.deepEqual(b.calls(), []);
  assert.deepEqual(b.calls("status"), []);
});
test("changed desktop route rejects a stale prompt before dispatch", async (t) => {
  const b = new Bridge(t);
  await b.start("desktop");
  b.configure({ route: "another-gateway/2" });
  const result = await b.prompt();
  assert.equal(result.ok, false);
  assert.equal(result.uncertain, false);
  assert.deepEqual(b.calls("desktop", "SendPrompt"), []);
  assert.deepEqual(b.calls(), []);
  assert.deepEqual(b.calls("status"), []);
});
test("unknown desktop send never retries or switches to CLI", async (t) => {
  const b = new Bridge(t);
  b.configure({ fail: true });
  await b.start("desktop");
  const result = await b.prompt();
  assert.equal(result.ok, false);
  assert.equal(result.uncertain, true);
  assert(!JSON.stringify(result).includes("private connection detail"));
  assert.equal((await b.request("snapshot")).ok, true);
  assert.equal(b.calls("desktop", "SendPrompt").length, 1);
  assert.deepEqual(b.calls(), []);
  assert.deepEqual(b.calls("status"), []);
});
test("legacy desktop keeps its entry and blocks CLI requests", async (t) => {
  const b = new Bridge(t);
  const state = await b.start("legacy");
  assert.deepEqual([state.desktop, state.yield], [true, true]);
  assert.equal((await b.request("snapshot")).ok, false);
  assert.equal((await b.prompt()).ok, false);
  assert.deepEqual(b.calls(), []);
  assert.deepEqual(b.calls("status"), []);
});
test("one desktop peer owns its private bus name until the selected worker exits", async (t) => {
  const b = new Bridge(t);
  b.spawn("dbus-run-session", ["--", peer, "--check-lifetime", b.path("fixture-probe")]);
  await b.close(9000);
});
test("a missing bus refuses to start a worker and a missing worker returns failure", async (t) => {
  const control = new Bridge(t);
  control.spawn("dbus-run-session", [
    "--",
    peer,
    "desktop",
    control.path("omarchy-launch-terminal"),
  ]);
  await control.close(3000);
  assert.equal(control.calls("terminal", "launch").length, 1);
  const noBus = new Bridge(t);
  noBus.env.DBUS_SESSION_BUS_ADDRESS = "unix:path=" + noBus.path("absent-socket");
  noBus.spawn(peer, ["desktop", noBus.path("omarchy-launch-terminal")], 1);
  await noBus.close(3000);
  assert.deepEqual(noBus.calls("terminal"), []);
  const noWorker = new Bridge(t);
  noWorker.spawn("dbus-run-session", ["--", peer, "desktop", noWorker.path("absent-worker")], 1);
  await noWorker.close(3000);
});
