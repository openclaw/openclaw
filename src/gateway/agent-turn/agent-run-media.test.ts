import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { observeParentSqlite } from "../../../test/helpers/sqlite-parent-observer.js";
import type { CliNativeReply, CliOutput } from "../../agents/cli-output-contracts.js";
import { createClaudeParser, joinJsonlFrames } from "../../agents/cli-output.test-helpers.js";
import { buildPreparedCliRunContext } from "../../agents/cli-runner.test-helpers.js";
import { resolveCliAssistantRows } from "../../agents/cli-runner/assistant-identity.js";
import { buildCliRunResult } from "../../agents/cli-runner/cli-run-settlement.js";
import {
  collectCliNativeReplies,
  persistCliAssistantTranscript,
} from "../../agents/cli-runner/cli-run-transcript.js";
import { prepareCliRunTerminalReply } from "../../agents/cli-runner/terminal-reply.js";
import { makeRunAgentAttemptParams } from "../../agents/command/attempt-execution.cli.test-support.js";
import { runAgentAttempt } from "../../agents/command/attempt-execution.js";
import type { AgentCommandGatewayIngressOpts } from "../../agents/command/types.js";
import { createEmbeddedAttemptTranscriptLifecycle } from "../../agents/embedded-agent-runner/run/attempt-transcript-lifecycle.js";
import { buildSourceReplyPayloadState } from "../../agents/embedded-agent-runner/run/source-reply-payloads.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../../agents/harness/hook-helpers.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import { getReplyPayloadMetadata, type ReplyPayload } from "../../auto-reply/reply-payload.js";
import { setRuntimeConfigSnapshot } from "../../config/io.js";
import {
  appendTranscriptMessageSync,
  loadTranscriptEventsSync,
  patchSessionEntryCore,
  publishTranscriptUpdate,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { rewritePreparedTranscriptMessageAtAnchor } from "../../config/sessions/session-message-rewrite.js";
import type { TranscriptEntryAnchor } from "../../config/sessions/transcript-entry-anchor.js";
import { withOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { AssistantMessage } from "../../llm/types.js";
import { normalizeMediaReferenceForComparison } from "../../media/media-reference-comparison.js";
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
import { projectChatDisplayMessages } from "../chat-display-projection.js";
import { resolveManagedImageOriginalPath } from "../managed-image-attachments.custody.js";
import {
  attachManagedOutgoingMediaToMessage,
  createManagedOutgoingMediaBlocks,
  prepareOutgoingMediaFromReplyPayload,
  resolveManagedOutgoingMediaArtifactDownload,
} from "../managed-image-attachments.js";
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
  cli?: {
    output: CliOutput;
    replies: CliNativeReply[];
    attachments?: ReplyPayload["attachments"];
    attachmentsByPart?: ReplyPayload["attachments"][];
    decorateTerminalMedia?: string;
  };
  committedMirror?: Record<string, unknown>;
  options?: Partial<AgentCommandGatewayIngressOpts>;
  incognito?: boolean;
  changeAfterPreparation?: "abort" | "permission" | "placement" | "route";
  abortAfterCommit?: boolean;
  rewriteCliSource?: "before-finalization" | "after-preparation";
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
  let payloadsAtFinal: ReplyPayload[] = [];
  let cliTerminalAnchor: TranscriptEntryAnchor | undefined;
  let predecoratedContent: Record<string, unknown>[] = [];
  const rewriteCliSource = async (anchor: TranscriptEntryAnchor) => {
    expect(
      await rewritePreparedTranscriptMessageAtAnchor(anchor, (message) => ({
        ...asOptionalRecord(message),
        content: [{ type: "text", text: "Revised answer" }],
      })),
    ).not.toBeNull();
  };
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
  if (final.abortAfterCommit || final.rewriteCliSource === "after-preparation") {
    const enrich = transcriptMedia.enrichAssistantTranscriptMediaForRun;
    vi.spyOn(transcriptMedia, "enrichAssistantTranscriptMediaForRun").mockImplementationOnce(
      async (params) => {
        if (final.rewriteCliSource === "after-preparation") {
          assert(params.source);
          await rewriteCliSource(params.source.anchor);
        }
        const rewritten = await enrich(params);
        if (final.abortAfterCommit) {
          controller.abort();
        }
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
    if (final.cli) {
      expect(result.payloads?.map(({ text }) => text)).toEqual(
        final.cli.output.textParts ?? [final.cli.output.text],
      );
    }
    if (final.rewriteCliSource === "before-finalization") {
      assert(cliTerminalAnchor);
      await rewriteCliSource(cliTerminalAnchor);
    }
    const statements = observeParentSqlite();
    payloadsAtFinal = final.payloads ?? result.payloads ?? [];
    if (final.cli) {
      for (const [index, payload] of payloadsAtFinal.entries()) {
        const attachments =
          final.cli.attachmentsByPart?.[index] ??
          (index === 0 ? final.cli.attachments : undefined);
        if (attachments) {
          payload.attachments = attachments;
        }
      }
    }
    try {
      await options.beforeTerminalDelivery?.({
        payloads: payloadsAtFinal,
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
    let cliResult: ReturnType<typeof buildCliRunResult> | undefined;
    try {
      await withOwnedSessionTranscriptWrites(
        {
          sessionTarget: scope,
          assertCommitAllowed: () => entry.input.abortSignal.throwIfAborted(),
          withTranscriptWrite: (operation) => lifecycle.withTranscriptWrite(operation),
        },
        async () => {
          if (final.cli) {
            const cliContext = buildPreparedCliRunContext({
              provider: "claude-cli",
              sessionTarget: scope,
              workspaceDir: state.workspaceDir,
              runId,
            });
            Object.assign(cliContext.params, {
              config: cfg,
              storePath: scope.storePath,
              persistAssistantTranscript: true,
              prepareAssistantTranscriptMessage: options.prepareAssistantTranscriptMessage,
            });
            const output = final.cli.output;
            const receipt = await persistCliAssistantTranscript({
              runParams: cliContext.params,
              ...resolveCliAssistantRows({
                output,
                cliSessionId: output.sessionId,
                nativeReplies: final.cli.replies,
                sourceReplyWasDelivered: false,
              }),
              modelId: cliContext.modelId,
              stopReason: "stop",
            });
            cliTerminalAnchor = receipt.terminalAnchor;
            if (final.cli.decorateTerminalMedia) {
              const mediaUrls = [final.cli.decorateTerminalMedia];
              predecoratedContent = await createManagedOutgoingMediaBlocks({
                sessionKey,
                agentId: scope.agentId,
                localRoots: [state.workspaceDir],
                items: prepareOutgoingMediaFromReplyPayload({ mediaUrls }),
              });
              const rewritten = await transcriptMedia.enrichAssistantTranscriptMediaForRun({
                scope,
                runId,
                expectedLifecycleRevision: sessionEntry.lifecycleRevision,
                content: predecoratedContent,
                mediaBySource: new Map([
                  [normalizeMediaReferenceForComparison(mediaUrls[0]!), predecoratedContent],
                ]),
                mediaUrls,
              });
              assert(rewritten);
              expect(rewritten.messageId).toBe(cliTerminalAnchor?.entryId);
              expect(
                await attachManagedOutgoingMediaToMessage({
                  messageId: rewritten.messageId,
                  blocks: predecoratedContent,
                }),
              ).toBe(true);
              await fs.unlink(final.cli.decorateTerminalMedia);
            }
            cliResult = buildCliRunResult({
              context: cliContext,
              output,
              preparedReply: prepareCliRunTerminalReply(cliContext, output),
              assistantTranscriptOwned: receipt.owned,
              assistantTranscriptIdempotencyKey: receipt.idempotencyKey,
              assistantTranscriptSources: receipt.sources,
              usedHistoryPrompt: false,
              userTurnHandled: true,
              sessionBindingDisabled: true,
              preparedContextAgentMeta: {},
            });
            return;
          }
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
    return (
      cliResult ?? { payloads: [], meta: { durationMs: 0, terminalReply: { disposition: "empty" } } }
    );
  });
  const readMessage = () =>
    asOptionalRecord(
      loadTranscriptEventsSync(transcriptScope)
        .map(asOptionalRecord)
        .find((candidate) => candidate?.type === "message" && candidate.id === "progress")?.message,
    );
  const readMessages = () =>
    loadTranscriptEventsSync(transcriptScope).flatMap((event) => {
      const row = asOptionalRecord(event);
      const message = asOptionalRecord(row?.message);
      return row?.type === "message" && message ? [{ id: row.id, message }] : [];
    });
  let messagesAtFinal: ReturnType<typeof readMessages> = [];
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
          messagesAtFinal = readMessages();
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
    messages: readMessages(),
    messagesAtFinal,
    payloadsAtFinal,
    predecoratedContent,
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

it.each([
  "commentary",
  "multiple finals",
  "final only",
  "tool media",
  "decorated tool media",
  "unkeyed terminal",
] as const)(
  "keeps native CLI %s media on its committed source rows through finalization",
  (scenario) =>
    withImage(async (state, { imagePath }) => {
      const { imagePath: secondImage } = await writeMediaImage(state, "second.png");
      const { imagePath: hookImage } = await writeMediaImage(state, "hook.png");
      const native = (
        externalId: string,
        text: string,
        phase: CliNativeReply["phase"],
      ): CliNativeReply => ({
        externalId,
        text,
        phase,
        cliSessionId: "native",
        timestamp: 1,
      });
      const hasToolMedia = scenario === "tool media" || scenario === "decorated tool media";
      const commentary = native("progress", `Checking\nMEDIA:${imagePath}`, "commentary");
      const first = native("first", `First answer\nMEDIA:${imagePath}`, "final_answer");
      const last = native(
        "last",
        scenario === "multiple finals"
          ? `Last answer\nMEDIA:${secondImage}`
          : scenario === "final only" || hasToolMedia || scenario === "unkeyed terminal"
            ? `Done\nMEDIA:${imagePath}`
            : "Done",
        "final_answer",
      );
      const rows =
        scenario === "multiple finals"
          ? [commentary, first, last]
          : scenario === "commentary" || scenario === "unkeyed terminal"
            ? [commentary, last]
            : [last];
      const replies = scenario === "unkeyed terminal" ? [commentary] : rows;
      const textParts =
        scenario === "multiple finals"
          ? [`${commentary.text}\n\n${first.text}`, last.text]
          : undefined;
      const output: CliOutput = {
        text: textParts?.join("\n") ?? rows.map(({ text }) => text).join("\n\n"),
        textParts,
        rawFinalText: last.text,
        replySources: {
          parts:
            scenario === "multiple finals"
              ? [
                  { nativeReplyIds: [first.externalId], primaryNativeReplyId: first.externalId },
                  { nativeReplyIds: [last.externalId], primaryNativeReplyId: last.externalId },
                ]
              : [
                  scenario === "unkeyed terminal"
                    ? { unkeyed: true }
                    : { nativeReplyIds: [last.externalId], primaryNativeReplyId: last.externalId },
                ],
          currentPartIndex: scenario === "multiple finals" ? 1 : 0,
        },
        ...(scenario === "unkeyed terminal"
          ? { pendingNativeText: last.text }
          : { finalNativeReplyId: last.externalId }),
        sessionId: "native",
        ...(hasToolMedia ? { toolMediaUrls: [imagePath, secondImage] } : {}),
      };
      vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockReturnValue(
        createHookRunnerWithRegistry([
          {
            hookName: "before_message_write",
            handler: (event: unknown) => {
              const message = asOptionalRecord(asOptionalRecord(event)?.message);
              const block = Array.isArray(message?.content)
                ? asOptionalRecord(message.content[0])
                : undefined;
              if (typeof block?.text === "string") {
                block.text += `\nMEDIA:${hookImage}`;
              }
            },
          },
        ]).runner,
      );
      const preparation = hasToolMedia
        ? vi.spyOn(replyMedia, "prepareWebchatReplyMediaForDisplay")
        : undefined;
      const turn = await runMediaTurn(state, assistantText(), {
        cli: {
          output,
          replies,
          ...(scenario === "decorated tool media" ? { decorateTerminalMedia: imagePath } : {}),
        },
        ...(scenario === "unkeyed terminal"
          ? { options: { suppressPromptPersistence: true } }
          : {}),
      });
      expectSuccess(turn);
      const records = await listManagedImageRecordEntries({ sessionKey: turn.sessionKey });
      const counts =
        scenario === "multiple finals"
          ? [1, 1, 1]
          : scenario === "commentary"
            ? [1, 0]
            : scenario === "unkeyed terminal"
              ? [1, 1]
              : [hasToolMedia ? 2 : 1];
      expect(records).toHaveLength(counts.reduce((sum, count) => sum + count, 0));
      if (preparation) {
        expect(preparation).toHaveBeenCalledTimes(1);
      }
      if (scenario === "decorated tool media") {
        expect(turn.predecoratedContent).toHaveLength(1);
        expect(turn.messagesAtFinal[0]?.message.openclawDisplayContent).toEqual(
          expect.arrayContaining(turn.predecoratedContent),
        );
      }
      expect(turn.messages).toHaveLength(rows.length);
      if (scenario === "unkeyed terminal") {
        expect(getReplyPayloadMetadata(turn.payloadsAtFinal[0]!)?.assistantTranscriptSource).toEqual({
          committedMessageId: turn.messages.at(-1)?.id,
        });
      }
      for (const [index, reply] of rows.entries()) {
        const row = turn.messages[index]!;
        expect(row.message).toMatchObject({
          content: [{ type: "text", text: `${reply.text}\nMEDIA:${hookImage}` }],
        });
        if (scenario === "unkeyed terminal" && reply === last) {
          expect(asOptionalRecord(row.message["__openclaw"])?.externalId).toBeUndefined();
        } else {
          expect(row.message["__openclaw"]).toMatchObject({
            importedFrom: "claude-cli",
            externalId: reply.externalId,
          });
        }
        const atFinal = turn.messagesAtFinal.find(({ id }) => id === row.id);
        expect(atFinal?.message.content).toEqual(row.message.content);
        expect(records.filter(({ record }) => record.messageId === row.id)).toHaveLength(
          counts[index]!,
        );
        if (reply.phase === "final_answer") {
          if (counts[index]) {
            expectDisplay(atFinal?.message, managedImage());
          } else {
            expect(atFinal?.message.openclawDisplayContent).toBeUndefined();
          }
        }
      }
      const messages = turn.messages.map(({ message }) => message);
      const imageCount = (includeCommentaryFallbacks: boolean) =>
        projectChatDisplayMessages(messages, { includeCommentaryFallbacks })
          .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
          .filter((block: unknown) => asOptionalRecord(block)?.type === "image").length;
      expect(imageCount(true)).toBe(records.length);
      expect(imageCount(false)).toBe(
        scenario === "commentary"
          ? 0
          : scenario === "final only" || scenario === "unkeyed terminal"
            ? 1
            : 2,
      );
    }),
);

it("uses the committed aggregate fallback without native events", () =>
  withImage(async (state, { imagePath }) => {
    const turn = await runMediaTurn(state, assistantText(), {
      cli: { output: { text: `Done\nMEDIA:${imagePath}` }, replies: [] },
    });
    expectSuccess(turn);
    expect(turn.messagesAtFinal).toHaveLength(1);
    const row = turn.messagesAtFinal[0]!;
    expect(getReplyPayloadMetadata(turn.payloadsAtFinal[0]!)?.assistantTranscriptSource).toEqual({
      committedMessageId: row.id,
    });
    expect(asOptionalRecord(row.message["__openclaw"])?.externalId).toBeUndefined();
    expectDisplay(row.message, managedImage());
    const records = await listManagedImageRecordEntries({ sessionKey: turn.sessionKey });
    expect(records).toHaveLength(1);
    expect(records[0]?.record.messageId).toBe(row.id);
  }));

it("keeps held results with the same clip bound to their own flags and descriptors", () =>
  withOpenClawTestState({ label: "cli-held-media-owners" }, async (state) => {
    await fs.mkdir(state.workspaceDir, { recursive: true });
    const clip = path.join(state.workspaceDir, "clip.wav");
    const wav = Buffer.from(
      "524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000",
      "hex",
    );
    await fs.writeFile(clip, wav);
    const context = buildPreparedCliRunContext();
    const native = collectCliNativeReplies(context.params, context.modelId);
    const parser = createClaudeParser(native.callbacks);
    const texts = [`First\nMEDIA:${clip}\n[[audio_as_voice]]`, `Second\nMEDIA:${clip}`];
    for (const [index, text] of texts.entries()) {
      parser.push(
        joinJsonlFrames(
          ...(index === 0
            ? [
                {
                  type: "assistant",
                  session_id: "native",
                  uuid: "reply-0-prefix",
                  message: {
                    id: "response-0",
                    role: "assistant",
                    stop_reason: null,
                    content: [{ type: "text", text: "First section." }],
                  },
                },
              ]
            : []),
          {
            type: "assistant",
            session_id: "native",
            uuid: `reply-${index}`,
            message: {
              id: `response-${index}`,
              role: "assistant",
              stop_reason: "end_turn",
              content: [{ type: "text", text }],
            },
          },
          { type: "result", subtype: "success", result: text, openclaw_interim_result: true },
          "",
        ),
      );
    }
    parser.push(joinJsonlFrames({ type: "result", subtype: "success", result: texts[1] }));
    parser.finish();
    const output = parser.getOutput();
    assert(output);
    const turn = await runMediaTurn(state, assistantText(), {
      cli: {
        output: { ...output, toolTrustedLocalMedia: true },
        replies: [...native.replies.values()],
        attachmentsByPart: [
          [{ name: "first-voice.wav", mimeType: "audio/wav", trustedLocalMedia: true }],
          [{ name: "second-file.wav", mimeType: "audio/wav", trustedLocalMedia: true }],
        ],
      },
    });
    expectSuccess(turn);
    expect(turn.messagesAtFinal).toHaveLength(3);
    const [prefix, ...answers] = turn.messagesAtFinal;
    expect(prefix?.message["__openclaw"]).toMatchObject({ externalId: "reply-0-prefix" });
    expect(prefix?.message.openclawDisplayContent).toBeUndefined();
    const records = await listManagedImageRecordEntries({ sessionKey: turn.sessionKey });
    expect(records).toHaveLength(2);
    for (const [index, row] of answers.entries()) {
      expect(row.message["__openclaw"]).toMatchObject({ externalId: `reply-${index}` });
      const blocks = row.message.openclawDisplayContent;
      assert(Array.isArray(blocks));
      const audio = blocks.map(asOptionalRecord).filter((block) => block?.type === "audio");
      expect(audio).toHaveLength(1);
      expect(audio[0]?.isVoiceNote === true).toBe(index === 0);
      const filename = index === 0 ? "first-voice.wav" : "second-file.wav";
      expect(audio[0]?.fileName).toBe(filename);
      const owned = records.filter(({ record }) => record.messageId === row.id);
      expect(owned).toHaveLength(1);
      expect(owned[0]?.record.original.filename).toBe(filename);
      expect(await fs.readFile(resolveManagedImageOriginalPath(owned[0]!.record))).toEqual(wav);
    }
    expect(getReplyPayloadMetadata(turn.payloadsAtFinal[0]!)?.assistantTranscriptSource).toEqual({
      committedMessageId: answers[0]?.id,
      committedMessageIds: [prefix?.id, answers[0]?.id],
    });
    expect(getReplyPayloadMetadata(turn.payloadsAtFinal[1]!)?.assistantTranscriptSource).toEqual({
      committedMessageId: answers[1]?.id,
    });
  }));

it("keeps secondary native and independent tool media when the primary append is blocked", () =>
  withImage(async (state, { imagePath }) => {
    const { imagePath: secondImage } = await writeMediaImage(state, "second.png");
    const replies = [
      { id: "first", text: `First\nMEDIA:${imagePath}` },
      { id: "second", text: `Second\nMEDIA:${secondImage}` },
      { id: "blocked", text: "Blocked primary" },
    ];
    const context = buildPreparedCliRunContext();
    const native = collectCliNativeReplies(context.params, context.modelId);
    const parser = createClaudeParser(native.callbacks);
    parser.push(
      joinJsonlFrames(
        ...replies.map(({ id, text }) => ({
          type: "assistant",
          session_id: "native",
          uuid: id,
          message: {
            id: "response",
            role: "assistant",
            stop_reason: id === "blocked" ? "end_turn" : null,
            content: [{ type: "text", text }],
          },
        })),
        {
          type: "result",
          subtype: "success",
          result: replies.map(({ text }) => text).join("\n\n"),
        },
      ),
    );
    parser.finish();
    const output = parser.getOutput();
    assert(output);
    vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockReturnValue(
      createHookRunnerWithRegistry([
        {
          hookName: "before_message_write",
          handler: (event: unknown) => {
            const message = asOptionalRecord(asOptionalRecord(event)?.message);
            return asOptionalRecord(message?.["__openclaw"])?.externalId === "blocked"
              ? { block: true }
              : undefined;
          },
        },
      ]).runner,
    );
    const turn = await runMediaTurn(state, assistantText(), {
      cli: {
        output: { ...output, toolMediaUrls: [imagePath] },
        replies: [...native.replies.values()],
      },
    });
    expectSuccess(turn);
    expect(turn.messagesAtFinal).toHaveLength(2);
    const records = await listManagedImageRecordEntries({ sessionKey: turn.sessionKey });
    expect(records).toHaveLength(3);
    for (const [index, row] of turn.messagesAtFinal.entries()) {
      expect(row.message["__openclaw"]).toMatchObject({ externalId: replies[index]!.id });
      expect(row.message.content).toEqual([{ type: "text", text: replies[index]!.text }]);
      expectDisplay(row.message, managedImage());
      const display = row.message.openclawDisplayContent;
      assert(Array.isArray(display));
      const images = display.map(asOptionalRecord).filter((block) => block?.type === "image");
      const labels = index === 0 ? ["image.png"] : ["second.png", "image.png"];
      expect(images.map((block) => block?.alt)).toEqual(labels);
      const owned = records.filter(({ record }) => record.messageId === row.id);
      expect(owned).toHaveLength(labels.length);
      expect(owned.map(({ record }) => record.alt)).toEqual(expect.arrayContaining(labels));
    }
    const metadata = getReplyPayloadMetadata(turn.payloadsAtFinal[0]!);
    expect(metadata?.assistantTranscriptIdempotencyKey).toBeUndefined();
    expect(metadata?.assistantTranscriptSource).toEqual({
      committedMessageIds: turn.messagesAtFinal.map(({ id }) => id),
    });
  }));

it("withholds result ownership when delayed native completion is ambiguous", () =>
  withOpenClawTestState({ label: "cli-ambiguous-media-owner" }, async (state) => {
    const context = buildPreparedCliRunContext();
    const native = collectCliNativeReplies(context.params, context.modelId);
    const parser = createClaudeParser(native.callbacks);
    parser.push(
      joinJsonlFrames(
        {
          type: "assistant",
          session_id: "native",
          uuid: "first",
          message: {
            id: "first",
            content: [{ type: "text", text: "Earlier" }],
            stop_reason: "end_turn",
          },
        },
        {
          type: "assistant",
          session_id: "native",
          uuid: "second",
          message: {
            id: "second",
            content: [{ type: "text", text: "Later" }],
            stop_reason: "end_turn",
          },
        },
        { type: "result", subtype: "success", result: "Earlier" },
      ),
    );
    parser.finish();
    const output = parser.getOutput();
    assert(output);
    expect(output.replySources?.parts).toEqual([null]);
    const turn = await runMediaTurn(state, assistantText(), {
      cli: { output, replies: [...native.replies.values()] },
    });
    expectSuccess(turn);
    expect(turn.messages.map(({ message }) => message.content)).toEqual([
      [{ type: "text", text: "Earlier" }],
      [{ type: "text", text: "Later" }],
    ]);
    for (const payload of turn.payloadsAtFinal) {
      expect(getReplyPayloadMetadata(payload)?.assistantTranscriptSource).toBeUndefined();
    }
  }));

it("preserves normalized CLI voice flags and positional attachment ownership", () =>
  withImage(async (state, { imagePath }) => {
    const voicePath = path.join(state.workspaceDir, "voice.wav");
    const wav = Buffer.from(
      "524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000",
      "hex",
    );
    await fs.writeFile(voicePath, wav);
    const text = `Done\nMEDIA:${imagePath}\n[[audio_as_voice]]`;
    const preparation = vi.spyOn(replyMedia, "prepareWebchatReplyMediaForDisplay");
    const turn = await runMediaTurn(state, assistantText(), {
      cli: {
        output: {
          text,
          finalNativeReplyId: "answer",
          sessionId: "native",
          replySources: {
            parts: [{ nativeReplyIds: ["answer"], primaryNativeReplyId: "answer" }],
            currentPartIndex: 0,
          },
          toolMediaUrls: [voicePath],
          toolTrustedLocalMedia: true,
        },
        replies: [
          {
            externalId: "answer",
            cliSessionId: "native",
            phase: "final_answer",
            text,
            timestamp: 1,
          },
        ],
        attachments: [{ name: "spoken-summary.wav", mimeType: "audio/wav" }],
      },
    });
    expectSuccess(turn);
    expect(preparation).toHaveBeenCalledTimes(1);
    expect(turn.messagesAtFinal).toHaveLength(1);
    const row = turn.messagesAtFinal[0]!;
    expectDisplay(
      row.message,
      expect.objectContaining({ type: "image", alt: "image.png" }),
      expect.objectContaining({
        type: "audio",
        isVoiceNote: true,
        fileName: "spoken-summary.wav",
        artifactId: expect.any(String),
      }),
    );
    const records = await listManagedImageRecordEntries({ sessionKey: turn.sessionKey });
    expect(records).toHaveLength(2);
    expect(records.every(({ record }) => record.messageId === row.id)).toBe(true);
    const voice = records.find(({ record }) => record.original.filename === "spoken-summary.wav");
    assert(voice);
    expect(await fs.readFile(resolveManagedImageOriginalPath(voice.record))).toEqual(wav);
  }));

it.each(["before-finalization", "after-preparation"] as const)(
  "preserves a CLI source rewrite %s without retaining stale media",
  (rewriteCliSource) =>
    withImage(async (state, { imagePath }) => {
      const text = `Done\nMEDIA:${imagePath}`;
      const turn = await runMediaTurn(state, assistantText(), {
        cli: {
          output: {
            text,
            finalNativeReplyId: "answer",
            sessionId: "native",
            replySources: {
              parts: [{ nativeReplyIds: ["answer"], primaryNativeReplyId: "answer" }],
              currentPartIndex: 0,
            },
          },
          replies: [
            {
              externalId: "answer",
              cliSessionId: "native",
              phase: "final_answer",
              text,
              timestamp: 1,
            },
          ],
        },
        rewriteCliSource,
      });
      if (rewriteCliSource === "before-finalization") {
        expectSuccess(turn);
      } else {
        expect(turn.result.terminalOutcome.status).toBe("error");
      }
      expect(turn.messages).toHaveLength(1);
      expect(turn.messages[0]?.message.content).toEqual([{ type: "text", text: "Revised answer" }]);
      expect(turn.messages[0]?.message.openclawDisplayContent).toBeUndefined();
      expect(await listManagedImageRecordEntries({ sessionKey: turn.sessionKey })).toEqual([]);
    }),
);
