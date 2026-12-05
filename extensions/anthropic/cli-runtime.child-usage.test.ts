import { afterEach, expect, it, vi } from "vitest";
import { collectClaudeCli, createCliTestHarness } from "./cli-runtime.test-support.js";

const harness = createCliTestHarness("claude-child-usage-");
afterEach(() => harness.cleanup());

it("reports finalized requests of this prompt's native children without forwarding their history", async () => {
  const fixture = String.raw`
import { linkSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const next = async () => JSON.parse((await lines.next()).value);
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const session_id = "native-session", prompt_id = "current-prompt";
const system = (subtype, fields = {}) => send({type: "system", subtype, session_id, ...fields});
const initialize = await next(), hooks = initialize.request.hooks;
send({type: "control_response", response: {subtype: "success", request_id: initialize.request_id, response: {}}});
system("init", {capabilities: ["msg_lifecycle_v1"]});
const user = await next();
send({type: "command_lifecycle", state: "started", command_uuid: user.uuid});
let request = 0;
const hook = async (name, fields) => {
  if (!hooks[name]) return;
  send({type: "control_request", request_id: String(++request), request: { subtype: "hook_callback",
    callback_id: hooks[name][0].hookCallbackIds[0], input: {hook_event_name: name, session_id, prompt_id, ...fields}}});
  await next();
};
await hook("UserPromptSubmit", {prompt: user.message.content});
const dir = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", process.cwd().replace(/[^a-zA-Z0-9]/g, "-"), session_id, "subagents");
mkdirSync(dir, {recursive: true});
const agents = [["outer"], ["nested", "outer"], ["orphan", "unknown"], ["alias"]];
for (const [id, parent] of agents) {
  const tool_use_id = "tool-" + id;
  await hook("PreToolUse", {tool_name: id === "outer" ? "SendMessage" : "Agent",
    tool_input: id === "outer" ? {to: id} : {}, tool_use_id, agent_id: parent});
  await hook("SubagentStart", {agent_id: id});
  system("task_started", {task_type: "local_agent", task_id: id, parent_task_id: parent, tool_use_id, is_backgrounded: false});
}
for (const [id] of agents.reverse()) {
  const file = path.join(dir, "agent-" + id + ".jsonl");
  await hook("SubagentStop", {agent_id: id, agent_transcript_path: file});
  const anchor = (uuid, promptId) => ({type: "user", uuid, parentUuid: null, promptId, message: {role: "user", content: "PRIVATE CHILD TEXT"}});
  const call = (uuid, parentUuid, requestId) => ({type: "assistant", uuid, parentUuid, requestId,
    message: {id: "msg-" + requestId, model: "model-" + id, stop_reason: "end_turn", usage: {input_tokens: 2, output_tokens: 7,
      cache_read_input_tokens: 3, cache_creation_input_tokens: 5, cache_creation: {ephemeral_1h_input_tokens: 4}}}});
  const rows = [anchor("old", "old-prompt"), anchor("now", prompt_id), call("a", "old", "old-request"),
    call("b", "now", id), call("c", "b", id), {...call("d", "now", "foreign"), sessionId: "other"}];
  writeFileSync(file, rows.map(row => JSON.stringify({agentId: id, isSidechain: true, sessionId: session_id, ...row})).join("\n") + "\n");
  if (id === "alias") linkSync(file, file + ".link");
  system("task_notification", {task_id: id, status: "completed"});
}
send({type: "result", subtype: "success", session_id, result: "parent answer", usage: {output_tokens: 11}});
await lines.next();
`;
  const report = vi.fn();
  const context = await harness.context(fixture, {
    sessionId: "resume-parent",
    reportAdditionalModelUsage: report,
    requestToolPermission: async ({ toolInput }) => ({
      behavior: "allow",
      updatedInput: toolInput,
    }),
  });
  const records = await collectClaudeCli(context);
  const usage = { input: 2, output: 7, cacheRead: 3, cacheWrite: 5, cacheWrite1h: 4 };
  expect(report).toHaveBeenCalledExactlyOnceWith(
    [{ model: "model-outer", usage }, { model: "model-nested", usage }, { unavailable: true }],
    ["tool-outer", "tool-nested", "tool-alias"],
  );
  expect(records.at(-1)).toMatchObject({ result: "parent answer", usage: { output_tokens: 11 } });
  expect(JSON.stringify(records)).not.toContain("PRIVATE CHILD TEXT");
});
