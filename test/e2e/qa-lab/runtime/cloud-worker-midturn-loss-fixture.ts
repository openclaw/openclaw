import { createServer, type ServerResponse } from "node:http";

export const MODEL_REF = "mock-openai/gpt-5.6-luna";
export const BASELINE_PROMPT = "Reply exactly: CLOUD-MIDTURN-BASELINE";
export const BASELINE_REPLY = "CLOUD-MIDTURN-BASELINE";
export const WORKER_PERMISSION_PROMPT =
  "WORKER-PERMISSION-PROOF: run the requested workspace and exec checks.";
export const WORKER_PERMISSION_REPLY = "WORKER-PERMISSION-PROOF-OK";
export const PROOF_TIMEOUT_MS = 180_000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function waitFor<T>(
  label: string,
  read: () => T | undefined | Promise<T | undefined>,
) {
  const deadline = Date.now() + PROOF_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) {
      return value;
    }
    await delay(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function writeSseEvent(response: ServerResponse, event: unknown): void {
  response.write(`data: ${JSON.stringify(event)}\n\n`);
}

function assistantItem(id: string, text: string, phase: "commentary" | "final_answer") {
  return {
    type: "message",
    id,
    role: "assistant",
    phase,
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
}

function writeFunctionCall(
  response: ServerResponse,
  params: { callId: string; name: string; arguments: Record<string, unknown> },
): void {
  const args = JSON.stringify(params.arguments);
  const item = {
    type: "function_call",
    id: `fc_${params.callId}`,
    call_id: params.callId,
    name: params.name,
    arguments: args,
  };
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  writeSseEvent(response, {
    type: "response.output_item.added",
    output_index: 0,
    item: { ...item, arguments: "" },
  });
  writeSseEvent(response, {
    type: "response.function_call_arguments.delta",
    item_id: item.id,
    output_index: 0,
    delta: args,
  });
  writeSseEvent(response, { type: "response.output_item.done", output_index: 0, item });
  writeSseEvent(response, {
    type: "response.completed",
    response: {
      id: `resp_${params.callId}`,
      status: "completed",
      output: [item],
      usage: { input_tokens: 32, output_tokens: 12, total_tokens: 44 },
    },
  });
  response.end("data: [DONE]\n\n");
}

function findFunctionCallOutput(raw: string, callId: string): string | undefined {
  const body = JSON.parse(raw) as { input?: unknown[] };
  const item = body.input?.find(
    (candidate): candidate is { call_id: string; output: unknown; type: string } =>
      typeof candidate === "object" &&
      candidate !== null &&
      "type" in candidate &&
      candidate.type === "function_call_output" &&
      "call_id" in candidate &&
      candidate.call_id === callId &&
      "output" in candidate,
  );
  return item
    ? typeof item.output === "string"
      ? item.output
      : JSON.stringify(item.output)
    : undefined;
}

function writeCompletedAssistant(response: ServerResponse, text: string, id: string): void {
  const item = assistantItem(id, text, "final_answer");
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-store",
    connection: "keep-alive",
  });
  writeSseEvent(response, {
    type: "response.output_item.added",
    output_index: 0,
    item: { ...item, status: "in_progress", content: [] },
  });
  writeSseEvent(response, {
    type: "response.output_text.delta",
    item_id: id,
    output_index: 0,
    content_index: 0,
    delta: text,
  });
  writeSseEvent(response, {
    type: "response.output_text.done",
    item_id: id,
    output_index: 0,
    content_index: 0,
    text,
  });
  writeSseEvent(response, { type: "response.output_item.done", output_index: 0, item });
  writeSseEvent(response, {
    type: "response.completed",
    response: {
      id: `resp_${id}`,
      status: "completed",
      output: [item],
      usage: { input_tokens: 32, output_tokens: 8, total_tokens: 40 },
    },
  });
  response.end("data: [DONE]\n\n");
}

async function readRequestBody(request: AsyncIterable<unknown>): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function startMidturnProvider(
  options: { beforeBaselineReply?: () => Promise<void> } = {},
) {
  const requests: string[] = [];
  let outsideWriteOutput = "";
  let execOutput = "";
  const server = createServer((request, response) => {
    void (async () => {
      if (request.method === "GET" && request.url === "/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "gpt-5.6-luna", object: "model" }] }));
        return;
      }
      if (request.method !== "POST" || request.url !== "/v1/responses") {
        response.writeHead(404).end();
        return;
      }
      const raw = await readRequestBody(request);
      requests.push(raw);
      if (raw.includes(WORKER_PERMISSION_PROMPT)) {
        const insideOutput = findFunctionCallOutput(raw, "call_worker_permission_inside");
        if (insideOutput === undefined) {
          writeFunctionCall(response, {
            callId: "call_worker_permission_inside",
            name: "write",
            arguments: {
              path: "worker-permission-in-root.txt",
              content: "worker permission proof\n",
            },
          });
          return;
        }
        const outsideOutput = findFunctionCallOutput(raw, "call_worker_permission_outside");
        if (outsideOutput === undefined) {
          writeFunctionCall(response, {
            callId: "call_worker_permission_outside",
            name: "write",
            arguments: { path: "../worker-permission-outside.txt", content: "escaped\n" },
          });
          return;
        }
        outsideWriteOutput = outsideOutput;
        const deniedExecOutput = findFunctionCallOutput(raw, "call_worker_permission_exec");
        if (deniedExecOutput === undefined) {
          writeFunctionCall(response, {
            callId: "call_worker_permission_exec",
            name: "exec",
            arguments: {
              command: "printf WORKER_EXEC_ESCAPED > worker-exec-escaped.txt",
            },
          });
          return;
        }
        execOutput = deniedExecOutput;
        const visibleDenial =
          execOutput.includes("SYSTEM_RUN_DENIED") &&
          execOutput.includes("Headless runs cannot wait for interactive exec approval");
        const outsideRejected = /escape|outside|containment|workspace/iu.test(outsideWriteOutput);
        writeCompletedAssistant(
          response,
          visibleDenial && outsideRejected
            ? `${WORKER_PERMISSION_REPLY}\n${execOutput}`
            : `WORKER-PERMISSION-PROOF-FAILED\noutside=${outsideWriteOutput}\nexec=${execOutput}`,
          "msg_worker_permission_proof",
        );
        return;
      }
      if (raw.includes(BASELINE_PROMPT)) {
        await options.beforeBaselineReply?.();
      }
      writeCompletedAssistant(response, BASELINE_REPLY, "msg_cloud_midturn_baseline");
    })().catch((error: unknown) => {
      if (!response.headersSent) {
        response.writeHead(500);
      }
      response.end(error instanceof Error ? error.message : String(error));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("mid-turn provider did not bind");
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    get requestCount() {
      return requests.length;
    },
    get outsideWriteOutput() {
      return outsideWriteOutput;
    },
    get execOutput() {
      return execOutput;
    },
    async stop() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
