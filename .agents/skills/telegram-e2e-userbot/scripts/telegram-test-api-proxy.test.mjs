import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { startTelegramTestApiProxy, telegramTestApiPath } from "./telegram-test-api-proxy.mjs";

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

test("inserts the Test Server segment after the bot token", () => {
  assert.equal(telegramTestApiPath("/bot123:ABC/getUpdates"), "/bot123:ABC/test/getUpdates");
  assert.equal(
    telegramTestApiPath("/file/bot123:ABC/photos/file.jpg"),
    "/file/bot123:ABC/test/photos/file.jpg",
  );
  assert.throws(() => telegramTestApiPath("/healthz"), /invalid Bot API path/u);
});

test("proxies method, query, headers, and body to the Test Server path", async (t) => {
  let observed;
  const upstreamServer = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      observed = {
        method: request.method,
        url: request.url,
        body,
        marker: request.headers["x-marker"],
      };
      response.writeHead(201, { "content-type": "application/json", "x-upstream": "yes" });
      response.end(JSON.stringify({ ok: true }));
    });
  });
  const upstream = await listen(upstreamServer);
  const previousDispatcher = getGlobalDispatcher();
  const dispatcher = new Agent({ allowH2: false });
  setGlobalDispatcher(dispatcher);
  const proxy = await startTelegramTestApiProxy({ upstream });
  t.after(async () => {
    await proxy.close();
    setGlobalDispatcher(previousDispatcher);
    await dispatcher.close();
    await new Promise((resolve) => upstreamServer.close(resolve));
  });
  const response = await fetch(`${proxy.apiRoot}/bot123:ABC/sendMessage?chat_id=42`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-marker": "kept" },
    body: JSON.stringify({ text: "hello 🌻" }),
  });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("x-upstream"), "yes");
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(observed, {
    method: "POST",
    url: "/bot123:ABC/test/sendMessage?chat_id=42",
    body: '{"text":"hello 🌻"}',
    marker: "kept",
  });
});

test("drains every pending Test Server update", async (t) => {
  const offsets = [];
  const upstreamServer = http.createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      offsets.push(JSON.parse(body).offset);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ ok: true, result: offsets.length === 1 ? [{ update_id: 7 }] : [] }),
      );
    });
  });
  const upstream = await listen(upstreamServer);
  const proxy = await startTelegramTestApiProxy({ upstream });
  t.after(async () => {
    await proxy.close();
    await new Promise((resolve) => upstreamServer.close(resolve));
  });

  await proxy.drainUpdates("123:ABC");

  assert.deepEqual(offsets, [0, 8]);
  const rows = proxy.getRequestLog();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].method, "getUpdates");
  assert.equal(rows[0].updates, 1);
  assert.equal(rows[0].status, 200);
  assert.ok(rows[0].doneAt >= rows[0].at);
});

function startDrainProxy(t, responses) {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const diagnostic = t.mock.method(console, "error", () => {});
  const offsets = [];
  const sleeps = [];
  return startTelegramTestApiProxy({
    fetchImpl: async (_url, init) => {
      offsets.push(JSON.parse(await new Response(init.body).text()).offset);
      const [status, body] = responses[Math.min(offsets.length, responses.length) - 1];
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    },
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  }).then((proxy) => {
    t.after(() => proxy.close());
    return { proxy, offsets, sleeps, diagnostic };
  });
}

test("drain honors Telegram retry_after without logging tokens or descriptions", async (t) => {
  const { proxy, offsets, sleeps, diagnostic } = await startDrainProxy(t, [
    [
      429,
      {
        ok: false,
        error_code: 429,
        description: "Too Many Requests: synthetic-private bot123:ABC",
        parameters: { retry_after: 7 },
      },
    ],
    [200, { ok: true, result: [{ update_id: 41 }] }],
    [200, { ok: true, result: [] }],
  ]);

  await proxy.drainUpdates("123:ABC");

  assert.deepEqual(offsets, [0, 0, 42]);
  assert.deepEqual(sleeps, [7_000]);
  const lines = diagnostic.mock.calls.map((call) => call.arguments[0]);
  assert.deepEqual(
    lines.map((line) => JSON.parse(line)),
    [
      {
        event: "telegram_test_api_drain_failure",
        attempt: 1,
        status: 429,
        telegramErrorCode: 429,
        retryAfterSeconds: 7,
        retryable: true,
      },
    ],
  );
  assert.doesNotMatch(lines.join("\n"), /123:ABC|synthetic-private|Too Many/u);
});

test("drain retries a releasing long-poll conflict with backoff", async (t) => {
  const { proxy, offsets, sleeps } = await startDrainProxy(t, [
    [409, { ok: false, error_code: 409, description: "Conflict: terminated by other getUpdates" }],
    [200, { ok: true, result: [] }],
  ]);

  await proxy.drainUpdates("123:ABC");

  assert.deepEqual(offsets, [0, 0]);
  assert.deepEqual(sleeps, [1_000]);
});

test("drain fails with the last status after its retry budget", async (t) => {
  const { proxy, offsets, sleeps } = await startDrainProxy(t, [
    [502, { ok: false, error_code: 502, description: "Bad Gateway" }],
  ]);

  await assert.rejects(
    proxy.drainUpdates("123:ABC"),
    (error) =>
      /after 15 attempt\(s\); last result HTTP 502, error_code 502 within the 120s retry budget/u.test(
        error.message,
      ) && !error.message.includes("123:ABC"),
  );
  assert.equal(offsets.length, 15);
  assert.deepEqual(sleeps.slice(0, 5), [1_000, 2_000, 4_000, 8_000, 10_000]);
  assert.ok(sleeps.reduce((sum, ms) => sum + ms, 0) < 120_000);
});

test("drain fails immediately on a non-retryable status", async (t) => {
  const { proxy, offsets, sleeps } = await startDrainProxy(t, [
    [401, { ok: false, error_code: 401, description: "Unauthorized" }],
  ]);

  await assert.rejects(
    proxy.drainUpdates("123:ABC"),
    /HTTP 401, error_code 401 \(not retryable\)/u,
  );
  assert.equal(offsets.length, 1);
  assert.deepEqual(sleeps, []);
});

test("proxy close cancels a pending retry_after wait", async (t) => {
  let waiting;
  const diagnosed = new Promise((resolve) => {
    waiting = resolve;
  });
  t.mock.method(console, "error", () => waiting());
  let upstreamRequests = 0;
  // Default sleep: a 60 s retry_after must not outlive teardown or keep the process alive.
  const proxy = await startTelegramTestApiProxy({
    fetchImpl: async () => {
      upstreamRequests += 1;
      return new Response('{"ok":false,"error_code":429,"parameters":{"retry_after":60}}', {
        status: 429,
      });
    },
  });
  t.after(() => proxy.close());

  const drained = proxy.drainUpdates("123:ABC");
  await diagnosed;
  await proxy.close();

  await assert.rejects(drained, /Telegram Test Server proxy closed/u);
  assert.equal(upstreamRequests, 1);
});

test("drain abandons a stalled attempt at the budget deadline", async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const diagnostic = t.mock.method(console, "error", () => {});
  let upstreamRequests = 0;
  const proxy = await startTelegramTestApiProxy({
    fetchImpl: async (_url, init) => {
      upstreamRequests += 1;
      if (upstreamRequests === 1) {
        return new Response('{"ok":false,"error_code":429,"parameters":{"retry_after":119}}', {
          status: 429,
        });
      }
      // The second attempt stalls until the drain abandons it. With 1 ms left, the drain may
      // abort before the proxy forwards it, so only the drain's own outcome is asserted.
      return await new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      });
    },
    // The wait overshoots to leave 1 ms of budget for the stalled attempt.
    sleep: async (ms) => {
      now += ms + 999;
    },
  });
  t.after(() => proxy.close());

  await assert.rejects(
    proxy.drainUpdates("123:ABC"),
    /after 2 attempt\(s\); last result no HTTP response \(TIMEOUT\) within the 120s retry budget/u,
  );
  assert.deepEqual(JSON.parse(diagnostic.mock.calls.at(-1).arguments[0]), {
    event: "telegram_test_api_drain_failure",
    attempt: 2,
    status: "none",
    telegramErrorCode: "none",
    retryAfterSeconds: "none",
    retryable: true,
    errorClass: "Error",
    errorCode: "TIMEOUT",
  });
});

test("logs only nonempty getUpdates counts and preserves response bytes", async (t) => {
  let payload;
  let status = 200;
  const proxy = await startTelegramTestApiProxy({
    fetchImpl: async () =>
      new Response(payload, { status, headers: { "content-type": "application/json" } }),
  });
  t.after(() => proxy.close());
  const bodies = [
    '{ "ok": true, "result": [{"update_id":123,"message":{"text":"private text","chat":{"id":4242}}},{"update_id":124}] }\n',
    '{"ok":true,"result":[]}',
    '{"ok":false,"description":"synthetic error"}',
    '{"ok":true,"result":null}',
    "not-json",
  ];
  for (const body of bodies) {
    payload = body;
    const response = await fetch(`${proxy.apiRoot}/bot123:ABC/getUpdates`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"offset":123,"timeout":0}',
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), body);
  }
  const snapshot = proxy.getPollingCounts();
  assert.deepEqual(snapshot, {
    empty: 1,
    nonempty: 1,
    updates: 2,
    http409: 0,
    rateLimited: 0,
    other4xx: 0,
    http5xx: 0,
    invalid: 3,
    fetchFailed: 0,
  });
  payload = '{"ok":false,"description":"private text"}';
  for (status of [409, 429, 403, 503]) {
    const response = await fetch(`${proxy.apiRoot}/bot123:ABC/getUpdates`);
    assert.equal(response.status, status);
    assert.equal(await response.text(), payload);
  }
  assert.deepEqual(proxy.getPollingCounts(), {
    ...snapshot,
    http409: 1,
    rateLimited: 1,
    other4xx: 1,
    http5xx: 1,
  });
  assert.equal(snapshot.http409, 0);
  const rows = proxy.getRequestLog();
  assert.equal(rows.length, 1);
  assert.deepEqual(Object.keys(rows[0]).toSorted(), [
    "at",
    "doneAt",
    "family",
    "method",
    "status",
    "updates",
  ]);
  assert.equal(rows[0].method, "getUpdates");
  assert.equal(rows[0].updates, 2);
  assert.equal(rows[0].status, 200);
  assert.ok(rows[0].doneAt >= rows[0].at);
});

test("holds one upstream-accepted method response until explicit release", async (t) => {
  const upstreamServer = http.createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
  });
  const upstream = await listen(upstreamServer);
  const proxy = await startTelegramTestApiProxy({ upstream });
  t.after(async () => {
    await proxy.close();
    await new Promise((resolve) => upstreamServer.close(resolve));
  });
  proxy.holdNextResponse({ method: "sendMessage", skip: 1 });
  await fetch(`${proxy.apiRoot}/bot123:ABC/sendMessage`, { method: "POST", body: "first" });
  let bodySettled = false;
  const heldBody = fetch(`${proxy.apiRoot}/bot123:ABC/sendMessage`, {
    method: "POST",
    body: "second",
  })
    .then((response) => response.json())
    .then((body) => {
      bodySettled = true;
      return body;
    });
  const held = await proxy.waitForHeldResponse("sendMessage", 1_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(bodySettled, false);
  assert.deepEqual(
    { method: held.method, ordinal: held.ordinal },
    { method: "sendMessage", ordinal: 2 },
  );
  assert.equal(proxy.getRequestLog().at(-1).doneAt, undefined);
  proxy.releaseHeldResponse();
  assert.deepEqual(await heldBody, { ok: true });
  assert.equal(proxy.getResponseHoldEvents()[0].releasedAt >= held.heldAt, true);
  assert.ok(proxy.getRequestLog().at(-1).doneAt >= held.heldAt);
});

test("rejects only the selected matching request before forwarding and then resumes", async (t) => {
  const forwarded = [];
  const proxy = await startTelegramTestApiProxy({
    fetchImpl: async (_url, init) => {
      forwarded.push(JSON.parse(await new Response(init.body).text()).text);
      return new Response('{"ok":true}', {
        headers: { "content-type": "application/json" },
      });
    },
  });
  t.after(() => proxy.close());
  proxy.rejectNextRequest({ method: "sendMessage", bodyIncludes: "FINAL", skip: 1 });
  for (const [method, text, expectedStatus] of [
    ["editMessageText", "FINAL from another method", 200],
    ["sendMessage", "preview", 200],
    ["sendMessage", "FINAL first match", 200],
    ["sendMessage", "FINAL rejected", 400],
    ["sendMessage", "FINAL next request", 200],
  ]) {
    const response = await fetch(`${proxy.apiRoot}/bot123:ABC/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    assert.equal(response.status, expectedStatus);
    assert.equal((await response.json()).ok, expectedStatus === 200);
  }
  assert.deepEqual(forwarded, [
    "FINAL from another method",
    "preview",
    "FINAL first match",
    "FINAL next request",
  ]);
  assert.deepEqual(
    proxy.getRequestRejectionEvents().map(({ method, upstreamForwarded }) => ({
      method,
      upstreamForwarded,
    })),
    [{ method: "sendMessage", upstreamForwarded: false }],
  );
});

for (const reset of ["before-forward", "after-forward"]) {
  test(`resets the client connection ${reset}`, async (t) => {
    const forwarded = [];
    const proxy = await startTelegramTestApiProxy({
      fetchImpl: async (_url, init) => {
        forwarded.push(JSON.parse(await new Response(init.body).text()).text);
        return new Response('{"ok":true}', { headers: { "content-type": "application/json" } });
      },
    });
    t.after(() => proxy.close());
    proxy.rejectNextRequest({ method: "sendMessage", bodyIncludes: "FINAL", reset });
    const send = (text) =>
      fetch(`${proxy.apiRoot}/bot123:ABC/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text }),
      });
    const failure = await send("FINAL reset").catch((error) => error);
    assert.ok(failure instanceof TypeError);
    assert.equal((await send("FINAL retry")).status, 200);
    assert.deepEqual(
      forwarded,
      reset === "after-forward" ? ["FINAL reset", "FINAL retry"] : ["FINAL retry"],
    );
    assert.deepEqual(
      proxy.getRequestRejectionEvents().map(({ upstreamForwarded, reset }) => ({
        upstreamForwarded,
        reset,
      })),
      [{ upstreamForwarded: reset === "after-forward", reset: true }],
    );
  });
}

test("hangs matching requests until the client gives up", async (t) => {
  const forwarded = [];
  const proxy = await startTelegramTestApiProxy({
    fetchImpl: async (url) => {
      forwarded.push(String(url));
      return new Response('{"ok":true}', { headers: { "content-type": "application/json" } });
    },
  });
  t.after(() => proxy.close());
  proxy.rejectNextRequest({ method: "getFile", reset: "hang", times: 2 });
  const getFile = (signal) =>
    fetch(`${proxy.apiRoot}/bot123:ABC/getFile`, { method: "POST", body: "{}", signal });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const failure = await getFile(AbortSignal.timeout(100)).catch((error) => error);
    assert.equal(failure?.name, "TimeoutError");
  }
  assert.equal((await getFile()).status, 200);
  assert.equal(forwarded.length, 1);
  assert.deepEqual(
    proxy.getRequestRejectionEvents().map(({ upstreamForwarded, hang }) => ({
      upstreamForwarded,
      hang,
    })),
    [
      { upstreamForwarded: false, hang: true },
      { upstreamForwarded: false, hang: true },
    ],
  );
});

test("injects repeated flood waits with retry_after before forwarding", async (t) => {
  // Chat ID digits may also appear in legitimate timing fields.
  t.mock.method(Date, "now", () => 1790301001001);
  const forwarded = [];
  const proxy = await startTelegramTestApiProxy({
    fetchImpl: async (_url, init) => {
      forwarded.push(JSON.parse(await new Response(init.body).text()).text);
      return new Response('{"ok":true}', { headers: { "content-type": "application/json" } });
    },
  });
  t.after(() => proxy.close());
  proxy.rejectNextRequest({
    method: "sendMessage",
    bodyIncludes: "FINAL",
    times: 2,
    retryAfter: 3,
  });
  const statuses = [];
  for (const text of ["preview", "FINAL", "FINAL", "FINAL"]) {
    const response = await fetch(`${proxy.apiRoot}/bot123:ABC/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const body = await response.json();
    statuses.push([response.status, body.parameters?.retry_after]);
  }
  assert.deepEqual(statuses, [
    [200, undefined],
    [429, 3],
    [429, 3],
    [200, undefined],
  ]);
  assert.deepEqual(forwarded, ["preview", "FINAL"]);
  proxy.rejectNextRequest({ method: "sendMessage", retryAfter: 0 });
  const bare = await fetch(`${proxy.apiRoot}/bot123:ABC/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ text: "bare" }),
  });
  const bareBody = await bare.json();
  assert.equal(bare.status, 429);
  assert.equal(bareBody.parameters, undefined);
  assert.deepEqual(
    proxy.getRequestLog().map(({ method }) => method),
    Array(5).fill("sendMessage"),
  );
  await fetch(`${proxy.apiRoot}/bot123:ABC/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: -1001, text: "group" }),
  });
  assert.equal(proxy.getRequestLog().at(-1).chat, "group");
  for (const event of proxy.getRequestLog()) {
    assert.equal(typeof event.at, "number");
    assert.ok(event.doneAt >= event.at);
    assert.deepEqual(
      Object.keys(event).toSorted(),
      event.chat === undefined
        ? ["at", "doneAt", "family", "method", "status"]
        : ["at", "chat", "doneAt", "family", "method", "status"],
    );
  }
  assert.deepEqual(
    proxy.getRequestRejectionEvents().map(({ errorCode, retryAfter }) => [errorCode, retryAfter]),
    [
      [429, 3],
      [429, 3],
      [429, 0],
    ],
  );
});

test("forwards file downloads before, during, and after a one-shot rejection", async (t) => {
  const upstreamPaths = [];
  const proxy = await startTelegramTestApiProxy({
    fetchImpl: async (url) => {
      upstreamPaths.push(new URL(url).pathname);
      return new Response("synthetic-file-bytes", { status: 200 });
    },
  });
  t.after(() => proxy.close());
  const filePath = "/file/bot123:ABC/photos/current.jpg";
  const download = async () => {
    const response = await fetch(`${proxy.apiRoot}${filePath}`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "synthetic-file-bytes");
  };

  await download();
  proxy.rejectNextRequest({ method: "sendMessage" });
  await download();
  const rejected = await fetch(`${proxy.apiRoot}/bot123:ABC/sendMessage`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(rejected.status, 400);
  await download();
  assert.deepEqual(upstreamPaths, Array(3).fill("/file/bot123:ABC/test/photos/current.jpg"));
  assert.equal(proxy.getRequestRejectionEvents().length, 1);
  assert.deepEqual(
    proxy.getRequestLog().map(({ method }) => method),
    ["file", "file", "sendMessage", "file"],
  );
  for (const event of proxy.getRequestLog()) {
    assert.deepEqual(Object.keys(event).toSorted(), ["at", "doneAt", "family", "method", "status"]);
    assert.equal(event.family, "ipv4");
    assert.ok(event.doneAt >= event.at);
  }
});

test("file timing rows never match response holds", async (t) => {
  const proxy = await startTelegramTestApiProxy({
    fetchImpl: async () => new Response("synthetic-file-bytes"),
  });
  t.after(() => proxy.close());
  proxy.holdNextResponse({ method: "file" });
  const heldControl = await fetch(`${proxy.apiRoot}/file/bot123:ABC/photos/current.jpg`);
  assert.deepEqual(proxy.getResponseHoldEvents(), []);
  assert.equal(await heldControl.text(), "synthetic-file-bytes");
});

test("faults only IPv6 file downloads mid-body on a dual-stack localhost adapter", async (t) => {
  const bytes = "x".repeat(64);
  const proxy = await startTelegramTestApiProxy({
    dualStackLoopback: true,
    fetchImpl: async () => new Response(bytes),
  });
  t.after(() => proxy.close());
  const port = new URL(proxy.apiRoot).port;
  assert.equal(proxy.apiRoot, `http://localhost:${port}`);
  proxy.rejectNextRequest({ method: "file", family: "ipv6", reset: "mid-body", times: 2 });
  const download = (host) =>
    new Promise((resolve) => {
      const chunks = [];
      http
        .get(`http://${host}:${port}/file/bot123:ABC/photos/current.jpg`, (response) => {
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("end", () => resolve({ ok: true, body: Buffer.concat(chunks).toString() }));
          response.on("error", () =>
            resolve({ ok: false, received: Buffer.concat(chunks).length }),
          );
        })
        .on("error", () => resolve({ ok: false, received: Buffer.concat(chunks).length }));
    });
  assert.deepEqual(await download("[::1]"), { ok: false, received: 32 });
  assert.deepEqual(await download("127.0.0.1"), { ok: true, body: bytes });
  assert.deepEqual(await download("[::1]"), { ok: false, received: 32 });
  assert.deepEqual(await download("[::1]"), { ok: true, body: bytes });
  assert.deepEqual(
    proxy.getRequestRejectionEvents().map(({ method, family, reset, bytesSent }) => ({
      method,
      family,
      reset,
      bytesSent,
    })),
    Array(2).fill({ method: "file", family: "ipv6", reset: "mid-body", bytesSent: 32 }),
  );
  assert.deepEqual(
    proxy.getRequestLog().map(({ family, status }) => [family, status]),
    [
      ["ipv6", "reset-mid-body"],
      ["ipv4", 200],
      ["ipv6", "reset-mid-body"],
      ["ipv6", 200],
    ],
  );
});

test("reports upstream failures without exposing exception details or bot tokens", async (t) => {
  const privateDetail = "synthetic-private-upstream-detail";
  const cause = Object.assign(new Error(privateDetail), { code: "ECONNRESET" });
  const diagnostic = t.mock.method(console, "error", () => {});
  const proxy = await startTelegramTestApiProxy({
    fetchImpl: async () => {
      throw new TypeError(privateDetail, { cause });
    },
  });
  t.after(() => proxy.close());

  const response = await fetch(`${proxy.apiRoot}/bot123:ABC/sendMessage`, {
    method: "POST",
    body: "{}",
  });

  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    ok: false,
    description: "Telegram Test Server proxy upstream sendMessage failed.",
  });
  assert.equal(diagnostic.mock.calls.length, 1);
  const line = diagnostic.mock.calls[0]?.arguments[0];
  assert.equal(typeof line, "string");
  assert.deepEqual(JSON.parse(line), {
    event: "telegram_test_api_proxy_failure",
    phase: "upstream-fetch",
    method: "sendMessage",
    errorClass: "TypeError",
    errorCode: "ECONNRESET",
  });
  assert.doesNotMatch(line, /123:ABC|synthetic-private/u);
});

test("counts interrupted getUpdates bodies as transport failures but ignores shutdown", async (t) => {
  t.mock.method(console, "error", () => {});
  const started = Promise.withResolvers();
  let interrupt = true;
  const proxy = await startTelegramTestApiProxy({
    fetchImpl: async (_url, { signal }) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"ok":'));
            if (interrupt) {
              controller.error(new Error("interrupted body"));
              return;
            }
            signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
            started.resolve();
          },
        }),
      ),
  });
  t.after(() => proxy.close());
  const poll = () =>
    fetch(`${proxy.apiRoot}/bot123:ABC/getUpdates`).then((response) => response.text());
  await poll().catch(() => undefined);
  const counts = proxy.getPollingCounts();
  assert.equal(counts.fetchFailed, 1);
  assert.equal(counts.invalid, 0);
  interrupt = false;
  const pending = poll().catch(() => undefined);
  await started.promise;
  await proxy.close();
  await pending;
  assert.deepEqual(proxy.getPollingCounts(), counts);
});

test("getUpdates preserves the caller offset after upstream failure and closes without failure noise", async (t) => {
  const diagnostic = t.mock.method(console, "error", () => {});
  const offsets = [];
  const cause = Object.assign(new Error("synthetic-private /bot123:ABC"), { code: "ECONNRESET" });
  let upstreamStarted;
  let upstreamAborted = false;
  const started = new Promise((resolve) => {
    upstreamStarted = resolve;
  });
  const proxy = await startTelegramTestApiProxy({
    fetchImpl: async (_url, init) => {
      offsets.push(JSON.parse(await new Response(init.body).text()).offset);
      if (offsets.length === 1) {
        throw new TypeError("synthetic-private upstream failure", { cause });
      }
      if (offsets.length === 2) {
        return new Response('{"ok":true,"result":[{"update_id":123}]}', {
          headers: { "content-type": "application/json" },
        });
      }
      upstreamStarted();
      return await new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () => {
            upstreamAborted = true;
            reject(init.signal.reason);
          },
          { once: true },
        );
      });
    },
  });
  t.after(() => proxy.close());
  const poll = (offset) =>
    fetch(`${proxy.apiRoot}/bot123:ABC/getUpdates`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ offset, timeout: 30 }),
    });
  const failed = await poll(123);
  assert.equal(failed.status, 502);
  assert.deepEqual(await failed.json(), {
    ok: false,
    description: "Telegram Test Server proxy failed.",
  });
  const recovered = await poll(123);
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), { ok: true, result: [{ update_id: 123 }] });
  const request = poll(124).catch(() => undefined);
  await started;
  await proxy.close();
  await request;
  assert.deepEqual(offsets, [123, 123, 124]);
  assert.equal(upstreamAborted, true);
  assert.equal(diagnostic.mock.calls.length, 1);
  const line = diagnostic.mock.calls[0].arguments[0];
  assert.deepEqual(JSON.parse(line), {
    event: "telegram_test_api_proxy_failure",
    phase: "upstream-fetch",
    method: "getUpdates",
    errorClass: "TypeError",
    errorCode: "ECONNRESET",
  });
  assert.doesNotMatch(line, /123:ABC|synthetic-private/u);
});

test("lease revocation blocks every later Bot API request", async (t) => {
  t.mock.method(console, "error", () => {});
  const leaseError = new Error("lease revoked");
  let healthy = true;
  let revoke;
  let upstreamRequests = 0;
  const whenUnhealthy = new Promise((resolve) => {
    revoke = () => {
      healthy = false;
      resolve(leaseError);
    };
  });
  const proxy = await startTelegramTestApiProxy({
    leaseHealth: {
      assertHealthy: () => {
        if (!healthy) throw leaseError;
      },
      whenUnhealthy,
    },
    fetchImpl: async () => {
      upstreamRequests += 1;
      return new Response('{"ok":true}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  t.after(() => proxy.close());
  // Revocation destroys existing sockets; the later request needs a fresh connection.
  const before = await fetch(`${proxy.apiRoot}/bot123:ABC/getMe`, {
    headers: { connection: "close" },
  });
  assert.equal(before.status, 200);
  assert.deepEqual(await before.json(), { ok: true });
  revoke();
  await new Promise((resolve) => setImmediate(resolve));
  const after = await fetch(`${proxy.apiRoot}/bot123:ABC/sendMessage`, {
    method: "POST",
    body: "{}",
  });
  assert.equal(after.status, 502);
  assert.equal(upstreamRequests, 1);
});
