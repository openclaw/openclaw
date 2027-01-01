import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import { resolveGuestDestination } from "./destination.mjs";
import { responseRecords } from "./response.mjs";

const credentialHeaders = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
  "www-authenticate",
  "cookie2",
]);
const bodyHeaders = new Set([
  "content-type",
  "content-length",
  "content-encoding",
  "transfer-encoding",
]);

async function emit(value) {
  if (!process.stdout.write(JSON.stringify(value) + "\n")) {
    await once(process.stdout, "drain");
  }
}

function rawHeaders(headers, url, body) {
  const pairs = headers.flatMap(({ name, value }) => [name, value]);
  const has = (key) => headers.some(({ name }) => name.toLowerCase() === key);
  if (!has("host")) {
    pairs.push("Host", url.host);
  }
  if (body !== undefined) {
    if (!has("content-type")) {
      pairs.push("Content-Type", "application/x-www-form-urlencoded");
    }
    if (!has("content-length") && !has("transfer-encoding")) {
      pairs.push("Content-Length", String(body.length));
    }
  }
  return pairs;
}

async function openResponse(url, method, headers, body, signal) {
  const lookup = await resolveGuestDestination(url);
  signal?.throwIfAborted();
  const transport = url.protocol === "https:" ? https : http;
  // The URL supplies the route and TLS name. Only explicit request headers carry authorization.
  return await new Promise((resolve, reject) => {
    const request = transport.request(
      {
        protocol: url.protocol,
        hostname: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port,
        path: url.pathname + url.search,
        method,
        headers: rawHeaders(headers, url, body),
        agent: false,
        lookup,
        signal,
      },
      resolve,
    );
    request.once("error", reject);
    request.end(body);
  });
}

async function run(params) {
  let url = new URL(params.url);
  let method = params.method;
  let headers = params.headers;
  let body =
    typeof params.bodyBase64 === "string" ? Buffer.from(params.bodyBase64, "base64") : undefined;
  const deadline = params.timeoutMs === undefined ? undefined : Date.now() + params.timeoutMs;
  const controller = new AbortController();
  let timer;
  const armDeadline = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      controller.abort(new Error("sandbox http/request timed out"));
    } else {
      timer = setTimeout(armDeadline, Math.min(remaining, 2 ** 31 - 1));
    }
  };
  if (deadline !== undefined) {
    armDeadline();
  }
  const redirects = new Map();
  try {
    while (true) {
      const response = await openResponse(url, method, headers, body, controller.signal);
      const status = response.statusCode;
      const location = response.headers.location ?? response.headers.uri;
      const follow = params.redirectPolicy !== "stop" && [301, 302, 303, 307, 308].includes(status);
      const next = follow && location ? new URL(location, url) : undefined;
      const times = next ? (redirects.get(next.href) ?? 0) : 0;
      if (!next || times >= 4 || redirects.size >= 10) {
        for await (const record of responseRecords(response, params.streamResponse)) {
          await emit(record);
        }
        return;
      }
      redirects.set(next.href, times + 1);
      response.destroy();
      if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
        if (method !== "HEAD") {
          method = "GET";
        }
        body = undefined;
        headers = headers.filter(({ name }) => !bodyHeaders.has(name.toLowerCase()));
      }
      if (next.origin !== url.origin) {
        headers = headers.filter(({ name }) => !credentialHeaders.has(name.toLowerCase()));
      }
      url = next;
    }
  } finally {
    clearTimeout(timer);
  }
}

try {
  if (process.argv[2] === "--protocol") {
    process.stdout.write("openclaw-codex-http-v1\n");
  } else {
    const input = [];
    for await (const chunk of process.stdin) {
      input.push(chunk);
    }
    await run(JSON.parse(Buffer.concat(input).toString("utf8")));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
