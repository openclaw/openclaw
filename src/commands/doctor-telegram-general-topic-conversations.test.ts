import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { listConversations } from "../config/sessions/conversation-registry.js";
import {
  commitReplySessionInitialization,
  loadReplySessionInitializationSnapshot,
  patchSessionEntryCore,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import {
  resolveSqliteReadScope,
  toDatabaseOptions,
} from "../config/sessions/session-accessor.sqlite-scope.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  createDoctorHealthFlowContext,
  createDoctorPrompterFixture,
  decideDoctorContributionPending,
} from "../flows/doctor-health-context.test-support.js";
import { initialDoctorHealthContribution } from "../flows/doctor-health-contributions-selection.test-support.js";
import { resolveDoctorContributionHealthChecks } from "../flows/doctor-health-contributions.js";
import { runDoctorHealthRepairs } from "../flows/doctor-repair-flow.js";
import { buildConversationRef } from "../routing/conversation-ref.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../state/openclaw-agent-db-contract.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../state/openclaw-agent-db.js";
import { cleanupSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import { normalizeSessionDeliveryState } from "../utils/delivery-context.shared.js";

const CHECK_ID = "core/doctor/telegram-general-topic-conversations";

describe("doctor Telegram General-topic conversation repair", () => {
  const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
    afterEach(async () => {
      vi.unstubAllEnvs();
      for (const root of tempDirs.dirs) {
        await cleanupSessionStateForTest({ stateDir: path.join(root, "state"), rootPath: root });
      }
      cleanup();
    }),
  );
  let cfg: OpenClawConfig;
  let env: NodeJS.ProcessEnv;
  let storePath: string;
  async function repair() {
    const check = (await resolveDoctorContributionHealthChecks()).find(
      (candidate) => candidate.id === CHECK_ID,
    );
    expect(check).toBeDefined();
    return runDoctorHealthRepairs(
      { mode: "fix", runtime: { log() {}, error() {}, exit() {} }, cfg, env },
      { checks: [check!] },
    );
  }

  const delivery = (to: string) =>
    normalizeSessionDeliveryState({
      context: { channel: "telegram", accountId: "default", to, threadId: "1" },
    });
  async function seedLegacySession(group: string, sessionId: string) {
    const scope = {
      agentId: "main",
      env,
      sessionKey: `agent:main:telegram:group:${group}:topic:1`,
      storePath,
    };
    const peerId = `${group}:topic:1`;
    const target = `telegram:${peerId}`;
    await upsertSessionEntryCore(scope, {
      sessionId,
      updatedAt: 100,
      chatType: "group",
      delivery: delivery(target),
    });
    const identity = {
      channel: "telegram",
      accountId: "default",
      kind: "group",
      threadId: "1",
    } as const;
    const legacyRef = buildConversationRef({ ...identity, peerId });
    const canonicalRef = buildConversationRef({ ...identity, peerId: group });
    // Recreate the released on-disk identity independently of the current session writer.
    runOpenClawAgentWriteTransaction(
      ({ db }) => {
        db.exec("PRAGMA defer_foreign_keys = ON");
        db.prepare(`UPDATE conversations SET conversation_id = ?, peer_id = ?, delivery_target = ?
        WHERE conversation_id = (SELECT primary_conversation_id FROM session_windows WHERE session_id = ?)`).run(
          legacyRef,
          peerId,
          target,
          sessionId,
        );
        db.prepare("UPDATE session_conversations SET conversation_id = ? WHERE session_id = ?").run(
          legacyRef,
          sessionId,
        );
        db.prepare(
          "UPDATE session_windows SET primary_conversation_id = ? WHERE session_id = ?",
        ).run(legacyRef, sessionId);
      },
      toDatabaseOptions(resolveSqliteReadScope(scope)),
    );
    return {
      scope,
      legacyRef,
      canonicalRef,
      resume: async (routePeerId: string) => {
        const snapshot = await loadReplySessionInitializationSnapshot(scope);
        const result = await commitReplySessionInitialization({
          ...scope,
          activeSessionKey: scope.sessionKey,
          expectedRevision: snapshot.revision,
          snapshotEntry: snapshot.currentEntry,
          sessionEntry: { ...snapshot.currentEntry!, delivery: delivery(`telegram:${group}`) },
          routeContext: { peerId: routePeerId },
        });
        expect(result.ok).toBe(true);
      },
      expectCanonical: async () =>
        expect(await listConversations(scope, { channel: "telegram" })).toEqual([
          expect.objectContaining({
            peerId: group,
            target: `telegram:${group}`,
            threadId: "1",
            role: "primary",
            sessionId,
            conversationRef: canonicalRef,
          }),
        ]),
    };
  }

  beforeEach(() => {
    vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
    const root = tempDirs.make("openclaw-doctor-telegram-topic-");
    storePath = path.join(root, "sessions.json");
    cfg = { session: { store: storePath } };
    env = {
      ...process.env,
      OPENCLAW_CONFIG_PATH: path.join(root, "missing-openclaw.json"),
      OPENCLAW_STATE_DIR: path.join(root, "state"),
    };
  });

  it("merges an upgraded General-topic related binding exactly once", async () => {
    const group = "-1001234567890";
    const { scope, legacyRef, canonicalRef, resume, expectCanonical } = await seedLegacySession(
      group,
      "topic-1-session",
    );
    await resume(group);
    const database = openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteReadScope(scope)));
    // An observed General-topic route can have a qualified peer and a bare delivery target.
    database.db
      .prepare("UPDATE conversations SET delivery_target = ? WHERE conversation_id = ?")
      .run(`telegram:${group}`, legacyRef);
    database.db
      .prepare(`INSERT INTO conversation_deliveries
      (operation_id, operation_kind, conversation_id, source_session_key, message_hash,
       status, platform_message_id, reply_thread_id, created_at, updated_at)
      VALUES ('legacy-delivery', 'send', ?, ?, 'hash', 'sent', 'message-1', '1', 100, 100)`)
      .run(legacyRef, scope.sessionKey);
    expect(database.db.prepare("PRAGMA user_version").get()).toEqual({
      user_version: OPENCLAW_AGENT_SCHEMA_VERSION,
    });

    const repaired = await repair();
    expect(repaired).toMatchObject({
      remainingFindings: [],
      changes: ["Merged 1 stale Telegram General-topic conversation identity row(s)."],
    });

    await expectCanonical();
    expect(
      database.db
        .prepare("SELECT conversation_id FROM conversation_deliveries WHERE operation_id = ?")
        .all("legacy-delivery"),
    ).toEqual([{ conversation_id: canonicalRef }]);
    expect(database.db.prepare("PRAGMA user_version").get()).toEqual({
      user_version: OPENCLAW_AGENT_SCHEMA_VERSION,
    });

    const repeated = await repair();
    expect(repeated).toMatchObject({ findings: [], changes: [] });
    expect(await listConversations(scope, { channel: "telegram" })).toHaveLength(1);
  });

  it("canonicalizes a legacy-only current entry before later session writes", async () => {
    const group = "-1002223334444";
    const { scope, resume, expectCanonical } = await seedLegacySession(
      group,
      "legacy-only-session",
    );
    const contribution = initialDoctorHealthContribution(
      "doctor:telegram-general-topic-conversations",
    );
    // Core contributions read the process environment, as in a Doctor run.
    vi.stubEnv("OPENCLAW_STATE_DIR", env.OPENCLAW_STATE_DIR);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", env.OPENCLAW_CONFIG_PATH);
    const ctx = (shouldRepair: boolean) =>
      createDoctorHealthFlowContext({
        cfg,
        env,
        prompter: createDoctorPrompterFixture(shouldRepair),
      });
    const before = await listConversations(scope, { channel: "telegram" });

    // Doctor's pending check reads the same detect the repair runs, without writing.
    await expect(decideDoctorContributionPending(contribution, ctx(true))).resolves.toBe("work");
    await expect(decideDoctorContributionPending(contribution, ctx(false))).resolves.toBe("none");
    expect(await listConversations(scope, { channel: "telegram" })).toEqual(before);

    await contribution.run(ctx(true));
    await expectCanonical();
    await expect(decideDoctorContributionPending(contribution, ctx(true))).resolves.toBe("none");

    await patchSessionEntryCore(scope, () => ({ displayName: "harmless later write" }));
    await expectCanonical();

    await resume(`${group}:topic:1`);
    await expectCanonical();
  });
});
