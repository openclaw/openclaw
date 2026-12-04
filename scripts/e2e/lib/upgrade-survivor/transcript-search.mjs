import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { supportsUpgradeSurvivorScenarioAtBaseline } from "../../../lib/upgrade-survivor-policy.mjs";
import { readJson as read, writeJson } from "../fixtures/common.mjs";
import { gatewayCall, runReaderCommand } from "./reader-fixture.mjs";
import { readSqliteStoreFacts } from "./schema-store-facts.mjs";

const [phase, packageRoot, tarball] = process.argv.slice(2);
const root = process.env.OPENCLAW_UPGRADE_SURVIVOR_RUNTIME_ROOT;
const artifacts = process.env.OPENCLAW_UPGRADE_SURVIVOR_ARTIFACT_ROOT;
assert(root && artifacts && process.env.OPENCLAW_UPGRADE_SURVIVOR_PUBLISHED_BASELINE === "1");
const save = (name, value) => writeJson(path.join(artifacts, name + ".json"), value);
const load = (name) => read(path.join(artifacts, name + ".json"));
const url = "ws://127.0.0.1:18789";
const token = process.env.GATEWAY_AUTH_TOKEN_REF;
const fixture = { env: process.env, port: 18789, token };
const rpc = (method, params) =>
  gatewayCall(fixture, packageRoot, method, { agentId: "main", ...params });
const trial = () => read(path.join(process.env.OPENCLAW_STATE_DIR, "git-install/releases/.trial"));
const key = (name) => "agent:main:cjk-" + name;
const roundTrip = process.env.OPENCLAW_UPGRADE_SURVIVOR_BASELINE_VERSION === "2026.12.2";
async function inject(name, message, create = false) {
  const sessionKey = key(name);
  if (create) {
    const created = await rpc("sessions.create", { key: sessionKey });
    assert.equal(created.key, sessionKey);
    assert.equal(created.runStarted, false);
  }
  const { messageId } = await rpc("chat.inject", { sessionKey, message });
  assert(messageId, "Gateway did not confirm the message write");
  return { sessionKey, messageId };
}
async function identity() {
  const installed = read(path.join(packageRoot, "dist/build-info.json"));
  if (tarball) {
    const packed = JSON.parse(
      execFileSync("tar", ["-xOf", tarball, "package/dist/build-info.json"]),
    );
    assert.deepEqual(installed, packed);
    assert.match(packed.commit, /^[a-f0-9]{40}$/u);
    assert.equal(packed.commit, process.env.OPENCLAW_DOCKER_E2E_SELECTED_SHA);
  } else {
    assert.equal(installed.version, process.env.OPENCLAW_UPGRADE_SURVIVOR_BASELINE_VERSION);
  }
  const probe = await runReaderCommand(fixture, packageRoot, [
    "gateway",
    "probe",
    "--url",
    url,
    "--token",
    token,
    "--json",
  ]);
  const target = probe.targets.find((item) => item.url === url);
  assert(target?.connect.ok);
  assert.equal(target.server.version, installed.version);
  if (tarball || roundTrip) {
    assert(installed.buildId);
    assert.equal(target.server.buildId, installed.buildId);
  }
  const stores = roundTrip
    ? ["state/openclaw.sqlite", "agents/main/agent/openclaw-agent.sqlite"].map((file) =>
        readSqliteStoreFacts(path.join(process.env.OPENCLAW_STATE_DIR, file)),
      )
    : undefined;
  save("search-" + phase + "-identity", { installed, serving: target.server, stores });
  return installed;
}
async function matches(expected) {
  const until = Date.now() + 90_000;
  for (;;) {
    const result = await gatewayCall(fixture, packageRoot, "sessions.search", {
      query: "東京",
      limit: 25,
    });
    if (!result.indexing) {
      const ids = (rows) =>
        rows.map(({ sessionKey, messageId }) => sessionKey + "/" + messageId).sort();
      assert.deepEqual(
        ids(result.results),
        ids(expected),
        "Missing, stale, or duplicate search hit",
      );
      save("search-" + phase + "-results", result);
      return;
    }
    assert(Date.now() < until, "Transcript indexing did not finish");
    await delay(200);
  }
}

if (phase === "configure") {
  assert(
    supportsUpgradeSurvivorScenarioAtBaseline(
      "transcript-search",
      process.env.OPENCLAW_UPGRADE_SURVIVOR_BASELINE,
    ),
  );
  writeJson(process.env.OPENCLAW_CONFIG_PATH, {
    gateway: {
      mode: "local",
      bind: "loopback",
      auth: { mode: "token", token },
      reload: { mode: "off" },
    },
    agents: { entries: { main: { workspace: process.env.OPENCLAW_TEST_WORKSPACE_DIR } } },
    cron: { enabled: false },
    plugins: { enabled: false },
    update: { checkOnStart: false },
  });
} else if (phase === "seed") {
  const seeded = [await inject("exact", "東京", true), await inject("kept", "前東京後", true)];
  if (roundTrip) {
    seeded.push(
      await inject("changed", "旧東京駅", true),
      await inject("removed", "元東京駅", true),
    );
  }
  await identity();
  save("search-seed", seeded);
} else if (phase === "trial") {
  const candidate = await identity();
  assert.equal(trial().phase, "trial");
  await matches(load("search-seed"));
  save("search-witness", await inject("kept", "Only the candidate wrote this witness."));
  assert.equal(trial().buildId, candidate.buildId);
  fs.writeFileSync(path.join(root, "fail-search-trial"), "", { flag: "wx" });
  const until = Date.now() + 120_000;
  while (trial().phase !== "rolled-back") {
    assert(Date.now() < until, "Resident did not roll back the failed trial");
    await delay(200);
  }
  save("search-rollback", trial());
} else if (phase === "mutate") {
  const previous = await identity();
  assert.deepEqual(previous, load("search-seed-identity").installed);
  const witness = load("search-witness");
  const history = await rpc("chat.history", { sessionKey: witness.sessionKey });
  assert(
    history.messages.some((m) => (m.__openclaw?.id ?? m.id) === witness.messageId),
    "Rollback lost the candidate-only message; this cannot prove catch-up on its transcript database",
  );
  assert((await rpc("sessions.compact", { key: key("changed"), maxLines: 1 })).compacted);
  const replacement = await inject("changed", "新東京駅");
  assert((await rpc("sessions.delete", { key: key("removed"), deleteTranscript: true })).deleted);
  const fresh = await inject("fresh", "東京都内の東京駅", true);
  save("search-after-older-writes", [...load("search-seed").slice(0, 2), replacement, fresh]);
} else if (phase === "verify") {
  await identity();
  await matches(load(roundTrip ? "search-after-older-writes" : "search-seed"));
} else {
  throw new Error("Unknown transcript-search phase: " + phase);
}
