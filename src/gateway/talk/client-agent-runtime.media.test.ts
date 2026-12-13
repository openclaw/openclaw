import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { finishAgentCommandCleanup } from "../../agents/command/cleanup.js";
import { createEmbeddedAttemptTranscriptLifecycle } from "../../agents/embedded-agent-runner/run/attempt-transcript-lifecycle.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../../agents/harness/hook-helpers.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import { setRuntimeConfigSnapshot } from "../../config/io.js";
import {
  appendTranscriptMessageSync,
  loadTranscriptEventsSync,
  publishTranscriptUpdate,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { withOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { testing } from "../../sessions/session-controller.test-support.js";
import { attachSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { listManagedImageRecordEntries } from "../managed-image-record-store.js";
import { loadSessionEntryAsync } from "../session-entry-load.test-support.js";
import { createTalkClientAgentRuntime } from "./client-agent-runtime.js";

const model = vi.hoisted(() => ({ run: vi.fn() }));
const managedRecords = vi.hoisted(() => ({ fail: undefined as (() => never) | undefined }));
// mock-isolation: command-owner stand-in that writes the consult's final transcript message, then
// settles terminal delivery and runs the real command cleanup; Talk runtime wiring, media custody and transcript storage stay real.
vi.mock("../../agents/agent-command.js", () => ({ agentCommandFromGatewayIngress: model.run }));
// mock-isolation: fault injection for the managed-record write; the real attach runs otherwise.
vi.mock("../managed-image-attachments.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../managed-image-attachments.js")>();
  return {
    ...actual,
    attachManagedOutgoingMediaToMessage: (
      ...args: Parameters<typeof actual.attachManagedOutgoingMediaToMessage>
    ) => managedRecords.fail?.() ?? actual.attachManagedOutgoingMediaToMessage(...args),
  };
});

afterEach(() => {
  testing.resetSessionControllerForTest();
  model.run.mockReset();
  managedRecords.fail = undefined;
});

async function runMediaOnlyTalkConsult(
  state: Parameters<Parameters<typeof withOpenClawTestState>[1]>[0],
  media: ReadonlyArray<{ path: string; precedingInputAnswer?: true }>,
  caller: {
    tools?: OpenClawConfig["tools"];
    senderId?: string;
    senderName?: string;
    caption?: string;
    abortSignal?: AbortSignal;
  } = {},
) {
  const cfg: OpenClawConfig = {
    agents: { entries: { main: { workspace: state.workspaceDir } } },
    plugins: { enabled: false },
    ...(caller.tools ? { tools: caller.tools } : {}),
  };
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  const agentId = "main";
  const sessionKey = "agent:main:main";
  const sessionId = "talk-media-session";
  const runId = "talk-realtime-relay-consult-media";
  const { storePath } = await loadSessionEntryAsync(sessionKey, { agentId });
  const scope = { agentId, sessionId, sessionKey, storePath };
  const sessionEntry = { sessionId, lifecycleRevision: "initial", updatedAt: 1 };
  await replaceSessionEntry(scope, sessionEntry);
  expect(await listManagedImageRecordEntries({ sessionKey })).toEqual([]);

  model.run.mockImplementationOnce(async (options) => {
    const lifecycle = createEmbeddedAttemptTranscriptLifecycle({ runId, sessionId });
    try {
      await withOwnedSessionTranscriptWrites(
        {
          sessionTarget: scope,
          assertCommitAllowed: () => undefined,
          withTranscriptWrite: (operation) => lifecycle.withTranscriptWrite(operation),
        },
        async () => {
          const message = runAgentHarnessBeforeMessageWriteHook({
            message: attachSessionTranscriptRunId(
              makeAgentAssistantMessage({
                content: [
                  {
                    type: "text",
                    text: [caller.caption, ...media.map((entry) => `MEDIA:${entry.path}`)]
                      .filter(Boolean)
                      .join("\n"),
                  },
                ],
              }),
              runId,
            ),
            prepareAssistantTranscriptMessage: options.prepareAssistantTranscriptMessage,
          });
          assert(message, "Expected the consult final message");
          expect(appendTranscriptMessageSync(scope, { eventId: "final", message })).toMatchObject({
            ok: true,
          });
          await publishTranscriptUpdate(scope, { message, messageId: "final", runId });
        },
      );
    } finally {
      await lifecycle.dispose();
    }
    const payloads = media.map((entry, index) => {
      const payload = { text: index === 0 ? (caller.caption ?? "") : "", mediaUrls: [entry.path] };
      return entry.precedingInputAnswer
        ? setReplyPayloadMetadata(payload, { precedingInputAnswer: true })
        : payload;
    });
    await options.beforeTerminalDelivery?.({
      payloads,
      sessionId,
      lifecycleRevision: sessionEntry.lifecycleRevision,
      storePath,
    });
    await finishAgentCommandCleanup({
      prepared: { runId },
      lifecycleGeneration: "talk-media-generation",
      beforeTerminalDelivery: options.beforeTerminalDelivery,
      reportCommitted: () => undefined,
      preparedRunAdmission: undefined,
      sessionWorkAdmission: undefined,
      cleanupInternalModelRunTargets: async () => undefined,
      releaseForeground: undefined,
    });
    return { payloads, meta: { durationMs: 0, terminalReply: { disposition: "visible" } } };
  });

  const delivered: string[] = [];
  const runtime = createTalkClientAgentRuntime({
    config: cfg,
    onChatMediaDelivered: (deliveredRunId) => delivered.push(deliveredRunId),
  });
  const result = await runtime.runEmbeddedAgent({
    runId,
    sessionId,
    sessionKey,
    agentId,
    sessionTarget: scope,
    workspaceDir: state.workspaceDir,
    prompt: "Show me the chart here in the app",
    messageProvider: "webchat",
    senderId: caller.senderId,
    senderName: caller.senderName,
    senderUsername: caller.senderName,
    timeoutMs: 5_000,
    abortSignal: caller.abortSignal,
  });

  expect(model.run).toHaveBeenCalledOnce();
  const final = asOptionalRecord(
    loadTranscriptEventsSync(scope)
      .map(asOptionalRecord)
      .find((event) => event?.type === "message" && event.id === "final")?.message,
  );
  return {
    result,
    chatMediaDelivered: delivered.includes(runId),
    displayContent: final?.openclawDisplayContent,
    managedImages: await listManagedImageRecordEntries({ sessionKey }),
  };
}

it("delivers a media-only Talk consult answer to the chat as a managed image", () =>
  withOpenClawTestState({ label: "talk-consult-media" }, async (state) => {
    const imagePath = path.join(state.workspaceDir, "chart.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));

    const { chatMediaDelivered, displayContent, managedImages } = await runMediaOnlyTalkConsult(
      state,
      [{ path: imagePath }],
    );

    expect(displayContent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "image",
          url: expect.stringContaining("/api/chat/media/outgoing/"),
        }),
      ]),
    );
    expect(JSON.stringify(displayContent)).not.toContain("MEDIA:");
    expect(managedImages).toHaveLength(1);
    expect(chatMediaDelivered).toBe(true);
  }));

it("does not report chat media delivery when the attachment fails", () =>
  withOpenClawTestState({ label: "talk-consult-media-missing" }, async (state) => {
    await fs.mkdir(state.workspaceDir, { recursive: true });
    const imagePath = path.join(state.workspaceDir, "missing.png");

    const { chatMediaDelivered, displayContent, managedImages } = await runMediaOnlyTalkConsult(
      state,
      [{ path: imagePath }],
    );

    expect(displayContent).toEqual([expect.objectContaining({ type: "attachment_error" })]);
    expect(managedImages).toEqual([]);
    expect(chatMediaDelivered).toBe(false);
  }));

async function runSteeredTalkConsult(
  state: Parameters<Parameters<typeof withOpenClawTestState>[1]>[0],
  stored: "preceding" | "current",
) {
  await fs.mkdir(state.workspaceDir, { recursive: true });
  const storedPath = path.join(state.workspaceDir, "chart.png");
  await fs.writeFile(storedPath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
  const missingPath = path.join(state.workspaceDir, "missing.png");
  const [preceding, current] =
    stored === "preceding" ? [storedPath, missingPath] : [missingPath, storedPath];
  return await runMediaOnlyTalkConsult(state, [
    { path: preceding, precedingInputAnswer: true },
    { path: current },
  ]);
}

it("does not report chat media delivery when only an earlier steered input's image is stored", () =>
  withOpenClawTestState({ label: "talk-consult-media-steered-earlier" }, async (state) => {
    const { chatMediaDelivered, displayContent, managedImages } = await runSteeredTalkConsult(
      state,
      "preceding",
    );

    expect(managedImages).toHaveLength(1);
    expect(displayContent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "image" }),
        expect.objectContaining({ type: "attachment_error" }),
      ]),
    );
    expect(chatMediaDelivered).toBe(false);
  }));

it("reports chat media delivery when the current steered input's image is stored", () =>
  withOpenClawTestState({ label: "talk-consult-media-steered-current" }, async (state) => {
    const { chatMediaDelivered, displayContent, managedImages } = await runSteeredTalkConsult(
      state,
      "current",
    );

    expect(managedImages).toHaveLength(1);
    expect(displayContent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "attachment_error" }),
        expect.objectContaining({ type: "image" }),
      ]),
    );
    expect(chatMediaDelivered).toBe(true);
  }));

it.each([
  ["id", "id:talk-device"],
  ["name", "name:Blocked Talker"],
  ["username", "username:Blocked Talker"],
])("keeps a sender %s read denial authoritative for Talk consult media", (_kind, sender) =>
  withOpenClawTestState({ label: "talk-consult-media-sender-denied" }, async (state) => {
    const imagePath = path.join(state.workspaceDir, "chart.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));

    const { chatMediaDelivered, managedImages } = await runMediaOnlyTalkConsult(
      state,
      [{ path: imagePath }],
      {
        tools: { toolsBySender: { [sender]: { deny: ["read"] } } },
        senderId: "talk-device",
        senderName: "Blocked Talker",
      },
    );

    expect(managedImages).toEqual([]);
    expect(chatMediaDelivered).toBe(false);
  }),
);

it("keeps a captioned Talk reply when the managed media record cannot be written", () =>
  withOpenClawTestState({ label: "talk-consult-media-record-failed" }, async (state) => {
    const imagePath = path.join(state.workspaceDir, "chart.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
    const recordWrite = vi.fn(() => {
      throw new Error("managed media record write failed");
    });
    managedRecords.fail = recordWrite;

    const { result, chatMediaDelivered } = await runMediaOnlyTalkConsult(
      state,
      [{ path: imagePath }],
      { caption: "Here is the chart." },
    );

    expect(recordWrite).toHaveBeenCalledOnce();
    expect(result.payloads?.[0]?.text).toBe("Here is the chart.");
    expect(chatMediaDelivered).toBe(false);
  }));

it("still fails the Talk consult when media settlement fails after cancellation", () =>
  withOpenClawTestState({ label: "talk-consult-media-cancelled" }, async (state) => {
    const imagePath = path.join(state.workspaceDir, "chart.png");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(imagePath, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
    const controller = new AbortController();
    const recordWrite = vi.fn(() => {
      controller.abort();
      throw new Error("managed media record write failed");
    });
    managedRecords.fail = recordWrite;

    await expect(
      runMediaOnlyTalkConsult(state, [{ path: imagePath }], {
        caption: "Here is the chart.",
        abortSignal: controller.signal,
      }),
    ).rejects.toThrow("managed media record write failed");
    expect(recordWrite).toHaveBeenCalledOnce();
  }));
