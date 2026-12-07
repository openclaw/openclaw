import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { MODELS, sha, writeJson, enableProxyEnv } from "./common.mjs";

export function schemaFunctions(tools) {
  const out = [];
  for (const tool of tools || []) {
    if (tool.type === "namespace") out.push(...schemaFunctions(tool.tools));
    else if (tool.type === "function" || tool.function) {
      const definition = tool.function || tool;
      if (definition.name)
        out.push({
          name: definition.name,
          description: definition.description,
          parameters: definition.parameters,
        });
    }
  }
  return out;
}
export function parseResponse(bytes, contentType) {
  const text = bytes.toString("utf8"),
    events = [],
    errors = [];
  if (contentType?.includes("text/event-stream")) {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((x) => x.startsWith("data:"))
        .map((x) => x.slice(5).trimStart())
        .join("\n");
      if (!data || data === "[DONE]") continue;
      try {
        events.push(JSON.parse(data));
      } catch (e) {
        errors.push("invalid SSE JSON: " + e.message);
      }
    }
  } else {
    try {
      events.push(JSON.parse(text));
    } catch (e) {
      errors.push("invalid JSON: " + e.message);
    }
  }
  const terminal = events.findLast((x) =>
    ["response.completed", "response.failed", "response.incomplete"].includes(x.type),
  );
  const response = terminal?.response || events.findLast((x) => x.object === "response") || null;
  const attempts = [];
  const seen = new Set();
  for (const event of events) {
    const candidates = ["response.output_item.added", "response.output_item.done"].includes(
      event.type,
    )
      ? [event.item]
      : event.output || event.response?.output || [];
    for (const item of candidates)
      if (item?.type === "function_call") {
        const key = item.call_id || item.id || JSON.stringify(item);
        if (!seen.has(key)) {
          seen.add(key);
          attempts.push({
            name: item.name,
            arguments: item.arguments,
            callId: item.call_id || item.id,
          });
        } else if (item.arguments) {
          const existing = attempts.find((a) => a.callId === (item.call_id || item.id));
          if (existing) existing.arguments = item.arguments;
        }
      }
  }
  const usage = response?.usage;
  const counters = usage
    ? {
        input: usage.input_tokens ?? null,
        cacheRead: usage.input_tokens_details?.cached_tokens ?? null,
        cacheWrite: usage.input_tokens_details?.cache_write_tokens ?? null,
        cacheWrite12h:
          usage.input_tokens_details?.cache_write_tokens_details?.ttl_12h_tokens ?? null,
        output: usage.output_tokens ?? null,
        reasoning: usage.output_tokens_details?.reasoning_tokens ?? null,
        total: usage.total_tokens ?? null,
      }
    : null;
  return {
    responseId: response?.id ?? null,
    servedModel: response?.model ?? null,
    serviceTier: response?.service_tier ?? null,
    providerReportedCostUsd: usage?.cost ?? null,
    terminal: terminal?.type || response?.status || null,
    usage: counters,
    attempts,
    errors: errors.concat(
      events
        .filter((x) => x.type === "error" || x.type === "response.failed")
        .map((x) => x.error || x.response?.error || x),
    ),
  };
}

export async function createCaptureProxy({
  repo,
  directory,
  upstream,
  maxRequests = 20,
  authorizePaid = false,
}) {
  assert(
    authorizePaid,
    "Parent must explicitly set KNOWLEDGE_EVAL_ALLOW_PAID=1 for actual trials.",
  );
  const base = new URL(upstream);
  assert.equal(base.protocol, "https:", "Upstream must use protected HTTPS egress.");
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const dispatcher = await enableProxyEnv(repo);
  let active = null,
    serial = 0;
  const records = [],
    pending = new Set();
  const server = http.createServer((req, res) => {
    const work = handle(req, res).finally(() => pending.delete(work));
    pending.add(work);
  });
  async function handle(req, res) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const requestBytes = Buffer.concat(chunks);
    let body;
    try {
      body = requestBytes.length ? JSON.parse(requestBytes.toString("utf8")) : {};
    } catch {
      res.writeHead(400).end("Invalid JSON");
      return;
    }
    const endpoint = new URL(req.url, "http://127.0.0.1");
    const inference = /\/responses$/.test(endpoint.pathname);
    if (!inference && !/\/models(?:\/[^/]+)?$/.test(endpoint.pathname)) {
      res.writeHead(403).end("Not an evaluation endpoint");
      return;
    }
    if (inference && (!active || !MODELS.includes(body.model) || body.model !== active.model)) {
      res.writeHead(403).end("No active matching trial");
      return;
    }
    if (inference && records.filter((x) => x.trialId === active.id).length >= maxRequests) {
      res.writeHead(429).end("Evaluation request ceiling");
      return;
    }
    const record = {
      id: ++serial,
      trialId: active?.id || null,
      model: body.model || null,
      endpoint: endpoint.pathname,
      sentServiceTier: body.service_tier ?? null,
      startedAt: new Date().toISOString(),
      startedMs: Date.now(),
      inference,
      requestBytes: requestBytes.length,
      requestSha256: sha(requestBytes),
      schemas: body.tools || [],
      functions: schemaFunctions(body.tools),
      requestFile: null,
      responseFile: null,
      status: null,
      usage: null,
      attempts: [],
      errors: [],
    };
    if (inference) records.push(record);
    const prefix = path.join(directory, String(record.id).padStart(5, "0"));
    try {
      if (inference) {
        record.requestFile = prefix + ".request.json";
        await fs.writeFile(record.requestFile, requestBytes, { mode: 0o600 });
      }
      const target = new URL(base);
      target.pathname = base.pathname.replace(/\/$/, "") + endpoint.pathname.replace(/^\/v1/, "");
      target.search = endpoint.search;
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (
          ["host", "content-length", "connection", "accept-encoding"].includes(
            name.toLowerCase(),
          ) ||
          value === undefined
        )
          continue;
        headers.set(name, Array.isArray(value) ? value.join(",") : value);
      }
      const response = await fetch(target, {
        method: req.method,
        headers,
        body: ["GET", "HEAD"].includes(req.method) ? undefined : requestBytes,
        redirect: "error",
        signal: AbortSignal.timeout(240000),
      });
      record.status = response.status;
      const contentType = response.headers.get("content-type") || "application/json";
      res.writeHead(response.status, { "content-type": contentType, "cache-control": "no-store" });
      const data = [];
      if (response.body)
        for await (const chunk of response.body) {
          const buffer = Buffer.from(chunk);
          data.push(buffer);
          res.write(buffer);
        }
      res.end();
      const bytes = Buffer.concat(data);
      if (inference) {
        record.responseFile = prefix + ".response.txt";
        await fs.writeFile(record.responseFile, bytes, { mode: 0o600 });
        Object.assign(record, parseResponse(bytes, contentType));
      }
    } catch (error) {
      record.errors.push({ name: error.name, message: error.message });
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: { message: "Evaluation capture upstream failed; see controller record" },
        }),
      );
    } finally {
      record.durationMs = Date.now() - record.startedMs;
      if (inference) await writeJson(prefix + ".metrics.json", record);
    }
  }
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: "http://127.0.0.1:" + server.address().port + "/v1",
    setTrial(trial) {
      assert(
        !records.some((r) => r.durationMs === undefined),
        "Previous inference request remains unsettled",
      );
      active = trial;
    },
    async drain() {
      await Promise.all([...pending]);
    },
    recordsFor(id) {
      return records.filter((x) => x.trialId === id);
    },
    async close() {
      active = null;
      await Promise.all([...pending]);
      await new Promise((resolve) => server.close(resolve));
      await dispatcher.close();
    },
  };
}
