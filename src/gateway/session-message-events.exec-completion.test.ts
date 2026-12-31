import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createSolidPngBuffer } from "../../test/helpers/image-fixtures.js";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "../../test/helpers/openai-responses-model-fixture.js";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { withinTest } from "../../test/helpers/promise.js";
import { createParticipationTestAuthority } from "../agents/participation-ceiling.test-support.js";
import { withFullRuntimeReplyConfig } from "../auto-reply/reply/get-reply-fast-path.js";
import { getReplyFromConfig } from "../auto-reply/reply/get-reply.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "../auto-reply/reply/session-event-handoff.js";
import { loadTranscriptEventsSync } from "../config/sessions/session-accessor.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { TEST_SCHEDULED_TURN } from "../cron/scheduled-occurrence.test-support.js";
import { runCronSessionTurn } from "../cron/session-run.js";
import { peekSystemEventEntries } from "../infra/system-events.js";
import { createReplyOperation } from "../sessions/session-controller.js";
import { removeSessionTestDirectories } from "./session-test-directories.test-support.js";
import { gatewayReplyMock, testState } from "./test-helpers.runtime-state.js";
import {
  createGatewaySuiteHarness,
  installGatewayTestHooks,
  prepareGatewayReplyRuntimeForTest,
  writeSessionStore,
} from "./test-helpers.server.js";

installGatewayTestHooks({ scope: "suite" });

const providerRequests: string[] = [];
let reply = "";
let provider: Awaited<ReturnType<typeof startOpenAiResponsesModelServer>>;
let harness: Awaited<ReturnType<typeof createGatewaySuiteHarness>>;

beforeAll(async () => {
  provider = await startOpenAiResponsesModelServer({
    modelId: "exec-completion",
    bindError: "Expected exec completion fixture provider address",
    onRequest: async (request, response) => {
      providerRequests.push(await text(request));
      writeOpenAiResponsesText(response, {
        text: reply,
        messageId: `msg_exec_${providerRequests.length}`,
        responseId: `resp_exec_${providerRequests.length}`,
      });
    },
  });
  harness = await createGatewaySuiteHarness();
});

afterAll(async () => {
  await harness?.close();
  await provider?.close();
});

async function commitExecReply(
  params: {
    name: string;
    visibleReplies?: "automatic" | "message_tool";
    images: number;
    participant?: true;
    extraImage?: true;
    busy?: true;
    scheduled?: true;
  },
  signal: AbortSignal,
) {
  await using cleanup = new AsyncDisposableStack();
  const {
    name,
    images,
    participant,
    extraImage,
    busy,
    scheduled,
    visibleReplies = "automatic",
  } = params;
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-session-message-"));
  cleanup.defer(() => removeSessionTestDirectories([dir]));
  const store = path.join(dir, "{agentId}", "sessions.json");
  const storePath = store.replace("{agentId}", "main");
  testState.sessionStorePath = store;
  const sessionId = `exec-${name}`;
  const sessionKey = `agent:main:dashboard:${sessionId}`;
  const marker = `EXEC_NOTIFICATION_${name}`;
  const lifecycleRevision = "exec-completion-generation";
  const chart = createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 });
  const invited = path.join(dir, "invited");
  await fs.mkdir(invited);
  await fs.writeFile(path.join(dir, "chart.png"), chart);
  await fs.writeFile(
    path.join(invited, "shared.png"),
    createSolidPngBuffer(2, 2, { r: 128, g: 64, b: 24 }),
  );
  reply = participant
    ? `${marker}\nMEDIA:${path.join(dir, "chart.png")}\nMEDIA:./shared.png`
    : `${marker}\nMEDIA:./chart.png`;
  await writeSessionStore({
    entries: {
      [sessionKey]: {
        sessionId,
        lifecycleRevision,
        updatedAt: Date.now(),
        createdVia: "operator",
        delivery: { kind: "internal" },
        ...(participant && { permissionMode: "full" }),
      },
    },
    storePath,
  });
  const cfg = createOpenAiResponsesModelConfig({
    baseUrl: provider.baseUrl,
    providerId: "exec-proof",
    modelId: "exec-completion",
    reasoning: false,
    toolProfile: "full",
  });
  cfg.agents = {
    ...cfg.agents,
    entries: { main: {} },
    defaults: { ...cfg.agents?.defaults, workspace: dir },
  };
  cfg.messages = { visibleReplies };
  cfg.session = { store };
  await prepareGatewayReplyRuntimeForTest({ force: true, config: cfg });
  cleanup.defer(() => {
    gatewayReplyMock.mockReset();
  });
  gatewayReplyMock.mockImplementation(async (ctx, options, config) => {
    const replies = await getReplyFromConfig(
      ctx,
      options,
      withFullRuntimeReplyConfig(config ?? cfg),
    );
    return extraImage
      ? [
          replies ?? [],
          { text: "Separate notice" },
          { mediaUrl: path.join(invited, "shared.png") },
        ].flat()
      : replies;
  });
  const expectedTarget = await captureSessionEventTargetForHost("main", sessionKey, {
    operatorAuthority: participant
      ? createParticipationTestAuthority({
          kind: "send",
          profileId: "participant",
          sessionKey,
          source: {
            agentId: "main",
            sessionId,
            lifecycleRevision,
            creatorProfileId: "creator",
            root: invited,
          },
        })
      : undefined,
  });
  if (scheduled) {
    const result = await runCronSessionTurn({
      ...TEST_SCHEDULED_TURN,
      agentId: "main",
      sessionKey,
      cfg,
      job: makeCronJob({
        agentId: "main",
        sessionTarget: `session:${sessionKey}`,
        delivery: { mode: "none" },
      }),
      text: marker,
      abortSignal: signal,
      deliveryAttemptFence: null,
    });
    expect(result).toMatchObject({ status: "ok" });
    const events = JSON.stringify(
      loadTranscriptEventsSync({ agentId: "main", sessionId, sessionKey, storePath }),
    );
    expect(events.match(/"openUrl":"\/api\/chat\/media\/outgoing\//g) ?? []).toHaveLength(images);
    return;
  }
  const active = busy && createReplyOperation({ sessionId, sessionKey, resetTriggered: false });
  cleanup.defer(() => {
    if (active) {
      active.complete();
    }
  });
  const receipt = enqueueSessionEventForHost(
    `Exec completed (webchat-proof, code 0) :: ${marker}`,
    {
      agentId: "main",
      sessionKey,
      source: "exec",
      expectedTarget,
      abortSignal: signal,
    },
  );
  cleanup.defer(async () => {
    receipt.cancel();
    await Promise.allSettled([receipt.settled]);
  });
  await expect(receipt.accepted).resolves.toEqual({ ok: true });
  if (active) {
    expect(providerRequests.filter((request) => request.includes(marker))).toHaveLength(0);
    active.complete();
  }
  expect(await withinTest(receipt.settled, signal)).toMatchObject({
    status: "completed",
    executionStarted: true,
  });
  expect(peekSystemEventEntries(sessionKey)).toEqual([]);
  expect(providerRequests.filter((request) => request.includes(marker))).toHaveLength(1);
  const completions = loadTranscriptEventsSync({
    agentId: "main",
    sessionId,
    sessionKey,
    storePath,
  }).filter(
    (event) =>
      isRecord(event) &&
      isRecord(event.message) &&
      event.message.role === "assistant" &&
      JSON.stringify(event.message).includes(marker),
  );
  expect(completions).toHaveLength(1);
  expect(completions[0]).toMatchObject({
    message: {
      role: "assistant",
      content: [{ type: "text", text: reply }],
    },
  });
  const stored = JSON.stringify(completions[0]);
  expect(stored.match(/"openUrl":"\/api\/chat\/media\/outgoing\//g) ?? []).toHaveLength(images);
  expect(stored).not.toContain("Separate notice");
  if (participant) {
    expect(stored).toContain('"alt":"shared.png"');
  }
}

test("commits an exec completion once, with its image, without a connected WebChat reader", ({
  signal,
}) => commitExecReply({ name: "automatic", images: 1 }, signal));

test("keeps every image when an exec completion arrives in several parts", ({ signal }) =>
  commitExecReply({ name: "parts", images: 2, extraImage: true }, signal));

test("keeps the image of an exec completion that waited for another reply", ({ signal }) =>
  commitExecReply({ name: "queued", images: 1, busy: true }, signal));

test("keeps the image of an exec completion private when only the message tool may reply", ({
  signal,
}) => commitExecReply({ name: "message-tool", visibleReplies: "message_tool", images: 0 }, signal));

test("attaches only images from the folder an invited participant may read", ({ signal }) =>
  commitExecReply({ name: "participant", images: 1, participant: true }, signal));

test("leaves a scheduled result's image with the result that already owns it", ({ signal }) =>
  commitExecReply({ name: "scheduled", images: 1, scheduled: true }, signal));
