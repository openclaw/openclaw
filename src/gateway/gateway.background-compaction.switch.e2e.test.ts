import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { upsertAuthProfile } from "../agents/auth-profiles/profiles.js";
import { promptCacheKeepWarmState } from "../agents/prompt-cache-keep-warm-candidates.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { patchSessionEntryCore } from "../config/sessions/session-accessor.js";
import {
  OTHER_MODEL,
  OTHER_PROVIDER,
  createBackgroundCompactionHarness,
} from "./background-compaction.test-support.js";

const {
  fx,
  chat,
  requests,
  answers,
  summaryBodies,
  notesModels,
  summaryKeys,
  stored,
  compactions,
  send,
  until,
  start,
  useSharedGateway,
} = createBackgroundCompactionHarness();

const TASKS = Array.from({ length: 14 }, (_, index) => `Task number ${index + 1} of the plan`);
/** Selects the other model and returns the one that answered so far. */
const switchModel = async (key: string) => {
  const { modelProvider, model } = stored(key)!;
  await chat.client.request("sessions.patch", { key, model: `${modelProvider}/${OTHER_MODEL}` });
  return { ref: `${modelProvider}/${model}`, model };
};
/** The text is as large as the reported size: another model's report is not reused. */
const fillTasks = async (key: string, size: number) => {
  fx.answerText = Array.from({ length: Math.ceil(((size / 1.2 - 32_000) * 4) / 37) }, () =>
    randomUUID(),
  ).join("\n");
  await send(key, TASKS[0]!, 1_000);
  fx.answerText = "Short answer.";
  for (const task of TASKS.slice(1, -1)) {
    await send(key, task, 1_000);
  }
  await send(key, TASKS.at(-1)!, size);
  requests.length = 0;
  answers.length = 0;
};
const missingTasks = (body: string) => TASKS.filter((task) => !body.includes(`${task} `));

describe("shared gateway (1M)", () => {
  useSharedGateway({ contextWindow: 1_000_000 });

  it("sends another model every message of a chat that fits", async () => {
    fx.summaries = "write";
    fx.contextWindow = 1_000_000;
    await start();
    const key = "agent:main:switch-fits";
    await fillTasks(key, 60_000);
    await switchModel(key);

    await send(key, "Asked on the new model", 60_000);
    expect(JSON.parse(answers.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
    expect(missingTasks(answers.at(-1)!)).toEqual([]);
    await send(key, "Asked again on the new model", 60_000);
    expect(missingTasks(answers.at(-1)!)).toEqual([]);
    expect(requests).toEqual(["answer", "answer"]);
    expect(compactions(key)).toBe(0);
  }, 180_000);

  it("returns to the first model without a summary when nothing was sent in between", async () => {
    fx.summaries = "write";
    fx.contextWindow = 1_000_000;
    await start();
    const key = "agent:main:switch-back";
    await fillTasks(key, 300_000);
    const previous = await switchModel(key);
    await chat.client.request("sessions.patch", { key, model: previous.ref });

    await send(key, "Asked on the first model again", 300_000);
    expect(requests).toEqual(["answer"]);
    expect(JSON.parse(answers.at(-1)!)).toMatchObject({ model: previous.model });
    expect(missingTasks(answers.at(-1)!)).toEqual([]);
    expect(compactions(key)).toBe(0);
  }, 180_000);

  it("sends the whole large chat when the previous model writes no summary", async () => {
    fx.summaries = "fail";
    fx.contextWindow = 1_000_000;
    await start();
    const key = "agent:main:switch-refused";
    await fillTasks(key, 300_000);
    await switchModel(key);

    await send(key, "Asked on the new model", 300_000);
    expect(requests).toEqual(["summary", "answer"]);
    expect(JSON.parse(answers.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
    expect(missingTasks(answers.at(-1)!)).toEqual([]);
    expect(compactions(key)).toBe(0);
  }, 180_000);

  it("has the previous model summarize a large chat before another model answers", async () => {
    fx.summaries = "write";
    fx.contextWindow = 1_000_000;
    await start();
    const key = "agent:main:switch-large";
    await fillTasks(key, 300_000);
    const previous = await switchModel(key);
    expect(requests).toEqual([]);

    await send(key, "Asked on the new model", 20_000);
    expect(requests).toEqual(["summary", "answer"]);
    expect(JSON.parse(summaryBodies.at(-1)!)).toMatchObject({ model: previous.model });
    expect(missingTasks(summaryBodies.at(-1)!)).toEqual([]);
    expect(JSON.parse(answers.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(answers.at(-1)).toContain("Asked on the new model");
    expect(compactions(key)).toBe(1);

    await send(key, "Asked again on the new model", 20_000);
    expect(requests).toEqual(["summary", "answer", "answer"]);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(chat.errors).toEqual([]);
  }, 180_000);
});

describe("shared gateway (1M, other model 100k)", () => {
  useSharedGateway({ contextWindow: 1_000_000, otherWindow: 100_000, usesFallback: true });

  it("summarizes with the previous model when the chat does not fit the new one", async () => {
    fx.summaries = "write";
    fx.contextWindow = 1_000_000;
    fx.otherWindow = 100_000;
    fx.usesFallback = true;
    await start();
    const key = "agent:main:switch-smaller";
    await fillTasks(key, 150_000);
    const previous = await switchModel(key);

    await send(key, "Asked on the new model", 20_000);
    expect(requests).toEqual(["summary", "answer"]);
    expect(JSON.parse(summaryBodies.at(-1)!)).toMatchObject({ model: previous.model });
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
  }, 180_000);

  it("summarizes with a fallback that the chat does not fit", async () => {
    fx.summaries = "write";
    fx.contextWindow = 1_000_000;
    fx.otherWindow = 100_000;
    fx.usesFallback = true;
    await start();
    const key = "agent:main:fallback-smaller";
    await fillTasks(key, 150_000);
    fx.primaryDown = true;

    await send(key, "Asked while the first model is down", 20_000);
    expect(JSON.parse(answers.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
    expect(JSON.parse(summaryBodies.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
  }, 180_000);
});

it.each(["with a ready summary", "without one"])(
  "hands the chat to a fallback %s and drops nothing",
  async (summary) => {
    const ready = summary === "with a ready summary";
    fx.contextWindow = ready ? 400_000 : 1_000_000;
    fx.usesFallback = true;
    fx.summaries = "write";
    await start();
    const key = `agent:main:fallback-${summary.replaceAll(" ", "-")}`;
    await fillTasks(key, 310_000);
    if (ready) {
      await until(() => expect(stored(key)?.idleSummary).toBeDefined());
    }
    const written = summaryBodies.length;
    fx.primaryDown = true;

    await send(key, "Asked while the first model is down", 20_000);
    expect(JSON.parse(answers.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
    expect(summaryBodies).toHaveLength(written);
    expect(compactions(key)).toBe(ready ? 1 : 0);
    if (ready) {
      expect(answers.at(-1)).toContain("carried-by-checkpoint");
    } else {
      expect(missingTasks(answers.at(-1)!)).toEqual([]);
    }
  },
  180_000,
);

it("has the previous model save notes and summarize a large chat it hands over", async () => {
  fx.contextWindow = 1_000_000;
  fx.summaries = "write";
  await start("memory");
  const key = "agent:main:switch-large-notes";
  await fillTasks(key, 300_000);
  const previous = await switchModel(key);

  await send(key, "Asked on the new model", 20_000);
  expect(requests).toEqual(["summary", "notes", "answer"]);
  expect(notesModels).toEqual([previous.model]);
  expect(JSON.parse(answers.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
  expect(answers.at(-1)).toContain("carried-by-checkpoint");
  expect(compactions(key)).toBe(1);
}, 180_000);

it.each(["known", "unknown", "added later"])(
  "asks the previous provider for a summary only on the account that served the chat (%s)",
  async (account) => {
    fx.contextWindow = 1_000_000;
    fx.summaries = "write";
    await start();
    const key = `agent:main:switch-account-${account}`;
    await send(key, "Which provider is this?", 1_000);
    const provider = stored(key)!.modelProvider!;
    const agentDir = resolveAgentDir({}, "main");
    const saveAccounts = () => {
      for (const name of ["first", "work"]) {
        upsertAuthProfile({
          profileId: `${provider}:${name}`,
          credential: { type: "api_key", provider, key: `key-${name}` },
          agentDir,
        });
      }
    };
    if (account === "added later") {
      await fillTasks(key, 300_000);
      saveAccounts();
    } else {
      saveAccounts();
      const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
      await patchSessionEntryCore({ agentId: "main", sessionKey: key, storePath }, () => ({
        authProfileOverride: `${provider}:work`,
        authProfileOverrideSource: "user" as const,
      }));
      await fillTasks(key, 300_000);
    }
    if (account === "unknown") {
      promptCacheKeepWarmState.served.clear();
    }
    await chat.client.request("sessions.patch", { key, model: `${OTHER_PROVIDER}/${OTHER_MODEL}` });

    await send(key, "Asked on the new provider", account === "known" ? 20_000 : 300_000);
    expect(summaryKeys).toEqual(account === "known" ? ["key-work"] : []);
    expect(compactions(key)).toBe(account === "known" ? 1 : 0);
    if (account !== "known") {
      expect(missingTasks(answers.at(-1)!)).toEqual([]);
    }
  },
  180_000,
);

it("shortens the chat for a smaller model while automatic compaction is off", async () => {
  fx.contextWindow = 1_000_000;
  fx.otherWindow = 100_000;
  fx.automatic = false;
  await start();
  const key = "agent:main:switch-compaction-off";
  await fillTasks(key, 150_000);
  await switchModel(key);

  await send(key, "Asked on the new model", 20_000);
  expect(requests).toEqual(["answer"]);
  expect(answers.at(-1)).toContain("[OpenClaw context handoff]");
  expect(compactions(key)).toBe(0);
}, 180_000);
