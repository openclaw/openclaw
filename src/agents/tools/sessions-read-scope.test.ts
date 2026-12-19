import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { replaceSessionEntrySync } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  createSessionHistoryVisibilityGuard,
  createSessionVisibilityChecker,
} from "../../plugin-sdk/session-visibility.js";
import { finalizeOpenClawTools } from "../openclaw-tools.finalize.js";
import type { OpenClawToolsOptions } from "../openclaw-tools.types.js";
import { createOperationalRunInstanceRef } from "../operational-run-instance.js";
import { wrapToolWithSessionReadInvocationPolicy } from "../session-read-invocation-policy.js";
import { jsonResult } from "./common.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import type { AgentToolGatewayRequestCaller } from "./in-process-gateway.js";
import { createSessionsHistoryTool } from "./sessions-history-tool.js";
import { createSessionsSearchTool } from "./sessions-search-tool.js";

const observed = "agent:main:observed";
const internal = "agent:main:internal-session-effects:companion";
const sibling = "agent:main:unrelated";
const config: OpenClawConfig = {
  agents: { entries: { main: {} } },
  tools: { sessions: { visibility: "all" } },
};

function createReadGateway(listedKeys?: string[]) {
  return vi.fn(async (request: Parameters<AgentToolGatewayRequestCaller>[0]) => {
    const params = request.params as { key?: string; sessionKeys?: string[] } | undefined;
    if (request.method === "sessions.resolve") {
      return { key: params?.key, agentId: "main" };
    }
    if (request.method === "sessions.list" && listedKeys) {
      return {
        sessions: listedKeys.map((key) => ({ key, agentId: "main" })),
      };
    }
    if (request.method === "sessions.search") {
      return {
        results: (params?.sessionKeys ?? []).map((sessionKey) => ({
          sessionKey,
          role: "assistant",
          snippet: "evidence",
          timestamp: 1,
          score: 1,
        })),
      };
    }
    if (request.method === "chat.history") {
      return { messages: [{ role: "assistant", content: "evidence" }] };
    }
    throw new Error("Unexpected Gateway method: " + request.method);
  });
}

async function readPluginHistoryRow(
  key: string,
  options: Pick<
    OpenClawToolsOptions,
    "sessionReadScopeKey" | "toolBindings" | "scheduledToolTargets" | "runId"
  >,
) {
  const tools = finalizeOpenClawTools({
    tools: [
      {
        name: "workboard_sessions_board_read",
        label: "Read board",
        description: "Read the selected session row",
        parameters: Type.Object({}),
        execute: async () => {
          const guard = await createSessionHistoryVisibilityGuard({
            config,
            requesterAgentId: "main",
            requesterSessionKey: internal,
          });
          return jsonResult(
            await guard.checkRow({
              key,
              agentId: key.startsWith("agent:work:") ? "work" : "main",
              sessionId: "selected-transcript",
              archived: false,
            }),
          );
        },
      },
    ],
    options: { ...options, config, agentSessionKey: internal, wrapBeforeToolCallHook: false },
    config,
    hookAgentId: "main",
    gatewayCallerAccountId: undefined,
  });
  return (await expectDefined(tools[0], "finalized plugin tool").execute("read", {})).details;
}

async function runToolWithObservedScope(run: () => Promise<void>) {
  const tool = wrapToolWithSessionReadInvocationPolicy(
    {
      name: "read_session_tool",
      label: "Read session",
      description: "Read a session within the admitted scope",
      parameters: Type.Object({}),
      execute: async () => {
        await run();
        return jsonResult(null);
      },
    },
    { sessionReadScopeKey: observed },
  );
  await tool.execute("read", {});
}

describe("host-bound session read scope", () => {
  const tempDirs = useAutoCleanupTempDirTracker(afterEach);
  it("carries the admitted session cap through finalized plugin tools before scoped grants", async () => {
    const grant = vi.fn(() => ({ expectedSessionId: "selected-transcript" }));
    const unregister = createSessionVisibilityChecker.registerScopedAccessProvider(grant);
    try {
      expect(await readPluginHistoryRow(observed, { sessionReadScopeKey: observed })).toEqual({
        allowed: true,
      });
      grant.mockClear();
      for (const key of [internal, sibling]) {
        expect(await readPluginHistoryRow(key, { sessionReadScopeKey: observed })).toMatchObject({
          allowed: false,
        });
      }
      expect(grant).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it.each([
    { toolBindings: { knowledge_scribe: "conversations" } },
    { runId: `knowledge:scribe:conversations:${internal}:attempt` },
    {
      scheduledToolTargets: {
        boardSessionKey: observed,
        assertCurrent: () => {},
        sessionReadAgentOnly: true as const,
      },
    },
  ])("carries the admitted agent-only cap through finalized plugin tools: %j", async (options) => {
    const grant = vi.fn(() => ({ expectedSessionId: "selected-transcript" }));
    const unregister = createSessionVisibilityChecker.registerScopedAccessProvider(grant);
    try {
      expect(await readPluginHistoryRow(sibling, options)).toEqual({ allowed: true });
      grant.mockClear();
      expect(await readPluginHistoryRow("agent:work:unrelated", options)).toMatchObject({
        allowed: false,
      });
      expect(grant).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("retains an inherited invocation cap through a nested plugin wrapper", async () => {
    await runToolWithObservedScope(async () => {
      expect(await readPluginHistoryRow(observed, {})).toEqual({ allowed: true });
      expect(await readPluginHistoryRow(sibling, {})).toMatchObject({ allowed: false });
    });
  });

  it("does not retain another admitted run's invocation cap", async () => {
    await withGatewayToolCallerIdentity(
      {
        agentId: "main",
        sessionKey: internal,
        operationalRunInstance: createOperationalRunInstanceRef("outer-run"),
      },
      () =>
        runToolWithObservedScope(async () => {
          expect(await readPluginHistoryRow(sibling, {})).toMatchObject({ allowed: false });
          await withGatewayToolCallerIdentity(
            {
              agentId: "main",
              sessionKey: internal,
              operationalRunInstance: createOperationalRunInstanceRef("new-run"),
            },
            async () => {
              expect(await readPluginHistoryRow(sibling, {})).toEqual({ allowed: true });
            },
          );
          expect(await readPluginHistoryRow(sibling, {})).toMatchObject({ allowed: false });
        }),
    );
  });
  it.each(["history", "search"] as const)(
    "reads only the observed session through %s",
    async (kind) => {
      const callGateway = createReadGateway([observed, internal, sibling]);
      const options = {
        config,
        agentSessionKey: internal,
        sessionReadScopeKey: observed,
        // The transport mock is generic, just like the Gateway caller contract.
        callGateway: callGateway as NonNullable<
          Parameters<typeof createSessionsHistoryTool>[0]
        >["callGateway"],
      };
      const tool =
        kind === "history" ? createSessionsHistoryTool(options) : createSessionsSearchTool(options);
      const args = kind === "history" ? {} : { query: "evidence" };
      const result = await tool.execute("observed", { ...args, sessionKey: observed });
      expect(result.details).toMatchObject(
        kind === "history"
          ? { sessionKey: observed, messages: [{ role: "assistant" }] }
          : { results: [{ sessionKey: observed, snippet: "evidence" }] },
      );
      for (const sessionKey of [internal, sibling]) {
        callGateway.mockClear();
        expect((await tool.execute("denied", { ...args, sessionKey })).details).toMatchObject({
          status: "forbidden",
        });
        expect(
          callGateway.mock.calls.some(
            ([request]) =>
              request.method === "chat.history" || request.method === "sessions.search",
          ),
        ).toBe(false);
      }
      if (kind === "search") {
        callGateway.mockClear();
        const unscoped = await tool.execute("unscoped", { query: "evidence" });
        expect(unscoped.details).toMatchObject({
          results: [{ sessionKey: observed }],
        });
        expect(unscoped.details).not.toHaveProperty("warning");
        // A bound read scope already identifies the only searchable session.
        // Listing every active/archived session can exhaust Side chat’s deadline.
        expect(callGateway.mock.calls.map(([request]) => request.method)).not.toContain(
          "sessions.list",
        );
        expect(callGateway).toHaveBeenCalledWith(
          expect.objectContaining({
            method: "sessions.search",
            params: expect.objectContaining({ sessionKeys: [observed] }),
          }),
        );
      }
      expect(config.tools?.sessions?.visibility).toBe("all");
    },
  );

  it.each([
    { kind: "history", grantMode: "sync" },
    { kind: "search", grantMode: "async" },
  ] as const)(
    "keeps an observed session's active $grantMode plugin grant inside the $kind read cap",
    async ({ kind, grantMode }) => {
      const discussion = "agent:main:clickclack:discussion";
      const attached = "agent:main:main";
      const expectedSessionId = "attached-incarnation";
      const storePath = path.join(tempDirs.make("side-chat-read-cap-"), "sessions.sqlite");
      replaceSessionEntrySync(
        { storePath, sessionKey: discussion },
        { sessionId: "discussion-incarnation", updatedAt: 1 },
      );
      replaceSessionEntrySync(
        { storePath, sessionKey: attached },
        { sessionId: expectedSessionId, updatedAt: 1 },
      );
      const callGateway = createReadGateway();
      const create = (scoped: boolean) => {
        const opts = {
          agentId: "main",
          agentSessionKey: scoped ? internal : discussion,
          sessionReadScopeKey: scoped ? discussion : undefined,
          config: {
            ...config,
            session: { store: storePath },
            tools: { sessions: { visibility: "self" as const } },
          },
          callGateway: callGateway as AgentToolGatewayRequestCaller,
        };
        return kind === "history"
          ? createSessionsHistoryTool(opts)
          : createSessionsSearchTool(opts);
      };
      const args = kind === "history" ? {} : { query: "evidence" };
      expect(
        (await create(false).execute("no-grant", { ...args, sessionKey: attached })).details,
      ).toMatchObject({ status: "forbidden" });
      const resolveGrant = vi.fn<
        Parameters<typeof createSessionVisibilityChecker.registerScopedAccessProvider>[0]
      >((request) =>
        request.requesterSessionKey === discussion && request.targetSessionKey === attached
          ? { expectedSessionId }
          : undefined,
      );
      const unregister = createSessionVisibilityChecker.registerScopedAccessProvider(
        grantMode === "async" ? () => undefined : resolveGrant,
        grantMode === "async"
          ? { resolveAsync: async (request) => resolveGrant(request) }
          : undefined,
      );
      try {
        // The grant is valid for the discussion itself, even under self visibility.
        expect(
          (await create(false).execute("ordinary-grant", { ...args, sessionKey: attached }))
            .details,
        ).toMatchObject(
          kind === "history"
            ? { sessionKey: attached, messages: [{ role: "assistant", content: "evidence" }] }
            : { results: [{ sessionKey: attached, snippet: "evidence" }] },
        );
        callGateway.mockClear();
        const scoped = create(true);
        expect(
          (await scoped.execute("selected", { ...args, sessionKey: discussion })).details,
        ).toMatchObject(
          kind === "history"
            ? { sessionKey: discussion, messages: [{ role: "assistant", content: "evidence" }] }
            : { results: [{ sessionKey: discussion, snippet: "evidence" }] },
        );
        callGateway.mockClear();
        resolveGrant.mockClear();
        expect(
          (await scoped.execute("outside-cap", { ...args, sessionKey: attached })).details,
        ).toMatchObject({ status: "forbidden" });
        expect(resolveGrant).not.toHaveBeenCalled();
        expect(
          callGateway.mock.calls.some(
            ([request]) =>
              request.method === "chat.history" || request.method === "sessions.search",
          ),
        ).toBe(false);
      } finally {
        unregister();
      }
    },
  );
});
