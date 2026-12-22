// Keep this preload Node-only: importing the driver's SDK would mix the two runtimes.
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import * as inspector from "node:inspector";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, threadId } from "node:worker_threads";

/** @typedef {{kind:string, at:number, data:Record<string,unknown>}} Observation */
const key = Buffer.alloc(16, 1);
/** @param {string|Uint8Array} bytes */
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
/** Node-only protocol validation, intentionally without an OpenClaw import.
 * @param {unknown} value @returns {Record<string,unknown>} */
function object(value) {
  assert(value !== null && typeof value === "object" && !Array.isArray(value));
  return /** @type {Record<string,unknown>} */ (value);
}

/** @param {string} root */
export function runtimeFiles(root) {
  /** @type {Array<{path:string,sha256:string}>} */
  const files = [];
  /** @param {string} dir */
  function visit(dir) {
    for (const name of readdirSync(dir).toSorted()) {
      if (name === "node_modules") {
        continue;
      }
      const filename = path.join(dir, name);
      const info = lstatSync(filename);
      if (info.isDirectory()) {
        visit(filename);
      } else if (info.isFile() && /\.[cm]?js$/.test(name)) {
        files.push({ path: path.relative(root, filename), sha256: hash(readFileSync(filename)) });
      }
      assert(files.length <= 512, "unexpected plugin runtime inventory size");
    }
  }
  visit(root);
  assert(files.length > 0, "generated plugin runtime is missing");
  return files;
}

/** @param {{upstreamBaseUrl:string, deadlineMs:number}} options */
export async function startZalouserFixture(options) {
  const upstream = new URL(options.upstreamBaseUrl);
  assert(upstream.protocol === "http:" && upstream.hostname === "127.0.0.1");
  assert(options.deadlineMs > Date.now());
  const token = randomUUID();
  const lifetime = new AbortController();
  const changes = new EventEmitter();
  /** @type {Error|undefined} */
  let firstFailure;
  /** @type {Observation[]} */
  const records = [];
  /** @type {Set<Promise<void>>} */
  const handlers = new Set();
  /** @type {{prompt:string,text:string,count:number,verified:boolean}|undefined} */
  let armed;
  const expiry = setTimeout(
    () => lifetime.abort(new Error("fixture deadline")),
    options.deadlineMs - Date.now(),
  );
  /** @param {string} kind @param {Record<string,unknown>} data @param {number} [at] */
  function record(kind, data, at = performance.now()) {
    assert(records.length < 256, "fixture observation limit");
    records.push({ kind, at, data });
    changes.emit("change");
  }
  /** @param {import("node:http").IncomingMessage} request @param {number} limit */
  async function body(request, limit) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      assert(size <= limit, "fixture body limit");
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  /** @param {import("node:http").IncomingMessage} req @param {import("node:http").ServerResponse} res */
  async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const signal = AbortSignal.any([
      lifetime.signal,
      AbortSignal.timeout(Math.max(1, options.deadlineMs - Date.now())),
    ]);
    if (url.pathname.startsWith("/" + token + "/v1/")) {
      const route = url.pathname.slice(token.length + 1);
      assert(
        (req.method === "POST" && route === "/v1/responses") ||
          (req.method === "GET" && route === "/v1/models"),
        "unexpected provider transport",
      );
      const raw = await body(req, 2 * 1024 * 1024);
      const expected = armed;
      if (req.method === "POST") {
        assert(expected && ++expected.count === 1, "unarmed or ambiguous model request");
      }
      const response = await fetch(new URL(route, upstream), {
        method: req.method,
        headers: { "content-type": "application/json" },
        ...(req.method === "POST" ? { body: raw } : {}),
        signal,
        redirect: "error",
      });
      assert.equal(response.status, 200);
      const contentType = response.headers.get("content-type");
      assert(contentType);
      res.writeHead(response.status, { "content-type": contentType });
      const chunks = [];
      let size = 0;
      let firstForwardedAt;
      assert(response.body);
      for await (const chunk of response.body) {
        size += chunk.length;
        assert(size <= 2 * 1024 * 1024, "provider response limit");
        chunks.push(Buffer.from(chunk));
        if (req.method === "POST" && firstForwardedAt === undefined) {
          assert(expected);
          firstForwardedAt = performance.now();
          record("model-start", { promptSha256: hash(expected.prompt) }, firstForwardedAt);
        }
        if (!res.write(chunk)) {
          await once(res, "drain", { signal });
        }
      }
      const finishedAt = performance.now();
      if (req.method === "POST") {
        assert(
          expected && firstForwardedAt !== undefined && contentType.includes("text/event-stream"),
        );
        let text = "";
        let completed = 0;
        for (const frame of Buffer.concat(chunks)
          .toString("utf8")
          .split(/\r?\n\r?\n/)) {
          const data = frame
            .split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart())
            .join("\n");
          if (!data || data === "[DONE]") {
            continue;
          }
          const event = object(JSON.parse(data));
          assert(event.type !== "response.failed" && event.type !== "error", "model failure");
          if (event.type === "response.output_text.delta") {
            const delta = event.delta;
            if (typeof delta !== "string") {
              throw new TypeError("model output delta must be a string");
            }
            text += delta;
          }
          if (event.type === "response.completed") {
            completed++;
          }
        }
        assert.equal(completed, 1);
        assert.equal(text, expected.text, "returned model bytes changed");
        const debug = await fetch(new URL("/debug/last-request", upstream), { signal });
        assert(debug.ok);
        const snapshot = object(await debug.json());
        assert.equal(snapshot.raw, raw.toString("utf8"), "model request correlation changed");
        assert.equal(snapshot.prompt, expected.prompt);
        assert.equal(snapshot.outcome, "success");
        assert(!snapshot.plannedToolCallId, "unexpected tool continuation");
        record("model", {
          promptSha256: hash(expected.prompt),
          text,
          textSha256: hash(text),
          firstForwardedAt,
          outputFinishedAt: finishedAt,
          cursor: snapshot.cursor,
          status: response.status,
        });
        expected.verified = true;
      }
      res.end();
      return;
    }
    assert.equal(req.headers["x-qa-token"], token, "foreign fixture request");
    const raw = await body(req, 64 * 1024);
    if (url.pathname === "/witness" && req.method === "POST") {
      record("witness", object(JSON.parse(raw.toString("utf8"))));
      res.writeHead(204).end();
      return;
    }
    assert(
      (url.pathname === "/api/message/sms" && req.method === "POST") ||
        (url.pathname === "/api/social/profile/me-v2" && req.method === "GET"),
      "unexpected Zalo transport",
    );
    const witnessHeader = req.headers["x-qa-witness"];
    assert.equal(typeof witnessHeader, "string");
    const witness = object(JSON.parse(Buffer.from(witnessHeader, "base64").toString("utf8")));
    assert.equal(witness.phase, "sdk-request");
    assert.equal(witness.path, url.pathname);
    let params = {};
    const encrypted =
      new URLSearchParams(raw.toString("utf8")).get("params") ?? url.searchParams.get("params");
    if (encrypted) {
      const decipher = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16));
      params = object(
        JSON.parse(
          Buffer.concat([
            decipher.update(Buffer.from(encrypted, "base64")),
            decipher.final(),
          ]).toString("utf8"),
        ),
      );
    }
    const receipt = "zalo-proof-" + records.length;
    const data =
      url.pathname === "/api/message/sms"
        ? { msgId: receipt }
        : { profile: { userId: "100", displayName: "Synthetic Zalo account" } };
    const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16));
    const encryptedData = Buffer.concat([
      cipher.update(JSON.stringify({ error_code: 0, data }), "utf8"),
      cipher.final(),
    ]).toString("base64");
    if (url.pathname === "/api/message/sms") {
      record("delivery", { params, receipt, witness });
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error_code: 0, data: encryptedData }));
  }
  const server = createServer((req, res) => {
    const operation = handle(req, res).catch(
      /** @param {unknown} error */ (error) => {
        const failure =
          error instanceof Error
            ? error
            : new Error(typeof error === "string" ? error : "fixture request failed", {
                cause: error,
              });
        firstFailure ??= failure;
        if (records.length < 256) {
          record("error", { message: failure.message });
        } else {
          changes.emit("change");
        }
        if (!res.headersSent) {
          res.writeHead(500);
        }
        res.end();
      },
    );
    handlers.add(operation);
    void operation.then(() => handlers.delete(operation));
  });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal: lifetime.signal });
  } catch (error) {
    clearTimeout(expiry);
    lifetime.abort(error);
    server.close();
    throw error;
  }
  const address = server.address();
  assert(address && typeof address === "object");
  const baseUrl = "http://127.0.0.1:" + address.port;
  return {
    baseUrl,
    providerBaseUrl: baseUrl + "/" + token,
    token,
    records,
    /** @param {string} prompt @param {string} text */
    armModel(prompt, text) {
      assert(
        !armed || (armed.count === 1 && armed.verified),
        "previous model request not verified",
      );
      armed = { prompt, text, count: 0, verified: false };
    },
    /** @param {(entry:Observation,index:number)=>boolean} predicate @param {number} deadlineMs
     * @param {AbortSignal} signal @returns {Promise<Observation>} */
    waitFor(predicate, deadlineMs, signal) {
      return new Promise((resolve, reject) => {
        /** @param {unknown} error @param {Observation} [value] */
        const finish = (error, value) => {
          clearTimeout(timer);
          changes.off("change", changed);
          signal.removeEventListener("abort", aborted);
          if (error) {
            const failure =
              error instanceof Error
                ? error
                : new Error(typeof error === "string" ? error : "fixture observation failed", {
                    cause: error,
                  });
            reject(failure);
          } else {
            assert(value);
            resolve(value);
          }
        };
        const changed = () => {
          if (firstFailure) {
            return finish(firstFailure);
          }
          const failure = records.find((entry) => entry.kind === "error");
          if (failure) {
            return finish(new Error(String(failure.data.message)));
          }
          const found = records.find(predicate);
          // Buffered records are observations, not proof that a deadline was met.
          // The driver compares the recorded delivery timestamp with its origin.
          if (found) {
            return finish(undefined, found);
          }
          if (Date.now() >= deadlineMs) {
            return finish(
              Object.assign(new Error("fixture observation timed out"), {
                code: "FIXTURE_TIMEOUT",
              }),
            );
          }
        };
        const aborted = () => finish(signal.reason ?? new Error("fixture observation aborted"));
        const timer = setTimeout(
          () =>
            finish(
              Object.assign(new Error("fixture observation timed out"), {
                code: "FIXTURE_TIMEOUT",
              }),
            ),
          Math.max(0, deadlineMs - Date.now()),
        );
        changes.on("change", changed);
        signal.addEventListener("abort", aborted, { once: true });
        if (signal.aborted) {
          aborted();
        } else {
          changed();
        }
      });
    },
    async stop() {
      clearTimeout(expiry);
      lifetime.abort(new Error("fixture stopping"));
      server.closeAllConnections();
      await new Promise((resolve, reject) => {
        server.close((error) => {
          if (error) {
            const failure =
              error instanceof Error
                ? error
                : new Error(typeof error === "string" ? error : "fixture server close failed", {
                    cause: error,
                  });
            reject(failure);
          } else {
            resolve();
          }
        });
      });
      await Promise.allSettled(handlers);
      assert.equal(changes.listenerCount("change"), 0, "unjoined fixture observations");
    },
  };
}

function installZalouserFixture() {
  const baseUrl = process.env.OPENCLAW_QA_ZALOUSER_FIXTURE_URL;
  if (!baseUrl || !isMainThread || !process.argv.includes("gateway")) {
    return;
  }
  assert.equal(process.versions.node.split(".")[0], "24");
  const bundled = process.env.OPENCLAW_BUNDLED_PLUGINS_DIR;
  assert(bundled);
  const root = realpathSync(path.join(bundled, "zalouser"));
  const inventory = runtimeFiles(root);
  const runtimeHash = hash(JSON.stringify(inventory));
  assert.equal(runtimeHash, process.env.OPENCLAW_QA_ZALOUSER_RUNTIME_HASH);
  const require = createRequire(path.join(root, "package.json"));
  const sdkPath = realpathSync(require.resolve("zca-js"));
  const sdkSha256 = hash(readFileSync(sdkPath));
  const sdk = require("zca-js");
  const sdkRoot = path.resolve(path.dirname(sdkPath), "../..");
  const packageJson = object(JSON.parse(readFileSync(path.join(sdkRoot, "package.json"), "utf8")));
  assert.equal(packageJson.name, "zca-js");
  assert.equal(packageJson.version, "2.2.0");
  const exports = object(object(packageJson.exports)["."]);
  assert(typeof exports.require === "string");
  assert.equal(realpathSync(path.join(sdkRoot, exports.require)), sdkPath);
  const { CookieJar } = createRequire(sdkPath)("tough-cookie");
  const files = new Map(inventory.map((entry) => [entry.path, entry.sha256]));
  const token = process.env.OPENCLAW_QA_ZALOUSER_FIXTURE_TOKEN;
  assert(token);
  if (process.env.OPENCLAW_QA_ZALOUSER_PROFILE === "1") {
    inspector.open(0, "127.0.0.1", false);
  }
  /** @param {string} phase @param {string} [requestPath] */
  function witness(phase, requestPath) {
    const previous = Error.stackTraceLimit;
    Error.stackTraceLimit = 40;
    const stack = new Error().stack ?? "";
    Error.stackTraceLimit = previous;
    const caller = [];
    for (const frame of stack.split("\n")) {
      const match = frame.match(/(?:\()(file:\/\/[^)]+|\/[^)]+):(\d+):(\d+)\)?$/);
      if (!match) {
        continue;
      }
      try {
        const filename = realpathSync(
          match[1].startsWith("file:") ? fileURLToPath(match[1]) : match[1],
        );
        const relative = path.relative(root, filename);
        if (relative.startsWith("..") || path.isAbsolute(relative)) {
          continue;
        }
        const digest = hash(readFileSync(filename));
        if (files.get(relative) === digest) {
          caller.push({ path: relative, sha256: digest });
        }
      } catch {
        /* Native and virtual frames have no physical file. */
      }
    }
    assert(caller.length > 0, "caller outside the selected staged Zalo runtime");
    return {
      phase,
      path: requestPath,
      pid: process.pid,
      threadId,
      isMainThread,
      stagedRoot: root,
      node: process.versions.node,
      runtimeHash,
      sdkSha256,
      caller,
      inspectorUrl: inspector.url(),
    };
  }
  /** @param {{polyfill:typeof fetch}} options */
  function api(options) {
    assert.equal(typeof options.polyfill, "function");
    const cookie = new CookieJar();
    cookie.setCookieSync(
      "zpsid=synthetic; Domain=zalouser.example; Path=/",
      "https://zalouser.example",
    );
    /** Preserve the supplied send-context fetch and its signal/handoff checks.
     * @type {typeof fetch} */
    const polyfill = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      assert.equal(url.origin, "https://zalouser.example");
      assert(
        (url.pathname === "/api/message/sms" && method === "POST") ||
          (url.pathname === "/api/social/profile/me-v2" && method === "GET"),
        "unexpected SDK request",
      );
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      headers.set("x-qa-token", token);
      headers.set(
        "x-qa-witness",
        Buffer.from(JSON.stringify(witness("sdk-request", url.pathname))).toString("base64"),
      );
      const target = new URL(url.pathname + url.search, baseUrl);
      return options.polyfill(input instanceof Request ? new Request(target, input) : target, {
        ...init,
        headers,
        redirect: "error",
      });
    };
    const context = {
      API_TYPE: 30,
      API_VERSION: 671,
      uid: "100",
      imei: "synthetic-imei",
      userAgent: "synthetic-agent",
      language: "en",
      secretKey: key.toString("base64"),
      cookie,
      options: { ...options, polyfill, selfListen: false, checkUpdate: false, logging: false },
      uploadCallbacks: new Map(),
      settings: {
        features: {
          sharefile: {
            max_file: 10,
            max_size_share_file_v3: 10,
            chunk_size_file: 1024,
            restricted_ext_file: [],
          },
          socket: { retries: {} },
        },
      },
    };
    // API constructs a listener before the fixture can replace it. A valid
    // synthetic URL admits construction without opening a WebSocket.
    const value = new sdk.API(context, new Proxy({}, { get: () => ["https://zalouser.example"] }), [
      "wss://zalouser.example/proof",
    ]);
    const listener = new EventEmitter();
    listener.start = () => queueMicrotask(() => listener.emit("connected"));
    listener.stop = () => listener.removeAllListeners();
    value.listener = listener;
    return value;
  }
  /** @param {string} phase */
  async function recordLogin(phase) {
    const response = await fetch(new URL("/witness", baseUrl), {
      method: "POST",
      headers: { "x-qa-token": token },
      body: JSON.stringify(witness(phase)),
      signal: AbortSignal.timeout(5_000),
    });
    assert.equal(response.status, 204);
  }
  sdk.Zalo.prototype.login = async function () {
    await recordLogin("login");
    return api(this.options);
  };
  sdk.Zalo.prototype.loginQR = async function (_options, callback) {
    await recordLogin("loginQR");
    callback?.({
      type: 4,
      data: {
        imei: "synthetic-imei",
        userAgent: "synthetic-agent",
        cookie: [{ key: "zpsid", value: "synthetic", domain: "zalouser.example", path: "/" }],
      },
      actions: null,
    });
    return api(this.options);
  };
}
installZalouserFixture();
