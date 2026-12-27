import { randomUUID } from "node:crypto";

const routes = new Map();
const servers = ["live_heap_draft7", "live_heap_draft2020"];
const drafts = {
  live_heap_draft7: "http://json-schema.org/draft-07/schema#",
  live_heap_draft2020: "https://json-schema.org/draft/2020-12/schema",
};
const receipts = Object.fromEntries(
  servers.map((name) => [
    name,
    {
      name,
      initialized: 0,
      listed: 0,
      relisted: 0,
      called: 0,
      notified: 0,
      closed: 0,
      listDurationMs: 0,
      callDurationMs: 0,
    },
  ]),
);
const tools = Object.fromEntries(
  servers.map((name) => [
    name,
    Array.from({ length: 24 }, (_tool, index) => ({
      name: index === 0 ? "probe" : `fixture_${index}`,
      description: "Return a synthetic validation result.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: Object.fromEntries(
          Array.from({ length: 12 }, (_field, field) => [
            `field_${field}`,
            {
              description: `Optional filter ${field} for synthetic operation ${index}.`,
              ...(field % 3 === 0
                ? { type: "array", items: { type: "string" }, maxItems: 16 }
                : field % 3 === 1
                  ? { type: "integer", minimum: 1, maximum: 1024 }
                  : { type: "string", maxLength: 120 }),
            },
          ]),
        ),
      },
      outputSchema: {
        $schema: drafts[name],
        ...(index === 1 ? { $id: `https://live_heap.invalid/${name}/${index}` } : {}),
        type: "object",
        required: ["live_heapResult"],
        additionalProperties: false,
        properties: {
          live_heapResult: { type: "string", const: "live_heap-validated" },
          email: { type: "string", format: "email" },
          items: { type: "array", minItems: 1, items: { type: "integer", minimum: 0 } },
          ...Object.fromEntries(
            Array.from({ length: 12 }, (_schemaField, i) => [
              `live_heapField${i}`,
              { type: "string", minLength: 2, maxLength: 64 },
            ]),
          ),
        },
      },
    })),
  ]),
);
export function mcpConfig(port) {
  return {
    servers: Object.fromEntries(
      servers.map((name) => [
        name,
        {
          transport: "sse",
          url: `http://127.0.0.1:${port}/live_heap/${name}`,
          enabled: true,
        },
      ]),
    ),
  };
}
export const mcpCode = servers
  .map((name) => {
    const suffix = name.endsWith("draft7") ? "7" : "20";
    return `const mcp${suffix} = await MCP.liveHeapDraft${suffix === "7" ? "7" : "2020"}.probe({}); if (!JSON.stringify(mcp${suffix}).includes("live_heap-validated")) throw new Error("MCP ${suffix} result missing: " + JSON.stringify(mcp${suffix}));\n`;
  })
  .join("");
export function mcpReceipts() {
  return {
    live: routes.size,
    servers: structuredClone(Object.values(receipts)),
  };
}

export async function handleMcp(req, res) {
  const match = /^\/live_heap\/(live_heap_draft7|live_heap_draft2020)(?:\/([\w-]+))?$/.exec(
    req.url ?? "",
  );
  if (!match) {
    return false;
  }
  const [, name, id] = match;
  const counts = receipts[name];
  if (req.method === "GET" && !id) {
    const endpoint = `/live_heap/${name}/${randomUUID()}`;
    const entry = { res, listed: 0 };
    routes.set(endpoint, entry);
    res.on("close", () => {
      routes.delete(endpoint);
      counts.closed++;
    });
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(`event: endpoint\ndata: ${endpoint}\n\n`);
    return true;
  }
  const entry = routes.get(req.url);
  if (req.method !== "POST" || !entry) {
    res.writeHead(404).end();
    return true;
  }
  const began = performance.now();
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
  }
  const message = JSON.parse(raw);
  res.writeHead(202).end();
  if (message.id === undefined) {
    return true;
  }
  const send = (payload) =>
    entry.res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n\n`);
  let result;
  switch (message.method) {
    case "initialize":
      counts.initialized++;
      result = {
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name, version: "1.0.0" },
      };
      break;
    case "tools/list":
      counts.listed++;
      if (entry.listed++ > 0) {
        counts.relisted++;
      }
      result = { tools: tools[name] };
      counts.listDurationMs += performance.now() - began;
      break;
    case "tools/call":
      if (message.params.name !== "probe") {
        throw new Error("Unexpected live heap fixture tool call");
      }
      counts.called++;
      send({ method: "notifications/tools/list_changed" });
      counts.notified++;
      result = {
        content: [{ type: "text", text: "live_heap-validated" }],
        structuredContent: {
          live_heapResult: "live_heap-validated",
          email: "a@example.invalid",
          items: [1],
        },
      };
      counts.callDurationMs += performance.now() - began;
      break;
    default:
      send({ id: message.id, error: { code: -32601, message: "Unsupported synthetic method" } });
      return true;
  }
  send({ id: message.id, result });
  return true;
}
