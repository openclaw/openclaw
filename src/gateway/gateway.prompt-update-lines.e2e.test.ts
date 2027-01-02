import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CHECKPOINT_SECTIONS } from "../agents/sessions/compaction/checkpoint.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";

const SESSION = "agent:main:prompt-update-lines";
const DAY = "DAY-RULE: share the daily report.";
const NIGHT = "NIGHT-RULE: withhold the daily report.";
const KEPT = "KEPT-RULE-20:";
const CHECKPOINT = CHECKPOINT_SECTIONS.map((title) => `## ${title}\n- carried`).join("\n\n");

let workspace = "";
const chat = createChatFixture("prompt-update-lines", {
  configure: (config) => {
    workspace = config.agents?.defaults?.workspace ?? "";
    return config;
  },
  respond: async (body) =>
    body.includes("Write the context checkpoint for this session now.")
      ? CHECKPOINT
      : "Fixture reply complete.",
});

beforeEach(() => chat.start());
afterEach(() => chat.close());

const editRules = (...rules: string[]) => {
  const kept = Array.from({ length: 40 }, (_, index) => `KEPT-RULE-${index}: keep it tidy.`);
  const lines = [...rules, ...kept].map((rule) => `- ${rule}`);
  return fs.writeFile(path.join(workspace, "AGENTS.md"), `# Rules\n${lines.join("\n")}\n`);
};

function lastPrompt() {
  const request = JSON.parse(chat.requests.at(-1) ?? "{}") as {
    instructions?: string;
    input: Array<{ content?: string | Array<{ text?: string }> }>;
  };
  const parts = [
    request.instructions ?? "",
    ...request.input.map(({ content }) =>
      typeof content === "string" ? content : (content ?? []).map(({ text }) => text).join("\n"),
    ),
  ];
  const applies = (rule: string) =>
    parts.reduce((known, part) => {
      if (part.includes(KEPT)) {
        return part.includes(`\n- ${rule}`);
      }
      if (new RegExp(`\\nAdded after: .+\\n- ${rule}`, "u").test(part)) {
        return true;
      }
      return known && !part.includes(`\nRemoved: - ${rule}`);
    }, false);
  return {
    original: parts.find((part) => part.includes(KEPT)),
    rules: [DAY, NIGHT].filter(applies),
    fullCopies: parts.filter((part) => part.includes(KEPT)).length,
  };
}

it("sends one changed rule without the rest, also after a restart and a compaction", async () => {
  let pinned: string | undefined;
  const ask = async (message: string) => {
    await sendChatAndWait(chat.client, SESSION, message);
    const { original, ...rest } = lastPrompt();
    pinned ??= original;
    expect(original).toBe(pinned);
    return rest;
  };
  await editRules(DAY);
  expect(await ask("First")).toEqual({ rules: [DAY], fullCopies: 1 });
  for (const rules of [[NIGHT], [DAY], [DAY, NIGHT], [], [NIGHT]]) {
    await editRules(...rules);
    expect(await ask(`Now ${rules.length}`)).toEqual({ rules, fullCopies: 1 });
    expect(chat.requests.at(-1)).toContain("Keep the rest of this section.");
  }

  await chat.restart();
  expect(await ask("After the restart")).toEqual({ rules: [NIGHT], fullCopies: 1 });
  await editRules(DAY, NIGHT);
  expect(await ask("Edited after the restart")).toEqual({ rules: [DAY, NIGHT], fullCopies: 1 });

  const compaction = await chat.client.request<{ compacted: boolean }>(
    "sessions.compact",
    { key: SESSION },
    { timeoutMs: 60_000 },
  );
  expect(compaction.compacted).toBe(true);
  pinned = undefined;
  expect(await ask("After the compaction")).toEqual({ rules: [DAY, NIGHT], fullCopies: 1 });
  expect(pinned).toContain(`- ${DAY}\n- ${NIGHT}`);
  expect(chat.requests.at(-1)).not.toContain("Keep the rest of this section.");
  await editRules(NIGHT);
  expect(await ask("Edited after the compaction")).toEqual({ rules: [NIGHT], fullCopies: 1 });
}, 240_000);
