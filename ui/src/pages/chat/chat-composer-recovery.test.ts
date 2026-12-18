/* @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { ChatAttachment } from "../../lib/chat/chat-types.ts";
import * as durable from "../../lib/chat/composer-draft-store.runtime.ts";
import { captureChatOutboxAdmission } from "../../lib/chat/outbox-store.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import {
  getChatAttachmentDataUrl,
  registerChatAttachmentPayload,
  releaseChatAttachmentPayloads,
} from "./attachment-payload-store.ts";
import { createInitializationContext } from "./chat-application-context.test-support.ts";
import { findChatSendPayload, makeChatHost } from "./chat-host.test-support.ts";
import { ChatPaneComposerHandoff } from "./chat-pane-attachment-handoff.ts";
import { retryQueuedChatMessage } from "./chat-send-actions.ts";
import { createChatState } from "./chat-state-controller.ts";
import type { ChatPageHost } from "./chat-state-host.ts";
import { createPageState } from "./chat-state-page.ts";
import { loadChatComposerState } from "./composer-draft-storage.ts";
import { admitStoredChatComposerQueueItemResult } from "./composer-queue-persistence.ts";
import { installOutboxBrowserStorage } from "./outbox-browser.test-support.ts";

const disposals: Array<() => void> = [];
const attachments: ChatAttachment[] = [];
const payloadUrl = "data:application/pdf;base64,JVBERi0xLjQK";

function mount(
  transport: ReturnType<typeof makeChatHost>,
  context = { ...createInitializationContext(), sessions: transport.sessions },
  sessionKey = "agent:main:source",
) {
  const controller = createChatState<ChatPageHost>({ awaitDomCommit: async () => true });
  const lifecycle = controller.createRenderLifecycle();
  const state = createPageState(context, lifecycle, document.createElement("div"));
  Object.assign(state, {
    client: transport.client,
    connected: true,
    connectionEpoch: 0,
    hello: transport.hello,
    settings: transport.settings,
    sessionKey,
    assistantAgentId: "main",
  });
  controller.attach(state);
  controller.composerPersistence.restore();
  controller.composerPersistence.start();
  disposals.push(controller.dispose);
  return { state, controller, context, dispose: controller.dispose };
}

beforeEach(() => {
  installOutboxBrowserStorage();
  vi.stubGlobal("sessionStorage", createStorageMock());
});
afterEach(() => {
  for (const dispose of disposals.splice(0).toReversed()) {
    dispose();
  }
  releaseChatAttachmentPayloads(attachments);
  attachments.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ["retained", "error"],
  ["retained", "rejection"],
  ["evicted", "error"],
  ["evicted", "rejection"],
  ["replaced", "error"],
  ["replaced", "rejection"],
  ["handoff", "error"],
  ["handoff", "rejection"],
  ["evicted", "ok"],
] as const)("settles a %s composer's pending command after %s", async (lifecycle, response) => {
  const acknowledgment = createDeferred<{ runId: string; status: "error" } | { status: "ok" }>();
  let attempts = 0;
  const transport = makeChatHost({
    requestHandlers: {
      "chat.send": () => (++attempts === 1 ? acknowledgment.promise : { status: "ok" }),
    },
  });
  const source = mount(transport, undefined, lifecycle === "handoff" ? "global" : undefined);
  const file = new File(["%PDF-1.4\n"], "brief.pdf", { type: "application/pdf" });
  const attachment = registerChatAttachmentPayload({
    attachment: {
      id: "command-document",
      mimeType: file.type,
      fileName: file.name,
      sizeBytes: file.size,
    },
    dataUrl: payloadUrl,
    file,
  });
  attachments.push(attachment);
  source.state.chatAttachments = [attachment];
  source.state.handleChatDraftChange("/status", []);
  let presented = true;
  const present = (pane: typeof source, region: "page" | "dock", visible: () => boolean) => {
    const handoff = new ChatPaneComposerHandoff(source.context, {
      state: () => pane.state,
      owner: () => transport.client,
      persistence: pane.controller.composerPersistence,
      region: () => region,
      presented: visible,
      takeAttachmentReads: () => pane.controller.takeAttachmentReads(),
      adoptAttachmentReads: (reads) => pane.controller.adoptAttachmentReads(reads, pane.state),
    });
    handoff.claim();
    disposals.push(() => handoff.dispose());
  };
  if (lifecycle === "handoff") {
    present(source, "page", () => presented);
  }
  const send = source.state.handleSendChat();
  await vi.waitFor(() => expect(attempts).toBe(1));
  const original = findChatSendPayload(transport);
  expect(original.attachments).toEqual([
    expect.objectContaining({ mimeType: file.type, fileName: file.name, content: "JVBERi0xLjQK" }),
  ]);
  expect(source.state.chatAttachments).toEqual([]);
  const pending = source.state.chatQueue[0]!;
  const reopen = () => mount(transport, source.context, source.state.sessionKey);
  if (lifecycle === "evicted" || lifecycle === "replaced") {
    source.controller.composerPersistence.persistForRouteSwitchResult();
    source.dispose();
  }
  let replacement: typeof source | undefined;
  if (lifecycle === "replaced" || lifecycle === "handoff") {
    replacement = reopen();
  }
  if (lifecycle === "handoff") {
    presented = false;
    present(replacement!, "dock", () => true);
  }
  if (response === "rejection") {
    acknowledgment.reject(
      new GatewayRequestError({ code: "INVALID_REQUEST", message: "Command rejected" }),
    );
  } else if (response === "ok") {
    acknowledgment.resolve({ status: "ok" });
  } else {
    acknowledgment.resolve({ runId: pending.sendRunId!, status: "error" });
  }
  await send;
  if (response === "ok") {
    expect(reopen().state).toMatchObject({ chatQueue: [], chatMessage: "", chatAttachments: [] });
    return;
  }
  if (lifecycle === "retained") {
    expect(source.state).toMatchObject({
      chatMessage: "/status",
      chatAttachments: [{ id: attachment.id }],
      chatQueue: [],
    });
    expect(getChatAttachmentDataUrl(source.state.chatAttachments[0]!)).toBe(payloadUrl);
    return;
  }
  const recovered = replacement ?? reopen();
  expect(recovered.state).toMatchObject({ chatMessage: "", chatAttachments: [] });
  await vi.waitFor(() => {
    expect(recovered.state.chatQueue).toMatchObject([
      { id: pending.id, text: "/status", sendRunId: pending.sendRunId, sendState: "failed" },
    ]);
    expect(getChatAttachmentDataUrl(recovered.state.chatQueue[0]!.attachments![0]!)).toBe(
      payloadUrl,
    );
  });
  await retryQueuedChatMessage(recovered.state, pending.id, { source: "user" });
  const requests = transport.request.mock.calls.filter(([method]) => method === "chat.send");
  expect(requests).toHaveLength(2);
  expect(requests[1]![1]).toEqual({ ...original, idempotencyKey: expect.any(String) });
  expect(requests[1]![1]).not.toEqual(original);
  expect(recovered.state.chatQueue).toEqual([]);
});

it.each(
  ["btw", "fork"].flatMap((command) => ["file", "paste"].map((origin) => ({ command, origin }))),
)("guards only consumed $origin material for $command", async ({ command, origin }) => {
  const transport = makeChatHost();
  const view = mount(transport);
  await view.controller.composerPersistence.restoring;
  const companion = vi.fn();
  view.state.openSessionCompanion = companion;
  const fork = vi.fn(async () => "completed" as const);
  view.state.forkChatSession = fork;
  const missing: ChatAttachment = {
    id: "missing-material",
    origin: origin === "paste" ? "paste" : "file",
    mimeType: origin === "paste" ? "text/plain" : "application/pdf",
    fileName: origin === "paste" ? "pasted-text-1.txt" : "brief.pdf",
  };
  view.state.chatAttachments = [missing];
  view.state.handleChatDraftChange(`/${command} What changed?`, []);
  await view.state.handleSendChat();
  expect((command === "btw" ? companion : fork).mock.calls).toEqual(
    origin === "file" ? [["What changed?"]] : [],
  );
  expect(view.state.chatAttachments).toEqual([missing]);
  expect(view.state.chatMessage).toBe(origin === "file" ? "" : `/${command} What changed?`);
});

it("delivers the original PDF bytes with a detached busy approval", async () => {
  const transport = makeChatHost({ requestHandlers: { "chat.send": () => ({ status: "ok" }) } });
  const view = mount(transport);
  await view.controller.composerPersistence.restoring;
  const file = new File(["%PDF-1.4\n"], "brief.pdf", { type: "application/pdf" });
  const attachment = registerChatAttachmentPayload({
    attachment: {
      id: "approval-document",
      mimeType: file.type,
      fileName: file.name,
      sizeBytes: file.size,
    },
    dataUrl: payloadUrl,
    file,
  });
  attachments.push(attachment);
  view.state.chatAttachments = [attachment];
  view.state.chatRunId = "busy-run";
  view.state.handleChatDraftChange("/approve approval-1 allow-once", []);
  await view.state.handleSendChat();
  expect(findChatSendPayload(transport)).toMatchObject({
    message: "/approve approval-1 allow-once",
    attachments: [{ mimeType: file.type, fileName: file.name, content: "JVBERi0xLjQK" }],
  });
  expect(view.state.chatAttachments).toEqual([]);
});

it.each(["error", "waiting", "missing PDF"] as const)(
  "transmits only consumed material for status with %s",
  async (kind) => {
    const transport = makeChatHost({ requestHandlers: { "chat.send": () => ({ status: "ok" }) } });
    const view = mount(transport);
    await view.controller.composerPersistence.restoring;
    const annotation = {
      id: "retained-annotation",
      mimeType: "image/png",
      fileName: "page.png",
      browserAnnotation: {
        modelContext: "Keep this browser context",
        title: "Page",
        displayUrl: "example.test",
        inspectedElement: false,
        markedRegionCount: 1,
      },
    };
    const file = new File(["%PDF-1.4\n"], "brief.pdf", { type: "application/pdf" });
    const pdf =
      kind === "missing PDF"
        ? { id: "missing-pdf", mimeType: file.type, fileName: file.name }
        : registerChatAttachmentPayload({
            attachment: {
              id: "status-pdf",
              mimeType: file.type,
              fileName: file.name,
              sizeBytes: file.size,
            },
            dataUrl: payloadUrl,
            file,
          });
    attachments.push(pdf);
    view.state.chatAttachments = kind === "waiting" ? [pdf] : [annotation, pdf];
    if (kind === "waiting") {
      view.controller.attachmentReads.waitForAdmission(
        [
          {
            file: new File(["image"], "page.png", { type: "image/png" }),
            browserAnnotation: annotation.browserAnnotation,
          },
        ],
        {
          ...view.controller.attachmentInputProps(view.state),
          waitForAttachmentMetadata: () => new Promise<boolean>(() => {}),
        },
      );
    }
    view.state.handleChatDraftChange("/status", []);
    await view.state.handleSendChat();
    if (kind === "missing PDF") {
      expect(transport.request.mock.calls.filter(([method]) => method === "chat.send")).toEqual([]);
      expect(view.state.chatAttachments).toEqual([annotation, pdf]);
    } else {
      expect(findChatSendPayload(transport)).toMatchObject({
        message: "/status",
        attachments: [{ content: "JVBERi0xLjQK", fileName: "brief.pdf" }],
      });
      expect(
        view.controller.attachmentReads
          .project(view.state.chatAttachments)
          .map(({ attachment }) => attachment.browserAnnotation?.modelContext),
      ).toEqual([annotation.browserAnnotation.modelContext]);
    }
  },
);

it.each(["ordinary", "queue-only", "Goal"] as const)(
  "settles a first %s submission when pending recovery becomes unavailable",
  async (kind) => {
    const lookup = createDeferred<{ status: "storage-failed" }>();
    vi.spyOn(durable, "prepareDurableComposerRecovery").mockResolvedValue({
      status: "ready",
      entries: [],
    });
    const read = vi.spyOn(durable, "readDurableComposerDraft").mockReturnValue(lookup.promise);
    const transport = makeChatHost({ requestHandlers: { "chat.send": () => ({ status: "ok" }) } });
    if (kind === "queue-only") {
      transport.sessionKey = "agent:main:source";
      expect(
        admitStoredChatComposerQueueItemResult(
          transport,
          captureChatOutboxAdmission(transport, transport.sessionKey),
          { id: "old-queue", text: "Earlier queued work", createdAt: 1 },
        ),
      ).toBe("admitted");
    }
    const view = mount(transport);
    view.state.handleChatDraftChange("New live input", []);
    const sending = view.state.handleSendChat(
      undefined,
      kind === "Goal"
        ? { intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() } }
        : {},
    );
    await vi.waitFor(() => expect(read).toHaveBeenCalled());
    lookup.resolve({ status: "storage-failed" });
    await expect(sending).resolves.toBe(true);
    expect(view.state.chatMessage).toBe("");
    if (kind === "queue-only") {
      expect(
        loadChatComposerState(view.state, view.state.sessionKey).snapshot?.queue.map(
          ({ text }) => text,
        ),
      ).toEqual(["Earlier queued work", "New live input"]);
    } else {
      expect(findChatSendPayload(transport)).toMatchObject({ message: "New live input" });
    }
  },
);
