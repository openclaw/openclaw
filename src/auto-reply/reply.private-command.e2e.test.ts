import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import {
  installTriggerHandlingReplyHarness,
  makeCfg,
  requireSessionStorePath,
  withTempHome,
} from "../../test/helpers/auto-reply/trigger-handling-test-harness.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import {
  registerSessionBindingAdapterV2,
  testing,
  type SessionBindingRecord,
} from "../infra/outbound/session-binding-service.js";
import { dispatchInboundMessage } from "./dispatch.js";
import { markCompleteReplyConfig } from "./reply/get-reply-fast-path.test-support.js";
import { createReplyDispatcher } from "./reply/reply-dispatcher.js";
import type { ReplyPayload } from "./types.js";

installTriggerHandlingReplyHarness(() => {});

const records: SessionBindingRecord[] = [];

beforeEach(() => {
  records.length = 0;
  testing.resetSessionBindingAdaptersForTests();
  const resolve = (ref: { conversationId: string }) =>
    records.find((record) => record.conversation.conversationId === ref.conversationId) ?? null;
  registerSessionBindingAdapterV2({
    version: 2,
    channel: "telegram",
    accountId: "default",
    capabilities: { placements: ["current"], durable: true },
    assertCurrent() {},
    listBySession: (key) => records.filter((r) => r.targetSessionKey === key),
    listBySessionAsync: async (key) => records.filter((r) => r.targetSessionKey === key),
    resolveByConversation: resolve,
    resolveByConversationAsync: async (ref) => resolve(ref),
    inspectByConversationAsync: async (ref) => resolve(ref),
    inspectByConversationsAsync: async (refs) => ({
      bindings: refs.map(resolve),
      assertCurrent() {},
    }),
    touchAsync: async () => {},
    bind: async (input) => {
      const record: SessionBindingRecord = {
        bindingId: `binding-${records.length + 1}`,
        targetSessionKey: input.targetSessionKey,
        targetKind: input.targetKind,
        conversation: input.conversation,
        status: "active",
        boundAt: 1,
        metadata: input.metadata,
      };
      records.push(record);
      return record;
    },
    unbind: async (input) => {
      const removed = records.filter((record) => record.bindingId === input.bindingId);
      records.splice(
        0,
        records.length,
        ...records.filter((record) => record.bindingId !== input.bindingId),
      );
      return removed;
    },
  });
});

afterEach(() => {
  testing.resetSessionBindingAdaptersForTests();
});

async function sendDirect(
  cfg: ReturnType<typeof makeCfg>,
  body: string,
  sessionKey: string,
  overrides: { AccountId?: string } = {},
): Promise<ReplyPayload[]> {
  const replies: ReplyPayload[] = [];
  const dispatcher = createReplyDispatcher({
    deliver: async (payload) => {
      replies.push(payload);
    },
  });
  await dispatchInboundMessage({
    ctx: {
      Body: body,
      From: "telegram:111",
      To: "telegram:111",
      ChatType: "direct",
      Provider: "telegram",
      Surface: "telegram",
      OriginatingChannel: "telegram",
      OriginatingTo: "telegram:111",
      SenderId: "111",
      SessionKey: sessionKey,
      CommandAuthorized: true,
      ...overrides,
    },
    cfg,
    dispatcher,
  });
  return replies;
}

function fullRuntimeCfg(home: string) {
  const cfg = markCompleteReplyConfig(makeCfg(home), { runtimeMode: "full" });
  cfg.session = { ...cfg.session, dmScope: "per-channel-peer" };
  setRuntimeConfigSnapshot(cfg);
  onTestFinished(clearRuntimeConfigSnapshot);
  return cfg;
}

describe("/private", () => {
  it("binds the DM to a new private session, and off returns it to a fresh normal session", async () => {
    await withTempHome(async (home) => {
      const cfg = fullRuntimeCfg(home);
      const storePath = requireSessionStorePath(cfg);
      const dmKey = "agent:main:telegram:direct:111";
      await replaceSessionEntry(
        { storePath, sessionKey: dmKey },
        { sessionId: "dm", lifecycleRevision: "before", updatedAt: Date.now() },
      );

      const replies = await sendDirect(cfg, "/private on", dmKey);

      expect(replies).toEqual([
        expect.objectContaining({ text: expect.stringContaining("Started a private session") }),
      ]);
      expect(loadSessionEntry({ storePath, sessionKey: dmKey })?.lifecycleRevision).toBe("before");
      expect(loadSessionEntry({ storePath, sessionKey: dmKey })?.privateSession).toBeUndefined();
      expect(records).toHaveLength(1);
      const privateKey = records[0]!.targetSessionKey;
      const started = loadSessionEntry({ storePath, sessionKey: privateKey });
      expect(started?.privateSession).toBe(true);
      const [header] = await loadTranscriptEvents({
        storePath,
        sessionKey: privateKey,
        sessionId: started?.sessionId ?? "",
      });
      expect(header).toMatchObject({
        type: "session",
        sessionKey: "dreaming-narrative-private-session",
      });

      const off = await sendDirect(cfg, "/private off", privateKey);

      expect(off).toEqual([
        expect.objectContaining({
          text: "Private session closed and sealed. Started a fresh normal session.",
        }),
      ]);
      expect(records).toHaveLength(0);
      expect(loadSessionEntry({ storePath, sessionKey: dmKey })?.lifecycleRevision).not.toBe(
        "before",
      );
      expect(loadSessionEntry({ storePath, sessionKey: privateKey })?.privateSession).toBe(true);
    });
  });

  it("leaves a normal DM session intact when /private off has nothing to leave", async () => {
    await withTempHome(async (home) => {
      const cfg = fullRuntimeCfg(home);
      const storePath = requireSessionStorePath(cfg);
      const dmKey = "agent:main:telegram:direct:111";
      await replaceSessionEntry(
        { storePath, sessionKey: dmKey },
        { sessionId: "dm", lifecycleRevision: "before", updatedAt: Date.now() },
      );

      const replies = await sendDirect(cfg, "/private off", dmKey);

      expect(replies).toEqual([
        expect.objectContaining({ text: expect.stringContaining("This session is not private") }),
      ]);
      const entry = loadSessionEntry({ storePath, sessionKey: dmKey });
      expect(entry?.sessionId).toBe("dm");
      expect(entry?.lifecycleRevision).toBe("before");
    });
  });

  it.each([
    ["a sender with only reset permission", { ownerAllowFrom: ["999"] }, {}, "/private on"],
    ["a DM whose channel account cannot bind", {}, { AccountId: "work" }, "/private on"],
  ])(
    "leaves the DM session intact for /private on from %s",
    async (_, commands, overrides, body) => {
      await withTempHome(async (home) => {
        const cfg = fullRuntimeCfg(home);
        cfg.commands = { ...cfg.commands, ...commands };
        const storePath = requireSessionStorePath(cfg);
        const dmKey = "agent:main:telegram:direct:111";
        await replaceSessionEntry(
          { storePath, sessionKey: dmKey },
          { sessionId: "dm", lifecycleRevision: "before", updatedAt: Date.now() },
        );

        await sendDirect(cfg, body, dmKey, overrides);

        const entry = loadSessionEntry({ storePath, sessionKey: dmKey });
        expect(entry?.sessionId).toBe("dm");
        expect(entry?.lifecycleRevision).toBe("before");
        expect(records).toHaveLength(0);
      });
    },
  );

  it("keeps the private flag when /new rolls a private session over", async () => {
    await withTempHome(async (home) => {
      const cfg = fullRuntimeCfg(home);
      const storePath = requireSessionStorePath(cfg);
      const privateKey = "agent:main:private:carry";
      await replaceSessionEntry(
        { storePath, sessionKey: privateKey },
        {
          sessionId: "private",
          lifecycleRevision: "before",
          updatedAt: Date.now(),
          privateSession: true,
        },
      );

      const replies = await sendDirect(cfg, "/new", privateKey);

      expect(replies).toEqual([expect.objectContaining({ text: "✅ New session started." })]);
      const entry = loadSessionEntry({ storePath, sessionKey: privateKey });
      expect(entry?.lifecycleRevision).not.toBe("before");
      expect(entry?.privateSession).toBe(true);
    });
  });
});
