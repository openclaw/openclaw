import { afterEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import {
  isSessionEntryDataSql,
  observeHostDataSql,
} from "../../test/helpers/sqlite-statement-execution-counter.js";
import * as entries from "../config/sessions/session-accessor.sqlite-entry.js";
import { memorySessionActorOwners } from "../config/sessions/session-actor-memory-owner.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withPluginMetadataSnapshotScope } from "../plugins/current-plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { resolveIncognitoOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import {
  maybeGenerateDashboardSessionTitle,
  maybeGenerateSessionTitle,
} from "./dashboard-session-title.js";
import { createDirectChatContext } from "./server-chat.agent-events.test-helpers.js";
import { runChatSendWithStorage } from "./server-methods/chat-send-storage.js";
import { sessionTitleRequests } from "./session-title-state.js";

const generate = vi.hoisted(() => vi.fn());
// mock-isolation: Supply inference results without loading model runtimes; title persistence uses the real memory actor.
vi.mock("../auto-reply/reply/conversation-label-generator.js", () => ({
  generateConversationLabelWithFallback: generate,
}));
const authority = { assertCurrent() {}, authorize() {} };
const cfg: OpenClawConfig = {
  agents: { entries: { main: {} }, defaults: { model: { primary: "openai/gpt-5.5" } } },
};
const env = { OPENCLAW_STATE_DIR: "/synthetic/dashboard-title" };
afterEach(() => {
  vi.unstubAllEnvs();
  memorySessionActorOwners.reset();
});

async function fixture() {
  const sessionKey = "agent:main:dashboard:incognito-title";
  const owner = memorySessionActorOwners.get({
    agentId: "main",
    path: resolveIncognitoOpenClawAgentSqlitePath({ agentId: "main", env }),
  });
  const scope = { agentId: "main", sessionKey, storePath: owner.path };
  await entries.replaceSessionEntry(scope, { sessionId: "title", updatedAt: 1, incognito: true });
  const params = { cfg, ...scope, sessionId: "title", userMessage: "Plan my workspace" };
  return {
    scope,
    title: () => owner.readSession(sessionKey, authority)?.entry?.displayName,
    generate: (openingReply?: Promise<string>) =>
      withPluginMetadataSnapshotScope(
        createPluginMetadataSnapshotFixture(),
        () =>
          openingReply
            ? maybeGenerateDashboardSessionTitle({ ...params, openingReply })
            : maybeGenerateSessionTitle(params),
        { config: cfg, trustConfigIdentity: true },
      ),
  };
}

it("titles an unbound memory session and commits without session SQL", async () => {
  const target = await fixture();
  generate.mockResolvedValue("Workspace planning");
  const sql = observeHostDataSql();
  try {
    expect(await target.generate()).toBe(true);
    expect(target.title()).toBe("Workspace planning");
    expect(sql.queries.filter(isSessionEntryDataSql)).toEqual([]);
  } finally {
    sql.restore();
  }
});

it("keeps a user title saved while automatic title inference is running", async () => {
  const target = await fixture();
  const entered = createDeferred();
  const resume = createDeferred<string>();
  generate.mockImplementation(() => {
    entered.resolve();
    return resume.promise;
  });
  const pending = target.generate();
  const settled = pending.catch(() => {});
  try {
    await awaitGateBeforeSettlement(entered.promise, pending, "title inference was skipped");
    await entries.patchSessionEntryCore(target.scope, () => ({ displayName: "My chosen title" }));
    resume.resolve("Generated title");
    expect(await pending).toBe(false);
    expect(target.title()).toBe("My chosen title");
  } finally {
    resume.resolve("Generated title");
    await settled;
  }
});

it.each([undefined, "Plan a workspace layout"])(
  "never derives a title for a private session (opening reply: %s)",
  async (reply) => {
    const target = await fixture();
    await entries.patchSessionEntryCore(target.scope, () => ({ privateSession: true }));
    generate.mockReset();
    generate.mockResolvedValue("Leaked topic");
    expect(await target.generate(reply === undefined ? undefined : Promise.resolve(reply))).toBe(
      false,
    );
    expect(generate).not.toHaveBeenCalled();
    expect(target.title()).toBeUndefined();
  },
);

it.each([false, true])(
  "retains incognito storage through naming after dispatch cleanup (joined: %s)",
  async (joined) => {
    const target = await fixture();
    const entered = createDeferred();
    const resume = createDeferred<string>();
    generate.mockImplementation(() => {
      entered.resolve();
      return resume.promise;
    });
    vi.stubEnv("OPENCLAW_STATE_DIR", env.OPENCLAW_STATE_DIR);
    const params = { sessionKey: target.scope.sessionKey };
    let pending: Promise<boolean> | undefined;
    await runChatSendWithStorage(
      {
        req: { type: "req", id: "title", method: "chat.send", params },
        params,
        client: null,
        respond: vi.fn(),
        context: createDirectChatContext({ getRuntimeConfig: () => cfg }),
        isWebchatConnect: () => true,
      },
      async (storage) => {
        storage?.retain();
        const prior = createDeferred<boolean>();
        if (joined) {
          void sessionTitleRequests.run(
            { ...target.scope, sessionId: "title" },
            () => prior.promise,
          );
        }
        pending = target.generate(Promise.resolve("Plan a workspace layout"));
        storage?.trackTitle(pending);
        if (joined) {
          storage?.release();
          prior.resolve(false);
        }
        await awaitGateBeforeSettlement(entered.promise, pending, "title inference was skipped");
        if (!joined) {
          storage?.release();
        }
      },
    );
    resume.resolve("Workspace layout");
    expect(await pending).toBe(true);
    expect(target.title()).toBe("Workspace layout");
  },
);
