import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExecutionIdentityAdmissionToken } from "../../audit/execution-identity-admission.js";
import {
  onTrustedMessageAuditEvent,
  type TrustedMessageAuditEvent,
} from "../../audit/message-audit-events.js";
import { notifyPreparedAgentRunStart } from "../../auto-reply/agent-run-start.js";
import { dispatchReplyWithBufferedBlockDispatcherCore } from "../../auto-reply/reply/provider-dispatcher.js";
import { matrixDeliveryResult } from "../../infra/outbound/deliver.custody.test-support.js";
import { installDeliveryQueueTmpDirHooks } from "../../infra/outbound/delivery-queue.test-helpers.js";
import { dispatchInboundReplyWithBase } from "../../plugin-sdk/inbound-reply-dispatch.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { useSessionStoreTempDirs } from "../../test-utils/session-state-cleanup.js";
import type { ChannelPlugin } from "../plugins/types.public.js";
import { dispatchRoutedChannelTurn } from "./lifecycle.js";

vi.mock("../session.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../session.js")>()),
  recordInboundSession: vi.fn(async () => undefined),
}));

function installMatrixChannel(sent: string[]) {
  const send: NonNullable<ChannelPlugin["message"]>["send"] = {
    text: async ({ text, onPlatformSendDispatch }) => {
      await onPlatformSendDispatch?.();
      sent.push(text);
      return matrixDeliveryResult(`m-${sent.length}`);
    },
  };
  setActivePluginRegistry(
    createTestRegistry([
      {
        pluginId: "matrix",
        source: "test",
        plugin: {
          ...createChannelTestPluginBase({ id: "matrix", config: { listAccountIds: () => [] } }),
          message: {
            id: "matrix",
            durableFinal: { capabilities: { text: true, messageSendingHooks: true } },
            send,
          },
        },
      },
    ]),
  );
}

describe("channel turn durable delivery runId integration", () => {
  const queueDirs = installDeliveryQueueTmpDirHooks();
  const sessionDirs = useSessionStoreTempDirs(afterAll, "openclaw-channel-turn-run-id-e2e-");
  let storePath: string;
  let sentTexts: string[];
  let auditEvents: Array<Extract<TrustedMessageAuditEvent, { direction: "outbound" }>>;
  let sentHookContexts: unknown[];
  let unsubscribeAudit: (() => void) | undefined;

  beforeEach(() => {
    vi.stubEnv("OPENCLAW_STATE_DIR", queueDirs.tmpDir());
    storePath = path.join(sessionDirs.make(), "sessions.json");
    sentTexts = [];
    auditEvents = [];
    sentHookContexts = [];
    installMatrixChannel(sentTexts);
    initializeGlobalHookRunner(
      createMockPluginRegistry([
        {
          hookName: "message_sent",
          handler: (_event, ctx) => {
            sentHookContexts.push(ctx);
          },
        },
      ]),
    );
    unsubscribeAudit = onTrustedMessageAuditEvent((event) => {
      if (event.direction === "outbound") {
        auditEvents.push(event);
      }
    });
  });

  afterEach(() => {
    unsubscribeAudit?.();
    unsubscribeAudit = undefined;
    resetGlobalHookRunner();
    resetPluginRuntimeStateForTest();
    setActivePluginRegistry(createEmptyPluginRegistry());
    vi.unstubAllEnvs();
  });

  it("propagates runId without executionIdentityToken through routed durable delivery audit and message_sent hook", async () => {
    const sessionKey = "agent:main:matrix:channel:!room:example.org";
    const result = await dispatchRoutedChannelTurn({
      cfg: { session: { store: storePath } },
      channel: "matrix",
      accountId: "default",
      route: { agentId: "main", sessionKey },
      ctxPayload: {
        Body: "hello",
        CommandAuthorized: false,
        Surface: "matrix",
        Provider: "matrix",
        To: "room:!room:example.org",
        OriginatingTo: "room:!room:example.org",
        SessionKey: sessionKey,
      },
      replyResolver: async (_ctx, opts) => {
        notifyPreparedAgentRunStart(opts, {
          runId: "run-durable-e2e",
          transcriptStart: null,
        });
        return { text: "final routed reply" };
      },
      delivery: {
        deliver: vi.fn(),
        durable: { replyToMode: "all" },
      },
    });

    expect(result.dispatched).toBe(true);
    expect(sentTexts).toEqual(["final routed reply"]);
    expect(auditEvents.map((event) => event.outcome)).toEqual([
      "queued",
      "platform_started",
      "sent",
    ]);
    for (const event of auditEvents) {
      expect(event.runId).toBe("run-durable-e2e");
    }
    await vi.waitFor(() => {
      expect(sentHookContexts).toHaveLength(1);
    });
    expect(sentHookContexts[0]).toMatchObject({
      channelId: "matrix",
      accountId: "default",
      runId: "run-durable-e2e",
    });
  });

  it("propagates runId and executionIdentityToken through dispatchInboundReplyWithBase durable delivery", async () => {
    const sessionKey = "agent:main:matrix:channel:!base-room:example.org";
    const token = createExecutionIdentityAdmissionToken("run-base-e2e");

    await dispatchInboundReplyWithBase({
      cfg: { session: { store: storePath } },
      channel: "matrix",
      accountId: "default",
      route: { agentId: "main", sessionKey },
      storePath,
      ctxPayload: {
        Body: "hello",
        CommandAuthorized: false,
        Surface: "matrix",
        Provider: "matrix",
        To: "room:!base-room:example.org",
        OriginatingTo: "room:!base-room:example.org",
        SessionKey: sessionKey,
      },
      core: {
        channel: {
          session: { recordInboundSession: vi.fn(async () => undefined) },
          reply: {
            dispatchReplyWithBufferedBlockDispatcher: (dispatchParams) =>
              dispatchReplyWithBufferedBlockDispatcherCore({
                ...dispatchParams,
                replyResolver: async (_ctx, opts) => {
                  notifyPreparedAgentRunStart(opts, {
                    runId: "run-base-e2e",
                    executionIdentityToken: token,
                    transcriptStart: null,
                  });
                  return { text: "final base reply" };
                },
              }),
          },
        },
      },
      deliver: vi.fn(),
      durable: { replyToMode: "all" },
      onRecordError: vi.fn(),
      onDispatchError: vi.fn(),
    });

    expect(sentTexts).toEqual(["final base reply"]);
    expect(auditEvents.map((event) => event.outcome)).toEqual([
      "queued",
      "platform_started",
      "sent",
    ]);
    for (const event of auditEvents) {
      expect(event).toMatchObject({
        runId: "run-base-e2e",
        executionIdentityToken: token,
      });
    }
    await vi.waitFor(() => {
      expect(sentHookContexts).toHaveLength(1);
    });
    expect(sentHookContexts[0]).toMatchObject({
      channelId: "matrix",
      accountId: "default",
      runId: "run-base-e2e",
    });
  });
});
