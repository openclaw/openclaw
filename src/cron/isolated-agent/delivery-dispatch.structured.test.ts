import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareAgentRunTerminalReply } from "../../agents/agent-run-terminal-reply.js";
import { buildPreparedCliRunContext } from "../../agents/cli-runner.test-helpers.js";
import { buildCliRunResult } from "../../agents/cli-runner/cli-run-settlement.js";
import { prepareCliRunTerminalReply } from "../../agents/cli-runner/terminal-reply.js";
import { createSubagentRunRecord } from "../../agents/subagent-test-fixtures.test-helpers.js";
import { saveSubagentRegistryToSqlite } from "../../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import { clearSubagentRunsReadCacheForTest } from "../../agents/subagents/registry/subagent-registry-state.js";
import { getReplyPayloadMetadata, type ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { ChannelOutboundAdapter } from "../../channels/plugins/types.public.js";
import { writeSessionEntry } from "../../config/sessions/session-accessor.sqlite-entry-store.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.sqlite-entry.js";
import { runOutboundDelivery } from "../../infra/outbound/deliver-queue.js";
import { PlatformMessageNotDispatchedError } from "../../infra/outbound/deliver-types.js";
import {
  installQueueTestPlugin,
  useOutboundRuntime,
} from "../../infra/outbound/deliver.custody.test-support.js";
import {
  drainMatrixReconnect,
  matrixOutboundForQueueTest,
} from "../../infra/outbound/deliver.queue-integration.test-support.js";
import { resolveLocalMediaPath } from "../../media/local-media-path.js";
import * as webMedia from "../../media/web-media.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-helpers.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { sendCronAnnouncePayloadStrict } from "../delivery.js";
import { receiptFenceForTest } from "../store/run-receipt-store.test-support.js";
import { dispatchCronDelivery } from "./delivery-dispatch.js";
import { makeBaseParams } from "./delivery-dispatch.test-fixtures.js";
import { resolveCronPayloadOutcome } from "./helpers.js";
import { readDescendantSubagentFallbackReply } from "./subagent-followup.js";

const synthesize = vi.hoisted(() =>
  vi.fn(
    async ({
      payload,
    }: {
      payload: ReplyPayload;
      signal?: AbortSignal;
      spokenTexts?: ReadonlySet<string>;
    }) => payload,
  ),
);
// mock-isolation: Speech that never finishes must be controlled without a provider or network.
vi.mock("../../tts/tts.runtime.js", () => ({ maybeApplyTtsToPayload: synthesize }));

useOutboundRuntime();

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

function fixture() {
  installQueueTestPlugin();
  const send = vi.fn(async (_to: string, text: string, _options?: Record<string, unknown>) => ({
    messageId: text,
  }));
  const common = {
    cfg: {},
    deps: { matrix: send },
    agentId: "main",
    jobId: "structured-report",
    target: { channel: "matrix", to: "!room:example" },
    abortSignal: new AbortController().signal,
  };
  return { send, common };
}

function notificationParams(deps: Parameters<typeof dispatchCronDelivery>[0]["deps"]) {
  const params = makeBaseParams({});
  params.cfgWithAgentDefaults = { gateway: { controlUi: { enabled: false } } };
  params.deps = deps;
  params.job = {
    ...params.job,
    id: "structured-report",
    name: "Structured report",
    payload: { kind: "agentTurn", message: "Report progress", includeReasoning: true },
    delivery: { mode: "announce", channel: "matrix", to: "!room:example" },
  };
  params.resolvedDelivery = { ok: true, mode: "explicit", channel: "matrix", to: "!room:example" };
  params.synthesizedText = undefined;
  params.summary = params.outputText = "Prepared final";
  return params;
}

it("keeps admitted isolated reasoning in the physical notification", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { common, send } = fixture();
    const params = notificationParams(common.deps);
    params.deliveryPayloads = [
      { text: "Admitted reasoning", isReasoning: true },
      { text: "Prepared final" },
    ];
    const result = await dispatchCronDelivery(params);
    expect(result.deliveryState.status).toBe("delivered");
    expect(send.mock.calls.map(([, text]) => text)).toEqual([
      "Admitted reasoning",
      "Prepared final",
    ]);
  });
});

it("does not deliver or count a directive-only report", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { common, send } = fixture();
    const params = notificationParams(common.deps);
    params.deliveryPayloads = [{ text: "[[reply_to:42]]" }];
    params.summary = params.outputText = "[[reply_to:42]]";
    const result = await dispatchCronDelivery(params);
    expect(result.delivered).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});

it("keeps raw notifications on their reasoning and directive normalization path", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { common, send } = fixture();
    const result = await sendCronAnnouncePayloadStrict({
      ...common,
      payload: [
        { text: "Raw reasoning", isReasoning: true },
        { text: "[[reply_to:42]] Raw report" },
      ],
    });
    expect(result.status).toBe("sent");
    expect(send.mock.calls.map(([, text]) => text)).toEqual(["Raw report"]);
  });
});

it.each(["cli", "descendant"] as const)(
  "normalizes reply and media controls from the %s producer before physical delivery",
  async (producer) => {
    await withOpenClawTestState(
      { scenario: "minimal", env: { OPENCLAW_TEST_READ_SUBAGENT_RUNS_FROM_SQLITE: "1" } },
      async () => {
        const { common, send } = fixture();
        const params = notificationParams(common.deps);
        const mediaUrl = "https://example.test/report.png";
        const text = `[[reply_to:42]] Report\nMEDIA:${mediaUrl}`;
        if (producer === "cli") {
          const context = buildPreparedCliRunContext();
          const output = { text };
          const result = buildCliRunResult({
            context,
            output,
            preparedReply: prepareCliRunTerminalReply(context, output),
            usedHistoryPrompt: false,
            userTurnHandled: true,
            sessionBindingDisabled: true,
            preparedContextAgentMeta: {},
          });
          params.deliveryPayloads = result.payloads ?? [];
        } else {
          const child = createSubagentRunRecord({
            runId: "cron-control-child",
            requesterSessionKey: params.runSessionKey,
            requesterDisplayKey: params.runSessionKey,
            childSessionKey: "agent:main:subagent:cron-control-child",
            createdAt: 10,
            execution: { status: "terminal", endedAt: 20, outcome: { status: "ok" } },
            completion: {
              required: false,
              resultText: text,
              terminalReply: prepareAgentRunTerminalReply({ rawText: text }).terminalReply,
            },
            delivery: { status: "not_required" },
          });
          saveSubagentRegistryToSqlite(new Map([[child.runId, child]]));
          clearSubagentRunsReadCacheForTest();
          try {
            const reply = await readDescendantSubagentFallbackReply({
              sessionKey: params.runSessionKey,
              runStartedAt: 10,
            });
            expect(reply).toBeDefined();
            params.deliveryPayloads = [{ text: reply }];
          } finally {
            clearSubagentRunsReadCacheForTest();
          }
        }
        params.summary = params.outputText = undefined;
        const result = await dispatchCronDelivery(params);
        expect(result.deliveryState.status).toBe("delivered");
        expect(
          send.mock.calls.map(([, sentText, options]) => ({
            text: sentText,
            mediaUrl: options?.mediaUrl,
          })),
        ).toEqual([{ text: "Report", mediaUrl }]);
      },
    );
  },
);

it.each(["original", "reset"])(
  "delivers admitted reasoning to the %s conversation by its key",
  async (revision) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const { common, send } = fixture();
      const database = openOpenClawAgentDatabase({ agentId: "main" });
      const sessionKey = "agent:main:structured-report";
      const entry = { sessionId: "structured-report", lifecycleRevision: "original", updatedAt: 1 };
      writeSessionEntry(database, sessionKey, entry);
      const sessionGeneration = chatRef({ agentId: "main", storePath: database.path, sessionKey });
      replaceSessionEntrySync(
        { agentId: "main", storePath: database.path, sessionKey },
        { ...entry, lifecycleRevision: revision, updatedAt: 2 },
      );
      const operation = sendCronAnnouncePayloadStrict({
        ...common,
        payload: { text: "Admitted reasoning", isReasoning: true },
        admittedReasoning: true,
        sessionGeneration,
      });
      await expect(operation).resolves.toMatchObject({ status: "sent" });
      expect(send.mock.calls.map(([, text]) => text)).toEqual(["Admitted reasoning"]);
    });
  },
);

describe("files and speech after the final answer", () => {
  const answer = "Three orders are due today.";
  const file = "MEDIA:$WORKSPACE/orders.png";
  const other = "MEDIA:$WORKSPACE/late.png";
  const missing = "MEDIA:$WORKSPACE/private/missing.png";
  const speech = "[[tts:text]]Four orders are late.[[/tts:text]]";
  const leftOut =
    "Some earlier files or speech were not confirmed as sent. Check the chat for them before rerunning the automation.";
  const notSent = (retryable: boolean) => () =>
    new PlatformMessageNotDispatchedError("refused", { cause: undefined, retryable });
  type DispatchParams = Parameters<typeof dispatchCronDelivery>[0];

  async function announce(announcement: {
    replies?: string[];
    finalText?: string;
    fail?: (message: string) => Error | undefined;
    afterSend?: (message: string) => void;
    prepare?: (params: DispatchParams) => void;
    repeatRun?: boolean;
    recoverBeforeRepeat?: boolean;
    beforeRepeat?: (params: DispatchParams) => Promise<void>;
    outbound?: Partial<ChannelOutboundAdapter>;
  }) {
    const {
      replies = [],
      finalText = answer,
      fail,
      afterSend,
      prepare,
      repeatRun,
      recoverBeforeRepeat,
      beforeRepeat,
    } = announcement;
    return await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      installQueueTestPlugin({
        outbound: { ...matrixOutboundForQueueTest, ...announcement.outbound },
      });
      await fs.mkdir(state.workspaceDir, { recursive: true });
      for (const name of ["orders.png", "late.png"]) {
        await fs.writeFile(path.join(state.workspaceDir, name), PNG);
      }
      await fs.mkdir(path.join(state.workspaceDir, "sub"));
      await fs.writeFile(path.join(state.workspaceDir, "sub", "orders.png"), PNG);
      const home = path.relative(os.homedir(), state.workspaceDir);
      const local = (text: string) =>
        text.replaceAll("$WORKSPACE", state.workspaceDir).replaceAll("$HOME", `~/${home}`);
      const sent: string[] = [];
      const matrix = vi.fn(async (_to: string, text: string, opts?: Record<string, unknown>) => {
        const message = [text, opts?.mediaUrl ? "[file]" : ""].filter(Boolean).join(" ");
        const error = fail?.(message);
        if (error) {
          throw error;
        }
        sent.push(message);
        afterSend?.(message);
        return { messageId: `message-${sent.length}` };
      });
      const params = notificationParams({ matrix });
      params.cfgWithAgentDefaults.agents = { defaults: { workspace: state.workspaceDir } };
      const { deliveryPayloads, earlierFilesAndSpeech } = resolveCronPayloadOutcome({
        payloads: [...replies, finalText].map((text) => ({ text: local(text) })),
        finalAssistantVisibleText: local(finalText),
        preferFinalAssistantVisibleText: true,
      });
      Object.assign(params, { deliveryPayloads, earlierFilesAndSpeech });
      params.summary = params.outputText = answer;
      prepare?.(params);
      const result = await dispatchCronDelivery(params);
      const live = [...sent];
      await beforeRepeat?.(params);
      const recover = () =>
        drainMatrixReconnect({
          stateDir: state.stateDir,
          deliver: (delivery) => runOutboundDelivery({ ...delivery, deps: { matrix } }),
        });
      if (recoverBeforeRepeat) {
        await recover();
      }
      const repeated = repeatRun ? await dispatchCronDelivery(params) : undefined;
      await recover();
      return {
        live,
        sent,
        status: result.deliveryState.status,
        warnings: result.diagnostics?.entries.map(({ message }) => message) ?? [],
        ...(repeated
          ? {
              repeated: repeated.deliveryState.status,
              repeatedWarnings: repeated.diagnostics?.entries.map(({ message }) => message) ?? [],
            }
          : {}),
      };
    });
  }

  const failures = [
    ["before dispatch, once", notSent(true), 1],
    ["before dispatch, every time", notSent(true), Infinity],
    ["for good", notSent(false), Infinity],
    ["without saying whether it was sent", () => new Error("socket closed"), Infinity],
  ] as const;
  const failing = (message: string, error: () => Error, times: number) => {
    let left = times;
    return (current: string) => (current === message && left-- > 0 ? error() : undefined);
  };

  it.each(failures)(
    "handles an answer that fails %s as if there were no file",
    async (_kind, error, times) => {
      const alone = await announce({ fail: failing(answer, error, times) });
      const actual = await announce({ replies: [file], fail: failing(answer, error, times) });
      const delivered = alone.status === "delivered";
      expect(actual).toEqual({
        ...alone,
        live: [...alone.live, ...(delivered ? ["[file]"] : [])],
        sent: [...alone.sent, ...(delivered ? ["[file]"] : [])],
        warnings: [...alone.warnings, ...(delivered ? [] : [leftOut])],
      });
    },
  );

  it.each(failures)(
    "keeps the answer delivered when the file fails %s",
    async (_kind, error, times) => {
      const actual = await announce({ replies: [file], fail: failing("[file]", error, times) });
      expect(actual).toMatchObject({
        status: "delivered",
        live: times === 1 ? [answer, "[file]"] : [answer],
        warnings: times === 1 ? [] : [leftOut],
      });
      expect(actual.sent.filter((text) => text === answer)).toEqual([answer]);
    },
  );

  it("runs outbound changes on the answer once when a file is missing", async () => {
    const change = vi.fn(({ content }: { content: string }) => ({
      content: `${content} (checked)`,
    }));
    const handler = change as (...args: unknown[]) => unknown;
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "message_sending", handler }]),
    );
    try {
      await expect(announce({ replies: [missing] })).resolves.toEqual({
        live: [`${answer} (checked)`],
        sent: [`${answer} (checked)`],
        status: "delivered",
        warnings: [leftOut],
      });
    } finally {
      resetGlobalHookRunner();
    }
    expect(change.mock.calls.filter(([event]) => event.content === answer)).toHaveLength(1);
  });

  it.each([
    ["a missing file after a good one", [file, missing], ["[file]"]],
    ["a missing file before a good one", [missing, file], ["[file]"]],
    ["both in one reply", [`Report ready.\n${file}\n${missing}`], ["Report ready. [file]"]],
    [
      "both in one reply, missing first",
      [`Report ready.\n${missing}\n${file}`],
      ["Report ready. [file]"],
    ],
    [
      "a missing file between good ones",
      [`Report ready.\n${file}\n${missing}\n${other}`],
      ["Report ready. [file]", "[file]"],
    ],
  ])("keeps the good files with %s", async (_name, replies, expected) => {
    await expect(announce({ replies })).resolves.toEqual({
      live: [answer, ...expected],
      sent: [answer, ...expected],
      status: "delivered",
      warnings: [leftOut],
    });
  });

  it("sends every file of one reply in order with the caption once", async () => {
    await expect(
      announce({ replies: [`Report ready.\n${file}\n${other}`] }),
    ).resolves.toMatchObject({
      live: [answer, "Report ready. [file]", "[file]"],
      warnings: [],
    });
  });

  it.each(failures)("lets nothing overtake a file that fails %s", async (_kind, error, times) => {
    const [first, second] = ["First. [file]", "Second. [file]"];
    const result = await announce({
      replies: [`First.\n${file}`, `Second.\n${other}`],
      fail: failing(first, error, times),
    });
    const refused = _kind === "for good";
    expect(result).toMatchObject({
      status: "delivered",
      live: [answer, ...(times === 1 ? [first] : []), ...(times === 1 || refused ? [second] : [])],
      warnings: times === 1 ? [] : [leftOut],
    });
    expect(result.sent.filter((text) => text === answer)).toEqual([answer]);
    expect(result.sent.includes(second)).toBe(times === 1 || refused);
  });

  it("records the warning before an answer waiting in the queue is sent by recovery", async () => {
    let attempts = 0;
    const result = await announce({
      replies: [missing],
      fail: () => ((attempts += 1) <= 4 ? notSent(true)() : undefined),
    });
    expect(result).toMatchObject({ live: [], sent: [answer], status: "not-delivered" });
    expect(result.warnings).toContain(leftOut);
  });

  const speakWith = (spokenText: string) => ({
    prepare: (params: DispatchParams) => {
      params.ttsAuto = "tagged";
      const { workspace } = params.cfgWithAgentDefaults.agents!.defaults!;
      const mediaUrl = path.join(workspace!, "late.png");
      synthesize.mockImplementation(async ({ payload, spokenTexts }) => {
        if (!getReplyPayloadMetadata(payload)?.earlierSpeech) {
          return payload;
        }
        const repeated = spokenTexts?.has("Four orders are late.");
        return { ...payload, spokenText, ...(repeated ? {} : { mediaUrl }) };
      });
    },
    restore: () => synthesize.mockImplementation(async ({ payload }) => payload),
  });

  const withReceipt = (params: DispatchParams) => {
    params.job.state = {};
    params.deliveryAttemptFence = receiptFenceForTest({
      receiptId: `receipt-${params.runStartedAt}`,
      storeKey: "store",
      jobId: params.job.id,
      agentId: "main",
      startedAtMs: params.runStartedAt,
      configRevision: "revision",
    } as Parameters<typeof receiptFenceForTest>[0]);
  };

  it("keeps an answer's receipt when follow-ups fill their own limit", async () => {
    const result = await announce({
      replies: [file],
      prepare: withReceipt,
      repeatRun: true,
      beforeRepeat: async (params) => {
        const { db } = openOpenClawStateDatabase();
        const columns = db
          .prepare("SELECT name FROM pragma_table_info('delivery_queue_entries')")
          .all()
          .map((row) => String((row as { name: unknown }).name));
        const values = columns.map((name) =>
          name === "id" ? "id || ':' || n" : name === "enqueued_at" ? "enqueued_at + n" : name,
        );
        db.exec(`WITH RECURSIVE copies(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM copies WHERE n < 2000)
          INSERT INTO delivery_queue_entries (${columns.join(", ")})
          SELECT ${values.join(", ")} FROM delivery_queue_entries, copies
          WHERE status = 'completed' AND id LIKE '%after-answer%'`);
        const next = { ...params, runStartedAt: params.runStartedAt + 60_000 };
        withReceipt(next);
        await dispatchCronDelivery(next);
        const count = (where: string) =>
          db.prepare(`SELECT count(*) AS n FROM delivery_queue_entries WHERE ${where}`).get();
        expect(count("id LIKE '%after-answer%'")).toMatchObject({ n: 2_000 });
        expect(count("id NOT LIKE '%after-answer%'")).toMatchObject({ n: 2 });
      },
    });
    expect(result.live).toEqual([answer, "[file]"]);
    expect(result.sent.filter((text) => text === answer)).toHaveLength(2);
    expect(result.repeated).toBe("delivered");
  });

  it.each([
    ["file", (caption: string) => `${caption}\n${file}`],
    ["speech", (caption: string) => `${caption}\n${speech}`],
  ])("sends a repeated %s when the first copy was stopped by a hook", async (_kind, reply) => {
    const handler = (event: unknown) =>
      (event as { content: string }).content.includes("First.") ? { cancel: true } : undefined;
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "message_sending", handler }]),
    );
    const replies = ["First.", "Second.", "Third."].map(reply);
    try {
      await expect(
        announce({
          replies,
          prepare: speakWith("Four orders are late.").prepare,
        }),
      ).resolves.toMatchObject({
        live: [answer, "Second. [file]"],
        status: "delivered",
        warnings: [leftOut],
      });
    } finally {
      synthesize.mockImplementation(async ({ payload }) => payload);
      resetGlobalHookRunner();
    }
  });

  it.each([
    [file, undefined],
    [missing, leftOut],
  ])("leaves the interruption warning for %s as %s", async (reply, expected) => {
    let fence: DispatchParams["deliveryAttemptFence"] = null;
    await announce({
      replies: [reply],
      prepare: (params) => {
        const current: NonNullable<typeof fence> = {
          beforeAttempt: async (warning) => {
            current.omissionWarning ??= warning;
          },
          assertCurrent: () => {},
        };
        fence = params.deliveryAttemptFence = current;
      },
    });
    expect(fence).toMatchObject({ omissionWarning: expected });
  });

  const spellings = [
    "MEDIA:./orders.png",
    "MEDIA:orders.png",
    "MEDIA:././orders.png",
    "MEDIA:$WORKSPACE/orders.png",
    "MEDIA:$WORKSPACE//orders.png",
    "MEDIA:file://$WORKSPACE/orders.png",
    "MEDIA:$HOME/orders.png",
  ];
  it.each(spellings)("sends a file once when it is also attached as %s", async (spelling) => {
    for (const replies of [
      ["MEDIA:$WORKSPACE/orders.png", `Again.\n${spelling}`],
      [`${spelling}\nMEDIA:./orders.png`],
    ]) {
      await expect(announce({ replies })).resolves.toMatchObject({
        live: [answer, "[file]"],
        warnings: [],
      });
    }
  });

  it.each(spellings)("sends no extra for a file in the answer attached as %s", async (spelling) => {
    const finalText = `${answer}\nMEDIA:./orders.png`;
    const { live, warnings } = await announce({ replies: [`Again.\n${spelling}`], finalText });
    expect(live).toEqual([`${answer} [file]`]);
    expect(warnings).toEqual([]);
  });

  it("resolves a file reference to the path the outbound loader reads", () => {
    const resolve = (url: string) => resolveLocalMediaPath(url, "/work/space");
    expect(resolve("sub/../orders.png")).toBe("/work/space/orders.png");
    expect(resolve("file:///work/space/orders.png")).toBe("/work/space/orders.png");
    expect(resolve("https://example.test/a//b/../c.png?v=1")).toBeUndefined();
    expect(resolveLocalMediaPath("./orders.png")).toBeUndefined();
  });

  it("sends two files that share a name", async () => {
    const replies = ["MEDIA:./orders.png", "MEDIA:./sub/orders.png"];
    await expect(announce({ replies })).resolves.toMatchObject({
      live: [answer, "[file]", "[file]"],
      warnings: [],
    });
  });

  it("sends each message once when the same run is delivered twice", async () => {
    const result = await announce({
      replies: [`First.\n${file}`, missing, `Second.\n${other}`],
      repeatRun: true,
      prepare: withReceipt,
    });
    const messages = [answer, "First. [file]", "Second. [file]"];
    expect(result).toEqual({
      live: messages,
      sent: messages,
      status: "delivered",
      repeated: "delivered",
      repeatedWarnings: [leftOut],
      warnings: [leftOut],
    });
  });

  const withTimeLeft = (left: number | undefined) => (params: DispatchParams) => {
    params.ttsAuto = "tagged";
    params.deliveryAttemptFence = {
      beforeAttempt: async () => {},
      assertCurrent: () => {},
      ...(left === undefined ? {} : { remainingTimeoutMs: () => left }),
    };
  };

  it.each([
    [32_418.7, 27_418],
    [6_000.2, 1_000],
    [2_147_000_000.5, 600_000],
    [undefined, 600_000],
  ])("sends the file within a whole-number deadline when %s ms are left", async (left, budget) => {
    const deadline = vi.spyOn(AbortSignal, "timeout");
    const result = await announce({ replies: [file], prepare: withTimeLeft(left) });
    expect(result).toMatchObject({
      sent: [answer, "[file]"],
      status: "delivered",
      warnings: [],
    });
    expect(deadline.mock.calls).toEqual([[budget]]);
  });

  it.each([5_000.9, 5_000, 0, -12.5])(
    "does not start the second send when %s ms are left",
    async (left) => {
      const load = vi.spyOn(webMedia, "loadWebMedia");
      const result = await announce({ replies: [file], prepare: withTimeLeft(left) });
      expect(result).toMatchObject({ sent: [answer], status: "delivered", warnings: [leftOut] });
      expect(load).not.toHaveBeenCalled();
    },
  );

  it("sends a later file before speech that never finishes, and stops that speech", async () => {
    const outOfTime = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(outOfTime.signal);
    const events: string[] = [];
    synthesize.mockImplementation(async ({ payload, signal }) => {
      if (!getReplyPayloadMetadata(payload)?.earlierSpeech) {
        return payload;
      }
      events.push("speech");
      signal?.addEventListener("abort", () => events.push("cancelled"));
      outOfTime.abort();
      return await new Promise<never>(() => {});
    });
    try {
      const result = await announce({
        replies: [speech, `Report ready.\n${file}`],
        afterSend: (message) => events.push(message),
        prepare: withTimeLeft(60_000),
      });
      const sent = [answer, "Report ready. [file]"];
      expect(result).toMatchObject({ sent, status: "delivered", warnings: [leftOut] });
    } finally {
      synthesize.mockImplementation(async ({ payload }) => payload);
    }
    expect(events).toEqual([answer, "Report ready. [file]", "speech", "cancelled"]);
  });

  type Part = "text" | "media" | "voice" | "card" | "preview" | "unknown";
  const receipt = (kinds: Part[]) => ({
    platformMessageIds: kinds.map((_, index) => `part-${index}`),
    parts: kinds.map((kind, index) => ({ platformMessageId: `part-${index}`, kind, index })),
    sentAt: 1,
  });
  const reporting = (kinds: Part[], early?: Part[]): Partial<ChannelOutboundAdapter> => ({
    sendMedia: async (context) => {
      const sent = await matrixOutboundForQueueTest.sendMedia!(context);
      if (early) {
        await context.onDeliveryResult?.({ ...sent, receipt: receipt(early) });
      }
      return kinds.length ? { ...sent, receipt: receipt(kinds) } : sent;
    },
  });

  it.each<[string, Partial<ChannelOutboundAdapter>, boolean]>([
    ["cannot send files", { sendMedia: undefined }, false],
    ["sends a link or text instead", reporting(["text"]), false],
    ["sends the caption and the file apart", reporting(["text", "media"]), true],
    ["reports the caption before the file", reporting(["text", "media"], ["text"]), true],
    ["sends voice as a plain file", reporting(["media"]), true],
    ["does not say what it sent", reporting(["unknown"]), true],
    ["returns no receipt", reporting([]), true],
  ])(
    "counts a file and speech as sent only if they were, when a channel %s",
    async (_name, outbound, sent) => {
      const { prepare, restore } = speakWith("Four **orders** are late.");
      try {
        const result = await announce({
          outbound,
          replies: [
            `First.\n${file}`,
            `Second.\n${file}`,
            `Third.\n${speech}`,
            `Fourth.\n${speech}`,
          ],
          prepare,
        });
        const texts = result.live.map((message) => message.replace(" [file]", ""));
        expect(texts).toEqual(
          sent ? [answer, "First.", "Third."] : [answer, "First.", "Second.", "Third.", "Fourth."],
        );
        expect(result).toMatchObject({ status: "delivered", warnings: sent ? [] : [leftOut] });
      } finally {
        restore();
      }
    },
  );

  type Outcome = "media" | "retried live" | "text only" | "nothing listed" | "uncertain" | "failed";
  const first = "First.";
  const second = "Second.";
  const copies = (source: string, kind: string, outcome: Outcome, queued: boolean) => {
    const asked = kind === "file" ? file : speech;
    const label = source === "answer" ? answer : first;
    let waiting = queued;
    let refusals = outcome === "retried live" ? 1 : 0;
    const kinds: Partial<Record<Outcome, Part[]>> = { media: ["media"], "text only": ["text"] };
    return {
      stopWaiting: () => (waiting = false),
      replies: [...(source === "answer" ? [] : [`${first}\n${asked}`]), `${second}\n${asked}`],
      finalText: source === "answer" && kind === "file" ? `${answer}\n${file}` : answer,
      fail: (message: string) => {
        if (!message.startsWith(label) || !message.endsWith("[file]")) {
          return undefined;
        }
        if (waiting || refusals-- > 0) {
          return notSent(true)();
        }
        return outcome === "uncertain"
          ? new Error("socket closed")
          : outcome === "failed"
            ? notSent(false)()
            : undefined;
      },
      outbound: {
        sendMedia: async (context) => {
          const sent = await matrixOutboundForQueueTest.sendMedia!(context);
          const listed = context.text === label ? kinds[outcome] : (["media"] as Part[]);
          return listed ? { ...sent, receipt: receipt(listed) } : sent;
        },
      } satisfies Partial<ChannelOutboundAdapter>,
      speak: (params: DispatchParams) => {
        params.ttsAuto = "tagged";
        const { workspace } = params.cfgWithAgentDefaults.agents!.defaults!;
        const audio = { spokenText: "Four orders are late.", mediaUrl: `${workspace}/late.png` };
        synthesize.mockImplementation(async ({ payload, spokenTexts }) => {
          const wanted =
            getReplyPayloadMetadata(payload)?.earlierSpeech ||
            (source === "answer" && kind === "speech");
          return !wanted
            ? payload
            : spokenTexts?.has(audio.spokenText)
              ? { ...payload, spokenText: audio.spokenText }
              : { ...payload, ...audio };
        });
      },
    };
  };
  const withFile = (...texts: string[]) => texts.map((text) => `${text} [file]`);

  describe.each(["file", "speech"])("a second copy of the same %s", (kind) => {
    afterEach(() => synthesize.mockImplementation(async ({ payload }) => payload));
    const inAnswer = withFile(answer);
    const all = [answer, ...withFile(first, second)];

    it.each<[string, Outcome, string[], boolean]>([
      ["answer", "media", inAnswer, false],
      ["answer", "retried live", inAnswer, false],
      ["answer", "nothing listed", inAnswer, false],
      ["answer", "text only", [...inAnswer, ...withFile(second)], false],
      ["answer", "uncertain", [], true],
      ["answer", "failed", [], true],
      ["follow-up", "media", [answer, ...withFile(first)], false],
      ["follow-up", "retried live", [answer, ...withFile(first)], false],
      ["follow-up", "nothing listed", [answer, ...withFile(first)], false],
      ["follow-up", "text only", all, true],
      ["follow-up", "uncertain", [answer], true],
      ["follow-up", "failed", [answer, ...withFile(second)], true],
    ])("live %s, %s", async (source, outcome, sent, warned) => {
      const { speak, ...run } = copies(source, kind, outcome, false);
      const result = await announce({ ...run, prepare: speak });
      expect(result.live).toEqual(sent);
      expect(result.warnings.includes(leftOut)).toBe(warned);
    });

    it.each<[string, Outcome, string[], boolean]>([
      ["answer", "media", [...inAnswer, ...withFile(second)], false],
      ["answer", "nothing listed", [...inAnswer, ...withFile(second)], false],
      ["answer", "text only", [...inAnswer, ...withFile(second)], false],
      ["answer", "uncertain", [], true],
      ["answer", "failed", [], true],
      ["follow-up", "media", all, true],
      ["follow-up", "nothing listed", all, true],
      ["follow-up", "text only", all, true],
      ["follow-up", "uncertain", [answer], true],
      ["follow-up", "failed", [answer, ...withFile(second)], true],
    ])("recovered %s, %s", async (source, outcome, sent, warned) => {
      const { speak, stopWaiting, ...run } = copies(source, kind, outcome, true);
      const result = await announce({
        ...run,
        prepare: (params) => {
          withReceipt(params);
          speak(params);
        },
        beforeRepeat: async () => void stopWaiting(),
        recoverBeforeRepeat: true,
        repeatRun: true,
      });
      expect(result.warnings).toContain(leftOut);
      expect(result.sent).toEqual(sent);
      expect(result.repeatedWarnings?.includes(leftOut)).toBe(warned);
    });
  });

  it.each<[string, Part[], boolean]>([
    ["none", ["text"], false],
    ["one", ["media"], false],
    ["one, beside its text", ["text", "media"], false],
    ["one, beside a card", ["media", "card"], false],
    ["one, beside a preview", ["preview", "media"], false],
    ["both", ["media", "media"], true],
    ["both, beside their text", ["text", "media", "media"], true],
    ["both, without a type", ["unknown", "unknown"], true],
  ])(
    "sends earlier copies unless an answer's two files are confirmed: %s",
    async (_name, kinds, arrived) => {
      const result = await announce({
        outbound: {
          sendPayloadGroupsMedia: true,
          deliveryCapabilities: { durableFinal: { payload: true, media: true, text: true } },
          sendPayload: async (context) => {
            const sent = await matrixOutboundForQueueTest.sendMedia!({
              ...context,
              text: answer,
              mediaUrl: context.payload.mediaUrls![0]!,
            });
            return { ...sent, receipt: receipt(kinds) };
          },
        },
        replies: [`${first}\n${file}`, `${second}\n${other}`],
        finalText: `${answer}\n${file}\n${other}`,
      });
      expect(result).toMatchObject({
        live: withFile(answer, ...(arrived ? [] : [first, second])),
        warnings: [],
      });
    },
  );

  it.each([
    ["keeps in the text", undefined, false],
    ["sends as a file", true, true],
  ])(
    "plans a Markdown image that the channel %s",
    async (_name, extractMarkdownImages, chartSent) => {
      const chart = "https://example.com/chart.png";
      const load = webMedia.loadWebMedia;
      vi.spyOn(webMedia, "loadWebMedia").mockImplementation(async (url, ...options) =>
        url === chart
          ? { buffer: PNG, contentType: "image/png", kind: "image", fileName: "chart.png" }
          : await load(url, ...options),
      );
      const result = await announce({
        outbound: { extractMarkdownImages },
        replies: [`${first}\n${file}`, `${second}\nMEDIA:${chart}`],
        finalText: `${answer}\n${file}\n![Chart](${chart})`,
      });
      expect(result.live.some((message) => message.startsWith(first))).toBe(false);
      expect(result.live.includes(`${second} [file]`)).toBe(!chartSent);
      expect(result.warnings).toEqual([]);
    },
  );

  it("keeps a caption for the first file that is confirmed", async () => {
    let uploads = 0;
    const result = await announce({
      outbound: {
        sendMedia: async (context) => {
          const sent = await matrixOutboundForQueueTest.sendMedia!(context);
          return { ...sent, receipt: receipt([uploads++ === 0 ? "text" : "media"]) };
        },
      },
      replies: [`Report ready.\n${file}\n${other}\nMEDIA:$WORKSPACE/sub/orders.png`],
    });
    expect(result).toMatchObject({
      live: [answer, "Report ready. [file]", "Report ready. [file]", "[file]"],
      warnings: [leftOut],
    });
  });

  it("speaks words that match the address of a file that was sent", async () => {
    const result = await announce({
      replies: [file, speech],
      prepare: (params) => {
        params.ttsAuto = "tagged";
        const { workspace } = params.cfgWithAgentDefaults.agents!.defaults!;
        const spokenText = `${workspace}/orders.png`;
        synthesize.mockImplementation(async ({ payload, spokenTexts }) =>
          getReplyPayloadMetadata(payload)?.earlierSpeech
            ? {
                ...payload,
                spokenText,
                ...(spokenTexts?.has(spokenText) ? {} : { mediaUrl: `${workspace}/late.png` }),
              }
            : payload,
        );
      },
    });
    synthesize.mockImplementation(async ({ payload }) => payload);
    expect(result).toMatchObject({ live: [answer, "[file]", "[file]"], warnings: [] });
  });

  it("tries a file again when an answer with two files reports only one", async () => {
    const result = await announce({
      outbound: {
        sendMedia: async (context) => {
          const sent = await matrixOutboundForQueueTest.sendMedia!(context);
          return { ...sent, receipt: receipt([context.text === answer ? "text" : "media"]) };
        },
      },
      replies: [`${second}\n${file}`],
      finalText: `${answer}\n${file}\n${other}`,
    });
    expect(result).toMatchObject({
      live: [...withFile(answer), "[file]", ...withFile(second)],
      warnings: [],
    });
  });

  it("records a rejected file reference and still sends its fallback text and other files", async () => {
    const result = await announce({ replies: ["MEDIA:../../secret.png", file] });
    expect(result).toMatchObject({
      live: [answer, expect.stringContaining("\u26a0"), "[file]"],
      status: "delivered",
      warnings: [leftOut],
    });
    expect(result.sent.join("\n")).not.toContain("../");
  });

  it("warns before the answer is attempted and not when nothing was left out", async () => {
    const attempts: unknown[] = [];
    const prepare = (params: DispatchParams) => {
      params.deliveryAttemptFence = {
        beforeAttempt: async (warning) => {
          attempts.push(warning);
        },
        assertCurrent: () => {},
      };
    };
    await announce({ replies: [file], prepare });
    await announce({ prepare });
    expect(attempts).toEqual([leftOut, leftOut, undefined]);
  });

  it("reports speech that produced no audio and still sends the file", async () => {
    await expect(
      announce({
        replies: [speech, file],
        prepare: (params) => {
          params.ttsAuto = "tagged";
        },
      }),
    ).resolves.toMatchObject({
      sent: [answer, "[file]"],
      status: "delivered",
      warnings: [leftOut],
    });
  });

  it("reads no file for a job that may no longer deliver", async () => {
    const load = vi.spyOn(webMedia, "loadWebMedia");
    const result = await announce({
      replies: [file],
      prepare: (params) => {
        params.deliveryAttemptFence = {
          beforeAttempt: async () => {
            throw new Error("the default agent changed");
          },
          assertCurrent: () => {},
        };
      },
    });
    expect(load).not.toHaveBeenCalled();
    expect(result).toMatchObject({ sent: [], status: "not-delivered" });
  });

  it("reads no file when the job loses its delivery authority after the answer", async () => {
    const load = vi.spyOn(webMedia, "loadWebMedia");
    let answered = false;
    const result = await announce({
      replies: [file],
      afterSend: () => {
        answered = true;
      },
      prepare: (params) => {
        const assertCurrent = () => {
          if (answered) {
            throw new Error("cron delivery owner retired");
          }
        };
        params.deliveryAttemptFence = { beforeAttempt: async () => assertCurrent(), assertCurrent };
      },
    });
    expect(load).not.toHaveBeenCalled();
    expect(result.sent).toEqual([answer]);
    expect(result.warnings).toContain(leftOut);
  });

  it("stops after the answer when the run is cancelled", async () => {
    const abort = new AbortController();
    const { sent } = await announce({
      replies: [file],
      afterSend: () => abort.abort(new Error("run cancelled")),
      prepare: (params) => {
        params.abortSignal = abort.signal;
        params.isAborted = () => abort.signal.aborted;
      },
    });
    expect(sent).toEqual([answer]);
  });

  it("adds no files to a run that may not send media", async () => {
    const { sent, warnings } = await announce({
      replies: [`Report ready.\n${file}`],
      prepare: (params) => {
        params.dropReplyMedia = true;
      },
    });
    expect({ sent, warnings }).toEqual({ sent: [answer], warnings: [] });
  });

  it("keeps the job label and inspection link on the answer", async () => {
    const { sent } = await announce({
      replies: [`Report ready.\n${file}`],
      prepare: (params) => {
        params.cfgWithAgentDefaults.cron = { labelResults: true };
        params.cfgWithAgentDefaults.gateway = { publicOrigin: "https://gateway.example" };
      },
    });
    expect(sent).toEqual([
      expect.stringMatching(
        /^\[Structured report\]\nThree orders are due today\.\nInspect: https:/,
      ),
      "Report ready. [file]",
    ]);
  });
});
