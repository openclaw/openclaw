import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const args = process.argv.slice(2);
const home = process.env.HOME;
const file = (name) => join(home, name);
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const cursor = "476a7938-d38e-4e0a-ab94-e1f858ecd93f";
const models = [{ id: "fixture-model", label: "Synthetic model" }];
function saveSyntheticAccount() {
  // Stock 1.5.18 creates this layout in a clean HOME during login.
  const config = file(".gemini/config");
  mkdirSync(join(config, "projects"), { recursive: true, mode: 0o700 });
  writeFileSync(join(config, ".migrated"), "", { mode: 0o600 });
  writeFileSync(join(config, "config.json"), JSON.stringify({ plugins: {} }), { mode: 0o600 });
  writeFileSync(join(config, "mcp_config.json"), "", { mode: 0o600 });
  writeFileSync(file("vendor-state"), "credential-free fixture");
}

if (args[0] === "acp" && args.includes("--login")) {
  assert.deepEqual(args, ["acp", "--login", "--disable-telemetry"]);
  process.stdout.write(
    "Sign in in a browser:\n\nhttps://accounts.google.com/o/oauth2/auth?state=FIXTURE\n\nCode: ",
  );
  const input = createInterface({ input: process.stdin });
  for await (const code of input) {
    assert.equal(code, "synthetic-code");
    saveSyntheticAccount();
    break;
  }
  process.stdout.write("Success");
} else if (args[0] === "acp") {
  assert.deepEqual(args, ["acp", "--disable-telemetry"]);
  for await (const line of createInterface({ input: process.stdin })) {
    const frame = JSON.parse(line);
    assert.equal(frame.jsonrpc, "2.0");
    if (frame.method === "initialize") {
      send({
        jsonrpc: "2.0",
        id: frame.id,
        result: {
          protocolVersion: 1,
          authMethods: [{ id: "oauth-personal" }, { id: "oauth-business" }],
        },
      });
    } else if (frame.method === "authenticate") {
      assert.ok(["oauth-personal", "oauth-business"].includes(frame.params.methodId));
      while (!existsSync(file("viewer-confirmed"))) {
        await sleep(20);
      }
      saveSyntheticAccount();
      send({ jsonrpc: "2.0", id: frame.id, result: {} });
    } else {
      throw new Error("unexpected ACP method");
    }
  }
} else if (args[0] === "--output-format") {
  assert.deepEqual(args, ["--output-format", "json", "models"]);
  assert.ok(existsSync(file("vendor-state")));
  assert.equal(readFileSync(file(".gemini/config/mcp_config.json"), "utf8"), "");
  assert.ok(existsSync(file(".gemini/config/projects")));
  assert.equal(existsSync(file(".gemini/config/hooks.json")), false);
  send({ command: { name: "models", data: { models } } });
} else {
  const model = args[2];
  assert.deepEqual(args.slice(0, 8), [
    "-p=",
    "--model",
    model,
    "--disable-slash-commands",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
  ]);
  assert.ok(args.length === 8 || (args.length === 10 && args[8] === "--conversation"));
  assert.ok(existsSync(file("vendor-state")));
  assert.notEqual(process.cwd(), home);
  assert.equal(process.env.GEMINI_API_KEY, undefined);
  const config = file(".gemini/config");
  const instructions = readFileSync(join(config, "AGENTS.md"), "utf8");
  const { mcpServers } = JSON.parse(readFileSync(join(config, "mcp_config.json"), "utf8"));
  const setup = Object.keys(mcpServers).length === 0;
  assert.equal(instructions, setup ? "" : "Current synthetic rule");
  if (!setup) {
    assert.deepEqual(mcpServers.openclaw, {
      serverUrl: "http://127.0.0.1:54123/mcp",
      headers: { Authorization: "Bearer " + "a".repeat(64) },
      tools: { safe_tool: { eager: true } },
    });
  }
  const hooks = JSON.parse(readFileSync(join(config, "hooks.json"), "utf8"));
  const { command } = hooks["openclaw-managed"].PreToolUse[0].hooks[0];
  const decide = (name) =>
    JSON.parse(
      execFileSync("/bin/sh", ["-c", command], {
        input: JSON.stringify({ toolCall: { name } }),
        encoding: "utf8",
      }),
    ).decision;
  assert.equal(decide("mcp_openclaw_safe_tool"), setup ? "deny" : "auto_approve");
  assert.equal(decide("write_file"), "deny");
  if (
    model === "fixture-ineligible" ||
    (model === "fixture-verification" && !existsSync(file("verification-completed")))
  ) {
    send({
      event: "result",
      result: {
        status: "ERROR",
        error:
          "Eligibility check failed: This account is not eligible for Antigravity. Please verify your account in your browser to continue: " +
          (model === "fixture-verification"
            ? "https://accounts.google.com/verify?state=PRIVATE_FIXTURE"
            : "PRIVATE_FIXTURE"),
      },
    });
    process.exitCode = 1;
  } else if (setup) {
    send({ event: "init", conversation_id: cursor, init: { model } });
    for await (const line of createInterface({ input: process.stdin })) {
      assert.deepEqual(JSON.parse(line), {
        event: "user",
        message: { content: "Reply with exactly openclaw-ready. Do not use tools." },
      });
      appendFileSync(file("setup-prompts"), "1\n");
      send({
        event: "result",
        result: { status: "SUCCESS", response: "openclaw-ready", conversation_id: cursor },
      });
    }
  } else {
    appendFileSync(file("turn-starts"), model + "\n");
    send({ event: "init", conversation_id: cursor, init: { model } });
    let prompts = 0;
    for await (const line of createInterface({ input: process.stdin })) {
      assert.deepEqual(JSON.parse(line), {
        event: "user",
        message: { content: "Synthetic prompt" },
      });
      prompts++;
      appendFileSync(file("turn-prompts"), model + "\n");
    }
    assert.equal(prompts, 1);
    if (model === "fixture-cancel") {
      process.once("SIGTERM", () => {
        writeFileSync(file("cancel-term"), "received");
        process.exit(0); // Native success cannot override the client's cancellation.
      });
      const nested = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "inherit",
      });
      writeFileSync(file("descendant"), String(nested.pid));
      await new Promise(() => {});
    }
    send({
      event: "result",
      result: { status: "SUCCESS", response: "Synthetic response", conversation_id: cursor },
    });
    if (model === "fixture-spoof") {
      // Alternate encoding must not let native stdout attest service cleanup.
      process.stdout.write('{"event":"openclaw_service_\\u0065xit", "ok":true}\n');
      process.stderr.write("Synthetic vendor diagnostic must not escape\n");
    }
  }
}
