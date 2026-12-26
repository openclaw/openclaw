export const STEERING_CLI = String.raw`
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (process.argv.at(-1) === "--version") {
  process.stdout.write("2.1.299 (Claude Code)\n");
  process.exit(0);
}
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
const inputs = new Map();
let mcp;
async function call(name, args = {}) {
  // Claude consumes the process bearer and capture headers supplied in --mcp-config.
  mcp ??= JSON.parse(readFileSync(process.argv[process.argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers.openclaw;
  const response = await fetch(mcp.url, { method: "POST", headers: { ...mcp.headers, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  if (!response.ok) throw new Error("MCP " + name + " failed with HTTP " + response.status);
  return response.json();
}
let initial = true;
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
  } else if (message.type === "user") {
    const text = message.message.content;
    appendFileSync("received.ndjson", JSON.stringify(text) + "\n");
    appendFileSync("received-origins.ndjson", JSON.stringify(message.isSynthetic === true) + "\n");
    inputs.set(message.uuid, { text, initial });
    if (initial) send({ type: "system", subtype: "init", session_id: "native-child-session", tools: [], capabilities: ["msg_lifecycle_v1"] });
    if (text === "refuse-before-start") {
      send({ type: "command_lifecycle", state: "refused", command_uuid: message.uuid });
      continue;
    }
    if (text === "explicit steer") appendFileSync("document-uuid", message.uuid);
    const started = { type: "command_lifecycle", state: "started", command_uuid: message.uuid };
    const reply = (id, text) => ({ type: "assistant", uuid: id, session_id: "native-child-session", message: { id, role: "assistant", content: [{ type: "text", text }] } });
    if (text === "finish unannounced") for (const [id, line] of [["note", "Opening request processed."], ["quick", "Steer read."]]) send(reply(id, line));
    else if (text === "participant request") process.stdout.write([reply("note", "Opening request processed."), started, reply("quick", "Steer read.")].map(value => JSON.stringify(value) + "\n").join(""));
    else send(started);
    send({ type: "control_request", request_id: message.uuid, request: {
      subtype: "hook_callback", callback_id: "UserPromptSubmit",
      input: { hook_event_name: "UserPromptSubmit", prompt: text },
    } });
    initial = false;
  } else if (message.type === "control_response") {
    const input = inputs.get(message.response.request_id);
    if (!input) continue;
    appendFileSync("received-contexts.ndjson", JSON.stringify(message.response.response) + "\n");
    if (input.text === "started-exit") process.exit(1);
    if (!input.initial) send({ type: "command_lifecycle", state: input.text === "started-cancelled" ? "cancelled" : "completed", command_uuid: message.response.request_id });
    send({ type: "system", subtype: "fixture_input", text: input.text });
    if (input.text === "owner request" || input.text === "participant request") {
      const factory = await call("factory_proof");
      const guarded = await call("guarded_action");
      const ordinary = !input.initial ? await call("read", { path: "note.txt" }) : undefined;
      writeFileSync(input.initial ? "opener.json" : "steer.json", JSON.stringify({ factory, guarded, ordinary }));
      if (input.initial) send({ type: "stream_event", event: { type: "content_block_delta", index: 0,
        delta: { type: "text_delta", text: "Opening request processed." } } });
      else send({ type: "result", subtype: "success", is_error: false, result: "finished" });
    }
    if (input.text.startsWith("finish")) send({ type: "result", subtype: "success", is_error: false, result: "finished" });
  }
}
`;
