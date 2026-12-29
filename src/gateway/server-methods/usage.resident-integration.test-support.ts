import path from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import { captureRuntimeConfigAsyncReader, getRuntimeConfig } from "../../config/config.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import type { SessionsUsageResult } from "../../shared/usage-types.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { ensureSessionUsageTables } from "../../state/openclaw-agent-session-usage-schema.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { bindSessionRowProjection } from "../session-row-projection-access.js";
import { createResidentSessionRowReader } from "../session-row-projection.test-support.js";
import * as usageResultCache from "./usage-result-cache.js";
import { invokeUsage, usageReply } from "./usage.test-support.js";

type Seed = { label: string; sessionId?: string; updatedAt?: number };

async function createUsageFixture(
  state: OpenClawTestState,
  seed: Seed,
  sessionRows: ReturnType<typeof createResidentSessionRowReader>,
) {
  await state.writeConfig({ plugins: { enabled: false } });
  await captureRuntimeConfigAsyncReader()();
  const sessionId = seed.sessionId ?? seed.label;
  const scope = {
    agentId: "main",
    sessionKey: `agent:main:dashboard:${sessionId}`,
    sessionId,
    storePath: path.join(state.sessionsDir("main"), "sessions.json"),
  };
  const at = seed.updatedAt ?? Date.now() - 3_600_000;
  await upsertSessionEntryCore(scope, { sessionId, updatedAt: at });
  const { db } = openOpenClawAgentDatabase({ agentId: "main" });
  ensureSessionUsageTables(db);
  const usage = async (params: Record<string, unknown>) => {
    const config = getRuntimeConfig();
    const projection = await sessionRows.ready();
    const [ok, payload, error] = usageReply(
      await invokeUsage("sessions.usage", { range: "7d", mode: "specific", ...params }, config, {
        context: bindSessionRowProjection(
          createDirectChatContext({ getRuntimeConfig: () => config }),
          () => projection,
        ),
      }),
    );
    expect(ok, JSON.stringify(error)).toBe(true);
    return payload as SessionsUsageResult;
  };
  const report = async () => {
    const { totals, aggregates } = await usage({ projection: "overview" });
    return {
      totalTokens: totals.totalTokens,
      totalCost: Number(totals.totalCost.toFixed(6)),
      messages: aggregates.messages.total,
    };
  };
  return { scope, at, db, state, usage, report };
}

export async function withResidentUsage(
  seed: Seed,
  run: (fixture: Awaited<ReturnType<typeof createUsageFixture>>) => Promise<void>,
) {
  const sessionRows = createResidentSessionRowReader();
  onTestFinished(() => sessionRows.dispose());
  const uncached = vi
    .spyOn(usageResultCache, "loadSessionsUsageSnapshotCached")
    .mockImplementation((snapshot) => snapshot.load());
  onTestFinished(() => uncached.mockRestore());
  await withOpenClawTestState({ label: seed.label }, async (state) => {
    await run(await createUsageFixture(state, seed, sessionRows));
  });
}
