import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { observeParentSqlite } from "../../../test/helpers/sqlite-parent-observer.js";
import { makeRunAgentAttemptParams } from "../../agents/command/attempt-execution.cli.test-support.js";
import { runAgentAttempt } from "../../agents/command/attempt-execution.js";
import type { AgentCommandGatewayIngressOpts } from "../../agents/command/types.js";
import { createEmbeddedAttemptTranscriptLifecycle } from "../../agents/embedded-agent-runner/run/attempt-transcript-lifecycle.js";
import { buildSourceReplyPayloadState } from "../../agents/embedded-agent-runner/run/source-reply-payloads.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../../agents/harness/hook-helpers.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { setReplyPayloadMetadata, type ReplyPayload } from "../../auto-reply/reply-payload.js";
import { appendUsageLine } from "../../auto-reply/reply/agent-runner-usage-line.js";
import { setRuntimeConfigSnapshot } from "../../config/io.js";
import {
  appendTranscriptMessageSync,
  loadTranscriptEventsSync,
  patchSessionEntryCore,
  publishTranscriptUpdate,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { withOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { AssistantMessage } from "../../llm/types.js";
import * as hookRunnerGlobal from "../../plugins/hook-runner-global.js";
import { createHookRunnerWithRegistry } from "../../plugins/hooks.test-fixtures.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { getRpcSourceIdentity } from "../../sessions/session-controller.rpc-sources.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import { attachSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { normalizeSessionDeliveryState } from "../../utils/delivery-context.shared.js";
import { resolveManagedImageOriginalPath } from "../managed-image-attachments.custody.js";
import { resolveManagedOutgoingMediaArtifactDownload } from "../managed-image-attachments.js";
import { listManagedImageRecordEntries } from "../managed-image-record-store.js";
import * as replyMedia from "../server-methods/chat-reply-media.js";
import * as transcriptMedia from "../server-methods/chat-transcript-persistence.js";
import { loadSessionEntryAsync } from "../session-entry-load.test-support.js";
import { createWorkerSessionPlacementStore } from "../worker-environments/placement-store.js";
import { createTrackedDispatch } from "./agent-run-dispatch.test-support.js";
import { dispatchAgentRunWithMedia } from "./agent-run-media.js";
import { testRpcSourceController } from "./rpc-source.test-support.js";

const mocks = vi.hoisted(() => ({
  command: vi.fn<typeof import("../../commands/agent.js").agentCommandFromGatewayIngress>(),
  embedded: vi.fn<typeof import("../../agents/embedded-agent.js").runEmbeddedAgent>(),
}));
// mock-isolation: Skip command admission while retaining real attempt forwarding below.
vi.mock("../../commands/agent.js", () => ({ agentCommandFromGatewayIngress: mocks.command }));
// mock-isolation: Replace model execution while preserving real dispatch and transcript custody.
vi.mock("../../agents/embedded-agent.js", () => ({ runEmbeddedAgent: mocks.embedded }));

afterEach(() => vi.restoreAllMocks());

async function writeMediaImage(state: OpenClawTestState, name: string) {
  const imagePath = path.join(state.workspaceDir, name);
  const png = createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 });
  await fs.mkdir(state.workspaceDir, { recursive: true });
  await fs.writeFile(imagePath, png);
  return { imagePath, png };
}

const assistantText = (text = "Completed") =>
  makeAgentAssistantMessage({ content: [{ type: "text", text }] });
const displayedImage = (fields: Record<string, unknown> = {}) =>
  expect.arrayContaining([expect.objectContaining({ type: "image", ...fields })]);
const managedImage = () =>
  expect.objectContaining({
    type: "image",
    url: expect.stringContaining("/api/chat/media/outgoing/"),
    artifactId: expect.any(String),
  });
const displayedText = (text: string) => expect.objectContaining({ type: "text", text });
const expectDisplay = (message: Record<string, unknown> | undefined, ...blocks: unknown[]) =>
  expect(message?.openclawDisplayContent).toEqual(expect.arrayContaining(blocks));
const withImage = (
  run: (
    state: OpenClawTestState,
    image: Awaited<ReturnType<typeof writeMediaImage>>,
  ) => Promise<void>,
) =>
  withOpenClawTestState({ label: "agent-run-media" }, async (state) =>
    run(state, await writeMediaImage(state, "image.png")),
  );

async function storedImage(sessionKey: string, png?: Buffer) {
  const records = await listManagedImageRecordEntries({ sessionKey });
  expect(records).toHaveLength(1);
  const record = records[0]?.record;
  assert(record);
  expect(record.messageId).toBe("progress");
  if (png) {
    expect(await fs.readFile(resolveManagedImageOriginalPath(record))).toEqual(png);
  }
  return record;
}

type MediaFinal = {
  payloads?: ReplyPayload[];
  committedMirror?: Record<string, unknown>;
  options?: Partial<AgentCommandGatewayIngressOpts>;
  incognito?: boolean;
  changeAfterPreparation?: "abort" | "permission" | "placement" | "route";
  abortAfterCommit?: boolean;
  retargetBeforeNormalization?: boolean;
};
const runFinalTurn = (state: OpenClawTestState, imagePath: string, final: MediaFinal) =>
  runMediaTurn(state, assistantText(), {
    payloads: [{ text: "Completed", mediaUrls: [imagePath] }],
    ...final,
  });
function expectSuccess({ result, context }: Awaited<ReturnType<typeof runMediaTurn>>) {
  expect(result.terminalOutcome.status).toBe("ok");
  expect(context.logGateway.warn).not.toHaveBeenCalled();
}

async function runMediaTurn(
  state: OpenClawTestState,
  authoredMessage: AssistantMessage,
  final: MediaFinal = {},
) {
  const { runId, sessionKey, entry, context } = createTrackedDispatch();
  const sessionId = getRpcSourceIdentity(entry).sessionId;
  const controller = testRpcSourceController(entry);
  const logicalStore = final.retargetBeforeNormalization && state.statePath("media-session.json");
  const agents: NonNullable<OpenClawConfig["agents"]> = {
    entries: { main: { workspace: state.workspaceDir } },
  };
  const cfg: OpenClawConfig = {
    agents,
    plugins: { enabled: false },
  };
  if (logicalStore) {
    cfg.session = { store: logicalStore };
    agents.defaults = {
      sandbox: {
        mode: "off",
        workspaceAccess: "none",
        workspaceRoot: state.statePath("sandboxes"),
      },
    };
  }
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  const scope = {
    agentId: "main",
    sessionId,
    sessionKey,
    storePath:
      logicalStore || (await loadSessionEntryAsync(sessionKey, { agentId: "main" })).storePath,
  };
  const transcriptScope = {
    ...scope,
    storePath: logicalStore ? state.statePath("media-session.main.sqlite") : scope.storePath,
  };
  const sessionEntry = { sessionId, lifecycleRevision: "initial", updatedAt: 1 };
  await replaceSessionEntry(transcriptScope, sessionEntry);
  expect(await listManagedImageRecordEntries({ sessionKey })).toEqual([]);
  const lifecycle = createEmbeddedAttemptTranscriptLifecycle({ runId, sessionId });
  let finalizationStatements = 0;
  const placements =
    final.changeAfterPreparation === "placement" ? createWorkerSessionPlacementStore() : undefined;
  if (final.retargetBeforeNormalization || final.changeAfterPreparation) {
    const prepare = replyMedia.prepareWebchatReplyMediaForDisplay;
    vi.spyOn(replyMedia, "prepareWebchatReplyMediaForDisplay").mockImplementationOnce(
      async (params) => {
        if (final.retargetBeforeNormalization) {
          await replaceSessionEntry(
            { ...scope, storePath: state.statePath("media-session.sqlite") },
            { ...sessionEntry, sandbox: "required" },
          );
        }
        const prepared = await prepare(params);
        if (final.changeAfterPreparation === "abort") {
          controller.abort();
        } else if (placements) {
          await placements.startDispatch({
            agentId: "main",
            sessionKey,
            sessionId,
            executionMode: "worker-turn",
          });
        } else if (final.changeAfterPreparation) {
          await patchSessionEntryCore(scope, () =>
            final.changeAfterPreparation === "permission"
              ? { permissionMode: "workspace" }
              : {
                  delivery: normalizeSessionDeliveryState({
                    context: { channel: "telegram", to: "new-peer" },
                  }),
                  totalTokens: 42,
                },
          );
        }
        return prepared;
      },
    );
  }
  if (final.abortAfterCommit) {
    const enrich = transcriptMedia.enrichAssistantTranscriptMediaForRun;
    vi.spyOn(transcriptMedia, "enrichAssistantTranscriptMediaForRun").mockImplementationOnce(
      async (params) => {
        const rewritten = await enrich(params);
        controller.abort();
        return rewritten;
      },
    );
  }
  mocks.command.mockImplementationOnce(async (options) => {
    const attempt = makeRunAgentAttemptParams({
      agentDir: state.agentDir(),
      workspaceDir: state.workspaceDir,
      cfg,
      sessionEntry,
      sessionKey,
      sessionTarget: scope,
      storePath: scope.storePath,
      runId,
      agentHarnessRuntimeOverride: "openclaw",
      pluginsEnabled: false,
      opts: options,
    });
    const result = await runAgentAttempt(attempt);
    const statements = observeParentSqlite();
    try {
      await options.beforeTerminalDelivery?.({
        payloads: final.payloads ?? [],
        sessionId,
        lifecycleRevision: sessionEntry.lifecycleRevision,
        storePath: scope.storePath,
      });
    } finally {
      finalizationStatements += Object.values(statements.counts).reduce((sum, n) => sum + n, 0);
      statements.restore();
    }
    return { payloads: [], meta: result.meta };
  });
  mocks.embedded.mockImplementationOnce(async (options) => {
    try {
      await withOwnedSessionTranscriptWrites(
        {
          sessionTarget: scope,
          assertCommitAllowed: () => entry.input.abortSignal.throwIfAborted(),
          withTranscriptWrite: (operation) => lifecycle.withTranscriptWrite(operation),
        },
        async () => {
          if (final.committedMirror) {
            expect(
              appendTranscriptMessageSync(scope, {
                eventId: "delivery-mirror",
                message: final.committedMirror,
              }),
            ).toMatchObject({ ok: true });
          }
          const message = runAgentHarnessBeforeMessageWriteHook({
            message: attachSessionTranscriptRunId(authoredMessage, runId),
            prepareAssistantTranscriptMessage: options.prepareAssistantTranscriptMessage,
          });
          assert(message, "Expected a commentary message");
          const appended = appendTranscriptMessageSync(scope, { eventId: "progress", message });
          expect(appended).toMatchObject({ ok: true });
          await publishTranscriptUpdate(scope, { message, messageId: "progress", runId });
        },
      );
    } finally {
      await lifecycle.dispose();
    }
    return { payloads: [], meta: { durationMs: 0, terminalReply: { disposition: "empty" } } };
  });
  const readMessage = () =>
    asOptionalRecord(
      loadTranscriptEventsSync(transcriptScope)
        .map(asOptionalRecord)
        .find((candidate) => candidate?.type === "message" && candidate.id === "progress")?.message,
    );
  let messageAtFinal: Record<string, unknown> | undefined;
  const result = await dispatchAgentRunWithMedia(
    {
      admittedRunEntry: entry,
      ingressOpts: {
        message: "Show progress",
        sessionKey,
        sessionId,
        abortSignal: entry.input.abortSignal,
        allowModelOverride: false,
        channel: "webchat",
        ...final.options,
      },
      runId,
      dedupeKeys: [],
      abortController: controller,
      cleanupAbortController: () => {
        rpcSourceTesting.deleteExpected(runId, entry);
      },
      io: {
        emitAcceptance: vi.fn(),
        emitFinal: () => {
          messageAtFinal = readMessage();
        },
      },
      context,
      isIncognito: final.incognito,
    },
    {
      cfg,
      client: null,
      activeSessionAgentId: "main",
      prepared: {
        lifecycleStorePath: scope.storePath,
        replyDispatchRuntime: {
          agentId: "main",
          agentDir: state.agentDir(),
          workspaceDir: state.workspaceDir,
          config: cfg,
          modelCatalog: { entries: [], routeVariants: [] },
          inboundPluginRegistry: createEmptyPluginRegistry(),
          pluginGeneration: {
            remoteCatalog: null,
            pluginMetadataSnapshot: createPluginMetadataSnapshotFixture(),
            inlineProviderModels: [],
            configuredCatalogEntries: [],
          },
        },
      },
    },
  );
  return {
    result,
    context,
    sessionKey,
    message: readMessage(),
    messageAtFinal,
    finalizationStatements,
    retargetedEntry: logicalStore
      ? (await loadSessionEntryAsync(sessionKey, { agentId: "main" })).entry
      : undefined,
  };
}

it("preserves agent-run commentary attachments after their source files are removed", () =>
  withImage(async (state, { imagePath, png }) => {
    const { imagePath: hookImagePath } = await writeMediaImage(state, "hook-added.png");
    vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockReturnValue(
      createHookRunnerWithRegistry([
        {
          hookName: "before_message_write",
          handler: (event: unknown) => {
            const message = asOptionalRecord(asOptionalRecord(event)?.message);
            const first = Array.isArray(message?.content)
              ? asOptionalRecord(message.content[0])
              : undefined;
            if (first?.type === "text" && typeof first.text === "string") {
              first.text += `\nMEDIA:${hookImagePath}`;
            }
          },
        },
      ]).runner,
    );
    const turn = await runMediaTurn(
      state,
      makeAgentAssistantMessage({
        content: [
          {
            type: "text",
            text: `Before\nMEDIA:${imagePath}`,
            textSignature: JSON.stringify({ v: 1, id: "progress", phase: "commentary" }),
          },
          { type: "toolCall", id: "next", name: "read", arguments: { path: "next.ts" } },
        ],
        stopReason: "toolUse",
      }),
    );
    const { sessionKey, message } = turn;
    expectSuccess(turn);
    expect(message).toMatchObject({
      stopReason: "toolUse",
      openclawDelivery: { mediaUrls: [imagePath] },
      openclawDisplayContent: expect.arrayContaining([
        managedImage(),
        displayedText(`MEDIA:${hookImagePath}`),
      ]),
    });
    assert(Array.isArray(message?.openclawDisplayContent));
    const image = message.openclawDisplayContent
      .map(asOptionalRecord)
      .find((b) => b?.type === "image");
    assert(typeof image?.artifactId === "string", "Expected a managed commentary artifact");
    await Promise.all([imagePath, hookImagePath].map((file) => fs.unlink(file)));
    await expect(
      resolveManagedOutgoingMediaArtifactDownload({
        sessionKey,
        agentId: "main",
        artifactId: image.artifactId,
      }),
    ).resolves.toMatchObject({
      artifactId: image.artifactId,
      mimeType: "image/png",
      sizeBytes: png.length,
    });
    await storedImage(sessionKey, png);
  }));

it.each(["structured attachment", "store alias"] as const)(
  "owns the agent-run final %s before publishing completion",
  (source) =>
    withImage(async (state, { imagePath }) => {
      const text =
        source === "structured attachment" ? "Completed" : `Completed\nMEDIA:${imagePath}`;
      const authored = assistantText(text);
      const payload: ReplyPayload = { text };
      if (source === "structured attachment") {
        payload.mediaUrls = [imagePath];
        payload.attachments = [{ path: imagePath, mimeType: "image/png" }];
      }
      const turn = await runMediaTurn(state, authored, {
        payloads: [payload],
        retargetBeforeNormalization: source === "store alias",
      });
      const { sessionKey, message, messageAtFinal, finalizationStatements } = turn;
      expectSuccess(turn);
      expect(message?.content).toEqual(authored.content);
      if (source === "store alias") {
        expect(turn.retargetedEntry?.sandbox).toBe("required");
        expect(messageAtFinal?.openclawDisplayContent).toEqual(
          displayedImage({ artifactId: expect.any(String) }),
        );
        return;
      }
      expect(finalizationStatements).toBe(0);
      expectDisplay(messageAtFinal, displayedText("Completed"), managedImage());
      await storedImage(sessionKey);
    }),
);

it.each([true, false])(
  "enriches message-tool source media only without a committed owner (committed: %s)",
  (committed) =>
    withImage(async (state, { imagePath }) => {
      const text = "File ready";
      const idempotencyKey = "message-tool-source-reply";
      const { replyItems } = buildSourceReplyPayloadState({
        sessionKey: "agent:main:dispatch-owner",
        agentId: "main",
        payloads: [
          {
            text,
            mediaUrls: [imagePath],
            attachments: [{ path: imagePath, mimeType: "image/png" }],
            idempotencyKey,
            transcriptOwner: true,
          },
        ],
      });
      const turn = await runMediaTurn(state, assistantText(""), {
        payloads: replyItems,
        options: { sourceReplyDeliveryMode: "message_tool_only" },
        committedMirror: committed
          ? {
              role: "assistant",
              provider: "openclaw",
              model: "delivery-mirror",
              idempotencyKey,
              content: [{ type: "text", text }],
              openclawDisplayContent: [{ type: "text", text }],
            }
          : undefined,
      });
      expectSuccess(turn);
      if (committed) {
        expect(turn.message?.openclawDisplayContent).toBeUndefined();
        expect(await listManagedImageRecordEntries({ sessionKey: turn.sessionKey })).toEqual([]);
      } else {
        expectDisplay(turn.messageAtFinal, displayedText(text), managedImage());
        await storedImage(turn.sessionKey);
      }
    }),
);

it("does not disclose pre-hook caption when before_message_write clears text on a structured attachment", () =>
  withImage(async (state, { imagePath }) => {
    const preHookCaption = "Sensitive pre-hook caption.";
    const hookSpy = vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockReturnValue(
      createHookRunnerWithRegistry([
        {
          hookName: "before_message_write",
          handler: (event: unknown) => {
            const message = asOptionalRecord(asOptionalRecord(event)?.message);
            return message?.role === "assistant"
              ? { message: { ...message, content: [] } }
              : undefined;
          },
        },
      ]).runner,
    );
    try {
      const turn = await runMediaTurn(state, assistantText(preHookCaption), {
        payloads: [
          {
            text: preHookCaption,
            mediaUrls: [imagePath],
            attachments: [{ path: imagePath, mimeType: "image/png" }],
          },
        ],
      });
      expectSuccess(turn);
      expect(turn.message?.content).toEqual([]);
      expectDisplay(turn.messageAtFinal, managedImage());
      expect(JSON.stringify(turn.messageAtFinal)).not.toContain(preHookCaption);
      await storedImage(turn.sessionKey);
    } finally {
      hookSpy.mockRestore();
    }
  }));

it.each([false, true])(
  "preserves an uncommitted tool-authored PDF caption alongside a later assistant answer (hookEdit: %s)",
  (hookEdit) =>
    withOpenClawTestState({ label: "agent-mixed-tool-pdf" }, async (state) => {
      const pdfPath = path.join(state.workspaceDir, "albaran.pdf");
      await fs.mkdir(state.workspaceDir, { recursive: true });
      await fs.writeFile(pdfPath, Buffer.from("%PDF-1.4\n%%EOF\n", "utf8"));
      const toolCaption = "Pedido SO1 creado. 18 botellas · total 459,85 €.";
      const assistantAnswer = "Later answer.";
      const expectedAssistantText = hookEdit
        ? `${assistantAnswer}\n\nFOOTER LINE`
        : assistantAnswer;
      const { replyItems } = buildSourceReplyPayloadState({
        sessionKey: "agent:main:dispatch-owner",
        agentId: "main",
        payloads: [
          {
            text: toolCaption,
            mediaUrls: [pdfPath],
            idempotencyKey: "run-1:tool-source-reply:tc-1",
            sourceReplyFinal: true,
            toolAuthored: true,
            toolAuthoredForToolCallId: "tc-1",
          },
        ],
      });
      const hookSpy = hookEdit
        ? vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockReturnValue(
            createHookRunnerWithRegistry([
              {
                hookName: "before_message_write",
                handler: (event: unknown) => {
                  const message = asOptionalRecord(asOptionalRecord(event)?.message);
                  if (message?.role !== "assistant" || !Array.isArray(message.content)) {
                    return undefined;
                  }
                  return {
                    message: {
                      ...message,
                      content: message.content.map((block) => {
                        const record = asOptionalRecord(block);
                        return record?.type === "text" && typeof record.text === "string"
                          ? Object.assign({}, record, { text: `${record.text}\n\nFOOTER LINE` })
                          : block;
                      }),
                    },
                  };
                },
              },
            ]).runner,
          )
        : undefined;
      try {
        const turn = await runMediaTurn(state, assistantText(assistantAnswer), {
          payloads: [...replyItems, { text: assistantAnswer }],
        });
        expectSuccess(turn);
        expectDisplay(
          turn.messageAtFinal,
          displayedText(expectedAssistantText),
          displayedText(toolCaption),
          expect.objectContaining({
            type: "attachment",
            attachment: expect.objectContaining({
              kind: "document",
              label: "albaran.pdf",
              mimeType: "application/pdf",
            }),
          }),
        );
      } finally {
        hookSpy?.mockRestore();
      }
    }),
);

it.each([false, true])(
  "preserves a tool-authored PDF caption when the assistant repeats the caption above its own inline image (hookEdit: %s)",
  (hookEdit) =>
    withImage(async (state, { imagePath }) => {
      const pdfPath = path.join(state.workspaceDir, "receipt.pdf");
      await fs.writeFile(pdfPath, Buffer.from("%PDF-1.4\n%%EOF\n", "utf8"));
      const repeatedCaption = "Order confirmed.";
      const authoredReply = `${repeatedCaption}\n\nMEDIA:${imagePath}`;
      const { replyItems } = buildSourceReplyPayloadState({
        sessionKey: "agent:main:dispatch-owner",
        agentId: "main",
        payloads: [
          {
            text: repeatedCaption,
            mediaUrls: [pdfPath],
            idempotencyKey: "run-1:tool-source-reply:tc-repeat",
            sourceReplyFinal: true,
            toolAuthored: true,
            toolAuthoredForToolCallId: "tc-repeat",
          },
        ],
      });
      const hookSpy = hookEdit
        ? vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockReturnValue(
            createHookRunnerWithRegistry([
              {
                hookName: "before_message_write",
                handler: (event: unknown) => {
                  const message = asOptionalRecord(asOptionalRecord(event)?.message);
                  if (message?.role !== "assistant" || !Array.isArray(message.content)) {
                    return undefined;
                  }
                  return {
                    message: {
                      ...message,
                      content: message.content.map((block) => {
                        const record = asOptionalRecord(block);
                        return record?.type === "text" && typeof record.text === "string"
                          ? Object.assign({}, record, { text: `${record.text}\n\nFOOTER LINE` })
                          : block;
                      }),
                    },
                  };
                },
              },
            ]).runner,
          )
        : undefined;
      try {
        const turn = await runMediaTurn(state, assistantText(authoredReply), {
          payloads: [
            ...replyItems,
            {
              text: repeatedCaption,
              mediaUrls: [imagePath],
              attachments: [{ path: imagePath, mimeType: "image/png" }],
            },
          ],
        });
        expectSuccess(turn);
        expectDisplay(
          turn.messageAtFinal,
          displayedText(`${repeatedCaption}\n`),
          managedImage(),
          ...(hookEdit ? [displayedText("FOOTER LINE")] : []),
          displayedText(repeatedCaption),
          expect.objectContaining({
            type: "attachment",
            attachment: expect.objectContaining({
              kind: "document",
              label: "receipt.pdf",
              mimeType: "application/pdf",
            }),
          }),
        );
      } finally {
        hookSpy?.mockRestore();
      }
    }),
);

it.each([false, true])(
  "preserves an earlier steered assistant attachment caption alongside the terminal answer (hookEdit: %s)",
  (hookEdit) =>
    withImage(async (state, { imagePath }) => {
      const terminalText = "The exit is on the left.";
      const expectedTerminalText = hookEdit ? `${terminalText}\n\nFOOTER LINE` : terminalText;
      const hookSpy = hookEdit
        ? vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockReturnValue(
            createHookRunnerWithRegistry([
              {
                hookName: "before_message_write",
                handler: (event: unknown) => {
                  const message = asOptionalRecord(asOptionalRecord(event)?.message);
                  if (message?.role !== "assistant" || !Array.isArray(message.content)) {
                    return undefined;
                  }
                  return {
                    message: {
                      ...message,
                      content: message.content.map((block) => {
                        const record = asOptionalRecord(block);
                        return record?.type === "text" && typeof record.text === "string"
                          ? Object.assign({}, record, { text: `${record.text}\n\nFOOTER LINE` })
                          : block;
                      }),
                    },
                  };
                },
              },
            ]).runner,
          )
        : undefined;
      try {
        const turn = await runMediaTurn(state, assistantText(terminalText), {
          payloads: [
            setReplyPayloadMetadata(
              {
                text: "Floor plan.",
                mediaUrls: [imagePath],
                attachments: [{ path: imagePath, mimeType: "image/png" }],
              },
              { precedingInputAnswer: true, assistantMessageIndex: 1 },
            ),
            setReplyPayloadMetadata({ text: terminalText }, { assistantMessageIndex: 2 }),
          ],
        });
        expectSuccess(turn);
        expectDisplay(
          turn.messageAtFinal,
          displayedText(expectedTerminalText),
          displayedText("Floor plan."),
          managedImage(),
        );
      } finally {
        hookSpy?.mockRestore();
      }
    }),
);

it.each([false, true])(
  "preserves an earlier assistant occurrence caption across distinct assistantMessageIndex values (identicalCaption: %s)",
  (identicalCaption) =>
    withImage(async (state, { imagePath }) => {
      const secondImagePath = path.join(state.workspaceDir, "exit.png");
      await fs.writeFile(secondImagePath, createSolidPngBuffer(2, 2, { r: 0, g: 128, b: 255 }));
      const terminalCaption = identicalCaption ? "Floor plan." : "The exit is on the left.";
      const authoredTerminal = `${terminalCaption}\n\nMEDIA:${secondImagePath}`;
      const turn = await runMediaTurn(state, assistantText(authoredTerminal), {
        payloads: [
          setReplyPayloadMetadata(
            {
              text: "Floor plan.",
              mediaUrls: [imagePath],
              attachments: [{ path: imagePath, mimeType: "image/png" }],
            },
            { assistantMessageIndex: 1 },
          ),
          setReplyPayloadMetadata(
            {
              text: terminalCaption,
              mediaUrls: [secondImagePath],
              attachments: [{ path: secondImagePath, mimeType: "image/png" }],
            },
            { assistantMessageIndex: 2 },
          ),
        ],
      });
      expectSuccess(turn);
      const display = Array.isArray(turn.messageAtFinal?.openclawDisplayContent)
        ? turn.messageAtFinal.openclawDisplayContent.map(asOptionalRecord)
        : [];
      expect(display).toEqual([
        displayedText(`${terminalCaption}\n`),
        expect.objectContaining({
          type: "image",
          alt: "exit.png",
          mimeType: "image/png",
          artifactId: expect.any(String),
          url: expect.stringContaining("/api/chat/media/outgoing/"),
        }),
        displayedText("Floor plan."),
        expect.objectContaining({
          type: "image",
          alt: "image.png",
          mimeType: "image/png",
          artifactId: expect.any(String),
          url: expect.stringContaining("/api/chat/media/outgoing/"),
        }),
      ]);
      expect(display[1]?.artifactId).not.toBe(display[3]?.artifactId);
      expect(display[1]?.url).not.toBe(display[3]?.url);
    }),
);

it.each([false, true])(
  "preserves responseUsageLine and responsePrefix once on run-finalized media replies (hookEdit: %s)",
  (hookEdit) =>
    withImage(async (state, { imagePath }) => {
      const authored = `Caption.\n\nMEDIA:${imagePath}`;
      const usageLine = "Usage: 12 in / 3 out";
      const hookSpy = hookEdit
        ? vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockReturnValue(
            createHookRunnerWithRegistry([
              {
                hookName: "before_message_write",
                handler: (event: unknown) => {
                  const message = asOptionalRecord(asOptionalRecord(event)?.message);
                  if (message?.role !== "assistant" || !Array.isArray(message.content)) {
                    return undefined;
                  }
                  return {
                    message: {
                      ...message,
                      content: message.content.map((block) => {
                        const record = asOptionalRecord(block);
                        return record?.type === "text" && typeof record.text === "string"
                          ? Object.assign({}, record, { text: `${record.text}\n\nFOOTER LINE` })
                          : block;
                      }),
                    },
                  };
                },
              },
            ]).runner,
          )
        : undefined;
      try {
        const [payloadWithUsage] = appendUsageLine(
          [
            setReplyPayloadMetadata(
              {
                text: "[Agent] Caption.",
                mediaUrls: [imagePath],
                attachments: [{ path: imagePath, mimeType: "image/png" }],
              },
              { responsePrefix: "[Agent]" },
            ),
          ],
          usageLine,
        );
        assert(payloadWithUsage);
        const turn = await runMediaTurn(state, assistantText(authored), {
          payloads: [payloadWithUsage],
        });
        expectSuccess(turn);
        const display = Array.isArray(turn.messageAtFinal?.openclawDisplayContent)
          ? turn.messageAtFinal.openclawDisplayContent.map(asOptionalRecord)
          : [];
        if (hookEdit) {
          expect(display).toEqual([
            displayedText("[Agent] Caption.\n"),
            managedImage(),
            displayedText(`FOOTER LINE\n${usageLine}`),
          ]);
        } else {
          expect(display).toEqual([
            displayedText(`[Agent] Caption.\n${usageLine}`),
            managedImage(),
          ]);
        }
        const serialized = JSON.stringify(display);
        expect(serialized.match(/Usage: 12 in \/ 3 out/g)).toHaveLength(1);
        expect(serialized.match(/\[Agent\]/g)).toHaveLength(1);
      } finally {
        hookSpy?.mockRestore();
      }
    }),
);

it("preserves usage footer once when background session-event media runs through attachSessionEventReplyMedia", () =>
  withImage(async (state, { imagePath }) => {
    const { attachSessionEventReplyMedia } =
      await import("../../auto-reply/reply/session-event-media.js");
    const { runId, sessionKey, entry } = createTrackedDispatch();
    const sessionId = getRpcSourceIdentity(entry).sessionId;
    const authored = `Caption.\n\nMEDIA:${imagePath}`;
    const usageLine = "Usage: 12 in / 3 out";
    const cfg: OpenClawConfig = {
      agents: { entries: { main: { workspace: state.workspaceDir } } },
      plugins: { enabled: false },
    };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const storePath = (await loadSessionEntryAsync(sessionKey, { agentId: "main" })).storePath;
    const scope = { sessionKey, sessionId, storePath, agentId: "main" };
    const sessionEntry = { sessionId, lifecycleRevision: "initial", updatedAt: 1 };
    await replaceSessionEntry(scope, sessionEntry);
    const lifecycle = createEmbeddedAttemptTranscriptLifecycle({ runId, sessionId });
    await withOwnedSessionTranscriptWrites(
      {
        sessionTarget: scope,
        assertCommitAllowed: () => {},
        withTranscriptWrite: (operation) => lifecycle.withTranscriptWrite(operation),
      },
      async () => {
        const message = attachSessionTranscriptRunId(assistantText(authored), runId);
        expect(appendTranscriptMessageSync(scope, { eventId: "bg-msg", message })).toMatchObject({
          ok: true,
        });
        await publishTranscriptUpdate(scope, { message, messageId: "bg-msg", runId });
      },
    );

    const payloads = appendUsageLine(
      [
        {
          text: "Caption.",
          mediaUrls: [imagePath],
          attachments: [{ path: imagePath, mimeType: "image/png" }],
        },
      ],
      usageLine,
    );
    const warn = vi.fn();
    await attachSessionEventReplyMedia({
      cfg,
      agentId: "main",
      sessionKey,
      storePath,
      binding: { sessionId, lifecycleRevision: sessionEntry.lifecycleRevision },
      runId,
      payloads,
      requester: {
        Body: "background event",
        From: "webchat:user",
        To: "webchat:user",
        SessionKey: sessionKey,
      },
      permissionMode: undefined,
      warn,
      signal: new AbortController().signal,
      assertCurrent: () => {},
    });

    expect(warn).not.toHaveBeenCalled();
    const assistants = loadTranscriptEventsSync(scope)
      .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
      .filter((message) => message?.role === "assistant");
    expect(assistants).toHaveLength(1);
    const display = Array.isArray(assistants[0]?.openclawDisplayContent)
      ? assistants[0].openclawDisplayContent.map(asOptionalRecord)
      : [];
    expect(display).toEqual([displayedText(`Caption.\n${usageLine}`), managedImage()]);
    expect(JSON.stringify(display).match(/Usage: 12 in \/ 3 out/g)).toHaveLength(1);
  }));

it.each([
  { label: "distinct assistantMessageIndex", mode: "indexed" as const },
  { label: "unindexed later text-only terminal payload", mode: "unindexed" as const },
  { label: "mismatched committedMessageId without terminal payload", mode: "message-id" as const },
])(
  "keeps later text-only terminal answer visible when reply_payload_sending edits an earlier background image caption ($label)",
  ({ mode }) =>
    withImage(async (state, { imagePath }) => {
      const { attachSessionEventReplyMedia } =
        await import("../../auto-reply/reply/session-event-media.js");
      const { runReplyPayloadSendingHook } =
        await import("../../auto-reply/reply/reply-payload-sending-hook.js");
      const { runId, sessionKey, entry } = createTrackedDispatch();
      const sessionId = getRpcSourceIdentity(entry).sessionId;
      const cfg: OpenClawConfig = {
        agents: { entries: { main: { workspace: state.workspaceDir } } },
        plugins: { enabled: false },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const storePath = (await loadSessionEntryAsync(sessionKey, { agentId: "main" })).storePath;
      const scope = { sessionKey, sessionId, storePath, agentId: "main" };
      const sessionEntry = { sessionId, lifecycleRevision: "initial", updatedAt: 1 };
      await replaceSessionEntry(scope, sessionEntry);
      const lifecycle = createEmbeddedAttemptTranscriptLifecycle({ runId, sessionId });
      await withOwnedSessionTranscriptWrites(
        {
          sessionTarget: scope,
          assertCommitAllowed: () => {},
          withTranscriptWrite: (operation) => lifecycle.withTranscriptWrite(operation),
        },
        async () => {
          const earlierMessage = attachSessionTranscriptRunId(
            assistantText(`Floor plan.\n\nMEDIA:${imagePath}`),
            runId,
          );
          const terminalMessage = attachSessionTranscriptRunId(
            assistantText("The exit is on the left."),
            runId,
          );
          expect(
            appendTranscriptMessageSync(scope, { eventId: "bg-earlier", message: earlierMessage }),
          ).toMatchObject({ ok: true });
          expect(
            appendTranscriptMessageSync(scope, {
              eventId: "bg-terminal",
              message: terminalMessage,
            }),
          ).toMatchObject({ ok: true });
          await publishTranscriptUpdate(scope, {
            message: terminalMessage,
            messageId: "bg-terminal",
            runId,
          });
        },
      );

      const { runner } = createHookRunnerWithRegistry([
        {
          hookName: "reply_payload_sending",
          handler: (event: unknown) => {
            const payload = asOptionalRecord(asOptionalRecord(event)?.payload);
            return payload?.text === "Floor plan."
              ? { payload: { ...payload, text: "Edited floor plan." } }
              : undefined;
          },
        },
      ]);
      const earlierBase: ReplyPayload = setReplyPayloadMetadata(
        {
          text: "Floor plan.",
          mediaUrls: [imagePath],
          attachments: [{ path: imagePath, mimeType: "image/png" }],
        },
        mode === "indexed"
          ? { assistantMessageIndex: 0 }
          : mode === "message-id"
            ? { assistantTranscriptSource: { committedMessageId: "bg-earlier" } }
            : {},
      );
      const earlierHooked = await runReplyPayloadSendingHook(
        {
          payload: earlierBase,
          kind: "block",
          channel: "webchat",
          sessionKey,
          runId,
          context: { channelId: "webchat", sessionKey, runId },
        },
        runner,
      );
      assert(earlierHooked);
      const terminalPayload: ReplyPayload = setReplyPayloadMetadata(
        { text: "The exit is on the left." },
        mode === "indexed" ? { assistantMessageIndex: 1 } : {},
      );
      const payloads = mode === "message-id" ? [earlierHooked] : [earlierHooked, terminalPayload];
      const warn = vi.fn();
      await attachSessionEventReplyMedia({
        cfg,
        agentId: "main",
        sessionKey,
        storePath,
        binding: { sessionId, lifecycleRevision: sessionEntry.lifecycleRevision },
        runId,
        payloads,
        requester: {
          Body: "background event",
          From: "webchat:user",
          To: "webchat:user",
          SessionKey: sessionKey,
        },
        permissionMode: undefined,
        warn,
        signal: new AbortController().signal,
        assertCurrent: () => {},
      });

      expect(warn).not.toHaveBeenCalled();
      const assistants = loadTranscriptEventsSync(scope)
        .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
        .filter((message) => message?.role === "assistant");
      expect(assistants).toHaveLength(2);
      const terminalDisplay = Array.isArray(assistants[1]?.openclawDisplayContent)
        ? assistants[1].openclawDisplayContent.map(asOptionalRecord)
        : [];
      expect(terminalDisplay).toEqual([
        displayedText("The exit is on the left."),
        displayedText("Edited floor plan."),
        managedImage(),
      ]);
      expect(JSON.stringify(terminalDisplay)).not.toContain("Floor plan.");
    }),
);

it.each<MediaFinal & { name: string; payload?: Partial<ReplyPayload> }>([
  { name: "sensitive media", payload: { sensitiveMedia: true } },
  { name: "reasoning media", payload: { isReasoning: true } },
  { name: "tool-only source reply", options: { sourceReplyDeliveryMode: "message_tool_only" } },
  { name: "private completion", options: { privateCompletion: true } },
  { name: "internal session effects", options: { sessionEffects: "internal" } },
  { name: "external delivery", options: { deliver: true, channel: "telegram" } },
  { name: "incognito dispatch", incognito: true },
])("does not retain final $name through the WebChat projector", (scenario) =>
  withImage(async (state, { imagePath }) => {
    const { sessionKey, message } = await runFinalTurn(state, imagePath, {
      payloads: [{ text: "Completed", mediaUrls: [imagePath], ...scenario.payload }],
      options: scenario.options,
      incognito: scenario.incognito,
    });
    expect(message?.openclawDisplayContent).toBeUndefined();
    expect(await listManagedImageRecordEntries({ sessionKey })).toEqual([]);
  }),
);

it.each(["abort", "permission", "placement", "route"] as const)(
  "settles prepared final media after a %s change",
  (change) =>
    withImage(async (state, { imagePath }) => {
      const { result, sessionKey, message, messageAtFinal } = await runFinalTurn(state, imagePath, {
        changeAfterPreparation: change,
      });
      expect(result.terminalOutcome.status).toBe(change === "route" ? "ok" : "error");
      if (change === "abort") {
        expect(result.terminalOutcome).toMatchObject({ reason: "cancelled", stopReason: "rpc" });
      }
      if (change === "route") {
        expect(messageAtFinal?.openclawDisplayContent).toEqual(displayedImage());
        await storedImage(sessionKey);
      } else {
        expect(message?.openclawDisplayContent).toBeUndefined();
        expect(messageAtFinal?.openclawDisplayContent).toBeUndefined();
        expect(await listManagedImageRecordEntries({ sessionKey })).toEqual([]);
      }
    }),
);

it("settles committed media ownership even when the run aborts before publication", () =>
  withImage(async (state, { imagePath, png }) => {
    const { sessionKey, messageAtFinal } = await runFinalTurn(state, imagePath, {
      abortAfterCommit: true,
    });
    expect(messageAtFinal?.openclawDisplayContent).toEqual(displayedImage());
    await storedImage(sessionKey, png);
  }));

it("publishes a Markdown file-link ZIP as a managed download and retains the authored transcript", () =>
  withOpenClawTestState({ label: "agent-file-link" }, async (state) => {
    const zipPath = path.join(state.workspaceDir, "report.zip");
    const zip = Buffer.from("504b0506000000000000000000000000000000000000", "hex");
    await fs.mkdir(state.workspaceDir, { recursive: true });
    await fs.writeFile(zipPath, zip);
    const text = `[Download ZIP](${pathToFileURL(zipPath).href})`;
    const authored = assistantText(text);
    const turn = await runMediaTurn(state, authored, { payloads: [{ text }] });
    expectSuccess(turn);
    expect(turn.message?.content).toEqual(authored.content);
    const records = await listManagedImageRecordEntries({ sessionKey: turn.sessionKey });
    expect(records).toHaveLength(1);
    const record = records[0]?.record;
    assert(record);
    expect(await fs.readFile(resolveManagedImageOriginalPath(record))).toEqual(zip);
    await fs.unlink(zipPath);
    assert(Array.isArray(turn.messageAtFinal?.openclawDisplayContent));
    const block = turn.messageAtFinal.openclawDisplayContent
      .map(asOptionalRecord)
      .find((item) => item?.type === "attachment");
    const attachment = asOptionalRecord(block?.attachment);
    assert(typeof attachment?.artifactId === "string");
    await expect(
      resolveManagedOutgoingMediaArtifactDownload({
        sessionKey: turn.sessionKey,
        agentId: "main",
        artifactId: attachment.artifactId,
      }),
    ).resolves.toMatchObject({ mimeType: "application/zip", sizeBytes: zip.length });
    expect(JSON.stringify(turn.messageAtFinal?.openclawDisplayContent)).toContain(
      "/api/chat/media/outgoing/",
    );
    expect(JSON.stringify(turn.messageAtFinal?.openclawDisplayContent)).not.toContain("file://");
  }));
