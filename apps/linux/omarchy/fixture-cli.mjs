#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const dir = process.env.FIXTURE_DIR;
if (!dir || !isAbsolute(dir)) throw new Error("Missing fixture directory");
const read = (name) => JSON.parse(readFileSync(join(dir, name), "utf8"));

function record(transport, method, params) {
  appendFileSync(join(dir, transport + ".jsonl"), JSON.stringify({ method, params }) + "\n");
}

function publish(name, contents) {
  const destination = join(dir, name);
  const temporary = destination + "." + process.pid;
  writeFileSync(temporary, contents, { flag: "wx" });
  renameSync(temporary, destination);
}

async function cli(args) {
  const state = read("desktop.json");
  const url = state.cliUrl;
  if (args[0] === "status") {
    record("status", "status", args.slice(1));
    if (Object.hasOwn(state, "changeAfterStatus")) {
      state.cliUrl = state.changeAfterStatus;
      delete state.changeAfterStatus;
      publish("desktop.json", JSON.stringify(state));
    }
    return { gateway: { url } };
  }

  const method = args[2];
  const index = args.indexOf("--params");
  let params;
  try {
    params = JSON.parse(index < 0 ? "{}" : args[index + 1]);
  } catch {
    throw new Error("--params must be valid JSON.");
  }
  const urlIndex = args.indexOf("--expect-url");
  const expected = urlIndex < 0 ? "" : args[urlIndex + 1];
  if (expected !== url) {
    record("guard", method, { expected, actual: url });
    throw new Error("Gateway destination changed");
  }
  record("cli", method, params);
  if (process.env.FIXTURE_SLOW && method === "agents.list") {
    publish("snapshot-entered", String(process.pid));
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline && existsSync(join(dir, "snapshot-entered"))) {
      await delay(20);
    }
  }
  if (process.env.FIXTURE_FAIL && (method === "chat.send" || method === "sessions.create")) {
    throw new Error("private connection detail must not reach UI");
  }
  const gateway = read("gateway.json");
  switch (method) {
    case "agents.list":
      return gateway.snapshot.agents;
    case "sessions.list": {
      const pages = params?.includeGlobal === true ? gateway.snapshot : gateway.local;
      return pages[params?.activeOnly === true ? "active" : "recent"];
    }
    case "chat.send":
      return gateway.started;
    case "sessions.create":
      return {
        ...gateway.started,
        key: "agent:" + (params?.agentId ?? "") + ":new-fixture",
        runStarted: true,
      };
    default:
      throw new Error("Unexpected fixture method");
  }
}

try {
  console.log(JSON.stringify(await cli(process.argv.slice(2))));
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
