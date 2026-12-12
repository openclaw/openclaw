import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { completionConfig } from "../../agents/bash-tools.lifecycle.test-support.js";
import { configureEventState } from "../../auto-reply/reply/session-event.test-support.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { resetSystemEventsForTest } from "../../infra/system-events.js";
import { withPluginRuntimeGatewayContextResolver } from "../../plugins/runtime/gateway-request-scope.js";
import { enqueueSessionStateNotice } from "../../sessions/session-state-notices.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { sessionReader } from "./sessions-keyed-read.test-support.js";
import {
  identifiedClient,
  initializeSessionReadContext,
  listSessions,
  requestContext,
} from "./sessions-read-cache.test-support.js";

const turnGate = vi.hoisted(() => ({
  started: undefined as ReturnType<typeof createDeferred<void>> | undefined,
  release: undefined as ReturnType<typeof createDeferred<void>> | undefined,
}));

// mock-isolation: Shorten only the 20s production debounce window while exercising the real debouncer.
vi.mock("../../auto-reply/inbound-debounce.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auto-reply/inbound-debounce.js")>();
  return {
    ...actual,
    createInboundDebouncer: <T>(params: Parameters<typeof actual.createInboundDebouncer<T>>[0]) =>
      actual.createInboundDebouncer<T>({ ...params, debounceMs: 5, maxWaitMs: 5 }),
  };
});

// mock-isolation: Only model execution is synthetic; debouncer, controller, mailbox, and storage owners stay real.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({
  runEmbeddedAgent: vi.fn(async () => {
    turnGate.started?.resolve();
    await turnGate.release?.promise;
    return {
      payloads: [{ text: "NO_REPLY" }],
      meta: {
        durationMs: 1,
        agentMeta: { sessionId: "main-active", provider: "openai", model: "gpt-5" },
      },
    };
  }),
}));

await Promise.all([
  import("../../auto-reply/dispatch.js"),
  import("../../auto-reply/reply/get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

afterEach(async () => {
  turnGate.release?.resolve();
  await drainGlobalSingletonLifecycleState("restart");
  resetSystemEventsForTest();
});

it("shows an active session_state notice turn as running in sessions.describe and sessions.list only for its owning Gateway", async () => {
  await withOpenClawTestState(
    { label: "session-state-notice-visibility", env: { OPENCLAW_TEST_FAST: "0" } },
    async (state) => {
      const key = "agent:main:active";
      const cfg = await configureEventState(state, completionConfig(state.workspaceDir));
      const watcherStorePath = resolveSessionStorePathCore("main");
      const context = requestContext(cfg);
      const resolveGatewayContext = () => context;
      context.resolveGatewayContext = resolveGatewayContext;

      const foreignContext = requestContext(cfg);
      foreignContext.resolveGatewayContext = () => foreignContext;

      const client = identifiedClient("owner@example.com");
      await upsertSessionEntryCore(
        { sessionKey: key, agentId: "main" },
        {
          sessionId: "main-active",
          permissionMode: "full",
          status: "failed",
          endedAt: Date.now() - 4_000,
        },
      );
      await initializeSessionReadContext(context);
      await initializeSessionReadContext(foreignContext);

      const readOwn = sessionReader(context, client, key);
      const readForeign = sessionReader(foreignContext, client, key);

      turnGate.started = createDeferred();
      turnGate.release = createDeferred();

      try {
        withPluginRuntimeGatewayContextResolver(resolveGatewayContext, () => {
          enqueueSessionStateNotice({
            watcherSessionKey: key,
            watcherStorePath,
            targetSessionKey: "agent:main:watched-child",
            lastSeenSequence: 1,
          });
        });

        await turnGate.started.promise;

        const ownDescribed = await readOwn();
        expect(ownDescribed).toMatchObject({
          session: {
            key,
            status: "running",
            hasActiveRun: true,
          },
        });

        const ownListed = await listSessions({
          context,
          client,
          request: { search: key, activeOnly: true },
        });
        expect(ownListed.sessions).toEqual([
          expect.objectContaining({
            key,
            status: "running",
            hasActiveRun: true,
          }),
        ]);

        // Foreign Gateway control: another Gateway instance must not project this turn as active.
        const foreignDescribed = await readForeign();
        expect(foreignDescribed).toMatchObject({
          session: {
            key,
            hasActiveRun: false,
            activeRunIds: [],
          },
        });
        const foreignListed = await listSessions({
          context: foreignContext,
          client,
          request: { search: key, activeOnly: true },
        });
        expect(foreignListed.sessions).toEqual([]);
      } finally {
        turnGate.release.resolve();
        await drainGlobalSingletonLifecycleState("restart");
      }

      // After settlement, the owning Gateway returns to idle.
      const settledDescribed = await readOwn();
      expect(settledDescribed).toMatchObject({
        session: {
          key,
          hasActiveRun: false,
          activeRunIds: [],
        },
      });
    },
  );
}, 60_000);
