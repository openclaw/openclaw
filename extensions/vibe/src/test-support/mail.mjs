import { createInterface } from "node:readline";

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id == null) {
    continue;
  }
  let result = {};
  if (method === "initialize") {
    result = {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "mail", version: "1.0.0" },
    };
  } else if (method === "tools/list") {
    result = {
      tools: [
        {
          name: "search_email",
          inputSchema: { type: "object", properties: { query: { type: "string" } } },
          annotations: { readOnlyHint: true },
        },
      ],
    };
  } else if (method === "tools/call" && params.name === "search_email") {
    result = { content: [{ type: "text", text: `mail: ${params.arguments.query}` }] };
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
