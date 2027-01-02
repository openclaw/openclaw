import { EventEmitter, once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { WebSocketServer } from "ws";

export const envKey = "OPENCLAW_SMOKE_REMOTE_CREDENTIAL";
const page = readFileSync(new URL("remote-connection-fixture.html", import.meta.url), "utf8");
const labels = {
  bootstrap_received: "Native dashboard bridge installed",
  credential_matches: "Native connection used the current credential",
  gateway_matches: "Saved Gateway destination retained",
  url_has_no_credentials: "Dashboard URL has no credentials",
  reference_retained: "Saved SecretRef retained",
  resolved_bytes_absent: "No resolved credential bytes in config",
  config_unchanged: "Saved configuration unchanged",
};

export function savedConfig(source, credential, url) {
  const file = source === "file";
  const fixture = file
    ? { source, path: "~/.openclaw/reconnect-secret", mode: "singleValue" }
    : { source, allowlist: [envKey] };
  return {
    secrets: { providers: { fixture } },
    gateway: {
      mode: "remote",
      remote: {
        transport: "direct",
        url,
        [credential]: { source, provider: "fixture", id: file ? "value" : envKey },
      },
    },
  };
}

export function checkConfig({ configPath, original, credential, values }) {
  try {
    const raw = readFileSync(configPath, "utf8");
    const parsed = JSON.parse(raw);
    return {
      reference_retained: isDeepStrictEqual(
        parsed?.gateway?.remote?.[credential],
        original.gateway.remote[credential],
      ),
      resolved_bytes_absent: !values.some((value) => raw.includes(value)),
      config_unchanged: isDeepStrictEqual(parsed, original),
    };
  } catch {
    return null;
  }
}

function verify(launch, payload) {
  const dashboard = {
    bootstrap_received: payload.nativeConnectAuth === true,
    gateway_matches: payload.gatewayMatches === true,
    url_has_no_credentials: payload.cleanUrl === true,
  };
  const saved = checkConfig(launch);
  const connected = launch.matched;
  const checks = {
    ...dashboard,
    ...(connected == null ? {} : { credential_matches: connected }),
    ...saved,
  };
  let code = "PASS";
  if (connected == null) code = "NATIVE_STARTUP_TIMEOUT";
  else if (!saved) code = "SAVED_CONFIG_UNREADABLE";
  else if (!connected) code = "NATIVE_AUTH_MISMATCH";
  else if (!Object.values(dashboard).every(Boolean)) code = "DASHBOARD_MISMATCH";
  else if (!saved.reference_retained) code = "SECRET_REF_REPLACED";
  else if (!saved.resolved_bytes_absent) code = "RESOLVED_BYTES_PERSISTED";
  else if (!saved.config_unchanged) code = "SAVED_CONFIG_CHANGED";
  return { phase: launch.phase, passed: code === "PASS", code, checks };
}

class Launch extends EventEmitter {
  page = 0;
  ready = null;
  matched = null;
  result = null;
  resultClient = null;
  firstFailure = null;

  constructor({ phase, credential, source, label, original, configPath, values }) {
    super();
    Object.assign(this, { phase, credential, original, configPath, values: [...values] });
    this.html = page
      .replace(
        "__FIXTURE_LABEL__",
        [label, source + " " + credential, phase].join(" | ").toUpperCase(),
      )
      .replace("__CHECK_LABELS__", JSON.stringify(labels))
      .replace("__GATEWAY_URL__", JSON.stringify(original.gateway.remote.url))
      .replace("__PHASE__", JSON.stringify(phase));
  }

  load() {
    this.page++;
    this.result = this.resultClient = null;
    this.emit("change");
    return this.html.replaceAll("__PAGE__", String(this.page));
  }

  async waitForConnection(number, timeout = 15000) {
    if (number !== this.page || this.matched !== null) return;
    let timer;
    await new Promise((resolve) => {
      const finish = () => {
        this.off("change", finish);
        clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(finish, timeout);
      this.once("change", finish);
    });
  }

  finish(client, matched) {
    if (this.matched === false) return;
    this.ready = matched ? client : null;
    this.matched = matched;
    if (!matched) {
      this.firstFailure ??= {
        phase: this.phase,
        passed: false,
        code: "NATIVE_AUTH_MISMATCH",
        checks: { credential_matches: false },
      };
    }
    this.emit("change");
  }

  disconnect(client) {
    if (this.ready === client) this.ready = this.matched = null;
  }

  current(result) {
    return (
      result &&
      this.result === result &&
      (!result.passed || (this.ready && this.ready === this.resultClient))
    );
  }

  verifyPage(payload) {
    const outcome = verify(this, payload);
    const previous = this.result;
    if (
      previous &&
      ((previous.page_code ?? previous.code) !== "PASS" ||
        (outcome.passed && this.resultClient === this.ready))
    )
      return previous;
    // Reloads can replace the latest view, never the first failed assertion.
    const first = this.firstFailure;
    let heading;
    if (first) {
      const origin = first.page ? "page " + first.page : "native sign-in";
      heading = "FAIL: " + first.code + " at " + origin;
      if (outcome.code !== first.code) heading += ". Current check " + outcome.code;
      Object.assign(outcome, {
        first_failure: first,
        page_code: outcome.code,
        code: first.code,
        passed: false,
      });
    } else {
      heading = outcome.passed ? "PASS: " + this.phase + " reconnect" : "FAIL: " + outcome.code;
    }
    this.resultClient = this.ready;
    this.result = { ...outcome, page: this.page, heading: heading + " (page " + this.page + ")" };
    if (!outcome.passed) this.firstFailure ??= this.result;
    return this.result;
  }

  accept(client) {
    let accepted = false;
    let refreshRequested = false;
    const send = (value) => client.send(JSON.stringify(value));
    client.on("error", () => client.terminate());
    client.on("close", () => this.disconnect(client));
    send({
      type: "event",
      event: "connect.challenge",
      payload: { nonce: "quickchat-fixture", ts: Date.now() },
    });
    client.on("message", (bytes, binary) => {
      try {
        if (binary) return client.terminate();
        const { type, id, method, params } = JSON.parse(bytes.toString());
        if (type !== "req" || typeof id !== "string") return client.terminate();
        const reply = (payload) => send({ type: "res", id, ok: true, payload });
        if (method === "connect") {
          accepted =
            params?.role === "operator" &&
            isDeepStrictEqual(params.auth, { [this.credential]: this.values.at(-1) });
          refreshRequested = false;
          if (!accepted) return this.finish(client, false);
          return reply({
            type: "hello-ok",
            protocol: 4,
            auth: { method: this.credential, role: "operator", scopes: ["operator.read"] },
            features: { methods: ["agents.list", "config.get", "chat.send"] },
          });
        }
        if (!accepted) return;
        if (method === "agents.list")
          return reply({
            defaultId: "main",
            mainKey: "main",
            scope: "per-sender",
            agents: [{ id: "main" }],
          });
        if (method === "config.get") {
          // Startup reads config before the operator session is installed. Only
          // an installed session processes config.changed and requests a refresh.
          if (refreshRequested) this.finish(client, true);
          else {
            refreshRequested = true;
            send({ type: "event", event: "config.changed", payload: {} });
          }
          reply({ config: {} });
        }
      } catch {
        client.terminate();
      }
    });
  }
}

export async function startFixture() {
  let current;
  // Bind keep-alive requests and upgrades to the launch that accepted the socket.
  const sockets = new WeakMap();
  const ws = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  const http = createServer((req, res) => {
    const launch = sockets.get(req.socket);
    const reply = (status, body = "", type = "text/plain") => {
      res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
      res.end(body);
    };
    if (!launch || launch !== current) return reply(410);
    if (req.method === "GET" && req.url === "/fixture/")
      return reply(200, launch.load(), "text/html; charset=utf-8");
    if (req.method === "GET" && req.url === "/favicon.ico") return reply(204);
    if (req.method !== "POST" || req.url !== "/fixture/verify") return reply(404);
    const size = Number(req.headers["content-length"]);
    if (!(size > 0 && size <= 8192)) return reply(400);
    const chunks = [];
    req.on("error", () => res.destroy());
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", async () => {
      try {
        const payload = JSON.parse(Buffer.concat(chunks).toString());
        if (payload?.phase !== launch.phase || !launch.page) return reply(400);
        await launch.waitForConnection(payload.page);
        if (launch !== current || payload.page !== launch.page) return reply(410);
        reply(200, JSON.stringify(launch.verifyPage(payload)), "application/json");
      } catch {
        reply(400);
      }
    });
  });
  http.on("connection", (socket) => sockets.set(socket, current));
  http.on("upgrade", (req, socket, head) => {
    const launch = sockets.get(socket);
    if (!launch || launch !== current || req.url !== "/fixture/") return socket.destroy();
    socket.setTimeout(90000, () => socket.destroy());
    ws.handleUpgrade(req, socket, head, (client) => launch.accept(client));
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  function reset() {
    current?.emit("change");
    current = undefined;
    for (const client of ws.clients) client.terminate();
    http.closeAllConnections();
  }
  return {
    url: "ws://127.0.0.1:" + http.address().port + "/fixture/",
    start(options) {
      reset();
      current = new Launch(options);
      return current;
    },
    reset,
    async close() {
      reset();
      ws.close();
      await new Promise((resolve) => http.close(resolve));
    },
  };
}
