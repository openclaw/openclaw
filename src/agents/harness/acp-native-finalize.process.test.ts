import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { upsertSessionEntry } from "../../plugin-sdk/session-store-runtime.js";
import {
  appendSessionTranscriptMessageByIdentityStrict,
  readVisibleSessionTranscriptMessageEntries,
} from "../../plugin-sdk/session-transcript-runtime.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { writePlugin } from "../../plugins/loader.test-fixtures.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { prepareSystemAgentRunAdmission } from "../admitted-run-context.js";
import { runEmbeddedAgent } from "../embedded-agent-runner/run.js";
import { useNativeProcessFixture } from "./acp-native-process.test-support.js";
import { disposeRegisteredAgentHarnesses } from "./registry.js";

const fixture = useNativeProcessFixture();

afterEach(() => {
  resetGlobalHookRunner();
  Reflect.deleteProperty(globalThis, "acpFinalizeProbe");
});

type FinalizeRun = {
  run: (
    params?: Partial<Parameters<typeof runEmbeddedAgent>[0]>,
  ) => ReturnType<typeof runEmbeddedAgent>;
  restartAgentSessions: () => Promise<void>;
  peerPrompts: () => Promise<string[][]>;
  assistantRows: () => Promise<unknown[]>;
  appendHistory: (message: object) => Promise<void>;
  revise: ReturnType<typeof vi.fn>;
  agentEnd: ReturnType<typeof vi.fn>;
};

async function withFinalizeRun(
  reply: string,
  body: (run: FinalizeRun) => Promise<void>,
  agentArgs: string[] = [],
  sessionKey = "agent:main:main",
) {
  const work = withOpenClawTestState(
    { label: "acp-native-finalize", env: { OPENCLAW_SKIP_ACPX_RUNTIME_PROBE: "1" } },
    async (state: OpenClawTestState) => {
      const peerDirectory = state.path("peer");
      await fs.mkdir(peerDirectory, { recursive: true });
      const peerScript = fileURLToPath(
        new URL("../../../test/fixtures/acp/owner-agent.mjs", import.meta.url),
      );
      const probe = writePlugin({
        id: "finalize-probe",
        dir: state.path("finalize-probe"),
        registration: `api.on("before_agent_finalize", () => globalThis.acpFinalizeProbe.revise());
api.on("agent_end", () => globalThis.acpFinalizeProbe.agentEnd());`,
      });
      const config: OpenClawConfig = {
        plugins: {
          allow: ["acpx", "finalize-probe"],
          load: { paths: [probe.file] },
          entries: {
            "finalize-probe": { enabled: true, hooks: { allowConversationAccess: true } },
            acpx: {
              enabled: true,
              config: {
                cwd: state.workspaceDir,
                stateDir: state.path("acpx-runtime"),
                agents: {
                  opencode: {
                    command: process.execPath,
                    args: [
                      peerScript,
                      peerDirectory,
                      "--model-controls",
                      `--reply-base64=${Buffer.from(reply).toString("base64url")}`,
                      ...agentArgs,
                    ],
                  },
                },
              },
            },
          },
        },
        agents: {
          entries: { main: {} },
          defaults: {
            workspace: state.workspaceDir,
            model: { primary: "acp-opencode/selected" },
            models: { "acp-opencode/selected": { agentRuntime: { id: "acp-opencode" } } },
          },
        },
        models: {
          providers: {
            "acp-opencode": {
              baseUrl: "",
              models: [
                {
                  id: "selected",
                  name: "Selected",
                  reasoning: false,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 100_000,
                  maxTokens: 8_192,
                },
              ],
            },
          },
        },
        session: { store: path.join(state.sessionsDir(), "sessions.json") },
      };
      const target = {
        agentId: "main",
        sessionKey,
        sessionId: "acp-native-finalize",
        storePath: path.join(state.sessionsDir(), "sessions.json"),
      };
      setRuntimeConfigSnapshot(config);
      await upsertSessionEntry({
        ...target,
        entry: { sessionId: target.sessionId, updatedAt: Date.now() },
      });
      const revise = vi
        .fn()
        .mockResolvedValueOnce({ action: "revise", reason: "Add the tradeoff." })
        .mockResolvedValue(undefined);
      const agentEnd = vi.fn();
      Reflect.set(globalThis, "acpFinalizeProbe", { revise, agentEnd });
      initializeGlobalHookRunner(createEmptyPluginRegistry());
      try {
        await body({
          revise,
          agentEnd,
          run: async (params) => {
            const runId = params?.runId ?? randomUUID();
            const prompt = params?.prompt ?? "Summarize the work.";
            const admission = prepareSystemAgentRunAdmission(config, runId, "main", "acp-finalize");
            try {
              return await runEmbeddedAgent({
                preparedRunAdmission: admission,
                userTurnTranscriptRecorder: createUserTurnTranscriptRecorder({
                  message: { role: "user", content: prompt, timestamp: Date.now() },
                  target: {
                    ...target,
                    sessionEntry: { sessionId: target.sessionId, updatedAt: Date.now() },
                  },
                  updateMode: "none",
                }),
                agentId: target.agentId,
                sessionId: target.sessionId,
                sessionKey: target.sessionKey,
                sessionTarget: target,
                agentDir: state.agentDir(),
                workspaceDir: state.workspaceDir,
                config,
                provider: "acp-opencode",
                model: "selected",
                timeoutMs: 30_000,
                runId,
                ...params,
                prompt,
              });
            } finally {
              admission.close();
            }
          },
          restartAgentSessions: async () => {
            await disposeRegisteredAgentHarnesses();
            await fs.rm(state.path("acpx-runtime", "sessions"), { recursive: true, force: true });
          },
          peerPrompts: async () => {
            const names = (await fs.readdir(peerDirectory)).filter((name) =>
              name.endsWith(".json"),
            );
            const histories = await Promise.all(
              names.map(async (name) => {
                const peer: { history: string[] } = JSON.parse(
                  await fs.readFile(path.join(peerDirectory, name), "utf8"),
                );
                return peer.history;
              }),
            );
            return histories.filter((history) => history.length > 0);
          },
          assistantRows: async () =>
            (await readVisibleSessionTranscriptMessageEntries(target))
              .filter((row) => row.role === "assistant")
              .map((row) => row.message),
          appendHistory: async (message) => {
            await appendSessionTranscriptMessageByIdentityStrict({ ...target, message });
          },
        });
      } finally {
        await disposeRegisteredAgentHarnesses();
      }
    },
  );
  await fixture.track(work);
}

const previousReply = (text: string, timestamp: number) => ({
  role: "assistant",
  api: "openai-completions",
  provider: "openai",
  model: "previous",
  stopReason: "stop",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  timestamp,
  content: [{ type: "text", text }],
});

it("keeps the context handoff record on the reply accepted after a revision", async () => {
  await withFinalizeRun("REVISED_ANSWER", async (finalize) => {
    await finalize.appendHistory({ role: "user", content: "ORIGINAL_GOAL", timestamp: 1 });
    await finalize.appendHistory(previousReply(`OLD_REPLY ${"x".repeat(100_000)}`, 2));
    await finalize.appendHistory({ role: "user", content: "LATEST_REQUEST", timestamp: 3 });
    await finalize.appendHistory(previousReply("LATEST_REPLY", 4));

    await finalize.run();

    const [prompts] = await finalize.peerPrompts();
    assert(prompts);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("[OpenClaw context handoff]");
    expect.soft((await finalize.assistantRows()).at(-1)).toMatchObject({
      content: [{ type: "text", text: "REVISED_ANSWER" }],
      __openclaw: { contextHandoff: { previousModel: "openai/previous" } },
    });

    await finalize.restartAgentSessions();
    await finalize.run({ prompt: "Continue the work." });

    const restarted = (await finalize.peerPrompts()).find((history) =>
      history[0]?.includes("Continue the work."),
    );
    assert(restarted);
    expect.soft(restarted[0]).toContain("[OpenClaw context handoff]");
  });
}, 60_000);

it.each([
  {
    name: "a quiet parent settle wake keeps its silent end without a revision pass",
    reply: "Work finished.\nNO_REPLY",
    params: {
      prompt: "Subagent results are in.",
      inputProvenance: { kind: "inter_session" as const, sourceTool: "subagent_settle" },
    },
    prompts: 1,
    visible: false,
  },
  {
    name: "a quiet parent settle wake with a carriage return line break stays quiet",
    reply: "Work finished.\rNO_REPLY",
    params: {
      prompt: "Subagent results are in.",
      inputProvenance: { kind: "inter_session" as const, sourceTool: "subagent_settle" },
    },
    prompts: 1,
    visible: false,
  },
  {
    name: "a user turn with the same reply still runs the revision pass",
    reply: "Work finished.\nNO_REPLY",
    params: {},
    prompts: 2,
    visible: true,
  },
  {
    name: "a nested subagent key is not a top-level quiet settle wake",
    reply: "Work finished.\nNO_REPLY",
    params: {
      prompt: "Subagent results are in.",
      inputProvenance: { kind: "inter_session" as const, sourceTool: "subagent_settle" },
    },
    sessionKey: "agent:main:thread:subagent:worker",
    prompts: 2,
    visible: true,
  },
])(
  "$name",
  async (testCase) => {
    const body = async (finalize: FinalizeRun) => {
      const result = await finalize.run(testCase.params);

      const [prompts] = await finalize.peerPrompts();
      assert(prompts);
      expect.soft(finalize.revise).toHaveBeenCalled();
      expect.soft(prompts).toHaveLength(testCase.prompts);
      expect.soft(finalize.agentEnd).toHaveBeenCalledTimes(1);
      expect.soft(await finalize.assistantRows()).toHaveLength(1);
      const texts = (result.payloads ?? []).map((payload) => payload.text).filter(Boolean);
      expect
        .soft(texts)
        .toEqual(testCase.visible ? [expect.stringContaining("Work finished.")] : []);
    };
    await withFinalizeRun(testCase.reply, body, [], testCase.sessionKey);
  },
  60_000,
);

it.each([
  { name: "while the finalize verdict is pending", agentArgs: [], reviews: 1 },
  { name: "before the reply reached review", agentArgs: ["--hold-prompt-reply"], reviews: 0 },
])(
  "ends with only the timeout notice when the run times out $name",
  async ({ agentArgs, reviews }) => {
    await withFinalizeRun(
      "Unreviewed draft.",
      async (finalize) => {
        finalize.revise.mockReset().mockImplementation(
          () =>
            new Promise((resolve) => {
              setTimeout(resolve, 14_000);
            }),
        );

        const result = await finalize.run({ timeoutMs: 12_000 });

        expect.soft(finalize.revise).toHaveBeenCalledTimes(reviews);
        expect
          .soft(result.payloads?.map((payload) => payload.text))
          .toEqual([expect.stringContaining("timed out")]);
        expect.soft(JSON.stringify(result)).not.toContain("Unreviewed draft.");
        expect
          .soft(JSON.stringify(await finalize.assistantRows()))
          .not.toContain("Unreviewed draft.");
      },
      agentArgs,
    );
  },
  60_000,
);

it("releases the context handoff record when the revision pass fails", async () => {
  let dropPrompts = false;
  const gate = http.createServer((request, response) => {
    if (dropPrompts) {
      request.socket.destroy();
    } else {
      response.end();
    }
  });
  await new Promise<void>((resolve) => {
    gate.listen(0, "127.0.0.1", resolve);
  });
  const gateUrl = `http://127.0.0.1:${(gate.address() as AddressInfo).port}/`;
  try {
    await withFinalizeRun(
      "REVISED_ANSWER",
      async (finalize) => {
        await finalize.appendHistory({ role: "user", content: "ORIGINAL_GOAL", timestamp: 1 });
        await finalize.appendHistory(previousReply(`OLD_REPLY ${"x".repeat(100_000)}`, 2));
        await finalize.appendHistory({ role: "user", content: "LATEST_REQUEST", timestamp: 3 });
        await finalize.appendHistory(previousReply("LATEST_REPLY", 4));
        finalize.revise.mockReset();
        finalize.revise.mockImplementationOnce(async () => {
          dropPrompts = true;
          return { action: "revise", reason: "Add the tradeoff." };
        });
        const runId = randomUUID();

        await finalize.run({ runId }).catch(() => undefined);
        expect((await finalize.assistantRows()).at(-1)).toMatchObject({
          content: [{ type: "text", text: "LATEST_REPLY" }],
        });

        dropPrompts = false;
        await finalize.run({ runId, prompt: "Continue the work." });

        const [prompts] = await finalize.peerPrompts();
        assert(prompts);
        const accepted = (await finalize.assistantRows()).at(-1);
        expect(accepted).toMatchObject({ content: [{ type: "text", text: "REVISED_ANSWER" }] });
        expect
          .soft({
            prompts: prompts.length,
            viewSentByLaterRun: prompts.at(-1)?.includes("[OpenClaw context handoff]"),
          })
          .toEqual({ prompts: 3, viewSentByLaterRun: false });
        expect.soft(accepted).not.toHaveProperty("__openclaw.contextHandoff");
      },
      [`--prompt-gate-url=${gateUrl}`],
    );
  } finally {
    await new Promise<void>((resolve) => {
      gate.close(() => resolve());
    });
  }
}, 60_000);

it.each([
  {
    tool: "--report-edit",
    text: "This request timed out. Check what already happened before trying again.",
  },
  {
    tool: "--report-read",
    text:
      "Request timed out before a response was generated: the run reached its 10s limit. Please try again, " +
      "or raise the limit with `--timeout <seconds>` for `openclaw agent`, or `agents.defaults.timeoutSeconds` in your config.",
  },
])(
  "matches the run limit notice to the reported tool ($tool)",
  async ({ tool, text }) => {
    await withFinalizeRun(
      "Saved the note.",
      async (finalize) => {
        const verdict = createDeferredCore<undefined>();
        finalize.revise.mockReset().mockImplementation(() => verdict.promise);
        try {
          const result = await finalize.run({ timeoutMs: 10_000 });

          expect(finalize.revise).toHaveBeenCalledOnce();
          expect(result.meta.replayInvalid).toBe(true);
          expect(result.payloads).toEqual([{ text, isError: true }]);
        } finally {
          verdict.resolve(undefined);
        }
      },
      [tool],
    );
  },
  60_000,
);

it.each([
  { stopReasons: "max_turn_requests", prompts: 1 },
  { stopReasons: "refusal", prompts: 1 },
  { stopReasons: "end_turn,max_turn_requests", prompts: 2 },
  { stopReasons: "max_tokens,max_turn_requests", prompts: 2 },
])(
  "revises only after a reviewable stop ($stopReasons)",
  async ({ stopReasons, prompts }) => {
    await withFinalizeRun(
      "PARTIAL_ANSWER",
      async (finalize) => {
        finalize.revise
          .mockReset()
          .mockResolvedValue({ action: "revise", reason: "Add the tradeoff." });

        const result = await finalize.run();

        expect(result.payloads?.map((payload) => payload.text)).toEqual(["PARTIAL_ANSWER"]);
        expect((await finalize.peerPrompts()).flat()).toHaveLength(prompts);
        expect(finalize.revise).toHaveBeenCalledTimes(prompts - 1);
      },
      [`--stop-reasons=${stopReasons}`],
    );
  },
  60_000,
);
