import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { prepareAgentRunTerminalReply } from "../../agents/agent-run-terminal-reply.js";
import { buildPreparedCliRunContext } from "../../agents/cli-runner.test-helpers.js";
import { buildCliRunResult } from "../../agents/cli-runner/cli-run-settlement.js";
import { prepareCliRunTerminalReply } from "../../agents/cli-runner/terminal-reply.js";
import { createSubagentRunRecord } from "../../agents/subagent-test-fixtures.test-helpers.js";
import { saveSubagentRegistryToSqlite } from "../../agents/subagents/registry/subagent-registry-state.fixture.test-support.js";
import { clearSubagentRunsReadCacheForTest } from "../../agents/subagents/registry/subagent-registry-state.js";
import { createMessageReceiptFromOutboundResults } from "../../channels/message/receipt.js";
import { writeSessionEntry } from "../../config/sessions/session-accessor.sqlite-entry-store.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.sqlite-entry.js";
import {
  installQueueTestPlugin,
  useOutboundRuntime,
} from "../../infra/outbound/deliver.custody.test-support.js";
import { chatRef } from "../../sessions/chat-ref.js";
import * as confirmedVisibleMessage from "../../sessions/confirmed-visible-message.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as cronDelivery from "../delivery.js";
import {
  createCronRunDiagnosticsFromError,
  type mergeCronRunDiagnostics,
} from "../run-diagnostics.js";
import type { CronRunDiagnostics } from "../types.js";
import { dispatchCronDelivery } from "./delivery-dispatch.js";
import { makeBaseParams } from "./delivery-dispatch.test-fixtures.js";
import { readDescendantSubagentFallbackReply } from "./subagent-followup.js";

useOutboundRuntime();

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

it.each([
  {
    scenario: "a refused file",
    sent: ["Prepared final", "bad.png", "good.png"],
    warning: "chat not found",
  },
  {
    scenario: "a refused file with best-effort delivery",
    bestEffort: true,
    sent: ["Prepared final", "bad.png", "good.png"],
    warning: "chat not found",
  },
  { scenario: "an unconfirmed answer", failAnswer: true, sent: ["Prepared final"] },
  {
    scenario: "an unconfirmed best-effort answer",
    bestEffort: true,
    failAnswer: true,
    sent: ["Prepared final"],
  },
  {
    scenario: "a run at its limit",
    endRun: "Prepared final",
    sent: ["Prepared final"],
    warning: "Reason: limit",
  },
  {
    scenario: "a run that ends during the first file",
    endRun: "bad.png",
    sent: ["Prepared final", "bad.png"],
    warning: "Reason: limit",
  },
])("sends follow-ups after a confirmed answer: $scenario", async (testCase) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { common, send } = fixture();
    const sent: string[] = [];
    const run = new AbortController();
    send.mockImplementation(async (_to, text, options) => {
      const url = options?.mediaUrl;
      const item = typeof url === "string" ? url.slice(url.lastIndexOf("/") + 1) : text;
      sent.push(item);
      if (item === testCase.endRun && item === "bad.png") {
        run.abort(new Error("limit"));
      }
      if (item === "bad.png" || (testCase.failAnswer && item === "Prepared final")) {
        throw new Error("chat not found");
      }
      return { messageId: item };
    });
    const params = notificationParams(common.deps);
    params.abortSignal = run.signal;
    params.deliveryBestEffort = testCase.bestEffort === true;
    params.deliveryPayloads = [{ text: "Prepared final" }];
    params.deliveryAttemptFence = { beforeAttempt: async () => {}, assertCurrent: () => {} };
    params.followUps = ["bad", "good"].map((name) => ({
      mediaUrls: [`https://example.test/${name}.png`],
    }));
    const result = await dispatchCronDelivery(params);
    if (testCase.endRun === "Prepared final") {
      run.abort(new Error("limit"));
    }
    const warnings: Parameters<typeof mergeCronRunDiagnostics> = [];
    await params.deliveryAttemptFence.sendFollowUps?.((warning) => warnings.push(warning));

    expect(sent).toEqual(testCase.sent);
    expect(result.deliveryState.status).toBe(testCase.failAnswer ? "unknown" : "delivered");
    expect(warnings.at(-1)?.entries.map(({ message }) => message)).toEqual(
      testCase.warning ? [expect.stringContaining(testCase.warning)] : undefined,
    );
  });
});

it.each([
  { when: "before the first file", files: [] },
  { when: "between two files", files: ["first.png"] },
])("sends no file after the job loses its authority $when", async ({ files }) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { common, send } = fixture();
    const sent: string[] = [];
    let authorized = true;
    send.mockImplementation(async (_to, text, options) => {
      const url = options?.mediaUrl;
      const item = typeof url === "string" ? url.slice(url.lastIndexOf("/") + 1) : text;
      sent.push(item);
      authorized &&= item !== "first.png";
      return { messageId: item };
    });
    const params = notificationParams(common.deps);
    params.deliveryPayloads = [{ text: "Prepared final" }];
    params.deliveryAttemptFence = {
      beforeAttempt: async () => {},
      assertCurrent: () => {
        if (!authorized) {
          throw new Error("owner retired");
        }
      },
    };
    params.followUps = ["first", "second"].map((name) => ({
      mediaUrls: [`https://example.test/${name}.png`],
    }));
    const result = await dispatchCronDelivery(params);
    authorized = files.length > 0;
    let warnings: CronRunDiagnostics | undefined;
    await params.deliveryAttemptFence.sendFollowUps?.((current) => {
      warnings = current;
    });
    expect(sent).toEqual(["Prepared final", ...files]);
    expect(result.deliveryState.status).toBe("delivered");
    expect(warnings?.entries.at(-1)?.message).toContain("owner retired");
  });
});

it("leaves nothing for recovery to send after the answer", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { common, send } = fixture();
    const readQueue = () =>
      openOpenClawStateDatabase()
        .db.prepare("SELECT id, status FROM delivery_queue_entries ORDER BY id")
        .all();
    const params = notificationParams(common.deps);
    params.deliveryPayloads = [{ text: "Prepared final" }];
    params.deliveryAttemptFence = { beforeAttempt: async () => {}, assertCurrent: () => {} };
    params.followUps = [{ mediaUrls: ["https://example.test/good.png"] }];
    await dispatchCronDelivery(params);
    const answer = readQueue();
    expect(answer).toEqual([
      { id: expect.stringMatching(/^cron-direct-delivery:v1:cron:/), status: "completed" },
    ]);
    const during: unknown[] = [];
    send.mockImplementationOnce(async (_to, text) => {
      during.push(...readQueue());
      return { messageId: text || "file" };
    });
    await params.deliveryAttemptFence.sendFollowUps?.(() => {});
    expect(during).toEqual(answer);
    expect(readQueue()).toEqual(answer);
  });
});

const receipt = (messageId: string, kind: "text" | "media") => {
  const result = { channel: "matrix" as const, messageId };
  return {
    ...result,
    receipt: createMessageReceiptFromOutboundResults({ results: [result], kind }),
  };
};
const OPEN = "Reason: limit";
const NOTICE = "The channel refused a file and posted a notice instead.";
const UNRECORDED = "sent, but the run ended before it was added to the conversation";
it.each([
  { files: ["refused-a", "stalled"], warnings: ["refused-a", OPEN] },
  {
    files: ["refused-a", "refused-b", "stalled", "unstarted"],
    warnings: ["refused-a; refused-b", OPEN],
  },
  { files: ["refused-a", "ok", "refused-b"], warnings: ["refused-a; refused-b"] },
  {
    files: ["noted-a", "refused-a", "noted-b", "stalled"],
    warnings: ["noted-a", "noted-b", "refused-a", OPEN],
  },
  {
    files: ["refused-a", "noted-a", "cancelled", "unstarted"],
    warnings: ["noted-a", "refused-a", OPEN],
  },
  { files: ["stalled", "refused-a"], warnings: [OPEN] },
  { files: ["noted-a", "refused-a"], warnings: ["noted-a", "refused-a"] },
  { files: ["ok", "ok-last"], warnings: [] },
  { files: ["ok", "notice"], warnings: [NOTICE] },
  { files: ["notice", "stalled"], warnings: [NOTICE, OPEN] },
  { files: ["ok", "writing"], warnings: [UNRECORDED] },
  { files: ["writing", "unstarted"], warnings: [UNRECORDED, OPEN] },
  { files: ["noted-a", "refused-a", "writing"], warnings: ["noted-a", "refused-a", UNRECORDED] },
])("keeps what is known about each file: $files", async ({ files, warnings }) => {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { common, send } = fixture();
    const run = new AbortController();
    const held = createDeferred();
    send.mockImplementation(async (_to, text, options) => {
      const url = options?.mediaUrl;
      const item = typeof url === "string" ? url.slice(url.lastIndexOf("/") + 1, -4) : text;
      if (item === "stalled") {
        held.resolve();
        return await new Promise(() => {});
      }
      if (item === "cancelled") {
        run.abort(new Error("limit"));
      }
      if (item === "cancelled" || item.startsWith("refused")) {
        throw new Error(item);
      }
      const accepted = receipt(
        item,
        item === "Prepared final" || item === "notice" ? "text" : "media",
      );
      if (item === "notice") {
        accepted.receipt.parts[0]!.media = [{ index: 0, outcome: "not_sent" }];
      }
      return accepted;
    });
    vi.spyOn(confirmedVisibleMessage, "commitConfirmedVisibleMessage").mockImplementation(
      async ({ payload }) => {
        if (JSON.stringify(payload).includes("/writing.png")) {
          held.resolve();
          return await new Promise(() => {});
        }
        const name = /noted-\w/.exec(JSON.stringify(payload))?.[0];
        return name ? { ok: false, reason: name } : { ok: true };
      },
    );
    const params = notificationParams(common.deps);
    params.abortSignal = run.signal;
    params.deliveryPayloads = [{ text: "Prepared final" }];
    params.deliveryAttemptFence = { beforeAttempt: async () => {}, assertCurrent: () => {} };
    params.followUps = files.map((name) => ({ mediaUrls: [`https://example.test/${name}.png`] }));
    const result = await dispatchCronDelivery(params);
    let recorded: CronRunDiagnostics | undefined;
    const sending = params.deliveryAttemptFence.sendFollowUps?.((current) => {
      recorded = current;
    });
    await Promise.race([sending, held.promise]);
    if (files.some((name) => name === "stalled" || name === "writing")) {
      run.abort(new Error("limit"));
    }
    expect(recorded?.entries.map(({ message }) => message) ?? []).toEqual(
      warnings.map((text) => expect.stringContaining(text)),
    );
    const ended = files.findIndex((name) => name === "stalled" || name === "cancelled");
    expect(result.deliveryReceipts?.map(({ messageId }) => messageId)).toEqual([
      "Prepared final",
      ...files
        .slice(0, ended < 0 ? undefined : ended)
        .filter((name) => !/^(refused|unstarted)/.test(name)),
    ]);
  });
});

it.each(["the conversation callback", "the send result"] as const)(
  "keeps a warning about a file that arrived, from %s",
  async (source) => {
    await withOpenClawTestState({ scenario: "minimal" }, async () => {
      const { common, send } = fixture();
      send.mockImplementation(async (_to, text) => ({ messageId: text || "file" }));
      const params = notificationParams(common.deps);
      params.deliveryPayloads = [{ text: "Prepared final" }];
      params.deliveryAttemptFence = { beforeAttempt: async () => {}, assertCurrent: () => {} };
      params.followUps = [
        { mediaUrls: ["https://example.test/first.png"] },
        { mediaUrls: ["https://example.test/second.png"] },
      ];
      await dispatchCronDelivery(params);
      if (source === "the send result") {
        vi.spyOn(cronDelivery, "sendCronAnnouncePayloadStrict").mockImplementationOnce(
          async ({ onFileReceipt }) => {
            onFileReceipt?.(true);
            return {
              status: "sent",
              payloads: [],
              diagnostics: createCronRunDiagnosticsFromError("delivery", "history is closed"),
            };
          },
        );
      } else {
        vi.spyOn(confirmedVisibleMessage, "commitConfirmedVisibleMessage").mockResolvedValueOnce({
          ok: false,
          reason: "history is closed",
        });
      }
      let warnings: CronRunDiagnostics | undefined;
      await params.deliveryAttemptFence.sendFollowUps?.((current) => {
        warnings = current;
      });
      expect(warnings?.entries.map(({ message }) => message)).toEqual([
        expect.stringContaining("history is closed"),
      ]);
    });
  },
);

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
    const result = await cronDelivery.sendCronAnnouncePayloadStrict({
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
      const operation = cronDelivery.sendCronAnnouncePayloadStrict({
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
