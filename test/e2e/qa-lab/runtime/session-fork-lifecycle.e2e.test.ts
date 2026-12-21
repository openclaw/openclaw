import { randomUUID } from "node:crypto";
import { expect, it, vi, type TestContext } from "vitest";
import {
  createQaGatewayChild,
  seedQaSessionTranscript,
  type QaGatewayChild,
} from "../../../../extensions/qa-lab/api.js";
import type {
  SessionsBranchesListResult,
  SessionsForkResult,
} from "../../../../packages/gateway-protocol/src/schema/sessions.js";
import { resolveSessionStorePathCore } from "../../../../src/config/sessions/paths.js";
import { readTranscriptExportSnapshotReadOnlySync } from "../../../../src/config/sessions/session-accessor.transcript.js";
import { createTrackedProvider } from "../../../../src/gateway/test-helpers.tracked-provider.js";
import { isRecord } from "../../../../src/utils.js";
import { respondJson } from "../../../helpers/gateway-integration-fixtures.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { runQaGatewayTestFixture } from "../../../helpers/qa-gateway-test-lifetime.js";
import { messageText } from "./agent-session.test-support.js";
import { sendChat, waitForRun } from "./gateway-recovery.test-support.js";
import { nativeModel, writeNativeCompletion } from "./native-provider-proof-fixture.js";

const parent = "agent:qa:dashboard:source";
const side = "agent:qa:dashboard:side";
const nested = "agent:qa:dashboard:nested";
const prefix = ["QuartzOrigin91", "QuartzReceipt92"];
const completed = [...prefix, "AmberChoice93", "AmberReceipt94"];
const pending = "UnfinishedIndigo95";
const modelId = "fork-local";
const model = `mock-openai/${modelId}`;

type Page = {
  sessionId: string;
  messages: { role: string; content: unknown; __openclaw: { id: string } }[];
  olderCursor?: string;
};

async function page(gateway: QaGatewayChild, sessionKey: string, limit = 50, cursor?: string) {
  return (await gateway.call("chat.history", { sessionKey, limit, cursor })) as Page;
}

function texts(history: Page) {
  return history.messages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map(messageText);
}

async function fork(gateway: QaGatewayChild, parentSessionKey: string, key: string) {
  await gateway.call("sessions.create", {
    agentId: "qa",
    key,
    parentSessionKey,
    fork: true,
    forkFrom: "last-completed",
    surface: "side-chat",
  });
}

async function turn(gateway: QaGatewayChild, sessionKey: string, message: string) {
  const sent = await sendChat(gateway, sessionKey, message);
  expect(await waitForRun(gateway, sent.runId)).toMatchObject({ status: "ok" });
}

async function withForkGateway(
  context: TestContext,
  run: (gateway: QaGatewayChild, prompts: string[]) => Promise<void>,
  reply: (prompt: string) => Promise<string> = async () => "LocalReceipt",
) {
  const owner = createQaGatewayChild();
  const prompts: string[] = [];
  const provider = createTrackedProvider(async (raw, response, request) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      return respondJson(response, { data: [{ id: modelId, object: "model" }] });
    }
    const body: { messages: { role: string; content: unknown }[] } = JSON.parse(raw);
    prompts.push(
      body.messages
        .filter((m) => m.role === "user" || m.role === "assistant")
        .map(messageText)
        .join("\n"),
    );
    const answer = await reply(prompts.at(-1) ?? "");
    writeNativeCompletion(response, randomUUID(), modelId, answer);
  });
  await runQaGatewayTestFixture(
    context,
    async () => {
      const baseUrl = await provider.listen();
      const gateway = await owner.start({
        repoRoot: process.cwd(),
        providerBaseUrl: baseUrl,
        transportBaseUrl: "http://127.0.0.1",
        providerMode: "mock-openai",
        primaryModel: model,
        alternateModel: model,
        forcedRuntime: "openclaw",
        controlUiEnabled: false,
        mutateConfig: (cfg) => ({
          ...cfg,
          plugins: { allow: ["openai"], slots: { memory: "none" } },
          agents: {
            ...cfg.agents,
            defaults: {
              ...cfg.agents?.defaults,
              skills: [],
              skipBootstrap: true,
              heartbeat: { every: "0m" },
            },
          },
          models: {
            mode: "replace",
            providers: {
              "mock-openai": {
                api: "openai-completions",
                baseUrl,
                auth: "none",
                request: { allowPrivateNetwork: true },
                models: [nativeModel(modelId)],
              },
            },
          },
          tools: { allow: ["read"], codeMode: { enabled: false } },
        }),
      });
      await run(gateway, prompts);
    },
    () => stopQaGatewayFixture(owner),
    () => provider.close(),
  );
}

it(
  "freezes the completed branch across message cuts, independent writes and ancestor removal",
  { timeout: 120_000 },
  async (context) => {
    await withForkGateway(context, async (gateway, prompts) => {
      const now = Date.now();
      const source = [...completed, pending];
      await gateway.restartAfterStateMutation(() =>
        seedQaSessionTranscript(
          { gateway },
          {
            sessionId: randomUUID(),
            sessionKey: parent,
            updatedAt: now,
            messages: source.map((text, i) => ({
              role: i % 2 === 0 ? "user" : "assistant",
              text,
              timestamp: now - source.length + i,
            })),
          },
        ),
      );
      const original = await page(gateway, parent);
      expect(texts(original)).toEqual(source);
      await fork(gateway, parent, side);
      const initial = await page(gateway, side);
      expect(initial.sessionId).not.toBe(original.sessionId);
      expect(texts(initial)).toEqual(completed);
      const entryId = initial.messages.find((m) => messageText(m) === completed[2])?.["__openclaw"]
        .id;
      expect.assert(entryId);
      const cut = (await gateway.call("sessions.fork", {
        sessionKey: side,
        entryId,
      })) as SessionsForkResult;
      expect(cut.editorText).toBe(completed[2]);
      expect(texts(await page(gateway, cut.sessionKey))).toEqual(prefix);
      expect(prompts).toEqual([]);
      await turn(gateway, side, "SideQuestion96");
      const extended = [...completed, "SideQuestion96", "LocalReceipt"];
      expect(texts(await page(gateway, side))).toEqual(extended);
      expect(texts(await page(gateway, parent))).toEqual(source);
      await fork(gateway, side, nested);
      const latest = await page(gateway, nested, 3);
      expect(latest.olderCursor).toBeTruthy();
      const earlier = await page(gateway, nested, 3, latest.olderCursor);
      expect([...texts(earlier), ...texts(latest)]).toEqual(extended);
      expect(await gateway.call("sessions.rewind", { sessionKey: side, entryId })).toMatchObject({
        editorText: completed[2],
      });
      expect(texts(await page(gateway, side))).toEqual(prefix);
      await turn(gateway, side, "ReplacementBranch97");
      expect(texts(await page(gateway, side))).toEqual([
        ...prefix,
        "ReplacementBranch97",
        "LocalReceipt",
      ]);
      const { branches } = (await gateway.call("sessions.branches.list", {
        sessionKey: side,
      })) as SessionsBranchesListResult;
      const previous = branches.find((b) => !b.active);
      expect.assert(previous);
      await gateway.call("sessions.branches.switch", {
        sessionKey: side,
        leafEntryId: previous.leafEntryId,
      });
      expect(texts(await page(gateway, side))).toEqual(extended);
      expect(texts(await page(gateway, nested))).toEqual(extended);
      expect(texts(await page(gateway, cut.sessionKey))).toEqual(prefix);
      await gateway.call("sessions.patch", {
        key: parent,
        expectedSessionId: original.sessionId,
        archived: true,
      });
      expect(texts(await page(gateway, side))).toEqual(extended);
      await gateway.call("sessions.patch", {
        key: parent,
        expectedSessionId: original.sessionId,
        archived: false,
      });
      expect(texts(await page(gateway, parent))).toEqual(source);
      expect(await gateway.call("sessions.compact", { key: parent, maxLines: 2 })).toMatchObject({
        compacted: true,
      });
      expect(texts(await page(gateway, parent))).not.toContain(prefix[0]);
      expect(texts(await page(gateway, side))).toEqual(extended);
      await gateway.call("sessions.reset", { key: parent, reason: "new" });
      const reset = await page(gateway, parent);
      expect(reset.sessionId).toBe(original.sessionId);
      expect(texts(reset)).toEqual([]);
      const fresh = "agent:qa:dashboard:fresh";
      await fork(gateway, parent, fresh);
      expect(texts(await page(gateway, fresh))).toEqual([]);
      expect(texts(await page(gateway, side))).toEqual(extended);
      expect(
        await gateway.call("sessions.delete", {
          key: side,
          expectedSessionId: initial.sessionId,
          purge: true,
        }),
      ).toMatchObject({ deleted: true, purgeStatus: "purged" });
      await gateway.restartAfterStateMutation(async ({ runtimeEnv: env }) => {
        const snapshot = readTranscriptExportSnapshotReadOnlySync({
          agentId: "qa",
          env,
          storePath: resolveSessionStorePathCore(undefined, { agentId: "qa", env }),
          sessionKey: nested,
          sessionId: latest.sessionId,
        });
        expect(
          snapshot?.events.flatMap((event) =>
            isRecord(event) &&
            event.type === "message" &&
            isRecord(event.message) &&
            ["user", "assistant"].includes(String(event.message.role))
              ? [messageText(event.message)]
              : [],
          ),
        ).toEqual(extended);
      });
      expect(texts(await page(gateway, nested))).toEqual(extended);
      expect(texts(await page(gateway, cut.sessionKey))).toEqual(prefix);
      await vi.waitFor(
        async () => {
          expect(
            await gateway.call("sessions.search", {
              sessionKeys: [nested, cut.sessionKey],
              query: completed[2],
            }),
          ).toMatchObject({ results: [{ sessionKey: nested }] });
        },
        { timeout: 10_000 },
      );
      await turn(gateway, nested, "Followup98");
      const finalPrompt = prompts.at(-1);
      for (const text of [...extended, "Followup98"]) {
        expect(finalPrompt).toContain(text);
      }
      expect(finalPrompt).not.toContain(pending);
      expect(finalPrompt).not.toContain("ReplacementBranch97");
      expect(texts(await page(gateway, nested))).toEqual([
        ...extended,
        "Followup98",
        "LocalReceipt",
      ]);
      expect(texts(await page(gateway, cut.sessionKey))).toEqual(prefix);
    });
  },
);

it(
  "opens two independent side chats before the parent finishes and never imports its late reply",
  { timeout: 120_000 },
  async (context) => {
    const sibling = "agent:qa:dashboard:sibling";
    const blocker = Promise.withResolvers<string>();
    let waiting = false;
    const release = () => blocker.resolve("LateReply702");
    context.signal.addEventListener("abort", release, { once: true });
    await withForkGateway(
      context,
      async (gateway, prompts) => {
        await gateway.call("sessions.create", { agentId: "qa", key: parent });
        await turn(gateway, parent, "FirstDecision700");
        const before = ["FirstDecision700", "LocalReceipt"];
        expect(texts(await page(gateway, parent))).toEqual(before);
        const active = await sendChat(gateway, parent, "StillRunning701");
        try {
          await vi.waitFor(() => expect(waiting).toBe(true), { timeout: 10_000 });
          await Promise.all([fork(gateway, parent, side), fork(gateway, parent, sibling)]);
          const left = await page(gateway, side);
          const right = await page(gateway, sibling);
          expect(left.sessionId).not.toBe(right.sessionId);
          expect(texts(left)).toEqual(before);
          expect(texts(right)).toEqual(before);
        } finally {
          release();
        }
        expect(await waitForRun(gateway, active.runId)).toMatchObject({ status: "ok" });
        await turn(gateway, side, "PrivateSide703");
        expect(texts(await page(gateway, side))).toEqual([
          ...before,
          "PrivateSide703",
          "LocalReceipt",
        ]);
        expect(texts(await page(gateway, parent))).toEqual([
          ...before,
          "StillRunning701",
          "LateReply702",
        ]);
        expect(texts(await page(gateway, sibling))).toEqual(before);
        await turn(gateway, sibling, "SiblingTurn704");
        const prompt = prompts.find((p) => p.includes("SiblingTurn704"));
        expect(prompt).toContain("FirstDecision700");
        expect(prompt).not.toMatch(/StillRunning701|LateReply702|PrivateSide703/u);
      },
      async (prompt) => {
        if (prompt.includes("StillRunning701")) {
          waiting = true;
          return blocker.promise;
        }
        return "LocalReceipt";
      },
    );
  },
);
