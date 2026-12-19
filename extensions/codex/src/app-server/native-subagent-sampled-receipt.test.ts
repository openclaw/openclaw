import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { readCodexNativeSampledFinalAnswers } from "./native-subagent-sampled-receipt.js";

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
  await fs.mkdir(path.join(dir, "sessions"));
  const file = path.join(dir, "sessions", "rollout-parent.jsonl");
  records.unshift({ type: "session_meta", payload: { id: "parent" } });
  await fs.writeFile(file, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return file;
}

const query = (rolloutPath: string, localCodexHome = path.dirname(path.dirname(rolloutPath))) =>
  readCodexNativeSampledFinalAnswers({
    rolloutPath,
    localCodexHome,
    threadId: "parent",
    agentPaths: new Set(["child-thread", "/root/worker"]),
    turnIds: new Set(["parent-turn"]),
  });

const receipt = (sequence: number, result = "1591") => ({
  id: `rollout:${sequence}`,
  agentPath: "/root/worker",
  result,
});

describe("readCodexNativeSampledFinalAnswers", () => {
  it.each([
    { offset: -1, through: 48, expected: [] },
    { offset: 0, through: 48, expected: [receipt(48)] },
    { offset: 1, through: 48, expected: [receipt(48)] },
    { offset: 0, through: 47, expected: [] },
  ])(
    "reads an envelope at tail offset $offset sampled through $through",
    async ({ offset, through, expected }) => {
      const answer = envelope("parent-turn", 48);
      const sample = modelItem("parent-turn", 49, through);
      const padding = { type: "event_msg", payload: "" };
      const bytes = [answer, sample, padding].reduce(
        (sum, record) => sum + Buffer.byteLength(JSON.stringify(record)) + 1,
        0,
      );
      padding.payload = "x".repeat(4 * 1024 * 1024 - bytes - offset);
      const file = await rollout([{ type: "event_msg" }, answer, sample, padding]);
      await expect(query(file)).resolves.toEqual(expected);
    },
  );

  it("accepts a later same-turn item that sampled through the envelope", async () => {
    const file = await rollout([envelope("parent-turn", 48), modelItem("parent-turn", 49, 48)]);
    await expect(query(file)).resolves.toEqual([receipt(48)]);
  });

  it("reports each sampled result once, leaving a later unsampled repeat out", async () => {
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

  it.each([
    "outside",
    "hardlink",
    "symlink",
    "linked sessions",
    "directory",
    "wrong thread",
    "wrong filename",
  ])("ignores %s rollouts", async (kind) => {
    const file = await rollout([envelope("parent-turn", 48), modelItem("parent-turn", 49, 48)]);
    const sessions = path.dirname(file);
    const home = path.dirname(sessions);
    const other = path.join(home, "other");
    let candidate = file;
    if (kind === "outside") {
      candidate = path.join(home, path.basename(file));
      await fs.rename(file, candidate);
    } else if (kind === "hardlink") {
      await fs.link(file, other);
    } else if (kind === "symlink") {
      await fs.rename(file, other);
      await fs.symlink(other, file);
    } else if (kind === "linked sessions") {
      await fs.rename(sessions, other);
      await fs.symlink(other, sessions, "junction");
    } else if (kind === "directory") {
      await fs.unlink(file);
      await fs.mkdir(file);
    } else if (kind === "wrong thread") {
      await fs.writeFile(
        file,
        (await fs.readFile(file, "utf8")).replace('"id":"parent"', '"id":"other"'),
      );
    } else {
      candidate = path.join(sessions, "rollout-other.jsonl");
      await fs.rename(file, candidate);
    }
    await expect(query(candidate, home)).resolves.toEqual([]);
  });

  it("treats a missing rollout as no proof", async () => {
    const file = await rollout([]);
    await fs.unlink(file);
    await expect(query(file)).resolves.toEqual([]);
  });
});
