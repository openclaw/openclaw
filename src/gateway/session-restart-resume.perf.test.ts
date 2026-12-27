import "../agents/prepared-model-runtime.js";
import "./server-start.js";
import { setTimeout as delay } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { writeOpenAiResponsesText } from "../../test/helpers/openai-responses-sse.js";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import * as execWake from "../agents/bash-tools.exec-notify.js";
import * as events from "../auto-reply/reply/session-event-handoff.js";
import * as entries from "../config/sessions/session-accessor.js";
import { replaceSessionEntrySync } from "../config/sessions/session-accessor.sqlite-entry.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resetLogger, setLoggerOverride } from "../logging/logger.js";
import { createDiagnosticLogRecordCapture } from "../logging/test-helpers/diagnostic-log-capture.js";
import { runOpenClawAgentWriteTransaction } from "../state/openclaw-agent-db.js";
import { closeProvider, listenProvider } from "./gateway-provider-fixture.test-support.js";
import { decideChannelOwnerPrincipal } from "./operator-admission.js";
import { captureChannelOperatorRunAuthority } from "./operator-run-authority.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import {
  createProductState,
  productModelConfig,
  productProvider,
} from "./server.chat-product.test-support.js";
import * as recovery from "./session-restart-resume.js";
import * as authority from "./session-sharing-authorization-async.js";
import { disconnectGatewayClient, startGatewayWithClient } from "./test-helpers.e2e.js";
import {
  buildMockOpenAiResponsesProvider,
  buildOpenAiResponsesTestModel,
} from "./test-openai-responses-model.js";

const scratch = process.env.OPENCLAW_RESTART_WORKLOAD_SCRATCH;
const mode = process.env.OPENCLAW_RESTART_WORKLOAD_PHASE ?? "concurrent";
const liveCount = 60;
const phaseHolds = [60_000, 10_000, 10_000];

function key(index: number) {
  return `agent:main:recovery-${String(index).padStart(3, "0")}`;
}

function percentiles(byRun: Map<string, number>) {
  const sorted = [...byRun.values()].toSorted((a, b) => a - b);
  return [
    sorted[Math.ceil(sorted.length * 0.5) - 1],
    sorted[Math.ceil(sorted.length * 0.9) - 1],
    sorted.at(-1),
  ];
}

it.skipIf(!scratch)(
  "measures isolated startup recovery for 16,000 sessions and three stalled admissions",
  { timeout: 240_000 },
  async ({ signal }) => {
    vi.stubEnv("TMPDIR", scratch);
    const state = await createProductState("restart-burst");
    const requests: string[] = [];
    const providerStarts = new Map<string, number>();
    const accepted = new Map<string, number>();
    const providerErrors: unknown[] = [];
    const receipts: ReturnType<typeof events.enqueueSessionEventForHost>[] = [];
    const work = createDeferred<{ recovery: Promise<void> }>();
    const skipLoads = new Map<string, number>();
    const parked = new Set<string>();
    let recoveryStarted = 0;
    let firstAdmission = 0;
    const logCapture = createDiagnosticLogRecordCapture();
    using observers = new DisposableStack();
    const hasWake = execWake.hasExecYieldWake;
    observers.use(
      vi.spyOn(execWake, "hasExecYieldWake").mockImplementation((chat) => {
        if (chat.agentId === "main" && parked.has(chat.sessionKey)) {
          return true;
        }
        return hasWake(chat);
      }),
    );
    const regularSkipKeys = new Set<string>();
    let start = 0;
    const provider = productProvider(providerErrors, async (body, response) => {
      const runId = body.match(/for interrupted run (fixture-\d+) /)?.[1];
      if (!runId) {
        throw new Error("Provider request lost its restart run ID");
      }
      requests.push(runId);
      providerStarts.set(runId, performance.now() - start);
      await delay(3_000, undefined, { signal });
      writeOpenAiResponsesText(response, {
        text: "Recovered",
        messageId: `msg_${runId}`,
        responseId: `resp_${runId}`,
      });
    });
    const resume = recovery.resumeMarkedSessions;
    observers.use(
      vi.spyOn(recovery, "resumeMarkedSessions").mockImplementation((params) => {
        recoveryStarted = performance.now() - start;
        setLoggerOverride({ level: "info", consoleLevel: "silent" });
        const pending = resume(params);
        work.resolve({ recovery: pending });
        return pending;
      }),
    );
    const enqueue = events.enqueueSessionEventForHost;
    observers.use(
      vi.spyOn(events, "enqueueSessionEventForHost").mockImplementation((...args) => {
        const receipt = enqueue(...args);
        receipts.push(receipt);
        const runId = args[1]?.sourceRunId;
        void receipt.accepted.then((result) => {
          if (result.ok && runId) {
            accepted.set(runId, performance.now() - start);
          }
        });
        return receipt;
      }),
    );
    const replace = entries.applySessionEntryReplacements;
    observers.use(
      vi.spyOn(entries, "applySessionEntryReplacements").mockImplementation((params) => {
        for (const sessionKey of params.sessionKeys ?? []) {
          if (regularSkipKeys.has(sessionKey)) {
            skipLoads.set(sessionKey, (skipLoads.get(sessionKey) ?? 0) + 1);
          }
        }
        return replace(params);
      }),
    );
    const prepareAuthority = authority.prepareSessionSystemTurnAuthority;
    observers.use(
      vi
        .spyOn(authority, "prepareSessionSystemTurnAuthority")
        .mockImplementation(async (params) => {
          firstAdmission ||= performance.now() - start;
          const held = phaseHolds.find((_, index) => params.sessionKey === key(index * 5));
          if (held) {
            await delay(held, undefined, { signal });
          }
          return await prepareAuthority(params);
        }),
    );
    let gateway: Awaited<ReturnType<typeof startGatewayWithClient>> | undefined;
    try {
      const fixtureModel = buildMockOpenAiResponsesProvider(
        await listenProvider(provider),
        "restart-burst",
      );
      fixtureModel.config.models[0] = buildOpenAiResponsesTestModel(
        fixtureModel.modelId,
        24_000_000,
      );
      const model = productModelConfig(state.workspaceDir, fixtureModel);
      const cfg: OpenClawConfig = {
        agents: {
          ownership: "explicit",
          entries: { main: {} },
          defaults: { ...model.defaults, maxConcurrent: 4, utilityModel: "" },
        },
        models: model.models,
        commands: { ownerAllowFrom: ["discord:111"] },
        plugins: { slots: { memory: "none" } },
        tools: { profile: "minimal", codeMode: false, toolSearch: false },
        gateway: { auth: { mode: "token", token: "restart-burst-proof" } },
      };
      await state.writeConfig(cfg);
      const principal = decideChannelOwnerPrincipal(cfg, {
        channelId: "discord",
        accountId: "default",
        senderId: "111",
      });
      if (!principal) {
        throw new Error("Synthetic requester unavailable");
      }
      const operatorSource = captureQueuedOperatorRecoverySource(
        captureChannelOperatorRunAuthority({ ...principal, getRuntimeConfig: () => cfg }),
      );
      expect(operatorSource?.kind).toBe("channel-owner");
      const now = Date.now();
      runOpenClawAgentWriteTransaction(
        ({ db }) => {
          const node = db.prepare(
            "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at, archived_at, entry_valid) VALUES (?, ?, ?, ?, ?, 1)",
          );
          const window = db.prepare(
            "INSERT INTO session_windows (session_id, session_key, created_at, updated_at) VALUES (?, ?, ?, ?)",
          );
          for (let index = 0; index < 15_650; index++) {
            const sessionKey = `agent:main:historical-${index}`;
            const sessionId = `history-${index}`;
            node.run(
              sessionKey,
              sessionId,
              JSON.stringify({
                sessionId,
                updatedAt: now,
                archivedAt: now,
                status: "done",
                delivery: { kind: "none" },
              }),
              now,
              now,
            );
            window.run(sessionId, sessionKey, now, now);
          }
        },
        { agentId: "main" },
      );
      const liveIndices = [...Array(liveCount).keys()].map((index) => index * 5);
      const skipKinds = [
        ...Array<string>(94).fill("done"),
        ...Array<string>(81).fill("archived"),
        ...Array<string>(77).fill("subagent"),
        ...Array<string>(8).fill("killed"),
        ...Array<string>(7).fill("completed"),
        ...Array<string>(7).fill("superseded"),
        ...Array<string>(4).fill("refused"),
        ...Array<string>(12).fill("parked"),
      ];
      let nextSkip = 0;
      for (let index = 0; index < 350; index++) {
        const live = liveIndices.includes(index);
        const kind = live ? "live" : skipKinds[nextSkip++];
        const sessionKey =
          kind === "subagent" ? `agent:main:subagent:fixture-${index}` : key(index);
        const target = { agentId: "main", sessionKey };
        const sessionId = `fixture-${index}`;
        const entry: InternalSessionEntry = { sessionId, updatedAt: now };
        if (kind === "live" || kind === "refused") {
          entry.resumeAfterRestart = {
            sourceRunId: sessionId,
            operatorSource: kind === "live" ? operatorSource : undefined,
          };
        } else if (kind === "parked") {
          parked.add(sessionKey);
          entry.lifecycleRunId = sessionId;
          entry.activeWriterRunId = sessionId;
          entry.endedAt = now;
        } else {
          regularSkipKeys.add(sessionKey);
          entry.status = kind === "killed" ? "killed" : "done";
          entry.lastRunId = sessionId;
          if (kind === "archived") {
            entry.archivedAt = now;
          }
          if (kind === "completed" || kind === "superseded" || kind === "subagent") {
            entry.resumeAfterRestart = {
              sourceRunId:
                kind === "superseded" || kind === "subagent"
                  ? `${sessionId}-superseded`
                  : sessionId,
              admittedSource: operatorSource,
            };
          } else {
            entry.mainRestartRecovery = { cycleId: "previous-boot" };
          }
        }
        replaceSessionEntrySync(target, { sessionId, updatedAt: now });
        if (kind === "archived" || entry.resumeAfterRestart?.admittedSource) {
          const saved = { ...entry, ...(kind === "archived" ? { resumeAfterRestart: {} } : {}) };
          runOpenClawAgentWriteTransaction(
            ({ db }) => {
              db.prepare(
                "UPDATE session_nodes SET entry_json = json_patch(entry_json, ?), archived_at = ?, status = ?, entry_valid = 1 WHERE session_key = ?",
              ).run(
                JSON.stringify(saved),
                saved.archivedAt ?? null,
                saved.status ?? null,
                sessionKey,
              );
            },
            { agentId: "main" },
          );
        } else {
          replaceSessionEntrySync(target, entry);
        }
      }
      for (const [index, mib] of [
        [15, 5],
        [20, 10],
        [25, 15],
        [30, 20],
      ] as const) {
        const target = { agentId: "main", sessionKey: key(index), sessionId: `fixture-${index}` };
        for (let chunk = 0; chunk < mib * 4; chunk++) {
          const role = chunk % 2 ? "assistant" : "user";
          await entries.appendTranscriptMessage(target, {
            message: { role, content: "synthetic history ".repeat(14_564), timestamp: now + chunk },
          });
        }
      }
      start = performance.now();
      gateway = await startGatewayWithClient({
        cfg,
        configPath: state.configPath,
        token: "restart-burst-proof",
      });
      await withinTest((await withinTest(work.promise, signal)).recovery, signal);
      await withinTest(Promise.all(receipts.map((receipt) => receipt.settled)), signal);
      await logCapture.flush();
      const outcomePrefix = "startup restart resume outcome: ";
      const outcomes = logCapture.records.flatMap(({ message }) => {
        if (!message.startsWith(outcomePrefix)) {
          return [];
        }
        const entry: unknown = JSON.parse(message.slice(outcomePrefix.length));
        return isRecord(entry) && typeof entry.sessionKey === "string" ? [entry] : [];
      });
      const parkedOutcomes = new Set(
        outcomes
          .filter((outcome) => outcome.outcome === "parked")
          .map((outcome) => outcome.sessionKey),
      );
      expect(outcomes).toHaveLength(350);
      expect(new Set(outcomes.map(({ sessionKey }) => sessionKey)).size).toBe(350);
      const held = new Set([0, 5, 10].map((index) => `fixture-${index}`));
      const otherAccepts = new Map([...accepted].filter(([runId]) => !held.has(runId)));
      process.stdout.write(
        `restart workload ${JSON.stringify({
          mode,
          acceptedMs: percentiles(accepted),
          othersAcceptedMs: percentiles(otherAccepts),
          providerMs: percentiles(providerStarts),
          firstProviderMs: Math.min(...providerStarts.values()),
          providerRequests: requests.length,
          parked: parkedOutcomes.size,
          recoveryStarted,
          firstAdmission,
          skipCandidates: regularSkipKeys.size,
          skipEntryLoads: [...skipLoads.values()].reduce((a, b) => a + b, 0),
        })}\n`,
      );
      expect([...new Set(requests)].toSorted()).toEqual(
        liveIndices.map((index) => `fixture-${index}`).toSorted(),
      );
      expect(requests).toHaveLength(liveCount);
      expect(accepted.size).toBe(liveCount);
      expect(providerErrors).toEqual([]);
      for (const sessionKey of parked) {
        const entry = entries.loadExactSessionEntry({ agentId: "main", sessionKey })?.entry;
        expect(entry?.lifecycleRunId).toBeDefined();
        expect(entry?.status).toBeUndefined();
        expect(entry?.archivedAt).toBeUndefined();
      }
      expect(parkedOutcomes).toEqual(parked);
      if (mode === "concurrent") {
        expect(Math.max(...otherAccepts.values())).toBeLessThanOrEqual(20_000);
      }
      if (mode !== "baseline") {
        expect(skipLoads.size).toBe(0);
      }
    } finally {
      logCapture.cleanup();
      resetLogger();
      if (gateway) {
        await disconnectGatewayClient(gateway.client);
        await gateway.server.close({ reason: "synthetic restart burst finished" });
      }
      await closeProvider(provider);
      await state.cleanup();
      vi.unstubAllEnvs();
    }
  },
);
