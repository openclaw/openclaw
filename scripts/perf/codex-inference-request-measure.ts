import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { loadavg } from "node:os";
import { buffer as consume } from "node:stream/consumers";
import { WebSocket, WebSocketServer } from "openclaw/plugin-sdk/websocket-runtime";
import { codexWebSocketDataToBuffer } from "../../extensions/codex/src/app-server/websocket-data.js";

const [baselineContext, baselineDispatch, mode = "timing"] = process.argv.slice(2);
assert(baselineContext && baselineDispatch && (mode === "timing" || mode === "counts"));
const owner = (name: string) =>
  new URL(`../../extensions/codex/src/app-server/${name}.ts`, import.meta.url);
const contextUrl = owner("inference-context");
const dispatchUrl = owner("inference-dispatch");
const candidate = {
  context: await import("../../extensions/codex/src/app-server/inference-context.js"),
  dispatch: await import("../../extensions/codex/src/app-server/inference-dispatch.js"),
};
const sources = new Map([
  [contextUrl.href + "?baseline", baselineContext],
  [dispatchUrl.href + "?baseline", baselineDispatch],
]);
const hook = registerHooks({
  load(url, context, nextLoad) {
    const file = sources.get(url);
    return file
      ? {
          format: "module",
          source: stripTypeScriptTypes(readFileSync(file, "utf8")),
          shortCircuit: true,
        }
      : nextLoad(url, context);
  },
});
const baseline = {
  context: (await import(contextUrl.href + "?baseline")) as typeof candidate.context,
  dispatch: (await import(dispatchUrl.href + "?baseline")) as typeof candidate.dispatch,
};
hook.deregister();

const tools = Array.from({ length: 64 }, (_, index) => ({
  type: "function",
  name: `synthetic_tool_${index}`,
  description: "Synthetic tool with a JSON schema and a short description.",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
}));
function history(mib: number) {
  const output = 'Synthetic tool output for /src/example, with "quotes", \\ and café.\n'.repeat(70);
  const item = JSON.stringify({ type: "function_call_output", call_id: "call", output });
  const first = JSON.stringify({ type: "additional_tools", role: "developer", tools });
  const size = mib * 1024 * 1024;
  const count = Math.floor((size - Buffer.byteLength(first) - 128) / (Buffer.byteLength(item) + 1));
  const prefix =
    "[" +
    first +
    ("," + item).repeat(count) +
    ',{"type":"function_call_output","call_id":"last","output":"';
  return prefix + "x".repeat(size - Buffer.byteLength(prefix) - 3) + '"}]';
}

function watchJson() {
  const counts = { parsed: 0, serialized: 0 };
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  if (mode === "counts") {
    JSON.parse = (value, reviver) => {
      counts.parsed += Buffer.byteLength(value);
      return parse(value, reviver);
    };
    JSON.stringify = new Proxy(stringify, {
      apply(target, receiver, args) {
        const value: unknown = Reflect.apply(target, receiver, args);
        if (typeof value === "string") {
          counts.serialized += Buffer.byteLength(value);
        }
        return value;
      },
    });
  }
  return {
    counts,
    restore: () => {
      JSON.parse = parse;
      JSON.stringify = stringify;
    },
  };
}

type Transport = "http" | "websocket";
type Sample = {
  elapsedMs: number;
  threadCpuMs: number;
  parsed: number;
  serialized: number;
  forwardedBytes: number;
};

async function measure(
  api: typeof candidate,
  transport: Transport,
  input: string,
  rewrite: boolean,
) {
  const threadId = "synthetic-thread";
  const signal = new AbortController().signal;
  const context = api.context.createCodexInferenceContext(() => {});
  const localInstructions = rewrite ? "Local synthetic workspace context.\n".repeat(128) : "";
  const registration = await context.register({
    threadId,
    text: localInstructions,
    signal,
    assertCurrent: () => {},
  });
  const dispatch = api.dispatch.createCodexInferenceDispatch({
    context,
    assertCurrent: () => {},
    bindModelExecution: api.dispatch.createCodexBoundedInferenceModelBinding({
      model: "synthetic-model",
      assertCurrent: () => {},
    }),
  });
  const body = {
    ...(transport === "websocket" ? { type: "response.create" } : {}),
    model: "synthetic-model",
    instructions: "Synthetic native instructions.",
    input: null,
    tools,
    reasoning: { effort: "medium" },
    client_metadata: {
      "x-codex-turn-metadata": JSON.stringify({
        request_kind: "turn",
        thread_id: threadId,
        [api.context.CODEX_INFERENCE_GENERATION_KEY]: registration.generation,
      }),
    },
  };
  const bytes = Buffer.from(JSON.stringify(body).replace('"input":null', () => '"input":' + input));
  const continuation =
    mode === "counts" && transport === "websocket"
      ? Buffer.from(
          JSON.stringify({
            ...body,
            tools: undefined,
            previous_response_id: "synthetic-response",
            input: [{ type: "function_call_output", call_id: "last", output: "Synthetic delta." }],
          }),
        )
      : undefined;
  let sent = bytes;
  const results: Sample[] = [];
  const server = createServer((req, res) => {
    const json = watchJson();
    const started = performance.now();
    const cpuStarted = process.threadCpuUsage();
    void dispatch
      .prepareHttp(req, "/responses", signal, () => {})
      .then(async (prepared) => {
        json.restore();
        const cpu = process.threadCpuUsage(cpuStarted);
        results.push({
          elapsedMs: performance.now() - started,
          threadCpuMs: (cpu.user + cpu.system) / 1000,
          ...json.counts,
          forwardedBytes: prepared.length,
        });
        try {
          const forwarded = await consume(prepared.body);
          if (!rewrite) {
            assert(forwarded.equals(sent));
          }
        } finally {
          prepared.settle();
          prepared.releaseModelExecution();
        }
        res.end();
      })
      .catch((error: unknown) => res.destroy(error instanceof Error ? error : undefined))
      .finally(json.restore);
  });
  const wss = new WebSocketServer({ server, maxPayload: 32 * 1024 * 1024 });
  wss.on("connection", (socket) =>
    socket.on("message", (raw) => {
      const json = watchJson();
      const started = performance.now();
      const cpuStarted = process.threadCpuUsage();
      void dispatch
        .prepare(codexWebSocketDataToBuffer(raw), "/responses", {}, signal, "websocket")
        .then((prepared) => {
          json.restore();
          const cpu = process.threadCpuUsage(cpuStarted);
          results.push({
            elapsedMs: performance.now() - started,
            threadCpuMs: (cpu.user + cpu.system) / 1000,
            ...json.counts,
            forwardedBytes: prepared.bytes.length,
          });
          if (!rewrite) {
            assert(prepared.bytes.equals(sent));
          }
          prepared.release();
          socket.send("ok");
        })
        .catch((error: unknown) => {
          socket.close();
          throw error;
        })
        .finally(json.restore);
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = "127.0.0.1:" + address.port;
  const ws = transport === "websocket" ? new WebSocket("ws://" + origin) : undefined;
  try {
    if (ws) {
      await once(ws, "open");
    }
    for (const frame of continuation ? [bytes, bytes, continuation] : [bytes, bytes]) {
      sent = frame;
      if (ws) {
        const reply = once(ws, "message");
        ws.send(frame, { binary: false });
        await reply;
      } else {
        await new Promise<void>((resolve, reject) => {
          const req = request("http://" + origin + "/responses", {
            method: "POST",
            headers: { "content-length": frame.length },
          });
          req.once("response", (res) => {
            assert.equal(res.statusCode, 200);
            res.on("end", resolve);
            res.resume();
          });
          req.once("error", reject);
          req.end(frame);
        });
      }
    }
    return { wire: bytes.length, results };
  } finally {
    ws?.terminate();
    for (const socket of wss.clients) {
      socket.terminate();
    }
    wss.close();
    server.close();
    context.close();
  }
}
for (const mib of [2, 8, 20]) {
  const input = history(mib);
  assert.equal(Buffer.byteLength(input), mib * 1024 * 1024);
  for (const transport of ["http", "websocket"] as const) {
    for (const rewrite of [false, true]) {
      for (let pair = 0; pair < (mode === "counts" ? 1 : 7); pair++) {
        for (const [revision, api] of Object.entries(
          pair % 2 ? { candidate, baseline } : { baseline, candidate },
        )) {
          const { wire, results } = await measure(api, transport, input, rewrite);
          console.log(
            JSON.stringify({
              mib,
              transport,
              rewrite,
              pair,
              revision,
              wire,
              cold: results[0],
              warm: results[1],
              continuation: results[2],
              load: loadavg(),
            }),
          );
        }
      }
    }
  }
}
