import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.js";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import type { SessionsForkResult } from "../../../packages/gateway-protocol/src/schema/sessions.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import {
  enqueueFollowupRun,
  getFollowupQueueDepth,
  type FollowupRun,
} from "../../auto-reply/reply/queue.js";
import { createQueueTestRun } from "../../auto-reply/reply/queue.test-helpers.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { waitForSessionTranscriptIndexReconcile } from "../../config/sessions/session-transcript-reconcile.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { linkOpenClawIdUserProfile } from "../../state/user-profile-openclaw-id.worker.js";
import { cleanupSessionStateForTest } from "../../test-utils/session-state-cleanup.js";
import {
  setOpenClawIdMemberAccountLookup,
  setOpenClawIdTunnelPrincipalLookup,
} from "../openclaw-id/tunnel-principal.js";
import {
  cfg,
  expectCutFailure,
  expectCutReply,
  holdLifecycle,
  installHarness,
  invokeHandler as invoke,
  messageCutContext as context,
  restrictedOperator,
  sessionKey,
  sourceSessionId,
} from "./sessions-rewind.handler.test-support.js";
import type { GatewayClient } from "./types.js";

const mocks = vi.hoisted(() => ({ readMediaBuffer: vi.fn(), upstreamFork: vi.fn() }));

// mock-isolation: Queued sources stay idle while this boundary cuts history and settles work.
vi.mock("../../auto-reply/reply/queue/drain.js", () => ({
  clearFollowupDrainCallback: vi.fn(),
  dropAbortedFollowups: () => {
    throw new Error("Unexpected followup drain");
  },
  rememberFollowupDrainCallback: () => {
    throw new Error("Unexpected followup drain");
  },
}));
vi.mock("../../auto-reply/reply/queue/delivery-context.js", async (importOriginal) => {
  const unexpectedOverflow = () => {
    throw new Error("Unexpected queue overflow");
  };
  return {
    ...(await importOriginal<typeof import("../../auto-reply/reply/queue/delivery-context.js")>()),
    resolveFollowupAuthorizationKey: unexpectedOverflow,
    resolveFollowupDeliveryStorageKey: unexpectedOverflow,
  };
});
vi.mock("../../agents/model-thinking-default.js", () => ({
  resolveThinkingSelection: () => {
    throw new Error("Unexpected model selection refresh");
  },
}));
vi.mock("../../auto-reply/thinking.js", async () => {
  const { normalizeThinkLevel } = await import("../../auto-reply/thinking.shared.js");
  return { normalizeThinkLevel };
});

vi.mock("../../media/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../media/store.js")>();
  return { ...actual, readMediaBuffer: mocks.readMediaBuffer };
});

import { resolveSessionStorePathCore } from "../../config/sessions.js";
import {
  appendTranscriptEvent,
  appendTranscriptMessage,
  patchSessionEntryCore,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import {
  readSessionEntryReadOnlyInWorker,
  readSessionEntrySummariesInWorker,
} from "../../config/sessions/session-entry-read-runtime.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import {
  captureSessionTarget,
  type SessionTarget,
} from "../../sessions/session-controller.lifecycle.js";
import {
  bindSessionControllerSource,
  beginSessionControllerSourceInjection,
} from "../../sessions/session-controller.mailbox.js";
import { isRpcSourceRegistered } from "../../sessions/session-controller.rpc-sources.js";
import {
  cancelCapturedSessionControllerSource,
  captureSessionControllerStop,
} from "../../sessions/session-controller.stop.js";
import { listSessionStateEventsSince } from "../../sessions/session-state-events.js";
import { upsertSessionUpstreamLink } from "../../sessions/session-upstream-links.js";
import { buildPersistedUserTurnMessage } from "../../sessions/user-turn-transcript.message.js";
import { registerChatAbortController } from "../chat-abort.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import { claimRpcSourceForTest, createRpcSourceForTest } from "../test-helpers.rpc-source.js";
import { activePlacement } from "../worker-environments/placement-suite.test-support.js";

const tempDirs = createTempDirTracker();
const storedImageId = "stored-image.png";
const canonicalImageId = "canonical-image.png";
const storedImagePath = `/state/media/inbound/${storedImageId}`;
const storedImageData = Buffer.from("stored-image");
const canonicalImageData = Buffer.from("canonical-image");
const documentId = "report.pdf";
const documentData = Buffer.from("%PDF-1.4\nproof");
const sourceScope = { agentId: "main", sessionKey };
const transcriptScope = { ...sourceScope, sessionId: sourceSessionId };
const imageAttachment = {
  mimeType: "image/png",
  data: storedImageData.toString("base64"),
};
const editorReply = {
  editorText: "edit me",
  editorAttachments: [
    { mimeType: "image/png", data: "aW1hZ2U=" },
    imageAttachment,
    { mimeType: "image/png", data: canonicalImageData.toString("base64") },
    { mimeType: "application/pdf", data: documentData.toString("base64"), fileName: "report.pdf" },
  ],
};

function editorWarningClient(client?: Parameters<typeof gatewayConnect>[1]): GatewayClient {
  return {
    connect: {
      ...gatewayConnect(["operator.admin"], client),
      caps: [GATEWAY_CLIENT_CAPS.SESSION_EDITOR_ATTACHMENT_WARNINGS],
    },
  };
}

async function appendEditorMessage(
  files: Array<{ name: string; bytes: Buffer }>,
  images = 0,
  text = "Keep my notes",
) {
  const { readMediaBuffer, saveMediaBuffer } =
    await vi.importActual<typeof import("../../media/store.js")>("../../media/store.js");
  mocks.readMediaBuffer.mockImplementation(readMediaBuffer);
  const media = await Promise.all(
    files.map(async ({ name, bytes }) => {
      const contentType = name.endsWith(".png")
        ? "image/png"
        : name.endsWith(".mp4")
          ? "video/mp4"
          : "application/pdf";
      const saved = await saveMediaBuffer(bytes, contentType, "inbound", bytes.length, name);
      return { url: `media://inbound/${saved.id}`, contentType, fileName: name };
    }),
  );
  await appendTranscriptMessage(transcriptScope, {
    eventId: "editor-entry",
    parentId: "assistant-entry",
    message: {
      role: "user",
      content: [
        { type: "text", text },
        ...Array.from({ length: images }, (_, index) => ({
          type: "image",
          mimeType: "image/png",
          data: Buffer.from([index]).toString("base64"),
        })),
      ],
      __openclaw: { media },
    },
  });
  await waitForSessionTranscriptIndexReconcile({ agentId: "main" });
}

function sourceStore() {
  return resolveSessionStorePathCore(undefined, { agentId: "main" });
}

function readEntry(key = sessionKey) {
  return readSessionEntryReadOnlyInWorker({ agentId: "main", sessionKey: key });
}

function entries() {
  return readSessionEntrySummariesInWorker({ agentId: "main", storePath: sourceStore() });
}

function invalid(respond: ReturnType<typeof vi.fn>, message: string) {
  expectCutFailure(respond, {
    code: ErrorCodes.INVALID_REQUEST,
    message: expect.stringContaining(message),
  });
}

function expectReplyFields(respond: ReturnType<typeof vi.fn>, fields: Record<string, unknown>) {
  expectCutReply(respond, expect.objectContaining(fields));
}

function sourceTarget() {
  return captureSessionTarget({
    ...sourceScope,
    storeScope: sourceStore(),
    incarnation: sourceSessionId,
  });
}

beforeEach(async () => {
  mocks.readMediaBuffer.mockReset().mockImplementation(async (id: string) => {
    if (id !== storedImageId && id !== canonicalImageId && id !== documentId) {
      throw new Error(`missing media: ${id}`);
    }
    const buffer =
      id === documentId
        ? documentData
        : id === canonicalImageId
          ? canonicalImageData
          : storedImageData;
    return {
      id,
      path: `/state/media/inbound/${id}`,
      buffer,
      size: buffer.byteLength,
    };
  });
  setActivePluginRegistry(createEmptyPluginRegistry());
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("openclaw-rewind-handler-"));
  setRuntimeConfigSnapshot(cfg);
  await upsertSessionEntryCore(sourceScope, { sessionId: sourceSessionId, updatedAt: Date.now() });
  await appendTranscriptEvent(transcriptScope, {
    type: "session",
    id: sourceSessionId,
    version: 3,
  });
  for (const [eventId, parentId, message] of [
    [
      "user-entry",
      null,
      {
        role: "user",
        content: [
          { type: "text", text: "edit me" },
          { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
        ],
        __openclaw: {
          media: [
            { path: storedImagePath, contentType: "image/png" },
            { path: storedImagePath, contentType: "image/png" },
            { path: `${storedImagePath}.missing`, contentType: "image/png" },
            ...[
              `media://inbound/${canonicalImageId}`,
              "media://inbound/%63anonical-image.png",
              `media://outbound/${storedImageId}`,
              "media://inbound/nested%2Fimage.png",
              `media://inbound/${storedImageId}?query=1`,
              "https://example.test/stored-image.png",
              "file:///tmp/stored-image.png",
            ].map((url) => ({ url, contentType: "image/png" })),
            {
              url: `media://inbound/${documentId}`,
              contentType: "application/pdf",
              fileName: "report.pdf",
            },
          ],
        },
      },
    ],
    ["assistant-entry", "user-entry", { role: "assistant", content: "answer" }],
    ["off-path-entry", null, { role: "user", content: "inactive" }],
  ] as const) {
    await appendTranscriptMessage(transcriptScope, { eventId, parentId, message });
  }
  await appendTranscriptEvent(transcriptScope, {
    type: "leaf",
    id: "active-leaf",
    parentId: "off-path-entry",
    targetId: "assistant-entry",
  });
  await waitForSessionTranscriptIndexReconcile({ agentId: "main" });
});

afterEach(async () => {
  clearQueuedSessionWork(sourceTarget());

  try {
    for (const stateDir of tempDirs.dirs) {
      await cleanupSessionStateForTest({ stateDir });
    }
    resetPluginRuntimeStateForTest();
    clearRuntimeConfigSnapshot();
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabaseForTest();
    tempDirs.cleanup();
  } finally {
    vi.unstubAllEnvs();
  }
});

type QueuedSessionWork = ReturnType<typeof enqueueSessionWork>;

function clearQueuedSessionWork(target: SessionTarget | undefined): void {
  if (target) {
    cancelCapturedSessionControllerSource(
      captureSessionControllerStop({ targets: [target], includeActive: false }),
      { cause: "rpc" },
    );
  }
}

function enqueueSessionWork(label: string) {
  const followup = createQueueTestRun(
    {
      prompt: `${label} follow-up`,
      turnAdoptionLifecycle: { admission: "cancel-only", onAdopted: () => {}, onSettled: vi.fn() },
    },
    transcriptScope,
  );
  const registration = registerSource(`queued-${label}`);
  followup.abortSignal = registration.controller.signal;
  bindSessionControllerSource(registration.entry.input, followup);
  enqueue(followup);
  return { followup, rpcSource: registration.entry };
}

function enqueue(run: FollowupRun, key = sessionKey) {
  expect(enqueueFollowupRun(key, run, { mode: "followup" }, "none", undefined, false)).toBe(true);
  return run;
}

function registerSource(runId: string) {
  const registration = registerChatAbortController({
    target: sourceTarget(),
    runId,
    sessionId: sourceSessionId,
    sessionKey,
    agentId: "main",
    kind: "chat-send",
    timeoutMs: 10_000,
  });
  if (!registration.registered) {
    throw new Error("Source registration failed");
  }
  return registration;
}

function expectSessionWorkQueued(work: QueuedSessionWork): void {
  expect(isRpcSourceRegistered(work.rpcSource)).toBe(true);
  expect(getFollowupQueueDepth(sessionKey)).toBe(1);
  expect(work.followup.controllerInput?.abortSignal.aborted).toBe(false);
  expect(work.followup.turnAdoptionLifecycle?.onSettled).not.toHaveBeenCalled();
}

async function expectSessionWorkCleared(work: QueuedSessionWork): Promise<void> {
  expect(getFollowupQueueDepth(sessionKey)).toBe(0);
  expect(work.followup.controllerInput?.abortSignal.aborted).toBe(true);
  await work.followup.controllerInput?.settlement.promise;
  expect(isRpcSourceRegistered(work.rpcSource)).toBe(false);
  expect(work.followup.turnAdoptionLifecycle?.onSettled).toHaveBeenCalledOnce();
}

async function archiveSourceSession(storePath?: string): Promise<void> {
  const entry = await patchSessionEntryCore({ ...sourceScope, storePath }, () => ({
    archivedAt: Date.now(),
  }));
  expectDefined(entry, "source session");
}

describe("session message-cut methods", () => {
  it.each([
    ["sessions.rewind", "user-entry", "unavailable"],
    ["sessions.branches.switch", "off-path-entry", "available"],
  ] as const)("clears displaced run usage on %s", async (method, id, state) => {
    await patchSessionEntryCore(sourceScope, () => ({
      usageReport: { state },
      ...(state === "available" ? { inputTokens: 120, cacheRead: 50 } : {}),
    }));
    expect((await readEntry())?.usageReport).toEqual({ state });
    expectCutReply(await invoke(method, id), expect.any(Object));
    const entry = expectDefined(await readEntry(), "selected session");
    expect(entry.usageReport).toBeUndefined();
    expect(entry.inputTokens).toBeUndefined();
    expect(entry.cacheRead).toBeUndefined();
  });

  it("rejects a disallowed agent fork without restricting existing-session rewind", async () => {
    const { options } = await restrictedOperator(
      "restricted-fork-creator@example.com",
      "guest-only",
    );
    using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };

    const fork = await invoke("sessions.fork", "user-entry", options);
    expectCutFailure(fork, {
      code: ErrorCodes.FORBIDDEN,
      message: expect.stringContaining('agent "main"'),
    });
    expect(await entries()).toHaveLength(1);

    const rewind = await invoke("sessions.rewind", "user-entry", options);
    expectCutReply(rewind, expect.any(Object));
  });

  it.each([false, true])(
    "stamps a required sandbox on a session fork created by a restricted operator (OpenClaw ID=%s)",
    async (member) => {
      const { profile, options } = await restrictedOperator(
        "sandbox-required-fork-creator@example.com",
        "main",
        "required",
      );
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      if (member) {
        const config = options.context.getRuntimeConfig();
        delete config.gateway!.roles!.default;
        config.gateway!.openclawId = { enabled: true };
        setRuntimeConfigSnapshot(config);
        const principal = {
          kind: "member" as const,
          peerKey: "iroh:guest",
          accountId: "guest",
          role: "guest",
        };
        linkOpenClawIdUserProfile(
          { profileId: profile.id, accountId: principal.accountId, email: null },
          {},
        );
        setOpenClawIdMemberAccountLookup((accountId) => accountId === principal.accountId);
        options.client.internal = { openclawIdPrincipal: principal };
        setOpenClawIdTunnelPrincipalLookup(() => principal);
        onTestFinished(() => {
          setOpenClawIdTunnelPrincipalLookup(undefined);
          setOpenClawIdMemberAccountLookup(undefined);
        });
      }

      const fork = await invoke("sessions.fork", "user-entry", options);
      const forkKey = (fork.mock.calls[0]?.[1] as { sessionKey?: string } | undefined)?.sessionKey;

      expectReplyFields(fork, { sessionKey: expect.any(String) });
      expect(await readEntry(forkKey ?? "")).toMatchObject({
        createdActor: { type: "human", id: profile.id },
        sandbox: "required",
      });
      expect(await readEntry()).not.toHaveProperty("sandbox");
    },
  );

  it("returns an empty branch list for a not-yet-materialized session", async () => {
    const respond = await invoke("sessions.branches.list", undefined, {
      params: { sessionKey: "agent:main:never-materialized" },
    });
    expectCutReply(respond, { branches: [] });
  });

  it.each([
    { method: "sessions.rewind" as const, entryId: "user-entry", activeLeaf: undefined },
    {
      method: "sessions.branches.switch" as const,
      entryId: "off-path-entry",
      activeLeaf: "off-path-entry",
    },
  ])(
    "allows $method on an idle active remote-exec placement without moving the worker",
    async ({ method, entryId, activeLeaf }) => {
      const placement = activePlacement(sourceSessionId, {
        agentId: "main",
        sessionKey,
        executionMode: "remote-exec",
      });
      const placementService = {
        getMany: vi.fn(
          (sessionIds: readonly string[]) =>
            new Map(
              sessionIds.includes(placement.sessionId) ? [[placement.sessionId, placement]] : [],
            ),
        ),
        retireSessionPlacement: vi.fn(),
      };
      const requestContext = {
        ...context(),
        workerSessionPlacementService: placementService as never,
      };
      const respond = await invoke(method, entryId, { context: requestContext });

      expectCutReply(respond, method === "sessions.rewind" ? editorReply : {});
      expect(placementService.retireSessionPlacement).not.toHaveBeenCalled();
      expect(placement).toMatchObject({
        state: "active",
        executionMode: "remote-exec",
        generation: 2,
        environmentId: `environment:${sourceSessionId}`,
        activeOwnerEpoch: 3,
        turnClaim: null,
      });
      expect(expectDefined(await readEntry(), "placed session entry").sessionId).toBe(
        sourceSessionId,
      );
      if (activeLeaf) {
        const listed = await invoke("sessions.branches.list", undefined, {
          context: requestContext,
        });
        expectCutReply(listed, {
          branches: expect.arrayContaining([
            expect.objectContaining({ leafEntryId: activeLeaf, active: true }),
          ]),
        });
      }
    },
  );

  it("settles a committed rewind after authority revocation", async () => {
    const work = enqueueSessionWork("rewind");
    expectSessionWorkQueued(work);
    let current = true;
    const readMedia = expectDefined(mocks.readMediaBuffer.getMockImplementation(), "media reader");
    mocks.readMediaBuffer.mockImplementation(async (id: string) => {
      const result = await readMedia(id);
      expect((await readEntry())?.sessionId).not.toBe(sourceSessionId);
      current = false;
      return result;
    });
    const respond = await invoke("sessions.rewind", "user-entry", {
      sessionMutationCommitGuard: () => {
        if (!current) {
          throw new Error("rewind authority revoked after commit");
        }
      },
    });

    expectReplyFields(respond, { editorText: "edit me" });
    await expectSessionWorkCleared(work);
  });

  it("rewinds research's global session without clearing main's shared lane", async () => {
    const key = "global";
    const target = { agentId: "research", sessionKey: key, sessionId: "research-rewind" };
    await upsertSessionEntryCore(target, { sessionId: target.sessionId, updatedAt: 1 });
    await appendTranscriptMessage(target, {
      eventId: "research-user",
      message: { role: "user", content: "research question" },
      parentId: null,
    });
    const main = enqueue(
      createQueueTestRun(
        { prompt: "main queued work" },
        { agentId: "main", sessionKey: key, sessionId: "main-rewind" },
      ),
      key,
    );
    const research = enqueue(createQueueTestRun({ prompt: "research queued work" }, target), key);
    try {
      const respond = await invoke("sessions.rewind", "research-user", {
        params: { sessionKey: key, agentId: target.agentId, entryId: "research-user" },
        context: {
          ...context(),
          getRuntimeConfig: () => ({ agents: { entries: { main: {}, research: {} } } }),
        },
      });
      expectCutReply(respond, { editorText: "research question" });
      expect(main.controllerInput?.abortSignal.aborted).toBe(false);
      expect(research.controllerInput?.abortSignal.aborted).toBe(true);
    } finally {
      clearQueuedSessionWork(main.controllerInput?.mailbox.owner.target);
      clearQueuedSessionWork(research.controllerInput?.mailbox.owner.target);
    }
  });

  it("preserves queued work until a valid branch switch commits", async () => {
    const work = enqueueSessionWork("rejected branch switch");
    expectSessionWorkQueued(work);

    const respond = await invoke("sessions.branches.switch", "missing");

    invalid(respond, "branch entry not found");
    expectSessionWorkQueued(work);
    expectCutReply(await invoke("sessions.branches.switch", "off-path-entry"), {});
    await expectSessionWorkCleared(work);
  });

  it("refuses rewind while pending input owns an in-flight native injection", async () => {
    const registration = registerSource("injecting-rewind");
    const source = registration.entry;
    const settled = vi.fn();
    void source.input.settlement.promise.then(settled);
    const injection = beginSessionControllerSourceInjection(source.input);
    try {
      expect(await injection.admit()).toBe(true);
      const respond = await invoke("sessions.rewind", "user-entry");
      expectCutFailure(respond, {
        code: ErrorCodes.UNAVAILABLE,
        message: "Rewind is unavailable while the agent is working.",
      });
      expect(source.input.abortSignal.aborted).toBe(false);
      expect(isRpcSourceRegistered(source)).toBe(true);
      expect(settled).not.toHaveBeenCalled();
    } finally {
      injection.finish(false);
      registration.cleanup();
      await source.input.settlement.promise;
    }
  });

  it("restores a 6 MiB recording in browser editors without widening ordinary audio or native app limits", async () => {
    const { readMediaBuffer, saveMediaBuffer } =
      await vi.importActual<typeof import("../../media/store.js")>("../../media/store.js");
    mocks.readMediaBuffer.mockImplementation(readMediaBuffer);
    const bytes = Buffer.alloc(6 * 1024 * 1024);
    bytes.write("RIFF");
    bytes.writeUInt32LE(bytes.length - 8, 4);
    bytes.write("WAVEfmt ", 8);
    const store = async (name: string) => {
      const saved = await saveMediaBuffer(bytes, "audio/wav", "inbound", bytes.length, name);
      return { url: `media://inbound/${saved.id}`, contentType: "audio/wav", fileName: name };
    };
    await appendTranscriptMessage(transcriptScope, {
      eventId: "long-recording",
      parentId: "assistant-entry",
      message: buildPersistedUserTurnMessage({
        text: "",
        media: [{ ...(await store("long.wav")), nativeAudio: true }, await store("ordinary.wav")],
      }),
    });
    await waitForSessionTranscriptIndexReconcile({ agentId: "main" });
    const native = await invoke("sessions.fork", "long-recording", {
      client: editorWarningClient({ id: "openclaw-ios", mode: "ui", platform: "iOS" }),
    });
    expectReplyFields(native, { editorAttachmentsIncomplete: true });
    expect(native.mock.calls[0]?.[1]).not.toHaveProperty("editorAttachments");
    for (const method of ["sessions.fork", "sessions.rewind"] as const) {
      const reply = await invoke(method, "long-recording", {
        client: { ...editorWarningClient(), browserOrigin: { origin: "http://localhost" } },
      });
      const payload = reply.mock.calls[0]?.[1] as SessionsForkResult;
      expect(payload.editorAttachmentsIncomplete).toBe(true);
      expect(payload.editorAttachments?.map((file) => [file.type, file.fileName])).toEqual([
        ["native-audio", "long.wav"],
      ]);
      expect(Buffer.from(payload.editorAttachments?.[0]?.data ?? "", "base64").equals(bytes)).toBe(
        true,
      );
    }
  });

  it("restores both WAV uploads when their total exceeds the native audio limit", async () => {
    const { readMediaBuffer, saveMediaBuffer } =
      await vi.importActual<typeof import("../../media/store.js")>("../../media/store.js");
    mocks.readMediaBuffer.mockImplementation(readMediaBuffer);
    const files = [9, 8].map((size) => Buffer.alloc(size * 1024 * 1024, size));
    const media = await Promise.all(
      files.map(async (bytes, index) => {
        const fileName = `part-${index}.wav`;
        const saved = await saveMediaBuffer(bytes, "audio/wav", "inbound", bytes.length, fileName);
        return {
          url: `media://inbound/${saved.id}`,
          contentType: "audio/wav",
          fileName,
          origin: "file" as const,
        };
      }),
    );
    await appendTranscriptMessage(transcriptScope, {
      eventId: "uploaded-audio",
      parentId: "assistant-entry",
      message: buildPersistedUserTurnMessage({ text: "Listen", media }),
    });
    await waitForSessionTranscriptIndexReconcile({ agentId: "main" });
    const reply = await invoke("sessions.rewind", "uploaded-audio", {
      client: { ...editorWarningClient(), browserOrigin: { origin: "http://localhost" } },
    });
    const payload = reply.mock.calls[0]?.[1] as SessionsForkResult;
    expect(payload.editorAttachmentsIncomplete).not.toBe(true);
    expect(payload.editorAttachments?.map((file) => file.fileName)).toEqual([
      "part-0.wav",
      "part-1.wav",
    ]);
    for (const [index, bytes] of files.entries()) {
      expect(
        Buffer.from(payload.editorAttachments?.[index]?.data ?? "", "base64").equals(bytes),
      ).toBe(true);
    }
  });

  it("preserves recording intent but not display captions through fork and rewind", async () => {
    const { readMediaBuffer, saveMediaBuffer } =
      await vi.importActual<typeof import("../../media/store.js")>("../../media/store.js");
    mocks.readMediaBuffer.mockImplementation(readMediaBuffer);
    const data = "UklGRigAAABXQVZFZm10IBAAAAABAAEAgD4AAAB9AAACABAAZGF0YQQAAAABAAIA";
    const bytes = Buffer.from(data, "base64");
    const mimeType = "audio/wav";
    const fileName = "recording.wav";
    const storeWav = async () => {
      const saved = await saveMediaBuffer(bytes, mimeType, "inbound", bytes.length, fileName);
      return { url: `media://inbound/${saved.id}`, contentType: mimeType, fileName };
    };
    const recordingRevision = "at-capture";
    const message = buildPersistedUserTurnMessage({
      text: "",
      media: [
        { ...(await storeWav()), nativeAudio: true, audioCaption: "Display only" },
        await storeWav(),
        { ...(await storeWav()), nativeAudio: true, audioUpload: true, origin: "file" },
      ],
    });
    message["__openclaw"] = { ...message["__openclaw"], chatSendRuntime: { recordingRevision } };
    await appendTranscriptMessage(transcriptScope, {
      eventId: "recording-entry",
      parentId: "assistant-entry",
      message,
    });
    await waitForSessionTranscriptIndexReconcile({ agentId: "main" });
    const wav = { mimeType, fileName, data };
    for (const method of ["sessions.fork", "sessions.rewind"] as const) {
      const reply = await invoke(method, "recording-entry", { client: editorWarningClient() });
      expectCutReply(reply, {
        ...(method === "sessions.fork" ? { sessionKey: expect.any(String) } : {}),
        editorAttachments: [
          { ...wav, type: "native-audio", recordingRevision },
          wav,
          { ...wav, origin: "file" },
        ],
      });
    }
  });

  it.each([{ send: "never", receive: "ask" }, undefined] as const)(
    "forks with an independent copy of communication preferences %j",
    async (communication) => {
      if (communication) {
        await patchSessionEntryCore(sourceScope, () => ({ communication }));
      }
      const fork = await invoke("sessions.fork", "user-entry");
      expectReplyFields(fork, { sessionKey: expect.any(String) });
      const forkKey = (fork.mock.calls[0]?.[1] as { sessionKey?: string } | undefined)?.sessionKey;
      const source = await readEntry();
      const forkEntry = await readEntry(forkKey ?? "");
      expect(forkEntry).toBeDefined();
      expect(source?.communication).toEqual(communication);
      expect(forkEntry?.communication).toEqual(communication);
      if (communication) {
        expect(forkEntry?.communication).not.toBe(source?.communication);
      }
    },
  );

  it("restores editor text and deduplicated inbound media for rewind and fork", async () => {
    await patchSessionEntryCore(sourceScope, () => ({
      sandboxMode: "off",
      usageReport: { state: "unavailable" },
      nativeRuntimeConsent: "native-fixture",
    }));
    const profileId = "profile-fork-creator";
    const fork = await invoke("sessions.fork", "user-entry", {
      client: {
        connect: { scopes: ["operator.write"] },
        authenticatedUserProfile: {
          profileId,
          displayName: "Fork Operator",
          hasAvatar: false,
          updatedAt: 1,
        },
      } as GatewayClient,
    });
    expectReplyFields(fork, { ...editorReply, sessionKey: expect.any(String) });
    expect(fork.mock.calls[0]?.[1]).not.toHaveProperty("editorAttachmentsIncomplete");
    expect(mocks.readMediaBuffer).toHaveBeenCalledTimes(4);
    expect(mocks.readMediaBuffer).toHaveBeenCalledWith(
      storedImageId,
      "inbound",
      expect.any(Number),
    );
    expect(mocks.readMediaBuffer).toHaveBeenCalledWith(
      canonicalImageId,
      "inbound",
      expect.any(Number),
    );
    const forkKey = (fork.mock.calls[0]?.[1] as { sessionKey?: string } | undefined)?.sessionKey;
    expect(forkKey).toBeTruthy();
    const forkEntry = await readEntry(forkKey ?? "");
    expect(forkEntry).not.toHaveProperty("usageReport");
    expect((await readEntry())?.usageReport).toEqual({ state: "unavailable" });
    expect(forkEntry).not.toHaveProperty("sandboxMode");
    expect(forkEntry).not.toHaveProperty("nativeRuntimeConsent");
    expect(forkEntry).toMatchObject({
      createdVia: "operator",
      createdActor: { type: "human", id: profileId },
      createdAt: expect.any(Number),
    });
    expect((await listSessionStateEventsSince(forkKey ?? "", "main", 0, 20)).events).toContainEqual(
      expect.objectContaining({ kind: "created", actorType: "human", actorId: profileId }),
    );

    const rewind = await invoke("sessions.rewind", "user-entry");
    expectCutReply(rewind, editorReply);
    expect(rewind.mock.calls[0]?.[1]).not.toHaveProperty("editorAttachmentsIncomplete");
    expect(mocks.readMediaBuffer).toHaveBeenCalledTimes(8);
    expect((await readEntry())?.sandboxMode).toBe("off");
    expect((await entries()).map((row) => row.sessionKey).toSorted()).toEqual(
      [sessionKey, forkKey ?? ""].toSorted(),
    );
  });

  it.each(["sessions.fork", "sessions.rewind"] as const)(
    "%s reports skipped media only to a client that accepts editor warnings",
    async (method) => {
      const respond = await invoke(method, "user-entry", { client: editorWarningClient() });
      expectReplyFields(respond, { ...editorReply, editorAttachmentsIncomplete: true });
    },
  );

  it.each([
    { mediaMaxMb: 8, videoMiB: 6, videoFirst: true, fits: true },
    { mediaMaxMb: 3, videoMiB: 4, videoFirst: true, fits: true },
    { mediaMaxMb: 20, videoMiB: 16, videoFirst: true, fits: false },
    { mediaMaxMb: 20, videoMiB: 16, videoFirst: false, fits: false },
  ])(
    "restores stored video and PDF within the frame budget ($mediaMaxMb MiB upload limit, video first: $videoFirst)",
    async ({ mediaMaxMb, videoMiB, videoFirst, fits }) => {
      const video = { name: "clip.mp4", bytes: Buffer.alloc(videoMiB * 1024 * 1024) };
      video.bytes.write("ftypisom", 4);
      const pdf = { name: "brief.pdf", bytes: Buffer.alloc(2688 * 1024, 65) };
      await appendEditorMessage(videoFirst ? [video, pdf] : [pdf, video]);
      const client = editorWarningClient();
      client.connect.caps?.push(GATEWAY_CLIENT_CAPS.SESSION_EDITOR_INLINE_VIDEO);
      const reply = await invoke("sessions.rewind", "editor-entry", {
        client,
        context: context({ agents: { ...cfg.agents, defaults: { mediaMaxMb } } }),
      });
      const payload = reply.mock.calls[0]?.[1] as SessionsForkResult;
      const expected = fits ? [video, pdf] : [pdf];
      expect(Boolean(payload.editorAttachmentsIncomplete)).toBe(!fits);
      expect(payload.editorAttachments?.map((file) => file.fileName)).toEqual(
        expected.map((file) => file.name),
      );
      for (const [index, file] of expected.entries()) {
        const restored = payload.editorAttachments?.[index];
        expect(
          restored && "data" in restored && Buffer.from(restored.data, "base64").equals(file.bytes),
        ).toBe(true);
      }
    },
  );

  it.each([
    ["sessions.fork", editorWarningClient()],
    ["sessions.rewind", editorWarningClient({ id: "openclaw-ios", mode: "ui", platform: "iOS" })],
    ["sessions.fork", editorWarningClient({ id: "openclaw-android", mode: "ui" })],
  ] as const)(
    "%s restores a historical PDF and ten inline images after upload limits change",
    async (method, client) => {
      const bytes = Buffer.alloc(9 * 1024 * 1024, 65);
      await appendEditorMessage([{ name: "notes.pdf", bytes }], 10);
      const respond = await invoke(method, "editor-entry", {
        client,
        context: context({ agents: { ...cfg.agents, defaults: { mediaMaxMb: 3 } } }),
      });
      expectReplyFields(respond, { editorText: "Keep my notes" });
      const payload = respond.mock.calls[0]![1] as SessionsForkResult;
      expect(payload).not.toHaveProperty("editorAttachmentsIncomplete");
      expect(payload.editorAttachments).toHaveLength(11);
      const pdf = expectDefined(payload.editorAttachments?.at(-1), "restored PDF");
      expect(pdf.fileName).toBe("notes.pdf");
      expect(Buffer.from(pdf.data, "base64").equals(bytes)).toBe(true);
    },
  );

  it("reports images truncated during transcript projection", async () => {
    await appendEditorMessage([], 11);
    const respond = await invoke("sessions.rewind", "editor-entry", {
      client: editorWarningClient(),
    });
    expectReplyFields(respond, { editorAttachmentsIncomplete: true });
    expect((respond.mock.calls[0]![1] as SessionsForkResult).editorAttachments).toHaveLength(10);
  });

  it.each([
    ["openclaw-ios", 4],
    ["openclaw-android", 8],
  ] as const)("returns the PDF the %s composer can restore", async (id, survivorMiB) => {
    await appendEditorMessage([
      { name: "archive.pdf", bytes: Buffer.alloc(9 * 1024 * 1024) },
      { name: "notes.pdf", bytes: Buffer.alloc(survivorMiB * 1024 * 1024) },
    ]);
    const respond = await invoke("sessions.fork", "editor-entry", {
      client: { connect: gatewayConnect(["operator.admin"], { id, mode: "ui" }) },
    });
    const payload = respond.mock.calls[0]![1] as SessionsForkResult;
    expect(payload.editorAttachments?.map((a) => a.fileName)).toEqual(["notes.pdf"]);
  });

  it("uses browser limits for a 5 MiB image and 12 MiB PDF in the Mac dashboard", async () => {
    const bytes = Buffer.alloc(5 * 1024 * 1024);
    const document = Buffer.alloc(12 * 1024 * 1024, 65);
    await appendEditorMessage([
      { name: "lake.png", bytes },
      { name: "notes.pdf", bytes: document },
    ]);
    const client = editorWarningClient({ id: "openclaw-macos", mode: "ui", platform: "darwin" });
    const native = await invoke("sessions.fork", "editor-entry", { client });
    expectReplyFields(native, { editorAttachmentsIncomplete: true });
    expect(native.mock.calls[0]![1]).not.toHaveProperty("editorAttachments");

    const dashboard = await invoke("sessions.fork", "editor-entry", {
      client: { ...client, browserOrigin: { origin: "http://localhost" } },
    });
    const payload = dashboard.mock.calls[0]![1] as SessionsForkResult;
    expect(payload).not.toHaveProperty("editorAttachmentsIncomplete");
    const image = expectDefined(payload.editorAttachments?.[0], "restored image");
    expect(Buffer.from(image.data, "base64").equals(bytes)).toBe(true);
    const pdf = expectDefined(payload.editorAttachments?.[1], "restored PDF");
    expect(Buffer.from(pdf.data, "base64").equals(document)).toBe(true);
  });

  it("keeps the stored image bound when restoring a document of the same size", async () => {
    const bytes = Buffer.alloc(5 * 1024 * 1024 + 1);
    await appendEditorMessage([
      { name: "notes.pdf", bytes },
      { name: "large.png", bytes },
    ]);
    const normal = await invoke("sessions.rewind", "editor-entry", {
      client: editorWarningClient(),
    });
    expectReplyFields(normal, { editorAttachmentsIncomplete: true });
    expect(
      (normal.mock.calls[0]![1] as SessionsForkResult).editorAttachments?.map((a) => a.fileName),
    ).toEqual(["notes.pdf"]);
  });

  it.each([
    { recipient: "web", documentMiB: [18], retained: [], frameMiB: 25 },
    {
      recipient: "legacy Apple",
      documentMiB: [4, 4, 3],
      retained: ['part "1".pdf', 'part "2".pdf'],
      frameMiB: 16,
    },
  ])(
    "charges the escaped prompt and metadata to the $recipient reply",
    async ({ recipient, documentMiB, retained, frameMiB }) => {
      const text = "\u0000".repeat(512 * 1024);
      await appendEditorMessage(
        [
          ...documentMiB.map((size, i) => ({
            name: `part "${i + 1}".pdf`,
            bytes: Buffer.alloc(size * 1024 * 1024),
          })),
          { name: "small.pdf", bytes: Buffer.from("ok") },
        ],
        0,
        text,
      );
      const client =
        recipient === "web"
          ? editorWarningClient()
          : {
              connect: gatewayConnect(["operator.admin"], {
                id: "openclaw-ios",
                mode: "ui",
                platform: "iPadOS 26.6",
              }),
            };
      const respond = await invoke("sessions.fork", "editor-entry", { client });
      const payload = respond.mock.calls[0]![1] as SessionsForkResult;
      expect(payload.editorText === text).toBe(true);
      expect(payload.editorAttachments?.map((a) => a.fileName)).toEqual([...retained, "small.pdf"]);
      expect(payload.editorAttachmentsIncomplete).toBe(recipient === "web" ? true : undefined);
      expect(
        Buffer.byteLength(
          JSON.stringify({ type: "res", id: "sessions.fork-request", ok: true, payload }),
        ),
      ).toBeLessThanOrEqual(frameMiB * 1024 * 1024);
    },
  );

  it("rechecks archived state after waiting for the session lifecycle lock", async () => {
    const storePath = sourceStore();
    const { release, settled: archiving } = await holdLifecycle(storePath, sourceSessionId, () =>
      archiveSourceSession(storePath),
    );

    const rewinding = invoke("sessions.rewind", "user-entry");
    release();
    await archiving;

    const respond = await rewinding;
    expectCutFailure(respond, {
      code: ErrorCodes.INVALID_REQUEST,
      message: "Rewind is unavailable for archived sessions.",
    });
  });

  it("returns a typed validation error for a missing message", async () => {
    invalid(await invoke("sessions.rewind", "missing"), "message entry not found");
  });

  it.each([
    ["sessions.fork", "Fork", false],
    ["sessions.rewind", "Rewind", false],
    ["sessions.branches.switch", "Branch switch", false],
    ["sessions.fork", "Fork", true],
    ["sessions.rewind", "Rewind", true],
    ["sessions.branches.switch", "Branch switch", true],
  ] as const)(
    "rejects %s (%s) while its admitted producer has started=%s",
    async (method, label, executionStarted) => {
      const source = createRpcSourceForTest(
        {},
        {
          ...transcriptScope,
          storeScope: sourceStore(),
        },
      );
      const release = await claimRpcSourceForTest(source, { executionStarted });
      const respond = await invoke(
        method,
        method === "sessions.branches.switch" ? "off-path-entry" : "user-entry",
      );
      release();

      expectCutFailure(respond, {
        code: ErrorCodes.UNAVAILABLE,
        message: `${label} is unavailable while the agent is working.`,
      });
    },
  );
});

function installUpstreamForkHarness(
  executionEnvironment?: "host-only",
  contract: "dual" | "legacy" | "v2" = "v2",
): void {
  const sessionFork = { upstreamKinds: ["codex-app-server" as const], fork: mocks.upstreamFork };
  const environment = executionEnvironment ? { executionEnvironment } : {};
  installHarness({
    ...(contract !== "v2" && { ...environment, sessionFork }),
    ...(contract !== "legacy" && { sessionForkV2: { ...environment, ...sessionFork } }),
  });
}

function expectExternalOwner(respond: ReturnType<typeof vi.fn>) {
  expectCutFailure(respond, {
    code: ErrorCodes.INVALID_REQUEST,
    message: expect.stringContaining("external agent harness"),
  });
}

describe("upstream session message-cut methods", () => {
  beforeEach(() => {
    mocks.upstreamFork.mockReset();
    expect(
      upsertSessionUpstreamLink({
        agentId: "main",
        catalogId: "codex",
        hostId: "gateway:local",
        marker: { turnId: "turn-2", userMessageCount: 1 },
        sessionKey,
        threadId: "thread-source",
        upstreamKind: "codex-app-server",
        upstreamRef: { connectionFingerprint: "fingerprint", threadId: "thread-source" },
      }),
    ).toBe(true);
  });
  it("lists empty branches for externally owned conversations", async () => {
    const listed = await invoke("sessions.branches.list");
    expectCutReply(listed, { branches: [] });
  });

  it.each(["sessions.rewind", "sessions.branches.switch"] as const)(
    "rejects %s for upstream-linked sessions even with a fork-capable harness",
    async (method) => {
      installUpstreamForkHarness();
      expectExternalOwner(await invoke(method));
      expect(mocks.upstreamFork).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["dual", "created", undefined],
    ["v2", "created", undefined],
    ["v2", "upstream-unavailable", ErrorCodes.UNAVAILABLE],
    ["v2", "drift-mismatch", ErrorCodes.INVALID_REQUEST],
  ] as const)(
    "settles %s upstream fork %s and expires write authority",
    async (contract, outcome, code) => {
      installUpstreamForkHarness(undefined, contract);
      let retainedAssertCurrent: (() => void) | undefined;
      const message =
        outcome === "upstream-unavailable"
          ? "Codex is offline. Try again."
          : "boundary failed: drift-mismatch";
      const result =
        outcome === "created"
          ? { status: "created", key: "agent:main:dashboard:forked", editorText: "edit me" }
          : { status: "failed", code: outcome, message };
      mocks.upstreamFork.mockImplementation(
        async ({ assertCurrent }: { assertCurrent: () => void }) => {
          assertCurrent();
          retainedAssertCurrent = assertCurrent;
          return result;
        },
      );
      const entryCount = (await entries()).length;
      const respond = await invoke("sessions.fork");
      if (outcome === "created") {
        expectCutReply(respond, {
          editorText: "edit me",
          sessionKey: "agent:main:dashboard:forked",
        });
      } else {
        expectCutFailure(respond, { code, details: { reason: outcome }, message });
        expect(await entries()).toHaveLength(entryCount);
      }
      expect(mocks.upstreamFork).toHaveBeenCalledWith(
        expect.objectContaining({
          source: expect.objectContaining({ entryId: "user-entry", sessionKey }),
          targetKey: expect.stringMatching(/^agent:main:dashboard:/),
          upstream: expect.objectContaining({
            catalogId: "codex",
            hostId: "gateway:local",
            kind: "codex-app-server",
            threadId: "thread-source",
          }),
        }),
      );
      const nativeWrites = vi.fn();
      expect(() => {
        expectDefined(retainedAssertCurrent, "retained native-write authority")();
        nativeWrites();
      }).toThrow("Session initialization source is closed");
      expect(nativeWrites).not.toHaveBeenCalled();
    },
  );

  it("forks while other sessions are created during upstream preparation", async () => {
    installUpstreamForkHarness();
    mocks.upstreamFork.mockImplementation(
      async ({ assertCurrent }: { assertCurrent: () => void }) => {
        for (let index = 0; index < 129; index++) {
          await upsertSessionEntryCore(
            { agentId: "main", sessionKey: `agent:main:other-${index}` },
            { sessionId: `other-${index}`, updatedAt: 1 },
          );
        }
        assertCurrent();
        return { status: "created", key: "agent:main:dashboard:forked", editorText: "edit me" };
      },
    );
    expectCutReply(await invoke("sessions.fork"), {
      sessionKey: "agent:main:dashboard:forked",
      editorText: "edit me",
    });
    expect(await readEntry()).toMatchObject({ sessionId: sourceSessionId });
  });

  it.each([{ sessionId: "replacement" }, { lifecycleRevision: "replacement" }])(
    "rejects source replacement %j during upstream preparation",
    async (replacement) => {
      installUpstreamForkHarness();
      mocks.upstreamFork.mockImplementation(
        async ({ assertCurrent }: { assertCurrent: () => void }) => {
          await patchSessionEntryCore(sourceScope, () => replacement);
          assertCurrent();
          return { status: "created", key: "agent:main:dashboard:forked" };
        },
      );
      await expect(invoke("sessions.fork")).rejects.toThrow("changed during fork initialization");
    },
  );

  it.each(["dual", "legacy", "v2"] as const)(
    "rejects the current creator's required sandbox before invoking a host-only %s upstream fork",
    async (contract) => {
      const { options } = await restrictedOperator(
        `sandbox-required-${contract}-fork@example.com`,
        "main",
        "required",
        false,
      );
      using _ = { [Symbol.dispose]: (await prepareUserProfileCatalog()).release };
      installUpstreamForkHarness("host-only", contract);
      const fork = await withPluginRuntimeGatewayRequestScope(
        { client: options.client, isWebchatConnect: () => false },
        () => invoke("sessions.fork", undefined, options),
      );
      expectCutFailure(fork, {
        details: expect.objectContaining({
          code: "AGENT_RUNTIME_RESTRICTED",
          reason: "sandbox-required",
        }),
      });
      expect(mocks.upstreamFork).not.toHaveBeenCalled();
      expect(await entries()).toHaveLength(1);
    },
  );
});
