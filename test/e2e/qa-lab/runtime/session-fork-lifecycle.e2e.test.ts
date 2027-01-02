import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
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
import { resolveSessionTranscriptDatabasePath } from "../../../../src/config/sessions/session-accessor.transcript-target.js";
import { readTranscriptExportSnapshotReadOnlySync } from "../../../../src/config/sessions/session-accessor.transcript.js";
import { createTrackedProvider } from "../../../../src/gateway/test-helpers.tracked-provider.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../../../src/infra/kysely-sync.js";
import { retireSqliteDatabaseAdmissionForPath } from "../../../../src/infra/sqlite-database-admission.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../../../src/state/openclaw-agent-db-readonly.js";
import type { TranscriptV2Database } from "../../../../src/state/openclaw-agent-transcript-v2-schema.js";
import { isRecord } from "../../../../src/utils.js";
import { respondJson } from "../../../helpers/gateway-integration-fixtures.js";
import { stopQaGatewayFixture } from "../../../helpers/qa-gateway-cleanup.js";
import { runQaGatewayTestFixture } from "../../../helpers/qa-gateway-test-lifetime.js";
import { messageText } from "./agent-session.test-support.js";
import { CHECKPOINT_INSTRUCTION_OPENING } from "./gateway-compaction-provider.fixture.js";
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

async function moveToTopLevel(gateway: QaGatewayChild, key: string) {
  const { sessionId: expectedSessionId } = await page(gateway, key);
  await gateway.call("sessions.patch", { key, expectedSessionId, sidebarRoot: true });
}

async function waitForArchived(gateway: QaGatewayChild, key: string, archived: boolean) {
  await vi.waitFor(
    async () =>
      expect(await gateway.call("sessions.describe", { key })).toMatchObject({
        session: { archived },
      }),
    { timeout: 10_000 },
  );
}

async function turn(gateway: QaGatewayChild, sessionKey: string, message: string) {
  const sent = await sendChat(gateway, sessionKey, message);
  const result = await waitForRun(gateway, sent.runId);
  const error = "error" in result && typeof result.error === "string" ? result.error : undefined;
  expect(result, error).toMatchObject({ status: "ok" });
}

async function seedHistory(gateway: QaGatewayChild, source: string[]) {
  const now = Date.now();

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
}

const engineId = "fork-history-proof";

async function installHistoryEngine(root: string) {
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: engineId, version: "1.0.0", openclaw: { extensions: ["./index.cjs"] } }),
  );
  await fs.writeFile(
    path.join(root, "openclaw.plugin.json"),
    JSON.stringify({
      id: engineId,
      activation: { onStartup: true },
      configSchema: { type: "object" },
    }),
  );
  await fs.writeFile(
    path.join(root, "index.cjs"),
    `module.exports = { id: "${engineId}", register(api) {
    api.registerContextEngine("${engineId}", () => ({
      info: { id: "${engineId}", name: "Fork history proof", transcriptSemantics: { currentTurnFence: "before-current-turn-entry-v1", turnAdvancementIdempotency: "atomic-idempotent-v1" } },
      async ingest() { return { ingested: false }; },
      async assemble({ messages, sessionId }) {
        const markers = messages.filter(m => m.role === "user").flatMap(m =>
          (JSON.stringify(m.content).match(/EngineProbe[A-Z]+/g) ?? []).map(value => value.slice("EngineProbe".length))
        );
        return { messages, estimatedTokens: 0, systemPromptAddition: "EngineView:" + sessionId + ":" + markers.join(",") + ":end" };
      },
      async compact() { return { ok: true, compacted: false }; },
      async commitTurn() { return { status: "committed" }; },
      async dispose() {},
    }));
  } };`,
  );
}

async function withForkGateway(
  context: TestContext,
  run: (gateway: QaGatewayChild, prompts: string[]) => Promise<void>,
  reply: (prompt: string) => Promise<string | { overflow: true }> = async () => "LocalReceipt",
  engine?: "probe" | { id: string; root: string; env: NodeJS.ProcessEnv },
  transcriptStorage: "default" | "v2" = "default",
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
        .filter((m) => engine || m.role === "user" || m.role === "assistant")
        .map(messageText)
        .join("\n"),
    );
    const answer = await reply(prompts.at(-1) ?? "");
    if (typeof answer !== "string") {
      return respondJson(
        response,
        {
          error: {
            type: "invalid_request_error",
            code: "context_length_exceeded",
            message: "This model's maximum context length was exceeded.",
          },
        },
        400,
      );
    }
    writeNativeCompletion(response, randomUUID(), modelId, answer);
  });
  await runQaGatewayTestFixture(
    context,
    async ({ createTempDir }) => {
      const plugin =
        engine === "probe"
          ? { id: engineId, root: createTempDir("fork-history-engine-"), env: {} }
          : engine;
      if (engine === "probe" && plugin) {
        await installHistoryEngine(plugin.root);
      }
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
        runtimeEnvPatch: plugin?.env,
        mutateConfig: (cfg) => ({
          ...cfg,
          ...(transcriptStorage === "v2" ? { session: { ...cfg.session, transcriptStorage } } : {}),
          plugins: plugin
            ? {
                allow: ["openai", plugin.id],
                load: { paths: [plugin.root] },
                entries: { [plugin.id]: { enabled: true } },
                slots: { memory: "none", contextEngine: plugin.id },
              }
            : { allow: ["openai"], slots: { memory: "none" } },
          agents: {
            ...cfg.agents,
            defaults: {
              ...cfg.agents?.defaults,
              skills: [],
              compaction: { keepRecentTokens: 2048, postIndexSync: "off" },
              skipBootstrap: true,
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
    () =>
      stopQaGatewayFixture(owner, {
        preserveToDir: path.join(
          process.cwd(),
          ".artifacts",
          "fork-v2",
          "gateway-evidence",
          randomUUID(),
        ),
      }),
    () => provider.close(),
  );
}

it(
  "freezes the completed branch across message cuts, independent writes and ancestor removal",
  { timeout: 120_000 },
  async (context) => {
    await withForkGateway(context, async (gateway, prompts) => {
      const source = [...completed, pending];
      await seedHistory(gateway, source);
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
      await waitForArchived(gateway, nested, true);
      expect(texts(await page(gateway, side))).toEqual(extended);
      await gateway.call("sessions.patch", {
        key: parent,
        expectedSessionId: original.sessionId,
        archived: false,
      });
      await waitForArchived(gateway, nested, false);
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
      await moveToTopLevel(gateway, nested);
      expect(
        await gateway.call("sessions.delete", {
          key: side,
          expectedSessionId: initial.sessionId,
          purge: true,
        }),
      ).toMatchObject({ deleted: true, purgeStatus: "purged" });
      await gateway.restartAfterStateMutation(async ({ runtimeEnv: env }) => {
        const scope = {
          agentId: "qa",
          env,
          storePath: resolveSessionStorePathCore(undefined, { agentId: "qa", env }),
          sessionKey: nested,
          sessionId: latest.sessionId,
        };
        retireSqliteDatabaseAdmissionForPath(resolveSessionTranscriptDatabasePath(scope));
        const snapshot = readTranscriptExportSnapshotReadOnlySync(scope);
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

const opening = "OldLedger812";
const retired = "ledger entry ".repeat(1800);
const retiredBulk = "ledger entry ".repeat(100);
const recent = "RecentChoice813";
const digest = "LedgerDigest814";
const summary = `## Goal
- Continue the ledger.
## Pending asks
- Record the latest choice.
## In progress
(none)
## Next
- Retain the latest choice.
## Done
- Reviewed earlier entries.
## Decisions
- ${digest}
## Constraints
- Use the retained context.
## Exact identifiers
- ${digest}
## Unverified
(none)`;

async function seedLedger(gateway: QaGatewayChild) {
  await seedHistory(gateway, [
    opening,
    retired,
    "Review the next ledger section.",
    "second batch ".repeat(1800),
    recent,
    "Recorded choice.",
  ]);
}

it(
  "retains the recovered checkpoint only in forks made after automatic overflow compaction",
  { timeout: 120_000 },
  async (context) => {
    const question = "RecoverLedger819";
    let overflowed = false;
    await withForkGateway(
      context,
      async (gateway, prompts) => {
        await seedLedger(gateway);
        await fork(gateway, parent, side);
        await turn(gateway, parent, question);
        expect(overflowed).toBe(true);
        const summaries = prompts.filter((p) => p.includes(CHECKPOINT_INSTRUCTION_OPENING));
        expect(summaries).toHaveLength(1);
        expect(summaries[0]).toContain(opening);
        const attempts = prompts.filter(
          (p) => p.includes(question) && !p.includes(CHECKPOINT_INSTRUCTION_OPENING),
        );
        expect(attempts).toHaveLength(2);
        expect(attempts[0]).toContain(retired.trim());
        expect(attempts[1]).toContain(digest);
        expect(attempts[1]).toContain(recent);
        expect(attempts[1]).not.toContain(retiredBulk);
        await fork(gateway, parent, nested);
        await gateway.restartAfterStateMutation(async () => {});
        await turn(gateway, nested, "NestedLedger820");
        const after = prompts.at(-1);
        expect(after).toContain("NestedLedger820");
        expect(after).toContain(digest);
        expect(after).toContain(recent);
        expect(after).toContain(question);
        expect(after).not.toContain(retiredBulk);
        expect(texts(await page(gateway, nested)).filter((text) => text === question)).toHaveLength(
          1,
        );
        await turn(gateway, side, "SideLedger821");
        const before = prompts.at(-1);
        expect(before).toContain("SideLedger821");
        expect(before).toContain(retired.trim());
        expect(before).not.toContain(digest);
        expect(before).not.toContain(question);
        expect(before).not.toContain("NestedLedger820");
      },
      async (prompt) => {
        if (prompt.includes(CHECKPOINT_INSTRUCTION_OPENING)) {
          return summary;
        }
        if (!overflowed && prompt.includes(question)) {
          overflowed = true;
          return { overflow: true };
        }
        return "LocalReceipt";
      },
    );
  },
);

it(
  "keeps generated summaries and retained context local to the branch that was compacted",
  { timeout: 120_000 },
  async (context) => {
    let summarizing = false;
    await withForkGateway(
      context,
      async (gateway, prompts) => {
        await seedLedger(gateway);
        await fork(gateway, parent, side);
        summarizing = true;
        const start = prompts.length;
        const compacted = await gateway.call(
          "sessions.compact",
          { key: parent },
          { timeoutMs: 60_000 },
        );
        summarizing = false;
        expect(
          compacted,
          JSON.stringify({ compacted, requests: prompts.length - start }),
        ).toMatchObject({ compacted: true });
        expect(prompts.slice(start).join("\n")).toContain(opening);
        await gateway.call("sessions.create", {
          agentId: "qa",
          key: nested,
          parentSessionKey: parent,
          fork: true,
          surface: "side-chat",
        });
        await turn(gateway, nested, "AfterDigest815");
        const after = prompts.find((p) => p.includes("AfterDigest815"));
        expect(after).toContain(digest);
        expect(after).toContain(recent);
        expect(after).toContain(opening);
        expect(after).not.toContain(retiredBulk);
        await turn(gateway, side, "BeforeDigest816");
        const before = prompts.find((p) => p.includes("BeforeDigest816"));
        expect(before).toContain(opening);
        expect(before).toContain(retired.trim());
        expect(before).toContain(recent);
        expect(before).not.toMatch(/LedgerDigest814|AfterDigest815/u);
        const carried = texts(await page(gateway, nested)).join("\n");
        expect(carried).toContain(recent);
        expect(carried).toContain("AfterDigest815");
        expect(carried).not.toContain(opening);
        await turn(gateway, parent, "PostSummary817");
        const continued = "agent:qa:dashboard:continued";
        await fork(gateway, parent, continued);
        await turn(gateway, continued, "ContinueDigest818");
        const next = prompts.find((p) => p.includes("ContinueDigest818"));
        expect(next).toContain(digest);
        expect(next).toContain("PostSummary817");
        expect(next).not.toContain(retiredBulk);
        expect(next).not.toMatch(/BeforeDigest816|AfterDigest815/u);
      },
      async () => (summarizing ? summary : "LocalReceipt"),
    );
  },
);

it(
  "retains every generation's exact branch after purging the entire shared spine",
  { timeout: 120_000 },
  async (context) => {
    await withForkGateway(context, async (gateway, prompts) => {
      await gateway.call("sessions.create", { agentId: "qa", key: parent });
      const survivors = new Map<string, string[]>();
      const ancestors = new Map<string, string>();
      let key = parent;
      const history: string[] = [];
      for (let depth = 0; depth < 8; depth++) {
        const text = `Generation${depth}Marker`;
        await turn(gateway, key, text);
        history.push(text, "LocalReceipt");
        const source = await page(gateway, key);
        expect(texts(source)).toEqual(history);
        ancestors.set(key, source.sessionId);
        const next = `agent:qa:dashboard:level-${depth}`;
        const leaves = Array.from(
          { length: depth === 0 ? 8 : 1 },
          (_, i) => `agent:qa:dashboard:leaf-${depth}-${i}`,
        );
        for (const leaf of leaves) {
          survivors.set(leaf, [...history]);
        }
        await Promise.all(
          [...leaves, next].map(async (child) => {
            await fork(gateway, key, child);
            await moveToTopLevel(gateway, child);
          }),
        );
        key = next;
      }
      survivors.set(key, history);
      for (const [ancestor, expectedSessionId] of ancestors) {
        expect(
          await gateway.call("sessions.delete", { key: ancestor, expectedSessionId, purge: true }),
        ).toMatchObject({ purgeStatus: "purged" });
      }
      await gateway.restartAfterStateMutation(async () => {});
      const ids = new Set<string>();
      for (const [leaf, expected] of survivors) {
        const restored = await page(gateway, leaf);
        expect(texts(restored), leaf).toEqual(expected);
        ids.add(restored.sessionId);
      }
      expect(ids.size).toBe(survivors.size);
      await turn(gateway, key, "ContinueDeepBranch");
      const continued = prompts.find((p) => p.includes("ContinueDeepBranch"));
      expect(continued?.match(/Generation\d+Marker/gu)).toEqual(
        history.filter((t) => t !== "LocalReceipt"),
      );
    });
  },
);

it.for(["default", "v2"] as const)(
  "assembles only the fork snapshot under the child's identity after a cold engine restart (%s)",
  { timeout: 120_000 },
  async (transcriptStorage, context) => {
    await withForkGateway(
      context,
      async (gateway, prompts) => {
        await gateway.call("sessions.create", { agentId: "qa", key: parent });
        await turn(gateway, parent, "EngineProbeSHARED");
        await fork(gateway, parent, side);
        const child = await page(gateway, side);
        const shared = ["EngineProbeSHARED", "LocalReceipt"];
        expect(texts(child)).toEqual(shared);
        await turn(gateway, parent, "EngineProbePARENT");
        await turn(gateway, side, "EngineProbeCHILD");
        if (transcriptStorage === "v2") {
          const source = await page(gateway, parent);
          expect(source.sessionId).not.toBe(child.sessionId);
          expect(texts(source)).toEqual([...shared, "EngineProbePARENT", "LocalReceipt"]);
          await gateway.restartAfterStateMutation(async ({ runtimeEnv: env }) => {
            const checked = withOpenClawAgentDatabaseReadOnly(
              (database) => {
                expect(database.path.startsWith(gateway.tempRoot + path.sep)).toBe(true);
                const db = getNodeSqliteKysely<TranscriptV2Database>(database.db);
                const sharing = executeSqliteQuerySync(
                  database.db,
                  db
                    .selectFrom("transcript_v2_ranges")
                    .select("owner_id")
                    .where("session_id", "=", child.sessionId)
                    .where("owner_id", "=", source.sessionId),
                ).rows;
                expect(sharing.length).toBeGreaterThan(0);
              },
              {
                agentId: "qa",
                env,
              },
            );
            expect(checked.found).toBe(true);
          });
          await moveToTopLevel(gateway, side);
          expect(
            await gateway.call("sessions.delete", {
              key: parent,
              expectedSessionId: source.sessionId,
              purge: true,
            }),
          ).toMatchObject({ deleted: true, purgeStatus: "purged" });
        }
        await gateway.restartAfterStateMutation(async () => {});
        const start = prompts.length;
        await turn(gateway, side, "Continue the child");
        const submitted = prompts[start];
        expect(submitted).toContain("Continue the child");
        expect(submitted).toContain(`EngineView:${child.sessionId}:SHARED,CHILD:end`);
        expect(submitted?.match(/EngineProbe[A-Z]+/gu)).toEqual([
          "EngineProbeSHARED",
          "EngineProbeCHILD",
        ]);
        const continued = await page(gateway, side);
        expect(continued.sessionId).toBe(child.sessionId);
        expect(texts(continued)).toEqual([
          ...shared,
          "EngineProbeCHILD",
          "LocalReceipt",
          "Continue the child",
          "LocalReceipt",
        ]);
      },
      undefined,
      "probe",
      transcriptStorage,
    );
  },
);

it(
  "continues a V2 fork through the standard context path after parent purge and restart",
  { timeout: 120_000 },
  async (context) => {
    await withForkGateway(
      context,
      async (gateway, prompts) => {
        await gateway.call("sessions.create", { agentId: "qa", key: parent });
        await turn(gateway, parent, "StandardSharedMarker");
        await fork(gateway, parent, side);
        const child = await page(gateway, side);
        await turn(gateway, parent, "StandardParentOnly");
        await turn(gateway, side, "StandardChildOnly");
        await moveToTopLevel(gateway, side);
        const source = await page(gateway, parent);
        expect(
          await gateway.call("sessions.delete", {
            key: parent,
            expectedSessionId: source.sessionId,
            purge: true,
          }),
        ).toMatchObject({ purgeStatus: "purged" });
        await gateway.restartAfterStateMutation(async () => {});
        const start = prompts.length;
        await turn(gateway, side, "StandardContinueMarker");
        const submitted = prompts[start];
        expect(submitted).toContain("StandardSharedMarker");
        expect(submitted).toContain("StandardChildOnly");
        expect(submitted).not.toContain("StandardParentOnly");
        expect((await page(gateway, side)).sessionId).toBe(child.sessionId);
      },
      undefined,
      undefined,
      "v2",
    );
  },
);

const losslessRoot = process.env.OPENCLAW_E2E_LOSSLESS_CLAW_DIR?.trim();

async function isolatedLosslessEngine(context: TestContext) {
  expect.assert(losslessRoot);
  expect(path.isAbsolute(losslessRoot)).toBe(true);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "qa-fork-lossless-"));
  context.onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const db = path.join(root, "lcm.db");
  return {
    id: "lossless-claw",
    root: losslessRoot,
    env: {
      LCM_DATABASE_PATH: db,
      LCM_LARGE_FILES_DIR: path.join(root, "files"),
      LCM_LOG_FILE_ENABLED: "false",
      LCM_LOG_FILE: path.join(root, "lossless.log"),
    },
  };
}

it.runIf(losslessRoot)(
  "keeps Lossless Claw fork histories separate across gateway restart",
  { timeout: 120_000 },
  async (context) => {
    const engine = await isolatedLosslessEngine(context);
    const db = engine.env.LCM_DATABASE_PATH;
    const branches = [
      [side, "CHILD"],
      [parent, "PARENT"],
    ] as const;
    const markers = (value: string) => value.match(/LcmMark[A-Z]+/gu) ?? [];
    await withForkGateway(
      context,
      async (gateway, prompts) => {
        await gateway.call("sessions.create", { agentId: "qa", key: parent });
        await turn(gateway, parent, "LcmMarkSHARED");
        await fork(gateway, parent, side);
        await turn(gateway, parent, "LcmMarkPARENT");
        await turn(gateway, side, "LcmMarkCHILD");
        await gateway.restartAfterStateMutation(async () => {
          const { DatabaseSync } = await import("node:sqlite");
          const connection = new DatabaseSync(db, { readOnly: true });
          try {
            const history =
              connection.prepare(`SELECT m.content FROM messages m JOIN conversations c USING (conversation_id)
              WHERE c.session_key = ? AND m.role = 'user' ORDER BY m.seq`);
            for (const [key, branch] of branches) {
              expect(
                history.all(key).flatMap((row) => markers(String(row.content))),
                key,
              ).toEqual(["LcmMarkSHARED", `LcmMark${branch}`]);
            }
          } finally {
            connection.close();
          }
        });
        for (const [key, branch] of branches) {
          const start = prompts.length;
          const question = `LcmMarkNEXT${branch}`;
          await turn(gateway, key, question);
          const prompt = prompts.slice(start).find((p) => p.includes(question));
          expect.assert(prompt);
          expect(markers(prompt)).toEqual(["LcmMarkSHARED", `LcmMark${branch}`, question]);
        }
      },
      undefined,
      engine,
    );
  },
);

it.runIf(losslessRoot)(
  "recovers a Lossless Claw summary on the compacted branch without changing the earlier fork",
  { timeout: 120_000 },
  async (context) => {
    const engine = await isolatedLosslessEngine(context);
    const original = "LcmSource822";
    const checkpoint = "LcmCheckpoint823";
    const retained = "LcmRecent824";
    const independent = "LcmChild825";
    let summarizing = false;
    await withForkGateway(
      context,
      async (gateway, prompts) => {
        await gateway.call("sessions.create", { agentId: "qa", key: parent });
        await turn(gateway, parent, `${original} ${"ledger detail ".repeat(900)}`);
        await fork(gateway, parent, side);
        await turn(gateway, side, independent);
        await turn(gateway, parent, retained);
        summarizing = true;
        const start = prompts.length;
        const result = await gateway.call(
          "sessions.compact",
          { key: parent },
          { timeoutMs: 60_000 },
        );
        summarizing = false;
        expect(
          result,
          JSON.stringify({
            reason: isRecord(result) ? result.reason : undefined,
            requests: prompts.length - start,
          }),
        ).toMatchObject({ compacted: true });
        expect(prompts.slice(start).join("\n")).toContain(original);
        await gateway.restartAfterStateMutation(async () => {
          const { DatabaseSync } = await import("node:sqlite");
          const db = new DatabaseSync(engine.env.LCM_DATABASE_PATH, { readOnly: true });
          try {
            const owners = db
              .prepare(`SELECT DISTINCT c.session_key FROM context_items i
              JOIN conversations c USING (conversation_id) JOIN summaries s USING (summary_id)
              WHERE instr(s.content, ?) > 0`)
              .all(checkpoint);
            expect(owners.map((row) => row.session_key)).toEqual([parent]);
          } finally {
            db.close();
          }
        });
        await turn(gateway, parent, "LcmAfter826");
        const parentPrompt = prompts.at(-1);
        expect(parentPrompt).toContain("LcmAfter826");
        expect(parentPrompt).toContain(checkpoint);
        expect(parentPrompt).toContain(retained);
        expect(parentPrompt).not.toContain("ledger detail ledger detail");
        expect(parentPrompt).not.toContain(independent);
        await turn(gateway, side, "LcmEarlier827");
        const childPrompt = prompts.at(-1);
        expect(childPrompt).toContain("LcmEarlier827");
        expect(childPrompt).toContain(original);
        expect(childPrompt).toContain(independent);
        expect(childPrompt).not.toContain(checkpoint);
        expect(childPrompt).not.toContain(retained);
      },
      async () => (summarizing ? `Earlier ledger: ${checkpoint}` : "LocalReceipt"),
      {
        ...engine,
        env: {
          ...engine.env,
          LCM_FRESH_TAIL_COUNT: "2",
        },
      },
    );
  },
);
