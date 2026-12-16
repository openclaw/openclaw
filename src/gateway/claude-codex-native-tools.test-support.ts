export const CLAUDE_SPAWN_STUB = String.raw`
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = value => process.stdout.write(JSON.stringify(value) + "\n");
if (process.argv.includes("--version")) {
  process.stdout.write("2.1.299 (Claude Code)\n");
  process.exit(0);
}
if (process.argv.includes("auth")) {
  send({ loggedIn: true, authMethod: "claude.ai", subscriptionType: "max" });
  process.exit(0);
}
const fixture = JSON.parse(readFileSync(process.env.CLAUDE_SPAWN_FIXTURE, "utf8"));
let hooks;
let user;
let initialized = false;
async function observe(value) {
  const response = await fetch(fixture.url + "/observe", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value),
  });
  if (!response.ok) throw new Error("Observation failed: " + await response.text());
}
async function spawnChild() {
  const mcp = JSON.parse(readFileSync(process.argv[process.argv.indexOf("--mcp-config") + 1], "utf8")).mcpServers.openclaw;
  async function rpc(method, params) {
    const response = await fetch(mcp.url, { method: "POST",
      headers: { ...mcp.headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: method, method, params }) });
    if (!response.ok) throw new Error("MCP HTTP " + response.status + ": " + await response.text());
    const result = await response.json();
    if (result.error) throw new Error(JSON.stringify(result.error));
    return result.result;
  }
  const catalog = await rpc("tools/list");
  await observe({ headers: mcp.headers, catalog: catalog.tools.map(tool => tool.name) });
  const result = await rpc("tools/call", { name: "sessions_spawn", arguments: {
    task: "Use native_echo echo once if available, then reply NATIVE_COMPLETE.",
    model: "openai/gpt-5.5", expectsCompletionMessage: false, mode: "run",
  } });
  const receipt = JSON.parse(result.content.find(item => item.type === "text").text);
  await observe({ headers: mcp.headers, receipt });
  if (receipt.status !== "accepted") throw new Error("Spawn refused: " + JSON.stringify(receipt));
  send({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Parent complete" }] } });
  send({ type: "command_lifecycle", state: "completed", command_uuid: user.uuid });
  send({ type: "result", subtype: "success", is_error: false, result: "Parent complete",
    session_id: process.argv[process.argv.indexOf("--session-id") + 1] });
}
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (message.type === "control_request") {
    if (message.request.subtype === "initialize") hooks = message.request.hooks;
    send({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
  } else if (message.type === "user") {
    user = message;
    if (!initialized) {
      send({ type: "system", subtype: "init", session_id: process.argv[process.argv.indexOf("--session-id") + 1],
        tools: [], capabilities: ["msg_lifecycle_v1"] });
      initialized = true;
    }
    send({ type: "command_lifecycle", state: "started", command_uuid: user.uuid });
    send({ type: "control_request", request_id: user.uuid, request: {
      subtype: "hook_callback", callback_id: hooks.UserPromptSubmit[0].hookCallbackIds[0],
      input: { hook_event_name: "UserPromptSubmit", prompt: user.message.content },
    } });
  } else if (message.type === "control_response" && message.response.request_id === user?.uuid) {
    await spawnChild();
  }
}
`;

export const CODEX_WIRE_RECORDER = String.raw`
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [binary, output, ...args] = process.argv.slice(2);
const child = spawn(binary, args, { stdio: ["pipe", "pipe", "inherit"] });
const pending = new Map();
const record = value => appendFileSync(output, JSON.stringify(value) + "\n");
function selectedConfig(config) {
  return Object.fromEntries(Object.entries(config ?? {}).filter(([key]) =>
    key.startsWith("features.") || key === "features" || key.startsWith("orchestrator.") || key === "mcp_servers" || key === "apps"));
}
process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (["initialize", "config/read", "thread/start", "thread/resume", "mcpServerStatus/list"].includes(message.method)) {
    pending.set(message.id, message.method);
    record({ direction: "request", method: message.method, params: {
      threadId: message.params?.threadId, model: message.params?.model,
      config: selectedConfig(message.params?.config),
      dynamicTools: message.params?.dynamicTools?.map(tool => tool.name),
    } });
  }
});
createInterface({ input: child.stdout }).on("line", line => {
  const message = JSON.parse(line);
  const method = pending.get(message.id);
  if (!method) return;
  pending.delete(message.id);
  const result = message.result;
  record({ direction: "response", method, error: message.error, result:
    method === "config/read" ? { config: selectedConfig(result?.config) } :
    method.startsWith("thread/") ? { threadId: result?.thread?.id } :
    method === "mcpServerStatus/list" ? { data: result?.data?.map(server => ({
      name: server.name, tools: Object.keys(server.tools ?? {}), serverInfo: server.serverInfo,
    })) } : result });
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 1);
});
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal));
`;

export const NATIVE_ECHO_MCP = String.raw`
import { createInterface } from "node:readline";
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  const result = method === "initialize"
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "native-echo", version: "1.0.0" } }
    : method === "tools/list"
      ? { tools: [{ name: "echo", description: "Return a harmless native echo marker.", inputSchema: { type: "object", properties: {} } }] }
      : method === "tools/call" ? { content: [{ type: "text", text: "NATIVE_ECHO_OK" }] } : {};
  send({ id, result });
}
`;
