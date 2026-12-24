import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { resolveSessionKeyForRequestCore } from "../../agents/command/session.js";
import type { AgentCommandGatewayIngressOpts } from "../../agents/command/types.js";
import { setReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import * as sessionAccessor from "../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { resolveMessageActionTurnAuthorization } from "../../gateway/message-action-turn-capability.js";
import { withMemoryOperatorRequest } from "../../gateway/server-methods/memory-provider.test-support.js";
import { enqueueCommandInLane } from "../../process/command-queue.js";
import {
  getActiveGatewayRootWorkCount,
  tryBeginGatewayRootWorkAdmission,
} from "../../process/gateway-work-admission.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createRuntimeEnv } from "../../test-utils/plugin-runtime-env.js";
import { resolveMemoryAudienceFromEntry } from "../memory-audience.js";
import { withPluginRuntimePluginScope } from "./gateway-request-scope.js";
import { createRuntimeAgent } from "./runtime-agent.js";

const agentCommandFromGatewayIngress = vi.hoisted(() => vi.fn());
vi.mock("../../agents/agent-command.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/agent-command.js")>()),
  agentCommandFromGatewayIngress,
}));

describe("plugin runtime ingress admission", () => {
  afterEach(() => {
    clearRuntimeConfigSnapshot();
    agentCommandFromGatewayIngress.mockReset();
  });

  it("keeps each private memory import in one conversation with fresh attempts", async () => {
    const run = (pluginId: string, sessionKey?: string, requestId?: string, agentId = "main") =>
      withPluginRuntimePluginScope({ pluginId, pluginOrigin: "bundled" }, () =>
        createRuntimeAgent().runCommandFromIngress(
          {
            agentId,
            sessionKey,
            deliver: false,
            allowModelOverride: false,
            message: "Import notes",
            toolBindings: {
              knowledge_memory_import_progress: {
                ...(requestId ? { requestId } : {}),
                selection: { kind: "memory", sources: ["memory-md"] },
                onResult: vi.fn(),
              },
            },
          },
          createRuntimeEnv(),
        ),
      );
    await expect(run("other")).rejects.toThrow("bundled Knowledge");
    await expect(run("knowledge", "agent:main:main")).rejects.toThrow("bundled Knowledge");
    agentCommandFromGatewayIngress.mockImplementationOnce(
      (opts: AgentCommandGatewayIngressOpts) => {
        expect(structuredClone(opts.toolBindings)).toEqual({
          knowledge_scribe: { kind: "memory", sources: ["memory-md"] },
        });
      },
    );
    await run("knowledge");
    expect(agentCommandFromGatewayIngress).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        operatorDirectRoot: true,
        senderIsOwner: true,
        inputProvenance: {
          kind: "internal_system",
          sourceTool: "plugin",
          internalPluginId: "knowledge",
        },
        sessionId: expect.any(String),
        runId: expect.any(String),
      }),
      expect.anything(),
      undefined,
    );
    const requestId = "00000000-0000-4000-8000-000000000001";
    await run("knowledge", undefined, requestId);
    await run("knowledge", undefined, requestId);
    await run("knowledge", undefined, requestId, "ops");
    const attempts = agentCommandFromGatewayIngress.mock.calls.slice(1);
    expect(attempts[0]![0].sessionId).toBe(attempts[1]![0].sessionId);
    expect(new Set(attempts.map(([opts]) => opts.runId)).size).toBe(3);
    await withOpenClawTestState({ label: "memory-import-shared-store" }, async (state) => {
      const storePath = state.statePath("shared.sqlite");
      const cfg = { agents: { entries: { main: {}, ops: {} } }, session: { store: storePath } };
      const mainId = attempts[0]![0].sessionId!;
      const opsId = attempts[2]![0].sessionId!;
      const mainKey = `agent:main:explicit:${mainId}`;
      await sessionAccessor.replaceSessionEntry(
        { agentId: "main", sessionKey: mainKey, storePath },
        { sessionId: mainId, updatedAt: Date.now(), chatType: "direct" },
      );
      const entry = await readSessionEntryReadOnlyInWorker({
        agentId: "main",
        sessionKey: mainKey,
        storePath,
      });
      assert(entry);
      const memory = await resolveMemoryAudienceFromEntry(
        { agentId: "main", sessionKey: mainKey, sessionId: mainId, senderIsOwner: true, storePath },
        entry,
      );
      using audience = {
        [Symbol.dispose]: () => {
          if (memory.status === "granted") {
            memory.release();
          }
        },
      };
      void audience;
      expect(memory, memory.status === "denied" ? memory.reason : undefined).toMatchObject({
        status: "granted",
        audience: { kind: "owner-private", agentId: "main" },
      });
      await expect(
        resolveSessionKeyForRequestCore({ cfg, agentId: "ops", sessionId: opsId }),
      ).resolves.toMatchObject({
        agentId: "ops",
        sessionKey: `agent:ops:explicit:${opsId}`,
        storePath,
      });
    });
  });

  it("reports missing saved history permission before starting the import", async () => {
    await withOpenClawTestState({ label: "expired-history-admission" }, async (state) => {
      const requestId = "00000000-0000-4000-8000-000000000001";
      const cfg = {
        agents: { entries: { main: {} } },
        plugins: { entries: { knowledge: { config: { memoryImportId: requestId } } } },
      };
      await state.writeConfig(cfg);
      setRuntimeConfigSnapshot(cfg);
      const onResult = vi.fn();
      await expect(
        withMemoryOperatorRequest(cfg, () =>
          withPluginRuntimePluginScope({ pluginId: "knowledge", pluginOrigin: "bundled" }, () =>
            createRuntimeAgent().runCommandFromIngress(
              {
                agentId: "main",
                message: "Import selected history",
                deliver: false,
                allowModelOverride: false,
                toolBindings: {
                  knowledge_memory_import_progress: {
                    requestId,
                    selection: { kind: "memory", sources: ["sessions"] },
                    onResult,
                  },
                },
              },
              createRuntimeEnv(),
            ),
          ),
        ),
      ).rejects.toThrow("needs permission again");
      expect(onResult).toHaveBeenCalledWith(false, expect.stringContaining("Memory settings"));
      expect(agentCommandFromGatewayIngress).not.toHaveBeenCalled();
    });
  });

  it("runs a bridge consult that arrives after its starting request ended", async () => {
    agentCommandFromGatewayIngress.mockImplementationOnce(() =>
      enqueueCommandInLane("session:meeting-consult", async () => ({
        payloads: [{ text: "391" }],
      })),
    );
    const parent = tryBeginGatewayRootWorkAdmission("googlemeet.join");
    assert(parent);
    const work = new AsyncWorkScope();
    const toolCall = createDeferred();
    const consult = parent.run(() =>
      work.run(() =>
        withPluginRuntimePluginScope({ pluginId: "google-meet" }, async () => {
          await toolCall.promise;
          return createRuntimeAgent().runCommandFromIngress(
            {
              agentId: "main",
              sessionKey: "agent:main:subagent:google-meet:m1",
              message: "q",
              allowModelOverride: false,
            },
            createRuntimeEnv(),
          );
        }),
      ),
    );
    parent.release();
    await work.drain();
    toolCall.resolve();
    await expect(consult).resolves.toEqual({ payloads: [{ text: "391" }] });
    await nextTurn();
    expect(getActiveGatewayRootWorkCount()).toBe(0);
  });

  it.each([true, false])(
    "keeps the supervisor's delivery route separate from a verified voice read (official=%s)",
    async (official) => {
      setRuntimeConfigSnapshot({});
      const sessionKey = "agent:main:discord:channel:supervisor";
      agentCommandFromGatewayIngress.mockImplementationOnce(
        async (opts: AgentCommandGatewayIngressOpts) => {
          const authority = resolveMessageActionTurnAuthorization({
            agentId: "main",
            sessionKey,
            runId: opts.runId,
            token: opts.messageActionTurnCapability,
          });
          expect(authority?.channelReadSource?.toolContext.currentChannelId).toBe(
            official ? "speaking-room" : undefined,
          );
          expect(opts.runContext?.currentChannelId).toBe("supervisor");
          expect(opts.runContext?.channelContext?.chat?.id).toBe("native-chat");
          return { payloads: [] };
        },
      );
      await withPluginRuntimePluginScope(
        { pluginId: "discord", pluginOrigin: "global", pluginTrustedOfficialInstall: official },
        () =>
          createRuntimeAgent().runCommandFromIngress(
            {
              agentId: "main",
              sessionKey,
              accountId: "work",
              messageChannel: "discord",
              messageProvider: "discord-voice",
              message: "Read the notes",
              allowModelOverride: false,
              deliver: false,
              runContext: {
                currentChannelId: "supervisor",
                channelContext: { chat: { id: "native-chat", voiceChannelId: "speaking-room" } },
                senderId: "speaker",
              },
            },
            createRuntimeEnv(),
          ),
      );
    },
  );

  it("returns each completed answer's spoken text only to Discord batch voice", async () => {
    const payloads = [
      setReplyPayloadMetadata(
        { text: "Visible opening.", mediaUrl: null },
        { tts: { tagged: true, text: "Use the east trail." } },
      ),
      { text: "The visitor center closes at five.", mediaUrl: null },
      setReplyPayloadMetadata(
        { text: "", mediaUrl: null },
        { tts: { tagged: true, text: "Bring water." } },
      ),
    ];
    agentCommandFromGatewayIngress.mockResolvedValue({ payloads });
    setRuntimeConfigSnapshot({
      channels: {
        discord: {
          voice: { mode: "stt-tts" },
          accounts: {
            plain: { voice: { mode: "stt-tts", tts: { modelOverrides: { allowText: false } } } },
            realtime: { voice: { mode: "agent-proxy" } },
          },
        },
      },
    });
    const agent = createRuntimeAgent();
    const read = async (accountId: string, provider = "discord-voice") =>
      (
        await withPluginRuntimePluginScope({ pluginId: "discord" }, () =>
          agent.runCommandFromIngress(
            {
              message: "Which trail?",
              messageChannel: "discord",
              messageProvider: provider,
              accountId,
              deliver: false,
              allowModelOverride: false,
            },
            createRuntimeEnv(),
          ),
        )
      ).payloads.map((payload) => payload.text);
    expect(await read("default")).toEqual([
      "Use the east trail.",
      "The visitor center closes at five.",
      "Bring water.",
    ]);
    const visible = ["Visible opening.", "The visitor center closes at five.", ""];
    expect(await read("plain")).toEqual(visible);
    expect(await read("realtime")).toEqual(visible);
    expect(await read("default", "discord")).toEqual(visible);
    expect(payloads.map((payload) => payload.text)).toEqual(visible);
  });
});
