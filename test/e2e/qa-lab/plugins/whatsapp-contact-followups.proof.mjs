import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const fromWhatsApp = createRequire(resolve("extensions/whatsapp/package.json"));
const { proto, initAuthCreds, BufferJSON, decodeBinaryNode } = await import(
  fromWhatsApp.resolve("baileys")
);
const packets = new Map();
const readReceipts = new Set();
const queuedRevoke = process.argv.includes("--queued-revoke");
const queueMode = process.argv.find((arg) => arg.startsWith("--queue-mode="))?.slice(13);
let blockedModel;
let releaseModel;
let installed = false;
globalThis.fixturePacket = (key) => {
  assert(packets.has(key));
  return packets.get(key);
};
globalThis.decodeGroupQuery = async (frame, decode) => {
  let node;
  try {
    node = await decode(frame);
  } catch (error) {
    if (!/^Unsupported WhatsApp (dictionary|single-byte) token: [0-9:]+\.$/.test(error.message)) {
      throw error;
    }
    node = await decodeBinaryNode(frame);
    const query = node.content?.[0];
    if (
      node.tag !== "iq" ||
      node.attrs.xmlns !== "w:g2" ||
      query?.tag !== "query" ||
      query.attrs.request !== "interactive"
    ) {
      throw error;
    }
    console.log("PROOF simulator group metadata query:", error.message);
  }
  if (node.tag === "receipt" && node.attrs.type === "read") {
    readReceipts.add(node.attrs.id);
    for (const child of node.content ?? []) {
      if (child.tag === "list") {
        for (const item of child.content ?? []) {
          readReceipts.add(item.attrs.id);
        }
      }
    }
  }
  return node;
};
const hook = registerHooks({
  load(url, context, next) {
    const result = next(url, context);
    if (!url.endsWith("/servers/whatsapp-baileys-websocket.js")) {
      return result;
    }
    const source = Buffer.from(result.source).toString();
    const original = "return encodePlaintextConversationMessage(message.conversation);";
    const decode = "decodeBinaryNode(this.#transport.decrypt(frame))";
    assert(source.includes(original) && source.includes(decode));
    installed = true;
    return {
      ...result,
      source: source
        .replace(original, "return globalThis.fixturePacket(message.conversation);")
        .replace(
          decode,
          "globalThis.decodeGroupQuery(this.#transport.decrypt(frame), decodeBinaryNode)",
        ),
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
  for await (const chunk of req) {
    body += chunk;
  }
  const input = JSON.parse(body);
  requests.push(
    input.messages
      .flatMap(({ content }) =>
        typeof content === "string" ? [content] : (content ?? []).map((part) => part.text),
      )
      .join("\n"),
  );
  if (blockedModel) {
    const wait = blockedModel;
    blockedModel = undefined;
    await wait;
  }
  const base = {
    id: "chatcmpl-proof",
    object: "chat.completion.chunk",
    model: input.model,
    created: Math.floor(Date.now() / 1000),
  };
  const message = { role: "assistant", content: "NO_REPLY" };
  if (!input.stream) {
    res.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, message, finish_reason: "stop" }],
      }),
    );
    return;
  }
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
  messages: {
    inbound: { debounceMs: 0, byChannel: { whatsapp: 0 } },
    ...(queueMode ? { queue: { mode: queueMode, debounceMsByChannel: { whatsapp: 0 } } } : {}),
  },
  ...(process.env.HTTPS_PROXY ? { proxy: { proxyUrl: process.env.HTTPS_PROXY } } : {}),
  plugins: { entries: { whatsapp: { enabled: true } } },
};
writeFileSync(root + "/openclaw.json", JSON.stringify(config), { mode: 0o600 });
await new Promise((done) => {
  portProbe.close(done);
});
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
for (const stream of [gw.stdout, gw.stderr]) {
  stream.on("data", (chunk) => {
    log = (log + chunk).slice(-32000);
  });
}
async function until(predicate, label, ms) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (gw.exitCode !== null || gw.signalCode) {
      throw new Error("Gateway exited during " + label + ": " + (gw.signalCode ?? gw.exitCode));
    }
    if (Date.now() >= end) {
      const health = await fetch("http://127.0.0.1:" + port + "/healthz", {
        signal: AbortSignal.timeout(3000),
      }).then(
        (res) => res.status,
        () => "unreachable",
      );
      throw new Error("Timeout waiting for " + label + "; Gateway health=" + health);
    }
    await delay(200);
  }
}
async function send(chatJid, messageId, message, authorJid = senderJid) {
  packets.set(
    messageId,
    Buffer.from(proto.Message.encode(proto.Message.fromObject(message)).finish()),
  );
  const response = await fetch(manifest.endpoints.adminInboundUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "x-crabline-admin-token": manifest.adminToken },
    body: JSON.stringify({
      chatJid,
      senderJid: authorJid,
      pushName: authorJid === senderJid ? "Alice" : "Bob",
      messageId,
      text: messageId,
    }),
    signal: AbortSignal.timeout(15000),
  });
  assert(response.ok, "simulated inbound HTTP " + response.status);
  const { delivery } = await response.json();
  console.log("PROOF inbound", messageId, delivery);
  assert.equal(delivery, "delivered", "simulator did not deliver " + messageId);
}
async function proveQueuedRevoke() {
  const chat = "120363000000000009@g.us";
  const bob = "15550000002@s.whatsapp.net";
  const name = "Deleted Contact Example";
  const phone = "+12025550199";
  const card = {
    contactMessage: {
      displayName: name,
      vcard: [
        "BEGIN:VCARD",
        "VERSION:3.0",
        "FN:" + name,
        "TEL;TYPE=CELL:" + phone,
        "END:VCARD",
        "",
      ].join("\r\n"),
    },
  };
  const mention = { mentionedJid: [selfJid] };
  const start = requests.length;
  ({ promise: blockedModel, resolve: releaseModel } = Promise.withResolvers());
  await send(
    chat,
    "BUSY",
    {
      extendedTextMessage: { text: "@15550000000 Start a long task", contextInfo: mention },
    },
    bob,
  );
  await until(() => requests.length === start + 1, "held model request", 120000);
  await send(chat, "DELETEDCARD", card);
  await until(() => readReceipts.has("DELETEDCARD"), "contact processed", 30000);
  await send(
    chat,
    "QUEUEDQUESTION",
    {
      extendedTextMessage: {
        text: "@15550000000 What number is on Alice's contact card?",
        contextInfo: {
          ...mention,
          participant: senderJid,
          stanzaId: "DELETEDCARD",
          quotedMessage: card,
        },
      },
    },
    bob,
  );
  await send(chat, "REVOKE", {
    protocolMessage: {
      key: { remoteJid: chat, id: "DELETEDCARD", participant: senderJid, fromMe: false },
      type: proto.Message.ProtocolMessage.Type.REVOKE,
    },
  });
  await until(() => readReceipts.has("REVOKE"), "revoke processed", 30000);
  assert.equal(requests.length, start + 1, "queued question started before revoke");
  let questionIngressStatus;
  try {
    const state = new DatabaseSync(root + "/state/openclaw.sqlite", { readOnly: true });
    try {
      questionIngressStatus = state
        .prepare("SELECT status FROM channel_ingress_events WHERE event_id LIKE ?")
        .all("%QUEUEDQUESTION%")
        .map((row) => row.status);
    } finally {
      state.close();
    }
  } catch (error) {
    questionIngressStatus = "unavailable: " + error.message;
  }
  releaseModel();
  await until(() => requests.length === start + 2, "queued question model request", 120000);
  const prompt = requests[start + 1];
  const result = {
    scenario: "queued-quoted-contact-revoked",
    transport: "Crabline simulator, real unmodified Gateway and bundled WhatsApp plugin",
    queueMode: queueMode ?? "stock default (no messages.queue config)",
    liveMeta: false,
    questionDeferredWhenRevokeProcessed: true,
    questionIngressStatusAfterRevoke: questionIngressStatus,
    revokeProcessedBeforeModelRequest: true,
    questionPresent: prompt.includes("What number is on Alice's contact card?"),
    replyTargetPresent:
      /reply target of current user message|reply chain of current user message/i.test(prompt),
    historyPresent: /chat history since last reply|recent chat history/i.test(prompt),
    contactNamePresent: prompt.includes(name),
    contactNumberPresent: prompt.includes(phone),
    rawVcardPresent: prompt.includes("BEGIN:VCARD"),
    linesWithDeletedContact: prompt
      .split("\n")
      .filter((line) => line.includes(name) || line.includes(phone)),
  };
  const output = resolve(
    process.env.OPENCLAW_PROOF_OUTPUT_DIR ?? ".artifacts/qa-e2e/whatsapp-contact-revoke",
  );
  mkdirSync(output, { recursive: true });
  writeFileSync(
    output + "/queued-revoke-" + (queueMode ?? "default") + ".json",
    JSON.stringify(result, null, 2) + "\n",
  );
  console.log("PROOF " + JSON.stringify(result));
  assert(result.questionPresent, "queued question missing");
  assert(!result.rawVcardPresent, "raw vCard leaked into model request");
  if (result.contactNamePresent || result.contactNumberPresent) {
    console.log("PROOF RED deleted contact name or number reached the queued model request");
    process.exitCode = 10;
  } else {
    console.log("PROOF GREEN queued model request excludes revoked contact details");
  }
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
  for (const [index, scenario] of (queuedRevoke
    ? []
    : ["control", "quote", "combined", "history"]
  ).entries()) {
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
    const prompt = requests[start];
    const row = {
      scenario,
      history: /chat history since last reply|recent chat history/i.test(prompt),
      quote: /reply target of current user message|reply chain of current user message/i.test(
        prompt,
      ),
      placeholders: prompt.split("<contact>").length - 1,
      name: prompt.includes(name),
      phones: phones.filter((phone) => prompt.includes(phone)).length,
      rawVcard: prompt.includes("BEGIN:VCARD"),
      question: prompt.includes("What is the name and number"),
    };
    console.log("PROOF " + JSON.stringify(row));
    rows.push(row);
    await delay(1000);
    assert.equal(requests.length, start + 1, "unexpected extra turn");
  }
  console.log("PROOF Gateway", {
    exit: gw.exitCode,
    signal: gw.signalCode,
    disconnects: log.split("Web connection closed").length - 1,
  });
  const complete = (row) => row.name && row.phones === 2;
  for (const row of rows) {
    const { scenario } = row;
    assert(!row.rawVcard, "raw vCard in " + scenario);
    assert(row.placeholders >= 1, "missing contact placeholder " + scenario);
    assert.equal(
      row.history,
      scenario === "history" || scenario === "combined",
      "unexpected history " + scenario,
    );
    assert.equal(
      row.quote,
      scenario === "quote" || scenario === "combined",
      "unexpected reply context " + scenario,
    );
    if (scenario === "control") {
      assert(complete(row), "control missing contact details");
    } else {
      assert(row.question, "missing question in " + scenario);
    }
  }
  if (queuedRevoke) {
    await proveQueuedRevoke();
  } else if (rows.slice(1).every((row) => !row.name && row.phones === 0)) {
    console.log("PROOF RED reproduced on all three follow-ups, mentioned control passed");
    process.exitCode = 10;
  } else if (rows.every(complete)) {
    console.log("PROOF GREEN all four cases preserved the name and both numbers");
  } else {
    throw new Error("partial result, inspect rows");
  }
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
  releaseModel?.();
  const kill = (signal) => {
    try {
      process.kill(-gw.pid, signal);
    } catch {}
  };
  kill("SIGTERM");
  if (gw.exitCode === null && !gw.signalCode) {
    await Promise.race([once(gw, "exit"), delay(6000)]);
  }
  kill("SIGKILL");
  await wa.close();
  model.closeAllConnections();
  model.close();
  rmSync(root, { recursive: true, force: true });
  console.log(
    "PROOF cleanup: isolated Gateway terminated, simulator and model closed, synthetic state removed",
  );
}
