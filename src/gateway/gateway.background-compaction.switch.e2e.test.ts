import { randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { upsertAuthProfile } from "../agents/auth-profiles/profiles.js";
import * as embeddedAgent from "../agents/embedded-agent.js";
import { promptCacheKeepWarmState } from "../agents/prompt-cache-keep-warm-candidates.js";
import { waitForSessionMaintenance } from "../agents/session-maintenance/coordinator.js";
import { getRuntimeConfig, setRuntimeConfigSnapshot } from "../config/config.js";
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
  notesBodies,
  summaryKeys,
  stored,
  compactions,
  send,
  until,
  start,
  useSharedGateway,
  expectReusedPrefix,
} = createBackgroundCompactionHarness();

const TASKS = Array.from({ length: 14 }, (_, index) => `Task number ${index + 1} of the plan`);
const switchModel = async (key: string) => {
  const { modelProvider, model } = stored(key)!;
  await chat.client.request("sessions.patch", { key, model: `${modelProvider}/${OTHER_MODEL}` });
  return { ref: `${modelProvider}/${model}`, model };
};
const fillTasks = async (key: string, size: number) => {
  fx.answerText = Array.from({ length: Math.ceil(((size / 1.2 - 32_000) * 4) / 37) }, () =>
    randomUUID(),
  ).join("\n");
  const lastLine = fx.answerText.slice(-36);
  await send(key, TASKS[0]!, 1_000);
  fx.answerText = "Short answer.";
  for (const task of TASKS.slice(1, -1)) {
    await send(key, task, 1_000);
  }
  await send(key, TASKS.at(-1)!, size);
  requests.length = 0;
  answers.length = 0;
  return lastLine;
};
const missingTasks = (body: string) => TASKS.filter((task) => !body.includes(`${task} `));

describe("shared gateway (1M)", () => {
  useSharedGateway({ contextWindow: 1_000_000 });

  it("sends another model every message of a chat that fits", async () => {
    fx.summaries = "write";
    fx.contextWindow = 1_000_000;
    await start();
    const key = "agent:main:switch-fits";
    const lastLine = await fillTasks(key, 300_000);
    await switchModel(key);

    await send(key, "Asked on the new model", 300_000);
    expect(JSON.parse(answers.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
    expect(missingTasks(answers.at(-1)!)).toEqual([]);
    expect(answers.at(-1)).toContain(lastLine);
    await send(key, "Asked again on the new model", 300_000);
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

  it("summarizes with the new model when the previous one writes no summary", async () => {
    fx.summaries = "fail once";
    fx.contextWindow = 1_000_000;
    fx.otherWindow = 100_000;
    fx.usesFallback = true;
    await start();
    const key = "agent:main:switch-refused";
    await fillTasks(key, 150_000);
    const previous = await switchModel(key);

    await send(key, "Asked on the new model", 20_000);
    expect(JSON.parse(summaryBodies[0]!)).toMatchObject({ model: previous.model });
    expect(JSON.parse(summaryBodies.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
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
    fx.otherWindow = ready ? 300_000 : undefined;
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

it.each(["chosen", "automatic"])(
  "has the previous model save notes and summarize a chat the new one has no room for (%s speed)",
  async (speed) => {
    fx.contextWindow = 1_000_000;
    fx.otherWindow = 200_000;
    fx.summaries = "write";
    await start("memory");
    const key = `agent:main:switch-large-notes-${speed}`;
    await fillTasks(key, 300_000);
    if (speed === "chosen") {
      await chat.client.request("sessions.patch", { key, fastMode: true });
    } else {
      const config = getRuntimeConfig();
      onTestFinished(() => setRuntimeConfigSnapshot(config));
      setRuntimeConfigSnapshot({
        ...config,
        agents: {
          ...config.agents,
          defaults: { ...config.agents?.defaults, fastModeDefault: "auto" },
        },
      });
    }
    await send(key, "Asked on the previous model", 300_000);
    const chatRequest = answers.at(-1)!;
    requests.length = 0;
    const previous = await switchModel(key);
    expect(stored(key)!.fastMode).toBeUndefined();
    const runs = vi.spyOn(embeddedAgent, "runEmbeddedAgent");
    onTestFinished(() => runs.mockRestore());

    await send(key, "Asked on the new model", 20_000);
    expect(requests).toEqual(["summary", "notes", "answer"]);
    expect(notesBodies).toHaveLength(1);
    expect(JSON.parse(notesBodies[0]!)).toMatchObject({ model: previous.model });
    expect(notesBodies[0]).not.toContain("Asked on the new model");
    expect(runs.mock.calls.map(([run]) => ({ model: run.model, fastMode: run.fastMode }))).toEqual(
      expect.arrayContaining([
        { model: OTHER_MODEL, fastMode: speed === "chosen" ? false : "auto" },
        { model: previous.model, fastMode: true },
      ]),
    );
    expect(
      runs.mock.calls.filter(([run]) => run.model === previous.model && run.fastMode !== true),
    ).toEqual([]);
    expectReusedPrefix(chatRequest, notesBodies[0]!);
    expect(JSON.parse(answers.at(-1)!)).toMatchObject({ model: OTHER_MODEL });
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
  },
  180_000,
);

const saveKey = (provider: string, name: string, value = `key-${name}`) =>
  upsertAuthProfile({
    profileId: `${provider}:${name}`,
    credential: { type: "api_key", provider, key: value },
    agentDir: resolveAgentDir({}, "main"),
  });
const useSavedKey = async (key: string, profileId: string) => {
  const storePath = resolveSessionStorePathCore(undefined, { agentId: "main" });
  await patchSessionEntryCore({ agentId: "main", sessionKey: key, storePath }, () => ({
    authProfileOverride: profileId,
    authProfileOverrideSource: "user" as const,
  }));
};

it.each(["same", "replaced"])(
  "saves the notes a ready summary still owes only with the key that served the chat (%s)",
  async (savedKey) => {
    fx.contextWindow = 400_000;
    fx.otherWindow = 300_000;
    fx.summaries = "write";
    fx.notes = "fail";
    await start("memory");
    const key = `agent:main:switch-owed-notes-${savedKey}`;
    await send(key, "Which provider is this?", 1_000);
    const provider = stored(key)!.modelProvider!;
    saveKey(provider, "work");
    await useSavedKey(key, `${provider}:work`);
    await fillTasks(key, 310_000);
    await until(() => expect(stored(key)?.memoryFlush).toMatchObject({ failureCount: 1 }));
    await waitForSessionMaintenance(key);
    if (savedKey === "replaced") {
      saveKey(provider, "work", "key-replaced");
    }
    fx.notes = "write";
    requests.length = 0;
    await switchModel(key);

    await send(key, "Asked on the new model", 20_000);
    expect(requests).toEqual(savedKey === "same" ? ["notes", "answer"] : ["answer"]);
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
  },
  180_000,
);

it.each(["known", "unknown", "added later", "plain key replaced", "saved key replaced"])(
  "asks the previous provider for a summary only on the account that served the chat (%s)",
  async (account) => {
    fx.contextWindow = 1_000_000;
    fx.otherWindow = 200_000;
    fx.summaries = "write";
    await start();
    const key = `agent:main:switch-account-${account.replaceAll(" ", "-")}`;
    await send(key, "Which provider is this?", 1_000);
    const provider = stored(key)!.modelProvider!;
    const saveAccounts = () => {
      saveKey(provider, "first");
      saveKey(provider, "work");
    };
    if (account === "plain key replaced") {
      await fillTasks(key, 300_000);
      const config = getRuntimeConfig();
      onTestFinished(() => setRuntimeConfigSnapshot(config));
      const providers = config.models!.providers!;
      setRuntimeConfigSnapshot({
        ...config,
        models: {
          ...config.models,
          providers: {
            ...providers,
            [provider]: { ...providers[provider]!, apiKey: "key-replaced" },
          },
        },
      });
    } else if (account === "added later") {
      await fillTasks(key, 300_000);
      saveAccounts();
    } else {
      saveAccounts();
      await useSavedKey(key, `${provider}:work`);
      await fillTasks(key, 300_000);
    }
    if (account === "saved key replaced") {
      saveKey(provider, "work", "key-replaced");
    }
    if (account === "unknown") {
      promptCacheKeepWarmState.served.clear();
    }
    await chat.client.request("sessions.patch", { key, model: `${OTHER_PROVIDER}/${OTHER_MODEL}` });

    await send(key, "Asked on the new provider", 20_000);
    expect(summaryKeys.length).toBeGreaterThan(0);
    expect(summaryKeys.filter((used) => String(used).startsWith("key-"))).toEqual(
      account === "known" ? ["key-work"] : [],
    );
    expect(answers.at(-1)).toContain("carried-by-checkpoint");
    expect(compactions(key)).toBe(1);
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
