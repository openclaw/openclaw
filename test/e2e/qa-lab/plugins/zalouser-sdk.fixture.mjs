// Keep this preload Node-only: importing the driver's SDK would mix the two runtimes.
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { createCipheriv, createDecipheriv, createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { createServer } from "node:http";
import * as inspector from "node:inspector";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getCallSites } from "node:util";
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

/** @param {string} stream */
export function readCompletedModelText(stream) {
  /** @type {Record<string,unknown>|undefined} */
  let response;
  let completed = 0;
  for (const frame of stream.split(/\r?\n\r?\n/)) {
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart())
      .join("\n");
    if (!data || data === "[DONE]") {
      continue;
    }
    const event = object(JSON.parse(data));
    assert(
      event.type !== "response.failed" &&
        event.type !== "response.incomplete" &&
        event.type !== "error",
      "model failure",
    );
    if (event.type === "response.completed") {
      completed++;
      response = object(event.response);
    }
  }
  assert.equal(completed, 1, "expected one completed model response");
  assert(response);
  assert.equal(response.status, "completed");
  assert(Array.isArray(response.output) && response.output.length > 0);
  let text = "";
  // Deltas may be absent or contain previews; the completed snapshot owns final text.
  for (const outputValue of response.output) {
    const item = object(outputValue);
    assert.equal(item.type, "message");
    assert.equal(item.role, "assistant");
    assert.equal(item.status, "completed");
    assert(Array.isArray(item.content) && item.content.length > 0);
    for (const contentValue of item.content) {
      const part = object(contentValue);
      assert.equal(part.type, "output_text");
      if (typeof part.text !== "string") {
        throw new TypeError("completed model output text must be a string");
      }
      text += part.text;
    }
  }
  return text;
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

/** @param {{upstreamBaseUrl:string, deadlineMs:number, normalizePrompt:(text:string)=>string}} options */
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
        const text = readCompletedModelText(Buffer.concat(chunks).toString("utf8"));
        assert.equal(text, expected.text, "returned model bytes changed");
        const debug = await fetch(new URL("/debug/last-request", upstream), { signal });
        assert(debug.ok);
        const snapshot = object(await debug.json());
        assert.equal(snapshot.raw, raw.toString("utf8"), "model request correlation changed");
        const observedPrompt = snapshot.prompt;
        if (typeof observedPrompt !== "string") {
          throw new TypeError("model request prompt must be a string");
        }
        // Correlate authored text separately from the exact request bytes above.
        assert.equal(
          options.normalizePrompt(observedPrompt),
          expected.prompt,
          "model request prompt correlation changed",
        );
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
  const cliEntry = realpathSync(process.argv[1]);
  assert(["index.mjs", "index.js"].includes(path.basename(cliEntry)));
  const distRoot = path.dirname(cliEntry);
  assert.equal(path.basename(distRoot), "dist");
  const packageRoot = realpathSync(path.dirname(distRoot));
  assert.equal(packageRoot, realpathSync(process.cwd()));
  const root = realpathSync(path.join(distRoot, "extensions", "zalouser"));
  assert.equal(root, path.join(distRoot, "extensions", "zalouser"));
  const stagedRoot = process.env.OPENCLAW_BUNDLED_PLUGINS_DIR;
  const fixturePath = realpathSync(fileURLToPath(import.meta.url));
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
  /** @type {AsyncLocalStorage<{api:object,sdkMethod:string,method:string,path:string,witness:Record<string,unknown>,active:boolean}>} */
  const requestContext = new AsyncLocalStorage();
  if (process.env.OPENCLAW_QA_ZALOUSER_PROFILE === "1") {
    inspector.open(0, "127.0.0.1", false);
  }
  /** @param {string} phase @param {string} [requestPath] */
  function witness(phase, requestPath) {
    const caller = [];
    /** @type {Array<Record<string, string>>} */
    const rejected = [];
    let rejectedCount = 0;
    /** @param {string} value */
    const clip = (value) => value.replace(/\s+/gu, " ").slice(0, 96);
    /** @param {string} filename */
    const label = (filename) => {
      const relative = path.relative(packageRoot, filename);
      return relative.startsWith("..") || path.isAbsolute(relative)
        ? "external:" + clip(path.basename(filename))
        : "package:" + clip(relative);
    };
    /** @param {string} scriptName @param {string} reason
     * @param {string} [relative] @param {string} [digest] @param {string} [expected] */
    const reject = (scriptName, reason, relative = "", digest = "", expected = "") => {
      rejectedCount++;
      if (scriptName !== fixturePath && rejected.length < 3) {
        rejected.push({
          script: path.isAbsolute(scriptName) ? label(scriptName) : clip(scriptName),
          reason,
          relative: clip(relative),
          sha256: digest.slice(0, 12),
          expected: expected.slice(0, 12),
        });
      }
    };
    // The loader executes canonical build files, not the raw QA staging override.
    for (const { scriptName } of getCallSites(40, { sourceMap: false })) {
      if (!scriptName.startsWith("file:") && !path.isAbsolute(scriptName)) {
        reject(scriptName.startsWith("node:") ? scriptName : "virtual", "non-physical");
        continue;
      }
      let filename = scriptName;
      try {
        filename = realpathSync(
          scriptName.startsWith("file:") ? fileURLToPath(scriptName) : scriptName,
        );
        const relative = path.relative(root, filename);
        if (relative.startsWith("..") || path.isAbsolute(relative)) {
          reject(filename, "outside-runtime");
          continue;
        }
        const digest = hash(readFileSync(filename));
        const expected = files.get(relative);
        if (expected === digest) {
          caller.push({ path: relative, sha256: digest });
        } else {
          reject(filename, "hash-mismatch", relative, digest, expected);
        }
      } catch {
        reject(filename.startsWith("file:") ? "file-url" : filename, "unreadable");
      }
    }
    const detail = JSON.stringify({
      root: "canonical:dist/extensions/zalouser",
      staging: stagedRoot ? "present-diagnostic-only" : "absent",
      rejected,
      omitted: rejectedCount - rejected.length,
    });
    assert(detail.length <= 1600, "caller diagnostics exceeded their bound");
    assert(caller.length > 0, "caller outside canonical Zalo runtime: " + detail);
    return {
      phase,
      path: requestPath,
      provenance: "direct-callsite",
      pid: process.pid,
      threadId,
      isMainThread,
      runtimeRoot: root,
      stagingOverride: stagedRoot ? "present-diagnostic-only" : "absent",
      node: process.versions.node,
      runtimeHash,
      sdkSha256,
      caller: Object.freeze(caller.map((entry) => Object.freeze(entry))),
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
      const context = requestContext.getStore();
      assert(context?.active, "SDK request has no active method-entry witness");
      assert.equal(context.api, value, "SDK request belongs to another API instance");
      assert.equal(context.method, method);
      assert.equal(context.path, url.pathname);
      const headers = new Headers(
        init?.headers ?? (input instanceof Request ? input.headers : undefined),
      );
      headers.set("x-qa-token", token);
      headers.set("x-qa-witness", Buffer.from(JSON.stringify(context.witness)).toString("base64"));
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
    // The SDK awaits cookie headers before transport. Capture the physical caller
    // at method entry and retain it only for this API call's lifetime.
    for (const [sdkMethod, method, requestPath] of [
      ["fetchAccountInfo", "GET", "/api/social/profile/me-v2"],
      ["sendMessage", "POST", "/api/message/sms"],
    ]) {
      const original = value[sdkMethod];
      assert.equal(typeof original, "function");
      /** @this {object} @param {...unknown} args */
      value[sdkMethod] = function (...args) {
        assert.equal(this, value, "SDK method belongs to another API instance");
        const entry = Object.freeze({
          ...witness("sdk-request", requestPath),
          provenance: "sdk-method-entry",
          sdkMethod,
          method,
        });
        const callContext = {
          api: value,
          sdkMethod,
          method,
          path: requestPath,
          witness: entry,
          active: true,
        };
        return requestContext.run(callContext, () => {
          try {
            return Reflect.apply(original, this, args).finally(() => {
              callContext.active = false;
            });
          } catch (error) {
            callContext.active = false;
            throw error;
          }
        });
      };
    }
    return value;
  }
  /** @param {string} phase */
  async function recordLogin(phase) {
    const response = await fetch(new URL("/witness", baseUrl), {
      method: "POST",
      headers: { "x-qa-token": token },
      body: JSON.stringify({ ...witness(phase), sdkMethod: phase }),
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
