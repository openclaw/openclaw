import { once } from "node:events";
import { globSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type {
  AgentHarnessAttemptParamsV2,
  AgentHarnessAttemptResult,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  createTurnHistoryHarness,
  registerTurnHistoryContract,
} from "openclaw/plugin-sdk/agent-runtime-test-contracts";
import { AuthStorage, ModelRegistry } from "openclaw/plugin-sdk/agent-sessions";
import { onInternalSessionTranscriptUpdate } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import { runInHarnessToolAuthorityForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { createMuseAgentHarness } from "./harness.js";

let timedOut = false;
const liveItems = new Map<unknown, unknown>();

const harness = createTurnHistoryHarness<
  {
    lockStorage: () => () => void;
    show: (text: string) => Promise<void>;
    saved: (row: string) => Promise<void>;
    approve: () => Promise<void>;
    interrupted: () => Promise<unknown>;
  },
  { abortSignal?: AbortSignal },
  {
    terminal: { kind: string; error?: unknown };
    assistantTexts: string[];
    replayMetadata: AgentHarnessAttemptResult["replayMetadata"];
  }
>(async (run, play, options) => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  vi.stubEnv("MUSE_FIXTURE_SCRIPT", String((server.address() as AddressInfo).port));
  const shown: unknown[] = [];
  timedOut = false;
  const playing = once(server, "connection").then(async ([socket]) => {
    let cancelled = false;
    const interrupted = once(socket, "data").then(() => {
      cancelled = true;
    });
    void interrupted.catch(() => {});
    const saved = async (row: string) =>
      await vi.waitFor(async () => expect(await harness.rows()).toContain(row), {
        timeout: 30_000,
      });
    const send = async (step: object, sign?: string) => {
      socket.write(`${JSON.stringify(step)}\n`);
      if (sign) {
        await vi.waitFor(() => expect(shown).toContain(sign), { timeout: 10_000 });
      }
    };
    await play({
      show: async (text) => await send({ say: text }, text),
      saved,
      approve: async () => await send({ approve: "shell" }),
      interrupted: async () => await interrupted,
      say: async (text) => {
        await send({ say: text }, text);
        await saved(`assistant:${text}`);
      },
      lockStorage: () => {
        const root = process.env.OPENCLAW_STATE_DIR!;
        const locks = globSync("agents/**/*.sqlite", { cwd: root }).map((file) => {
          const database = new DatabaseSync(join(root, file));
          database.exec("BEGIN IMMEDIATE");
          return database;
        });
        expect(locks).not.toHaveLength(0);
        return () => locks.splice(0).forEach((database) => database.close());
      },
      tool: async (id) => await send({ tool: id }, `result:${id}`),
      steer: async () => {
        throw new Error("Muse has no steering");
      },
    });
    if (!cancelled && !options?.abortSignal?.aborted) {
      await send({});
    }
  });
  const muse = createMuseAgentHarness({
    binaryPath: fileURLToPath(new URL("./src/test-support/fake-muse.mjs", import.meta.url)),
    sessionStore: {
      lookup: async () => undefined,
      register: async () => {},
      delete: async () => true,
    },
  });
  const authStorage = AuthStorage.inMemory();
  const params: AgentHarnessAttemptParamsV2 = {
    runId: run.runId,
    sessionId: run.scope.sessionId,
    sessionKey: run.scope.sessionKey,
    sessionTarget: run.scope,
    sessionFile: "session.json",
    workspaceDir: run.workspaceDir,
    agentDir: run.workspaceDir,
    config: {},
    provider: "meta",
    modelId: "muse-spark-1.3",
    model: {
      id: "muse-spark-1.3",
      name: "Muse Spark",
      provider: "meta",
      api: "openai-responses",
      baseUrl: "https://api.meta.ai/v1",
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
    },
    authStorage,
    modelRegistry: ModelRegistry.inMemory(authStorage),
    authProfileStore: { version: 1, profiles: {} },
    thinkLevel: "off",
    timeoutMs: 30_000,
    onAttemptTimeout: () => {
      timedOut = true;
    },
    prompt: run.prompt,
    abortSignal: options?.abortSignal,
    userTurnTranscriptRecorder: run.promptRecorder,
    onAgentEvent: ({ stream, data }) => {
      if (stream === "assistant") {
        const { sessionId, sessionKey } = run.scope;
        liveItems.set(data.text, {
          itemIds: [data.itemId],
          runId: run.runId,
          sessionId,
          sessionKey,
        });
      }
      shown.push(
        stream === "item" && data.phase === "end" ? `result:${data.toolCallId}` : data.text,
      );
    },
    hostCapabilities: {
      kind: "agent-harness-host-capability",
      version: 1,
      assertActive: () => {},
      bindToolSurface: (tools) => tools,
      runBeforeToolCall: async (request) => ({ blocked: false, params: request.params }),
      requestApproval: async () => {
        throw new Error("The approval broke");
      },
      waitForApproval: async () => undefined,
    },
  };
  try {
    const [result] = await Promise.all([
      runInHarnessToolAuthorityForTest(params, "muse", (admitted) => muse.runAttempt(admitted)),
      playing,
    ]);
    if (!("terminal" in result)) {
      throw new Error("Muse must return a canonical attempt terminal.");
    }
    return result;
  } finally {
    await muse.dispose?.();
    server.close();
  }
});

afterEach(() => {
  liveItems.clear();
  vi.unstubAllEnvs();
});

registerTurnHistoryContract(harness, { steering: false });

it("replaces the live item of each answer with its saved text", async () => {
  const savedItems = new Map<unknown, unknown>();
  const unsubscribe = onInternalSessionTranscriptUpdate((update) => {
    const { content, __openclaw: meta } = (update.message ?? {}) as {
      content?: unknown;
      __openclaw?: { runId?: string };
    };
    const first: unknown = Array.isArray(content) ? content[0] : undefined;
    if (update.assistantItemIds && first && typeof first === "object" && "text" in first) {
      savedItems.set(first.text, {
        itemIds: update.assistantItemIds,
        runId: meta?.runId,
        sessionId: update.sessionId,
        sessionKey: update.sessionKey,
      });
    }
  });
  try {
    await harness.run(async ({ say, tool }) => {
      await say("FIRST");
      await tool("t1");
      await say("LAST");
    });
  } finally {
    unsubscribe();
  }
  const [first, last] = [liveItems.get("FIRST"), liveItems.get("LAST")];
  const complete = { itemIds: [expect.any(String)], runId: expect.any(String) };
  expect(first).toMatchObject(complete);
  expect(last).toMatchObject(complete);
  expect(last).not.toEqual(first);
  expect(savedItems.get("FIRST")).toEqual(first);
  expect(savedItems.get("LAST")).toEqual(last);
});

it("waits for a locked database and then saves the answer once", async () => {
  const result = await harness.run(async ({ tool, show, saved, say, lockStorage }) => {
    await tool("t1");
    await saved("result:1");
    const unlock = lockStorage();
    try {
      await show("ANSWER");
      await delay(8_000);
      expect(await harness.rows()).not.toContain("assistant:ANSWER");
    } finally {
      unlock();
    }
    await saved("assistant:ANSWER");
    await say("AFTER");
  });
  expect(result.terminal).toEqual({ kind: "ok" });
  expect(await harness.rows()).toEqual([
    "user:PROMPT",
    "call:1",
    "result:1",
    "assistant:ANSWER",
    "assistant:AFTER",
  ]);
});

it.each(["a tool", "an answer"])(
  "is not safe to repeat when Stop interrupts the save of %s",
  async (saved) => {
    const stop = new AbortController();
    let unlock = () => {};
    try {
      const result = await harness.run(
        async ({ show, tool, lockStorage, interrupted }) => {
          unlock = lockStorage();
          await (saved === "a tool" ? tool("t1") : show("ANSWER"));
          stop.abort();
          await interrupted();
        },
        { abortSignal: stop.signal },
      );
      expect(result.terminal.kind).toBe("aborted");
      expect(result.replayMetadata).toEqual({ hadPotentialSideEffects: true, replaySafe: false });
    } finally {
      unlock();
    }
  },
);

it("ends the turn when an approval breaks while the database is locked", async () => {
  let unlock = () => {};
  try {
    const result = await harness.run(async ({ show, approve, lockStorage, interrupted }) => {
      unlock = lockStorage();
      await show("ANSWER");
      await approve();
      await interrupted();
    });
    expect(timedOut).toBe(false);
    expect(result.terminal.kind).toBe("failed");
    expect(String(result.terminal.error)).toContain("The approval broke");
    expect(result.replayMetadata).toEqual({ hadPotentialSideEffects: true, replaySafe: false });
  } finally {
    unlock();
  }
});
