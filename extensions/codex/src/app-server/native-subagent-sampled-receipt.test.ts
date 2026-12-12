import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { readCodexNativeSampledFinalAnswers } from "./native-subagent-sampled-receipt.js";

// Shapes recorded by Codex 0.172 for a resumed parent that spawned `/root/worker`,
// called wait_agent, and then answered in the same turn.
function envelope(turnId: string, sequence: number, result = "1591", author = "/root/worker") {
  return {
    type: "response_item",
    payload: {
      type: "agent_message",
      author,
      recipient: "/root",
      content: [
        {
          type: "input_text",
          text: `Message Type: FINAL_ANSWER\nTask name: /root\nSender: ${author}\nPayload:\n${result}`,
        },
      ],
      internal_chat_message_metadata_passthrough: { turn_id: turnId },
    },
    metadata: { history_sequence: sequence, client_authored: false },
  };
}

function modelItem(turnId: string, sequence: number, sampledThrough: number) {
  return {
    type: "response_item",
    payload: {
      type: "custom_tool_call",
      name: "exec",
      input: 'text(await tools.message({action:"send",final:true,message:"1591"}))',
      internal_chat_message_metadata_passthrough: { turn_id: turnId },
    },
    metadata: { history_sequence: sequence, sampled_through_sequence: sampledThrough },
  };
}

async function rollout(records: unknown[]): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-sampled-receipt-"));
  onTestFinished(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "rollout.jsonl");
  await fs.writeFile(file, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return file;
}

const query = (rolloutPath: string) =>
  readCodexNativeSampledFinalAnswers({
    rolloutPath,
    agentPaths: new Set(["child-thread", "/root/worker"]),
    turnIds: new Set(["parent-turn"]),
  });

const receipt = (sequence: number, result = "1591") => ({
  id: `rollout:${sequence}`,
  agentPath: "/root/worker",
  result,
});

describe("readCodexNativeSampledFinalAnswers", () => {
  it("accepts a later same-turn item that sampled through the envelope", async () => {
    const file = await rollout([envelope("parent-turn", 48), modelItem("parent-turn", 49, 48)]);
    await expect(query(file)).resolves.toEqual([receipt(48)]);
  });

  it("reports each sampled result once, leaving a later unsampled repeat out", async () => {
    // A reused worker can return the same text for successive assignments.
    const file = await rollout([
      envelope("parent-turn", 48),
      modelItem("parent-turn", 49, 48),
      modelItem("parent-turn", 50, 49),
      envelope("parent-turn", 51),
    ]);
    await expect(query(file)).resolves.toEqual([receipt(48)]);
  });

  it("keeps a result owed when the parent never sampled it", async () => {
    const file = await rollout([modelItem("parent-turn", 47, 45), envelope("parent-turn", 48)]);
    await expect(query(file)).resolves.toEqual([]);
  });

  it("keeps a result owed when only an earlier sampling followed the envelope", async () => {
    const file = await rollout([envelope("parent-turn", 48), modelItem("parent-turn", 49, 47)]);
    await expect(query(file)).resolves.toEqual([]);
  });

  it("voids an unsampled envelope when compaction replaces history", async () => {
    const file = await rollout([
      envelope("parent-turn", 48),
      { type: "compacted", payload: { message: "" } },
      modelItem("parent-turn", 60, 59),
    ]);
    await expect(query(file)).resolves.toEqual([]);
  });

  it("ignores a sampling in a later turn the foreground parent did not own", async () => {
    const file = await rollout([envelope("parent-turn", 48), modelItem("next-turn", 52, 51)]);
    await expect(query(file)).resolves.toEqual([]);
    const foreign = await rollout([envelope("other-turn", 48), modelItem("other-turn", 49, 48)]);
    await expect(query(foreign)).resolves.toEqual([]);
  });

  it("reports the sampled result text for the receipt owner to match", async () => {
    const file = await rollout([
      envelope("parent-turn", 48, "42"),
      modelItem("parent-turn", 49, 48),
    ]);
    await expect(query(file)).resolves.toEqual([receipt(48, "42")]);
  });

  it("does not accept another child's envelope or quoted user text", async () => {
    const other = await rollout([
      envelope("parent-turn", 48, "1591", "/root/other"),
      modelItem("parent-turn", 49, 48),
    ]);
    await expect(query(other)).resolves.toEqual([]);
    const quoted = await rollout([
      {
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/worker\nPayload:\n1591",
            },
          ],
          internal_chat_message_metadata_passthrough: { turn_id: "parent-turn" },
        },
        metadata: { history_sequence: 48 },
      },
      modelItem("parent-turn", 49, 48),
    ]);
    await expect(query(quoted)).resolves.toEqual([]);
  });

  it("treats a missing rollout as no proof", async () => {
    await expect(query(path.join(os.tmpdir(), "missing-codex-rollout.jsonl"))).resolves.toEqual([]);
  });
});
