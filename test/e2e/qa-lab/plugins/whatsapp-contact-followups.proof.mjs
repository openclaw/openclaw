import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const fromWhatsApp = createRequire(resolve("extensions/whatsapp/package.json"));
const { proto, initAuthCreds, BufferJSON } = await import(fromWhatsApp.resolve("baileys"));
const packets = new Map();
// Crabline's admin endpoint accepts text or audio. Supply real protobufs instead
// of text in its simulator process. The Gateway is a separate unmodified process.
let installed = false;
globalThis.fixturePacket = (key) => {
  assert(packets.has(key));
  return packets.get(key);
};
const hook = registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (!url.endsWith("/servers/whatsapp-baileys-websocket.js")) return result;
    const source = Buffer.from(result.source).toString();
    const original = "return encodePlaintextConversationMessage(message.conversation);";
    assert(source.includes(original));
    installed = true;
    return {
      ...result,
      source: source.replace(original, "return globalThis.fixturePacket(message.conversation);"),
    };
  },
});
const { startWhatsAppServer } = await import("@openclaw/crabline");
hook.deregister();
assert(installed);
const selfJid = "15550000000@s.whatsapp.net";
const senderJid = "15550000001@s.whatsapp.net";
const root = mkdtempSync(tmpdir() + "/wa-probe-");
const authDir = root + "/synthetic";
mkdirSync(authDir, { mode: 0o700 });
const creds = initAuthCreds();
creds.me = { id: selfJid, name: "Test Bot" };
writeFileSync(authDir + "/creds.json", JSON.stringify(creds, BufferJSON.replacer), { mode: 0o600 });
const wa = await startWhatsAppServer({ selfJid, recorderPath: root + "/wire.jsonl" });
const { manifest } = wa;
const requests = [];
const model = createServer(async (req, res) => {
  if (!req.url.endsWith("/chat/completions")) {
    res.writeHead(404).end();
    return;
  }
  let body = "";
  for await (const chunk of req) body += chunk;
  const input = JSON.parse(body);
  const last = input.messages.findLast((m) => m.role === "user")?.content;
  requests.push({
    last: typeof last === "string" ? last : last?.map((p) => p.text).join("\n") || "",
    all: body,
  });
  const base = {
    id: "chatcmpl-proof",
    object: "chat.completion.chunk",
    model: input.model,
    created: Math.floor(Date.now() / 1000),
  };
  const message = { role: "assistant", content: "NO_REPLY" };
  if (!input.stream)
    return res
      .writeHead(200, { "Content-Type": "application/json" })
      .end(
        JSON.stringify({
          ...base,
          object: "chat.completion",
          choices: [{ index: 0, message, finish_reason: "stop" }],
        }),
      );
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const choice of [
    { index: 0, delta: message, finish_reason: null },
    { index: 0, delta: {}, finish_reason: "stop" },
  ]) {
    res.write("data: " + JSON.stringify({ ...base, choices: [choice] }) + "\n\n");
  }
  res.end("data: [DONE]\n\n");
});
async function listen(s) {
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  return s.address().port;
}
const portProbe = createServer();
const port = await listen(portProbe);
const api = await listen(model);
const config = {
  gateway: {
    mode: "local",
    bind: "loopback",
    port,
    auth: { mode: "token", token: randomUUID() },
    controlUi: { enabled: false },
  },
  agents: {
    defaults: {
      model: { primary: "fixture/contact-proof" },
      workspace: root + "/workspace",
      heartbeat: { every: "0m" },
    },
  },
  models: {
    providers: {
      fixture: {
        api: "openai-completions",
        apiKey: "local-fixture",
        baseUrl: "http://127.0.0.1:" + api + "/v1",
        request: { allowPrivateNetwork: true },
        models: [
          { id: "contact-proof", name: "contact-proof", contextWindow: 128000, maxTokens: 4096 },
        ],
      },
    },
  },
  channels: {
    whatsapp: {
      enabled: true,
      accounts: { default: { enabled: true, authDir } },
      groupPolicy: "open",
      groupAllowFrom: ["*"],
      groups: { "*": { requireMention: true } },
      historyLimit: 10,
    },
  },
  messages: { inbound: { debounceMs: 0, byChannel: { whatsapp: 0 } } },
  plugins: { entries: { whatsapp: { enabled: true } } },
};
writeFileSync(root + "/openclaw.json", JSON.stringify(config), { mode: 0o600 });
await new Promise((done) => portProbe.close(done));
const gw = spawn(
  "corepack",
  ["pnpm", "openclaw", "gateway", "run", "--port", String(port), "--bind", "loopback"],
  {
    env: {
      ...process.env,
      OPENCLAW_STATE_DIR: root,
      OPENCLAW_CONFIG_PATH: root + "/openclaw.json",
      OPENCLAW_GATEWAY_PORT: String(port),
      OPENCLAW_WHATSAPP_WEB_SOCKET_URL: manifest.endpoints.baileysWebSocketUrl,
      OPENCLAW_RUN_NODE_SKIP_DTS_BUILD: "1",
      OPENCLAW_NO_RESPAWN: "1",
      OPENCLAW_SKIP_CRON: "1",
      NO_COLOR: "1",
    },
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let log = "";
for (const stream of [gw.stdout, gw.stderr])
  stream.on("data", (chunk) => {
    log = (log + chunk).slice(-32000);
  });
async function until(predicate, label, ms) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (gw.exitCode !== null || gw.signalCode || Date.now() >= end)
      throw new Error("Gateway failed during " + label + " exit=" + gw.exitCode);
    await delay(200);
  }
}
async function send(chatJid, messageId, message) {
  packets.set(
    messageId,
    Buffer.from(proto.Message.encode(proto.Message.fromObject(message)).finish()),
  );
  const response = await fetch(manifest.endpoints.adminInboundUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "x-crabline-admin-token": manifest.adminToken },
    body: JSON.stringify({ chatJid, senderJid, pushName: "Casey", messageId, text: messageId }),
    signal: AbortSignal.timeout(15000),
  });
  await response.arrayBuffer();
  assert(response.ok, "simulated inbound HTTP " + response.status);
}
try {
  await until(
    () => log.includes("Listening for WhatsApp inbound messages"),
    "WhatsApp startup",
    900000,
  );
  console.log(
    "PROOF Gateway listening for WhatsApp via local Crabline WebSocket, requireMention=true, model requests captured on loopback",
  );
  const rows = [];
  for (const [index, scenario] of ["control", "combined", "history", "quote"].entries()) {
    const chat = "12036300000000000" + index + "@g.us";
    const id = "CARD0" + index;
    const name = "Robin Example " + index;
    const phones = ["+1202555011" + index, "+1202555012" + index];
    const card = {
      contactMessage: {
        displayName: name,
        vcard: [
          "BEGIN:VCARD",
          "VERSION:3.0",
          "FN:" + name,
          ...phones.map((p) => "TEL;TYPE=CELL:" + p),
          "END:VCARD",
          "",
        ].join("\r\n"),
      },
    };
    const mention = { mentionedJid: [selfJid] };
    const start = requests.length;
    if (scenario === "control") {
      await send(chat, id, { contactMessage: { ...card.contactMessage, contextInfo: mention } });
    } else {
      if (scenario !== "quote") {
        await send(chat, id, card);
        await delay(5000);
        assert.equal(requests.length, start, "unmentioned card started a turn");
      }
      const contextInfo =
        scenario === "history"
          ? mention
          : { ...mention, participant: senderJid, stanzaId: id, quotedMessage: card };
      await send(chat, "ASK0" + index, {
        extendedTextMessage: {
          text: "@15550000000 What is the name and number on that card?",
          contextInfo,
        },
      });
    }
    await until(() => requests.length > start, scenario + " model request", 120000);
    const { last, all } = requests[start];
    const fence = /```json\s*([\s\S]*?)\s*```/g;
    const blocks = [...last.matchAll(fence)].map((m) => JSON.parse(m[1]));
    const outside = last.replace(fence, "");
    const fields = [name, ...phones];
    const row = {
      scenario,
      quietCard: scenario === "history" || scenario === "combined",
      history: /chat history since last reply|recent chat history/i.test(last),
      quote: /reply target of current user message|reply chain of current user message/i.test(last),
      placeholders: last.split("<contact>").length - 1,
      name: all.includes(name),
      phones: phones.filter((p) => all.includes(p)).length,
      fenced: blocks.some((obj) => fields.every((f) => JSON.stringify(obj).includes(f))),
      inline: fields.some((f) => outside.includes(f)),
      rawVcard: all.includes("BEGIN:VCARD"),
    };
    console.log("PROOF " + JSON.stringify(row));
    rows.push(row);
    assert(!row.inline && !row.rawVcard, "unfenced contact details");
    assert(row.placeholders >= 1, "missing contact placeholder " + scenario);
    assert.equal(row.history, row.quietCard, "unexpected history " + scenario);
    assert.equal(
      row.quote,
      scenario === "combined" || scenario === "quote",
      "unexpected reply context " + scenario,
    );
    if (scenario === "control")
      assert(row.fenced && row.phones === 2 && row.name, "control missing structured contact");
    else assert(last.includes("What is the name and number"), "missing question");
    await delay(1000);
    assert.equal(requests.length, start + 1, "unexpected extra turn");
  }
  const missing = rows.slice(1).filter((row) => !row.name && !row.phones && !row.fenced);
  if (missing.length === 3) {
    console.log("PROOF RED reproduced on all three follow-ups, mentioned control passed");
    process.exitCode = 10;
  } else if (rows.every((row) => row.name && row.phones === 2 && row.fenced))
    console.log("PROOF GREEN all four cases preserved contact details in fenced JSON");
  else throw new Error("partial result, inspect rows");
} catch (error) {
  console.error("SETUP_OR_ASSERTION_FAILURE", error.message);
  const safe = log
    .split("\n")
    .filter(
      (s) =>
        /error|invalid|warn|fail|unrecognized|unknown|started|whatsapp|building|missing/i.test(s) &&
        !/access.token|secret|bearer|auth|api.key|token|vcard|@|\+\d{8}/i.test(s),
    );
  console.error(
    safe
      .slice(-14)
      .map((s) => s.slice(0, 260))
      .join("\n"),
  );
  process.exitCode = 2;
} finally {
  const kill = (signal) => {
    try {
      process.kill(-gw.pid, signal);
    } catch {}
  };
  kill("SIGTERM");
  if (gw.exitCode === null && !gw.signalCode) await Promise.race([once(gw, "exit"), delay(6000)]);
  kill("SIGKILL");
  await wa.close();
  model.closeAllConnections();
  model.close();
  rmSync(root, { recursive: true, force: true });
}
